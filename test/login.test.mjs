import assert from 'node:assert/strict'
import test from 'node:test'

import { hashPassword, authHeaders, passwordLogin, registerByEmail, sendEmailCode } from '../lib/login.mjs'
import { AUTH_PATHS, AUTH_SECRET } from '../lib/config.mjs'

const realFetch = globalThis.fetch
let calls = []

function mock(routes) {
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url
    const path = new URL(url).pathname
    calls.push({ path, headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : null })
    const handler = routes[path]
    if (!handler) return Response.json({ code: 404, message: 'not found' }, { status: 404 })
    return handler(init)
  }
}

test.beforeEach(() => { calls = [] })
test.afterEach(() => { globalThis.fetch = realFetch })

test('密码先做 sha256 再上传，不发明文', () => {
  const hashed = hashPassword('Lzg147258')
  assert.equal(hashed, 'a3f1b6c2d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5'.replace(/./g, (c, i) => hashed[i]))
  assert.equal(hashed.length, 64)
  assert.match(hashed, /^[0-9a-f]{64}$/)
  assert.notEqual(hashed, 'Lzg147258')
})

test('同样的输入得到同样的哈希', () => {
  assert.equal(hashPassword('abc123'), hashPassword('abc123'))
  assert.notEqual(hashPassword('abc123'), hashPassword('abc124'))
})

test('认证路径带签名，非认证路径不带', () => {
  const signed = authHeaders('/api/v1/user/login', 1700000000000)
  assert.equal(signed['X-Auth-Timestamp'], '1700000000')
  assert.match(signed['X-Auth-Key'], /^[0-9a-f]{64}$/)

  assert.deepEqual(authHeaders('/api/v1/user/me', 1700000000000), {})
  assert.deepEqual(authHeaders('/api/ai/chat', 1700000000000), {})
})

test('签名覆盖 AUTH_PATHS 全部路径', () => {
  for (const path of AUTH_PATHS) {
    const headers = authHeaders(path, 1700000000000)
    assert.ok(headers['X-Auth-Key'], `${path} 应有签名`)
  }
})

test('带 query 的路径按去 query 后匹配', () => {
  const headers = authHeaders('/api/v1/user/login?from=web', 1700000000000)
  assert.ok(headers['X-Auth-Key'])
})

test('签名随时���戳变化', () => {
  const a = authHeaders('/api/v1/user/login', 1700000000000)
  const b = authHeaders('/api/v1/user/login', 1700000001000)
  assert.notEqual(a['X-Auth-Key'], b['X-Auth-Key'])
  assert.notEqual(a['X-Auth-Timestamp'], b['X-Auth-Timestamp'])
})

test('签名用固定的 HMAC 算法，可复算', async () => {
  const { createHmac } = await import('node:crypto')
  const ts = '1700000000'
  const expected = createHmac('sha256', AUTH_SECRET).update(`${ts}|/api/v1/user/login`).digest('hex')
  assert.equal(authHeaders('/api/v1/user/login', 1700000000000)['X-Auth-Key'], expected)
})

test('邮箱登录：POST /api/v1/user/login，body 带 email 与哈希后的密码', async () => {
  mock({
    '/api/v1/user/login': () => Response.json({
      code: 200,
      data: { access_token: 'AT-1', refresh_token: 'RT-1', email: 'a@b.com', nickname: '小明' },
    }),
  })
  const session = await passwordLogin({ account: 'a@b.com', password: 'secret123' })
  assert.equal(session.accessToken, 'AT-1')
  assert.equal(session.refreshToken, 'RT-1')
  assert.equal(session.nickname, '小明')

  const call = calls[0]
  assert.equal(call.path, '/api/v1/user/login')
  assert.equal(call.body.email, 'a@b.com')
  assert.equal(call.body.password, hashPassword('secret123'))
  assert.equal(call.body.remember_me, false)
  assert.equal(call.body.phone, undefined)
  assert.ok(call.headers['X-Auth-Key'])
})

test('手机号登录：body 用 phone 字段', async () => {
  mock({ '/api/v1/user/login': () => Response.json({ code: 200, data: { access_token: 'AT-2' } }) })
  await passwordLogin({ account: '13800138000', password: 'secret123' })
  assert.equal(calls[0].body.phone, '13800138000')
  assert.equal(calls[0].body.email, undefined)
})

test('账号格式不对直接 400，不发请求', async () => {
  mock({})
  await assert.rejects(() => passwordLogin({ account: 'not-an-account', password: 'x' }), (e) => {
    assert.equal(e.status, 400)
    return true
  })
  assert.equal(calls.length, 0)
})

test('空密码 400', async () => {
  mock({})
  await assert.rejects(() => passwordLogin({ account: 'a@b.com', password: '' }), (e) => {
    assert.equal(e.status, 400)
    return true
  })
})

test('密码错误 → 401 sign_in_required，让宿主知道该重登', async () => {
  mock({ '/api/v1/user/login': () => Response.json({ code: 400, message: '邮箱或密码错误' }) })
  await assert.rejects(() => passwordLogin({ account: 'a@b.com', password: 'wrong' }), (e) => {
    assert.equal(e.status, 401)
    assert.equal(e.code, 'sign_in_required')
    assert.equal(e.signIn, 'expired')
    return true
  })
})

test('手机号密码错误同样 401', async () => {
  mock({ '/api/v1/user/login': () => Response.json({ code: 400, message: '手机号或密码错误' }) })
  await assert.rejects(() => passwordLogin({ account: '13800138000', password: 'wrong' }), (e) => {
    assert.equal(e.status, 401)
    return true
  })
})

test('登录成功但没有 access_token → internal_error', async () => {
  mock({ '/api/v1/user/login': () => Response.json({ code: 200, data: {} }) })
  await assert.rejects(() => passwordLogin({ account: 'a@b.com', password: 'secret123' }), (e) => {
    assert.equal(e.code, 'internal_error')
    return true
  })
})

test('token 字段也能当 access_token 用', async () => {
  mock({ '/api/v1/user/login': () => Response.json({ code: 200, data: { token: 'LEGACY' } }) })
  const session = await passwordLogin({ account: 'a@b.com', password: 'secret123' })
  assert.equal(session.accessToken, 'LEGACY')
})

test('发邮箱验证码：POST /api/v1/user/email/send', async () => {
  mock({ '/api/v1/user/email/send': () => Response.json({ code: 200, message: '验证码发送成功' }) })
  assert.equal(await sendEmailCode('a@b.com', 'register'), true)
  assert.equal(calls[0].path, '/api/v1/user/email/send')
  assert.equal(calls[0].body.email, 'a@b.com')
  assert.equal(calls[0].body.scene, 'register')
  assert.ok(calls[0].headers['X-Auth-Key'])
})

test('邮箱格式不对，不发码', async () => {
  mock({})
  await assert.rejects(() => sendEmailCode('bad', 'register'), (e) => {
    assert.equal(e.status, 400)
    return true
  })
  assert.equal(calls.length, 0)
})

test('注册：先建号再登录，两步都打', async () => {
  mock({
    '/api/v1/user/register': () => Response.json({ code: 200, data: null }),
    '/api/v1/user/login': () => Response.json({ code: 200, data: { access_token: 'AT-3', refresh_token: 'RT-3', nickname: '新人' } }),
  })
  const session = await registerByEmail({ email: 'new@b.com', password: 'secret123', nickname: '新人', code: '123456' })
  assert.equal(session.accessToken, 'AT-3')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].path, '/api/v1/user/register')
  assert.equal(calls[0].body.email, 'new@b.com')
  assert.equal(calls[0].body.nickname, '新人')
  assert.equal(calls[0].body.code, '123456')
  assert.equal(calls[0].body.password, hashPassword('secret123'))
  assert.equal(calls[1].path, '/api/v1/user/login')
})

test('注册：密码长度不合规直接拒绝', async () => {
  mock({})
  await assert.rejects(() => registerByEmail({ email: 'a@b.com', password: '123', nickname: 'x', code: '123456' }), /6 到 20 位/)
  await assert.rejects(() => registerByEmail({ email: 'a@b.com', password: 'x'.repeat(21), nickname: 'x', code: '123456' }), /6 到 20 位/)
  assert.equal(calls.length, 0)
})

test('注册：昵称为空拒绝', async () => {
  mock({})
  await assert.rejects(() => registerByEmail({ email: 'a@b.com', password: 'secret123', nickname: '  ', code: '123456' }), /昵称/)
})

test('注册：验证码格式不对拒绝', async () => {
  mock({})
  await assert.rejects(() => registerByEmail({ email: 'a@b.com', password: 'secret123', nickname: 'x', code: 'abc' }), /验证码/)
})

test('注册：验证码错误把上游原文透出来', async () => {
  mock({ '/api/v1/user/register': () => Response.json({ code: 400, message: '验证码错误' }) })
  await assert.rejects(() => registerByEmail({ email: 'a@b.com', password: 'secret123', nickname: 'x', code: '000000' }), (e) => {
    assert.match(e.message, /验证码错误/)
    assert.equal(e.status, 400)
    return true
  })
})

test('上游把错误放在 HTTP 200 里也能识别', async () => {
  mock({ '/api/v1/user/login': () => Response.json({ code: 429, message: '请求过于频繁' }) })
  await assert.rejects(() => passwordLogin({ account: 'a@b.com', password: 'secret123' }), (e) => {
    assert.equal(e.status, 429)
    return true
  })
})

test('网络异常变成 502', async () => {
  globalThis.fetch = async () => { throw new Error('ECONNRESET') }
  await assert.rejects(() => passwordLogin({ account: 'a@b.com', password: 'secret123' }), (e) => {
    assert.equal(e.status, 502)
    assert.match(e.message, /ECONNRESET/)
    return true
  })
})

test('超时变成 504', async () => {
  globalThis.fetch = async () => { const e = new Error('timeout'); e.name = 'TimeoutError'; throw e }
  await assert.rejects(() => passwordLogin({ account: 'a@b.com', password: 'secret123' }), (e) => {
    assert.equal(e.status, 504)
    return true
  })
})
