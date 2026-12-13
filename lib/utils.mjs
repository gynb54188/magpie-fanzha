/**
 * 音频与文本工具。
 *
 * WAV 拼接必须逐段验头：上游按 150 字符切段合成，任何一段 PCM 参数不一致
 * 或长度不自洽，直接整次失败——返回缺字音频比报错更糟。
 */
import { createHash } from 'node:crypto'

import { LIMITS, CHAT_SECRET } from './config.mjs'
import { ProviderError, CODES } from './errors.mjs'

/**
 * 官方网页聊天请求头 X-Chat-Key 的值：sha256(密钥) 的十六进制。
 * 前端 chatKeyHash() 就是这一行，密钥见 config.mjs 的 CHAT_SECRET。
 */
export function chatKeyHash(secret = CHAT_SECRET) {
  return createHash('sha256').update(String(secret), 'utf8').digest('hex')
}

/** 按标点优先切段，段长不超过 maxChars，且不丢字 */
export function splitTextForTts(text, maxChars = LIMITS.ttsChunkChars) {
  if (!Number.isInteger(maxChars) || maxChars < 1) throw new TypeError('maxChars 必须是正整数')
  const source = String(text ?? '')
  const chunks = []
  let start = 0
  while (start < source.length) {
    let end = Math.min(start + maxChars, source.length)
    if (end < source.length) {
      const window = source.slice(start, end)
      const re = /[。！？；!?;.\r\n]/g
      let last = -1
      let match
      while ((match = re.exec(window)) !== null) last = match.index + match[0].length
      if (last > 0) end = start + last
    }
    chunks.push(source.slice(start, end))
    start = end
  }
  return chunks
}

function badPart(index) {
  return new ProviderError(`TTS 第 ${index} 段音频不是完整合法的 PCM WAV。`, 502, CODES.upstreamError)
}

/**
 * 解析单个 PCM WAV。
 * @returns {{channels: number, sampleWidth: number, sampleRate: number, frames: Uint8Array}}
 */
export function readPcmWav(data, index = 1) {
  if (!(data instanceof Uint8Array) || data.length < 12) throw badPart(index)
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const fourcc = (offset) => String.fromCharCode(...data.subarray(offset, offset + 4))
  if (fourcc(0) !== 'RIFF' || fourcc(8) !== 'WAVE') throw badPart(index)
  if (view.getUint32(4, true) + 8 !== data.length) throw badPart(index)

  let offset = 12
  let fmt = null
  let audioSize = null
  let audioOffset = null
  while (offset < data.length) {
    if (offset + 8 > data.length) throw badPart(index)
    const id = fourcc(offset)
    const size = view.getUint32(offset + 4, true)
    const begin = offset + 8
    const end = begin + size
    if (end > data.length) throw badPart(index)
    if (id === 'fmt ') {
      if (fmt !== null || size < 16) throw badPart(index)
      fmt = {
        encoding: view.getUint16(begin, true),
        channels: view.getUint16(begin + 2, true),
        sampleRate: view.getUint32(begin + 4, true),
        byteRate: view.getUint32(begin + 8, true),
        blockAlign: view.getUint16(begin + 12, true),
        bits: view.getUint16(begin + 14, true),
      }
    } else if (id === 'data') {
      if (audioSize !== null || fmt === null) throw badPart(index)
      audioSize = size
      audioOffset = begin
    }
    // 有些 PCM 写入器不补奇数字节的对齐位，不能因此丢样本
    offset = end + (size % 2 === 1 && end < data.length ? 1 : 0)
  }

  if (offset !== data.length || fmt === null || !audioSize) throw badPart(index)
  const { encoding, channels, sampleRate, byteRate, blockAlign, bits } = fmt
  if (encoding !== 1 || channels < 1 || sampleRate < 1 || ![8, 16, 24, 32].includes(bits)) throw badPart(index)
  if (blockAlign !== channels * (bits / 8) || byteRate !== sampleRate * blockAlign) throw badPart(index)
  if (audioSize % blockAlign !== 0) throw badPart(index)

  return {
    channels,
    sampleWidth: bits / 8,
    sampleRate,
    frames: data.subarray(audioOffset, audioOffset + audioSize),
  }
}

/** 把多段 PCM WAV 拼成一段。参数不一致直接失败。 */
export function concatenateWavStreams(parts) {
  if (!Array.isArray(parts) || parts.length === 0) {
    throw new ProviderError('TTS 合成没有返回任何音频。', 502, CODES.upstreamError)
  }
  const decoded = parts.map((part, i) => readPcmWav(part, i + 1))
  const first = decoded[0]
  for (const part of decoded.slice(1)) {
    if (part.channels !== first.channels || part.sampleWidth !== first.sampleWidth || part.sampleRate !== first.sampleRate) {
      throw new ProviderError('TTS 各段音频的 PCM 参数不一致。', 502, CODES.upstreamError)
    }
  }
  if (parts.length === 1) return parts[0]

  const dataSize = decoded.reduce((sum, part) => sum + part.frames.length, 0)
  const headerSize = 44
  const out = new Uint8Array(headerSize + dataSize)
  const view = new DataView(out.buffer)
  const writeFourCC = (offset, text) => {
    for (let i = 0; i < 4; i++) out[offset + i] = text.charCodeAt(i)
  }
  writeFourCC(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeFourCC(8, 'WAVE')
  writeFourCC(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, first.channels, true)
  view.setUint32(24, first.sampleRate, true)
  view.setUint32(28, first.sampleRate * first.channels * first.sampleWidth, true)
  view.setUint16(32, first.channels * first.sampleWidth, true)
  view.setUint16(34, first.sampleWidth * 8, true)
  writeFourCC(36, 'data')
  view.setUint32(40, dataSize, true)

  let cursor = headerSize
  for (const part of decoded) {
    out.set(part.frames, cursor)
    cursor += part.frames.length
  }
  return out
}

/** 读流并限制总字节数；超限直接报错，不做截断 */
export async function readAllBytes(response, maxBytes = LIMITS.maxUpstreamBytes) {
  const reader = response.body?.getReader()
  if (!reader) return new Uint8Array(0)
  const chunks = []
  let size = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value) continue
      size += value.length
      if (size > maxBytes) {
        throw new ProviderError('上游响应超过了配置的字节上限。', 502, CODES.upstreamError)
      }
      chunks.push(value)
    }
  } finally {
    try { await reader.cancel() } catch { /* 已结束 */ }
    try { reader.releaseLock() } catch { /* 已释放 */ }
  }
  const out = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

/** base64 → 字节；非法编码返回 null，由调用方决定报什么错 */
export function decodeBase64(text) {
  if (typeof text !== 'string' || !text) return null
  try {
    const binary = atob(text)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
    return out
  } catch {
    return null
  }
}
