# 本地假上游

`fake-upstream.mjs` 只实现本插件用到的那几个端点，用来在没有真账号、不消耗额度的
前提下验证整条链路。

## 起

```sh
node test/fake-upstream.mjs
# fake upstream on http://127.0.0.1:8899
```

换端口：

```sh
FAKE_PORT=9001 node test/fake-upstream.mjs
```

## 实现了什么

| 端点 | 行为 |
| --- | --- |
| `POST /api/ai/create_session` | 返回 `{ code: 200, data: "sess-<时间戳>" }` |
| `POST /api/ai/chat?type=0` | 返回 SSE：两段 `answer` + 带 `exec_elapsed_secs` 的完成帧 + `message_saved` + `[DONE]`。`answer_mode=detailed` 时回推演正文，否则回标准正文 |
| `GET /api/v1/conversations/usage` | 返回 `{ remaining: 14, used: 6, limit: 20, banned: false, exceeded: false, role: "personal" }` |
| `POST /api/v1/user/token/refresh` | 返回一对新令牌 |
| `POST /zwuat/api/v1/transcription/tts/volcengine` | 返回一段合法的 16kHz 单声道 PCM WAV（base64） |
| `POST /zwuat/api/v1/transcription/asr/audio` | 返回固定转写文本 |

每个请求都会往 stdout 打一行 JSON，含路径、`Authorization` 前 20 字符、请求体前 160 字符。
调协议的时候看这个比看插件日志直观。

## 怎么用

### 走 loader.fetch（推荐）

`test/live.mjs` 就是这么用的：

```sh
node test/fake-upstream.mjs &
bun run test/live.mjs
```

它把登录态指向假上游，然后从插件的 `loader.fetch` 发真实 HTTP 请求过去。验证的是
真实运行时下 `fetch` / `FormData` / `ReadableStream` 的行为，不是 Node 的模拟。

### 手动 curl

假上游不带鉴权，直接打：

```sh
curl -s http://127.0.0.1:8899/api/v1/conversations/usage
curl -s -X POST http://127.0.0.1:8899/api/ai/chat \
  -H "Content-Type: application/json" \
  -d '{"answer_mode":"detailed","text":"测试"}'
```

## 改行为

想试特定场景，直接改 `fake-upstream.mjs` 里的分支，或者加一个环境变量开关。
常见的几种：

- **想试 401 续期**：让 `/api/ai/chat` 第一次返回 401，第二次正常
- **想试空正文**：把 SSE 帧改成只有 `[DONE]`
- **想试限流**：返回 `429` 并带 `retry-after`
- **想试风控**：返回 `{ code: 403 }` 帧

改完记得把改动留在本地或分支上，不要合进主线——它只是测试夹具。

## 为什么单独一个文件

因为它要能脱离测试框架独立跑。`test/live.mjs` 需要它先起来，手动调协议也需要它。
塞进某个 `.test.mjs` 里就只能跟着那个文件的生命周期走。
