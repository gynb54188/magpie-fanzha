# 贡献

## 提 issue 之前

先跑一遍自检，很多问题它会直接告诉你：

```sh
node tools/check.mjs
```

出问题时能贴的东西（按有用程度排）：

1. **`magpie plugin list` 的输出** —— 确认插件装上了、provider 注册了
2. **报错原文** —— 状态码 + `error.code` + `error.message` 三段都要，别只写「报错了」
3. **哪一步卡住** —— 装插件 / 登录 / 调模型 / 查配额，四步卡的地方不一样
4. **上游真实响应**（如果拿得到）—— `curl` 直接打上游，看是插件的问题还是上游的问题

## 改代码

```sh
# 语法 + 测试 + 元数据一致性，一次跑完
node tools/check.mjs

# 单独跑测试
node --test test/sse.test.mjs test/protocol.test.mjs test/e2e.test.mjs test/browser.test.mjs

# 真实链路（走 loader.fetch 打本地假上游，不需要真账号）
node test/fake-upstream.mjs &
bun run test/live.mjs
```

## 提交约定

- **一个 PR 只做一件事。** 修 bug 和加功能分开，否则没法单独回滚。
- **新增行为要带测试。** `test/` 下已有的四个文件按层分：`sse` 管流解析、`protocol` 管请求校验与协议转换、`e2e` 管端到端、`browser` 管令牌提取。
- **改错误码要对照 `docs/maintenance.md` 的词表。** 404 尤其危险——写错会让宿主以为模型坏了，然后换到另一个同样坏的模型上重试。
- **改版本号按 `VERSIONING.md`。** 判断标准只有一条：装上这版之后，用户要不要动手改点什么。
- **改 `CHANGELOG.md` 只写用户能感知的变化。** 内部重构、测试补全、注释修改不写。

## 加新功能时的检查清单

- [ ] 新钩子或新字段是否对照过 magpie 的实际契约（不是猜的）
- [ ] 错误路径是否给了 `status` + `code` + `message` 三件套
- [ ] 流式路径是否会在出错后正确 `close()`，而不是让客户端当成正常结束
- [ ] 是否处理了「上游返回空内容」——不能给客户端一个空回答
- [ ] 涉及凭证的路径是否避免了落盘明文、日志泄漏
- [ ] `node tools/check.mjs` 全绿

## 不要做的事

- 不要往仓库里提交真实令牌、Cookie、`~/.config/magpie/fanzha-token-state.json`
- 不要在代码里硬编码本机绝对路径（`tools/check.mjs` 会拦）
- 不要把上游的私有接口地址改成可配置项——它是固定的，做成配置只会让人填错
