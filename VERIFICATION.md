# 验证记录 · magpie-fanzha

被改对象：`Ghostdehole/fanzha-ai-proxy`（Python FastAPI 本地反代）→ magpie 原生 provider 插件。
原件未改动：`E:\工作区\_fz\fanzha-ai-proxy-main`（下载副本，只读参考）。

## 1. 形态变更（DIFF 摘要）

| 原实现 | 新实现 | 位置 |
|---|---|---|
| `uvicorn` 监听 `127.0.0.1:8088` | 无进程、无端口；宿主进程内 `loader.fetch` 接管 | `index.mjs` |
| `.env` 里 `FANZHA_ACCESS_TOKEN` | magpie 账号体系；`auth.methods` 两种登录 | `index.mjs` `auth` |
| `get_token.py`（playwright） | `lib/browser.mjs`：直接走 CDP，Node/Bun 自带 WebSocket | `lib/browser.mjs` |
| `client.py` `AntiFraudClient` | `lib/client.mjs` `createClient()` | `lib/client.mjs` |
| `routers/chat.py` `_lines`/`_events`/`_parse_frame` | `lib/sse.mjs` `sseLines`/`sseEvents`/`parseFrame` | `lib/sse.mjs` |
| `adapter.py` `OpenAIAdapter` | `lib/protocol.mjs` `validateChat`/`extractPrompt`/`decodeReply` | `lib/protocol.mjs` |
| `routers/audio.py` | `lib/audio.mjs` `handleSpeech`/`handleTranscription` | `lib/audio.mjs` |
| `routers/dashboard.py`（HTML 看板） | `lib/usage.mjs` → magpie 卡片窗口 | `lib/usage.mjs` |
| `utils.py` WAV 拼接（Python `wave`） | `lib/utils.mjs` 手写 RIFF 解析与重建 | `lib/utils.mjs` |
| 无 | Responses API（Codex `wire_api="responses"`）双向转换 | `lib/protocol.mjs` |
| 无 | 工具调用（prompt 级约定 → `tool_calls`） | `lib/protocol.mjs` |

## 2. 宿主注册结果（Observed）

```
$ magpie plugin list
E:\工作区\magpie-fanzha  on
  fanzha (国家反诈 AI, 5 models)  not signed in · magpie plugin login fanzha
```

`plugin-providers.json` 中 `fanzha` 条目：

| 字段 | 值 | 判据 |
|---|---|---|
| `provides` | `fanzha` | provider 已注册 |
| `models` | 5 | `fanzha-ai` / `-deep` / `-en` / `-en-deep` / `gpt-4o-mini` |
| `usage` | `true` | 配额钩子被识别 |
| `renews` | `true` | 续期钩子被识别 |
| `methods` | `oauth`, `api` | 两种登录入口都在 |
| `models[0].image` / `imageSaid` | `true` / `true` | 下游 agent 会写入 vision 能力 |
| `models[0].inputs` | `["text","image"]` | 模态声明生效 |
| `maxConcurrency` | `1` | 账号串行 |

## 3. 单元与集成测试（Observed）

```
$ node --test test/sse.test.mjs test/protocol.test.mjs test/e2e.test.mjs test/browser.test.mjs
# tests 75 / # pass 75 / # fail 0

$ bun test          （magpie 自带的 Bun 1.4.2 / 1.4.5 各跑一次）
75 pass / 0 fail
```

覆盖点：

- SSE：`\r\n` / 孤立 `\r` / BOM / 末帧无分隔符 / 多行 data 拼接 / 字节上限前置 / `exec_elapsed_secs` 完成标记（含 `0`、拒 `""`/`NaN`/负值）/ 元数据帧不进正文 / `[DONE]` / 业务码 401-403-429 分类 / 非法 `finish_reason`
- 协议：单条 user 原样 / 多轮 JSON 编码（正文引号无法越界）/ 未知模型 404 / 温度与 token 上限校验 / 中性默认值放行、改行为参数 400 / `stream_options` / 图片块与 `detail=auto` / assistant 不许带图 / 工具往返（`tool_calls` + `tool_call_id`）/ `withTools` / `decodeReply` 四分支 / Responses 双向
- 端到端（模拟上游）：非流式、流式、深度两段式、英文深度、每请求新会话、401 续期重试、无 refresh 不重试、空正文 502、429 透传、未知模型 404、工具流式 `tool_calls`、Responses 通道、TTS 单段/别名/参数拒绝、ASR json/扩展名拒绝、配额四种状态
- 浏览器取令牌：leveldb 字节解析 11 项（UTF-16LE / latin1 / 前置噪声 / 截断 JSON / 空 token / 缺 refreshToken / 垃圾数据 / 目录遍历）

## 4. 真实链路验收（Observed）

`test/live.mjs` 走插件 `loader.fetch` → 真实 HTTP → 本地假上游，用 magpie 的 Bun 1.4.2 运行：

```
(pass) 非流式聊天打通假上游
(pass) 流式聊天分块 + [DONE]
(pass) 深度模式两段式拿到推演正文
(pass) 配额钩子读到假上游的真实额度
(pass) 未登录时聊天返回 401 sign_in_required
(pass) 未知模型 404
(pass) 不支持的端点 501
(pass) 模型列表端点
(pass) TTS 经 loader 拿到可解析的 WAV
(pass) ASR 经 loader 拿回转写文本
10 live checks passed
```

## 5. 修复记录（缺陷 → 证据 → 修法）

| # | 缺陷 | 证据 | 修法 |
|---|---|---|---|
| 1 | `tool` 角色被白名单拦掉，工具链第二轮必失败 | `protocol.test.mjs` 用例 13 报「role 只支持 system/developer/user/assistant」 | `ROLES` 加 `tool` |
| 2 | `authorize()` 里阻塞等用户 10 分钟 → 宿主双向死锁 | HOOKS 陷阱 1；`_smoke2.mjs` 实测 callback 阻塞 | 拆成 `startBrowserCapture()` 立即返回 + `callback()` 里等 |
| 3 | `refresh()` 返回旧 `refreshToken`，轮换后的凭证丢失 | 对照 `lib/client.mjs` 的 `saveTokenState` | 改用 `client.refreshToken` |
| 4 | `loader(getAuth)` 的鉴权异常冒到钩子外，宿主拿不到结构化 401 | `test/live.mjs` 第 5 项 FAIL：异常而非 401 | 先 `getAuth().then(ok, err)` 收口，未登录时返回 401 响应对象 |
| 5 | `capabilities.input` 不被宿主采纳，`image` 判为 false | `plugin-providers.json` 里 `image:false` / `imageSaid:false` | 补 `modalities: { input: ['text','image'] }`；重装后 `image:true` |
| 6 | **登录页滑动验证拖不动**（截图实证：注册页滑块按住无反应） | 旧实现在窗口上挂了 `--remote-debugging-port`，且每秒 `Runtime.evaluate` 轮询登录态；拖动时渲染主线程被 evaluate 打断，手势被截断，风控滑块同时因 CDP 痕迹静默冻结 | 改为两段式：第一段窗口**完全不带调试端口**，只靠读配置目录 leveldb 字节发现令牌（读文件不经过浏览器）；仅当窗口被关掉且仍未读到令牌时，才用同一配置目录带调试端口重开一次读 `localStorage.user`，读完立刻杀掉 |
| 7 | `instructions` 挂在 method 上，宿主读不到 | `authorize()` 返回里没有 `instructions` 键（实测 keys 只有 url/method/opened/callback） | 移进 `authorize()` 的返回值 |

### 5.1 滑块问题的实测证据

```
$ node -e '...startBrowserCapture...'   # 第一段窗口起来 3.5 秒后查进程
本插件起的 edge 进程: 15
带 remote-debugging-port 的: 0
命令行: "...\msedge.exe" --user-data-dir=...\Temp\magpie-fanzha-Nfscsh
        --no-first-run --no-default-browser-check https://xzfzznt.gaj.sh.gov.cn/
```

15 个进程无一携带调试端口，命令行干净。滑块在原生窗口里工作，不再被轮询打断。

leveldb 解析另有 11 项单元测试（`test/browser.test.mjs`），覆盖 UTF-16LE / latin1 两种编码、前置噪声键、截断 JSON、空 token、缺失 refreshToken、纯垃圾数据、`scanProfile` 目录遍历。

## 6. 回滚

```powershell
magpie plugin rm "E:\工作区\magpie-fanzha"
```

插件是纯新增目录，未改动宿主任何既有文件。卸载后 `fanzha` provider 与账号记录一并消失；原 Python 仓库 `E:\工作区\_fz\fanzha-ai-proxy-main` 保持原样，随时可回去跑 8088。

## 7. NOT RUN（需真实账号）

| 项 | 原因 | 复现命令 |
|---|---|---|
| 真实上游聊天 | 本机无 `xzfzznt.gaj.sh.gov.cn` 账号令牌 | `magpie plugin login fanzha` 后 `magpie provider test fanzha` |
| 真实令牌续期 | 需要会轮换的 refresh token | 登录后等 access 过期，或在请求中观察 `~/.config/magpie/fanzha-token-state.json` 是否更新 |
| 真实 TTS 音色 | 需上游额度 | 登录后 `curl` `/v1/audio/speech`，`voice=shanghainese` |
| 浏览器取令牌全流程 | 需要人工在窗口里登录 | `magpie plugin login fanzha` 选第 1 项 |
| 网关 `/v1/chat/completions` 全链路 | 网关只列已登录 provider；未登录时 fanzha 不在列表 | 登录后 `curl http://127.0.0.1:3425/v1/chat/completions -H "Authorization: Bearer <key>" -d '{"model":"fanzha/fanzha-ai","messages":[...]}'` |
