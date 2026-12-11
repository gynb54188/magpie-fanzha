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
import { startBrowserCapture } from './lib/browser.mjs'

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
        // ① 浏览器登录：开一个原生窗口，用户自己注册 / 登录，插件读配置目录取令牌
        //    authorize 立刻返回（窗口在后台开），真正的等待放在 callback 里
        {
          type: 'oauth',
          label: '用浏览器登录官方站点（自动读取令牌）',
          async authorize() {
            const capture = startBrowserCapture({ timeoutMs: 15 * 60 * 1000 })
            return {
              url: `${BASE}/`,
              method: 'auto',
              // 窗口由插件自己开，别再让宿主开一次
              opened: true,
              // instructions 必须挂在 authorize 的返回值上，宿主只读这里
              instructions: [
                `在弹出的窗口里登录或注册 ${BASE}。`,
                '这个窗口没有开任何自动化调试通道，页面上的滑块验证可以正常拖动。',
                '登录成功后插件会自动读到令牌并收走窗口；也可以自己关掉窗口。',
              ].join('\n'),
              async callback() {
                let captured
                try {
                  captured = await capture.promise
                } catch (error) {
                  return { type: 'failed', error: String(error?.message ?? error).slice(0, 480) }
                } finally {
                  capture.close()
                }
                const binding = { version: 1, baseUrl: BASE, accessToken: captured.accessToken, refreshToken: captured.refreshToken, chatKey: '' }
                return {
                  type: 'success',
                  key: JSON.stringify(binding),
                  accountId: `反诈账号 ${captured.accessToken.slice(-6)}`,
                  metadata: { source: 'browser' },
                }
              },
            }
          },
        },

        // ② 粘贴令牌：手动从 F12 的 Local Storage 里取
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
