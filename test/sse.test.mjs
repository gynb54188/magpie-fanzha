import assert from 'node:assert/strict'
import test from 'node:test'

import { parseFrame, sseEvents, sseLines } from '../lib/sse.mjs'

function streamOf(chunks) {
  const encoder = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk)
      controller.close()
    },
  })
}

async function collect(stream, max) {
  const out = []
  for await (const item of sseEvents(stream, max)) out.push(item)
  return out
}

test('SSE 行切分：\\r\\n、孤立 \\r、BOM、末尾无分隔符', async () => {
  const lines = []
  // "data: b\r" + "\ndata: c" 是同一个 \r\n 终止符，不该多出一行空行
  for await (const line of sseLines(streamOf(['\ufeffdata: a\r\n\r\n', 'data: b\r', '\ndata: c']))) lines.push(line)
  assert.deepEqual(lines, ['data: a', '', 'data: b', 'data: c'])
})

test('SSE 事件：多行 data 用 \\n 拼接，注释行忽略', async () => {
  const events = await collect(streamOf([': heartbeat\n\n', 'event: message\ndata: {"a":\ndata: 1}\n\n']))
  assert.deepEqual(events, [['{"a":\n1}', 'message']])
})

test('SSE 事件：最后一条没有空行也要吐出来', async () => {
  const events = await collect(streamOf(['data: [DONE]']))
  assert.deepEqual(events, [['[DONE]', '']])
})

test('字节上限在建缓冲之前生效', async () => {
  await assert.rejects(
    () => collect(streamOf(['x'.repeat(50)]), 10),
    /字节上限/,
  )
})

test('正文帧：data.answer 提取', () => {
  const frame = parseFrame('{"code":200,"data":{"type":"answer","answer":"你好"}}')
  assert.equal(frame.text, '你好')
  assert.equal(frame.finishReason, undefined)
})

test('完成帧：exec_elapsed_secs 收尾，且要读完 message_saved', () => {
  const frame = parseFrame('{"data":{"type":"answer","answer":"","exec_elapsed_secs":"1.25"}}')
  assert.equal(frame.finishReason, 'stop')
  assert.equal(frame.waitForEof, true)
  assert.equal(frame.text, undefined)
})

test('完成帧：零耗时也合法', () => {
  const frame = parseFrame('{"data":{"type":"answer","answer":"","exec_elapsed_secs":0}}')
  assert.equal(frame.finishReason, 'stop')
})

test('完成帧：空串/NaN/负数都不算完成', () => {
  for (const bad of ['""', '"abc"', '"-1"', '"NaN"']) {
    assert.throws(
      () => parseFrame(`{"data":{"type":"answer","answer":"x","exec_elapsed_secs":${bad}}}`),
      /非法的答案完成标记/,
    )
  }
})

test('元数据帧不许把内部字段当正文', () => {
  const frame = parseFrame('{"data":{"type":"node_status","status":"running","content":"内部节点详情"}}')
  assert.equal(frame.text, undefined)
})

test('message_saved 也不进正文', () => {
  const frame = parseFrame('{"data":{"type":"message_saved","content":"内部内容"}}')
  assert.equal(frame.text, undefined)
})

test('[DONE] 立即结束，不再等 EOF', () => {
  const frame = parseFrame('[DONE]')
  assert.equal(frame.finishReason, 'stop')
  assert.equal(frame.waitForEof, false)
})

test('业务码 429 变成限流错误', () => {
  assert.throws(() => parseFrame('{"code":429,"data":{}}'), (error) => {
    assert.equal(error.status, 429)
    assert.equal(error.code, 'rate_limited')
    return true
  })
})

test('业务码 401 标记登录过期', () => {
  assert.throws(() => parseFrame('{"code":401}'), (error) => {
    assert.equal(error.status, 401)
    assert.equal(error.signIn, 'expired')
    return true
  })
})

test('error 事件里的业务码按状态码分类，不是笼统流错误', () => {
  assert.throws(() => parseFrame('{"success":false,"data":{"code":429}}', 'error'), (error) => {
    assert.equal(error.status, 429)
    assert.equal(error.code, 'rate_limited')
    return true
  })
})

test('error 事件没有业务码时按流错误处理', () => {
  assert.throws(() => parseFrame('{"success":false}', 'error'), /流错误/)
})

test('非 JSON 帧报协议错误', () => {
  assert.throws(() => parseFrame('{not json'), /无法解析的 SSE JSON/)
})

test('finish_reason=content_filter 透传', () => {
  const frame = parseFrame('{"finish_reason":"content_filter"}')
  assert.equal(frame.finishReason, 'content_filter')
})

test('非法 finish_reason 报错', () => {
  assert.throws(() => parseFrame('{"finish_reason":"weird"}'), /不支持的完成原因/)
})
