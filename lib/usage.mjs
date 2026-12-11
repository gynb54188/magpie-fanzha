/**
 * 配额 → magpie 的 usage 窗口。
 *
 * 上游 /api/v1/conversations/usage 返回：
 *   { code, data: { remaining, used, limit, banned, exceeded, ban_ttl?, role? } }
 *
 * magpie 的窗口语义（HOOKS 十一）：
 *   used 是必填，0-100 的百分比，超额时 >100；它同时是路由排序输入。
 *   没有 used 的窗口是纯文本窗口，路由不计入。
 *   aside: true 的窗口路由一律跳过——所以主窗口绝不能标 aside，否则这个号在路由里等于不存在。
 *   resetsAt 必须是 ISO 字符串或数字；上游给空格分隔的时间一律本地拆字段再重建。
 */
import { CODES } from './errors.mjs'

const MAX_SAFE = Number.MAX_SAFE_INTEGER

function quotaNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value < 0 || value > MAX_SAFE) return null
  return value
}

/** 校验上游配额响应；不完整就返回 null，由调用方显示「状态未知」 */
export function readQuota(raw) {
  if (!raw || typeof raw !== 'object') return null
  const data = raw.data
  if (!data || typeof data !== 'object') return null
  const remaining = quotaNumber(data.remaining)
  const used = quotaNumber(data.used)
  const limit = quotaNumber(data.limit)
  if (remaining === null || used === null || limit === null) return null
  if (typeof data.banned !== 'boolean' || typeof data.exceeded !== 'boolean') return null
  if (remaining > limit) return null
  if (data.ban_ttl !== undefined && data.ban_ttl !== null && quotaNumber(data.ban_ttl) === null) return null
  return {
    remaining,
    used,
    limit,
    banned: data.banned,
    exceeded: data.exceeded,
    banTtl: quotaNumber(data.ban_ttl ?? 0) ?? 0,
    role: typeof data.role === 'string' && data.role ? data.role : 'UNKNOWN',
  }
}

function percent(used, limit) {
  if (!(limit > 0)) return 0
  if (used >= limit) return 100
  return Math.round((used / limit) * 100)
}

/**
 * 组装 magpie 的 usage 返回值。
 * @returns {{plan?: string, user?: string, error?: string, windows: Array, signIn?: string}}
 */
export function buildUsage(quota, account) {
  if (!quota) {
    return { error: '上游返回的配额数据不完整，暂时无法确认剩余额度。', windows: [] }
  }

  const usedPercent = percent(quota.used, quota.limit)
  const windows = [{
    name: '周期提问额度',
    // used 必填：它是路由排序输入，缺了 magpie 会把这条窗口当成纯文本
    used: usedPercent,
    amount: quota.used,
    limit: quota.limit,
    unit: '次',
    display: `${quota.used} / ${quota.limit} 次`,
  }]

  if (quota.banned && quota.banTtl > 0) {
    windows.push({
      name: '安全封禁',
      used: 100,
      aside: true,
      display: `封禁中，约 ${Math.ceil(quota.banTtl / 60)} 分钟后解除`,
    })
  }

  const result = {
    plan: quota.role === 'UNKNOWN' ? '反诈 AI' : `反诈 AI · ${quota.role}`,
    windows,
  }
  if (account?.name) result.user = account.name
  if (quota.exceeded || quota.remaining === 0) {
    result.error = '本周期的提问额度已用完，等额度重置后再试。'
  }
  return result
}

export function quotaError(error) {
  return {
    error: String(error?.message ?? error).slice(0, 300),
    windows: [],
    ...(error?.code === CODES.sessionExpired || error?.signIn ? { signIn: 'expired' } : {}),
  }
}
