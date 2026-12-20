/**
 * 保守的 shell 词法扫描器。
 *
 * 输入：原始 shell 命令行。
 * 输出：按顶层分隔符切分的语句 token 列表（保留原始偏移量，便于原地拼接）。
 * 预期：引号、转义、命令替换、子 shell 与反引号保持不透明，heredoc 正文跳过不解析；
 *       遇到无法可靠解析的语法时返回 `ok: false`。
 */

/** 词法单元：值 + 在原始命令中的起止偏移（用于原地拼接，保留引号/空白）。 */
export type Token = {
  readonly value: string
  readonly start: number
  readonly end: number
}

/** 扫描结果；ok=false 表示无法可靠解析，调用方必须不改写。 */
export type ScanResult = {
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

/**
 * 输入：原始 shell 命令。
 * 输出：按顶层分隔符切分的语句 token 列表；无法确定解析时 ok=false。
 * 预期：引号/转义/命令替换/子 shell/反引号保持不透明，heredoc 正文跳过不解析。
 */
export function scanCommand(command: string): ScanResult {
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
    const code = command.charCodeAt(index)

    if (code === 32 || code === 9 || code === 13) {
      index += 1
      continue
    }
    if (code === 10) {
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
    if (code === 35 && current.length === 0) {
      while (index < length && command.charCodeAt(index) !== 10) index += 1
      continue
    }
    if (code === 38 && command.charCodeAt(index + 1) === 38) {
      pushStatement()
      index += 2
      continue
    }
    if (code === 124) {
      const nextCode = command.charCodeAt(index + 1)
      pushStatement()
      index += nextCode === 124 || nextCode === 38 ? 2 : 1
      continue
    }
    if (code === 59 || code === 38) {
      pushStatement()
      index += 1
      continue
    }
    if (code === 60 && command.charCodeAt(index + 1) === 60) {
      if (command.charCodeAt(index + 2) === 60) {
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
  const stripTabs = command.charCodeAt(index) === 45
  if (stripTabs) index += 1
  while (index < length) {
    const c = command.charCodeAt(index)
    if (c !== 32 && c !== 9) break
    index += 1
  }

  const quoteCode = command.charCodeAt(index)
  if (quoteCode === 39 || quoteCode === 34) {
    const close = command.indexOf(quoteCode === 39 ? "'" : '"', index + 1)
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
      const next = command.charCodeAt(index + 1)
      if (next !== 10) value += command.charAt(index + 1)
      index += 2
      segStart = index
      continue
    }
    if (code === 36) {
      const end = skipDollarExpansion(command, index)
      if (end === -1) return undefined
      if (end > index) {
        if (index > segStart) value += command.slice(segStart, index)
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
      const end = skipBalanced(command, index, 40, 41)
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

/** 输入：`$()` 或 `${}` 的 `$` 位置；输出：闭合后位置、无展开时返回原 index、未闭合时 -1。 */
function skipDollarExpansion(command: string, index: number): number {
  const nextCode = command.charCodeAt(index + 1)
  if (nextCode === 40) return skipBalanced(command, index + 1, 40, 41)
  if (nextCode === 123) return skipBalanced(command, index + 1, 123, 125)
  return index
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
      const nextCode = command.charCodeAt(index + 1)
      if (nextCode === 36 || nextCode === 96 || nextCode === 34 || nextCode === 92 || nextCode === 10) {
        if (index > segStart) value += command.slice(segStart, index)
        if (nextCode !== 10) value += command.charAt(index + 1)
        index += 2
        segStart = index
        continue
      }
    }
    if (code === 36) {
      const end = skipDollarExpansion(command, index)
      if (end === -1) return undefined
      if (end > index) {
        if (index > segStart) value += command.slice(segStart, index)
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

/** 输入：开括号位置 + 括号字符码；输出：匹配闭括号之后的位置，未闭合时 -1。 */
function skipBalanced(command: string, openIndex: number, openCode: number, closeCode: number): number {
  const length = command.length
  let depth = 0
  let index = openIndex
  while (index < length) {
    const code = command.charCodeAt(index)
    if (code === 39) {
      const end = command.indexOf("'", index + 1)
      if (end === -1) return -1
      index = end + 1
      continue
    }
    if (code === 34) {
      index += 1
      let terminated = false
      while (index < length) {
        const inner = command.charCodeAt(index)
        if (inner === 92) {
          index += 2
          continue
        }
        if (inner === 34) {
          terminated = true
          index += 1
          break
        }
        index += 1
      }
      if (!terminated) return -1
      continue
    }
    if (code === 92) {
      index += 2
      continue
    }
    if (code === openCode) {
      depth += 1
      index += 1
      continue
    }
    if (code === closeCode) {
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
    const code = command.charCodeAt(index)
    if (code === 92) {
      index += 2
      continue
    }
    if (code === 96) return index + 1
    index += 1
  }
  return -1
}
