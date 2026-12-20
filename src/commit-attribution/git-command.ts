/**
 * 保守的 git commit 命令扫描与 trailer 注入。
 *
 * 输入：shell 工具收到的命令行 + 要追加的 trailer 行。
 * 输出：改写后的命令行（仅在能确定解析时改写）或原样返回。
 * 预期：只插入 git 原生 `-c trailer.ifExists=addIfDifferentNeighbor` 与 `--trailer` 参数，
 *       不改消息文件、不改 heredoc 正文；无法确定解析时 fail-open 返回原命令。
 */

/** 词法单元：值 + 在原始命令中的起止偏移（用于原地拼接，保留引号/空白）。 */
type Token = {
  readonly value: string
  readonly start: number
  readonly end: number
}

/** 扫描结果；ok=false 表示无法可靠解析，调用方必须不改写。 */
type ScanResult = {
  readonly ok: boolean
  readonly statements: readonly (readonly Token[])[]
}

/** 语句分隔符与空白（字符码快速判定）。 */
function isWordBreak(code: number): boolean {
  return (
    code === 32 || // ' '
    code === 9 || // '\t'
    code === 10 || // '\n'
    code === 13 || // '\r'
    code === 59 || // ';'
    code === 124 || // '|'
    code === 38 // '&'
  )
}

/** 改写结果。 */
export type RewriteResult = {
  readonly command: string
  readonly changed: boolean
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

/**
 * 输入：原始命令字符串 + 要注入的完整 trailer 行（例如 "Co-authored-by: name <email>"）。
 * 输出：改写结果。
 * 预期：为每个可识别的 git commit 语句在 commit 前插入去重配置、在 commit 后插入不重复的 --trailer；
 *       跳过 --amend/--help/子 shell/反引号/无法解析的命令。
 */
export function rewriteGitCommitCommand(command: string, trailers: readonly string[]): RewriteResult {
  const wanted = trailers.map((trailer) => trailer.trim()).filter((trailer) => trailer.length > 0)
  if (wanted.length === 0) return { command, changed: false }

  if (!/git/i.test(command)) return { command, changed: false }

  const scan = scanCommand(command)
  if (!scan.ok) return { command, changed: false }

  const edits: { at: number; text: string }[] = []
  for (const statement of scan.statements) {
    const statementEdits = planStatementEdits(statement, wanted)
    edits.push(...statementEdits)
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
 * 输入：一个语句的 token 列表 + 待添加 trailer 行。
 * 输出：该语句上的插入编辑；不是可处理的 git commit 时返回空数组。
 */
function planStatementEdits(
  tokens: readonly Token[],
  wanted: readonly string[],
): readonly { at: number; text: string }[] {
  let idx = 0

  // 跳过包装命令与前置环境变量赋值。
  for (;;) {
    const token = tokens[idx]
    if (token === undefined) return []
    if (token.value === "env") {
      idx += 1
      for (;;) {
        const next = tokens[idx]
        if (next === undefined || !isAssignment(next.value)) break
        idx += 1
      }
      continue
    }
    if (
      token.value === "exec" ||
      token.value === "command" ||
      token.value === "nice" ||
      token.value === "nohup"
    ) {
      idx += 1
      continue
    }
    const timeoutValue = tokens[idx + 1]
    if (token.value === "timeout" && timeoutValue !== undefined && isDuration(timeoutValue.value)) {
      idx += 2
      continue
    }
    if (isAssignment(token.value)) {
      idx += 1
      continue
    }
    break
  }

  const gitToken = tokens[idx]
  if (gitToken === undefined) return []
  if (gitToken.value !== "git" && !gitToken.value.endsWith("/git")) return []
  idx += 1

  // 跳过 git 全局参数，找到子命令。
  for (;;) {
    const token = tokens[idx]
    if (token === undefined) return []
    const value = token.value
    if (value === "-h" || value === "--help") return []
    if (GLOBAL_FLAGS_WITH_ARG.has(value)) {
      idx += 2
      continue
    }
    if (GLOBAL_FLAGS_WITH_ARG_PREFIXES.some((prefix) => value.startsWith(prefix))) {
      idx += 1
      continue
    }
    if (GLOBAL_FLAGS_NO_ARG.has(value)) {
      idx += 1
      continue
    }
    if (value.startsWith("-")) return []
    break
  }

  const subcommand = tokens[idx]
  if (subcommand?.value !== "commit") return []

  let amend = false
  const existingTrailers = new Set<string>()

  for (let cursor = idx + 1; cursor < tokens.length; cursor += 1) {
    const token = tokens[cursor]
    if (token === undefined) break
    const value = token.value
    if (value === "--") break
    if (value === "--amend") {
      amend = true
      continue
    }
    if (value === "-h" || value === "--help") return []
    if (value === "--trailer") {
      const next = tokens[cursor + 1]
      if (next !== undefined) {
        existingTrailers.add(next.value.trim())
        cursor += 1
      }
      continue
    }
    if (value.startsWith("--trailer=")) {
      existingTrailers.add(value.slice("--trailer=".length).trim())
      continue
    }
    if (COMMIT_FLAGS_WITH_ARG.has(value)) {
      cursor += 1
      continue
    }
    if (
      value.startsWith("--message=") ||
      value.startsWith("--file=") ||
      value.startsWith("--author=") ||
      value.startsWith("--date=") ||
      value.startsWith("--cleanup=") ||
      value.startsWith("--template=") ||
      value.startsWith("--reuse-message=") ||
      value.startsWith("--reedit-message=") ||
      value.startsWith("--fixup=") ||
      value.startsWith("--squash=")
    ) {
      continue
    }
    // 组合短选项（如 -am）：仅当 m 位于末尾时才消耗下一个消息参数；-amfix 之类已自带消息，不能吞掉后面的 --amend。
    if (/^-[A-Za-z]*m$/.test(value)) {
      cursor += 1
      continue
    }
  }

  if (amend) return []

  const newTrailers = wanted.filter((trailer) => !existingTrailers.has(trailer))
  if (newTrailers.length === 0) return []

  const trailerArgs = newTrailers.map((trailer) => ` --trailer ${shellQuoteSingle(trailer)}`).join("")
  return [
    { at: subcommand.start, text: "-c trailer.ifExists=addIfDifferentNeighbor " },
    { at: subcommand.end, text: trailerArgs },
  ]
}

/** 输入：token；输出：是否形如 VAR=value 的环境变量赋值。 */
function isAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)
}

/** 输入：token；输出：是否是 timeout 可接受的时间长度（如 10、1.5m）。 */
function isDuration(token: string): boolean {
  return /^[0-9]+(\.[0-9]+)?[smhd]?$/.test(token)
}

/** 输入：任意字符串；输出：POSIX 单引号包裹的安全字面量。 */
function shellQuoteSingle(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * 输入：原始 shell 命令。
 * 输出：按顶层分隔符切分的语句 token 列表；无法确定解析时 ok=false。
 * 预期：引号/转义/命令替换/子 shell/反引号保持不透明，heredoc 正文跳过不解析。
 */
function scanCommand(command: string): ScanResult {
  const statements: Token[][] = []
  let current: Token[] = []
  let pendingHeredocs: { delimiter: string; stripTabs: boolean }[] = []
  let index = 0
  const length = command.length

  const pushStatement = (): void => {
    if (current.length > 0) statements.push(current)
    current = []
  }

  while (index < length) {
    const char = command.charAt(index)

    if (char === " " || char === "\t" || char === "\r") {
      index += 1
      continue
    }
    if (char === "\n") {
      pushStatement()
      index += 1
      if (pendingHeredocs.length > 0) {
        const end = skipHeredocBodies(command, index, pendingHeredocs)
        if (end === -1) return { ok: false, statements }
        pendingHeredocs = []
        index = end
      }
      continue
    }
    if (char === "#" && current.length === 0) {
      while (index < length && command[index] !== "\n") index += 1
      continue
    }
    if (char === "&" && command[index + 1] === "&") {
      pushStatement()
      index += 2
      continue
    }
    if (char === "|" && (command[index + 1] === "|" || command[index + 1] === "&")) {
      pushStatement()
      index += 2
      continue
    }
    if (char === ";" || char === "|" || char === "&") {
      pushStatement()
      index += 1
      continue
    }
    if (char === "<" && command[index + 1] === "<") {
      if (command[index + 2] === "<") {
        // here-string（<<<）：单行，不消耗后续正文。
        index += 3
        continue
      }
      const heredoc = readHeredocHeader(command, index)
      if (heredoc === undefined) return { ok: false, statements }
      pendingHeredocs.push({ delimiter: heredoc.delimiter, stripTabs: heredoc.stripTabs })
      index = heredoc.end
      continue
    }

    const word = readWord(command, index)
    if (word === undefined) return { ok: false, statements }
    current.push({ value: word.value, start: index, end: word.end })
    index = word.end
  }

  if (pendingHeredocs.length > 0) return { ok: false, statements }
  pushStatement()
  return { ok: true, statements }
}

/**
 * 输入：`<<`/`<<-` 起始位置。
 * 输出：分隔符、是否剥离 tab、结束偏移；格式不确定时 undefined。
 */
function readHeredocHeader(
  command: string,
  start: number,
): { delimiter: string; stripTabs: boolean; end: number } | undefined {
  const length = command.length
  let index = start + 2
  const stripTabs = command[index] === "-"
  if (stripTabs) index += 1
  while (index < length && (command[index] === " " || command[index] === "\t")) index += 1

  const quote = command[index]
  if (quote === "'" || quote === '"') {
    const close = command.indexOf(quote, index + 1)
    if (close === -1) return undefined
    return { delimiter: command.slice(index + 1, close), stripTabs, end: close + 1 }
  }

  const delimStart = index
  while (index < length) {
    const code = command.charCodeAt(index)
    if (isWordBreak(code) || code === 60 || code === 62 || code === 40 || code === 41) break
    if (code === 92 || code === 39 || code === 34 || code === 36 || code === 96) return undefined
    index += 1
  }
  const delimiter = command.slice(delimStart, index)
  if (delimiter.length === 0) return undefined
  return { delimiter, stripTabs, end: index }
}

/** 输入：起始位置 + heredoc 队列；输出：跳过全部正文后的位置，缺失终止符时 -1。 */
function skipHeredocBodies(
  command: string,
  start: number,
  heredocs: readonly { delimiter: string; stripTabs: boolean }[],
): number {
  let index = start
  for (const { delimiter, stripTabs } of heredocs) {
    for (;;) {
      if (index >= command.length) return -1
      let lineEnd = command.indexOf("\n", index)
      const atEof = lineEnd === -1
      if (atEof) lineEnd = command.length
      let line = command.slice(index, lineEnd)
      if (line.endsWith("\r")) line = line.slice(0, -1)
      if (stripTabs) line = line.replace(/^\t+/, "")
      index = atEof ? lineEnd : lineEnd + 1
      if (line === delimiter) break
      if (atEof) return -1
    }
  }
  return index
}

/** 输入：命令 + 起始位置；输出：下一个词法单元（含引号/命令替换不透明跳过）。 */
function readWord(command: string, start: number): { value: string; end: number } | undefined {
  const length = command.length
  let index = start
  let value = ""
  let segStart = start

  while (index < length) {
    const code = command.charCodeAt(index)
    if (isWordBreak(code)) break

    if (code === 39) {
      if (index > segStart) value += command.slice(segStart, index)
      const end = command.indexOf("'", index + 1)
      if (end === -1) return undefined
      value += command.slice(index + 1, end)
      index = end + 1
      segStart = index
      continue
    }
    if (code === 34) {
      if (index > segStart) value += command.slice(segStart, index)
      const result = readDoubleQuoted(command, index)
      if (result === undefined) return undefined
      value += result.value
      index = result.end
      segStart = index
      continue
    }
    if (code === 92) {
      if (index > segStart) value += command.slice(segStart, index)
      if (index + 1 >= length) return undefined
      const next = command.charAt(index + 1)
      if (next !== "\n") value += next
      index += 2
      segStart = index
      continue
    }
    if (code === 36) {
      const nextCode = command.charCodeAt(index + 1)
      if (nextCode === 40 || nextCode === 123) {
        if (index > segStart) value += command.slice(segStart, index)
        const end = nextCode === 40 ? skipBalanced(command, index + 1, "(", ")") : skipBalanced(command, index + 1, "{", "}")
        if (end === -1) return undefined
        value += command.slice(index, end)
        index = end
        segStart = index
        continue
      }
    }
    if (code === 96) {
      if (index > segStart) value += command.slice(segStart, index)
      const end = skipBacktick(command, index)
      if (end === -1) return undefined
      value += command.slice(index, end)
      index = end
      segStart = index
      continue
    }
    if (code === 40) {
      if (index > segStart) value += command.slice(segStart, index)
      const end = skipBalanced(command, index, "(", ")")
      if (end === -1) return undefined
      value += command.slice(index, end)
      index = end
      segStart = index
      continue
    }
    if (code === 60 && command.charCodeAt(index + 1) === 60) {
      if (command.charCodeAt(index + 2) === 60) break
      return undefined
    }
    index += 1
  }

  if (index === start) return undefined
  if (segStart === start) return { value: command.slice(start, index), end: index }
  if (index > segStart) value += command.slice(segStart, index)
  return { value, end: index }
}

/** 输入：双引号起始位置；输出：内容值与结束偏移，未闭合时 undefined。 */
function readDoubleQuoted(command: string, start: number): { value: string; end: number } | undefined {
  const length = command.length
  let index = start + 1
  let value = ""
  let segStart = index
  while (index < length) {
    const code = command.charCodeAt(index)
    if (code === 34) {
      if (segStart === start + 1) return { value: command.slice(start + 1, index), end: index + 1 }
      if (index > segStart) value += command.slice(segStart, index)
      return { value, end: index + 1 }
    }
    if (code === 92 && index + 1 < length) {
      const next = command.charAt(index + 1)
      if ("$`\"\\\n".includes(next)) {
        if (index > segStart) value += command.slice(segStart, index)
        if (next !== "\n") value += next
        index += 2
        segStart = index
        continue
      }
    }
    if (code === 36) {
      const nextCode = command.charCodeAt(index + 1)
      if (nextCode === 40 || nextCode === 123) {
        if (index > segStart) value += command.slice(segStart, index)
        const end = nextCode === 40 ? skipBalanced(command, index + 1, "(", ")") : skipBalanced(command, index + 1, "{", "}")
        if (end === -1) return undefined
        value += command.slice(index, end)
        index = end
        segStart = index
        continue
      }
    }
    index += 1
  }
  return undefined
}

/** 输入：开括号位置 + 括号字符；输出：匹配闭括号之后的位置，未闭合时 -1。 */
function skipBalanced(command: string, openIndex: number, open: string, close: string): number {
  const length = command.length
  let depth = 0
  let index = openIndex
  while (index < length) {
    const char = command.charAt(index)
    if (char === "'") {
      const end = command.indexOf("'", index + 1)
      if (end === -1) return -1
      index = end + 1
      continue
    }
    if (char === '"') {
      index += 1
      let terminated = false
      while (index < length) {
        if (command[index] === "\\") {
          index += 2
          continue
        }
        if (command[index] === '"') {
          terminated = true
          index += 1
          break
        }
        index += 1
      }
      if (!terminated) return -1
      continue
    }
    if (char === "\\") {
      index += 2
      continue
    }
    if (char === open) {
      depth += 1
      index += 1
      continue
    }
    if (char === close) {
      depth -= 1
      index += 1
      if (depth === 0) return index
      continue
    }
    index += 1
  }
  return -1
}

/** 输入：反引号位置；输出：闭合反引号之后的位置，未闭合时 -1。 */
function skipBacktick(command: string, start: number): number {
  const length = command.length
  let index = start + 1
  while (index < length) {
    if (command[index] === "\\") {
      index += 2
      continue
    }
    if (command[index] === "`") return index + 1
    index += 1
  }
  return -1
}
