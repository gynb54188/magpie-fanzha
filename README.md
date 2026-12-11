<div align="center">

<img src="https://raw.githubusercontent.com/Ghostdehole/magpie-fanzha/main/assets/icon.svg" width="120" alt="magpie-fanzha" />

# magpie-fanzha

**不用跑本地反代，不用养端口**

把国家反诈 AI（官方智脑平台）接成 [magpie](https://usemagpie.ai) 网关上的一组模型

[![License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

[安装](#装) · [登录](#登录) · [模型](#拿到的模型) · [功能](#功能) · [限制](#已知限制) · [致谢](CREDITS.md) · [声明](NOTICE.md)

</div>

---

登录一次之后，Claude Code、Codex、OpenCode 或任何走 OpenAI 兼容接口的客户端都能直接调用，消耗的是这个账号自己的周期额度。

- **不用装客户端。** 模型调用、配额查询、音频合成全走 HTTP。登录用浏览器窗口或粘贴令牌即可。
- **不用跑进程。** 原项目要 `python main.py` 起一个 8088 端口；这个插件跑在 magpie 进程里，没有端口、没有守护。
- **令牌归 magpie 管。** 多账号各自独立，一个账号被限流 magpie 会自动换下一个。
- **配额进路由。** 真实剩余额度直接进 magpie 的看板和路由排序，不是假的进度条。
- **方言语音。** 普通话、沪语、东北话、广西话、重庆话、英语六种音色，加语音转文字。

## 近期更新

| 版本 | 内容 |
| --- | --- |
| 0.1.0 | 首个版本：四条对话通道、深度研判两段式、方言 TTS、ASR、真实配额。详见 [CHANGELOG](CHANGELOG.md) |

## 功能

### 对话

- OpenAI 兼容的 `/v1/chat/completions`，以及 Codex 用的 `/v1/responses`
- 流式与非流式，逐字输出
- 工具调用（`tool_calls`）：上游没有原生 function calling，插件按约定把回复解析成调用；解析不出来就退化成纯文本，不让整轮失败
- 深度研判（`fanzha-ai-deep`）：调用官方 `xxhd` 推演引擎，做定性与推演分析
- 每个请求独立上游会话，历史整段随请求带上，不同账号之间不会串话

### 图片

把图片放进消息即可，走 `image_url` 字段：

```json
{
  "messages": [{
    "role": "user",
    "content": [
      { "type": "text", "text": "这张截图里的话术是诈骗吗？" },
      { "type": "image_url", "image_url": { "url": "https://example.com/shot.png" } }
    ]
  }]
}
```

支持 `data:` 内联和 `http(s):` 远程地址。**代理本身不下载图片**，URL 原样转给上游，实际图像理解能力取决于上游。`detail` 只支持 `auto`。

### 语音

合成支持六种音色：

| `voice` | 语言 |
| --- | --- |
| `mandarin` | 普通话（默认） |
| `shanghainese` | 沪语 |
| `dongbei` | 东北话 |
| `guangxi` | 广西话 |
| `chongqing` | 重庆话 |
| `english` | 英语 |

```sh
curl http://127.0.0.1:3425/v1/audio/speech \
  -H "Authorization: Bearer <magpie key>" \
  -H "Content-Type: application/json" \
  -d '{"model":"fanzha/tts-1","input":"不轻信、不透露、不转账","voice":"shanghainese"}' \
  --output warning.wav
```

只出 **WAV**、只支持 `speed=1`。`alloy`、`echo`、`fable`、`onyx`、`nova`、`shimmer` 六个 OpenAI 兼容名都映射到普通话，不代表复刻同名音色。

长文本按标点优先切段（每段 ≤150 字符），逐段验 RIFF/PCM 头再拼接。任一段坏了整次失败——返回缺字音频比报错更糟。

语音识别接 `whisper-1`，返回 `json` 或 `text`。

### 配额

卡片上直接显示这个账号的周期额度：

```
反诈 AI · personal
周期提问额度                    6 / 20 次    30%
```

被风控封禁时另起一条提示，带剩余解封时间。上游数据不完整时显示「剩余额度未知」——不猜。

## 拿到的模型

| 模型 | 上游模式 | 说明 |
| --- | --- | --- |
| `fanzha-ai` | `answer_mode=normal` | 中文标准问答，速度快 |
| `fanzha-ai-deep` | `detailed` + `special_type=xxhd` | 中文深度研判，走官方推演引擎 |
| `fanzha-ai-en` | `answer_mode=english` | 国际版英文标准问答 |
| `fanzha-ai-en-deep` | `answer_mode=english_detailed` | 英文深度研判 |
| `gpt-4o-mini` | 同 `fanzha-ai` | 兼容性别名，方便只认这个 id 的客户端 |

**深度模式是两段式。** 上游的 `detailed` 不是「答得更细」，而是「把已经存在会话里的那条简答展开」。所以插件先发一次 `normal` 让简答落进会话，再发 `detailed` 展开，第一段正文丢弃。代价是每轮消耗两次额度，换来的是真正的推演正文。

`cost` 一律填 0：上游按账号周期额度计费，没有每百万 token 的单价，填了就是编价格。

## 装

在 magpie 里：**插件 → 添加插件**，来源填

```
github:Ghostdehole/magpie-fanzha
```

想锁版本就加 `#` 和 tag，例如 `github:Ghostdehole/magpie-fanzha#0.1.0`。

命令行也行：

```sh
magpie plugin add github:Ghostdehole/magpie-fanzha
```

本地开发可以直接指路径：

```sh
magpie plugin add E:\工作区\magpie-fanzha
```

装完应该看到：

```
fanzha (国家反诈 AI, 5 models)  not signed in · magpie plugin login fanzha
```

## 登录

两种方式，在 magpie 的账号面板里选。

### 方式一：用浏览器登录（推荐）

插件会开一个**原生 Edge/Chrome 窗口**（独立临时配置目录，退出即弃），你在里面注册或登录。

这个窗口**不带任何自动化调试通道**——注册页的滑块验证可以正常拖动。插件靠读配置目录里 localStorage 的字节发现令牌，读文件不经过浏览器，不会打断你的手势。登录成功后窗口自动收走。

```sh
magpie plugin login fanzha
```

### 方式二：粘贴令牌

自己在浏览器里登录 `https://xzfzznt.gaj.sh.gov.cn`，然后：

1. `F12` 打开开发者工具 → **Application**（应用程序）→ **Local Storage** → 点站点域名
2. 找到键名 `user` 的那一项，展开 JSON，复制 `accessToken`（和可选的 `refreshToken`）
3. 粘进 magpie 的登录框

填完立刻调一次配额接口验证。令牌不可用当场报错，不会让你以为登录成功了。

### 可选：X-Chat-Key

2026-10-14 的官方前端样本显示，聊天请求除 Bearer 令牌外还发一个 `X-Chat-Key` 头。留空就走旧行为。

从你自己登录后的网页实际聊天请求里取（F12 → Network → 找 `chat` 请求 → Request Headers）。它只发给聊天接口，不替代访问令牌。

## 令牌续期

上游的 refresh token 是**一次性的**：用过一次就换新的。

插件处理了三个点：

- 并发请求共用一个刷新结果，不会拿着已作废的 refresh token 去换第二次
- 同一套失败凭证进 5 秒冷却，不打爆上游
- 轮换后的凭证落盘到 `~/.config/magpie/fanzha-token-state.json`，重启后继续用

已经输出过正文的聊天不重试——重试会把内容重复一遍。

## 已知限制

- **工具调用是 prompt 级约定**，不是原生 function calling。上游只回一段文本，插件按 JSON 解析成 `tool_calls`；上游若改拒答措辞，解析会退化成纯文本（不报错，但不调工具）。
- **代理不下载图片**。URL 原样转给上游，实际理解能力取决于上游。
- **不给 token 用量**。上游没有可靠的计数，`usage` 字段如实给 `null`，不编数字。
- **同一账号串行**（`maxConcurrency: 1`）。上游按账号处理同一会话，并发高了会互相干扰。
- **深度模式消耗双倍额度**。两段式决定的，没法省。
- **注册需要真实手机号**。插件不参与、也不该参与这一步。

## 排查

`magpie plugin list` 里显示 `not signed in` → `magpie plugin login fanzha`。

| 状态码 | 含义 | 怎么办 |
| --- | --- | --- |
| `401 sign_in_required` | 令牌失效 | 重新登录 |
| `403 audit_blocked` | 上游内容风控 | 换个问法 |
| `404 model_not_found` | 模型 id 不对 | 从 `/v1/models` 里选 |
| `429 rate_limited` | 限流或账号冷却 | 等，或换账号 |
| `504 upstream_timeout` | 到不了政务域名 | 见下 |

**`504 upstream_timeout`**：全局 TUN 代理会把发往政务域名的请求分流到不可达节点。把 `xzfzznt.gaj.sh.gov.cn` 设成直连，或关掉全局代理再试。

**配额卡片显示「剩余额度未知」**：上游返回的数据不完整，插件不猜。直接查：

```sh
curl -s "https://xzfzznt.gaj.sh.gov.cn/api/v1/conversations/usage" \
  -H "Authorization: Bearer <access-token>" -H "channel: web"
```

**注册页滑块拖不动**：如果你用的是插件开的窗口，先确认装的是 0.1.0 以上版本（早期版本挂了调试端口，会干扰滑块）。也可以直接用你自己的 Edge 注册，再把令牌粘进来，两条路等价。

## 开发

```sh
# 75 项单元与集成测试（模拟上游 + leveldb 解析）
node --test test/sse.test.mjs test/protocol.test.mjs test/e2e.test.mjs test/browser.test.mjs

# 10 项真实链路验收（走 loader.fetch，打本地假上游）
node test/fake-upstream.mjs &
bun run test/live.mjs
```

`test/fake-upstream.mjs` 是一个只实现上游那几个端点的本地假上游，不需要真账号、不消耗额度。`test/live.mjs` 用 magpie 自带的 Bun 跑，验证的是真实运行时下 `fetch` / `FormData` / `ReadableStream` 的行为。

接口细节与设计取舍见 [docs/maintenance.md](docs/maintenance.md)。

## 许可

代码按 [MIT](LICENSE) 授权。图标、插件名、简介不随 MIT 授权，详见 [NOTICE](NOTICE.md)。

本项目是独立的协议适配插件，与公安部、国家反诈中心、上海市公安局及上游运营方没有任何隶属、授权或合作关系。
