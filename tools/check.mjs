#!/usr/bin/env node
/**
 * 发布前自检。只读，不改任何文件。
 *
 * 检查项：
 *   1. package.json 的 version / name / license 齐全
 *   2. registry-entry.json 与 package.json 的 package / name 一致
 *   3. CHANGELOG.md 顶部有当前版本的标题
 *   4. releases/<version>.md 存在
 *   5. assets/icon.svg 存在，package.json 的 magpie.icon 是 data URI
 *   6. 源码里没有硬编码的令牌、本机绝对路径
 *   7. 所有 .mjs 能通过语法检查
 *   8. 测试全绿
 *
 * 用法：node tools/check.mjs
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const problems = []
const notes = []

const fail = (message) => problems.push(message)
const note = (message) => notes.push(message)

function readJSON(rel) {
  const path = join(ROOT, rel)
  if (!existsSync(path)) {
    fail(`${rel} 不存在`)
    return null
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    fail(`${rel} 不是合法 JSON：${error.message}`)
    return null
  }
}

/* ---------------------------------------------------------------- */
/* 1. package.json                                                   */
/* ---------------------------------------------------------------- */

const pkg = readJSON('package.json')
if (pkg) {
  for (const field of ['name', 'version', 'description', 'license', 'main']) {
    if (!pkg[field]) fail(`package.json 缺 ${field}`)
  }
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version ?? '')) fail(`version 不是 semver：${pkg.version}`)
  if (pkg.license !== 'MIT') fail(`license 应为 MIT，实际 ${pkg.license}`)
  if (pkg.type !== 'module') fail('type 应为 module')

  const magpie = pkg.magpie ?? {}
  if (!magpie.name) fail('package.json 缺 magpie.name（插件卡片标题）')
  if (!magpie.icon) fail('package.json 缺 magpie.icon')
  else if (!/^data:image\//.test(magpie.icon)) fail('magpie.icon 必须是 data:image/ 开头的 data URI')
  if (!magpie.summary?.zh || !magpie.summary?.en) fail('magpie.summary 需要中英文两段')
  if (!Number.isInteger(magpie.maxConcurrency) || magpie.maxConcurrency < 1) fail('magpie.maxConcurrency 必须是正整数')

  const files = pkg.files ?? []
  for (const entry of ['index.mjs', 'lib', 'README.md', 'LICENSE', 'registry-entry.json']) {
    if (!files.includes(entry)) fail(`package.json 的 files 缺 ${entry}`)
  }
}

/* ---------------------------------------------------------------- */
/* 2. registry-entry.json                                            */
/* ---------------------------------------------------------------- */

const registry = readJSON('registry-entry.json')
if (registry && pkg) {
  if (registry.package !== pkg.name) fail(`registry-entry.package (${registry.package}) 与 package.json 的 name (${pkg.name}) 不一致`)
  if (!registry.name) fail('registry-entry 缺 name')
  if (!Array.isArray(registry.providers) || registry.providers.length === 0) fail('registry-entry 缺 providers')
  if (!registry.summary?.zh || !registry.summary?.en) fail('registry-entry.summary 需要中英文两段')
}

/* ---------------------------------------------------------------- */
/* 3 & 4. CHANGELOG 与 releases                                      */
/* ---------------------------------------------------------------- */

if (pkg) {
  const changelogPath = join(ROOT, 'CHANGELOG.md')
  if (!existsSync(changelogPath)) {
    fail('CHANGELOG.md 不存在')
  } else {
    const changelog = readFileSync(changelogPath, 'utf8')
    const heading = changelog.split(/\r?\n/).find((line) => /^##\s/.test(line)) ?? ''
    if (!heading.includes(pkg.version)) fail(`CHANGELOG 顶部标题没写当前版本 ${pkg.version}：${heading}`)
  }

  const releasePath = join(ROOT, 'releases', `${pkg.version}.md`)
  if (!existsSync(releasePath)) fail(`releases/${pkg.version}.md 不存在`)
}

/* ---------------------------------------------------------------- */
/* 5. assets                                                         */
/* ---------------------------------------------------------------- */

if (!existsSync(join(ROOT, 'assets', 'icon.svg'))) fail('assets/icon.svg 不存在')

/* ---------------------------------------------------------------- */
/* 6. 敏感内容                                                       */
/* ---------------------------------------------------------------- */

const SOURCE_EXT = /\.(mjs|js|json|md|svg)$/i
const SKIP_DIRS = new Set(['node_modules', '.git'])

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue
    const path = join(dir, name)
    const info = statSync(path)
    if (info.isDirectory()) walk(path, out)
    else if (SOURCE_EXT.test(name)) out.push(path)
  }
  return out
}

const PATTERNS = [
  { re: /eyJhbGciOi[A-Za-z0-9_-]{10,}/, what: 'JWT 形态的令牌' },
  { re: /ghp_[A-Za-z0-9]{20,}/, what: 'GitHub 个人访问令牌' },
  { re: /github_pat_[A-Za-z0-9_]{20,}/, what: 'GitHub 细粒度令牌' },
  // <名字> / <name> 这类尖括号占位符不算真实路径
  { re: /[A-Za-z]:\\Users\\(?!<)[^\\'"\s]+\\/, what: '本机绝对路径' },
  { re: /\/Users\/(?!<)[a-z0-9._-]+\//, what: 'macOS 本机路径' },
]

// 说明「检查什么」的文档本身会写出这些模式，跳过它们
const PATTERN_DOCS = new Set(['tools/README.md', 'docs/maintenance.md', 'NOTICE.md'])

for (const path of walk(ROOT)) {
  const rel = relative(ROOT, path).replace(/\\/g, '/')
  if (PATTERN_DOCS.has(rel)) continue
  // 测试里的假令牌与文档里的占位符不算
  const isTest = rel.startsWith('test/') || rel.startsWith('tools/')
  const text = readFileSync(path, 'utf8')
  for (const { re, what } of PATTERNS) {
    const match = text.match(re)
    if (!match) continue
    if (isTest && /fake|example|placeholder|test/i.test(match[0])) continue
    fail(`${rel} 里疑似有${what}：${match[0].slice(0, 40)}`)
  }
}

/* ---------------------------------------------------------------- */
/* 7. 语法                                                           */
/* ---------------------------------------------------------------- */

const sources = walk(ROOT).filter((path) => path.endsWith('.mjs'))
for (const path of sources) {
  try {
    execFileSync(process.execPath, ['--check', path], { stdio: 'pipe' })
  } catch (error) {
    fail(`${relative(ROOT, path)} 语法错误：${String(error.stderr ?? error.message).slice(0, 200)}`)
  }
}
note(`语法检查 ${sources.length} 个 .mjs`)

/* ---------------------------------------------------------------- */
/* 8. 测试                                                           */
/* ---------------------------------------------------------------- */

const TEST_FILES = [
  'test/sse.test.mjs',
  'test/protocol.test.mjs',
  'test/e2e.test.mjs',
  'test/browser.test.mjs',
  'test/login.test.mjs',
]

try {
  const out = execFileSync(process.execPath, ['--test', ...TEST_FILES], { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' })
  const pass = out.match(/^# pass (\d+)/m)?.[1]
  const failCount = out.match(/^# fail (\d+)/m)?.[1]
  note(`测试：${pass} 通过 / ${failCount} 失败`)
  if (failCount !== '0') fail(`测试有 ${failCount} 项失败`)
} catch (error) {
  const out = String(error.stdout ?? '') + String(error.stderr ?? '')
  const failCount = out.match(/^# fail (\d+)/m)?.[1] ?? '?'
  fail(`测试未通过（${failCount} 项失败）`)
}

/* ---------------------------------------------------------------- */

for (const line of notes) console.log(`  · ${line}`)

if (problems.length) {
  console.log('')
  for (const problem of problems) console.log(`  ✗ ${problem}`)
  console.log(`\n${problems.length} 项待修`)
  process.exit(1)
}

console.log('\n✓ 发布自检通过')
