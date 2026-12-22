/**
 * 显示宽度工具：按终端列宽（含 CJK 双宽）计算与截断文本。
 *
 * 输入：任意字符串 + 目标列数。
 * 输出：显示列宽、截断后的字符串与补齐后的字符串。
 * 预期：CJK / 全角 / emoji 按 2 列计，组合字符与零宽字符按 0 列计；
 *       截断不切断双宽字符的一半，超长时以省略号收尾；
 *       本模块零运行时依赖，可被 shared 与 TUI 共同引用。
 */

/**
 * 输入：单个码点（code point）。
 * 输出：0、1 或 2（该字符占的终端列数）。
 * 预期：控制字符与零宽/组合字符按 0 列计，CJK/全角/emoji 按 2 列计，其余按 1 列计。
 */
export function charDisplayWidth(code: number): number {
  if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return 0
  if (code < 0x0300) return 1
  if (
    code <= 0x036f ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    (code >= 0x1f3fb && code <= 0x1f3ff)
  ) {
    return 0
  }
  if (code < 0x1100) return 1
  if (
    code <= 0x115f ||
    code === 0x2329 ||
    code === 0x232a ||
    (code >= 0x2e80 && code <= 0x303e) ||
    (code >= 0x3040 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1f64f) ||
    (code >= 0x1f680 && code <= 0x1f6ff) ||
    (code >= 0x1f900 && code <= 0x1f9ff) ||
    (code >= 0x1fa70 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  ) {
    return 2
  }
  return 1
}

/**
 * 输入：任意字符串。
 * 输出：字符串的显示列宽（CJK 按 2 列累加）。
 * 预期：按码点迭代，代理对字符只计一次。
 */
export function displayWidth(text: string): number {
  let width = 0
  let afterZwj = false
  for (let i = 0; i < text.length; ) {
    const [rawW, step, isZwj] = stepCodePointWidth(text, i)
    const w = afterZwj && rawW > 0 ? 0 : rawW
    width += w
    afterZwj = isZwj ? true : rawW > 0 ? false : afterZwj
    i += step
  }
  return width
}

function ansiCsiLength(text: string, index: number): number {
  if (text.charCodeAt(index) !== 0x1b || text.charCodeAt(index + 1) !== 0x5b) return 0
  let i = index + 2
  const len = text.length
  while (i < len && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x3f) i += 1
  while (i < len && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) i += 1
  if (i < len && text.charCodeAt(i) >= 0x40 && text.charCodeAt(i) <= 0x7e) {
    return i - index + 1
  }
  return 0
}

function ansiOscLength(text: string, index: number): number {
  if (text.charCodeAt(index) !== 0x1b || text.charCodeAt(index + 1) !== 0x5d) return 0
  const len = text.length
  for (let i = index + 2; i < len; i += 1) {
    const c = text.charCodeAt(i)
    if (c === 0x07) return i - index + 1
    if (c === 0x1b && text.charCodeAt(i + 1) === 0x5c) return i - index + 2
  }
  return 0
}

function stepCodePointWidth(
  text: string,
  index: number,
): readonly [width: number, step: number, isZwj: boolean] {
  const code = text.charCodeAt(index)
  if (code === 0x1b) {
    const csi = ansiCsiLength(text, index)
    if (csi > 0) return [0, csi, false]
    const osc = ansiOscLength(text, index)
    if (osc > 0) return [0, osc, false]
  }
  if (code >= 0x20 && code < 0x7f) return [1, 1, false]
  const cp = text.codePointAt(index) ?? 0
  return [charDisplayWidth(cp), cp > 0xffff ? 2 : 1, cp === 0x200d]
}

/**
 * 输入：字符串 + 最大显示列数。
 * 输出：显示宽度不超过上限的字符串；被截断时以 `…` 收尾（上限 ≥ 1 时）。
 * 预期：不切断双宽字符；上限 < 1 时返回空串；未超长时原样返回。
 */
export function truncateDisplayWidth(text: string, maxWidth: number): string {
  if (maxWidth === Number.POSITIVE_INFINITY) return text
  const limit = Math.floor(maxWidth)
  if (!Number.isFinite(limit) || limit < 1) return ""
  const len = text.length
  if (len === 0) return text
  const contentLimit = limit - 1
  let width = 0
  let cutIndex = -1
  let afterZwj = false
  for (let i = 0; i < len; ) {
    const [rawW, step, isZwj] = stepCodePointWidth(text, i)
    const charWidth = afterZwj && rawW > 0 ? 0 : rawW
    if (cutIndex === -1 && charWidth > 0 && width + charWidth > contentLimit) {
      cutIndex = i
    }
    width += charWidth
    if (width > limit) {
      if (limit === 1) return "…"
      return `${text.slice(0, cutIndex)}…`
    }
    afterZwj = isZwj ? true : rawW > 0 ? false : afterZwj
    i += step
  }
  return text
}

/**
 * 输入：字符串 + 目标显示列数。
 * 输出：用空格补齐到目标列宽的字符串（已超长时原样返回，不截断）。
 * 预期：按显示列宽补齐，CJK 字符串不会因码点数少而对不齐。
 */
export function padEndDisplayWidth(text: string, targetWidth: number): string {
  const width = displayWidth(text)
  const target = Math.floor(targetWidth)
  if (!Number.isFinite(target) || width >= target) return text
  return text + " ".repeat(target - width)
}

function takeHead(text: string, maxCols: number): string {
  const len = text.length
  let width = 0
  let cut = 0
  let afterZwj = false
  for (let i = 0; i < len; ) {
    const [rawW, step, isZwj] = stepCodePointWidth(text, i)
    const w = afterZwj && rawW > 0 ? 0 : rawW
    if (width + w > maxCols) break
    width += w
    cut = i + step
    afterZwj = isZwj ? true : rawW > 0 ? false : afterZwj
    i += step
  }
  return text.slice(0, cut)
}

function isOrphanedZeroWidth(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0x1f3fb && cp <= 0x1f3ff)
  )
}

function takeTail(text: string, maxCols: number): string {
  const len = text.length
  const tokens: { readonly start: number; width: number }[] = []
  let afterZwj = false
  for (let i = 0; i < len; ) {
    const [rawW, step, isZwj] = stepCodePointWidth(text, i)
    const w = afterZwj && rawW > 0 ? 0 : rawW
    const isJoined = afterZwj || isZwj || (rawW === 0 && text.charCodeAt(i) !== 0x1b)
    const prev = tokens[tokens.length - 1]
    if (isJoined && prev !== undefined) {
      prev.width += w
    } else {
      tokens.push({ start: i, width: w })
    }
    afterZwj = isZwj ? true : rawW > 0 ? false : afterZwj
    i += step
  }
  let width = 0
  let start = len
  for (let idx = tokens.length - 1; idx >= 0; idx -= 1) {
    const tok = tokens[idx]
    if (tok === undefined) continue
    if (width + tok.width > maxCols) break
    width += tok.width
    start = tok.start
  }
  while (start < len) {
    const cp = text.codePointAt(start) ?? 0
    if (isOrphanedZeroWidth(cp)) {
      start += cp > 0xffff ? 2 : 1
      continue
    }
    break
  }
  return text.slice(start)
}

/**
 * 输入：单行文本 + 最大列宽预算。
 * 输出：不超过预算的单行字符串；含 `@` 且空间足够时做中间省略以保留邮箱域名。
 */
export function fitSingleLine(text: string, maxCols: number): string {
  if (maxCols === Number.POSITIVE_INFINITY) return text
  const budget = Math.max(4, Number.isFinite(maxCols) ? Math.floor(maxCols) : 4)
  if (!text.includes("@") || budget < 12) {
    return truncateDisplayWidth(text, budget)
  }
  if (displayWidth(text) <= budget) return text
  const tailBudget = Math.min(12, Math.floor((budget - 1) / 2))
  const headBudget = Math.max(3, budget - 1 - tailBudget)
  return `${takeHead(text, headBudget)}…${takeTail(text, tailBudget)}`
}
