# 更新记录

倒序，最新在最上面。只记使用者能感知到的变化；内部重构与测试补全不写。

## 0.2.0 · 2026-12-11

登录方式换掉了，其余功能不变。

**账号密码登录**

- 新增「账号密码登录」：填邮箱或手机号 + 密码即可，**不开浏览器、不过滑块**
- 原因：上游的滑动验证只拦网页前端，登录接口本身不校验它。带正确的请求签名直接 POST 就能拿到令牌
- 密码在前端做一次 SHA-256 后发给上游，插件不保存明文密码、也不保存密码哈希

**邮箱验证码注册**

- 新增「注册新账号」：填邮箱、昵称、密码 → 收验证码 → 建号 → 自动登录
- 上游注册接口同样不校验滑块，整条链路纯 API 走通

**移除**

- 移除「用浏览器登录」方式。那条路要开窗口、要人工点、早期版本还会干扰滑块，既然接口能直连就没必要

**新增文档**

- [DISCLAIMER.md](DISCLAIMER.md)：免责声明与使用边界
- [docs/upstream-notes.md](docs/upstream-notes.md)：每个结论的来源、签名算法还原过程、上游改版后怎么重新摸

**保留**

- 「粘贴访问令牌」仍然可用，供已有令牌或想手动接管时使用

## 0.1.0 · 2026-12-11

首个版本。把国家反诈 AI（`xzfzznt.gaj.sh.gov.cn`）接成 magpie 的供应商。

**模型**

- `fanzha-ai` / `fanzha-ai-deep` / `fanzha-ai-en` / `fanzha-ai-en-deep` 四条通道，分别对应上游的 `normal` / `detailed`+`xxhd` / `english` / `english_detailed`
- `gpt-4o-mini` 作为兼容别名映射到 `fanzha-ai`
- 模型能力声明走 `modalities`，下游 agent 会正确写入 vision 能力

**对话**

- `/v1/chat/completions` 流式与非流式
- `/v1/responses`（Codex 的 `wire_api = "responses"`）双向转换
- 工具调用：上游没有原生 function calling，插件按 prompt 级约定把正文解析成 `tool_calls`；解析不出来就退化成纯文本，不让整轮失败
- 每个请求建一个独立上游会话，历史整段随请求带上，不同账号之间不会串话
- 深度研判两段式：先 `normal` 把简答落进会话，再 `detailed` 展开；第一段正文丢弃

**登录**

- 浏览器登录：起一个原生窗口让你注册 / 登录，插件读配置目录里 localStorage 的字节取令牌。**这个窗口不带任何调试端口**，页面上的滑块验证可以正常拖动
- 粘贴令牌：填完立刻调一次配额接口验证，令牌不可用当场报错
- 可选 `X-Chat-Key`，留空走旧行为

**音频**

- `/v1/audio/speech`：六种方言 / 语言，只出 WAV、只支持 `speed=1`。`alloy` 等六个 OpenAI 兼容名映射到普通话
- `/v1/audio/transcriptions`：接 `whisper-1`，返回 `json` 或 `text`
- 长文本按标点优先切段（每段 ≤150 字符），逐段验 RIFF/PCM 头再拼接；任一段坏了整次失败，不返回缺字音频

**配额**

- `/api/v1/conversations/usage` 换成 magpie 卡片上的百分比窗口，主窗口不标 `aside`
- 封禁状态另起一条 `aside` 窗口显示剩余解封时间
- 上游数据不完整时显示「剩余额度未知」，不猜

**令牌**

- 401 时刷新一次并重试一次，并发请求共用一个刷新结果，同一套失败凭证进 5 秒冷却
- 轮换后的凭证落盘到 `~/.config/magpie/fanzha-token-state.json`，重启后继续用
- 已经输出过正文的聊天不重试

**已知限制**

- 上游只吃文本 + 图片附件 URL，代理不下载图片，`detail` 只支持 `auto`
- 工具调用是 prompt 级约定，不是原生 function calling
- 上游不给 token 用量，`usage` 字段如实给 `null`
- 同一账号串行（`maxConcurrency: 1`），上游按账号处理同一会话
