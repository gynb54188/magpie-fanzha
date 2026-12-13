/**
 * 上游客户端：会话、聊天流、令牌续期、TTS、ASR、配额。
 *
 * 与 Python 版 client.py 的对应关系：
 *   AntiFraudClient            → createClient(binding)
 *   create_session             → createSession()
 *   request_chat_stream        → openChat()
 *   refresh_token_if_needed    → refreshOnce()
 *   synthesize_speech          → synthesize()
 *   transcribe_audio           → transcribe()
 *   fetch_usage                → fetchUsage()
 *
 * 令牌续期语义保持不变：
 *   · 同一套失败凭证进 5 秒冷却，冷却期内并发请求直接拿到同一个错误
 *   · 刷新成功才写盘；写盘失败不影响本次请求
 *   · 已经输出过正文的聊天不重试（重试会重复内容）
 */
import { mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'

import { BASE, LIMITS, OK_CODES, upstreamHeaders } from './config.mjs'
import { ProviderError, CODES, classifyStatus, timeoutError, internalError } from './errors.mjs'
import { readAllBytes, decodeBase64, splitTextForTts, concatenateWavStreams, chatKeyHash } from './utils.mjs'

export const TOKEN_STATE_PATH = join(homedir(), '.config', 'magpie', 'fanzha-token-state.json')

function cleanToken(value) {
  if (!value) return ''
  const text = String(value).trim()
  const parts = text.split(/\s+/)
  if (parts.length === 2 && parts[0].toLowerCase() === 'bearer') return parts[1].trim()
  return text
}

function bindingHash(binding) {
  return createHash('sha256')
    .update(`${binding.baseUrl}\u0000${cleanToken(binding.accessToken)}\u0000${cleanToken(binding.refreshToken)}`)
    .digest('hex')
}

function checkBusinessStatus(data, response) {
  const code = data?.code
  // 上游把真正的错因放在 message/msg/detail 里，必须原样带出去。
  // 写成「上游拒绝了这次请求」会把「登录已过期」「额度用完」「内容风控」全揉成一句话，没法排查。
  const upstreamMessage = String(data?.message ?? data?.msg ?? data?.detail ?? '').trim()
  if (code !== undefined && code !== null && !OK_CODES.includes(String(code))) {
    const status = ['401', '403', '429'].includes(String(code)) ? Number(code) : 502
    const error = classifyStatus(status, upstreamMessage || undefined)
    if (status === 429) {
      const retryAfter = response?.headers?.get?.('retry-after')
      if (retryAfter && retryAfter.length <= 128) error.retryAfter = retryAfter
    }
    throw error
  }
  if (data?.resultCode !== undefined && data.resultCode !== null && !OK_CODES.includes(String(data.resultCode))) {
    throw classifyStatus(502, upstreamMessage || undefined)
  }
  // 官方响应有两层信封：{ result: bool, succeed: bool, resultCode, data: {...} }
  if (typeof data?.result === 'boolean' && typeof data?.succeed === 'boolean' && 'resultCode' in data) {
    const inner = data.data
    if (inner && typeof inner === 'object' && inner.code !== undefined && !OK_CODES.includes(String(inner.code))) {
      throw classifyStatus(502, String(inner.message ?? upstreamMessage ?? '').trim() || undefined)
    }
  }
  if (data?.success === false || data?.result === false || data?.succeed === false || data?.error) {
    throw classifyStatus(502, upstreamMessage || undefined)
  }
}

export function createClient(binding, hooks = {}) {
  const log = hooks.log ?? (() => {})
  const onRotate = hooks.onRotate ?? (() => {})
  const statePath = hooks.statePath ?? TOKEN_STATE_PATH

  const state = {
    baseUrl: String(binding.baseUrl || BASE).replace(/\/+$/, ''),
    accessToken: cleanToken(binding.accessToken),
    refreshToken: cleanToken(binding.refreshToken),
    chatKey: String(binding.chatKey ?? '').trim(),
  }
  const hash = bindingHash(state)
  let refreshPromise = null
  let failure = null // { version, until, error }

  const urls = {
    session: `${state.baseUrl}/api/ai/create_session`,
    chat: `${state.baseUrl}/api/ai/chat?type=0`,
    refresh: `${state.baseUrl}/api/v1/user/token/refresh`,
    usage: `${state.baseUrl}/api/v1/conversations/usage`,
    tts: `${state.baseUrl}/zwuat/api/v1/transcription/tts/volcengine`,
    asr: `${state.baseUrl}/zwuat/api/v1/transcription/asr/audio`,
  }

  async function loadTokenState() {
    try {
      const text = await readFile(statePath, 'utf8')
      if (text.length > 65536) return
      const data = JSON.parse(text)
      if (!data || typeof data !== 'object' || data.binding !== hash) return
      const access = cleanToken(data.access_token)
      if (!access) return
      state.accessToken = access
      if (typeof data.refresh_token === 'string') state.refreshToken = cleanToken(data.refresh_token)
    } catch {
      /* 没有状态文件、或文件坏了：用配置里的凭证继续 */
    }
  }

  async function saveTokenState() {
    const payload = JSON.stringify({
      binding: hash,
      access_token: state.accessToken,
      refresh_token: state.refreshToken,
    })
    const temp = `${statePath}.${process.pid}.tmp`
    try {
      await mkdir(dirname(statePath), { recursive: true, mode: 0o700 })
      await writeFile(temp, payload, { encoding: 'utf8', mode: 0o600 })
      await rename(temp, statePath)
    } catch (error) {
      try { await unlink(temp) } catch { /* 临时文件没建起来 */ }
      log('warn', `刷新后的令牌没能写盘：${error?.message ?? error}`)
    }
  }

  function requireToken() {
    if (!state.accessToken) {
      throw new ProviderError('还没有配置反诈平台访问令牌，请重新登录这个账号。', 401, CODES.signInRequired, { signIn: 'expired' })
    }
    return state.accessToken
  }

  async function timedFetch(url, init, timeoutMs) {
    const signal = init.signal ?? AbortSignal.timeout(timeoutMs)
    try {
      return await fetch(url, { ...init, signal })
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        if (init.signal?.aborted) throw error
        throw timeoutError('等待上游响应超时。')
      }
      throw new ProviderError(`无法连接上游：${error?.message ?? error}`, 502, CODES.upstreamUnavailable)
    }
  }

  async function readJson(response, maxBytes = LIMITS.maxUpstreamBytes) {
    if (!response.ok) throw classifyStatus(response.status, `上游返回 ${response.status}。`)
    const bytes = await readAllBytes(response, maxBytes)
    let data
    try {
      data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    } catch {
      throw new ProviderError('上游返回了无法解析的 JSON。', 502, CODES.upstreamError)
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new ProviderError('上游返回了非对象的 JSON。', 502, CODES.upstreamError)
    }
    checkBusinessStatus(data, response)
    return data
  }

  async function jsonRequest(method, url, { body, timeoutMs = LIMITS.shortTimeoutMs, token, signal, multipart } = {}) {
    const headers = upstreamHeaders(token ?? requireToken(), { json: !multipart, chatKey: '' })
    if (multipart) delete headers['content-type']
    const init = { method, headers, signal }
    if (body !== undefined) {
      init.body = multipart ? body : JSON.stringify(body)
      if (!multipart) headers['content-type'] = 'application/json'
    }
    const response = await timedFetch(url, init, timeoutMs)
    return readJson(response)
  }

  async function refreshOnce(failedToken) {
    if (failedToken !== undefined && failedToken !== state.accessToken) return true
    if (!state.refreshToken) return false
    const version = `${state.accessToken}\u0000${state.refreshToken}`
    if (failure && failure.version === version && Date.now() < failure.until) throw failure.error

    if (!refreshPromise) {
      refreshPromise = (async () => {
        let data
        try {
          data = await jsonRequest('POST', urls.refresh, {
            body: {}, token: state.refreshToken, timeoutMs: LIMITS.shortTimeoutMs,
          })
        } catch (error) {
          const wrapped = error instanceof ProviderError
            ? error
            : new ProviderError(String(error?.message ?? error), 502, CODES.upstreamError)
          failure = { version, until: Date.now() + 5000, error: wrapped }
          throw wrapped
        }
        const tokens = data?.data
        if (!tokens || typeof tokens !== 'object') {
          const error = new ProviderError('上游令牌刷新没有返回凭证。', 502, CODES.upstreamError)
          failure = { version, until: Date.now() + 5000, error }
          throw error
        }
        const access = cleanToken(tokens.access_token ?? tokens.accessToken)
        const refresh = tokens.refresh_token ?? tokens.refreshToken
        if (!access) {
          const error = new ProviderError('上游令牌刷新没有给出 access token。', 502, CODES.upstreamError)
          failure = { version, until: Date.now() + 5000, error }
          throw error
        }
        state.accessToken = access
        if (typeof refresh === 'string' && cleanToken(refresh)) state.refreshToken = cleanToken(refresh)
        failure = null
        await saveTokenState()
        onRotate({ accessToken: state.accessToken, refreshToken: state.refreshToken })
        log('info', '反诈平台访问令牌已刷新。')
        return true
      })().finally(() => { refreshPromise = null })
    }
    return refreshPromise
  }

  /** 带一次续期重试的请求；只在 401 且未输出过内容时重试 */
  async function withRefresh(run) {
    let token = requireToken()
    try {
      return await run(token)
    } catch (error) {
      if (error?.status !== 401) throw error
      const rotated = await refreshOnce(token)
      if (!rotated) throw error
      return run(state.accessToken)
    }
  }

  async function createSession() {
    return withRefresh(async (token) => {
      const data = await jsonRequest('POST', urls.session, { body: {}, token })
      let session = data?.data
      if (session && typeof session === 'object') {
        session = session.data ?? session.session_id ?? session.conversation_id
      }
      if (typeof session !== 'string' || !session.trim()) {
        throw internalError('上游没有返回有效的会话 ID。')
      }
      return session.trim()
    })
  }

  /**
   * 打开聊天流。
   * @returns {Promise<Response>} 已确认是 text/event-stream 的响应
   */
  async function openChat(sessionId, prompt, files, options = {}) {
    const {
      deep = false, english = false, temperature = 0.1, maxTokens = 2048, signal,
    } = options
    let answerMode = 'normal'
    if (english && deep) answerMode = 'english_detailed'
    else if (english) answerMode = 'english'
    else if (deep) answerMode = 'detailed'

    const payload = {
      conversation_id: sessionId,
      session_id: sessionId,
      text: prompt,
      query: prompt,
      stream: true,
      version: 2,
      max_tokens: maxTokens,
      using_context: true,
      temperature: String(temperature),
      files,
      model_name: '',
      answer_mode: answerMode,
    }
    if (deep) payload.params = { special_type: 'xxhd' }

    const attempt = async (token) => {
      // X-Chat-Key：账号里手动填过就用账号的，否则用前端那套算法现算。
      // 0.2.0 不带这个头，赌上游不校验；0.2.1 起固定带，和前端的请求对齐。
      const headers = upstreamHeaders(token, { json: true, chatKey: state.chatKey || chatKeyHash() })
      const response = await timedFetch(urls.chat, {
        method: 'POST', headers, body: JSON.stringify(payload), signal,
      }, LIMITS.chatIdleTimeoutMs)
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        throw classifyStatus(response.status, detail.slice(0, 300) || `上游返回 ${response.status}。`)
      }
      const type = String(response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
      if (type !== 'text/event-stream') {
        // 非流式响应体里可能是业务错误，读完再报，别把 JSON 当事件流解析
        const text = await response.text().catch(() => '')
        let message = '上游没有返回事件流。'
        try {
          const parsed = JSON.parse(text)
          if (parsed?.message) message = String(parsed.message).slice(0, 300)
          checkBusinessStatus(parsed, response)
        } catch (error) {
          if (error instanceof ProviderError) throw error
        }
        throw new ProviderError(message, 502, CODES.upstreamError)
      }
      return response
    }

    let token = requireToken()
    try {
      return await attempt(token)
    } catch (error) {
      if (error?.status !== 401) throw error
      const rotated = await refreshOnce(token)
      if (!rotated) throw error
      return attempt(state.accessToken)
    }
  }

  async function synthesize(text, voice) {
    const input = String(text ?? '')
    if (!input.trim()) throw new ProviderError('语音合成输入不能为空。', 400, CODES.invalidRequest, { param: 'input' })
    if (input.length > LIMITS.maxTtsChars) {
      throw new ProviderError(`语音合成输入超过 ${LIMITS.maxTtsChars} 字符上限。`, 400, CODES.invalidRequest, { param: 'input' })
    }
    const parts = []
    let total = 0
    for (const chunk of splitTextForTts(input, LIMITS.ttsChunkChars)) {
      if (!chunk.trim()) continue
      const data = await withRefresh((token) => jsonRequest('POST', urls.tts, {
        body: { text: chunk, voice_type: voice || 'mandarin' },
        token,
        timeoutMs: LIMITS.ttsTimeoutMs,
      }))
      const encoded = data?.data?.audio
      if (typeof encoded !== 'string' || !encoded) {
        throw new ProviderError('上游没有返回音频分片。', 502, CODES.upstreamError)
      }
      const bytes = decodeBase64(encoded)
      if (!bytes || bytes.length === 0) {
        throw new ProviderError('上游返回了非法的音频编码。', 502, CODES.upstreamError)
      }
      total += bytes.length
      if (total > LIMITS.maxUpstreamBytes) {
        throw new ProviderError('上游音频超过了配置的字节上限。', 502, CODES.upstreamError)
      }
      parts.push(bytes)
    }
    return concatenateWavStreams(parts)
  }

  async function transcribe(bytes, filename, contentType) {
    const form = new FormData()
    form.append('fileType', 'audio')
    form.append('file', new Blob([bytes], { type: contentType }), filename)
    const data = await withRefresh((token) => jsonRequest('POST', urls.asr, {
      body: form, token, multipart: true, timeoutMs: LIMITS.asrTimeoutMs,
    }))
    const text = data?.data
    if (typeof text !== 'string') {
      throw new ProviderError('上游返回了非法的转写结果。', 502, CODES.upstreamError)
    }
    return text
  }

  async function fetchUsage() {
    return withRefresh((token) => jsonRequest('GET', urls.usage, {
      token, timeoutMs: LIMITS.usageTimeoutMs,
    }))
  }

  return {
    get accessToken() { return state.accessToken },
    get refreshToken() { return state.refreshToken },
    get baseUrl() { return state.baseUrl },
    loadTokenState,
    createSession,
    openChat,
    synthesize,
    transcribe,
    fetchUsage,
    refreshOnce,
  }
}
