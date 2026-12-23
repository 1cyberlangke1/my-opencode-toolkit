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

/** 扫描选项。 */
export type ScanOptions = {
  readonly shell?: "posix" | "powershell"
}

/**
 * 输入：原始 shell 命令 + 可选 shell 方言。
 * 输出：按顶层分隔符切分的语句 token 列表；无法确定解析时 ok=false。
 * 预期：引号/转义/命令替换/子 shell/反引号保持不透明，heredoc 正文跳过不解析；PowerShell 模式支持反引号转义与 '' 单引号转义。
 */
export function scanCommand(command: string, options?: ScanOptions): ScanResult {
  const isPowerShell = options?.shell === "powershell"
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
    if (!isPowerShell && code === 92) {
      const next = command.charCodeAt(index + 1)
      if (next === 10) {
        index += 2
        continue
      }
      if (next === 13 && command.charCodeAt(index + 2) === 10) {
        index += 3
        continue
      }
    }
    if (isPowerShell && code === 96) {
      const next = command.charCodeAt(index + 1)
      if (next === 10) {
        index += 2
        continue
      }
      if (next === 13 && command.charCodeAt(index + 2) === 10) {
        index += 3
        continue
      }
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
    if (code === 35) {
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
    if (code === 62 || code === 60) {
      const start = index
      const next = command.charCodeAt(index + 1)
      index +=
        (code === 62 && (next === 62 || next === 38 || next === 124)) ||
        (code === 60 && (next === 38 || next === 62))
          ? 2
          : 1
      current.push({ value: command.slice(start, index), start, end: index })
      continue
    }

    const word = readWord(command, index, isPowerShell)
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
    let delimiter = command.slice(index + 1, close)
    let end = close + 1
    while (end < length) {
      const code = command.charCodeAt(end)
      if (isWordBreak(code) || code === 60 || code === 62 || code === 40 || code === 41) break
      if (code === 92 || code === 39 || code === 34 || code === 36 || code === 96) return undefined
      delimiter += command.charAt(end)
      end += 1
    }
    return { delimiter, stripTabs, end }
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

/** 将 `[segStart, index)` 原文片段与 `chunk` 追加到已累积值。 */
function flushSpan(command: string, value: string, segStart: number, index: number, chunk: string): string {
  return (index > segStart ? value + command.slice(segStart, index) : value) + chunk
}

/** 输入：命令 + 起始位置；输出：下一个词法单元（含引号/命令替换不透明跳过）。 */
function readWord(command: string, start: number, isPowerShell: boolean): { value: string; end: number } | undefined {
  const length = command.length
  let index = start
  let value = ""
  let segStart = start

  const advance = (chunk: string, nextIndex: number): void => {
    value = flushSpan(command, value, segStart, index, chunk)
    index = nextIndex
    segStart = nextIndex
  }

  while (index < length) {
    const code = command.charCodeAt(index)
    if (isWordBreak(code) || code === 60 || code === 62) break

    if (!isPowerShell && code === 36 && command.charCodeAt(index + 1) === 39) {
      // POSIX ANSI-C quoting: $'...'
      let cursor = index + 2
      let inner = ""
      let innerSeg = cursor
      let closed = false
      while (cursor < length) {
        const c = command.charCodeAt(cursor)
        if (c === 92) {
          if (cursor + 1 >= length) return undefined
          inner = flushSpan(command, inner, innerSeg, cursor, command.charAt(cursor + 1))
          cursor += 2
          innerSeg = cursor
          continue
        }
        if (c === 39) {
          inner = flushSpan(command, inner, innerSeg, cursor, "")
          cursor += 1
          closed = true
          break
        }
        cursor += 1
      }
      if (!closed) return undefined
      advance(inner, cursor)
      continue
    }

    if (code === 39) {
      if (isPowerShell) {
        let cursor = index + 1
        let inner = ""
        let innerSeg = cursor
        let closed = false
        while (cursor < length) {
          if (command.charCodeAt(cursor) === 39) {
            if (command.charCodeAt(cursor + 1) === 39) {
              inner = flushSpan(command, inner, innerSeg, cursor, "'")
              cursor += 2
              innerSeg = cursor
              continue
            }
            inner = flushSpan(command, inner, innerSeg, cursor, "")
            cursor += 1
            closed = true
            break
          }
          cursor += 1
        }
        if (!closed) return undefined
        advance(inner, cursor)
        continue
      }
      const end = command.indexOf("'", index + 1)
      if (end === -1) return undefined
      advance(command.slice(index + 1, end), end + 1)
      continue
    }
    if (code === 34) {
      const result = readDoubleQuoted(command, index, isPowerShell)
      if (result === undefined) return undefined
      advance(result.value, result.end)
      continue
    }
    if (!isPowerShell && code === 92) {
      if (index + 1 >= length) return undefined
      const next = command.charCodeAt(index + 1)
      advance(next !== 10 ? command.charAt(index + 1) : "", index + 2)
      continue
    }
    if (isPowerShell && code === 96) {
      if (index + 1 >= length) return undefined
      const next = command.charCodeAt(index + 1)
      if (next === 10) {
        advance("", index + 2)
        continue
      }
      if (next === 13 && command.charCodeAt(index + 2) === 10) {
        advance("", index + 3)
        continue
      }
      advance(command.charAt(index + 1), index + 2)
      continue
    }
    const expansionEnd = trySkipExpansion(command, code, index, isPowerShell)
    if (expansionEnd === -1) return undefined
    if (expansionEnd > index) {
      advance(command.slice(index, expansionEnd), expansionEnd)
      continue
    }
    if (code === 40) {
      const end = skipBalanced(command, index, 40, 41, isPowerShell)
      if (end === -1) return undefined
      advance(command.slice(index, end), end)
      continue
    }
    index += 1
  }

  if (index === start) return undefined
  if (segStart === start) return { value: command.slice(start, index), end: index }
  return { value: flushSpan(command, value, segStart, index, ""), end: index }
}

/** 输入：命令、当前字符码与偏移；输出：展开结束位置、无展开返回原 index、未闭合返回 -1。 */
function trySkipExpansion(command: string, code: number, index: number, isPowerShell: boolean): number {
  if (code === 36) return skipDollarExpansion(command, index, isPowerShell)
  if (!isPowerShell && code === 96) return skipBacktick(command, index)
  return index
}

/** 输入：`$()` 或 `${}` 的 `$` 位置；输出：闭合后位置、无展开时返回原 index、未闭合时 -1。 */
function skipDollarExpansion(command: string, index: number, isPowerShell: boolean): number {
  const nextCode = command.charCodeAt(index + 1)
  if (nextCode === 40) return skipBalanced(command, index + 1, 40, 41, isPowerShell)
  if (nextCode === 123) return skipBalanced(command, index + 1, 123, 125, isPowerShell)
  return index
}

/** 输入：双引号起始位置；输出：内容值与结束偏移，未闭合时 undefined。 */
function readDoubleQuoted(
  command: string,
  start: number,
  isPowerShell: boolean,
): { value: string; end: number } | undefined {
  const length = command.length
  let index = start + 1
  let value = ""
  let segStart = index

  const advance = (chunk: string, nextIndex: number): void => {
    value = flushSpan(command, value, segStart, index, chunk)
    index = nextIndex
    segStart = nextIndex
  }

  while (index < length) {
    const code = command.charCodeAt(index)
    if (code === 34) {
      if (segStart === start + 1) return { value: command.slice(start + 1, index), end: index + 1 }
      return { value: flushSpan(command, value, segStart, index, ""), end: index + 1 }
    }
    if (isPowerShell && code === 96 && index + 1 < length) {
      advance(command.charAt(index + 1), index + 2)
      continue
    }
    if (!isPowerShell && code === 92 && index + 1 < length) {
      const nextCode = command.charCodeAt(index + 1)
      if (nextCode === 36 || nextCode === 96 || nextCode === 34 || nextCode === 92 || nextCode === 10) {
        advance(nextCode !== 10 ? command.charAt(index + 1) : "", index + 2)
        continue
      }
    }
    const expansionEnd = trySkipExpansion(command, code, index, isPowerShell)
    if (expansionEnd === -1) return undefined
    if (expansionEnd > index) {
      advance(command.slice(index, expansionEnd), expansionEnd)
      continue
    }
    index += 1
  }
  return undefined
}

/** 输入：开括号位置 + 括号字符码；输出：匹配闭括号之后的位置，未闭合时 -1。 */
function skipBalanced(
  command: string,
  openIndex: number,
  openCode: number,
  closeCode: number,
  isPowerShell: boolean,
): number {
  const length = command.length
  let depth = 0
  let index = openIndex
  const isWordChar = (c: number): boolean =>
    (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95
  while (index < length) {
    const code = command.charCodeAt(index)
    if (!isPowerShell && code === 36 && command.charCodeAt(index + 1) === 39) {
      index += 2
      let closed = false
      while (index < length) {
        const inner = command.charCodeAt(index)
        if (inner === 92) {
          index += 2
          continue
        }
        if (inner === 39) {
          closed = true
          index += 1
          break
        }
        index += 1
      }
      if (!closed) return -1
      continue
    }
    if (code === 39) {
      if (isPowerShell) {
        index += 1
        let closed = false
        while (index < length) {
          if (command.charCodeAt(index) === 39) {
            if (command.charCodeAt(index + 1) === 39) {
              index += 2
              continue
            }
            closed = true
            index += 1
            break
          }
          index += 1
        }
        if (!closed) return -1
        continue
      }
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
        if (!isPowerShell && inner === 92) {
          index += 2
          continue
        }
        if (isPowerShell && inner === 96) {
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
    if (!isPowerShell && code === 92) {
      index += 2
      continue
    }
    if (isPowerShell && code === 96) {
      index += 2
      continue
    }
    if (
      code === 60 &&
      command.charCodeAt(index + 1) === 60 &&
      command.charCodeAt(index + 2) !== 60
    ) {
      return -1
    }
    if (
      openCode === 40 &&
      code === 35 &&
      (index === openIndex ||
        isWordBreak(command.charCodeAt(index - 1)) ||
        command.charCodeAt(index - 1) === openCode)
    ) {
      while (index < length && command.charCodeAt(index) !== 10) index += 1
      continue
    }
    if (
      openCode === 40 &&
      code === 99 &&
      command.startsWith("case", index) &&
      (index === openIndex || !isWordChar(command.charCodeAt(index - 1))) &&
      (index + 4 >= length || !isWordChar(command.charCodeAt(index + 4)))
    ) {
      // 仅在当前括号块内出现未引号包裹的 case 关键字时保守失败，避免被命令后半段的普通词误伤。
      return -1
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
    if (code === 39) {
      const end = command.indexOf("'", index + 1)
      if (end === -1) return -1
      index = end + 1
      continue
    }
    if (code === 96) return index + 1
    index += 1
  }
  return -1
}
