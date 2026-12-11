import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'

import { createClient } from '../lib/client.mjs'
import { handleChat } from '../lib/chat.mjs'
import { handleSpeech, handleTranscription } from '../lib/audio.mjs'
import { readQuota, buildUsage } from '../lib/usage.mjs'

/* ------------------------------------------------------------------ */
/* 假上游：拦住全局 fetch，按 URL 回放固定响应                          */
/* ------------------------------------------------------------------ */

const realFetch = globalThis.fetch
let calls = []

afterEach(() => {
  globalThis.fetch = realFetch
  calls = []
})

function sseBody(frames) {
  return new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder()
      for (const frame of frames) controller.enqueue(encoder.encode(frame))
      controller.close()
    },
  })
}

function mockUpstream(routes) {
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url
    const path = new URL(url).pathname + (new URL(url).search || '')
    calls.push({ path, method: init.method ?? 'GET', body: init.body })
    for (const [prefix, handler] of Object.entries(routes)) {
      if (path.startsWith(prefix)) return handler(init, path)
    }
    return new Response('not found', { status: 404 })
  }
}

const BINDING = { baseUrl: 'https://upstream.test', accessToken: 'access-1', refreshToken: 'refresh-1', chatKey: '' }

function client() {
  return createClient(BINDING, { statePath: `${process.env.TEMP ?? '/tmp'}/magpie-fanzha-test-state.json` })
}

function chatRequest(body, path = '/v1/chat/completions') {
  return new Request(`https://fanzha.magpie.local${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function readSse(response) {
  const text = await response.text()
  return text.split('\n\n').filter(Boolean).map((block) => block.replace(/^data: /, ''))
}

/* ------------------------------------------------------------------ */
/* 聊天                                                                */
/* ------------------------------------------------------------------ */

test('非流式：正文拼起来，finish_reason=stop', async () => {
  mockUpstream({
    '/api/ai/create_session': () => Response.json({ code: 200, data: 'sess-1' }),
    '/api/ai/chat': () => new Response(sseBody([
      'data: {"data":{"type":"answer","answer":"不要"}}\n\n',
      'data: {"data":{"type":"answer","answer":"转账"}}\n\n',
      'data: {"data":{"type":"answer","answer":"","exec_elapsed_secs":"0.8"}}\n\n',
      'data: {"data":{"type":"message_saved"}}\n\n',
    ]), { headers: { 'content-type': 'text/event-stream' } }),
  })
  const response = await handleChat(chatRequest({ model: 'fanzha-ai', messages: [{ role: 'user', content: '要转吗' }] }), client())
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.choices[0].message.content, '不要转账')
  assert.equal(body.choices[0].finish_reason, 'stop')
})

test('流式：分块下发 + [DONE]', async () => {
  mockUpstream({
    '/api/ai/create_session': () => Response.json({ code: 200, data: 'sess-1' }),
    '/api/ai/chat': () => new Response(sseBody([
      'data: {"answer":"甲"}\n\n',
      'data: {"answer":"乙"}\n\n',
      'data: [DONE]\n\n',
    ]), { headers: { 'content-type': 'text/event-stream' } }),
  })
  const response = await handleChat(chatRequest({ stream: true, messages: [{ role: 'user', content: 'x' }] }), client())
  const frames = await readSse(response)
  assert.equal(frames.at(-1), '[DONE]')
  const text = frames.slice(0, -1).map((frame) => JSON.parse(frame).choices[0].delta.content ?? '').join('')
  assert.equal(text, '甲乙')
})

test('深度模式：先 normal 预热，再 detailed 展开', async () => {
  const modes = []
  mockUpstream({
    '/api/ai/create_session': () => Response.json({ code: 200, data: 'sess-1' }),
    '/api/ai/chat': (init) => {
      const body = JSON.parse(init.body)
      modes.push({ mode: body.answer_mode, special: body.params?.special_type })
      const text = body.answer_mode === 'detailed' ? '推演正文' : '简答'
      return new Response(sseBody([`data: {"answer":"${text}"}\n\n`, 'data: [DONE]\n\n']), {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  const response = await handleChat(chatRequest({
    model: 'fanzha-ai-deep', messages: [{ role: 'user', content: '分析一下' }],
  }), client())
  const body = await response.json()
  assert.equal(body.choices[0].message.content, '推演正文')
  assert.deepEqual(modes, [
    { mode: 'normal', special: undefined },
    { mode: 'detailed', special: 'xxhd' },
  ])
})

test('英文深度：answer_mode=english_detailed', async () => {
  const modes = []
  mockUpstream({
    '/api/ai/create_session': () => Response.json({ code: 200, data: 'sess-1' }),
    '/api/ai/chat': (init) => {
      modes.push(JSON.parse(init.body).answer_mode)
      return new Response(sseBody(['data: {"answer":"ok"}\n\n', 'data: [DONE]\n\n']), {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  await handleChat(chatRequest({ model: 'fanzha-ai-en-deep', messages: [{ role: 'user', content: 'x' }] }), client())
  // 预热段只降 deep，英文标记保留，所以是 english → english_detailed
  assert.deepEqual(modes, ['english', 'english_detailed'])
})

test('每个请求新建会话，历史不会串话', async () => {
  let sessions = 0
  mockUpstream({
    '/api/ai/create_session': () => Response.json({ code: 200, data: `sess-${++sessions}` }),
    '/api/ai/chat': () => new Response(sseBody(['data: {"answer":"ok"}\n\n', 'data: [DONE]\n\n']), {
      headers: { 'content-type': 'text/event-stream' },
    }),
  })
  const c = client()
  await handleChat(chatRequest({ messages: [{ role: 'user', content: 'a' }] }), c)
  await handleChat(chatRequest({ messages: [{ role: 'user', content: 'a' }] }), c)
  assert.equal(sessions, 2)
})

test('上游 401 触发一次续期，然后重试成功', async () => {
  let chatCalls = 0
  mockUpstream({
    '/api/ai/create_session': () => Response.json({ code: 200, data: 'sess-1' }),
    '/api/v1/user/token/refresh': () => Response.json({
      code: 200, data: { access_token: 'access-2', refresh_token: 'refresh-2' },
    }),
    '/api/ai/chat': () => {
      chatCalls += 1
      if (chatCalls === 1) return new Response('unauthorized', { status: 401 })
      return new Response(sseBody(['data: {"answer":"续期后成功"}\n\n', 'data: [DONE]\n\n']), {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  const response = await handleChat(chatRequest({ messages: [{ role: 'user', content: 'x' }] }), client())
  const body = await response.json()
  assert.equal(body.choices[0].message.content, '续期后成功')
  assert.equal(chatCalls, 2)
})

test('401 且没有 refresh token 时不重试，报 session_expired', async () => {
  mockUpstream({
    '/api/ai/create_session': () => new Response('unauthorized', { status: 401 }),
  })
  const c = createClient({ ...BINDING, refreshToken: '' }, { statePath: `${process.env.TEMP ?? '/tmp'}/x.json` })
  const response = await handleChat(chatRequest({ messages: [{ role: 'user', content: 'x' }] }), c)
  assert.equal(response.status, 401)
  const body = await response.json()
  assert.equal(body.error.code, 'session_expired')
  assert.equal(response.headers.get('x-magpie-sign-in'), null)
})

test('上游返回空正文 → 502，不给客户端空回答', async () => {
  mockUpstream({
    '/api/ai/create_session': () => Response.json({ code: 200, data: 'sess-1' }),
    '/api/ai/chat': () => new Response(sseBody(['data: [DONE]\n\n']), {
      headers: { 'content-type': 'text/event-stream' },
    }),
  })
  const response = await handleChat(chatRequest({ messages: [{ role: 'user', content: 'x' }] }), client())
  assert.equal(response.status, 502)
  const body = await response.json()
  assert.equal(body.error.code, 'upstream_error')
})

test('上游 429 透传限流，不换模型', async () => {
  mockUpstream({
    '/api/ai/create_session': () => Response.json({ code: 200, data: 'sess-1' }),
    '/api/ai/chat': () => new Response('slow down', { status: 429, headers: { 'retry-after': '30' } }),
  })
  const response = await handleChat(chatRequest({ messages: [{ role: 'user', content: 'x' }] }), client())
  assert.equal(response.status, 429)
  const body = await response.json()
  assert.equal(body.error.code, 'rate_limited')
})

test('未知模型 404，只掐这个模型', async () => {
  mockUpstream({})
  const response = await handleChat(chatRequest({ model: 'nope', messages: [{ role: 'user', content: 'x' }] }), client())
  assert.equal(response.status, 404)
})

test('工具模式：流式下解析出 tool_calls', async () => {
  mockUpstream({
    '/api/ai/create_session': () => Response.json({ code: 200, data: 'sess-1' }),
    '/api/ai/chat': () => new Response(sseBody([
      'data: {"answer":"{\\"content\\":null,\\"tool_calls\\":[{\\"name\\":\\"lookup\\",\\"arguments\\":{\\"q\\":\\"110\\"}}]}"}\n\n',
      'data: [DONE]\n\n',
    ]), { headers: { 'content-type': 'text/event-stream' } }),
  })
  const response = await handleChat(chatRequest({
    stream: true,
    messages: [{ role: 'user', content: '查 110' }],
    tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
  }), client())
  const frames = await readSse(response)
  const chunks = frames.slice(0, -1).map((frame) => JSON.parse(frame))
  const toolDelta = chunks.find((chunk) => chunk.choices[0].delta.tool_calls)
  assert.equal(toolDelta.choices[0].delta.tool_calls[0].function.name, 'lookup')
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls')
})

test('Responses 通道：转成 response.completed 事件', async () => {
  mockUpstream({
    '/api/ai/create_session': () => Response.json({ code: 200, data: 'sess-1' }),
    '/api/ai/chat': () => new Response(sseBody(['data: {"answer":"回答"}\n\n', 'data: [DONE]\n\n']), {
      headers: { 'content-type': 'text/event-stream' },
    }),
  })
  const response = await handleChat(chatRequest({
    model: 'fanzha-ai', stream: true, input: '你好', instructions: '你是反诈助手',
  }, '/v1/responses'), client())
  const text = await response.text()
  assert.match(text, /response\.created/)
  assert.match(text, /response\.output_text\.delta/)
  assert.match(text, /response\.completed/)
})

test('请求体不是 JSON → 400', async () => {
  mockUpstream({})
  const request = new Request('https://fanzha.magpie.local/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops',
  })
  const response = await handleChat(request, client())
  assert.equal(response.status, 400)
})

/* ------------------------------------------------------------------ */
/* 音频                                                                */
/* ------------------------------------------------------------------ */

function wavBytes(frames = 4) {
  const dataSize = frames * 2
  const out = new Uint8Array(44 + dataSize)
  const view = new DataView(out.buffer)
  const fourcc = (offset, text) => { for (let i = 0; i < 4; i++) out[offset + i] = text.charCodeAt(i) }
  fourcc(0, 'RIFF'); view.setUint32(4, 36 + dataSize, true); fourcc(8, 'WAVE')
  fourcc(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true)
  view.setUint16(22, 1, true); view.setUint32(24, 16000, true); view.setUint32(28, 32000, true)
  view.setUint16(32, 2, true); view.setUint16(34, 16, true)
  fourcc(36, 'data'); view.setUint32(40, dataSize, true)
  return out
}

test('TTS：单段直接回 WAV', async () => {
  const wav = wavBytes()
  mockUpstream({
    '/zwuat/api/v1/transcription/tts/volcengine': () => Response.json({
      code: 200, data: { audio: Buffer.from(wav).toString('base64') },
    }),
  })
  const request = new Request('https://fanzha.magpie.local/v1/audio/speech', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'tts-1', input: '不轻信不转账', voice: 'shanghainese' }),
  })
  const response = await handleSpeech(request, client())
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'audio/wav')
  const bytes = new Uint8Array(await response.arrayBuffer())
  assert.equal(String.fromCharCode(...bytes.subarray(0, 4)), 'RIFF')
})

test('TTS：音色别名映射到普通话，参数原样发给上游', async () => {
  let sent
  mockUpstream({
    '/zwuat/api/v1/transcription/tts/volcengine': (init) => {
      sent = JSON.parse(init.body)
      return Response.json({ code: 200, data: { audio: Buffer.from(wavBytes()).toString('base64') } })
    },
  })
  const request = new Request('https://fanzha.magpie.local/v1/audio/speech', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: 'x', voice: 'alloy' }),
  })
  await handleSpeech(request, client())
  assert.equal(sent.voice_type, 'mandarin')
})

test('TTS：mp3 与 speed=2 都 400', async () => {
  mockUpstream({})
  for (const body of [
    { input: 'x', response_format: 'mp3' },
    { input: 'x', speed: 2 },
    { input: '' },
  ]) {
    const request = new Request('https://fanzha.magpie.local/v1/audio/speech', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    const response = await handleSpeech(request, client())
    assert.equal(response.status, 400)
  }
})

test('ASR：返回 json 文本', async () => {
  mockUpstream({
    '/zwuat/api/v1/transcription/asr/audio': () => Response.json({ code: 200, data: '转写结果' }),
  })
  const form = new FormData()
  form.append('file', new Blob([wavBytes()], { type: 'audio/wav' }), 'a.wav')
  form.append('model', 'whisper-1')
  const request = new Request('https://fanzha.magpie.local/v1/audio/transcriptions', { method: 'POST', body: form })
  const response = await handleTranscription(request, client())
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { text: '转写结果' })
})

test('ASR：不支持的扩展名 400', async () => {
  mockUpstream({})
  const form = new FormData()
  form.append('file', new Blob([wavBytes()], { type: 'application/x-msdownload' }), 'a.exe')
  const request = new Request('https://fanzha.magpie.local/v1/audio/transcriptions', { method: 'POST', body: form })
  const response = await handleTranscription(request, client())
  assert.equal(response.status, 400)
})

/* ------------------------------------------------------------------ */
/* 配额                                                                */
/* ------------------------------------------------------------------ */

test('配额：合法数据算成百分比窗口，主窗口不标 aside', () => {
  const quota = readQuota({ code: 200, data: { remaining: 15, used: 5, limit: 20, banned: false, exceeded: false, role: 'personal' } })
  assert.equal(quota.used, 5)
  const usage = buildUsage(quota, null)
  assert.equal(usage.windows.length, 1)
  assert.equal(usage.windows[0].used, 25)
  assert.equal(usage.windows[0].aside, undefined)
  assert.equal(usage.plan, '反诈 AI · personal')
})

test('配额：超额时 used 100 且给 error 文案', () => {
  const usage = buildUsage(readQuota({ data: { remaining: 0, used: 20, limit: 20, banned: false, exceeded: true } }), null)
  assert.equal(usage.windows[0].used, 100)
  assert.match(usage.error, /额度已用完/)
})

test('配额：封禁追加 aside 窗口', () => {
  const usage = buildUsage(readQuota({ data: { remaining: 3, used: 1, limit: 20, banned: true, exceeded: false, ban_ttl: 300 } }), null)
  assert.equal(usage.windows.length, 2)
  assert.equal(usage.windows[1].aside, true)
  assert.match(usage.windows[1].display, /5 分钟/)
})

test('配额：字段缺失判为未知，不猜', () => {
  assert.equal(readQuota({ data: { remaining: 1 } }), null)
  assert.equal(readQuota({ data: { remaining: 30, used: 1, limit: 20, banned: false, exceeded: false } }), null)
  assert.match(buildUsage(null, null).error, /不完整/)
})

test('配额：usage 钩子把上游错误变成可读文案', async () => {
  mockUpstream({ '/api/v1/conversations/usage': () => new Response('boom', { status: 500 }) })
  const raw = await client().fetchUsage().catch((error) => error)
  assert.equal(raw.status, 503)
  assert.equal(raw.code, 'upstream_unavailable')
})
