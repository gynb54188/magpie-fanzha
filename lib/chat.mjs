/**
 * 聊天端点：/chat/completions 与 /responses。
 *
 * 一个请求 = 一个独立上游会话（create_session），历史整段随请求带上。
 * 这样不同账号、相同开场白之间不会串话——这是原 Python 版的核心修正。
 *
 * 深度模式（xxhd）是两段式：
 *   第一段 answer_mode=normal 先让上游把简答落进这个会话，
 *   第二段 answer_mode=detailed 让上游在同一会话里展开成推演正文。
 *   第一段的内容不发给客户端，只用于把会话预热。
 */
import { randomUUID } from 'node:crypto'

import { CHAT_MODELS, LIMITS } from './config.mjs'
import { ProviderError, CODES, errorResponse, upstreamError } from './errors.mjs'
import { sseEvents, parseFrame } from './sse.mjs'
import {
  validateChat, withTools, decodeReply, chatChunk, chatErrorFrame,
  responsesToChat, chatToResponses, responsesEventStream,
} from './protocol.mjs'

/**
 * 从上游流里抽正文。
 *
 * 静默 EOF 按正常关闭处理（上游旧接口不发完成标记），但「一个字都没出」
 * 必须报错——那是真的失败，不能给客户端一个空回答。
 */
async function* streamText(response) {
  let hasText = false
  const retryAfter = response.headers.get('retry-after') ?? ''
  for await (const [data, eventName] of sseEvents(response.body, LIMITS.maxUpstreamBytes)) {
    const frame = parseFrame(data, eventName, retryAfter)
    if (frame.text) {
      hasText = true
      yield frame.text
    }
    if (frame.finishReason !== undefined && !frame.waitForEof) break
  }
  if (!hasText) throw upstreamError('上游正常结束但没有返回任何助手文本。')
}

/** 深度模式第一段：把简答预热进会话，正文丢弃 */
async function warmup(client, sessionId, prompt, files, options) {
  const response = await client.openChat(sessionId, prompt, files, {
    ...options, deep: false,
  })
  try {
    let sawText = false
    let filtered = false
    for await (const [data, eventName] of sseEvents(response.body, LIMITS.maxUpstreamBytes)) {
      const frame = parseFrame(data, eventName, response.headers.get('retry-after') ?? '')
      if (frame.text) sawText = true
      if (frame.finishReason === 'content_filter') { filtered = true; break }
      if (frame.finishReason !== undefined && !frame.waitForEof) break
    }
    if (filtered) throw new ProviderError('上游过滤了这次提问的简答阶段。', 403, CODES.auditBlocked)
    if (!sawText) throw upstreamError('上游的简答阶段没有返回任何文本。')
  } finally {
    try { await response.body?.cancel() } catch { /* 已读完 */ }
  }
}

/**
 * 跑完整一轮对话，产出文本增量。
 * @returns {AsyncGenerator<string>}
 */
async function* runChat(client, request) {
  const info = CHAT_MODELS[request.model]
  const prompt = withTools(request.prompt, request.tools, request.toolChoice)
  const sessionId = await client.createSession()

  if (info.deep) {
    await warmup(client, sessionId, prompt, request.files, {
      english: info.english, temperature: request.temperature, maxTokens: request.maxTokens,
    })
  }

  const response = await client.openChat(sessionId, prompt, request.files, {
    deep: info.deep,
    english: info.english,
    temperature: request.temperature,
    maxTokens: request.maxTokens,
  })

  try {
    yield* streamText(response)
  } finally {
    try { await response.body?.cancel() } catch { /* 已经读完 */ }
  }
}

/** 把生成器包成「首块已取出」的形式，好在发 200 之前就把上游错误变成 HTTP 错误 */
async function peek(generator) {
  const iterator = generator[Symbol.asyncIterator]()
  const first = await iterator.next()
  return { first, iterator }
}

export async function handleChat(request, client) {
  let payload
  try {
    payload = await request.json()
  } catch {
    return errorResponse(new ProviderError('请求体不是合法 JSON。', 400, CODES.invalidRequest))
  }

  const url = new URL(request.url)
  const isResponses = url.pathname.replace(/\/+$/, '').endsWith('/responses')
  const body = isResponses ? responsesToChat(payload) : payload

  let options
  try {
    options = validateChat(body)
  } catch (error) {
    return errorResponse(error)
  }

  let peeked
  try {
    const generator = runChat(client, options)
    peeked = await peek(generator)
  } catch (error) {
    return errorResponse(error instanceof ProviderError
      ? error
      : new ProviderError(String(error?.message ?? error), 502, CODES.upstreamError))
  }

  const chatId = `chatcmpl-${randomUUID().replaceAll('-', '')}`
  const created = Math.floor(Date.now() / 1000)
  const meta = { id: chatId, created, model: options.model }

  async function* allText() {
    if (!peeked.first.done && peeked.first.value !== undefined) yield peeked.first.value
    while (true) {
      const next = await peeked.iterator.next()
      if (next.done) return
      yield next.value
    }
  }

  if (isResponses) {
    // ReadableStream 一构造就开始消费，所以先分流再建流，避免同一份增量被读两遍
    if (!options.stream) {
      try {
        const pieces = []
        for await (const text of allText()) pieces.push(text)
        const message = decodeReply(pieces.join(''), { tools: options.tools, toolChoice: options.toolChoice })
        const completion = {
          id: chatId, object: 'chat.completion', created, model: options.model,
          choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
        }
        return Response.json(chatToResponses(completion, options.model))
      } catch (error) {
        return errorResponse(error instanceof ProviderError ? error : upstreamError('上游聊天失败。'))
      }
    }
    const deltas = (async function* () {
      for await (const text of allText()) yield { content: text }
    })()
    const stream = responsesEventStream(meta, deltas, { tools: options.tools, toolChoice: options.toolChoice })
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform' },
    })
  }

  if (!options.stream) {
    try {
      const pieces = []
      for await (const text of allText()) pieces.push(text)
      const message = decodeReply(pieces.join(''), { tools: options.tools, toolChoice: options.toolChoice })
      const completion = {
        id: chatId,
        object: 'chat.completion',
        created,
        model: options.model,
        choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
      }
      return Response.json(completion)
    } catch (error) {
      return errorResponse(error instanceof ProviderError ? error : upstreamError('上游聊天失败。'))
    }
  }

  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    async start(controller) {
      const push = (text) => controller.enqueue(encoder.encode(text))
      let pieces = ''
      try {
        push(chatChunk(chatId, options.model, { role: 'assistant', content: '' }, null, created, options.includeUsage))
        if (options.tools.length) {
          // 工具模式必须收完整段才能解析，正文在最后一次性发
          for await (const text of allText()) pieces += text
          const message = decodeReply(pieces, { tools: options.tools, toolChoice: options.toolChoice })
          if (message.content) push(chatChunk(chatId, options.model, { content: message.content }, null, created, options.includeUsage))
          if (message.tool_calls) {
            for (const [index, call] of message.tool_calls.entries()) {
              push(chatChunk(chatId, options.model, {
                tool_calls: [{
                  index,
                  id: call.id,
                  type: 'function',
                  function: { name: call.function.name, arguments: call.function.arguments },
                }],
              }, null, created, options.includeUsage))
            }
          }
          push(chatChunk(chatId, options.model, {}, message.tool_calls ? 'tool_calls' : 'stop', created, options.includeUsage))
        } else {
          for await (const text of allText()) {
            pieces += text
            push(chatChunk(chatId, options.model, { content: text }, null, created, options.includeUsage))
          }
          push(chatChunk(chatId, options.model, {}, 'stop', created, options.includeUsage))
        }
        push('data: [DONE]\n\n')
      } catch (error) {
        const failure = error instanceof ProviderError ? error : upstreamError('上游聊天流中断。')
        // 已经发出 200，只能在流里报错；随后照常 [DONE]，别让客户端当成正常结束
        push(chatErrorFrame(failure))
        push('data: [DONE]\n\n')
      } finally {
        try { controller.close() } catch { /* 已关闭 */ }
      }
    },
    async cancel() {
      try { await peeked.iterator.return?.() } catch { /* 已结束 */ }
    },
  })

  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform' },
  })
}
