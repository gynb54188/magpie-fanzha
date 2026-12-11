# 致谢

这个插件的第一版就踩满了坑，能跑起来靠的是把上游每一条实际行为都当证据，而不是照文档猜。
下面按贡献类型列出。

## 协议还原

| 贡献者 | 内容 |
| --- | --- |
| [@Ghostdehole](https://github.com/Ghostdehole) | [fanzha-ai-proxy](https://github.com/Ghostdehole/fanzha-ai-proxy) 把上游私有接口摸清了：`create_session` 换会话、`api/ai/chat?type=0` 的 SSE 形状、`answer_mode` 四种取值、`params.special_type = "xxhd"` 触发深度研判、`token/refresh` 的轮换语义。本插件的协议层是对这份实现的逐条移植 |
| [@yizhipipihe](https://github.com/yizhipipihe) | 深度模式同会话两段式请求、凭证导入与启动脚本 |

## 宿主契约

| 来源 | 内容 |
| --- | --- |
| [magpie-qwenwork-affiliate](https://github.com/Johorion/magpie-qwenwork-affiliate) 的 `HOOKS.md` | magpie 插件六个钩子的字段级契约、`auth.usage` 窗口语义、`authorize()` 不能阻塞用户、`instructions` 必须挂在返回值上、`auth.options` 的 `placement` 只认字符串 |
| [magpie-doubao-work-auth](https://github.com/miaocell/magpie-doubao-work-auth) | `loader` 的 `fetch(input, init)` 实际形状、Responses API 双向转换的写法、模型 `capabilities` 与 `modalities` 的派生关系、错误码词表（`ERROR-CODES.md`）的用法。本插件的目录结构也照它对齐 |

## 排查过程

| 场景 | 结论 |
| --- | --- |
| 注册页滑动验证拖不动 | 起窗口时挂了 `--remote-debugging-port` 并每秒 `Runtime.evaluate` 轮询，拖动时渲染主线程被打断、手势被截断，风控滑块同时因 CDP 痕迹静默冻结。改成第一段窗口完全不带调试端口、只读配置目录 leveldb 字节取令牌 |
| 未登录时聊天返回的是异常而不是 401 | `loader(getAuth)` 里 `getAuth()` 抛错直接冒到钩子外。宿主只认 Response 里的 status/code，异常会被当成插件内部故障 |
| 模型 `image` 能力被判为 false | 宿主只从 `modalities` 数组或 `capabilities.input` 派生；`capabilities.input` 需要 `inputSaid` 判定通过才采纳。补 `modalities: { input: ['text','image'] }` 后转 true |
| 深度模式答案不完整 | 上游的原生完成标记是「`type=answer` 且带 `exec_elapsed_secs`」，不是 `[DONE]`；且它早于 `message_saved`，要像官方前端一样把收尾读完 |

## 竞品参考

排查过程中看了同类项目的公开记录，有些结论（比如「上游只吃文本 + 附件 URL，代理不下载图片」）是从它们的 issue 和文档里先看到的：

- [Ghostdehole/fanzha-ai-proxy](https://github.com/Ghostdehole/fanzha-ai-proxy)

---

如果漏了谁，或者上面的描述不准确，欢迎指出。
