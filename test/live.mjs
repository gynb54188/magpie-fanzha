/**
 * 真实链路验收：走插件的 loader.fetch，请求打到本地假上游。
 * 用 magpie 自己的 Bun 运行时跑，验证 fetch / FormData / ReadableStream 的实际行为。
 *
 * 用法（必须先启动 test/fake-upstream.mjs）：
 *   bun run test/live.mjs
 */
import assert from 'node:assert/strict'

import { FanzhaPlugin } from '../index.mjs'

const UPSTREAM = process.env.FAKE_UPSTREAM ?? 'http://127.0.0.1:8899'
const BINDING = {
  version: 1,
  baseUrl: UPSTREAM,
  accessToken: 'fake-access',
  refreshToken: 'fake-refresh',
  chatKey: '',
}

const hooks = await FanzhaPlugin({ client: { app: { log: (...args) => console.log('[plugin]', ...args) } } })
const loader = await hooks.auth.loader(async () => ({ type: 'api', key: JSON.stringify(BINDING) }))
const post = (path, body, headers = {}) => loader.fetch(`https://fanzha.magpie.local${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
})

let passed = 0
async function check(name, fn) {
  try {
    await fn()
    console.log(`(pass) ${name}`)
    passed += 1
  } catch (error) {
    console.log(`(FAIL) ${name}`)
    console.log(`       ${error?.message ?? error}`)
    process.exitCode = 1
  }
}

await check('非流式聊天打通假上游', async () => {
  const response = await post('/v1/chat/completions', {
    model: 'fanzha-ai',
    messages: [{ role: 'user', content: '有人让我转账，是诈骗吗？' }],
  })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.match(body.choices[0].message.content, /标准问答正文/)
  assert.equal(body.choices[0].finish_reason, 'stop')
})

await check('流式聊天分块 + [DONE]', async () => {
  const response = await post('/v1/chat/completions', {
    model: 'fanzha-ai',
    stream: true,
    messages: [{ role: 'user', content: 'x' }],
  })
  assert.equal(response.status, 200)
  const text = await response.text()
  const frames = text.split('\n\n').filter(Boolean)
  assert.equal(frames.at(-1), 'data: [DONE]')
  const joined = frames.slice(0, -1)
    .map((frame) => JSON.parse(frame.replace(/^data: /, '')).choices[0].delta.content ?? '')
    .join('')
  assert.match(joined, /标准问答正文/)
})

await check('深度模式两段式拿到推演正文', async () => {
  const response = await post('/v1/chat/completions', {
    model: 'fanzha-ai-deep',
    messages: [{ role: 'user', content: '帮我定性' }],
  })
  const body = await response.json()
  assert.match(body.choices[0].message.content, /深度研判正文/)
})

await check('配额钩子读到假上游的真实额度', async () => {
  const usage = await hooks.auth.usage(async () => ({ type: 'api', key: JSON.stringify(BINDING) }))
  assert.equal(usage.windows.length, 1)
  assert.equal(usage.windows[0].used, 30)
  assert.equal(usage.windows[0].display, '6 / 20 次')
})

await check('未登录时聊天返回 401 sign_in_required', async () => {
  const bare = await hooks.auth.loader(async () => ({ type: 'api', key: '' }))
  const response = await bare.fetch('https://fanzha.magpie.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'x' }] }),
  })
  assert.equal(response.status, 401)
  const body = await response.json()
  assert.equal(body.error.code, 'sign_in_required')
})

await check('未知模型 404', async () => {
  const response = await post('/v1/chat/completions', { model: 'nope', messages: [{ role: 'user', content: 'x' }] })
  assert.equal(response.status, 404)
})

await check('不支持的端点 501', async () => {
  const response = await post('/v1/embeddings', {})
  assert.equal(response.status, 501)
})

await check('模型列表端点', async () => {
  const response = await loader.fetch('https://fanzha.magpie.local/v1/models')
  const body = await response.json()
  assert.equal(body.data.length, 5)
})

await check('TTS 经 loader 拿到可解析的 WAV', async () => {
  const response = await post('/v1/audio/speech', { model: 'tts-1', input: '不轻信不转账', voice: 'mandarin' })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'audio/wav')
  const bytes = new Uint8Array(await response.arrayBuffer())
  assert.equal(String.fromCharCode(...bytes.subarray(0, 4)), 'RIFF')
  assert.equal(String.fromCharCode(...bytes.subarray(8, 12)), 'WAVE')
})

await check('ASR 经 loader 拿回转写文本', async () => {
  const wav = (() => {
    const dataSize = 8
    const out = new Uint8Array(44 + dataSize)
    const view = new DataView(out.buffer)
    const fourcc = (o, t) => { for (let i = 0; i < 4; i++) out[o + i] = t.charCodeAt(i) }
    fourcc(0, 'RIFF'); view.setUint32(4, 36 + dataSize, true); fourcc(8, 'WAVE')
    fourcc(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true)
    view.setUint16(22, 1, true); view.setUint32(24, 16000, true); view.setUint32(28, 32000, true)
    view.setUint16(32, 2, true); view.setUint16(34, 16, true)
    fourcc(36, 'data'); view.setUint32(40, dataSize, true)
    return out
  })()
  const form = new FormData()
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'call.wav')
  form.append('model', 'whisper-1')
  const response = await loader.fetch('https://fanzha.magpie.local/v1/audio/transcriptions', { method: 'POST', body: form })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(typeof body.text, 'string')
})

console.log(`\n${passed} live checks passed`)
