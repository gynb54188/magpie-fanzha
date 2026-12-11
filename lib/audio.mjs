/**
 * 音频端点：/audio/speech 与 /audio/transcriptions。
 *
 * 语音合成只出 WAV、只支持 speed=1；六个 OpenAI 兼容音色名一律映射到普通话，
 * 不假装复刻了同名音色。语音识别只接 whisper-1，返回 json 或 text。
 *
 * 参数校验与原 Python 版一致：多一个字段就 400，不静默忽略。
 */
import { AUDIO_EXTENSIONS, AUDIO_MIME_TYPES, LIMITS, TTS_VOICES, VOICE_ALIASES } from './config.mjs'
import { ProviderError, CODES, errorResponse } from './errors.mjs'

function invalid(message, param, status = 400) {
  return new ProviderError(message, status, CODES.invalidRequest, { param })
}

function choice(value, allowed, param) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw invalid(`不支持的 ${param}，可选值：${[...allowed].sort().join('、')}。`, param)
  }
  return value
}

export async function handleSpeech(request, client) {
  let payload
  try {
    payload = await request.json()
  } catch {
    return errorResponse(invalid('请求体不是合法 JSON。', 'body'))
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return errorResponse(invalid('请求体必须是 JSON 对象。', 'body'))
  }

  try {
    const allowed = new Set(['input', 'voice', 'model', 'speed', 'response_format'])
    for (const key of Object.keys(payload)) {
      if (!allowed.has(key)) throw invalid(`不支持的 TTS 参数：${key}。`, key)
    }
    const input = payload.input
    if (typeof input !== 'string' || !input.trim()) throw invalid('input 必须是非空字符串。', 'input')
    if (input.length > LIMITS.maxTtsChars) {
      throw invalid(`input 超过 ${LIMITS.maxTtsChars} 字符上限。`, 'input')
    }
    choice(payload.model ?? 'tts-1', ['tts-1', 'tts-1-hd'], 'model')
    choice(payload.response_format ?? 'wav', ['wav'], 'response_format')
    const speed = payload.speed ?? 1
    if (speed !== 1) throw invalid('只支持 speed=1。', 'speed')

    let voice = payload.voice ?? 'mandarin'
    if (typeof voice === 'string') voice = voice.toLowerCase()
    voice = choice(voice, [...TTS_VOICES, ...Object.keys(VOICE_ALIASES)], 'voice')
    voice = VOICE_ALIASES[voice] ?? voice

    const audio = await client.synthesize(input.trim(), voice)
    return new Response(audio, {
      status: 200,
      headers: { 'content-type': 'audio/wav', 'content-length': String(audio.length), 'cache-control': 'no-store' },
    })
  } catch (error) {
    return errorResponse(error instanceof ProviderError ? error : new ProviderError(String(error?.message ?? error), 502, CODES.upstreamError))
  }
}

export async function handleTranscription(request, client) {
  try {
    const form = await request.formData()
    const allowed = new Set(['file', 'model', 'response_format'])
    for (const key of form.keys()) {
      if (!allowed.has(key)) throw invalid(`不支持的 ASR 参数：${key}。`, key)
    }
    const model = String(form.get('model') ?? 'whisper-1')
    choice(model, ['whisper-1'], 'model')
    const format = String(form.get('response_format') ?? 'json')
    choice(format, ['json', 'text'], 'response_format')

    const file = form.get('file')
    if (!file || typeof file === 'string') throw invalid('缺少 file 字段。', 'file')

    const rawName = String(file.name ?? '').replace(/\\/g, '/')
    const filename = rawName.split('/').pop() || 'audio'
    const dot = filename.lastIndexOf('.')
    const extension = dot >= 0 ? filename.slice(dot).toLowerCase() : ''
    const contentType = String(file.type ?? 'application/octet-stream').split(';')[0].trim().toLowerCase()

    if (extension && !AUDIO_EXTENSIONS.includes(extension)) {
      throw invalid('不支持的音频扩展名。', 'file')
    }
    if (!AUDIO_MIME_TYPES.includes(contentType)) {
      if (contentType !== 'application/octet-stream' || !AUDIO_EXTENSIONS.includes(extension)) {
        throw invalid('不支持的音频类型。', 'file')
      }
    }

    const bytes = new Uint8Array(await file.arrayBuffer())
    if (bytes.length === 0) throw invalid('音频文件不能为空。', 'file')
    if (bytes.length > LIMITS.maxAudioUploadBytes) {
      throw invalid(`音频文件超过 ${LIMITS.maxAudioUploadBytes} 字节上限。`, 'file', 413)
    }

    const text = await client.transcribe(bytes, filename, contentType)
    if (format === 'text') {
      return new Response(text, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } })
    }
    return Response.json({ text })
  } catch (error) {
    return errorResponse(error instanceof ProviderError ? error : new ProviderError(String(error?.message ?? error), 502, CODES.upstreamError))
  }
}
