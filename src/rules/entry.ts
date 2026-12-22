/**
 * 规则文件条目读取、路径格式化、token 估算与安全边界校验。
 *
 * 输入：文件路径、工作区目录、环境变量与文本内容。
 * 输出：标准化 `RuleEntry`、估算 token、项目根路径及写路径合法性结果。
 * 预期：纯路径/只读文件元数据解析，供发现模块与保存/外部打开模块复用。
 */

import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path"

import { globalConfigDirectory } from "../shared/config-paths.ts"
import type { RuleEntry, RuleScope, RuleStatus } from "../shared/rpc-rules.ts"

const MAX_CONTENT_BYTES = 256 * 1024
const ALLOWED_RULE_EXTENSIONS = new Set([".md", ".markdown", ".txt", ".mdc"])

/** 估算文本 token 数（CJK 约 1.5 tok/字，拉丁约 0.25 tok/字符）。 */
export function estimateRuleTokens(text: string): number {
  const n = text.length
  if (n === 0) return 0
  let cjk = 0
  let other = 0
  for (let i = 0; i < n; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x3000) {
      other += 1
    } else if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      code <= 0x303f ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1
    } else {
      other += 1
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < n) {
        const low = text.charCodeAt(i + 1)
        if (low >= 0xdc00 && low <= 0xdfff) i += 1
      }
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

export function resolvedHome(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env["OPENCODE_TEST_HOME"] ?? homedir())
}

function isRelativeSubpath(rel: string): boolean {
  return rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel)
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
  const underHome = relHome.length > 0 && isRelativeSubpath(relHome)
  if (scope === "global" && underHome) {
    return `~/${relHome.replaceAll("\\", "/")}`
  }
  if (normalizedRoot !== normalizedHome) {
    const relProject = relative(normalizedRoot, normalizedTarget)
    if (relProject.length > 0 && isRelativeSubpath(relProject)) {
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

export function emptyRuleEntry(
  absPath: string,
  displayPath: string,
  scope: RuleScope,
  status: RuleStatus = "missing",
  exists = false,
): RuleEntry {
  return {
    id: absPath,
    path: absPath,
    displayPath,
    scope,
    status,
    exists,
    lines: 0,
    bytes: 0,
    estimatedTokens: 0,
    updatedAt: 0,
    content: "",
    truncated: false,
  }
}

export async function readRuleFileEntry(args: {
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
    if (!info.isFile()) return emptyRuleEntry(absPath, displayPath, args.scope)
    const raw = await readFile(absPath)
    const truncated = raw.byteLength > MAX_CONTENT_BYTES
    let sliceEnd = MAX_CONTENT_BYTES
    if (truncated) {
      while (sliceEnd > 0 && ((raw[sliceEnd] ?? 0) & 0b1100_0000) === 0b1000_0000) {
        sliceEnd -= 1
      }
    }
    const text = (truncated ? raw.subarray(0, sliceEnd) : raw).toString("utf8")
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
    return emptyRuleEntry(absPath, displayPath, args.scope)
  }
}

export function isWithinDirectory(targetPath: string, rootDir: string): boolean {
  const rel = relative(resolve(rootDir), resolve(targetPath))
  return rel === "" || isRelativeSubpath(rel)
}

function resolveRealPath(targetPath: string): string | undefined {
  const abs = resolve(targetPath)
  const tail: string[] = []
  let current = abs
  let hops = 0
  for (;;) {
    try {
      const real = realpathSync(current)
      return tail.length === 0 ? real : join(real, ...tail.reverse())
    } catch {
      try {
        if (lstatSync(current).isSymbolicLink()) {
          if (hops >= 40) return undefined
          const linkTarget = readlinkSync(current)
          hops += 1
          current = resolve(dirname(current), linkTarget)
          continue
        }
      } catch {
        // Not a readable symlink; walk up to parent.
      }
      const parent = dirname(current)
      if (parent === current) return hops > 0 ? undefined : abs
      tail.push(basename(current))
      current = parent
    }
  }
}

export function isAllowedRulePath(
  targetPath: string,
  workspaceDir: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const abs = resolve(targetPath)
  const ext = extname(abs).toLowerCase()
  if (!ALLOWED_RULE_EXTENSIONS.has(ext)) return false
  const realTarget = resolveRealPath(abs)
  if (realTarget === undefined) return false
  if (!ALLOWED_RULE_EXTENSIONS.has(extname(realTarget).toLowerCase())) return false
  const projectRoot = resolveRealPath(findProjectRoot(workspaceDir))
  const globalDir = resolveRealPath(globalConfigDirectory(env))
  const claudeDir = resolveRealPath(join(resolvedHome(env), ".claude"))
  return (
    (projectRoot !== undefined && isWithinDirectory(realTarget, projectRoot)) ||
    (globalDir !== undefined && isWithinDirectory(realTarget, globalDir)) ||
    (claudeDir !== undefined && isWithinDirectory(realTarget, claudeDir))
  )
}
