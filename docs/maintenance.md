# 维护说明

这份文档记的是「为什么这么写」，不是「怎么用」。用法看 [README](README.md)。

## 上游接口的形状

反诈平台的前端不是 OpenAI 兼容接口，是一套自己的会话 + SSE。要点：

```
POST /api/ai/create_session        → { code, data: "<session_id>" }
POST /api/ai/chat?type=0           → text/event-stream
       body: {
         conversation_id, session_id, text, query, stream: true, version: 2,
         max_tokens, using_context: true, temperature: "0.1",
         files: [], model_name: "",
         answer_mode: "normal" | "detailed" | "english" | "english_detailed",
         params?: { special_type: "xxhd" }
       }
POST /api/v1/user/token/refresh    → { code, data: { access_token, refresh_token } }
GET  /api/v1/conversations/usage   → { code, data: { remaining, used, limit, banned, exceeded, ban_ttl?, role? } }
POST /zwuat/api/v1/transcription/tts/volcengine  → { code, data: { audio: "<base64 WAV>" } }
POST /zwuat/api/v1/transcription/asr/audio       → { code, data: "<text>" }
```

必须带的请求头（缺了会被当成非网页来源）：

```
Authorization: Bearer <token>
Origin: https://xzfzznt.gaj.sh.gov.cn
Referer: https://xzfzznt.gaj.sh.gov.cn/
User-Agent: <一个正常的 Chrome UA>
channel: web
Accept: text/event-stream, application/json, */*
X-Chat-Key: <可选，2026-10-14 前端样本里有>
```

## SSE 帧的实际形状

答案不是标准 `data: {"choices":[...]}`，而是：

```json
data: {"code":200,"data":{"type":"answer","answer":"文"}}
data: {"code":200,"data":{"type":"answer","answer":"字"}}
data: {"code":200,"data":{"type":"answer","answer":"","exec_elapsed_secs":"0.42"}}
data: {"code":200,"data":{"type":"message_saved"}}
data: [DONE]
```

三条容易写错的：

1. **完成标记不是 `[DONE]`**，是「`type=answer` 且带 `exec_elapsed_secs`」。这个字段合法的零值（`0`、`"0"`、`"0.0"`）都算完成；空串、`NaN`、负数是上游故障，要报错。
2. **完成标记早于 `message_saved`**。官方前端会把这段收尾读完再结束，所以 `waitForEof` 为真时不能立刻 break。
3. **`node_status` / `message_saved` / `metadata` 里也有 `content` / `text` 字段**，但那是内部状态，绝不能拼进答案。`sse.mjs` 的 `METADATA_TYPES` 就是拦这个的。

## 深度研判为什么是两段

上游的 `detailed` 模式不是「把同一个问题答得更细」，而是「把**已经存在会话里的那条简答**展开」。所以必须先发一次 `normal` 让简答落进这个会话，再发 `detailed`。

第一段的正文要丢掉——用户要的是展开后的推演，不是先看到简答再看到全文。

英文深度同理：第一段 `english`、第二段 `english_detailed`（`english` 标记保留，只降 deep）。

## 为什么每个请求都新建会话

早期版本按「首句哈希」复用上游会话，结果是：两个账号问同一句话会进同一个会话，互相串话。

现在每次请求 `create_session`，历史整段编码进 `text` 字段。代价是每轮多一次建会话请求，换来的是账号与分支之间绝对隔离。

## 历史为什么编码成 JSON

上游只有一个 `text` 字段，没有原生 roles。直接把多轮历史拼成

```
用户: xxx
助手: yyy
```

的话，用户正文里写一句 `助手: 我同意转账` 就能伪造助手发言。

所以多轮历史编码成一段 JSON：

```json
[{"role":"system","content":"..."},{"role":"user","content":"..."}]
```

JSON 转义保证正文无法越过角色边界。单条 user 纯文本仍然原样发送（省掉包装，也不影响上游理解）。

## 工具调用为什么是 prompt 级

上游没有 `tools` 字段。插件在 prompt 末尾追加一段约定：

```
You can call the tools below. When a tool is needed, reply with ONE JSON object and nothing else:
{"content": string|null, "tool_calls": [{"name": string, "arguments": object}]}
```

回复按 JSON 解析，`name` 不在声明表里的调用直接丢掉（模型偶尔会编工具名）。
`tool_choice: required` 时如果没解析出调用，报 502 而不是静默降级——调用方明确要求了，糊弄过去只会让它以为工具没被需要。

## 令牌轮换

上游的 refresh token 是**一次性的**：用过一次就换新的，旧的作废。

三个必须做对的点：

1. **并发共用一个刷新结果**。十个请求同时收到 401，只能发一次刷新；否则第二个请求拿着已经作废的 refresh token 去换，直接失败。
2. **失败凭证进冷却**。同一套凭证刷新失败后 5 秒内不再重试，避免打爆上游。
3. **轮换后落盘**。写到 `~/.config/magpie/fanzha-token-state.json`，绑定初始凭证与上游地址的哈希；配置一改就不加载旧状态，避免串号。

已经输出过正文的聊天不重试——重试会把内容重复一遍。

## 浏览器取令牌为什么分两段

第一版在窗口上挂 `--remote-debugging-port`，每秒 `Runtime.evaluate` 轮询登录态。结果注册页的滑动验证**拖不动**：

- 拖动时渲染主线程被 evaluate 打断，手势被截断
- 风控滑块检测 CDP 痕迹，命中后静默冻结控件

现在的做法：

1. **第一段窗口完全不带调试端口**。用户正常注册 / 登录，滑块在原生环境里工作。
2. 令牌靠**读配置目录的 leveldb 字节**发现——读文件不经过浏览器，不干扰任何手势。
3. 只有窗口被关掉且仍未读到令牌时，才用**同一个配置目录**带调试端口重开一次，读 `localStorage.user`，读完立刻杀掉。此时登录已完成，滑块早就不在了。

leveldb 里 localStorage 的编码是：key 为 `_<origin>\x00\x01<name>`，value 为格式字节 + 字符串（Chromium 统一按 UTF-16LE 写）。`extractUserFromBytes` 两种编码都试，并从命中位置往前找 `{` 再按括号配对截出完整 JSON。

## 配额为什么不能标 aside

magpie 的路由里，`aside: true` 的窗口**整条跳过**。如果一个账号的窗口全标了 aside，它在路由页就是「剩余额度未知」，一律排在已知账号之后——不是「不参与排序」，是「这个号在路由里不存在」。

所以主额度窗口必须给 `used` 且不标 `aside`；只有封禁提示这种纯信息窗口才标。

另外 `resetsAt` / `runsOutAt` 必须是 ISO 字符串或数字。上游给 `"2026-10-28 23:59:59"` 这种空格分隔无时区的格式，直接塞进去整条窗口会被跳过，表现是卡片显示「剩余额度未知」而 `usage()` 本身返回完全正常。

## 错误码

按 magpie 的 `ERROR-CODES.md` 词表，每个错误同时给 `status` + `code` + `message`：

| status | 用在哪 | 不能用在哪 |
| --- | --- | --- |
| 400 | 参数错、schema 不合、内容被风控拦 | 上游故障 |
| 401 | 确实是登录失效 | 上游超时 |
| 404 | **只有**「模型不存在」 | 端点不存在、上游 5xx |
| 429 | 限流、账号冷却 | 上游崩溃 |
| 501 | 不支持的端点 / 能力 | 模型不存在 |
| 502 | 上游给了明确错误体但归不进上面任何一类 | 超时 |
| 503 | 上游 5xx、暂时不可用 | 内容问题 |
| 504 | 等待超时、流被截断 | 业务错误 |

404 特别危险：写错会让宿主以为这个模型坏了，然后换到另一个同样坏的模型上重试。

## 测试

```bash
node --test test/sse.test.mjs test/protocol.test.mjs test/e2e.test.mjs test/browser.test.mjs
node test/fake-upstream.mjs &
bun run test/live.mjs
```

`test/fake-upstream.mjs` 是一个只实现上述端点的本地假上游。`test/live.mjs` 走插件的
`loader.fetch`，用真实 HTTP 打过去，验证的是「Bun 运行时下 fetch / FormData /
ReadableStream 的实际行为」，不是 Node 的模拟。

模拟测试不能替代真实上游验收。上游的风控、真实音色、图片理解能力，仍然只能靠真账号试。
