/**
 * provider 与模型表：从入口里搬出来的。
 *
 * 为什么要单独一个文件：magpie / OpenCode 1.x 加载插件包时，只接受「导出项全是
 * 插件函数」的包，出现任何非函数导出（哪怕是个内部对象）就整包拒收。入口
 * index.mjs 因此只留一个函数导出，模型表和供应商描述放这里。
 */
import { LOCAL_BASE, PROVIDER, CHAT_MODELS } from './config.mjs'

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

export const ICON = 'data:image/svg+xml;base64,' + Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
  + '<rect width="64" height="64" rx="14" fill="#1d4ed8"/>'
  + '<path d="M32 12l16 6v12c0 11-7 18-16 22-9-4-16-11-16-22V18z" fill="#fff" opacity=".94"/>'
  + '<path d="M32 22v10m0 6v2" stroke="#1d4ed8" stroke-width="4" stroke-linecap="round"/>'
  + '</svg>',
).toString('base64')
