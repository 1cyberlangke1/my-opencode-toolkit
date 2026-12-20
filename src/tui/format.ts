import {
  displayWidth as visualWidth,
  padEndDisplayWidth as padRight,
  truncateDisplayWidth as truncate,
} from "../shared/display-width.ts"
import { MIN_TIME_INTERVAL_SECONDS } from "../shared/settings.ts"

/**
 * TUI 文本宽度与时间格式化。
 *
 * 输入：任意文本 / 毫秒数。
 * 输出：终端列宽、截断文本、补空格文本、紧凑倒计时。
 * 预期：CJK 和 emoji 按 2 列计算，避免侧栏换行或错位。
 */
export { visualWidth, truncate, padRight }

/** 输入：未来剩余毫秒；输出：`37s` / `4m32s` / `1h2m3s`。预期：显示到秒。 */
export function formatCountdown(ms: number): string {
  if (!Number.isFinite(ms)) return "0s"
  const total = Math.max(0, Math.ceil(ms / 1000))
  const seconds = total % 60
  const minutes = Math.floor(total / 60) % 60
  const hours = Math.floor(total / 3600)
  if (hours > 0) return `${hours.toString()}h${minutes.toString()}m${seconds.toString()}s`
  if (minutes > 0) return `${minutes.toString()}m${seconds.toString()}s`
  return `${seconds.toString()}s`
}

/** 输入：毫秒；输出：粗粒度相对时间，避免历史时间每秒抖动。 */
function coarseDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "0s"
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  if (seconds < 60) return `${seconds.toString()}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes.toString()}m`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours.toString()}h` : `${hours.toString()}h${rest.toString()}m`
}

function pad2(value: number): string {
  return value < 10 ? `0${value.toString()}` : value.toString()
}

/** 输入：毫秒时间戳；输出：`MM-DD HH:MM`（本地时区）。预期：一次性任务显示用。 */
export function formatDateTime(ms: number): string {
  if (!Number.isFinite(ms)) return "--"
  const at = new Date(ms)
  if (!Number.isFinite(at.getTime())) return "--"
  return `${pad2(at.getMonth() + 1)}-${pad2(at.getDate())} ${pad2(at.getHours())}:${pad2(at.getMinutes())}`
}

/** 输入：过去的时间戳 + 当前时间；输出：`2m` / `3h` 这类相对时间。 */
export function formatAgo(timestamp: number, now: number): string {
  if (!Number.isFinite(timestamp) || !Number.isFinite(now)) return "0s"
  return coarseDuration(Math.max(0, now - timestamp))
}

export { formatTokens } from "../shared/format.ts"

/**
 * 输入：时间间隔秒数。
 * 输出：紧凑人类可读文本，例如 `30s`、`5m`、`1h`、`1h30m`、`1h1m5s`。
 */
export function formatIntervalSeconds(seconds: number): string {
  if (!Number.isFinite(seconds)) return "0s"
  const total = Math.max(0, Math.floor(seconds))
  const sec = total % 60
  const min = Math.floor(total / 60) % 60
  const hr = Math.floor(total / 3600)
  if (hr > 0) {
    const parts = [`${hr.toString()}h`]
    if (min > 0) parts.push(`${min.toString()}m`)
    if (sec > 0) parts.push(`${sec.toString()}s`)
    return parts.join("")
  }
  if (min > 0) {
    return sec > 0 ? `${min.toString()}m${sec.toString()}s` : `${min.toString()}m`
  }
  return `${sec.toString()}s`
}

/**
 * 输入：用户在弹窗中输入的文本，支持纯秒数（`300`）或带单位的简写（`30s`、`5m`、`1h`、`1h30m`）。
 * 输出：秒数（非负正整数）；格式非法或低于 MIN_TIME_INTERVAL_SECONDS（30秒）返回 undefined。
 */
export function parseIntervalSeconds(input: string): number | undefined {
  const trimmed = input.trim().toLowerCase()
  if (trimmed.length === 0) return undefined

  const MAX_TIME_INTERVAL_SECONDS = 30 * 86_400

  // 纯数字秒数输入
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10)
    return Number.isSafeInteger(parsed) && parsed >= MIN_TIME_INTERVAL_SECONDS && parsed <= MAX_TIME_INTERVAL_SECONDS
      ? parsed
      : undefined
  }

  // 带单位的复合格式（如 1h30m、5m、30s、1h10s）
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(trimmed)
  if (match === null) return undefined
  const hRaw = match[1]
  const mRaw = match[2]
  const sRaw = match[3]
  if (hRaw === undefined && mRaw === undefined && sRaw === undefined) return undefined

  const hours = hRaw !== undefined ? Number.parseInt(hRaw, 10) : 0
  const minutes = mRaw !== undefined ? Number.parseInt(mRaw, 10) : 0
  const seconds = sRaw !== undefined ? Number.parseInt(sRaw, 10) : 0
  if (!Number.isSafeInteger(hours) || !Number.isSafeInteger(minutes) || !Number.isSafeInteger(seconds)) {
    return undefined
  }
  const total = hours * 3600 + minutes * 60 + seconds
  return Number.isSafeInteger(total) && total >= MIN_TIME_INTERVAL_SECONDS && total <= MAX_TIME_INTERVAL_SECONDS
    ? total
    : undefined
}
