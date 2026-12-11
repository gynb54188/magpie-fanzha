/**
 * 上游账号登录：密码登录 + 邮箱验证码注册。
 *
 * 为什么要走这条路（实测结论，见 docs/maintenance.md）：
 * 官方网页的注册页有一个滑动验证，它靠浏览器环境判定，脚本拖不动。
 * 但**登录接口本身不校验滑块**——带正确的请求签名直接 POST 就能拿到令牌：
 *
 *   POST /api/v1/user/login      { email | phone, password: sha256(明文), remember_me }
 *     → { code: 200, data: { access_token, refresh_token, ... } }
 *
 * 注册同理，只要邮箱能收到验证码：
 *
 *   POST /api/v1/user/email/send { email, scene: "register" }   → 发验证码
 *   POST /api/v1/user/register   { email, password, nickname, code, scene } → 建号
 *
 * 唯一的前置是请求签名，从官方前端算出来的（不是猜的）：
 *
 *   X-Auth-Timestamp: 秒级时间戳
 *   X-Auth-Key:       HMAC-SHA256("znt-auth-2026-11", `${timestamp}|${path}`) 的十六进制
 *
 * 只对 PROTECTED_AUTH_PATHS 里的路径需要，其它接口不带也行。
 */
import { createHash, createHmac } from 'node:crypto'

import { BASE, AUTH_SECRET, AUTH_PATHS, LIMITS } from './config.mjs'
import { ProviderError, CODES, classifyStatus } from './errors.mjs'

/** 上游要求密码先做一次 sha256，再放进 password 字段 */
export function hashPassword(plain) {
  return createHash('sha256').update(String(plain), 'utf8').digest('hex')
}

/** 认证路径的签名头；非认证路径返回空对象 */
export function authHeaders(path, now = Date.now()) {
  const clean = String(path).split('?')[0]
  const matched = AUTH_PATHS.find((p) => clean === p || clean.endsWith(p))
  if (!matched) return {}
  const timestamp = Math.floor(now / 1000).toString()
  const key = createHmac('sha256', AUTH_SECRET).update(`${timestamp}|${matched}`).digest('hex')
  return { 'X-Auth-Timestamp': timestamp, 'X-Auth-Key': key }
}

async function post(path, body, { timeoutMs = LIMITS.shortTimeoutMs } = {}) {
  let response
  try {
    response = await fetch(`${BASE}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: BASE,
        referer: `${BASE}/`,
        channel: 'web',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        ...authHeaders(path),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new ProviderError('连接上游超时，检查网络或把政务域名设为直连。', 504, CODES.upstreamTimeout)
    }
    throw new ProviderError(`无法连接上游：${error?.message ?? error}`, 502, CODES.upstreamUnavailable)
  }

  // 上游把业务错误也放在 HTTP 200 里，所以状态码不能只看 HTTP
  let payload = null
  try {
    payload = await response.json()
  } catch {
    throw new ProviderError(`上游返回了无法解析的响应（HTTP ${response.status}）。`, 502, CODES.upstreamError)
  }
  const code = Number(payload?.code ?? response.status)
  if (code !== 200) {
    const message = String(payload?.message ?? payload?.msg ?? '').trim()
    // 账号密码错误 → 401，让宿主知道该重新登录；其它按上游故障处理
    if (/密码错误|账号不存在|邮箱或密码|手机号或密码/.test(message)) {
      throw new ProviderError(message, 401, CODES.signInRequired, { signIn: 'expired' })
    }
    if (/验证码/.test(message)) {
      throw new ProviderError(message, 400, CODES.invalidRequest)
    }
    if (/频率|频繁|限流|too many/i.test(message)) {
      throw new ProviderError(message, 429, CODES.rateLimited)
    }
    throw new ProviderError(message || `上游返回 code=${code}`, code === 400 ? 400 : 502, code === 400 ? CODES.invalidRequest : CODES.upstreamError)
  }
  return payload
}

/**
 * 密码登录。
 * @param {{account: string, password: string}} input account 可以是邮箱或手机号
 * @returns {Promise<{accessToken: string, refreshToken: string, email: string, nickname: string}>}
 */
export async function passwordLogin(input) {
  const account = String(input?.account ?? '').trim()
  const password = String(input?.password ?? '')
  if (!account) throw new ProviderError('账号不能为空。', 400, CODES.invalidRequest, { param: 'account' })
  if (!password) throw new ProviderError('密码不能为空。', 400, CODES.invalidRequest, { param: 'password' })

  const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account)
  const isPhone = /^1[3-9]\d{9}$/.test(account)
  if (!isEmail && !isPhone) {
    throw new ProviderError('账号要填邮箱或 11 位手机号。', 400, CODES.invalidRequest, { param: 'account' })
  }

  const body = { password: hashPassword(password), remember_me: false }
  if (isEmail) body.email = account
  else body.phone = account

  const payload = await post('/api/v1/user/login', body)
  const data = payload?.data ?? {}
  const accessToken = data.access_token ?? data.token
  if (typeof accessToken !== 'string' || !accessToken) {
    throw new ProviderError('登录成功但上游没有返回访问令牌。', 502, CODES.internalError)
  }
  return {
    accessToken,
    refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : '',
    email: typeof data.email === 'string' ? data.email : (isEmail ? account : ''),
    nickname: typeof data.nickname === 'string' ? data.nickname : '',
  }
}

/** 发邮箱验证码，用于注册或找回密码 */
export async function sendEmailCode(email, scene = 'register') {
  const value = String(email ?? '').trim()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    throw new ProviderError('邮箱格式不对。', 400, CODES.invalidRequest, { param: 'email' })
  }
  await post('/api/v1/user/email/send', { email: value, scene })
  return true
}

/**
 * 用邮箱验证码注册。
 * @param {{email, password, nickname, code}} input
 */
export async function registerByEmail(input) {
  const email = String(input?.email ?? '').trim()
  const password = String(input?.password ?? '')
  const nickname = String(input?.nickname ?? '').trim()
  const code = String(input?.code ?? '').trim()

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ProviderError('邮箱格式不对。', 400, CODES.invalidRequest, { param: 'email' })
  }
  if (password.length < 6 || password.length > 20) {
    throw new ProviderError('密码要 6 到 20 位。', 400, CODES.invalidRequest, { param: 'password' })
  }
  if (!nickname) throw new ProviderError('昵称不能为空。', 400, CODES.invalidRequest, { param: 'nickname' })
  if (!/^\d{4,8}$/.test(code)) throw new ProviderError('验证码应为 4-8 位数字。', 400, CODES.invalidRequest, { param: 'code' })

  await post('/api/v1/user/register', {
    email,
    password: hashPassword(password),
    nickname,
    code,
    scene: 'register',
  })
  // 注册成功后上游不返回令牌，直接再登录一次拿
  return passwordLogin({ account: email, password })
}

/** 读一次账号信息，用于确认令牌有效并拿昵称 */
export async function fetchProfile(accessToken) {
  let response
  try {
    response = await fetch(`${BASE}/api/v1/user/me`, {
      headers: {
        authorization: `Bearer ${String(accessToken).trim()}`,
        origin: BASE,
        referer: `${BASE}/`,
        channel: 'web',
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(LIMITS.shortTimeoutMs),
    })
  } catch (error) {
    throw new ProviderError(`无法连接上游：${error?.message ?? error}`, 502, CODES.upstreamUnavailable)
  }
  if (!response.ok) throw classifyStatus(response.status, `上游返回 ${response.status}。`)
  const payload = await response.json().catch(() => null)
  if (Number(payload?.code) !== 200) {
    throw new ProviderError(String(payload?.message ?? '读取账号信息失败。'), 502, CODES.upstreamError)
  }
  return payload.data ?? {}
}
