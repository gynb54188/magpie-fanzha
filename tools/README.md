# 发布自检

`check.mjs` 是发布前跑一遍的只读检查。它不修改任何文件，只报告问题。

```sh
node tools/check.mjs
```

## 检查什么

| # | 项目 | 判据 |
| --- | --- | --- |
| 1 | `package.json` 必需字段 | `name` / `version` / `description` / `license` / `main` 齐全；`version` 是 semver；`license` 是 MIT；`type` 是 module |
| 2 | `magpie` 段 | `name` / `icon` / `summary` 中英文 / `maxConcurrency` 齐全；`icon` 是 `data:image/` 开头的 data URI |
| 3 | `files` 数组 | 包含 `index.mjs` / `lib` / `README.md` / `LICENSE` / `registry-entry.json` |
| 4 | `registry-entry.json` | `package` 与 `package.json` 的 `name` 一致；`name` / `providers` / `summary` 齐全 |
| 5 | CHANGELOG | 顶部标题写了当前版本号 |
| 6 | `releases/<version>.md` | 存在且非空 |
| 7 | `assets/icon.svg` | 存在 |
| 8 | 敏感内容 | 源码里没有 JWT 形态令牌、GitHub 令牌、本机绝对路径 |
| 9 | 语法 | 所有 `.mjs` 能过 `node --check` |
| 10 | 测试 | 四个测试文件全绿 |

## 为什么查敏感内容

插件要读写用户自己的上游令牌，代码里最容易出的事就是调试时粘了一个真令牌进去然后忘了删。
第 8 项会拦：

- `eyJhbGciOi...` —— JWT 形态
- `ghp_...` / `github_pat_...` —— GitHub 令牌
- `C:\Users\<名字>\...` / `/Users/<名字>/...` —— 本机绝对路径

测试文件里的假值（含 `fake` / `example` / `placeholder` / `test` 字样的）不算命中。

## 发布流程

```sh
# 1. 改版本号（按 VERSIONING.md 判断动哪一位）
#    package.json + CHANGELOG.md 标题 + README 近期更新

# 2. 从 CHANGELOG 生成发布说明
node tools/make-release.mjs

# 3. 自检
node tools/check.mjs

# 4. 推（见下）
```

`make-release.mjs` 从 `CHANGELOG.md` 顶部那条标题开始，一直截到下一条 `## ` 标题，
写成 `releases/<version>.md`。这样 CHANGELOG 和发布说明永远一致，不会两处各写一遍。

单独检查某个发布说明在不在：

```sh
node tools/make-release.mjs --check
```

## 推送到 GitHub

GitHub 从 2021-08-13 起停用了密码认证，`git push` 和 API 都只认 Personal Access Token。
`push.ps1` 把建仓库、设置标签、推 main、推 tag 串成一条命令：

```powershell
.\tools\push.ps1 -Token ghp_xxxxxxxx
```

它做六件事：跑自检 → 校验令牌 → 建仓库（已存在则跳过）→ 设描述与 topics →
推 main 与 tag → 打印安装命令。令牌只在该进程内存与临时 remote 里用，
推完立刻把 remote 换回不含令牌的地址。

令牌权限：

| 类型 | 需要的权限 |
| --- | --- |
| classic | 勾 `repo` |
| fine-grained | Contents: Read and write；Metadata: Read-only；Administration: Read and write（建仓库用） |

不想用脚本就手动来：

```sh
git remote add origin https://github.com/gynb54188/magpie-fanzha.git
git push -u origin main
git push origin --tags
```

推送时用户名填 GitHub 用户名，密码位置填令牌（不是账号密码）。

### 推送失败怎么排查

`Recv failure: Connection was reset` 是最常见的报错，含义是**连接被重置**，不是认证问题。
国内网络下 git 的 HTTPS 传输经常被拦，而 API 请求却正常——所以「能建仓库但推不上去」是典型症状。

先确认是网络还是认证：

```sh
# 认证：带令牌打 receive-pack 端点，200 表示令牌没问题
curl -s -o /dev/null -w "%{http_code}\n" \
  --proxy http://127.0.0.1:7890 \
  -u "x-access-token:<令牌>" -X POST \
  -H "Content-Type: application/x-git-receive-pack-request" \
  --data-binary @/dev/null \
  https://github.com/<owner>/<repo>.git/git-receive-pack
```

拿到 200 就说明认证没问题，剩下的全是网络。这时把代理写进**仓库级**配置（不要写全局，
免得影响别的仓库）：

```sh
git config --local http.proxy http://127.0.0.1:7890
```

如果环境里设了 `NO_PROXY=*`，git 会无视代理设置。运行时清掉：

```powershell
$env:NO_PROXY=""; $env:no_proxy=""
git push -u origin main
```

推完把代理配置和 remote 里的令牌都清掉：

```sh
git config --local --unset http.proxy
git remote set-url origin https://github.com/gynb54188/magpie-fanzha.git
```

### 中文描述变问号

PowerShell 5.1 发 JSON 时默认按 ANSI 编码，中文到 GitHub 上会变成 `????`。
`push.ps1` 已经把 body 转成 UTF-8 字节再发。手动调 API 时注意这一点：

```powershell
$json = '{"description":"中文描述"}'
$bytes = [Text.Encoding]::UTF8.GetBytes($json)
Invoke-RestMethod -Method Patch -Uri $uri -Headers $h -Body $bytes `
  -ContentType "application/json; charset=utf-8"
```
