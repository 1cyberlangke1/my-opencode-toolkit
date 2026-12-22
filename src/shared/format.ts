const TOKEN_UNITS = ["K", "M", "B", "T", "P", "E"] as const

/**
 * 紧凑 Token 格式化。
 *
 * 输入：任意数字。
 * 输出：紧凑文本（`999` / `12.3K` / `1.2M` / `1M` / `1.5B`）。
 * 预期：单位单字母大写；保留一位小数，末尾 `.0` 去掉；1000K 自动进位为 1M。
 */
export function formatTokens(value: number): string {
  if (!Number.isFinite(value)) return "0"
  const abs = Math.abs(value)
  if (abs < 1_000) return String(Math.trunc(value))

  let unit = 0
  let divisor = 1_000
  while (unit < TOKEN_UNITS.length - 1 && abs >= divisor * 1_000) {
    unit += 1
    divisor *= 1_000
  }

  let scaled = abs / divisor
  let text = scaled.toFixed(1)
  if (Number(text) >= 1_000 && unit < TOKEN_UNITS.length - 1) {
    unit += 1
    divisor *= 1_000
    scaled = abs / divisor
    text = scaled.toFixed(1)
  }
  const compact = text.endsWith(".0") ? text.slice(0, -2) : text
  const label = TOKEN_UNITS[unit] ?? "E"
  return value < 0 ? `-${compact}${label}` : `${compact}${label}`
}

/**
 * 服务端与 TUI 共用的文本工具。
 *
 * 输入：文本、上限、省略号预留长度。
 * 输出：超长时截断并补 `...`。
 * 预期：`reserve` 表示省略号是否占用上限——0 表示实际输出可到 `max + 3`，
 *       3 表示总长度不超过 `max`。默认 0，保持通知预览的既有输出。
 */
export function truncate(text: string, max: number, reserve = 0): string {
  if (max === Number.POSITIVE_INFINITY) return text
  const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0
  if (text.length <= limit) return text
  const res = Number.isFinite(reserve) ? Math.max(0, Math.floor(reserve)) : 0
  let end = Math.max(0, limit - res)
  if (end > 0 && end < text.length) {
    const prev = text.charCodeAt(end - 1)
    const curr = text.charCodeAt(end)
    if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
      end -= 1
    }
  }
  return `${text.slice(0, end)}...`
}
