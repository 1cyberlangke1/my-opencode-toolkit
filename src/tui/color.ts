/**
 * 侧栏颜色插值。
 *
 * 输入：0-100 的命中率 / 未来剩余毫秒。
 * 输出：十六进制颜色。
 * 预期：命中率 0% 纯红、50% 黄、100% 纯绿；倒计时越近越红。
 */

import { RGBA } from "@opentui/core"

const RED = "#ef4444"
const GREEN = "#22c55e"

type Rgb = { readonly r: number; readonly g: number; readonly b: number }

const RED_RGB: Rgb = { r: 0xef, g: 0x44, b: 0x44 }
const YELLOW_RGB: Rgb = { r: 0xea, g: 0xb3, b: 0x08 }
const GREEN_RGB: Rgb = { r: 0x22, g: 0xc5, b: 0x5e }
const BLACK_RGB: Rgb = { r: 0, g: 0, b: 0 }

const HEX_BYTES: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"))

/** OpenTUI 的颜色对象：r/g/b 是 0-1 归一化值。 */
export type ColorLike = {
  readonly r: number
  readonly g: number
  readonly b: number
  readonly a?: number
}

/** 颜色可以是 hex 字符串，也可以是 OpenTUI 的 RGBA 对象（r/g/b 为 0-1）。 */
export type ColorValue = string | ColorLike

/** 输入：数值 + 闭区间边界；输出：夹紧后的有限数值（NaN 回退到 min）。 */
function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  if (value < min) return min
  if (value > max) return max
  return value
}

/** 输入：ASCII 码点；输出：0-15 十六进制值，非法返回 -1。 */
function hexDigit(code: number): number {
  if (code >= 48 && code <= 57) return code - 48
  if (code >= 97 && code <= 102) return code - 87
  if (code >= 65 && code <= 70) return code - 55
  return -1
}

/** 输入：`#rrggbb`（允许首尾空白）；输出：0-255 RGB；非法输入回退黑色。 */
function parseHex(value: string): Rgb {
  const s = value.length === 7 && value.charCodeAt(0) === 35 ? value : value.trim()
  if (s.length !== 7 || s.charCodeAt(0) !== 35) return BLACK_RGB
  const r1 = hexDigit(s.charCodeAt(1))
  const r2 = hexDigit(s.charCodeAt(2))
  const g1 = hexDigit(s.charCodeAt(3))
  const g2 = hexDigit(s.charCodeAt(4))
  const b1 = hexDigit(s.charCodeAt(5))
  const b2 = hexDigit(s.charCodeAt(6))
  if ((r1 | r2 | g1 | g2 | b1 | b2) < 0) return BLACK_RGB
  return { r: (r1 << 4) | r2, g: (g1 << 4) | g2, b: (b1 << 4) | b2 }
}

/** 输入：单通道 0-255 数值；输出：两位小写十六进制。 */
function channelHex(value: number): string {
  return HEX_BYTES[Math.round(clamp(value, 0, 255))] ?? "00"
}

/** 输入：RGB；输出：`#rrggbb`。 */
function toHex(r: number, g: number, b: number): string {
  return `#${channelHex(r)}${channelHex(g)}${channelHex(b)}`
}

/**
 * 输入：颜色（hex 或 RGBA 对象）+ 0-1 亮度系数。
 * 输出：同色相、压暗后的颜色；hex 进 hex 出，对象进 RGBA 出。
 * 预期：只缩放 r/g/b，alpha 保持不变；系数越界或非有限时夹到 0-1。
 */
export function dim(color: ColorValue, factor: number): string | RGBA {
  const k = clamp(factor, 0, 1)
  if (typeof color === "string") {
    const { r, g, b } = parseHex(color)
    return toHex(r * k, g * k, b * k)
  }
  return RGBA.fromValues(color.r * k, color.g * k, color.b * k, color.a ?? 1)
}

/** 输入：两个 RGB 颜色 + 0-1 比例；输出：线性插值 hex 颜色。 */
function mixRgb(from: Rgb, to: Rgb, ratio: number): string {
  const t = clamp(ratio, 0, 1)
  return toHex(
    from.r + (to.r - from.r) * t,
    from.g + (to.g - from.g) * t,
    from.b + (to.b - from.b) * t,
  )
}

/** 输入：0-100 命中率；输出：红→黄→绿插值颜色。 */
export function hitRateColor(percent: number): string {
  const value = clamp(percent, 0, 100)
  if (value <= 50) return mixRgb(RED_RGB, YELLOW_RGB, value / 50)
  return mixRgb(YELLOW_RGB, GREEN_RGB, (value - 50) / 50)
}

/**
 * 输入：未来剩余毫秒。
 * 输出：<=0 或非有限值纯红；0-10m 红→黄；10m-1h 黄→绿；>=1h 纯绿。
 */
export function countdownColor(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return RED
  if (ms <= 10 * 60_000) return mixRgb(RED_RGB, YELLOW_RGB, ms / (10 * 60_000))
  if (ms <= 60 * 60_000) return mixRgb(YELLOW_RGB, GREEN_RGB, (ms - 10 * 60_000) / (50 * 60_000))
  return GREEN
}
