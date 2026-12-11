/**
 * 上游 SSE 解码与帧解析。
 *
 * 上游每帧是 `data: {"code":200,"data":{...}}`，答案文本藏在
 * data.answer / data.content / data.text 里；完成标记不是标准 [DONE]，
 * 而是「type=answer 且带 exec_elapsed_secs」这种原生事件。
 *
 * 移植自 routers/chat.py 的 _lines / _events / _parse_frame，语义逐条对齐：
 *   · 字节上限在建缓冲之前就生效（否则一条不换行的巨帧能吃光内存）
 *   · 一条事件可以被拆成多个 data: 行，按 SSE 规范用 \n 拼接
 *   · metadata / node_status / message_saved 这类帧只当元数据，绝不拼进正文
 *   · 报错帧必须变成带 status 的错误，不能当成正常结尾
 */
import { LIMITS, OK_CODES } from './config.mjs'
import { ProviderError, CODES, classifyStatus } from './errors.mjs'

const TEXT_KEYS = ['answer', 'content', 'text']
const TERMINAL_NAMES = new Set(['done', 'end', 'complete', 'completed', 'finish', 'finished'])
const FAILED_NAMES = new Set(['error', 'failed', 'failure'])
const KEEPALIVE_NAMES = new Set(['ping', 'pong', 'heartbeat', 'keepalive', 'keep-alive'])
const METADATA_TYPES = new Set([
  'metadata', 'usage', 'status', 'session', 'session_created', 'start', 'message_start',
  'node_status', 'message_saved', 'ping', 'pong', 'heartbeat', 'keepalive', 'keep-alive',
])

/** 合法的完成原因，其余一律当上游协议错误 */
const FINISH_REASONS = new Set(['stop', 'length', 'content_filter'])

function upstreamError(message) {
  return new ProviderError(message, 502, CODES.upstreamError)
}

/**
 * 把 ReadableStream 的字节切成 SSE 行。
 * 空 chunk、\r\n、孤立的 \r、BOM、以及末尾没有分隔符的残行都要处理。
 */
export async function* sseLines(body, maxBytes = LIMITS.maxUpstreamBytes) {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: false })
  let pending = ''
  let skipLf = false
  let first = true
  let size = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.length === 0) continue
      size += value.length
      if (size > maxBytes) throw upstreamError('上游聊天流超过了配置的字节上限。')
      let text = decoder.decode(value, { stream: true })
      if (skipLf && text.startsWith('\n')) text = text.slice(1)
      skipLf = false
      let data = pending + text
      let start = 0
      const re = /\r\n|\r|\n/g
      let match
      while ((match = re.exec(data)) !== null) {
        let line = data.slice(start, match.index)
        start = match.index + match[0].length
        if (first) {
          line = line.replace(/^\ufeff/, '')
          first = false
        }
        yield line
      }
      pending = data.slice(start)
      skipLf = data.endsWith('\r')
    }
    pending += decoder.decode()
    if (pending) {
      const line = first ? pending.replace(/^\ufeff/, '') : pending
      if (line) yield line
    }
  } finally {
    try { await reader.cancel() } catch { /* 已经被上游关掉了 */ }
    try { reader.releaseLock() } catch { /* 已经释放 */ }
  }
}

/**
 * 把行流合成事件流：[data, eventName]。
 * 允许最后一条事件没有空行分隔（上游收尾时常见）。
 */
export async function* sseEvents(body, maxBytes = LIMITS.maxUpstreamBytes) {
  let dataLines = []
  let eventName = ''
  for await (const line of sseLines(body, maxBytes)) {
    if (line === '') {
      if (dataLines.length || eventName) yield [dataLines.join('\n'), eventName]
      dataLines = []
      eventName = ''
      continue
    }
    if (line.startsWith(':')) continue
    const idx = line.indexOf(':')
    const field = idx < 0 ? line : line.slice(0, idx)
    let value = idx < 0 ? '' : line.slice(idx + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'data') dataLines.push(value)
    else if (field === 'event') eventName = value
  }
  if (dataLines.length || eventName) yield [dataLines.join('\n'), eventName]
}

/** 数值型耗时字段的严格校验：拒绝空串、NaN、inf、负值、指数溢出 */
function validElapsed(value) {
  if (value === null || value === undefined) return false
  if (typeof value === 'string' && !value.trim()) return false
  if (!['number', 'string'].includes(typeof value)) return false
  const text = String(value).trim()
  if (typeof value === 'string' && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return false
  const num = Number(text)
  return Number.isFinite(num) && num >= 0
}

/** 官方答案帧：type=answer 且带 exec_elapsed_secs 表示这一轮生成结束 */
function answerCompleted(node) {
  if (node?.type !== 'answer' || !('exec_elapsed_secs' in node)) return false
  if (!validElapsed(node.exec_elapsed_secs)) {
    throw upstreamError('上游返回了非法的答案完成标记。')
  }
  return true
}

function statusError(code, retryAfter) {
  const text = String(code)
  const status = ['401', '403', '429'].includes(text) ? Number(text) : 502
  const error = classifyStatus(status, '上游拒绝了这次聊天请求。')
  if (status === 429 && retryAfter && retryAfter.length <= 128) error.retryAfter = retryAfter
  return error
}

/**
 * 解析单帧。
 * @returns {{text?: string, finishReason?: string, waitForEof: boolean}}
 */
export function parseFrame(data, eventName = '', retryAfter = '') {
  const name = String(eventName).toLowerCase()
  const failedEvent = FAILED_NAMES.has(name)
  const trimmed = String(data ?? '').trim()

  if (failedEvent && (trimmed === '' || trimmed === '[DONE]')) {
    throw upstreamError('上游报告了流错误。')
  }
  if (trimmed === '[DONE]') return { finishReason: 'stop', waitForEof: false }
  if (KEEPALIVE_NAMES.has(name)) return { waitForEof: false }

  const terminal = TERMINAL_NAMES.has(name)
  if (!trimmed) {
    return { finishReason: terminal ? 'stop' : undefined, waitForEof: false }
  }

  let event
  try {
    event = JSON.parse(trimmed)
  } catch {
    throw upstreamError('上游返回了无法解析的 SSE JSON。')
  }
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw upstreamError('上游返回了非对象的 SSE 事件。')
  }

  const node = event.data
  const nodes = [event].concat(node && typeof node === 'object' && !Array.isArray(node) ? [node] : [])
  let finishReason = terminal ? 'stop' : undefined

  // 业务码先判：401/403/429 要保留原状态码，其余按 502
  for (const obj of nodes) {
    const code = obj?.code
    if (code === undefined || code === null) continue
    if (!OK_CODES.includes(String(code))) throw statusError(code, retryAfter)
  }
  if (failedEvent) throw upstreamError('上游报告了流错误。')

  for (const obj of nodes) {
    if (obj?.error && ![false, '', null, 0].includes(obj.error)) {
      if (typeof obj.error === 'object' && Object.keys(obj.error).length === 0) continue
      throw upstreamError('上游报告了流错误。')
    }
    if (obj?.success === false) throw upstreamError('上游报告了流错误。')
    const type = String(obj?.type ?? '').toLowerCase()
    if (FAILED_NAMES.has(type)) throw upstreamError('上游报告了流错误。')
    if (['done', 'finished', 'is_end', 'is_final'].some((key) => obj?.[key] === true)) finishReason = 'stop'
    if (TERMINAL_NAMES.has(type)) finishReason = 'stop'
    if (obj?.finish_reason !== undefined && obj.finish_reason !== null) {
      if (!FINISH_REASONS.has(obj.finish_reason)) throw upstreamError('上游返回了不支持的完成原因。')
      finishReason = obj.finish_reason
    }
  }

  // 元数据帧：可以带完成标记，但不许带正文
  const isMetadata = METADATA_TYPES.has(name)
    || nodes.some((obj) => METADATA_TYPES.has(String(obj?.type ?? '').toLowerCase()))
  if (isMetadata) return { finishReason, waitForEof: false }

  let waitForEof = false
  if (node && typeof node === 'object' && !Array.isArray(node) && answerCompleted(node)) {
    // 原生耗时完成标记早于 message_saved。像官方前端一样把这段收尾读完再结束。
    waitForEof = finishReason === undefined
    finishReason = finishReason ?? 'stop'
  }

  let text
  for (const obj of [...nodes].reverse()) {
    if (!obj || typeof obj !== 'object') continue
    for (const key of TEXT_KEYS) {
      if (obj[key] === undefined || obj[key] === null) continue
      if (typeof obj[key] !== 'string') throw upstreamError('上游返回了非文本的聊天内容。')
      if (obj[key]) { text = obj[key]; break }
    }
    if (text !== undefined) break
  }
  if (text === undefined && typeof node === 'string') text = node
  else if (node !== undefined && node !== null && typeof node !== 'object' && typeof node !== 'string') {
    throw upstreamError('上游返回了非法的 SSE data 对象。')
  }

  return { text, finishReason, waitForEof }
}
