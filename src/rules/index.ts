/**
 * AGENTS.md / CLAUDE.md / instructions 规则文件发现、统计、原子保存与外部编辑器拉起服务。
 *
 * 输入：当前工作区目录、环境变量、目标路径与内容。
 * 输出：按 OpenCode 实际加载优先级排列的规则文件清单、估算 token、保存结果或外部打开状态。
 * 预期：
 *   - 发现顺序对齐 OpenCode：全局 ~/.config/opencode/AGENTS.md → 项目根到当前目录的 AGENTS.md（缺失时回退 CLAUDE.md）
 *     → 子目录嵌套 AGENTS.md（按需加载）→ opencode.json(c) 中配置的 instructions；
 *   - 全局与项目根缺失 AGENTS.md 时保留可一键创建的占位条目；
 *   - 保存走 writeTextAtomic，并限制写入范围在全局配置目录、~/.claude 或当前项目树内的规则文件；
 *   - 外部编辑器拉起前拦截纯终端编辑器（vim/nvim/nano 等），避免破坏 OpenTUI 终端画布。
 */

import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { readdir, readFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path"
import { parse as parseJsonc } from "jsonc-parser"

import { writeTextAtomic } from "../shared/atomic-write.ts"
import { globalConfigDirectory } from "../shared/config-paths.ts"
import { asRecord, errorMessage } from "../shared/json.ts"
import type {
  RuleEntry,
  RuleOpenExternalResult,
  RuleSaveResult,
  RuleScope,
  RulesListData,
  RuleStatus,
} from "../shared/rpc-rules.ts"

const MAX_CONTENT_BYTES = 256 * 1024
const MAX_NESTED_DEPTH = 3
const MAX_NESTED_FILES = 20

const IGNORED_DIRS = new Set([
  ".git",
  ".opencode",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
])

const TERMINAL_EDITORS = new Set([
  "vi",
  "vim",
  "nvim",
  "nano",
  "pico",
  "hx",
  "helix",
  "micro",
  "joe",
  "ed",
  "less",
  "more",
])

const ALLOWED_RULE_EXTENSIONS = new Set([".md", ".markdown", ".txt", ".mdc"])

/** 估算文本 token 数（CJK 约 1.5 tok/字，拉丁约 0.25 tok/字符）。 */
export function estimateRuleTokens(text: string): number {
  if (text.length === 0) return 0
  let cjk = 0
  let other = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1
    } else {
      other += 1
    }
  }
  return Math.max(1, Math.round(cjk * 1.5 + other / 4))
}

function countLines(text: string): number {
  if (text.length === 0) return 0
  let count = 1
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1
  }
  return count
}

function resolvedHome(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env["OPENCODE_TEST_HOME"] ?? homedir())
}

function formatDisplayPath(
  targetPath: string,
  projectRoot: string,
  home: string,
  scope?: RuleScope,
): string {
  const normalizedTarget = resolve(targetPath)
  const normalizedRoot = resolve(projectRoot)
  const normalizedHome = resolve(home)
  const relHome = relative(normalizedHome, normalizedTarget)
  const underHome = relHome.length > 0 && !relHome.startsWith("..") && !isAbsolute(relHome)
  if (scope === "global" && underHome) {
    return `~/${relHome.replaceAll("\\", "/")}`
  }
  if (normalizedRoot !== normalizedHome) {
    const relProject = relative(normalizedRoot, normalizedTarget)
    if (relProject.length > 0 && !relProject.startsWith("..") && !isAbsolute(relProject)) {
      return relProject.replaceAll("\\", "/")
    }
  }
  if (underHome) {
    return `~/${relHome.replaceAll("\\", "/")}`
  }
  return normalizedTarget.replaceAll("\\", "/")
}

/** 向上查找最近的 .git 目录作为项目根；找不到时回退到当前工作区目录。 */
export function findProjectRoot(workspaceDir: string): string {
  let current = resolve(workspaceDir)
  for (;;) {
    if (existsSync(join(current, ".git"))) return current
    const parent = dirname(current)
    if (parent === current) return resolve(workspaceDir)
    current = parent
  }
}

async function readRuleFileEntry(args: {
  readonly path: string
  readonly scope: RuleScope
  readonly status: RuleStatus
  readonly projectRoot: string
  readonly home: string
}): Promise<RuleEntry> {
  const absPath = resolve(args.path)
  const displayPath = formatDisplayPath(absPath, args.projectRoot, args.home, args.scope)
  try {
    const info = await stat(absPath)
    if (!info.isFile()) {
      return {
        id: absPath,
        path: absPath,
        displayPath,
        scope: args.scope,
        status: "missing",
        exists: false,
        lines: 0,
        bytes: 0,
        estimatedTokens: 0,
        updatedAt: 0,
        content: "",
        truncated: false,
      }
    }
    const raw = await readFile(absPath)
    const truncated = raw.byteLength > MAX_CONTENT_BYTES
    const text = (truncated ? raw.subarray(0, MAX_CONTENT_BYTES) : raw).toString("utf8")
    return {
      id: absPath,
      path: absPath,
      displayPath,
      scope: args.scope,
      status: args.status,
      exists: true,
      lines: countLines(text),
      bytes: raw.byteLength,
      estimatedTokens: estimateRuleTokens(text),
      updatedAt: Math.round(info.mtimeMs),
      content: text,
      truncated,
    }
  } catch {
    return {
      id: absPath,
      path: absPath,
      displayPath,
      scope: args.scope,
      status: "missing",
      exists: false,
      lines: 0,
      bytes: 0,
      estimatedTokens: 0,
      updatedAt: 0,
      content: "",
      truncated: false,
    }
  }
}

async function scanNestedAgentsFiles(
  rootDir: string,
  excludePaths: ReadonlySet<string>,
): Promise<readonly string[]> {
  const found: string[] = []
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_NESTED_DEPTH || found.length >= MAX_NESTED_FILES) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const dirent of entries) {
      if (found.length >= MAX_NESTED_FILES) return
      const fullPath = join(dir, dirent.name)
      if (dirent.isDirectory()) {
        if (dirent.name.startsWith(".") || IGNORED_DIRS.has(dirent.name)) continue
        await walk(fullPath, depth + 1)
      } else if (dirent.isFile() && (dirent.name === "AGENTS.md" || dirent.name === "CLAUDE.md")) {
        const resolved = resolve(fullPath)
        if (!excludePaths.has(resolved)) {
          found.push(resolved)
        }
      }
    }
  }
  await walk(resolve(rootDir), 0)
  return found
}

async function readConfiguredInstructions(
  configDirs: readonly { readonly dir: string; readonly baseDir: string }[],
  home: string,
): Promise<readonly { readonly path: string; readonly isUrl: boolean }[]> {
  const results: { readonly path: string; readonly isUrl: boolean }[] = []
  const seen = new Set<string>()
  for (const { dir, baseDir } of configDirs) {
    for (const filename of ["opencode.jsonc", "opencode.json"]) {
      const configPath = join(dir, filename)
      if (!existsSync(configPath)) continue
      try {
        const raw = await readFile(configPath, "utf8")
        const parsed = asRecord(parseJsonc(raw))
        const list = parsed?.["instructions"]
        if (!Array.isArray(list)) continue
        for (const item of list) {
          if (typeof item !== "string") continue
          const trimmed = item.trim()
          if (trimmed.length === 0) continue
          if (/^https?:\/\//i.test(trimmed)) {
            if (!seen.has(trimmed)) {
              seen.add(trimmed)
              results.push({ path: trimmed, isUrl: true })
            }
            continue
          }
          // 跳过含通配符的 glob，避免误创建字面带 * 的文件
          if (trimmed.includes("*") || trimmed.includes("?") || trimmed.includes("[")) continue
          const expanded = trimmed.startsWith("~/") || trimmed.startsWith("~\\")
            ? join(home, trimmed.slice(2))
            : isAbsolute(trimmed)
              ? trimmed
              : resolve(baseDir, trimmed)
          const normalized = resolve(expanded)
          if (!seen.has(normalized)) {
            seen.add(normalized)
            results.push({ path: normalized, isUrl: false })
          }
        }
      } catch {
        // 配置文件损坏时静默跳过，避免影响主列表加载
      }
    }
  }
  return results
}

function directoryChain(projectRoot: string, workspaceDir: string): readonly string[] {
  const normRoot = resolve(projectRoot)
  const normWork = resolve(workspaceDir)
  const chain: string[] = []
  let current = normWork
  for (;;) {
    chain.push(current)
    if (current === normRoot) break
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return chain.toReversed()
}

/** 扫描当前工作区与全局配置下所有规则文件，返回有序清单与汇总统计。 */
export async function discoverRules(
  workspaceDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RulesListData> {
  const normWork = resolve(workspaceDir)
  const projectRoot = findProjectRoot(normWork)
  const globalDir = globalConfigDirectory()
  const home = resolvedHome(env)
  const disableClaude =
    env["OPENCODE_DISABLE_CLAUDE_CODE_PROMPT"] === "1" || env["OPENCODE_DISABLE_CLAUDE_CODE"] === "1"
  const disableProject = env["OPENCODE_DISABLE_PROJECT_CONFIG"] === "1"

  const entries: RuleEntry[] = []
  const seenPaths = new Set<string>()

  // 1. 全局层：~/.config/opencode/AGENTS.md（始终展示，不存在时可一键新建）
  const globalAgentsPath = resolve(join(globalDir, "AGENTS.md"))
  const globalAgents = await readRuleFileEntry({
    path: globalAgentsPath,
    scope: "global",
    status: "active",
    projectRoot,
    home,
  })
  entries.push(globalAgents)
  seenPaths.add(globalAgentsPath)

  // 全局 CLAUDE.md 回退
  if (!disableClaude) {
    const globalClaudePath = resolve(join(home, ".claude", "CLAUDE.md"))
    if (existsSync(globalClaudePath) && !seenPaths.has(globalClaudePath)) {
      const globalClaude = await readRuleFileEntry({
        path: globalClaudePath,
        scope: "global",
        status: globalAgents.exists ? "lazy" : "fallback",
        projectRoot,
        home,
      })
      entries.push(globalClaude)
      seenPaths.add(globalClaudePath)
    }
  }

  // 2. 项目层：从项目根到当前工作区目录逐级发现
  if (!disableProject) {
    const dirs = directoryChain(projectRoot, normWork)
    let hasProjectRule = false
    for (const dir of dirs) {
      const agentsPath = resolve(join(dir, "AGENTS.md"))
      const claudePath = resolve(join(dir, "CLAUDE.md"))
      if (existsSync(agentsPath) && !seenPaths.has(agentsPath)) {
        entries.push(
          await readRuleFileEntry({
            path: agentsPath,
            scope: "project",
            status: "active",
            projectRoot,
            home,
          }),
        )
        seenPaths.add(agentsPath)
        hasProjectRule = true
      } else if (!disableClaude && existsSync(claudePath) && !seenPaths.has(claudePath)) {
        entries.push(
          await readRuleFileEntry({
            path: claudePath,
            scope: "project",
            status: "fallback",
            projectRoot,
            home,
          }),
        )
        seenPaths.add(claudePath)
        hasProjectRule = true
      }
    }
    if (!hasProjectRule) {
      const placeholderPath = resolve(join(projectRoot, "AGENTS.md"))
      if (!seenPaths.has(placeholderPath)) {
        entries.push(
          await readRuleFileEntry({
            path: placeholderPath,
            scope: "project",
            status: "missing",
            projectRoot,
            home,
          }),
        )
        seenPaths.add(placeholderPath)
      }
    }

    // 3. 子目录嵌套 AGENTS.md / CLAUDE.md（按需加载）
    // 当工作区直接落在用户家目录且本身不是 Git 仓库时，不递归扫描整个 $HOME，避免误扫 Desktop/.vscode 等无关目录。
    const isNonRepoHome = normWork === home && !existsSync(join(home, ".git"))
    const nestedPaths = isNonRepoHome ? [] : await scanNestedAgentsFiles(normWork, seenPaths)
    for (const nestedPath of nestedPaths) {
      if (disableClaude && basename(nestedPath) === "CLAUDE.md") continue
      entries.push(
        await readRuleFileEntry({
          path: nestedPath,
          scope: "nested",
          status: "lazy",
          projectRoot,
          home,
        }),
      )
      seenPaths.add(nestedPath)
    }
  }

  // 4. opencode.json(c) 中配置的 instructions
  const configured = await readConfiguredInstructions(
    [
      { dir: globalDir, baseDir: globalDir },
      { dir: projectRoot, baseDir: projectRoot },
      { dir: join(projectRoot, ".opencode"), baseDir: projectRoot },
    ],
    home,
  )
  for (const item of configured) {
    if (item.isUrl) {
      entries.push({
        id: item.path,
        path: item.path,
        displayPath: item.path,
        scope: "instruction",
        status: "url",
        exists: true,
        lines: 0,
        bytes: 0,
        estimatedTokens: 0,
        updatedAt: 0,
        content: "",
        truncated: false,
      })
      continue
    }
    if (seenPaths.has(item.path)) continue
    seenPaths.add(item.path)
    entries.push(
      await readRuleFileEntry({
        path: item.path,
        scope: "instruction",
        status: "active",
        projectRoot,
        home,
      }),
    )
  }

  let totalLines = 0
  let totalTokens = 0
  for (const entry of entries) {
    if (entry.exists && (entry.status === "active" || entry.status === "fallback")) {
      totalLines += entry.lines
      totalTokens += entry.estimatedTokens
    }
  }

  return {
    workspaceDir: normWork,
    projectRoot,
    globalDir,
    entries,
    totalLines,
    totalTokens,
  }
}

function isWithinDirectory(targetPath: string, rootDir: string): boolean {
  const rel = relative(resolve(rootDir), resolve(targetPath))
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

function isAllowedRulePath(
  targetPath: string,
  workspaceDir: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const abs = resolve(targetPath)
  const ext = extname(abs).toLowerCase()
  if (!ALLOWED_RULE_EXTENSIONS.has(ext)) return false
  const projectRoot = findProjectRoot(workspaceDir)
  const globalDir = globalConfigDirectory()
  const claudeDir = join(resolvedHome(env), ".claude")
  return (
    isWithinDirectory(abs, projectRoot) ||
    isWithinDirectory(abs, globalDir) ||
    isWithinDirectory(abs, claudeDir)
  )
}

/** 原子保存规则文件（允许创建不存在的父目录，自动校验路径安全边界）。 */
export async function saveRuleFile(
  workspaceDir: string,
  targetPath: string,
  content: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RuleSaveResult> {
  if (/^https?:\/\//i.test(targetPath.trim())) {
    return { ok: false, error: "Remote URL instructions are read-only." }
  }
  const abs = resolve(targetPath)
  if (!isAllowedRulePath(abs, workspaceDir, env)) {
    return { ok: false, error: `Path outside allowed rule directories: ${abs}` }
  }
  const written = await writeTextAtomic(abs, content)
  if (!written.ok) return { ok: false, error: written.error }

  const projectRoot = findProjectRoot(workspaceDir)
  const globalDir = globalConfigDirectory()
  const home = resolvedHome(env)
  const scope: RuleScope = isWithinDirectory(abs, globalDir) || isWithinDirectory(abs, join(home, ".claude"))
    ? "global"
    : dirname(abs) === projectRoot || dirname(abs) === resolve(workspaceDir)
      ? "project"
      : "nested"
  const entry = await readRuleFileEntry({
    path: abs,
    scope,
    status: scope === "nested" ? "lazy" : "active",
    projectRoot,
    home,
  })
  return { ok: true, entry }
}

/** 按引号拆分编辑器命令行（如 `"C:\Program Files\VS Code\Code.exe" -r`）。 */
export function splitEditorCommand(raw: string): readonly string[] {
  const tokens: string[] = []
  let current = ""
  let quote: "\"" | "'" | undefined
  for (const ch of raw) {
    if (quote !== undefined) {
      if (ch === quote) quote = undefined
      else current += ch
      continue
    }
    if (ch === "\"" || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ""
      }
      continue
    }
    current += ch
  }
  if (current.length > 0) tokens.push(current)
  return tokens
}

function editorBaseName(bin: string): string {
  const base = basename(bin).toLowerCase()
  return base.replace(/\.(exe|cmd|bat|com)$/i, "")
}

/** 解析应启动的外部编辑器命令及参数；拦截纯终端编辑器避免破坏 TUI。 */
export function resolveExternalEditorCommand(
  configuredCommand?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
):
  | { readonly ok: true; readonly bin: string; readonly args: readonly string[] }
  | { readonly ok: false; readonly error: string } {
  const candidates = [configuredCommand?.trim(), env["VISUAL"]?.trim(), env["EDITOR"]?.trim()]
  const raw = candidates.find((c): c is string => c !== undefined && c.length > 0) ?? ""

  if (raw.length > 0) {
    const parts = splitEditorCommand(raw)
    const bin = parts[0]
    if (bin !== undefined && bin.length > 0) {
      const base = editorBaseName(bin)
      if (TERMINAL_EDITORS.has(base)) {
        return {
          ok: false,
          error: `Terminal editor "${base}" cannot detach safely inside TUI; press [e] for built-in edit or configure a GUI editor (e.g. code / cursor / notepad).`,
        }
      }
      return { ok: true, bin, args: parts.slice(1) }
    }
  }

  if (platform === "win32") return { ok: true, bin: "notepad.exe", args: [] }
  if (platform === "darwin") return { ok: true, bin: "open", args: ["-t"] }
  return { ok: true, bin: "xdg-open", args: [] }
}

/** 使用外部 GUI 编辑器打开规则文件（独立进程分离运行，不阻塞 TUI）。 */
export async function openRuleInExternalEditor(
  workspaceDir: string,
  targetPath: string,
  configuredCommand?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RuleOpenExternalResult> {
  if (/^https?:\/\//i.test(targetPath.trim())) {
    return { ok: false, error: "Remote URL instructions cannot be opened as local files." }
  }
  const abs = resolve(targetPath)
  if (!isAllowedRulePath(abs, workspaceDir, env)) {
    return { ok: false, error: `Path outside allowed rule directories: ${abs}` }
  }
  if (!existsSync(abs)) {
    return { ok: false, error: `File does not exist yet: ${abs}` }
  }

  const resolved = resolveExternalEditorCommand(configuredCommand, env)
  if (!resolved.ok) return { ok: false, error: resolved.error }

  return new Promise((resolvePromise) => {
    let settled = false
    const finish = (res: RuleOpenExternalResult): void => {
      if (settled) return
      settled = true
      resolvePromise(res)
    }
    try {
      const child = spawn(resolved.bin, [...resolved.args, abs], {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      })
      child.once("error", (err) => {
        finish({ ok: false, error: errorMessage(err) })
      })
      child.unref()
      setTimeout(() => {
        finish({ ok: true, editor: resolved.bin })
      }, 60)
    } catch (err) {
      finish({ ok: false, error: errorMessage(err) })
    }
  })
}
