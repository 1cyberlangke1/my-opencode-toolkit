/**
 * 规则文件原子保存与外部 GUI 编辑器拉起服务。
 *
 * 输入：工作区目录、目标路径、内容与可选外部编辑器命令。
 * 输出：保存后的最新 `RuleEntry` 或外部编辑器拉起状态。
 * 预期：严格校验允许写入目录，拦截纯终端编辑器避免破坏 OpenTUI 终端画布。
 */

import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"

import { writeTextAtomic } from "../shared/atomic-write.ts"
import { globalConfigDirectory } from "../shared/config-paths.ts"
import { errorMessage } from "../shared/json.ts"
import type { RuleOpenExternalResult, RuleSaveResult, RuleScope } from "../shared/rpc-rules.ts"
import {
  findProjectRoot,
  isAllowedRulePath,
  isWithinDirectory,
  readRuleFileEntry,
  resolvedHome,
} from "./entry.ts"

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

/** 原子保存规则文件（允许创建不存在的父目录，自动校验路径安全边界）。 */
function validateLocalRulePath(
  workspaceDir: string,
  targetPath: string,
  remoteError: string,
  env: NodeJS.ProcessEnv,
): { readonly ok: true; readonly abs: string } | { readonly ok: false; readonly error: string } {
  if (/^https?:\/\//i.test(targetPath.trim())) {
    return { ok: false, error: remoteError }
  }
  const abs = resolve(targetPath)
  if (!isAllowedRulePath(abs, workspaceDir, env)) {
    return { ok: false, error: `Path outside allowed rule directories: ${abs}` }
  }
  return { ok: true, abs }
}

export async function saveRuleFile(
  workspaceDir: string,
  targetPath: string,
  content: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RuleSaveResult> {
  const checked = validateLocalRulePath(workspaceDir, targetPath, "Remote URL instructions are read-only.", env)
  if (!checked.ok) return checked
  const { abs } = checked
  let unchanged = false
  try {
    unchanged = (await readFile(abs, "utf8")) === content
  } catch {
    // 文件不存在或不可读时继续走原子写入流程。
  }
  if (!unchanged) {
    const written = await writeTextAtomic(abs, content)
    if (!written.ok) return { ok: false, error: written.error }
  }

  const projectRoot = findProjectRoot(workspaceDir)
  const globalDir = globalConfigDirectory(env)
  const home = resolvedHome(env)
  const scope: RuleScope =
    isWithinDirectory(abs, globalDir) || isWithinDirectory(abs, join(home, ".claude"))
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
      const base = basename(bin).toLowerCase().replace(/\.(exe|cmd|bat|com)$/i, "")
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
  const checked = validateLocalRulePath(
    workspaceDir,
    targetPath,
    "Remote URL instructions cannot be opened as local files.",
    env,
  )
  if (!checked.ok) return checked
  const { abs } = checked
  if (!existsSync(abs)) {
    return { ok: false, error: `File does not exist yet: ${abs}` }
  }

  const resolved = resolveExternalEditorCommand(configuredCommand, env)
  if (!resolved.ok) return { ok: false, error: resolved.error }

  return new Promise((resolvePromise) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (res: RuleOpenExternalResult): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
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
      timer = setTimeout(() => {
        finish({ ok: true, editor: resolved.bin })
      }, 60)
    } catch (err) {
      finish({ ok: false, error: errorMessage(err) })
    }
  })
}
