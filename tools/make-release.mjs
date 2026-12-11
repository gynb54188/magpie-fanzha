#!/usr/bin/env node
/**
 * 从 CHANGELOG.md 生成 releases/<version>.md。
 *
 * 约定（见 VERSIONING.md）：CHANGELOG 顶部那条标题就是当前版本，
 * 内容一直到下一条 `## ` 标题为止。
 *
 * 用法：
 *   node tools/make-release.mjs          生成当前版本
 *   node tools/make-release.mjs 0.1.0    生成指定版本
 *   node tools/make-release.mjs --check  只检查文件是否已存在且非空
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const check = process.argv.includes('--check')
const wanted = process.argv.slice(2).find((arg) => !arg.startsWith('--'))

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const version = wanted ?? pkg.version

const changelog = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8')
const lines = changelog.split(/\r?\n/)

// 找到目标版本的标题行
const startIndex = lines.findIndex((line) => /^##\s/.test(line) && line.includes(version))
if (startIndex < 0) {
  console.error(`CHANGELOG.md 里找不到版本 ${version} 的标题`)
  process.exit(1)
}

// 截到下一条标题为止
let endIndex = lines.length
for (let i = startIndex + 1; i < lines.length; i++) {
  if (/^##\s/.test(lines[i])) { endIndex = i; break }
}

const heading = lines[startIndex].replace(/^##\s*/, '')
const body = lines.slice(startIndex + 1, endIndex).join('\n').trim()

if (!body) {
  console.error(`版本 ${version} 的 CHANGELOG 内容是空的`)
  process.exit(1)
}

const target = join(ROOT, 'releases', `${version}.md`)

if (check) {
  if (!existsSync(target)) {
    console.error(`releases/${version}.md 不存在`)
    process.exit(1)
  }
  const existing = readFileSync(target, 'utf8').trim()
  if (!existing) {
    console.error(`releases/${version}.md 是空的`)
    process.exit(1)
  }
  console.log(`✓ releases/${version}.md 存在（${existing.length} 字符）`)
  process.exit(0)
}

// 正文里的一级标题去掉（文件自己会加），保留其余结构
const cleaned = body.replace(/^#\s+.*\r?\n+/, '')
const output = `# ${heading}\n\n${cleaned}\n`

mkdirSync(join(ROOT, 'releases'), { recursive: true })
writeFileSync(target, output, 'utf8')
console.log(`✓ 写入 releases/${version}.md（${output.length} 字符）`)
