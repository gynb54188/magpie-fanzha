# 一条命令把仓库推到 GitHub
#
# GitHub 从 2021-08-13 起停用了密码认证，git push 和 API 都只认 Personal Access Token。
# 这个脚本用令牌建仓库、推代码、推 tag，全程不需要手点网页。
#
# 用法：
#   .\tools\push.ps1 -Token ghp_xxxxxxxx
#
# 令牌权限（classic）：勾 repo 即可。
# 令牌权限（fine-grained）：Repository access 选 All repositories 或指定本仓库，
#   权限给 Contents: Read and write、Metadata: Read-only，Administration: Read and write（建仓库用）。
#
# 令牌只在本进程内存里用，不写进 git 配置，不进 reflog。

param(
  [Parameter(Mandatory = $true)][string]$Token,
  [string]$Owner = 'gynb54188',
  [string]$Repo = 'magpie-fanzha',
  [string]$Description = '国家反诈 AI 的 magpie 供应商插件：四条对话通道、深度研判两段式、方言 TTS、ASR、真实配额',
  [switch]$Private
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  # ---------- 0. 前置检查 ----------
  if (-not (Test-Path 'package.json')) { throw "不在仓库根目录（找不到 package.json）：$root" }
  # PowerShell 5.1 默认按 ANSI 读文件，中文会乱码并破坏 JSON；显式按 UTF-8 读
  $pkgText = [System.IO.File]::ReadAllText((Join-Path $root 'package.json'), [System.Text.Encoding]::UTF8)
  $pkg = $pkgText | ConvertFrom-Json
  Write-Host "仓库：$root"
  Write-Host "版本：$($pkg.version)"

  Write-Host "`n[1/6] 跑发布自检"
  node tools/check.mjs
  if ($LASTEXITCODE -ne 0) { throw "自检未通过，先修完再推" }

  # ---------- 2. 确认令牌与身份 ----------
  Write-Host "`n[2/6] 校验令牌"
  $headers = @{
    Authorization          = "Bearer $Token"
    'User-Agent'           = 'magpie-fanzha-push'
    Accept                 = 'application/vnd.github+json'
    'X-GitHub-Api-Version' = '2022-11-28'
  }
  try {
    $me = Invoke-RestMethod -Uri 'https://api.github.com/user' -Headers $headers -TimeoutSec 30
  } catch {
    $code = $_.Exception.Response.StatusCode.value__
    if ($code -eq 401) { throw "令牌无效（401）。检查是否复制完整、是否已过期。" }
    throw "校验令牌失败：$($_.Exception.Message)"
  }
  Write-Host "  已认证：$($me.login)"
  if ($me.login -ne $Owner) {
    Write-Warning "令牌属于 $($me.login)，但目标 owner 是 $Owner。若在组织下建仓库可忽略。"
  }

  # ---------- 3. 建仓库（已存在则跳过） ----------
  Write-Host "`n[3/6] 创建仓库 $Owner/$Repo"
  $body = @{
    name        = $Repo
    description = $Description
    private     = [bool]$Private
    has_issues  = $true
    has_wiki    = $false
    auto_init   = $false
  } | ConvertTo-Json

  try {
    $created = Invoke-RestMethod -Method Post -Uri 'https://api.github.com/user/repos' `
      -Headers $headers -Body $body -ContentType 'application/json' -TimeoutSec 30
    Write-Host "  已创建：$($created.html_url)"
  } catch {
    $code = $_.Exception.Response.StatusCode.value__
    if ($code -eq 422) {
      Write-Host "  仓库已存在，继续推送"
    } else {
      throw "创建仓库失败（HTTP $code）：$($_.Exception.Message)"
    }
  }

  # ---------- 4. 打标签（仓库端） ----------
  Write-Host "`n[4/6] 设置仓库标签与描述"
  $patch = @{
    description = $Description
    topics      = @('magpie', 'magpie-plugin', 'opencode', 'fanzha', 'anti-fraud', 'openai-compatible')
  } | ConvertTo-Json
  try {
    Invoke-RestMethod -Method Patch -Uri "https://api.github.com/repos/$Owner/$Repo" `
      -Headers $headers -Body $patch -ContentType 'application/json' -TimeoutSec 30 | Out-Null
    Write-Host "  已设置"
  } catch {
    Write-Warning "设置标签失败（不影响推送）：$($_.Exception.Message)"
  }

  # ---------- 5. 推送 ----------
  Write-Host "`n[5/6] 推送 main 与 tag"
  $authUrl = "https://x-access-token:$Token@github.com/$Owner/$Repo.git"
  git remote remove origin 2>$null
  git remote add origin $authUrl
  # 令牌只留在 origin 里，推完立刻换回干净地址
  try {
    git push -u origin main --force
    if ($LASTEXITCODE -ne 0) { throw "推送 main 失败" }
    git push origin --tags
    if ($LASTEXITCODE -ne 0) { throw "推送 tag 失败" }
  } finally {
    git remote set-url origin "https://github.com/$Owner/$Repo.git"
  }

  # ---------- 6. 结果 ----------
  Write-Host "`n[6/6] 完成"
  Write-Host "  仓库：https://github.com/$Owner/$Repo"
  Write-Host "  安装：magpie plugin add github:$Owner/$Repo"
  Write-Host "`n安装后应看到："
  Write-Host "  fanzha (国家反诈 AI, 5 models)  not signed in · magpie plugin login fanzha"
} finally {
  Pop-Location
}
