/**
 * 错误码词表（与 magpie ERROR-CODES.md §3 冻结表一致）。
 *
 * 一条错误必须同时说清三件事：
 *   status  —— 宿主据此决定换号 / 换模型 / 退出 / 标记账号
 *   code    —— 程序按词分支
 *   message —— 人和 agent 读的原文（保留上游措辞，不许写成「服务异常」）
 */
export const CODES = Object.freeze({
  signInRequired: 'sign_in_required',
  sessionExpired: 'session_expired',
  auditBlocked: 'audit_blocked',
  invalidRequest: 'invalid_request',
  modelNotFound: 'model_not_found',
  concurrencyConflict: 'concurrency_conflict',
  rateLimited: 'rate_limited',
  upstreamUnavailable: 'upstream_unavailable',
  upstreamTimeout: 'upstream_timeout',
  upstreamError: 'upstream_error',
  internalError: 'internal_error',
  notImplemented: 'not_implemented',
})

const TYPE_OF = {
  sign_in_required: 'authentication_error',
  session_expired: 'authentication_error',
  audit_blocked: 'invalid_request_error',
  invalid_request: 'invalid_request_error',
  model_not_found: 'invalid_request_error',
  concurrency_conflict: 'conflict_error',
  rate_limited: 'rate_limit_error',
  upstream_unavailable: 'upstream_error',
  upstream_timeout: 'upstream_timeout',
  upstream_error: 'upstream_error',
  internal_error: 'internal_error',
  not_implemented: 'not_implemented',
}

export class ProviderError extends Error {
  /**
   * @param {string} message 给人看的一句话；保留上游原文
   * @param {number} status HTTP 状态码，宿主唯一判据
   * @param {string} code CODES 里的稳定词
   * @param {object} extra 额外字段：{ signIn, resetsAt, param, cause }
   */
  constructor(message, status = 502, code = CODES.upstreamError, extra = {}) {
    super(String(message))
    this.name = 'ProviderError'
    this.status = status
    this.code = code
    this.type = TYPE_OF[code] ?? 'upstream_error'
    Object.assign(this, extra)
  }
}

/** OpenAI 兼容错误体：{ error: { message, type, code, status } } */
export function errorBody(error) {
  const status = Number.isInteger(error?.status) ? error.status : 502
  const code = error?.code ?? CODES.upstreamError
  return {
    error: {
      message: String(error?.message ?? '上游返回了未分类错误。'),
      type: TYPE_OF[code] ?? error?.type ?? 'upstream_error',
      code,
      status,
    },
  }
}

export function errorResponse(error) {
  const body = errorBody(error)
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  // 非登录问题的 401 必须带这个头，否则宿主会把这个账号标成「需要重新登录」。
  if (body.error.status === 401 && error?.signIn === 'kept') headers['x-magpie-sign-in'] = 'kept'
  if (error?.resetsAt) headers['retry-after'] = String(Math.max(1, Math.ceil((new Date(error.resetsAt).getTime() - Date.now()) / 1000)))
  return new Response(JSON.stringify(body), { status: body.error.status, headers })
}

/** 上游 HTTP 状态 → 本插件的 (status, code) */
export function classifyStatus(status, detail) {
  if (status === 401) return new ProviderError(detail || '上游拒绝了访问令牌（401）。', 401, CODES.sessionExpired, { signIn: 'expired' })
  if (status === 403) return new ProviderError(detail || '上游拒绝了这次请求（403），可能是内容风控或来源限制。', 403, CODES.auditBlocked)
  if (status === 429) return new ProviderError(detail || '上游限流（429）。', 429, CODES.rateLimited)
  if (status === 404) return new ProviderError(detail || '上游没有这个端点（404）。', 404, CODES.upstreamError)
  if (status >= 500) return new ProviderError(detail || `上游返回 ${status}。`, 503, CODES.upstreamUnavailable)
  if (status >= 400) return new ProviderError(detail || `上游返回 ${status}。`, 400, CODES.invalidRequest)
  return new ProviderError(detail || `上游返回了未预期的 ${status}。`, 502, CODES.upstreamError)
}

export function timeoutError(message = '等待上游响应超时。') {
  return new ProviderError(message, 504, CODES.upstreamTimeout)
}

export function upstreamError(message = '上游返回了未分类错误。') {
  return new ProviderError(message, 502, CODES.upstreamError)
}

export function internalError(message) {
  return new ProviderError(message, 502, CODES.internalError)
}

export function invalidRequest(message, param) {
  return new ProviderError(message, 400, CODES.invalidRequest, param ? { param } : {})
}
