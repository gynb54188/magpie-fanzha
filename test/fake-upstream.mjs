/**
 * 本地假上游：只实现本插件用到的那几个端点。
 * 用于在没有真实账号令牌时验证整条网关链路。
 */
import { createServer } from 'node:http'

const PORT = Number(process.env.FAKE_PORT ?? 8899)

function sse(res, frames) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  for (const frame of frames) res.write(frame)
  res.end()
}

const server = createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`)
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8')
    const auth = req.headers.authorization ?? ''
    console.log(JSON.stringify({ path: url.pathname, auth: auth.slice(0, 20), body: raw.slice(0, 160) }))

    if (url.pathname === '/api/ai/create_session') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 200, data: `sess-${Date.now()}` }))
      return
    }

    if (url.pathname === '/api/ai/chat') {
      let body = {}
      try { body = JSON.parse(raw) } catch { /* 忽略 */ }
      const deep = body.answer_mode === 'detailed'
      const text = deep ? '这是深度研判正文。' : '这是标准问答正文。'
      sse(res, [
        `data: ${JSON.stringify({ code: 200, data: { type: 'answer', answer: text.slice(0, 6) } })}\n\n`,
        `data: ${JSON.stringify({ code: 200, data: { type: 'answer', answer: text.slice(6) } })}\n\n`,
        `data: ${JSON.stringify({ code: 200, data: { type: 'answer', answer: '', exec_elapsed_secs: '0.42' } })}\n\n`,
        `data: ${JSON.stringify({ code: 200, data: { type: 'message_saved' } })}\n\n`,
        'data: [DONE]\n\n',
      ])
      return
    }

    if (url.pathname === '/api/v1/conversations/usage') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        code: 200,
        data: { remaining: 14, used: 6, limit: 20, banned: false, exceeded: false, role: 'personal' },
      }))
      return
    }

    if (url.pathname === '/api/v1/user/token/refresh') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 200, data: { access_token: 'rotated-access', refresh_token: 'rotated-refresh' } }))
      return
    }

    if (url.pathname === '/zwuat/api/v1/transcription/tts/volcengine') {
      // 一段合法的 16kHz 单声道 PCM WAV
      const frames = 32
      const dataSize = frames * 2
      const wav = Buffer.alloc(44 + dataSize)
      wav.write('RIFF', 0, 'ascii')
      wav.writeUInt32LE(36 + dataSize, 4)
      wav.write('WAVE', 8, 'ascii')
      wav.write('fmt ', 12, 'ascii')
      wav.writeUInt32LE(16, 16)
      wav.writeUInt16LE(1, 20)
      wav.writeUInt16LE(1, 22)
      wav.writeUInt32LE(16000, 24)
      wav.writeUInt32LE(32000, 28)
      wav.writeUInt16LE(2, 32)
      wav.writeUInt16LE(16, 34)
      wav.write('data', 36, 'ascii')
      wav.writeUInt32LE(dataSize, 40)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 200, data: { audio: wav.toString('base64') } }))
      return
    }

    if (url.pathname === '/zwuat/api/v1/transcription/asr/audio') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 200, data: '防范电信网络诈骗不轻信不转账' }))
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ code: 404, message: 'not found' }))
  })
})

server.listen(PORT, '127.0.0.1', () => console.log(`fake upstream on http://127.0.0.1:${PORT}`))
