# 上游接口是怎么摸清的

这份文档记录本插件的每个关键结论**来自哪里**。不是"我推测"，是"我在哪一行看到的、
用什么请求验证的"。你如果怀疑某个实现，照这里的步骤能自己复现。

## 结论速查

| 结论 | 来源 | 验证方式 |
| --- | --- | --- |
| 登录不需要滑块验证 | 实测 | 直接 POST `/api/v1/user/login`，返回"邮箱或密码错误"而非验证码错误 |
| 注册不需要滑块验证 | 实测 | 直接 POST `/api/v1/user/register`，返回"验证码错误"而非滑块错误 |
| 密码是 SHA-256 后上传 | 前端源码 | `index-mxiv1h4i-C4LVwl1z.js` 里 `sha256Hash` |
| 认证接口需要 HMAC 签名 | 前端源码 | 同文件 `buildAuthHeaders` / `buildAuthSecret` |
| 签名密钥是 `znt-auth-2026-11` | 前端源码 | 字符数组做 `c - 3` 位移还原 |
| 聊天用 `answer_mode` 四种取值 | 原项目 | [fanzha-ai-proxy](https://github.com/Ghostdehole/fanzha-ai-proxy) |
| 完成标记是 `exec_elapsed_secs` | 原项目 + 实测 | 同上，SSE 帧形状 |

## 一、前端资源清单

上游是 uni-app 打包的 SPA，所有逻辑都在 JS chunk 里，**没有服务端渲染**。这意味着
接口、字段、加密方式全都能从前端读出来。

```sh
# 首页只有一个入口 JS
curl -s https://xzfzznt.gaj.sh.gov.cn/ | grep -o 'assets/[^"]*\.js'
# → assets/index-mxiv1h4i-C4LVwl1z.js

# 主包 854KB，里面列了所有 chunk 名
curl -sO https://xzfzznt.gaj.sh.gov.cn/anti-fraud/assets/index-mxiv1h4i-C4LVwl1z.js
grep -o 'assets/[a-zA-Z0-9_.-]*\.js' index-mxiv1h4i-C4LVwl1z.js | sort -u | wc -l
# → 67 个 chunk
```

关键 chunk：

| chunk | 内容 |
| --- | --- |
| `index-mxiv1h4i-C4LVwl1z.js` | 主包：ApiClient、签名、密码哈希、加解密 |
| `index-mxiv1h4i-DN9EHpE9.js` | 登录页：表单字段与提交逻辑 |
| `verify-mxiv1h4i-B0H5m5uJ.js` | 验证码输入页（找回密码用） |
| `authLock-mxiv1h4i-CvQrx0xK.js` | 本地失败计数（5 次锁 15 分钟） |
| `index-mxiv1h4i-DveHohoG.js` | 邮箱登录页 |

## 二、登录接口

### 字段结构

登录页 `index-mxiv1h4i-DN9EHpE9.js` 里的提交逻辑：

```js
const t = { password: await N(s.password), remember_me: false }
// phone 模式
t.phone = s.phone
// email 模式
t.email = s.email
T(t)  // → POST /api/v1/user/login
```

`N` 是主包导出的 `V`，而 `V` 就是 `sha256Hash`：

```js
function sha256Hash(e){ return CryptoJS.SHA256(e).toString(CryptoJS.enc.Hex) }
```

所以 **`password` 字段是明文密码的 SHA-256 十六进制**，不是明文，也不是 RSA。

成功响应的读取：

```js
accessToken:  m.access_token || m.token
refreshToken: m.refresh_token
```

### 实测

```sh
curl -s -X POST https://xzfzznt.gaj.sh.gov.cn/api/v1/user/login \
  -H 'Content-Type: application/json' \
  -H "X-Auth-Timestamp: $(date +%s)" \
  -H "X-Auth-Key: <HMAC>" \
  -d '{"email":"probe@example.com","password":"<sha256>","remember_me":false}'
# → {"code":400,"message":"邮箱或密码错误"}
```

**返回的是账号错误，不是验证码错误、不是签名错误**——说明登录接口不校验滑块。

## 三、签名机制

主包里有一段 `PROTECTED_AUTH_PATHS`：

```js
PROTECTED_AUTH_PATHS = [
  "/api/v1/user/login", "/api/v1/user/register",
  "/api/v1/user/sms/send", "/api/v1/user/email/send",
  "/api/v1/user/email/send-code", "/api/v1/user/email/login",
  "/api/v1/user/password/reset",
]

buildAuthHeaders = (url) => {
  const t = matchProtectedAuthPath(url)
  if (!t) return {}
  const n = Math.floor(Date.now()/1000).toString()
  return {
    "X-Auth-Timestamp": n,
    "X-Auth-Key": hmacSha256Hex(buildAuthSecret(), `${n}|${t}`),
  }
}
```

密钥不是明文写的，是三段字符数组拼的：

```js
SEG1 = "znt-", SEG2 = "11-", SEG3 = [100,120,119,107,48,53,51,53,57], OFFSET = 3
buildAuthSecret = () => SEG1 + SEG3.map(c => String.fromCharCode(c - OFFSET)).join("") + SEG2.split("").reverse().join("")
```

算一遍：

```
[100,120,119,107,48,53,51,53,57] - 3 → [97,117,116,104,45,50,48,50,54] → "auth-2026"
"znt-" + "auth-2026" + "11-".reverse() → "znt-auth-2026-11"
```

另一个 `buildChatSecret`（对应 `X-Chat-Key`）：

```
[102,107,100,119,48,53,51,53,57] - 3 → "chat-2026"
"znt-" + "chat-2026" + "90-".reverse() → "znt-chat-2026-09"
```

它的 sha256 是 `003f1b7a77c75f72968a8517489df47d46bc831449796ba442ebdd7ab1341c04`，
对应前端 `chatKeyHash()`。本插件默认不发 `X-Chat-Key`——旧接口不带也能聊，
带上只是更贴近网页行为。如果哪天聊天被拒，可以先试补这个头。

## 四、注册流程

```sh
# 1. 发验证码
POST /api/v1/user/email/send
{"email":"you@example.com","scene":"register"}
# → {"code":200,"message":"验证码发送成功"}

# 2. 建号（需要 nickname，password 同样是 sha256）
POST /api/v1/user/register
{"email":"...","password":"<sha256>","nickname":"...","code":"123456","scene":"register"}
# → {"code":200}  验证码不对时 {"code":400,"message":"验证码错误"}

# 3. 注册成功不返回令牌，要再登录一次
POST /api/v1/user/login
```

**实测这两步都不需要滑块。** 网页上那个滑动验证只拦前端交互，不拦接口。

## 五、为什么不用浏览器取 Cookie

早期版本的做法是：起一个浏览器窗口，让用户在里面登录，插件从配置目录的 leveldb
里读 `localStorage.user`。

这条路走不通，原因是注册页的滑动验证：

1. 挂 `--remote-debugging-port` 会被风控检测，滑块直接静默冻结
2. 每秒 `Runtime.evaluate` 轮询会打断拖动，手势被截断
3. 去掉调试端口后滑块能拖了，但注册仍然要人工在窗口里点

**既然接口本身不校验滑块，就没必要过浏览器这一道。** 现在直接打接口：

```
账号密码 → POST /api/v1/user/login → access_token / refresh_token
```

浏览器方案已从插件里移除，`lib/browser.mjs` 里的 leveldb 解析仍保留（有 11 项测试），
供"从本机已登录的浏览器里取令牌"这类场景复用，但不在登录流程里。

## 六、聊天与配额

这两部分来自原项目 [fanzha-ai-proxy](https://github.com/Ghostdehole/fanzha-ai-proxy)
的实测记录，本插件逐条移植：

```
POST /api/ai/create_session        → { code, data: "<session_id>" }
POST /api/ai/chat?type=0           → text/event-stream
     answer_mode: normal | detailed | english | english_detailed
     params.special_type = "xxhd"  → 触发深度研判
POST /api/v1/user/token/refresh    → { data: { access_token, refresh_token } }
GET  /api/v1/conversations/usage   → { data: { remaining, used, limit, banned, exceeded, ... } }
POST /zwuat/api/v1/transcription/tts/volcengine  → { data: { audio: <base64 WAV> } }
POST /zwuat/api/v1/transcription/asr/audio       → { data: "<text>" }
```

SSE 帧形状与完成标记的细节见 [docs/maintenance.md](maintenance.md)。

## 七、上游改版时怎么重新摸

前端是 SPA，改版后旧结论全失效。重新走的顺序：

```sh
# 1. 抓主包
curl -s https://xzfzznt.gaj.sh.gov.cn/ | grep -o 'assets/[^"]*\.js'

# 2. 找签名密钥（如果 SEG 数组变了，这里会变）
grep -o 'buildAuthSecret[^;]*' index-*.js

# 3. 找登录字段
grep -o 'user/login[^}]*}' index-*.js

# 4. 找密码处理
grep -o 'password:[^,]*' index-*.js

# 5. 验证：用错误账号打一次，看返回是"账号错误"还是"签名错误"
```

**判据只有一条**：拿错误密码打登录接口。

- 返回「邮箱或密码错误」→ 签名与字段都对，只差正确凭证
- 返回「签名错误 / 未授权 / 400 无 message」→ 密钥或字段变了

## 八、边界

上面所有内容都是**读前端公开代码 + 打自己的请求**得到的，没有：

- 破解任何加密内容
- 绕过任何账号体系
- 冒用他人身份
- 触碰上游的服务端代码

插件做的事，等价于"用 curl 模拟网页自己发的请求"，只是把格式翻译成 OpenAI 兼容。
使用边界见 [DISCLAIMER.md](DISCLAIMER.md)。
