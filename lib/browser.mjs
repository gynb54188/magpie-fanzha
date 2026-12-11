/**
 * 浏览器取令牌。
 *
 * 关键约束（踩过的坑）：注册/登录页有风控滑块，而滑块会检测自动化痕迹。
 * 只要窗口挂着 `--remote-debugging-port` 并被反复 `Runtime.evaluate` 轮询，
 * 拖动时渲染主线程被打断，手势被截断，表现就是「按住蓝色图标拖不动」。
 *
 * 所以这里分两段，中间不碰页面：
 *
 *   第一段：起一个**完全没有调试端口**的窗口（持久化临时配置目录），
 *           用户自己注册 / 登录，滑块在原生环境里跑。
 *           这段只做一件事：读配置目录里 leveldb 的字节，找 accessToken。
 *           读文件不经过浏览器，不会干扰任何交互。
 *
 *   第二段：一旦窗口被关掉但还没读到令牌，就用**同一个配置目录**带调试端口
 *           重开一次，只为把 localStorage.user 读出来，读完立刻杀掉。
 *           此时登录已经完成，滑块早就不在了。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BASE } from './config.mjs'
import { ProviderError, CODES } from './errors.mjs'

const CANDIDATES = {
  win32: [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ],
  darwin: [
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ],
  linux: ['/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'],
}

export function findBrowser() {
  for (const path of CANDIDATES[process.platform] ?? []) {
    if (existsSync(path)) return path
  }
  return ''
}

/* ------------------------------------------------------------------ */
/* 从配置目录里抠 localStorage.user                                    */
/* ------------------------------------------------------------------ */

/**
 * Chromium 把 localStorage 存在 leveldb 里：
 *   key   = `_<origin>\x00\x01<name>`
 *   value = 一个格式字节 + 字符串（非 ASCII 用 UTF-16LE）
 * 令牌是纯 ASCII，但 Chromium 统一按 UTF-16LE 写，所以两种编码都要找。
 */
const NEEDLES = [
  { name: 'utf16', text: 'accessToken', encode: (s) => Buffer.from(s, 'utf16le') },
  { name: 'ascii', text: 'accessToken', encode: (s) => Buffer.from(s, 'latin1') },
]

/** 在缓冲里找 `"accessToken"` 所在的 JSON 对象，返回解析后的对象 */
export function extractUserFromBytes(buffer) {
  for (const needle of NEEDLES) {
    const pattern = needle.encode(`"${needle.text}"`)
    let from = 0
    while (from < buffer.length) {
      const at = buffer.indexOf(pattern, from)
      if (at < 0) break
      from = at + pattern.length
      const found = enclosingJson(buffer, at, needle.name)
      if (found) return found
    }
  }
  return null
}

/** 从命中位置往前找 `{`，再按括号配对截出完整对象 */
function enclosingJson(buffer, hitIndex, encoding) {
  const unit = encoding === 'utf16' ? 2 : 1
  const openCode = encoding === 'utf16' ? 0x7b : 0x7b
  // 往前最多找 4KB，够覆盖这个 JSON 的起始花括号
  const floor = Math.max(0, hitIndex - 4096)
  let start = -1
  for (let i = hitIndex - unit; i >= floor; i -= unit) {
    if (buffer[i] === openCode && (unit === 1 || buffer[i + 1] === 0x00)) {
      start = i
      break
    }
  }
  if (start < 0) return null

  const readChar = (offset) => (unit === 2
    ? String.fromCharCode(buffer[offset] | (buffer[offset + 1] << 8))
    : String.fromCharCode(buffer[offset]))

  let depth = 0
  let inString = false
  let escape = false
  let end = -1
  // JSON 对象不会超过 64KB，超出就是误命中
  const limit = Math.min(buffer.length, start + 65536)
  for (let i = start; i < limit; i += unit) {
    const ch = readChar(i)
    if (escape) { escape = false; continue }
    if (ch === '\\') { if (inString) escape = true; continue }
    if (ch === '"') { inString = !inString; continue }
    if (inString) continue
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) { end = i + unit; break }
    }
  }
  if (end < 0) return null

  const slice = buffer.subarray(start, end)
  const text = unit === 2 ? slice.toString('utf16le') : slice.toString('latin1')
  try {
    const value = JSON.parse(text)
    if (value && typeof value === 'object' && typeof value.accessToken === 'string' && value.accessToken) {
      return {
        accessToken: value.accessToken,
        refreshToken: typeof value.refreshToken === 'string' ? value.refreshToken : '',
      }
    }
  } catch {
    /* 半截记录或误命中，继续找 */
  }
  return null
}

/** 扫一个配置目录下的所有 leveldb 文件；Node 的读法能打开被浏览器占用的文件 */
export function scanProfile(profileDir) {
  const roots = [
    join(profileDir, 'Default', 'Local Storage', 'leveldb'),
    join(profileDir, 'Local Storage', 'leveldb'),
  ]
  for (const dir of roots) {
    if (!existsSync(dir)) continue
    let names
    try { names = readdirSync(dir) } catch { continue }
    for (const name of names) {
      if (!/\.(log|ldb)$/i.test(name)) continue
      let bytes
      try { bytes = readFileSync(join(dir, name)) } catch { continue }
      const user = extractUserFromBytes(bytes)
      if (user) return user
    }
  }
  return null
}

/* ------------------------------------------------------------------ */
/* 第二段：带调试端口读一次 localStorage                                */
/* ------------------------------------------------------------------ */

const READ_ACCOUNT = `
(origin) => {
  if (location.origin !== origin) return null;
  let raw;
  try { raw = localStorage.getItem('user'); } catch (e) { return null; }
  if (!raw) return null;
  let user;
  try { user = JSON.parse(raw); } catch (e) { return null; }
  if (!user || typeof user.accessToken !== 'string' || !user.accessToken) return null;
  if (user.refreshToken != null && typeof user.refreshToken !== 'string') return null;
  return { accessToken: user.accessToken, refreshToken: user.refreshToken || '' };
}
`

async function cdpTargets(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`)
      if (response.ok) return await response.json()
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new ProviderError(`连不上浏览器的调试端口（${lastError?.message ?? '无响应'}）。`, 502, CODES.internalError)
}

function openSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    socket.addEventListener('open', () => resolve(socket), { once: true })
    socket.addEventListener('error', () => reject(new ProviderError('无法连接浏览器调试通道。', 502, CODES.internalError)), { once: true })
  })
}

function cdpSession(socket) {
  let nextId = 1
  const pending = new Map()
  socket.addEventListener('message', (event) => {
    let message
    try { message = JSON.parse(String(event.data)) } catch { return }
    if (!message.id) return
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.error) entry.reject(new ProviderError(message.error.message ?? '浏览器调试调用失败。', 502, CODES.internalError))
    else entry.resolve(message.result)
  })
  return (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params }))
  })
}

/** 用同一个配置目录带调试端口重开，读一次 localStorage.user，然后杀掉 */
async function readViaDebugPort(executable, profileDir) {
  const port = 9100 + Math.floor(Math.random() * 800)
  const child = spawn(executable, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    `${BASE}/`,
  ], { stdio: 'ignore' })
  let socket
  try {
    const targets = await cdpTargets(port)
    const page = targets.find((target) => target.type === 'page')
    if (!page?.webSocketDebuggerUrl) throw new ProviderError('浏览器没有可调试的页面。', 502, CODES.internalError)
    socket = await openSocket(page.webSocketDebuggerUrl)
    const send = cdpSession(socket)
    await send('Runtime.enable').catch(() => {})

    const deadline = Date.now() + 30000
    while (Date.now() < deadline) {
      try {
        const result = await send('Runtime.evaluate', {
          expression: `(${READ_ACCOUNT})(${JSON.stringify(BASE)})`,
          returnByValue: true,
        })
        const value = result?.result?.value
        if (value?.accessToken) return value
      } catch { /* 页面还在导航 */ }
      await new Promise((resolve) => setTimeout(resolve, 800))
    }
    return null
  } finally {
    try { socket?.close() } catch { /* 已关闭 */ }
    try { child.kill() } catch { /* 已退出 */ }
  }
}

/* ------------------------------------------------------------------ */
/* 对外                                                                */
/* ------------------------------------------------------------------ */

/**
 * 开一个原生窗口让用户注册 / 登录，登录完成后把令牌取回来。
 *
 * 第一段完全不碰页面（无调试端口、无 evaluate），滑块可以正常拖。
 * 令牌靠读配置目录的 leveldb 字节发现，因此用户不用关窗口也能自动完成。
 *
 * @param {{timeoutMs?: number}} options
 * @returns {{promise: Promise<{accessToken: string, refreshToken: string}>, close: () => void}}
 */
export function startBrowserCapture(options = {}) {
  const timeoutMs = options.timeoutMs ?? 15 * 60 * 1000
  const executable = findBrowser()
  let child
  let profile = ''
  let closed = false

  function close() {
    if (closed) return
    closed = true
    try { child?.kill() } catch { /* 已退出 */ }
    if (profile) {
      try { rmSync(profile, { recursive: true, force: true }) } catch { /* Windows 上可能还占着 */ }
    }
  }

  const promise = (async () => {
    if (!executable) {
      throw new ProviderError('这台机器上没有找到 Edge 或 Chrome，请改用粘贴令牌的方式登录。', 502, CODES.internalError)
    }
    profile = mkdtempSync(join(tmpdir(), 'magpie-fanzha-'))
    // 第一段：没有调试端口。风控滑块在原生窗口里正常工作。
    child = spawn(executable, [
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      `${BASE}/`,
    ], { stdio: 'ignore' })

    const deadline = Date.now() + timeoutMs
    let exited = false
    child.on('exit', () => { exited = true })

    while (Date.now() < deadline && !closed) {
      // 只读文件：不经过浏览器，不干扰任何手势
      const user = scanProfile(profile)
      if (user) return user

      if (exited) {
        // 用户关掉了窗口：换个方式再读一次，此时登录已完成，滑块无关
        const late = await readViaDebugPort(executable, profile)
        if (late) return late
        throw new ProviderError('登录窗口已关闭，但没有读到登录状态。重新点一次登录，登录成功后窗口会自动收走。', 502, CODES.internalError)
      }
      await new Promise((resolve) => setTimeout(resolve, 1500))
    }

    if (closed) throw new ProviderError('登录已取消。', 400, CODES.invalidRequest)
    // 超时前最后再扫一次
    const last = scanProfile(profile)
    if (last) return last
    throw new ProviderError(`等了 ${Math.round(timeoutMs / 60000)} 分钟没有读到登录状态。`, 502, CODES.internalError)
  })()

  promise.catch(() => {})
  return { promise, close }
}
