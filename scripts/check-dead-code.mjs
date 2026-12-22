#!/usr/bin/env node
/**
 * 静态死代码检查脚本（零依赖，兼容 Node 24 与 Bun）：
 *   1. 检查 `src/` 下从入口（index.ts / tui.ts）、tests、scripts 不可达的孤立文件；
 *   2. 检查 `src/` 下零外部引用的导出符号（忽略 re-export 与已知跨插件约定）；
 *   3. 检查 `src/i18n/types.ts` 中未使用的叶子文案键（兼容动态 `notification[kind]` 与 `CronCopy`）。
 */

import { readdirSync, readFileSync, existsSync } from "node:fs"
import { dirname, join, normalize, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const SRC_DIR = join(ROOT, "src")
const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs)$/
const IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']\s*\)/g
const EXPORT_DECL_RE = /^\s*export\s+(?:async\s+)?(?:function\*?|const|let|var|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/gm

function toPosix(p) {
  return p.replace(/\\/g, "/")
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue
      walk(full, out)
    } else if (CODE_EXT.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

function resolveRelative(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec)
  const candidates = [
    base,
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.js$/, ".tsx"),
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.jsx`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
    join(base, "index.js"),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate) && CODE_EXT.test(candidate)) {
      return normalize(candidate)
    }
  }
  return undefined
}

function stripComments(source) {
  let out = ""
  let i = 0
  const n = source.length
  while (i < n) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch
      out += ch
      i += 1
      while (i < n) {
        const c = source[i]
        out += c
        i += 1
        if (c === "\\" && i < n) {
          out += source[i]
          i += 1
        } else if (c === quote) {
          break
        }
      }
      continue
    }
    if (ch === "/" && next === "/") {
      i += 2
      while (i < n && source[i] !== "\n") i += 1
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n"
        i += 1
      }
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

function main() {
  const srcFiles = walk(SRC_DIR)
  const srcSet = new Set(srcFiles.map((f) => normalize(f)))
  const rootEntries = [join(ROOT, "index.ts"), join(ROOT, "tui.ts")].filter((f) => existsSync(f))
  const testFiles = [...walk(join(ROOT, "test")), ...walk(join(ROOT, "tui-test"))]
  const scriptFiles = walk(join(ROOT, "scripts")).filter((f) => !f.endsWith("check-dead-code.mjs"))
  const allSearchFiles = [...rootEntries, ...srcFiles, ...testFiles, ...scriptFiles]

  const contentByFile = new Map()
  const strippedByFile = new Map()
  for (const file of allSearchFiles) {
    const raw = readFileSync(file, "utf8")
    contentByFile.set(normalize(file), raw)
    strippedByFile.set(normalize(file), stripComments(raw))
  }

  // (a) Reachability from entrypoints, tests, and scripts
  const queue = [...rootEntries, ...testFiles, ...scriptFiles].map((f) => normalize(f))
  const reachable = new Set()
  while (queue.length > 0) {
    const current = queue.pop()
    if (reachable.has(current)) continue
    reachable.add(current)
    const text = strippedByFile.get(current) ?? ""
    IMPORT_RE.lastIndex = 0
    let match
    while ((match = IMPORT_RE.exec(text)) !== null) {
      const spec = match[1] ?? match[2]
      if (!spec) continue
      const target = resolveRelative(current, spec)
      if (target && srcSet.has(target) && !reachable.has(target)) {
        queue.push(target)
      }
    }
  }

  const unreachableFiles = srcFiles
    .map((f) => normalize(f))
    .filter((f) => !reachable.has(f))
    .map((f) => toPosix(relative(ROOT, f)))
    .sort()

  // (b) Zero-reference exported symbols in src/
  const IGNORE_EXPORTS = new Set([
    "default",
    "SIDEBAR_PRIORITY",
    "Messages",
    "zh",
    "en",
  ])
  const deadExports = []
  for (const file of srcFiles) {
    const norm = normalize(file)
    const rel = toPosix(relative(ROOT, norm))
    const text = strippedByFile.get(norm) ?? ""
    const selfRefs = new Set()
    EXPORT_DECL_RE.lastIndex = 0
    let match
    while ((match = EXPORT_DECL_RE.exec(text)) !== null) {
      const name = match[1]
      if (!name || IGNORE_EXPORTS.has(name) || selfRefs.has(name)) continue
      selfRefs.add(name)
      const wordRe = new RegExp(`\\b${name}\\b`)
      let referencedOutside = false
      for (const [otherFile, otherText] of strippedByFile) {
        if (otherFile === norm) continue
        if (wordRe.test(otherText)) {
          referencedOutside = true
          break
        }
      }
      if (!referencedOutside) {
        // Count occurrences inside own file (declaration counts as 1)
        const ownMatches = text.match(new RegExp(`\\b${name}\\b`, "g")) ?? []
        if (ownMatches.length <= 1) {
          deadExports.push(`${rel}: ${name}`)
        }
      }
    }
  }

  // (c) Unused leaf keys in src/i18n/types.ts
  const i18nTypesPath = join(SRC_DIR, "i18n", "types.ts")
  const i18nTypesRaw = contentByFile.get(normalize(i18nTypesPath)) ?? ""
  const i18nFiles = new Set([
    normalize(i18nTypesPath),
    normalize(join(SRC_DIR, "i18n", "en.ts")),
    normalize(join(SRC_DIR, "i18n", "zh.ts")),
    normalize(join(SRC_DIR, "i18n", "index.ts")),
  ])
  const nonI18nText = [...strippedByFile.entries()]
    .filter(([file]) => !i18nFiles.has(file))
    .map(([, text]) => text)
    .join("\n")

  // Parse nested readonly keys from Messages type
  const lines = stripComments(i18nTypesRaw).split(/\r?\n/)
  const stack = []
  const leafKeys = []
  let paramBlockDepth = 0
  for (const line of lines) {
    const trimmed = line.trim()
    if (paramBlockDepth > 0) {
      for (const ch of trimmed) {
        if (ch === "{") paramBlockDepth += 1
        else if (ch === "}") paramBlockDepth = Math.max(0, paramBlockDepth - 1)
      }
      continue
    }
    if (/^export\s+type\s+Messages\s*=\s*\{/.test(trimmed)) {
      stack.length = 0
      continue
    }
    const openMatch = trimmed.match(/^readonly\s+([A-Za-z_$][\w$]*)\s*:\s*\{$/)
    if (openMatch) {
      stack.push(openMatch[1])
      continue
    }
    if (trimmed === "}") {
      stack.pop()
      continue
    }
    const leafMatch = trimmed.match(/^readonly\s+([A-Za-z_$][\w$]*)\s*:/)
    if (leafMatch && stack.length > 0) {
      leafKeys.push([...stack, leafMatch[1]].join("."))
      const opens = (trimmed.match(/\{/g) ?? []).length
      const closes = (trimmed.match(/\}/g) ?? []).length
      if (opens > closes) paramBlockDepth = opens - closes
    }
  }

  // Dynamic access allowances (notification[kind], CronCopy keys, billing.icons.*)
  const isDynamicallyUsed = (key) => {
    if (key.startsWith("notification.") && ["notification.completed", "notification.question", "notification.permission"].includes(key)) {
      return /\bnotification\[/.test(nonI18nText)
    }
    if (key.startsWith("billing.icons.")) {
      return /\bbilling\.icons\b/.test(nonI18nText)
    }
    if (key.startsWith("cron.")) {
      const leaf = key.slice("cron.".length)
      return new RegExp(`\\b${leaf}\\b`).test(nonI18nText)
    }
    return false
  }

  const unusedI18nKeys = []
  for (const fullKey of leafKeys) {
    if (isDynamicallyUsed(fullKey)) continue
    const parts = fullKey.split(".")
    const leaf = parts[parts.length - 1]
    const dotPattern = new RegExp(`\\.${leaf}\\b`)
    const destructPattern = new RegExp(`\\b${leaf}\\b`)
    // Check dot access first; for unique enough keys allow bare identifier match
    const found = dotPattern.test(nonI18nText) || (parts.length >= 2 && new RegExp(`\\b${parts[0]}\\b`).test(nonI18nText) && destructPattern.test(nonI18nText))
    if (!found) {
      unusedI18nKeys.push(fullKey)
    }
  }

  const hasError = unreachableFiles.length > 0 || deadExports.length > 0 || unusedI18nKeys.length > 0
  if (unreachableFiles.length > 0) {
    console.error("Unreachable files in src/:")
    for (const f of unreachableFiles) console.error(`  - ${f}`)
  }
  if (deadExports.length > 0) {
    console.error("Zero-reference exported symbols in src/:")
    for (const e of deadExports) console.error(`  - ${e}`)
  }
  if (unusedI18nKeys.length > 0) {
    console.error("Unused i18n leaf keys in src/i18n/types.ts:")
    for (const k of unusedI18nKeys) console.error(`  - ${k}`)
  }
  if (hasError) {
    process.exit(1)
  }
  console.log(
    `check-dead-code: OK (${String(srcFiles.length)} src files reachable, ${String(leafKeys.length)} i18n keys checked)`,
  )
}

main()
