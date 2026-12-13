/**
 * 常量与资源上限。
 *
 * 这些值全部来自原 Python 服务的 config.py，一处集中，别散落在业务代码里。
 * 改了上游地址只需要动 BASE。
 */

/** 上游政务站点。令牌、会话、配额都打到这里。 */
export const BASE = 'https://xzfzznt.gaj.sh.gov.cn'

/**
 * 上游认证签名密钥。
 *
 * 从官方前端 chunk 里还原出来的（不是猜的）。前端把三段字符数组做 `c - 3` 位移后拼接：
 *   SEG1 "znt-" + SEG3 [100,120,119,107,48,53,51,53,57]-3 = "auth-2026" + reverse(SEG2 "11-") = "-11"
 *   → znt-auth-2026-11
 * 只对下面 AUTH_PATHS 里的路径需要；其它接口不带也行。
 *
 * 上游换密钥时改这一行即可，前端 chunk 里搜 `buildAuthSecret` 能找到新的数组。
 */
export const AUTH_SECRET = 'znt-auth-2026-11'

/**
 * 聊天请求头 `X-Chat-Key` 的密钥。
 *
 * 官方网页每次聊天都会带这个头（sha256(密钥) 的十六进制），插件 0.2.0 默认不发，
 * 赌的是「旧接口不带也能聊」。前端源码对照下来这里没有例外：生产环境走
 * `/sse/api/ai/chat` 的分支一律带 X-Chat-Key，所以 0.2.1 起固定发送。
 *
 * 还原方式同 AUTH_SECRET：SEG1 "znt-" + SEG3 [102,107,100,119,48,53,51,53,57]-3
 * = "chat-2026" + reverse(SEG2 "90-") = "-09" → znt-chat-2026-09
 */
export const CHAT_SECRET = 'znt-chat-2026-09'

/** 需要 X-Auth-Timestamp / X-Auth-Key 签名的路径（前端 PROTECTED_AUTH_PATHS） */
export const AUTH_PATHS = Object.freeze([
  '/api/v1/user/login',
  '/api/v1/user/register',
  '/api/v1/user/sms/send',
  '/api/v1/user/email/send',
  '/api/v1/user/email/send-code',
  '/api/v1/user/email/login',
  '/api/v1/user/password/reset',
])

/** magpie 侧看到的假 base：loader.fetch 会拦下所有发往这里的请求。 */
export const LOCAL_BASE = 'https://fanzha.magpie.local/v1'

export const PROVIDER = 'fanzha'

export const LIMITS = Object.freeze({
  /** 完整聊天历史 + 附件 URL 的字符上限 */
  maxChatChars: 128000,
  /** 单次语音合成输入字符上限 */
  maxTtsChars: 20000,
  /** 上游单个 JSON / 完整聊天流 / 合成音频的字节上限 */
  maxUpstreamBytes: 8 * 1024 * 1024,
  /** 单个 ASR 上传文件字节上限 */
  maxAudioUploadBytes: 25 * 1024 * 1024,
  /** TTS 分段长度，按标点优先切 */
  ttsChunkChars: 150,
  /** 建会话、刷新令牌这类短请求超时 */
  shortTimeoutMs: 15000,
  /** 配额查询超时 */
  usageTimeoutMs: 10000,
  /** TTS 单段超时 */
  ttsTimeoutMs: 30000,
  /** ASR 超时 */
  asrTimeoutMs: 60000,
  /** 聊天流静默多久算卡死（不是总时长；长回答可以一直流） */
  chatIdleTimeoutMs: 180000,
  /** 上游流里读不到字节时的兜底空转上限 */
  chatMaxMs: 30 * 60 * 1000,
})

/**
 * 模型表。第一项是 (deep, english)，决定 answer_mode 与 params.special_type。
 * 顺序与原服务 CHAT_MODELS 一致；gpt-4o-mini 是兼容别名。
 */
export const CHAT_MODELS = Object.freeze({
  'fanzha-ai': { deep: false, english: false, name: '反诈 AI', context: 32000 },
  'fanzha-ai-deep': { deep: true, english: false, name: '反诈 AI 深度研判', context: 32000 },
  'fanzha-ai-en': { deep: false, english: true, name: '反诈 AI 国际版', context: 32000 },
  'fanzha-ai-en-deep': { deep: true, english: true, name: '反诈 AI 国际版深度研判', context: 32000 },
  'gpt-4o-mini': { deep: false, english: false, name: '反诈 AI (gpt-4o-mini 别名)', context: 32000 },
})

/** 语音合成音色。六个 OpenAI 兼容名映射到普通话，不代表复刻同名音色。 */
export const TTS_VOICES = Object.freeze([
  'mandarin', 'shanghainese', 'dongbei', 'guangxi', 'chongqing', 'english',
])

export const VOICE_ALIASES = Object.freeze({
  alloy: 'mandarin', echo: 'mandarin', fable: 'mandarin',
  onyx: 'mandarin', nova: 'mandarin', shimmer: 'mandarin',
})

export const AUDIO_EXTENSIONS = Object.freeze([
  '.flac', '.mp3', '.mp4', '.mpeg', '.mpga', '.m4a', '.ogg', '.wav', '.webm',
])

export const AUDIO_MIME_TYPES = Object.freeze([
  'audio/flac', 'audio/x-flac', 'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/m4a',
  'audio/x-m4a', 'audio/ogg', 'application/ogg', 'audio/wav', 'audio/x-wav',
  'audio/wave', 'audio/vnd.wave', 'audio/webm', 'video/mp4', 'video/mpeg', 'video/webm',
])

/** 上游网页实际发送的请求头。缺了 Origin/Referer/channel 会被当成非网页来源。 */
export function upstreamHeaders(token, { json = true, chatKey = '' } = {}) {
  const headers = {
    authorization: `Bearer ${String(token).trim()}`,
    origin: BASE,
    referer: `${BASE}/`,
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    accept: 'text/event-stream, application/json, */*',
    channel: 'web',
  }
  if (json) headers['content-type'] = 'application/json'
  if (chatKey) headers['x-chat-key'] = chatKey
  return headers
}

/** 业务层成功码。上游混用 code / resultCode，值都在这三个里。 */
export const OK_CODES = Object.freeze(['0', '200', '10000'])
