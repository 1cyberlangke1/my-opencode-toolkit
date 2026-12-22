/**
 * 保守的 git commit 命令扫描与 trailer 注入。
 *
 * 输入：shell 工具收到的命令行 + 要追加的 trailer 行。
 * 输出：改写后的命令行（仅在能确定解析时改写）或原样返回。
 * 预期：只插入 git 原生 `-c trailer.ifExists=addIfDifferentNeighbor` 与 `--trailer` 参数，
 *       不改消息文件、不改 heredoc 正文；无法确定解析时 fail-open 返回原命令。
 */

import { scanCommand, type Token } from "./shell-scan.ts"

/** 改写结果。 */
export type RewriteResult = {
  readonly command: string
  readonly changed: boolean
}

type TextEdit = {
  readonly at: number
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

const WRAPPER_COMMANDS = new Set(["exec", "command", "nice", "nohup"])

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

const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const DURATION_RE = /^[0-9]+(\.[0-9]+)?[smhd]?$/
const ATTACHED_MESSAGE_FLAG_RE = /^-[A-Za-z]*m$/
const DEDUPE_CONFIG_PREFIX = "-c trailer.ifExists=addIfDifferentNeighbor "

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
): RewriteResult {
  if ((trailers.length === 0 && onceTrailers.length === 0) || !/git/i.test(command)) {
    return { command, changed: false }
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
  if (wanted.length === 0 && onceWanted.length === 0) return { command, changed: false }

  const scan = scanCommand(command)
  if (!scan.ok) return { command, changed: false }

  const edits: TextEdit[] = []
  let onceConsumed = false
  for (const statement of scan.statements) {
    const statementTrailers = onceConsumed || onceWanted.length === 0 ? wanted : [...wanted, ...onceWanted]
    if (statementTrailers.length === 0) continue
    if (appendStatementEdits(statement, statementTrailers, edits)) {
      onceConsumed = true
    }
  }
  if (edits.length === 0) return { command, changed: false }

  edits.sort((left, right) => right.at - left.at)
  let result = command
  for (const edit of edits) {
    result = result.slice(0, edit.at) + edit.text + result.slice(edit.at)
  }
  return { command: result, changed: true }
}

/**
 * 输入：一个语句的 token 列表 + 待添加 trailer 行 + 收集数组。
 * 输出：是否实际为该 git commit 语句追加了编辑。
 */
function appendStatementEdits(
  tokens: readonly Token[],
  wanted: readonly string[],
  edits: TextEdit[],
): boolean {
  let idx = 0

  // 跳过包装命令与前置环境变量赋值。
  for (;;) {
    const token = tokens[idx]
    if (token === undefined) return false
    if (token.value === "env") {
      idx += 1
      for (;;) {
        const next = tokens[idx]
        if (next === undefined || !ASSIGNMENT_RE.test(next.value)) break
        idx += 1
      }
      continue
    }
    if (WRAPPER_COMMANDS.has(token.value) || ASSIGNMENT_RE.test(token.value)) {
      idx += 1
      continue
    }
    const timeoutValue = tokens[idx + 1]
    if (token.value === "timeout" && timeoutValue !== undefined && DURATION_RE.test(timeoutValue.value)) {
      idx += 2
      continue
    }
    break
  }

  const gitToken = tokens[idx]
  if (gitToken === undefined || !/(?:^|[\\/])git(?:\.exe)?$/i.test(gitToken.value)) return false
  idx += 1

  // 跳过 git 全局参数，找到子命令。
  let hasTrailerIfExists = false
  for (;;) {
    const token = tokens[idx]
    if (token === undefined) return false
    const value = token.value
    if (value === "-h" || value === "--help") return false
    if (GLOBAL_FLAGS_WITH_ARG.has(value)) {
      if (value === "-c" && /^trailer\.ifExists=/i.test(tokens[idx + 1]?.value ?? "")) {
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
    if (GLOBAL_FLAGS_NO_ARG.has(value) || GLOBAL_FLAGS_WITH_ARG_PREFIXES.some((prefix) => value.startsWith(prefix))) {
      idx += 1
      continue
    }
    if (value.startsWith("-")) return false
    break
  }

  const subcommand = tokens[idx]
  if (subcommand?.value !== "commit") return false

  let amend = false
  let existingTrailers: Set<string> | undefined

  for (let cursor = idx + 1; cursor < tokens.length; cursor += 1) {
    const token = tokens[cursor]
    if (token === undefined || token.value === "--") break
    const value = token.value
    if (value === "--amend") {
      amend = true
      continue
    }
    if (value === "-h" || value === "--help") return false
    if (value === "--trailer") {
      const next = tokens[cursor + 1]
      if (next !== undefined) {
        existingTrailers ??= new Set()
        existingTrailers.add(next.value.trim())
        cursor += 1
      }
      continue
    }
    if (value.startsWith("--trailer=")) {
      existingTrailers ??= new Set()
      existingTrailers.add(value.slice("--trailer=".length).trim())
      continue
    }
    // 组合短选项（如 -am）：仅当 m 位于末尾时才消耗下一个消息参数；-amfix 之类已自带消息，不能吞掉后面的 --amend。
    if (COMMIT_FLAGS_WITH_ARG.has(value) || ATTACHED_MESSAGE_FLAG_RE.test(value)) {
      cursor += 1
      continue
    }
    if (COMMIT_FLAGS_WITH_ARG_PREFIXES.some((prefix) => value.startsWith(prefix))) continue
  }

  if (amend) return false

  let trailerArgs = ""
  for (const trailer of wanted) {
    if (existingTrailers?.has(trailer)) continue
    trailerArgs += ` --trailer ${shellQuoteSingle(trailer)}`
  }
  if (trailerArgs.length === 0) return false

  if (!hasTrailerIfExists) {
    edits.push({ at: subcommand.start, text: DEDUPE_CONFIG_PREFIX })
  }
  edits.push({ at: subcommand.end, text: trailerArgs })
  return true
}

/** 输入：任意字符串；输出：POSIX 单引号包裹的安全字面量。 */
function shellQuoteSingle(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}
