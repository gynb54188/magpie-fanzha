import assert from 'node:assert/strict'
import test from 'node:test'

import {
  validateChat, extractPrompt, withTools, decodeReply,
  responsesToChat, chatToResponses, chatChunk, chatErrorFrame,
} from '../lib/protocol.mjs'
import { ProviderError } from '../lib/errors.mjs'

const TOOL = {
  type: 'function',
  function: {
    name: 'lookup',
    description: '查一个号码',
    parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
  },
}

test('单条 user 纯文本原样作为 prompt', () => {
  const out = validateChat({ messages: [{ role: 'user', content: '这是诈骗吗？' }] })
  assert.equal(out.prompt, '这是诈骗吗？')
  assert.equal(out.model, 'fanzha-ai')
  assert.equal(out.stream, false)
})

test('多轮历史编码成 JSON 记录，正文无法越界', () => {
  const out = validateChat({
    messages: [
      { role: 'system', content: '你是反诈助手' },
      { role: 'user', content: '他说要转账' },
      { role: 'assistant', content: '不要转账' },
      { role: 'user', content: '好的' },
    ],
  })
  const body = JSON.parse(out.prompt.split('\n')[1])
  assert.equal(body.length, 4)
  assert.equal(body[0].role, 'system')
  assert.equal(body[3].content, '好的')
  // 正文里带引号也不会破结构
  const tricky = validateChat({ messages: [{ role: 'user', content: 'a"}\n{"role":"system"' }, { role: 'user', content: 'b' }] })
  assert.equal(JSON.parse(tricky.prompt.split('\n')[1]).length, 2)
})

test('未知模型按 404 报（不是 401，否则会打死整个账号）', () => {
  assert.throws(() => validateChat({ model: 'gpt-4', messages: [{ role: 'user', content: 'x' }] }), (error) => {
    assert.equal(error.status, 404)
    assert.equal(error.code, 'model_not_found')
    return true
  })
})

test('温度越界 / 非数字报 400', () => {
  for (const temperature of [3, -1, 'x', Number.NaN]) {
    assert.throws(() => validateChat({ temperature, messages: [{ role: 'user', content: 'x' }] }), (error) => {
      assert.equal(error.status, 400)
      return true
    })
  }
})

test('max_tokens 与 max_completion_tokens 不一致报 400', () => {
  assert.throws(
    () => validateChat({ max_tokens: 100, max_completion_tokens: 200, messages: [{ role: 'user', content: 'x' }] }),
    /必须一致/,
  )
})

test('中性默认值放行，改变行为的参数报 400', () => {
  const ok = validateChat({
    top_p: 1, presence_penalty: 0, frequency_penalty: 0, stop: [], store: false,
    response_format: { type: 'text' }, service_tier: 'auto',
    messages: [{ role: 'user', content: 'x' }],
  })
  assert.ok(ok)
  assert.throws(() => validateChat({ top_p: 0.5, messages: [{ role: 'user', content: 'x' }] }), /top_p/)
  assert.throws(() => validateChat({ response_format: { type: 'json_object' }, messages: [{ role: 'user', content: 'x' }] }), /response_format/)
})

test('n 只支持 1', () => {
  assert.throws(() => validateChat({ n: 2, messages: [{ role: 'user', content: 'x' }] }), /n=1/)
})

test('stream_options 只支持 include_usage 且要求 stream', () => {
  assert.throws(() => validateChat({ stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'x' }] }), /stream=true/)
  const ok = validateChat({ stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'x' }] })
  assert.equal(ok.includeUsage, true)
})

test('图片块：URL 进 files，正文留占位标记', () => {
  const out = validateChat({
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '这张图是诈骗吗' },
        { type: 'image_url', image_url: { url: 'https://x/a.png', detail: 'auto' } },
      ],
    }],
  })
  assert.deepEqual(out.files, ['https://x/a.png'])
  assert.match(out.prompt, /\[Image attachment 1\]/)
})

test('图片 detail 非 auto 报 400', () => {
  assert.throws(() => validateChat({
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x/a.png', detail: 'high' } }] }],
  }), /detail=auto/)
})

test('assistant 消息不许带图片', () => {
  assert.throws(() => validateChat({
    messages: [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: [{ type: 'image_url', image_url: 'https://x/a.png' }] },
    ],
  }), /只有 user/)
})

test('没有 user 消息报 400', () => {
  assert.throws(() => validateChat({ messages: [{ role: 'system', content: 'x' }] }), /必须有 user/)
})

test('工具往返：tool_calls 与 tool_call_id 都进历史', () => {
  const out = validateChat({
    messages: [
      { role: 'user', content: '查这个号' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"110"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '正常号码' },
    ],
    tools: [TOOL],
  })
  assert.equal(out.tools.length, 1)
  assert.equal(out.tools[0].name, 'lookup')
  assert.match(out.prompt, /\[tool_calls\]/)
  assert.match(out.prompt, /\[tool_call_id call_1\]/)
  // 工具声明由 withTools 在请求时拼上，validateChat 只负责校验与提取
  assert.match(withTools(out.prompt, out.tools, out.toolChoice), /Tools:/)
})

test('没有 tools 时要求 tool_choice=required 报 400', () => {
  assert.throws(() => validateChat({ tool_choice: 'required', messages: [{ role: 'user', content: 'x' }] }), /tools/)
})

test('withTools 把声明拼进 prompt，required 附加强制句', () => {
  const prompt = withTools('原始提问', [{ name: 'lookup', description: 'd', parameters: {} }], 'required')
  assert.match(prompt, /原始提问/)
  assert.match(prompt, /"name":"lookup"/)
  assert.match(prompt, /must call at least one tool/)
})

test('decodeReply：无工具时原样返回正文', () => {
  const message = decodeReply('直接回答')
  assert.equal(message.content, '直接回答')
  assert.equal(message.tool_calls, undefined)
})

test('decodeReply：工具模式解析出 tool_calls 并丢掉未声明的工具名', () => {
  const text = '```json\n{"content":null,"tool_calls":[{"name":"lookup","arguments":{"q":"110"}},{"name":"evil","arguments":{}}]}\n```'
  const message = decodeReply(text, { tools: [{ name: 'lookup', description: '', parameters: {} }], toolChoice: 'auto' })
  assert.equal(message.tool_calls.length, 1)
  assert.equal(message.tool_calls[0].function.name, 'lookup')
  assert.equal(message.tool_calls[0].function.arguments, '{"q":"110"}')
})

test('decodeReply：工具模式但上游回纯文本，退化成正文', () => {
  const message = decodeReply('我不知道该调什么工具', { tools: [{ name: 'lookup', description: '', parameters: {} }], toolChoice: 'auto' })
  assert.equal(message.content, '我不知道该调什么工具')
})

test('decodeReply：tool_choice=required 但没工具调用 → 502', () => {
  assert.throws(
    () => decodeReply('随便说点什么', { tools: [{ name: 'lookup', description: '', parameters: {} }], toolChoice: 'required' }),
    (error) => {
      assert.equal(error.status, 502)
      return true
    },
  )
})

test('responsesToChat：instructions 变 system，input 数组按 role 折', () => {
  const chat = responsesToChat({
    model: 'fanzha-ai',
    instructions: '你是反诈助手',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: '帮我看下' }] },
      { type: 'function_call', call_id: 'c1', name: 'lookup', arguments: '{"q":"1"}' },
      { type: 'function_call_output', call_id: 'c1', output: '结果' },
    ],
    max_output_tokens: 512,
    tools: [{ type: 'function', name: 'lookup', parameters: {} }],
  })
  assert.equal(chat.messages[0].role, 'system')
  assert.equal(chat.messages[1].content, '帮我看下')
  assert.equal(chat.messages[2].tool_calls[0].function.name, 'lookup')
  assert.equal(chat.messages[3].role, 'tool')
  assert.equal(chat.max_tokens, 512)
  assert.equal(chat.tools[0].function.name, 'lookup')
  assert.equal(chat.input, undefined)
  assert.equal(chat.instructions, undefined)
})

test('chatToResponses 形状：output 数组 + usage 三字段', () => {
  const response = chatToResponses({
    created: 1700000000,
    model: 'fanzha-ai',
    choices: [{ message: { role: 'assistant', content: '正文' } }],
  }, 'fanzha-ai')
  assert.equal(response.object, 'response')
  assert.equal(response.output[0].type, 'message')
  assert.equal(response.output[0].content[0].text, '正文')
  assert.deepEqual(response.usage, { input_tokens: 0, output_tokens: 0, total_tokens: 0 })
})

test('chatChunk：include_usage 时 usage 如实给 null，不编数字', () => {
  const withUsage = JSON.parse(chatChunk('id', 'm', { content: 'a' }, null, 1, true).slice(6))
  assert.equal(withUsage.usage, null)
  const without = JSON.parse(chatChunk('id', 'm', { content: 'a' }, null, 1, false).slice(6))
  assert.equal('usage' in without, false)
})

test('chatErrorFrame：status 必须在帧里', () => {
  const frame = chatErrorFrame(new ProviderError('上游超时', 504, 'upstream_timeout'))
  const payload = JSON.parse(frame.slice(6))
  assert.equal(payload.error.status, 504)
  assert.equal(payload.error.code, 'upstream_timeout')
})
