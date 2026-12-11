/**
 * 入口：把反诈 AI 平台包成 magpie 的 provider 插件。
 *
 * magpie ──HTTP──> 本插件（loader.fetch 拦住所有发往 LOCAL_BASE 的请求）
 *                        │
 *                        └─ create_session / api/ai/chat?type=0（SSE）
 *                           token/refresh · conversations/usage
 *                           tts/volcengine · asr/audio
 *
 * 与「本地反代 + OpenAI 兼容客户端」的区别：没有端口、没有进程要养、
 * 令牌归 magpie 的账号体系管，配额直接进宿主的路由与看板。
 */
import { LOCAL_BASE, PROVIDER, CHAT_MODELS, BASE } from './lib/config.mjs'
import { ProviderError, CODES, errorResponse } from './lib/errors.mjs'
import { createClient } from './lib/client.mjs'
import { handleChat } from './lib/chat.mjs'
import { handleSpeech, handleTranscription } from './lib/audio.mjs'
import { buildUsage, quotaError, readQuota } from './lib/usage.mjs'
import { passwordLogin, registerByEmail, sendEmailCode, fetchProfile } from './lib/login.mjs'

/** 未登录时也要有模型条目，否则供应商那一行显示 0 models */
export function staticModels() {
  const out = {}
  for (const [id, info] of Object.entries(CHAT_MODELS)) {
    out[id] = {
      id,
      providerID: PROVIDER,
      name: info.name,
      api: { id, url: LOCAL_BASE, npm: '@ai-sdk/openai-compatible' },
      status: 'active',
      headers: {},
      options: {},
      // 反诈平台按账号配额计费，没有每百万 token 的单价；填 0 而不是编价格
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      limit: { context: info.context, output: 8192 },
      // 上游只吃文本 + 图片附件 URL；音频/视频/PDF 没有对应通道
      modalities: { input: ['text', 'image'], output: ['text'] },
      capabilities: {
        temperature: true,
        reasoning: info.deep,
        attachment: true,
        toolcall: true,
        input: { text: true, image: true, audio: false, video: false, pdf: false },
        output: { text: true, image: false, audio: false, video: false, pdf: false },
        interleaved: false,
      },
      release_date: '',
      variants: info.deep ? { deep: { reasoningEffort: 'high' } } : {},
    }
  }
  return out
}

export function buildProvider() {
  return {
    name: '国家反诈 AI',
    npm: '@ai-sdk/openai-compatible',
    api: LOCAL_BASE,
  }
}

const ICON = 'data:image/svg+xml;base64,' + Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
  + '<rect width="64" height="64" rx="14" fill="#1d4ed8"/>'
  + '<path d="M32 12l16 6v12c0 11-7 18-16 22-9-4-16-11-16-22V18z" fill="#fff" opacity=".94"/>'
  + '<path d="M32 22v10m0 6v2" stroke="#1d4ed8" stroke-width="4" stroke-linecap="round"/>'
  + '</svg>',
).toString('base64')

function readBinding(auth) {
  if (auth?.type !== 'api' || typeof auth.key !== 'string' || !auth.key) {
    throw new ProviderError('这个账号还没有登录反诈平台，请重新登录。', 401, CODES.signInRequired, { signIn: 'expired' })
  }
  let binding
  try {
    binding = JSON.parse(auth.key)
  } catch {
    throw new ProviderError('保存的账号信息已损坏，请重新登录。', 401, CODES.signInRequired, { signIn: 'expired' })
  }
  if (!binding || typeof binding.accessToken !== 'string' || !binding.accessToken) {
    throw new ProviderError('保存的账号缺少访问令牌，请重新登录。', 401, CODES.signInRequired, { signIn: 'expired' })
  }
  return {
    baseUrl: typeof binding.baseUrl === 'string' && binding.baseUrl ? binding.baseUrl : BASE,
    accessToken: binding.accessToken,
    refreshToken: typeof binding.refreshToken === 'string' ? binding.refreshToken : '',
    chatKey: typeof binding.chatKey === 'string' ? binding.chatKey : '',
  }
}

export default async function FanzhaPlugin(input = {}) {
  const log = (level, message) => {
    try { input?.client?.app?.log?.({ body: { service: 'fanzha', level, message } }) } catch { /* 宿主没给日志通道 */ }
  }

  /** 账号 → 客户端。按令牌缓存，令牌轮换后重建。 */
  const clients = new Map()

  function clientFor(binding) {
    const key = `${binding.baseUrl}\u0000${binding.accessToken}\u0000${binding.refreshToken}`
    let client = clients.get(key)
    if (!client) {
      client = createClient(binding, { log })
      clients.set(key, client)
    }
    return client
  }

  async function clientFromAuth(getAuth) {
    const binding = readBinding(await getAuth())
    const client = clientFor(binding)
    await client.loadTokenState()
    return client
  }

  return {
    // ------------------------------------------------------------ 供应商与模型
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= buildProvider()
      cfg.provider[PROVIDER].models ??= staticModels()
    },

    // ---------------------------------------------------------------- 登录
    auth: {
      provider: PROVIDER,
      icon: ICON,
      // 上游按账号串行处理同一会话，并发高了会互相干扰
      maxConcurrency: 1,
      methods: [
        // ① 账号密码登录（推荐）：直接打上游登录接口，不走浏览器、不过滑块
        {
          type: 'api',
          label: '账号密码登录',
          placeholder: '邮箱或 11 位手机号',
          prompts: [
            {
              type: 'text',
              key: 'account',
              message: '账号（注册时用的邮箱或手机号）',
              placeholder: 'you@example.com 或 13800138000',
              validate: (value) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value ?? '').trim()) || /^1[3-9]\d{9}$/.test(String(value ?? '').trim()))
                ? undefined
                : '填邮箱或 11 位手机号。',
            },
            {
              type: 'password',
              key: 'password',
              message: '密码（6-20 位）',
              placeholder: '登录密码',
              validate: (value) => {
                const text = String(value ?? '')
                if (text.length < 6 || text.length > 20) return '密码要 6 到 20 位。'
                return undefined
              },
            },
          ],
          async authorize(inputs) {
            try {
              const session = await passwordLogin({
                account: inputs?.account,
                password: inputs?.password,
              })
              // 拿一次配额确认令牌真的能用，顺便读昵称做卡片标题
              const binding = {
                version: 1,
                baseUrl: BASE,
                accessToken: session.accessToken,
                refreshToken: session.refreshToken,
                chatKey: '',
              }
              let accountId = session.nickname || session.email || '反诈账号'
              try {
                const client = createClient(binding, { log })
                const raw = await client.fetchUsage()
                const role = raw?.data?.role
                if (typeof role === 'string' && role) accountId = `${accountId} · ${role}`
              } catch (error) {
                // 配额查不到不影响登录本身，令牌已在登录时验证过
                log('warn', `登录成功但配额查询失败：${error?.message ?? error}`)
              }
              return {
                type: 'success',
                key: JSON.stringify(binding),
                accountId,
                metadata: { email: session.email, nickname: session.nickname, source: 'password' },
              }
            } catch (error) {
              return { type: 'failed', error: String(error?.message ?? error).slice(0, 460) }
            }
          },
        },

        // ② 邮箱验证码注册：先发码，再建号，建完直接登录
        //    上游注册页有滑块，但注册接口本身不校验，脚本能走通
        {
          type: 'api',
          label: '注册新账号（邮箱验证码）',
          placeholder: 'you@example.com',
          prompts: [
            {
              type: 'text',
              key: 'email',
              message: '邮箱（收验证码用）',
              placeholder: 'you@example.com',
              validate: (value) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value ?? '').trim()))
                ? undefined
                : '邮箱格式不对。',
            },
            {
              type: 'text',
              key: 'nickname',
              message: '昵称',
              placeholder: '随便起一个',
              validate: (value) => (String(value ?? '').trim() ? undefined : '昵称不能为空。'),
            },
            {
              type: 'password',
              key: 'password',
              message: '设置密码（6-20 位）',
              placeholder: '新账号的密码',
              validate: (value) => {
                const text = String(value ?? '')
                return text.length >= 6 && text.length <= 20 ? undefined : '密码要 6 到 20 位。'
              },
            },
            {
              type: 'text',
              key: 'code',
              message: '邮箱验证码（先点下面发码，再回来填）',
              placeholder: '6 位数字',
              validate: (value) => (/^\d{4,8}$/.test(String(value ?? '').trim()) ? undefined : '验证码应为 4-8 位数字。'),
            },
          ],
          // 这个入口同时承担「发验证码」：填了邮箱但验证码留空时只发码
          async ask(inputs) {
            const email = String(inputs?.email ?? '').trim()
            if (email && !String(inputs?.code ?? '').trim()) {
              try {
                await sendEmailCode(email, 'register')
                return { key: 'code', message: `验证码已发到 ${email}，收件箱里取一下填进来。` }
              } catch (error) {
                return { key: 'code', message: `发验证码失败：${error?.message ?? error}` }
              }
            }
            return undefined
          },
          async authorize(inputs) {
            try {
              const session = await registerByEmail({
                email: inputs?.email,
                password: inputs?.password,
                nickname: inputs?.nickname,
                code: inputs?.code,
              })
              const binding = {
                version: 1,
                baseUrl: BASE,
                accessToken: session.accessToken,
                refreshToken: session.refreshToken,
                chatKey: '',
              }
              return {
                type: 'success',
                key: JSON.stringify(binding),
                accountId: session.nickname || session.email || '反诈账号',
                metadata: { email: session.email, nickname: session.nickname, source: 'register' },
              }
            } catch (error) {
              return { type: 'failed', error: String(error?.message ?? error).slice(0, 460) }
            }
          },
        },

        // ③ 粘贴令牌：已有令牌、或想手动接管时用
        {
          type: 'api',
          label: '粘贴访问令牌',
          placeholder: '从 F12 → Application → Local Storage → user 里复制 accessToken',
          prompts: [
            {
              type: 'password',
              key: 'accessToken',
              message: '访问令牌（Access Token）',
              placeholder: '官方站点 Local Storage → user → accessToken',
              validate: (value) => (typeof value === 'string' && value.trim().length >= 20)
                ? undefined
                : '访问令牌看起来太短了，请完整粘贴。',
            },
            {
              type: 'password',
              key: 'refreshToken',
              message: '刷新令牌（Refresh Token，可留空）',
              placeholder: '同一份 user 记录里的 refreshToken',
              required: false,
            },
            {
              type: 'text',
              key: 'chatKey',
              message: 'X-Chat-Key（可留空）',
              placeholder: '官方网页聊天请求头里的 X-Chat-Key',
              required: false,
            },
          ],
          async authorize(inputs) {
            const accessToken = String(inputs?.accessToken ?? '').trim().replace(/^Bearer\s+/i, '')
            if (!accessToken) return { type: 'failed', error: '访问令牌不能为空。' }
            const refreshToken = String(inputs?.refreshToken ?? '').trim().replace(/^Bearer\s+/i, '')
            const chatKey = String(inputs?.chatKey ?? '').trim()
            for (const [name, value] of [['访问令牌', accessToken], ['刷新令牌', refreshToken], ['X-Chat-Key', chatKey]]) {
              if (value && /[^\x21-\x7e]/.test(value)) {
                return { type: 'failed', error: `${name} 含有空白或不可见字符，请重新复制。` }
              }
            }
            const binding = { version: 1, baseUrl: BASE, accessToken, refreshToken, chatKey }
            // 立刻验一次：拿不到配额就说明令牌不可用，别让用户以为登录成功了
            try {
              const client = createClient(binding, { log })
              const raw = await client.fetchUsage()
              const quota = raw?.data
              const name = typeof quota?.role === 'string' ? `反诈账号 · ${quota.role}` : '反诈账号'
              return {
                type: 'success',
                key: JSON.stringify(binding),
                accountId: name,
                metadata: { source: 'token' },
              }
            } catch (error) {
              return { type: 'failed', error: `令牌校验失败：${String(error?.message ?? error).slice(0, 420)}` }
            }
          },
        },
      ],

      // 令牌续期：上游返回新的一对凭证，合并回账号
      async refresh(auth) {
        const binding = readBinding(auth)
        const client = createClient(binding, { log })
        await client.loadTokenState()
        try {
          const rotated = await client.refreshOnce(undefined)
          if (!rotated) return undefined
        } catch (error) {
          if (error?.status === 401) throw Object.assign(error, { signIn: 'expired' })
          throw error
        }
        // 用 client 里轮换后的真实值，不是旧的 binding.refreshToken
        return {
          key: JSON.stringify({
            version: 1,
            baseUrl: binding.baseUrl,
            accessToken: client.accessToken,
            refreshToken: client.refreshToken,
            chatKey: binding.chatKey,
          }),
        }
      },

      // 请求接管：所有发往 LOCAL_BASE 的请求在这里落地
      async loader(getAuth) {
        // getAuth 可能因为没有登录而抛错。此时不能把异常冒到钩子外——
        // 宿主只认 Response 里的 status/code，异常会被当成插件内部故障。
        const resolved = await getAuth().then((auth) => ({ auth }), (error) => ({ error }))
        let client = null
        let failure = null
        if (resolved.error) {
          failure = resolved.error instanceof ProviderError
            ? resolved.error
            : new ProviderError(String(resolved.error?.message ?? resolved.error), 401, CODES.signInRequired, { signIn: 'expired' })
        } else {
          try {
            client = await clientFromAuth(async () => resolved.auth)
          } catch (error) {
            failure = error instanceof ProviderError
              ? error
              : new ProviderError(String(error?.message ?? error), 401, CODES.signInRequired, { signIn: 'expired' })
          }
        }

        return {
          baseURL: LOCAL_BASE,
          apiKey: 'fanzha-local-session',
          async fetch(requestInput, init) {
            const request = new Request(requestInput, init)
            const url = new URL(request.url)
            const path = url.pathname.replace(/\/+$/, '')
            // 模型列表是静态的，未登录也给：便于诊断，不碰上游
            if (path.endsWith('/models')) {
              return Response.json({
                object: 'list',
                data: Object.keys(CHAT_MODELS).map((id) => ({ id, object: 'model', owned_by: PROVIDER })),
              })
            }
            if (failure) return errorResponse(failure)
            try {
              if (request.method !== 'POST') {
                return errorResponse(new ProviderError(`不支持的方法：${request.method}。`, 501, CODES.notImplemented))
              }
              if (path.endsWith('/chat/completions') || path.endsWith('/responses')) {
                return await handleChat(request, client)
              }
              if (path.endsWith('/audio/speech')) return await handleSpeech(request, client)
              if (path.endsWith('/audio/transcriptions')) return await handleTranscription(request, client)
              return errorResponse(new ProviderError(`这个插件不提供 ${path}。`, 501, CODES.notImplemented))
            } catch (error) {
              return errorResponse(error instanceof ProviderError
                ? error
                : new ProviderError(String(error?.message ?? error), 502, CODES.upstreamError))
            }
          },
        }
      },

      // ------------------------------------------------------------ 配额
      async usage(getAuth) {
        let client
        try {
          client = await clientFromAuth(getAuth)
        } catch (error) {
          return quotaError(error)
        }
        try {
          const raw = await client.fetchUsage()
          return buildUsage(readQuota(raw), null)
        } catch (error) {
          return quotaError(error)
        }
      },
    },

    // ------------------------------------------------------- 每个账号的模型
    provider: {
      id: PROVIDER,
      async models(provider) {
        return provider.models ?? staticModels()
      },
    },
  }
}

export const _internal = { staticModels, buildProvider, PROVIDER }
