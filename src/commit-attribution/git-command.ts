/**
 * 保守的 git commit 命令扫描与 trailer 注入。
 *
 * 输入：shell 工具收到的命令行 + 要追加的 trailer 行。
 * 输出：改写后的命令行（仅在能确定解析时改写）或原样返回。
 * 预期：只插入 git 原生 `-c trailer.ifExists=addIfDifferentNeighbor` 与 `--trailer` 参数，
 *       不改消息文件、不改 heredoc 正文；无法确定解析时 fail-open 返回原命令。
 */

import { posix, win32 } from "node:path"

import { scanCommand, type Token } from "./shell-scan.ts"

/** 改写选项。 */
export type RewriteOptions = {
  readonly shell?: "posix" | "powershell"
  readonly workdir?: string
}

/** 改写结果。 */
export type RewriteResult = {
  readonly command: string
  readonly changed: boolean
  readonly rewrittenCount?: number
}

type TextEdit = {
  readonly at: number
  readonly end?: number
  readonly text: string
}

const GLOBAL_FLAGS_WITH_ARG = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--attr-source",
])

const GLOBAL_FLAGS_WITH_ARG_PREFIXES = [
  "--git-dir=",
  "--work-tree=",
  "--namespace=",
  "--super-prefix=",
  "--config-env=",
  "--attr-source=",
  "--exec-path=",
]

const GLOBAL_FLAGS_NO_ARG = new Set([
  "-p",
  "-P",
  "--paginate",
  "--no-pager",
  "--bare",
  "--no-replace-objects",
  "--literal-pathspecs",
  "--no-literal-pathspecs",
  "--glob-pathspecs",
  "--no-glob-pathspecs",
  "--icase-pathspecs",
  "--no-optional-locks",
  "--no-lazy-fetch",
  "--no-advice",
  "--exec-path",
  "-v",
  "--version",
])

/** commit 子命令里会消耗下一个 token 的常见选项（用于跳过其值，避免把值误当 --amend）。 */
const COMMIT_FLAGS_WITH_ARG = new Set([
  "-m",
  "--message",
  "-F",
  "--file",
  "-C",
  "-c",
  "--reuse-message",
  "--reedit-message",
  "--fixup",
  "--squash",
  "--author",
  "--date",
  "--cleanup",
  "--template",
  "-t",
])

const WRAPPER_COMMANDS = new Set(["exec", "nohup"])
const COMPOUND_KEYWORDS = new Set(["{", "then", "else", "elif", "do", "!"])

const COMMIT_FLAGS_WITH_ARG_PREFIXES = [
  "--message=",
  "--file=",
  "--author=",
  "--date=",
  "--cleanup=",
  "--template=",
  "--reuse-message=",
  "--reedit-message=",
  "--fixup=",
  "--squash=",
]

const COMMIT_SKIP_FLAGS = new Set(["--dry-run", "--short", "--porcelain", "--status", "--fixup", "--squash"])

const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const DURATION_RE = /^[0-9]+(\.[0-9]+)?[smhd]?$/
const ATTACHED_ARG_FLAG_RE = /^-[A-Za-z]*[mFCct]$/
const DEDUPE_CONFIG_PREFIX = "-c trailer.ifExists=addIfDifferentNeighbor "
const WIN_ABS_RE = /^(?:[A-Za-z]:[\\/]|\\\\)/

const ENV_FLAGS_WITH_ARG = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"])
const TIMEOUT_FLAGS_WITH_ARG = new Set(["-k", "--kill-after", "-s", "--signal"])
const POSIX_SHELL_FLAGS_WITH_ARG = new Set(["-o", "+o", "--rcfile", "--init-file"])
const PWSH_FLAGS_WITH_ARG = new Set([
  "-executionpolicy",
  "-ep",
  "-inputformat",
  "-outputformat",
  "-windowstyle",
  "-workingdirectory",
  "-configurationname",
  "-settingsfile",
])

/**
 * 输入：原始命令字符串 + 每个 commit 都要注入的 trailer（如 Co-authored-by）+ 仅首个改写 commit 注入的一次性 trailer（如 AI-Usage）。
 * 输出：改写结果。
 * 预期：为每个可识别的 git commit 语句在 commit 前插入去重配置、在 commit 后插入不重复的 --trailer；
 *       onceTrailers 只注入到本条命令中第一个实际被改写的 git commit，避免串行多提交重复记账；
 *       跳过 --amend/--help/子 shell/反引号/无法解析的命令。
 */
export function rewriteGitCommitCommand(
  command: string,
  trailers: readonly string[],
  onceTrailers: readonly string[] = [],
  options?: RewriteOptions,
): RewriteResult {
  if ((trailers.length === 0 && onceTrailers.length === 0) || !/git/i.test(command)) {
    return { command, changed: false, rewrittenCount: 0 }
  }

  const wanted: string[] = []
  for (const trailer of trailers) {
    const trimmed = trailer.trim()
    if (trimmed.length > 0) wanted.push(trimmed)
  }
  const onceWanted: string[] = []
  for (const trailer of onceTrailers) {
    const trimmed = trailer.trim()
    if (trimmed.length > 0) onceWanted.push(trimmed)
  }
  if (wanted.length === 0 && onceWanted.length === 0) return { command, changed: false, rewrittenCount: 0 }

  const shell = options?.shell ?? "posix"
  const scan = scanCommand(command, { shell })
  if (!scan.ok) return { command, changed: false, rewrittenCount: 0 }

  const edits: TextEdit[] = []
  let rewrittenCount = 0
  const isChained = scan.statements.length > 1
  for (const statement of scan.statements) {
    const remainingOnce = rewrittenCount === 0 ? onceWanted : []
    const statementTrailers = remainingOnce.length === 0 ? wanted : [...wanted, ...remainingOnce]
    if (statementTrailers.length === 0) continue
    const count = appendStatementEdits(
      command,
      statement,
      wanted,
      remainingOnce,
      edits,
      shell,
      options?.workdir,
      isChained,
    )
    rewrittenCount += count
  }
  if (edits.length === 0) return { command, changed: false, rewrittenCount: 0 }

  edits.sort((left, right) => right.at - left.at)
  let result = command
  for (const edit of edits) {
    const replaceEnd = edit.end ?? edit.at
    result = result.slice(0, edit.at) + edit.text + result.slice(replaceEnd)
  }
  return { command: result, changed: true, rewrittenCount }
}

function pathApiFor(a: string, b: string) {
  return WIN_ABS_RE.test(a) || WIN_ABS_RE.test(b) ? win32 : posix
}

/** 判定目标目录是否位于当前工作区内部（防止 git -C /other/repo 误改写外部仓库）。 */
function isWithinWorkdir(targetDir: string, workdir: string): boolean {
  const api = pathApiFor(workdir, targetDir)
  const resolvedBase = api.resolve(workdir)
  const resolvedTarget = api.resolve(resolvedBase, targetDir)
  const rel = api.relative(resolvedBase, resolvedTarget)
  return (
    rel.length === 0 ||
    (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !api.isAbsolute(rel))
  )
}

/** 归一化 trailer 文本用于去重比较：忽略 key 大小写与冒号后的多余空白。 */
function normalizeTrailerForDedup(raw: string): string {
  const trimmed = raw.trim()
  const colon = trimmed.indexOf(":")
  if (colon === -1) return trimmed.toLowerCase()
  const key = trimmed.slice(0, colon).trim().toLowerCase()
  const val = trimmed.slice(colon + 1).trim()
  return `${key}: ${val}`
}

/** 检测 bash/sh/pwsh/powershell -c/-Command 包装子命令并递归改写其脚本文本。 */
function tryRewriteShellWrapper(
  command: string,
  tokens: readonly Token[],
  startIdx: number,
  wanted: readonly string[],
  onceWanted: readonly string[],
  edits: TextEdit[],
  outerShell: "posix" | "powershell",
  workdir: string | undefined,
): number {
  const bin = tokens[startIdx]?.value
  if (bin === undefined) return 0
  const isPosixShell = /(?:^|[\\/])(?:ba|z|da|k|a)?sh(?:\.exe)?$/i.test(bin)
  const isPwshShell = /(?:^|[\\/])(?:pwsh|powershell)(?:\.exe)?$/i.test(bin)
  if (!isPosixShell && !isPwshShell) return 0

  let cursor = startIdx + 1
  let scriptToken: Token | undefined
  while (cursor < tokens.length) {
    const flag = tokens[cursor]?.value
    if (flag === undefined) break
    if (isPosixShell && (flag === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(flag))) {
      scriptToken = tokens[cursor + 1]
      break
    }
    if (isPwshShell && /^-c(?:ommand)?$/i.test(flag)) {
      scriptToken = tokens[cursor + 1]
      break
    }
    if (isPosixShell && POSIX_SHELL_FLAGS_WITH_ARG.has(flag)) {
      cursor += 2
      continue
    }
    if (isPwshShell && PWSH_FLAGS_WITH_ARG.has(flag.toLowerCase())) {
      cursor += 2
      continue
    }
    if (flag.startsWith("-") || (isPosixShell && flag.startsWith("+"))) {
      cursor += 1
      continue
    }
    break
  }
  if (scriptToken === undefined) return 0

  // 双引号外层脚本若包含变量/命令展开，改用单引号会冻结展开语义，保守跳过。
  const rawScript = command.slice(scriptToken.start, scriptToken.end)
  if (
    rawScript.startsWith('"') &&
    (rawScript.includes("$") || (outerShell === "posix" && rawScript.includes("`")))
  ) {
    return 0
  }

  const innerShell: "posix" | "powershell" = isPwshShell ? "powershell" : "posix"
  const inner = rewriteGitCommitCommand(scriptToken.value, wanted, onceWanted, {
    shell: innerShell,
    ...(workdir === undefined ? {} : { workdir }),
  })
  if (!inner.changed) return 0

  edits.push({
    at: scriptToken.start,
    end: scriptToken.end,
    text: shellQuoteSingle(inner.command, outerShell),
  })
  return inner.rewrittenCount ?? 1
}

/**
 * 输入：原始命令 + 一个语句的 token 列表 + 待添加 trailer 行 + 收集数组。
 * 输出：实际为该语句改写的 git commit 数量。
 */
function appendStatementEdits(
  command: string,
  tokens: readonly Token[],
  wanted: readonly string[],
  onceWanted: readonly string[],
  edits: TextEdit[],
  shell: "posix" | "powershell",
  workdir: string | undefined,
  isChained: boolean,
): number {
  let idx = 0

  // 跳过复合语句关键字、包装命令与前置环境变量赋值。
  for (;;) {
    const token = tokens[idx]
    if (token === undefined) return 0
    if (COMPOUND_KEYWORDS.has(token.value)) {
      idx += 1
      continue
    }
    if (token.value === "env") {
      idx += 1
      for (;;) {
        const next = tokens[idx]
        if (next === undefined) break
        if (next.value === "--") {
          idx += 1
          break
        }
        if (ENV_FLAGS_WITH_ARG.has(next.value)) {
          idx += 2
          continue
        }
        if (next.value.startsWith("-") || ASSIGNMENT_RE.test(next.value)) {
          idx += 1
          continue
        }
        break
      }
      continue
    }
    if (token.value === "command") {
      idx += 1
      while (idx < tokens.length) {
        const flag = tokens[idx]?.value
        if (flag === "-p") {
          idx += 1
          continue
        }
        if (flag === "--") {
          idx += 1
          break
        }
        if (flag === "-v" || flag === "-V") return 0
        break
      }
      continue
    }
    if (token.value === "nice") {
      idx += 1
      while (idx < tokens.length) {
        const flag = tokens[idx]?.value
        if (flag === undefined) break
        if (flag === "-n" || flag === "--adjustment") {
          idx += 2
          continue
        }
        if (flag.startsWith("--adjustment=") || /^-\d+$/.test(flag)) {
          idx += 1
          continue
        }
        if (flag === "--") {
          idx += 1
          break
        }
        break
      }
      continue
    }
    if (token.value === "timeout") {
      let cursor = idx + 1
      while (cursor < tokens.length) {
        const flag = tokens[cursor]?.value
        if (flag === undefined) break
        if (TIMEOUT_FLAGS_WITH_ARG.has(flag)) {
          cursor += 2
          continue
        }
        if (flag === "--") {
          cursor += 1
          break
        }
        if (flag.startsWith("-")) {
          cursor += 1
          continue
        }
        break
      }
      const durationToken = tokens[cursor]
      if (durationToken !== undefined && DURATION_RE.test(durationToken.value)) {
        idx = cursor + 1
        continue
      }
      break
    }
    if (WRAPPER_COMMANDS.has(token.value) || ASSIGNMENT_RE.test(token.value)) {
      idx += 1
      continue
    }
    break
  }

  const wrappedCount = tryRewriteShellWrapper(command, tokens, idx, wanted, onceWanted, edits, shell, workdir)
  if (wrappedCount > 0) return wrappedCount

  const gitToken = tokens[idx]
  if (gitToken === undefined || !/(?:^|[\\/])git(?:\.exe)?$/i.test(gitToken.value)) return 0
  idx += 1

  // 跳过 git 全局参数，找到子命令；多重 -C 按 git 语义逐级累积后再校验是否在工作区内。
  let hasTrailerIfExists = false
  let effectiveDir = workdir
  for (;;) {
    const token = tokens[idx]
    if (token === undefined) return 0
    const value = token.value
    if (value === "-h" || value === "--help") return 0
    if (GLOBAL_FLAGS_WITH_ARG.has(value)) {
      const argValue = tokens[idx + 1]?.value
      if (value === "-C") {
        if (effectiveDir !== undefined && argValue !== undefined) {
          const api = pathApiFor(effectiveDir, argValue)
          effectiveDir = api.resolve(effectiveDir, argValue)
        }
      } else if (
        workdir !== undefined &&
        argValue !== undefined &&
        (value === "--git-dir" || value === "--work-tree")
      ) {
        const base = effectiveDir ?? workdir
        const api = pathApiFor(base, argValue)
        const resolvedTarget = api.resolve(base, argValue)
        if (!isWithinWorkdir(resolvedTarget, workdir)) return 0
      }
      if (value === "-c" && /^trailer\.ifExists=/i.test(argValue ?? "")) {
        hasTrailerIfExists = true
      }
      idx += 2
      continue
    }
    if (/^-ctrailer\.ifExists=/i.test(value)) {
      hasTrailerIfExists = true
      idx += 1
      continue
    }
    if (value.startsWith("-c") && value.length > 2 && value.includes("=")) {
      idx += 1
      continue
    }
    if (value.startsWith("-C") && value.length > 2) {
      if (effectiveDir !== undefined) {
        const target = value.slice(2)
        const api = pathApiFor(effectiveDir, target)
        effectiveDir = api.resolve(effectiveDir, target)
      }
      idx += 1
      continue
    }
    if (
      workdir !== undefined &&
      (value.startsWith("--git-dir=") || value.startsWith("--work-tree="))
    ) {
      const eq = value.indexOf("=")
      const targetDir = value.slice(eq + 1)
      const base = effectiveDir ?? workdir
      const api = pathApiFor(base, targetDir)
      if (targetDir.length > 0 && !isWithinWorkdir(api.resolve(base, targetDir), workdir)) return 0
      idx += 1
      continue
    }
    if (GLOBAL_FLAGS_NO_ARG.has(value) || GLOBAL_FLAGS_WITH_ARG_PREFIXES.some((prefix) => value.startsWith(prefix))) {
      idx += 1
      continue
    }
    if (value.startsWith("-")) return 0
    break
  }

  if (workdir !== undefined && effectiveDir !== undefined && !isWithinWorkdir(effectiveDir, workdir)) {
    return 0
  }

  const subcommand = tokens[idx]
  if (subcommand?.value !== "commit") return 0

  let amend = false
  let hasQuiet = false
  let existingTrailers: Set<string> | undefined

  for (let cursor = idx + 1; cursor < tokens.length; cursor += 1) {
    const token = tokens[cursor]
    if (token === undefined || token.value === "--") break
    const value = token.value
    if (value === "--amend") {
      amend = true
      continue
    }
    if (
      value === "-h" ||
      value === "--help" ||
      COMMIT_SKIP_FLAGS.has(value) ||
      value.startsWith("--fixup=") ||
      value.startsWith("--squash=")
    ) {
      return 0
    }
    if (value === "-q" || value === "--quiet" || (/^-[A-Za-z]+$/.test(value) && value.includes("q"))) {
      hasQuiet = true
    }
    if (value === "--trailer") {
      const next = tokens[cursor + 1]
      if (next !== undefined) {
        existingTrailers ??= new Set()
        existingTrailers.add(normalizeTrailerForDedup(next.value))
        cursor += 1
      }
      continue
    }
    if (value.startsWith("--trailer=")) {
      existingTrailers ??= new Set()
      existingTrailers.add(normalizeTrailerForDedup(value.slice("--trailer=".length)))
      continue
    }
    // 组合短选项（如 -am/-aF/-aC/-ac/-at）：仅当取值标志位于末尾时才消耗下一个参数。
    if (COMMIT_FLAGS_WITH_ARG.has(value) || ATTACHED_ARG_FLAG_RE.test(value)) {
      cursor += 1
      continue
    }
    if (COMMIT_FLAGS_WITH_ARG_PREFIXES.some((prefix) => value.startsWith(prefix))) continue
  }

  if (amend) return 0

  const combinedWanted = onceWanted.length === 0 ? wanted : [...wanted, ...onceWanted]
  let trailerArgs = ""
  for (const trailer of combinedWanted) {
    if (existingTrailers?.has(normalizeTrailerForDedup(trailer))) continue
    trailerArgs += ` --trailer ${shellQuoteSingle(trailer, shell)}`
  }
  if (trailerArgs.length === 0) return 0

  if (isChained && hasQuiet) {
    trailerArgs += " --no-quiet"
  }

  if (!hasTrailerIfExists) {
    edits.push({ at: subcommand.start, text: DEDUPE_CONFIG_PREFIX })
  }
  edits.push({ at: subcommand.end, text: trailerArgs })
  return 1
}

/** 输入：任意字符串 + shell 方言；输出：单引号包裹的安全字面量。 */
function shellQuoteSingle(value: string, shell: "posix" | "powershell" = "posix"): string {
  if (shell === "powershell") {
    return `'${value.replaceAll("'", "''")}'`
  }
  return `'${value.replaceAll("'", "'\\''")}'`
}
