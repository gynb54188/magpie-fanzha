/**
 * 请求校验与协议适配。
 *
 * 上游只有一个 text 字段，没有原生 roles / tools / JSON Schema。所以：
 *   · 历史按角色顺序编码成一段 JSON 文本，边界靠 JSON 转义保证不被正文穿透
 *   · tools 走 prompt 级约定（TOOL_INSTRUCTION），回复按 JSON 解析回 tool_calls
 *   · Responses API（Codex 的 wire_api = "responses"）进出各折一次形状
 *
 * 移植自 adapter.py 的 OpenAIAdapter，校验规则逐条保留：
 * 中性默认值放行，真正改变生成行为的参数一律显式 400，不静默吞掉。
 */
import { randomUUID } from 'node:crypto'

import { CHAT_MODELS, LIMITS } from './config.mjs'
import { ProviderError, CODES, invalidRequest } from './errors.mjs'

const ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool'])

/** SDK 常见的无害默认值：值等于默认值就放行，改了就必须报错 */
const NEUTRAL = {
  top_p: [null, 1],
  presence_penalty: [null, 0],
  frequency_penalty: [null, 0],
  stop: [null, [], ''],
  functions: [null, []],
  function_call: [null, 'none'],
  parallel_tool_calls: [null, false],
  logprobs: [null, false],
  top_logprobs: [null, 0],
  logit_bias: [null, {}],
  response_format: [null, { type: 'text' }],
  modalities: [null, ['text']],
  store: [null, false],
  seed: [null],
  audio: [null],
  prediction: [null],
  reasoning_effort: [null],
  service_tier: [null, 'auto'],
  metadata: [null, {}],
  verbosity: [null],
  prompt_cache_key: [null],
  safety_identifier: [null],
}

const SUPPORTED = new Set([
  'messages', 'model', 'stream', 'temperature', 'max_tokens', 'max_completion_tokens',
  'n', 'user', 'stream_options', 'tools', 'tool_choice',
])

function sameValue(a, b) {
  if (a === b) return true
  if (typeof a === 'number' && typeof b === 'number') return a === b
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => sameValue(item, b[i]))
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    return ka.length === kb.length && ka.every((key) => sameValue(a[key], b[key]))
  }
  return false
}

function finiteNumber(value, name, low, high) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidRequest(`${name} 必须是 ${low}~${high} 之间的有限数字。`, name)
  }
  if (value < low || value > high) {
    throw invalidRequest(`${name} 必须是 ${low}~${high} 之间的有限数字。`, name)
  }
  return value
}

export function modelInfo(model) {
  return CHAT_MODELS[model] ?? null
}

/**
 * 把 chat completions 请求体校验成内部形状。
 * @returns {{model, stream, prompt, files, temperature, maxTokens, includeUsage, tools, toolChoice}}
 */
export function validateChat(payload, defaultModel = 'fanzha-ai') {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw invalidRequest('请求体必须是 JSON 对象。')
  }
  const model = payload.model ?? defaultModel
  if (typeof model !== 'string' || !CHAT_MODELS[model]) {
    throw new ProviderError('不支持这个聊天模型，请从 /v1/models 里选。', 404, CODES.modelNotFound, { param: 'model' })
  }
  const stream = payload.stream ?? false
  if (typeof stream !== 'boolean') throw invalidRequest('stream 必须是布尔值。', 'stream')
  const temperature = finiteNumber(payload.temperature ?? 0.1, 'temperature', 0, 2)

  const tokenValues = []
  for (const name of ['max_tokens', 'max_completion_tokens']) {
    if (payload[name] === undefined) continue
    const value = payload[name]
    if (!Number.isInteger(value) || value < 1 || value > 2147483647) {
      throw invalidRequest(`${name} 必须是 1~2147483647 的正整数。`, name)
    }
    tokenValues.push(value)
  }
  if (tokenValues.length === 2 && tokenValues[0] !== tokenValues[1]) {
    throw invalidRequest('同时给出 max_tokens 与 max_completion_tokens 时两者必须一致。', 'max_tokens')
  }
  const maxTokens = tokenValues[0] ?? 2048

  if (payload.n !== undefined && payload.n !== 1) throw invalidRequest('只支持 n=1。', 'n')
  if (payload.user !== undefined && typeof payload.user !== 'string') throw invalidRequest('user 必须是字符串。', 'user')

  for (const [name, value] of Object.entries(payload)) {
    if (SUPPORTED.has(name)) continue
    const neutral = NEUTRAL[name]
    if (!neutral || !neutral.some((def) => sameValue(value, def))) {
      throw invalidRequest(`不支持的参数或取值：${name}。`, name)
    }
  }

  let includeUsage = false
  const options = payload.stream_options
  if (options !== undefined && options !== null) {
    if (!stream) throw invalidRequest('stream_options 需要配合 stream=true。', 'stream_options')
    if (typeof options !== 'object' || Array.isArray(options)) {
      throw invalidRequest('stream_options 必须是对象。', 'stream_options')
    }
    for (const key of Object.keys(options)) {
      if (key !== 'include_usage') throw invalidRequest('stream_options 只支持 include_usage。', `stream_options.${key}`)
    }
    includeUsage = options.include_usage ?? false
    if (typeof includeUsage !== 'boolean') throw invalidRequest('stream_options.include_usage 必须是布尔值。', 'stream_options.include_usage')
  }

  const { tools, toolChoice } = validateTools(payload.tools, payload.tool_choice)
  const { prompt, files } = extractPrompt(payload.messages)
  const totalChars = prompt.length + files.reduce((sum, url) => sum + url.length, 0)
  if (totalChars > LIMITS.maxChatChars) {
    throw invalidRequest(`完整历史与附件 URL 超过 ${LIMITS.maxChatChars} 字符上限。`, 'messages')
  }

  return { model, stream, prompt, files, temperature, maxTokens, includeUsage, tools, toolChoice }
}

function validateTools(tools, toolChoice) {
  let list = []
  if (tools !== undefined && tools !== null) {
    if (!Array.isArray(tools)) throw invalidRequest('tools 必须是数组。', 'tools')
    list = tools.map((tool, index) => {
      const param = `tools[${index}]`
      if (!tool || typeof tool !== 'object' || Array.isArray(tool)) throw invalidRequest('每个 tool 必须是对象。', param)
      if (tool.type !== 'function') throw invalidRequest('只支持 type=function 的工具。', param)
      const fn = tool.function
      if (!fn || typeof fn !== 'object') throw invalidRequest('tool 缺少 function 定义。', param)
      if (typeof fn.name !== 'string' || !fn.name.trim()) throw invalidRequest('tool.function.name 必须是非空字符串。', `${param}.function.name`)
      const parameters = fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} }
      return {
        name: fn.name.trim(),
        description: typeof fn.description === 'string' ? fn.description : '',
        parameters,
      }
    })
    if (list.length > 64) throw invalidRequest('一次最多传 64 个工具。', 'tools')
  }

  let choice = 'auto'
  if (toolChoice !== undefined && toolChoice !== null) {
    if (typeof toolChoice === 'string') {
      if (!['auto', 'none', 'required'].includes(toolChoice)) throw invalidRequest('tool_choice 只能是 auto/none/required。', 'tool_choice')
      choice = toolChoice
    } else if (typeof toolChoice === 'object') {
      const name = toolChoice.function?.name
      if (typeof name !== 'string' || !name) throw invalidRequest('tool_choice.function.name 必须是非空字符串。', 'tool_choice.function.name')
      choice = { name }
    } else {
      throw invalidRequest('tool_choice 形状不对。', 'tool_choice')
    }
  }
  if (!list.length && choice !== 'auto' && choice !== 'none') {
    throw invalidRequest('没有声明 tools 时不能要求工具调用。', 'tool_choice')
  }
  return { tools: list, toolChoice: choice }
}

/**
 * 提取历史文本与附件 URL。
 * 单条 user 纯文本直接原样返回；其余一律编码成 JSON 记录，避免正文越过角色边界。
 */
export function extractPrompt(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw invalidRequest('messages 必须是非空数组。', 'messages')
  }
  const files = []
  const rendered = []
  let hasUser = false
  let hasContent = false

  messages.forEach((message, index) => {
    const param = `messages[${index}]`
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      throw invalidRequest('每条 message 必须是对象。', param)
    }
    const role = message.role
    if (typeof role !== 'string' || !ROLES.has(role)) {
      throw invalidRequest('message.role 只支持 system / developer / user / assistant / tool。', `${param}.role`)
    }
    if (role === 'user') hasUser = true

    for (const key of Object.keys(message)) {
      if (['role', 'content', 'name', 'tool_calls', 'tool_call_id'].includes(key)) continue
      const value = message[key]
      const empty = value === undefined || value === null
        || (Array.isArray(value) && value.length === 0)
        || (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0)
      if (!empty) throw invalidRequest(`不支持的 message 字段：${key}。`, `${param}.${key}`)
    }
    if (message.name !== undefined && message.name !== null) {
      if (typeof message.name !== 'string' || !message.name.trim()) {
        throw invalidRequest('message.name 必须是非空字符串。', `${param}.name`)
      }
    }

    const parts = []
    const content = message.content
    if (typeof content === 'string') {
      parts.push(content)
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (typeof part === 'string') { parts.push(part); continue }
        if (!part || typeof part !== 'object') {
          throw invalidRequest('content 里的块必须是对象或字符串。', `${param}.content`)
        }
        if (part.type === 'text') {
          if (typeof part.text !== 'string') throw invalidRequest('text 块缺少 text 字段。', `${param}.content`)
          for (const key of Object.keys(part)) {
            if (key !== 'type' && key !== 'text') throw invalidRequest('text 块有不支持的字段。', `${param}.content`)
          }
          parts.push(part.text)
          continue
        }
        if (part.type === 'image_url') {
          if (role !== 'user') throw invalidRequest('只有 user 消息可以带图片。', `${param}.content`)
          for (const key of Object.keys(part)) {
            if (key !== 'type' && key !== 'image_url') throw invalidRequest('image_url 块有不支持的字段。', `${param}.content`)
          }
          const info = part.image_url
          let url = info
          if (info && typeof info === 'object') {
            for (const key of Object.keys(info)) {
              if (key !== 'url' && key !== 'detail') throw invalidRequest('image_url 只支持 url 与 detail。', `${param}.content`)
            }
            if (info.detail !== undefined && info.detail !== 'auto') {
              throw invalidRequest('图片只支持 detail=auto。', `${param}.content`)
            }
            url = info.url
          }
          if (typeof url !== 'string' || !/^(https?:\/\/|data:image\/)/.test(url)) {
            throw invalidRequest('image_url 必须是 http(s) 地址或 data:image 数据。', `${param}.content`)
          }
          files.push(url)
          parts.push(`[Image attachment ${files.length}]`)
          continue
        }
        throw invalidRequest('content 只支持 text 与 user 的 image_url 块。', `${param}.content`)
      }
    } else if (content !== null && content !== undefined) {
      throw invalidRequest('message.content 必须是字符串或内容块数组。', `${param}.content`)
    }

    // 工具往返：assistant.tool_calls 与 tool 结果都要进历史，否则下一轮模型看不到调用链
    if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
      const calls = message.tool_calls.map((call, i) => {
        if (!call || typeof call !== 'object') throw invalidRequest('tool_calls 元素必须是对象。', `${param}.tool_calls[${i}]`)
        const name = call.function?.name
        if (typeof name !== 'string' || !name) throw invalidRequest('tool_calls 缺少 function.name。', `${param}.tool_calls[${i}]`)
        const args = call.function?.arguments
        return { name, arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}) }
      })
      parts.push(`[tool_calls] ${JSON.stringify(calls)}`)
    }
    if (typeof message.tool_call_id === 'string' && message.tool_call_id) {
      parts.unshift(`[tool_call_id ${message.tool_call_id}]`)
    }

    const text = parts.join('\n')
    if (text.trim()) hasContent = true
    rendered.push({ role, name: message.name ?? undefined, content: text })
  })

  if (!hasUser || !hasContent) {
    throw invalidRequest('messages 里必须有 user 消息，且至少一段非空文本或图片。', 'messages')
  }
  if (rendered.length === 1 && rendered[0].role === 'user' && rendered[0].name === undefined) {
    return { prompt: rendered[0].content, files }
  }
  const transcript = [
    'The following JSON is the complete ordered conversation. Respect the supplied system/developer instructions and answer the latest user request in context.',
    JSON.stringify(rendered),
    'Continue with the assistant response only.',
  ].join('\n')
  return { prompt: transcript, files }
}

/* ------------------------------------------------------------------ */
/* 工具调用的 prompt 级约定                                            */
/* ------------------------------------------------------------------ */

export const TOOL_INSTRUCTION = [
  'You can call the tools below. When a tool is needed, reply with ONE JSON object and nothing else:',
  '{"content": string|null, "tool_calls": [{"name": string, "arguments": object}]}',
  'Rules: use only the listed tool names; arguments must satisfy the tool schema;',
  'when no tool is needed, answer in plain text with no JSON wrapper.',
  '',
  'Tools:',
].join('\n')

/** 把工具声明拼进 prompt 末尾 */
export function withTools(prompt, tools, toolChoice) {
  if (!tools.length) return prompt
  const spec = tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }))
  const lines = [prompt, '', '---', TOOL_INSTRUCTION, JSON.stringify(spec)]
  if (toolChoice === 'required') lines.push('You must call at least one tool this turn.')
  else if (toolChoice && typeof toolChoice === 'object') lines.push(`You must call the tool "${toolChoice.name}" this turn.`)
  return lines.join('\n')
}

function extractToolJson(text) {
  const trimmed = String(text ?? '').trim()
  const attempts = []
  const fenced = trimmed.match(/```[a-zA-Z]*\s*([\s\S]*?)```/)
  if (fenced) attempts.push(fenced[1].trim())
  attempts.push(trimmed)
  const first = trimmed.indexOf('{')
  const last = trimmed.lastIndexOf('}')
  if (first >= 0 && last > first) attempts.push(trimmed.slice(first, last + 1))
  for (const candidate of attempts) {
    if (!candidate) continue
    try {
      const value = JSON.parse(candidate)
      if (value && typeof value === 'object' && !Array.isArray(value)) return value
    } catch { /* 试下一种写法 */ }
  }
  return undefined
}

/**
 * 把上游正文解析成 OpenAI 的 assistant message。
 * 工具模式下先按 JSON 解析；解析不出来就退化成纯文本，别让整轮失败。
 */
export function decodeReply(text, options = {}) {
  const { tools = [], toolChoice = 'auto' } = options
  const raw = typeof text === 'string' ? text : ''
  if (!tools.length) return { role: 'assistant', content: raw || null }

  const parsed = extractToolJson(raw)
  if (!parsed) {
    if (toolChoice === 'required' || typeof toolChoice === 'object') {
      throw new ProviderError('上游没有按要求返回工具调用。', 502, CODES.upstreamError)
    }
    return { role: 'assistant', content: raw || null }
  }

  const allowed = new Set(tools.map((tool) => tool.name))
  const calls = []
  for (const call of Array.isArray(parsed.tool_calls) ? parsed.tool_calls : []) {
    const name = typeof call?.name === 'string' ? call.name.trim() : ''
    if (!name || !allowed.has(name)) continue
    const args = typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {})
    calls.push({ id: `call_${randomUUID().replaceAll('-', '')}`, type: 'function', function: { name, arguments: args } })
  }

  if (!calls.length) {
    if (toolChoice === 'required' || typeof toolChoice === 'object') {
      throw new ProviderError('上游返回的工具调用缺少有效工具名。', 502, CODES.upstreamError)
    }
    const content = typeof parsed.content === 'string' ? parsed.content : raw
    return { role: 'assistant', content: content || null }
  }
  if (typeof toolChoice === 'object' && !calls.some((call) => call.function.name === toolChoice.name)) {
    throw new ProviderError('上游没有返回指定名字的工具调用。', 502, CODES.upstreamError)
  }

  const message = { role: 'assistant', content: typeof parsed.content === 'string' && parsed.content ? parsed.content : null }
  message.tool_calls = calls
  return message
}

/* ------------------------------------------------------------------ */
/* Responses API（Codex wire_api = "responses"）                       */
/* ------------------------------------------------------------------ */

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      if (['input_text', 'output_text', 'text'].includes(part?.type)) return part.text ?? ''
      return ''
    })
    .join('')
}

export function responsesToChat(body) {
  const messages = []
  if (typeof body.instructions === 'string' && body.instructions) {
    messages.push({ role: 'system', content: body.instructions })
  }
  const input = body.input
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input })
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== 'object') continue
      const type = item.type ?? (item.role ? 'message' : undefined)
      if (type === 'function_call') {
        const call = {
          id: item.call_id || item.id || `call_${randomUUID().replaceAll('-', '')}`,
          type: 'function',
          function: {
            name: item.name ?? '',
            arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
          },
        }
        const last = messages[messages.length - 1]
        if (last?.role === 'assistant') last.tool_calls = [...(last.tool_calls ?? []), call]
        else messages.push({ role: 'assistant', content: null, tool_calls: [call] })
        continue
      }
      if (type === 'function_call_output') {
        messages.push({ role: 'tool', tool_call_id: item.call_id ?? item.id ?? '', content: contentText(item.output) })
        continue
      }
      const role = item.role === 'developer' ? 'system' : (item.role || 'user')
      messages.push({ role, content: contentText(item.content) })
    }
  }

  const chat = { ...body, messages }
  delete chat.input
  delete chat.instructions
  delete chat.max_output_tokens
  delete chat.reasoning
  delete chat.text
  delete chat.truncation
  delete chat.previous_response_id
  delete chat.parallel_tool_calls
  delete chat.store
  delete chat.stream_options
  if (body.max_output_tokens !== undefined && chat.max_tokens === undefined) chat.max_tokens = body.max_output_tokens
  if (Array.isArray(body.tools)) {
    chat.tools = body.tools
      .filter((tool) => tool && (tool.type === 'function' || tool.name))
      .map((tool) => (tool.function ? tool : { type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } }))
  }
  if (body.tool_choice !== undefined) chat.tool_choice = body.tool_choice
  return chat
}

function messageToOutput(message) {
  const items = []
  const text = typeof message?.content === 'string' ? message.content : ''
  if (text) {
    items.push({
      type: 'message',
      id: `msg_${randomUUID().replaceAll('-', '')}`,
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    })
  }
  for (const call of message?.tool_calls ?? []) {
    items.push({
      type: 'function_call',
      id: `fc_${randomUUID().replaceAll('-', '')}`,
      call_id: call.id,
      name: call.function?.name ?? '',
      arguments: call.function?.arguments ?? '{}',
      status: 'completed',
    })
  }
  return items
}

export function chatToResponses(completion, model) {
  const message = completion?.choices?.[0]?.message ?? {}
  return {
    id: `resp_${randomUUID().replaceAll('-', '')}`,
    object: 'response',
    created_at: completion?.created ?? Math.floor(Date.now() / 1000),
    status: 'completed',
    model: completion?.model ?? model,
    output: messageToOutput(message),
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  }
}

/** 流式：把 chat delta 序列转成 Responses 的 SSE 事件流 */
export function responsesEventStream(meta, deltas, options) {
  const encoder = new TextEncoder()
  const responseId = `resp_${randomUUID().replaceAll('-', '')}`
  const itemId = `msg_${randomUUID().replaceAll('-', '')}`
  const send = (event, data) => encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  // 带工具时必须收完整段才能解析 JSON，不能把增量原样当正文发出去
  const buffered = options.tools.length > 0
  let canceled = false
  const iterator = deltas[Symbol.asyncIterator]()

  return new ReadableStream({
    async start(controller) {
      controller.enqueue(send('response.created', {
        type: 'response.created',
        response: { id: responseId, object: 'response', created_at: meta.created, status: 'in_progress', model: meta.model, output: [] },
      }))

      let text = ''
      const raw = []
      try {
        while (!canceled) {
          const next = await iterator.next()
          if (next.done) break
          const piece = next.value?.content ?? ''
          if (!piece) continue
          raw.push(piece)
          if (buffered) continue
          text += piece
          controller.enqueue(send('response.output_text.delta', {
            type: 'response.output_text.delta', item_id: itemId, output_index: 0, content_index: 0, delta: piece,
          }))
        }
      } catch (error) {
        const detail = { code: error?.code ?? CODES.upstreamError, message: error?.message ?? '上游返回错误' }
        if (Number.isInteger(error?.status)) detail.status = error.status
        controller.enqueue(send('response.failed', {
          type: 'response.failed',
          response: { id: responseId, object: 'response', status: 'failed', model: meta.model, output: [], error: detail },
        }))
        controller.close()
        return
      }

      let toolCalls = []
      if (buffered) {
        try {
          const message = decodeReply(raw.join(''), options)
          toolCalls = message.tool_calls ?? []
          text = message.content ?? ''
        } catch (error) {
          controller.enqueue(send('response.failed', {
            type: 'response.failed',
            response: {
              id: responseId, object: 'response', status: 'failed', model: meta.model, output: [],
              error: { code: error?.code ?? CODES.upstreamError, message: error?.message ?? '工具调用无法解析', status: error?.status ?? 502 },
            },
          }))
          controller.close()
          return
        }
      }

      const output = []
      if (!toolCalls.length) {
        controller.enqueue(send('response.output_item.added', {
          type: 'response.output_item.added', output_index: 0,
          item: { type: 'message', id: itemId, status: 'in_progress', role: 'assistant', content: [] },
        }))
        controller.enqueue(send('response.content_part.added', {
          type: 'response.content_part.added', item_id: itemId, output_index: 0, content_index: 0,
          part: { type: 'output_text', text: '', annotations: [] },
        }))
        if (buffered && text) {
          controller.enqueue(send('response.output_text.delta', {
            type: 'response.output_text.delta', item_id: itemId, output_index: 0, content_index: 0, delta: text,
          }))
        }
      }

      controller.enqueue(send('response.output_text.done', {
        type: 'response.output_text.done', item_id: itemId, output_index: 0, content_index: 0, text,
      }))

      if (toolCalls.length) {
        toolCalls.forEach((call, index) => {
          const item = {
            type: 'function_call',
            id: `fc_${randomUUID().replaceAll('-', '')}`,
            call_id: call.id,
            name: call.function?.name,
            arguments: call.function?.arguments ?? '{}',
            status: 'completed',
          }
          controller.enqueue(send('response.output_item.added', {
            type: 'response.output_item.added', output_index: index, item: { ...item, status: 'in_progress', arguments: '' },
          }))
          controller.enqueue(send('response.function_call_arguments.delta', {
            type: 'response.function_call_arguments.delta', item_id: item.id, output_index: index, delta: item.arguments,
          }))
          controller.enqueue(send('response.function_call_arguments.done', {
            type: 'response.function_call_arguments.done', item_id: item.id, output_index: index, arguments: item.arguments,
          }))
          controller.enqueue(send('response.output_item.done', { type: 'response.output_item.done', output_index: index, item }))
          output.push(item)
        })
        if (text) {
          const msg = { type: 'message', id: itemId, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }
          controller.enqueue(send('response.content_part.done', {
            type: 'response.content_part.done', item_id: itemId, output_index: 0, content_index: 0,
            part: { type: 'output_text', text, annotations: [] },
          }))
          controller.enqueue(send('response.output_item.done', { type: 'response.output_item.done', output_index: toolCalls.length, item: msg }))
          output.push(msg)
        }
      } else {
        controller.enqueue(send('response.content_part.done', {
          type: 'response.content_part.done', item_id: itemId, output_index: 0, content_index: 0,
          part: { type: 'output_text', text, annotations: [] },
        }))
        const msg = { type: 'message', id: itemId, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }
        controller.enqueue(send('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: msg }))
        output.push(msg)
      }

      controller.enqueue(send('response.completed', {
        type: 'response.completed',
        response: {
          id: responseId, object: 'response', created_at: meta.created, status: 'completed',
          model: meta.model, output,
          usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        },
      }))
      controller.close()
    },
    async cancel() {
      canceled = true
      try { await iterator.return?.() } catch { /* 已经结束 */ }
    },
  })
}

/** OpenAI chat chunk */
export function chatChunk(id, model, delta, finishReason = null, created = Math.floor(Date.now() / 1000), includeUsage = false) {
  const chunk = {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
  // 上游不给 token 用量，别编：带 include_usage 时如实给 null
  if (includeUsage) chunk.usage = null
  return `data: ${JSON.stringify(chunk)}\n\n`
}

/** SSE 错误帧：流一旦以 200 开头就改不了状态码，status 必须在帧里 */
export function chatErrorFrame(error) {
  const status = Number.isInteger(error?.status) ? error.status : 502
  const code = error?.code ?? CODES.upstreamError
  const payload = { error: { message: String(error?.message ?? '上游返回错误。'), type: error?.type ?? 'upstream_error', code, status } }
  return `data: ${JSON.stringify(payload)}\n\n`
}
