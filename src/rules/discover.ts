/**
 * 规则文件发现与优先级汇总（全局 → 项目链 → 子目录嵌套 → instructions 配置）。
 *
 * 输入：当前工作区目录与环境变量。
 * 输出：按 OpenCode 实际加载优先级排序的 `RulesListData`。
 * 预期：家目录非 Git 仓库时不递归扫整个 $HOME；配置文件损坏时静默跳过。
 */

import { existsSync } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { parse as parseJsonc, type ParseError } from "jsonc-parser"

import { globalConfigDirectory } from "../shared/config-paths.ts"
import { asRecord } from "../shared/json.ts"
import type { RuleEntry, RulesListData } from "../shared/rpc-rules.ts"
import { emptyRuleEntry, findProjectRoot, isAllowedRulePath, readRuleFileEntry, resolvedHome } from "./entry.ts"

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
        const errors: ParseError[] = []
        const parsed = asRecord(parseJsonc(raw, errors, { allowTrailingComma: true }))
        if (errors.length > 0) continue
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
          const expanded =
            trimmed.startsWith("~/") || trimmed.startsWith("~\\")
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
  const globalDir = globalConfigDirectory(env)
  const home = resolvedHome(env)
  const disableClaude =
    env["OPENCODE_DISABLE_CLAUDE_CODE_PROMPT"] === "1" || env["OPENCODE_DISABLE_CLAUDE_CODE"] === "1"
  const disableProject = env["OPENCODE_DISABLE_PROJECT_CONFIG"] === "1"

  const entries: RuleEntry[] = []
  const seenPaths = new Set<string>()

  // 1. 全局层：~/.config/opencode/AGENTS.md（始终展示，不存在时可一键新建）
  const globalAgentsPath = resolve(join(globalDir, "AGENTS.md"))
  const globalAgentsAllowed = isAllowedRulePath(globalAgentsPath, normWork, env)
  const globalAgents = globalAgentsAllowed
    ? await readRuleFileEntry({
        path: globalAgentsPath,
        scope: "global",
        status: "active",
        projectRoot,
        home,
      })
    : undefined
  if (globalAgents !== undefined) {
    entries.push(globalAgents)
    seenPaths.add(globalAgentsPath)
  }

  // 全局 CLAUDE.md 回退
  if (!disableClaude) {
    const globalClaudePath = resolve(join(home, ".claude", "CLAUDE.md"))
    if (
      existsSync(globalClaudePath) &&
      !seenPaths.has(globalClaudePath) &&
      isAllowedRulePath(globalClaudePath, normWork, env)
    ) {
      const globalClaude = await readRuleFileEntry({
        path: globalClaudePath,
        scope: "global",
        status: globalAgents?.exists === true ? "lazy" : "fallback",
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
      if (
        existsSync(agentsPath) &&
        !seenPaths.has(agentsPath) &&
        isAllowedRulePath(agentsPath, normWork, env)
      ) {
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
      } else if (
        !disableClaude &&
        existsSync(claudePath) &&
        !seenPaths.has(claudePath) &&
        isAllowedRulePath(claudePath, normWork, env)
      ) {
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
      if (!seenPaths.has(placeholderPath) && isAllowedRulePath(placeholderPath, normWork, env)) {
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
      if (!isAllowedRulePath(nestedPath, normWork, env)) continue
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
      ...(!disableProject
        ? [
            { dir: projectRoot, baseDir: projectRoot },
            { dir: join(projectRoot, ".opencode"), baseDir: projectRoot },
          ]
        : []),
    ],
    home,
  )
  for (const item of configured) {
    if (item.isUrl) {
      entries.push(emptyRuleEntry(item.path, item.path, "instruction", "url", true))
      continue
    }
    if (!isAllowedRulePath(item.path, normWork, env)) continue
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
