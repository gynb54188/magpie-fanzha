#!/usr/bin/env node
/**
 * 一键诊断：把「登录 → 配额 → 建会话 → 聊天」这条真实链路走一遍，逐步打印上游原话。
 *
 * 为什么需要它：插件跑在 magpie 里，报错只有一句话，看不出是账号、令牌、网络
 * 还是上游改版。这个脚本跳过 magpie，直接打上游，每一步都把 code / message
 * 原样打出来，谁坏了当场看得见。
 *
 * 用法（密码不会落盘、也不会打印）：
 *   node tools/doctor.mjs --account you@example.com --password '你的密码'
 *   node tools/doctor.mjs --token '粘过来的 accessToken'
 *
 * 也可以走环境变量，免得密码进命令历史：
 *   FZ_ACCOUNT=you@example.com FZ_PASSWORD=**** node tools/doctor.mjs
 *
 * 只发一次最小请求，不消耗聊天额度以外的东西；诊断阶段会把一次真实提问发出去
 * （消耗 1 次周期额度），不想消耗就加 --no-chat。
 */
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'

import { BASE, CHAT_SECRET } from '../lib/config.mjs'
import { hashPassword, authHeaders } from '../lib/login.mjs'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    if (key === 'no-chat' || key === 'help') { out[key] = true; continue }
    const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : ''
    out[key] = value
  }
  return out
}

const mask = (token) => (token ? `${token.slice(0, 6)}…（${token.length} 字符）` : '（空）')
const oneLine = (text, max = 300) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

let failed = 0
function step(name) {
  process.stdout.write(`\n[${name}]\n`)
}
function ok(message) {
  console.log(`  [OK]   ${message}`)
}
function bad(message, hint) {
  failed += 1
  console.log(`  [FAIL] ${message}`)
  if (hint) console.log(`         建议：${hint}`)
}
function info(message) {
  console.log(`  ·      ${message}`)
}

function headers(token, { json = false, chat = false } = {}) {
  const out = {
    origin: BASE,
    referer: `${BASE}/`,
    channel: 'web',
    'user-agent': UA,
    accept: 'text/event-stream, application/json, */*',
  }
  if (json) out['content-type'] = 'application/json'
  if (token) out.authorization = `Bearer ${token}`
  if (chat) out['x-chat-key'] = createHash('sha256').update(CHAT_SECRET, 'utf8').digest('hex')
  return out
}

async function call(method, path, { token, body, timeoutMs = 20000, chat = false, signed = false } = {}) {
  const extra = signed ? authHeaders(path) : {}
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: { ...headers(token, { json: body !== undefined, chat }), ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  let payload = null
  try { payload = JSON.parse(text) } catch { /* 不是 JSON，原样用 text */ }
  return { status: response.status, payload, text }
}

async function askCredentials(args) {
  const account = args.account || process.env.FZ_ACCOUNT || ''
  const password = args.password || process.env.FZ_PASSWORD || ''
  if (account && password) return { account, password }
  const rl = createInterface({ input: stdin, output: stdout })
  try {
    const a = account || (await rl.question('账号（邮箱或 11 位手机号）：')).trim()
    const p = password || (await rl.question('密码（不回显不方便，直接粘贴后回车）：')).trim()
    return { account: a, password: p }
  } finally {
    rl.close()
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log('用法：node tools/doctor.mjs --account <邮箱/手机号> --password <密码> [--no-chat]')
    console.log('      node tools/doctor.mjs --token <accessToken> [--no-chat]')
    return
  }

  console.log('国家反诈 AI 链路诊断 · 只读 + 一次真实提问')
  console.log(`上游：${BASE}`)

  // 1. 能不能连上
  step('1/5 网络')
  try {
    const response = await fetch(`${BASE}/`, { signal: AbortSignal.timeout(15000) })
    ok(`HTTPS 可达（HTTP ${response.status}）`)
  } catch (error) {
    bad(`连不上：${error?.message ?? error}`, '把 xzfzznt.gaj.sh.gov.cn 设为直连，或关掉全局 TUN 代理再试')
    return finish()
  }

  // 2. 拿令牌
  step('2/5 登录')
  let accessToken = String(args.token ?? '').trim().replace(/^Bearer\s+/i, '')
  let refreshToken = ''
  if (accessToken) {
    info(`用命令行给的令牌：${mask(accessToken)}`)
  } else {
    const { account, password } = await askCredentials(args)
    if (!account || !password) {
      bad('没有账号或密码')
      return finish()
    }
    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account)
    const body = { password: hashPassword(password), remember_me: false }
    if (isEmail) body.email = account
    else body.phone = account
    let res
    try {
      res = await call('POST', '/api/v1/user/login', { body, signed: true })
    } catch (error) {
      bad(`登录请求失败：${error?.message ?? error}`)
      return finish()
    }
    const code = String(res.payload?.code ?? res.status)
    if (code !== '200') {
      bad(`上游拒绝登录（code=${code}）：${oneLine(res.payload?.message ?? res.text)}`,
        /密码|账号/.test(String(res.payload?.message ?? '')) ? '核对账号密码；网页端能登录再回来试' : '把这条原话发我，我按它定位')
      return finish()
    }
    const data = res.payload?.data ?? {}
    accessToken = String(data.access_token ?? data.token ?? '')
    refreshToken = String(data.refresh_token ?? '')
    if (!accessToken) {
      bad('登录返回 200，但没有 access_token', '把这条发我：账号可能还需要额外一步（实名/绑定）')
      return finish()
    }
    ok(`登录成功：${data.nickname || data.email || account}，令牌 ${mask(accessToken)}`)
  }

  // 3. 令牌在业务接口上有没有效
  step('3/5 配额')
  try {
    const res = await call('GET', '/api/v1/conversations/usage', { token: accessToken })
    const code = String(res.payload?.code ?? res.status)
    if (code !== '200') {
      bad(`配额接口返回 code=${code}：${oneLine(res.payload?.message ?? res.text)}`,
        code === '401' ? '令牌无效或已过期，重新登录一次' : undefined)
    } else {
      const data = res.payload?.data ?? {}
      const quota = data.quota ?? data.usage ?? data
      ok(`令牌有效，账号角色 ${data.role ?? '未知'}`)
      info(`配额原始字段：${oneLine(JSON.stringify(quota), 240)}`)
    }
  } catch (error) {
    bad(`配额查询失败：${error?.message ?? error}`)
  }

  // 4. 建会话
  step('4/5 建会话')
  let sessionId = ''
  try {
    const res = await call('POST', '/api/ai/create_session', { token: accessToken, body: {} })
    const code = String(res.payload?.code ?? res.status)
    if (code !== '200') {
      bad(`建会话失败（code=${code}）：${oneLine(res.payload?.message ?? res.text)}`)
      info('这一步失败基本都是令牌问题，先回第 2 步重新登录')
      return finish()
    }
    const data = res.payload?.data
    sessionId = typeof data === 'string' ? data : String(data?.data ?? data?.session_id ?? data?.conversation_id ?? '')
    if (!sessionId) {
      bad(`建会话返回了 200，但没有会话 ID：${oneLine(JSON.stringify(data))}`)
      return finish()
    }
    ok(`会话 ${sessionId.slice(0, 8)}…`)
  } catch (error) {
    bad(`建会话请求失败：${error?.message ?? error}`)
    return finish()
  }

  if (args['no-chat']) {
    step('5/5 聊天')
    info('按 --no-chat 跳过（不消耗额度）')
    return finish()
  }

  // 5. 真发一句，看第一帧
  step('5/5 聊天（会消耗 1 次周期额度）')
  try {
    const payload = {
      text: '你好',
      query: '你好',
      version: 2,
      stream: true,
      max_tokens: 64,
      conversation_id: sessionId,
      session_id: sessionId,
      using_context: true,
      temperature: '0.1',
      files: [],
      model_name: '',
      answer_mode: 'normal',
    }
    const response = await fetch(`${BASE}/api/ai/chat?type=0`, {
      method: 'POST',
      headers: headers(accessToken, { json: true, chat: true }),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(90000),
    })
    const type = String(response.headers.get('content-type') ?? '')
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      bad(`聊天返回 HTTP ${response.status}：${oneLine(text)}`)
      return finish()
    }
    if (!type.includes('event-stream')) {
      const text = await response.text().catch(() => '')
      let message = oneLine(text)
      try { message = oneLine(JSON.parse(text)?.message ?? text) } catch { /* 保留原文 */ }
      bad(`聊天没有返回事件流（content-type=${type || '空'}）：${message}`,
        /登录/.test(message) ? '令牌被拒，回第 2 步重新登录' : '把这条原话发我')
      return finish()
    }

    let buffer = ''
    let answer = ''
    const deadline = Date.now() + 60000
    for await (const chunk of response.body) {
      buffer += new TextDecoder('utf-8').decode(chunk, { stream: true })
      const frames = buffer.split(/\n\n/)
      buffer = frames.pop() ?? ''
      for (const frame of frames) {
        for (const line of frame.split(/\r?\n/)) {
          if (!line.startsWith('data:')) continue
          const raw = line.slice(5).trim()
          if (!raw || raw === '[DONE]') continue
          try {
            const event = JSON.parse(raw)
            if (event?.code !== undefined && String(event.code) !== '200') {
              bad(`聊天流里报错 code=${event.code}：${oneLine(event.message ?? raw)}`)
              return finish()
            }
            if (event?.data?.answer) answer += event.data.answer
          } catch { /* 非 JSON 帧跳过 */ }
        }
        if (answer.length > 40 || Date.now() > deadline) break
      }
      if (answer.length > 40 || Date.now() > deadline) break
    }
    if (answer.trim()) {
      ok(`聊天通了，首段正文：${oneLine(answer, 120)}`)
      info('链路整条打通；如果 magpie 里还是不通，问题在宿主侧（登录态没保存 / 模型没选对）')
    } else {
      bad('流开了但没读到正文', '把这段输出发我，可能是上游帧格式又变了')
    }
  } catch (error) {
    bad(`聊天请求失败：${error?.message ?? error}`,
      /timeout|aborted/i.test(String(error?.name)) ? '上游在限流或链路被代理拦了，稍后再试' : undefined)
  }

  finish()
}

function finish() {
  console.log('')
  console.log(failed === 0 ? '结论：这条链路是通的。' : `结论：有 ${failed} 处失败，按上面的 [FAIL] 逐条处理。`)
  process.exitCode = failed === 0 ? 0 : 1
}

main().catch((error) => {
  console.error('诊断脚本自己崩了：', error?.stack ?? error)
  process.exitCode = 2
})
