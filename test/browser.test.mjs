import assert from 'node:assert/strict'
import test from 'node:test'

import { extractUserFromBytes, scanProfile } from '../lib/browser.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 按 Chromium 的写法造一条 localStorage 记录：
 *   key   = `_<origin>\x00\x01<name>`
 *   value = 0x01 + 字符串（UTF-16LE，非 ASCII 也用这个）
 * leveldb 的块外面还有一堆头部字节，这里用垃圾数据模拟。
 */
function record(origin, name, value, { utf16 = true } = {}) {
  const key = `_${origin}\u0000\u0001${name}`
  const encoded = utf16 ? Buffer.from(value, 'utf16le') : Buffer.from(value, 'latin1')
  return Buffer.concat([
    Buffer.from([0x01]),
    encoded,
    Buffer.from(key, utf16 ? 'utf16le' : 'latin1'),
  ])
}

function junk(size, seed = 7) {
  const out = Buffer.alloc(size)
  for (let i = 0; i < size; i++) out[i] = (i * seed) % 251
  return out
}

const TOKEN = 'FAKE-TEST-TOKEN.not-a-real-jwt.000'

const USER = JSON.stringify({
  accessToken: TOKEN,
  refreshToken: 'refresh-abc-123',
  phone: '17615618975',
})

test('UTF-16LE 编码的 user 记录能抠出来', () => {
  const buf = Buffer.concat([junk(500), record('https://xzfzznt.gaj.sh.gov.cn', 'user', USER), junk(500)])
  const found = extractUserFromBytes(buf)
  assert.ok(found)
  assert.equal(found.accessToken, TOKEN)
  assert.equal(found.refreshToken, 'refresh-abc-123')
})

test('ASCII/latin1 编码也能认', () => {
  const buf = Buffer.concat([junk(200), record('https://xzfzznt.gaj.sh.gov.cn', 'user', USER, { utf16: false })])
  const found = extractUserFromBytes(buf)
  assert.ok(found)
  assert.equal(found.accessToken, TOKEN)
})

test('记录前面有一堆别的键，不影响定位', () => {
  const noise = Buffer.concat([
    record('https://other.site', 'theme', '{"dark":true}'),
    record('https://xzfzznt.gaj.sh.gov.cn', 'lang', '"zh"'),
  ])
  const buf = Buffer.concat([noise, record('https://xzfzznt.gaj.sh.gov.cn', 'user', USER)])
  const found = extractUserFromBytes(buf)
  assert.ok(found)
  assert.equal(found.refreshToken, 'refresh-abc-123')
})

test('没有 accessToken 的 user 记录不算命中', () => {
  const partial = JSON.stringify({ phone: '17615618975', name: 'x' })
  const buf = Buffer.concat([junk(100), record('https://xzfzznt.gaj.sh.gov.cn', 'user', partial)])
  assert.equal(extractUserFromBytes(buf), null)
})

test('accessToken 为空串也不算命中', () => {
  const empty = JSON.stringify({ accessToken: '', refreshToken: 'r' })
  const buf = record('https://xzfzznt.gaj.sh.gov.cn', 'user', empty)
  assert.equal(extractUserFromBytes(buf), null)
})

test('refreshToken 缺失时给空串', () => {
  const only = JSON.stringify({ accessToken: 'tok-only' })
  const found = extractUserFromBytes(record('https://xzfzznt.gaj.sh.gov.cn', 'user', only))
  assert.equal(found.accessToken, 'tok-only')
  assert.equal(found.refreshToken, '')
})

test('refreshToken 类型不对（非字符串）时字节层仍能取出 accessToken', () => {
  const bad = JSON.stringify({ accessToken: 'tok', refreshToken: 12345 })
  const found = extractUserFromBytes(record('https://xzfzznt.gaj.sh.gov.cn', 'user', bad))
  assert.equal(found.accessToken, 'tok')
})

test('纯垃圾数据返回 null，不抛异常', () => {
  assert.equal(extractUserFromBytes(junk(4096)), null)
  assert.equal(extractUserFromBytes(Buffer.alloc(0)), null)
})

test('截断的 JSON 不崩，继续往后找完整的那条', () => {
  const broken = '{"accessToken":"half'
  const buf = Buffer.concat([
    record('https://xzfzznt.gaj.sh.gov.cn', 'user', broken),
    record('https://xzfzznt.gaj.sh.gov.cn', 'user', USER),
  ])
  const found = extractUserFromBytes(buf)
  assert.ok(found)
  assert.equal(found.accessToken, TOKEN)
})

test('scanProfile 扫 Default/Local Storage/leveldb 下的 .log 与 .ldb', () => {
  const root = mkdtempSync(join(tmpdir(), 'fanzha-scan-'))
  try {
    const dir = join(root, 'Default', 'Local Storage', 'leveldb')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '000001.log'), Buffer.concat([junk(64), record('https://xzfzznt.gaj.sh.gov.cn', 'user', USER)]))
    writeFileSync(join(dir, 'LOCK'), 'ignore me')
    const found = scanProfile(root)
    assert.ok(found)
    assert.equal(found.refreshToken, 'refresh-abc-123')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('scanProfile 目录不存在时返回 null', () => {
  assert.equal(scanProfile(join(tmpdir(), 'definitely-not-here-' + Date.now())), null)
})
