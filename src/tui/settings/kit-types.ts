/**
 * TUI 设置面板声明式类型、纯导航工具与防呆静态审计。
 *
 * 输入：分页与控件行定义。
 * 输出：类型锁死的 6 类交互控件 + 分组头 + 说明行（`NoteRow`），以及单测可跑的 `auditSettingsTabs`。
 * 预期：
 *   1. `segment` 编译期锁死 2~3 项元组，防止语言等可增长枚举误用横排挤爆；
 *   2. 静态审计禁止空标签、重复 ID、交互行/分组头前导 emoji 与过宽 `segment`；
 *   3. 关键词规则列表保持纯关键词展示，排序在编辑弹窗内完成。
 */

import { displayWidth } from "../../shared/display-width.ts"

/** 固定 2~3 项分段选项。 */
export type SegmentOption<V extends string = string> = {
  readonly value: V
  readonly label: string
}

/** 固定 2~3 项分段元组（编译期防呆）。 */
export type SegmentOptions<V extends string = string> =
  | readonly [SegmentOption<V>, SegmentOption<V>]
  | readonly [SegmentOption<V>, SegmentOption<V>, SegmentOption<V>]

/** 可增长枚举选择器选项。 */
export type SelectOption<V extends string = string> = {
  readonly value: V
  readonly label: string
  readonly detail?: string
}

type RowBase = {
  readonly id: string
  readonly label: string
  readonly indent?: 0 | 1
  readonly isLastChild?: boolean
  readonly dimmed?: boolean
  readonly onReset?: () => void | Promise<void>
}

export type HeaderRow = {
  readonly kind: "header"
  readonly id: string
  readonly label: string
}

/** 非聚焦说明行（用于侧栏/底栏 emoji 图例等简短自解释文案）。 */
export type NoteRow = {
  readonly kind: "note"
  readonly id: string
  readonly text: string
  readonly indent?: 0 | 1
  readonly dimmed?: boolean
}

export type ToggleRow = RowBase & {
  readonly kind: "toggle"
  readonly value: boolean
  readonly onToggle: () => void | Promise<void>
}

export type SegmentRow = RowBase & {
  readonly kind: "segment"
  readonly value: string
  readonly options: SegmentOptions
  readonly onChange: (value: string) => void | Promise<void>
}

export type SelectRow = RowBase & {
  readonly kind: "select"
  readonly value: string
  readonly display: string
  readonly options: readonly SelectOption[]
  readonly onChange: (value: string) => void | Promise<void>
}

export type StepperRow = RowBase & {
  readonly kind: "stepper"
  readonly display: string
  readonly preview?: string
  readonly initialEdit: string
  readonly placeholder?: string
  readonly onStep: (delta: -1 | 1) => void | Promise<void>
  readonly parse: (raw: string) => number | undefined
  readonly onCommit: (value: number) => void | Promise<void>
}

export type TextRow = RowBase & {
  readonly kind: "text"
  readonly display: string
  readonly initialEdit: string
  readonly placeholder?: string
  readonly validate?: (raw: string) => string | undefined
  readonly onCommit: (value: string) => void | Promise<void>
}

export type ActionRow = RowBase & {
  readonly kind: "action"
  readonly detail?: string
  readonly onRun: () => void | Promise<void>
}

export type SettingsRow =
  | HeaderRow
  | NoteRow
  | ToggleRow
  | SegmentRow
  | SelectRow
  | StepperRow
  | TextRow
  | ActionRow

export type SettingsTab = {
  readonly id: string
  readonly label: string
  readonly rows: readonly SettingsRow[]
}

export type HeaderUpdateBadge = {
  readonly label: string
  readonly tone: "muted" | "warning" | "error"
  readonly onTrigger: () => void | Promise<void>
}

export function isFocusableRow(row: SettingsRow): boolean {
  return row.kind !== "header" && row.kind !== "note"
}

export function nextFocusableIndex(
  rows: readonly SettingsRow[],
  current: number,
  delta: -1 | 1,
): number {
  const focusable: number[] = []
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (row !== undefined && isFocusableRow(row)) focusable.push(i)
  }
  if (focusable.length === 0) return -1
  const pos = focusable.indexOf(current)
  if (pos === -1) return focusable[0] ?? -1
  const nextPos = (pos + delta + focusable.length) % focusable.length
  return focusable[nextPos] ?? -1
}

export function cycleValue<V extends string>(
  options: readonly { readonly value: V }[],
  current: V,
  delta: -1 | 1,
): V | undefined {
  if (options.length === 0) return undefined
  const idx = options.findIndex((item) => item.value === current)
  const start = idx === -1 ? 0 : idx
  const next = options[(start + delta + options.length) % options.length]
  return next?.value
}

export function stepInPresets(
  presets: readonly number[],
  current: number,
  delta: -1 | 1,
): number {
  if (presets.length === 0) return current
  if (delta > 0) {
    for (const preset of presets) {
      if (preset > current) return preset
    }
    return presets.at(-1) ?? current
  }
  for (let i = presets.length - 1; i >= 0; i -= 1) {
    const preset = presets[i]
    if (preset !== undefined && preset < current) return preset
  }
  return presets[0] ?? current
}

export function stepLinear(
  current: number,
  delta: -1 | 1,
  step: number,
  min: number,
  max: number,
): number {
  const base = Number.isFinite(current) ? current : min
  const offset = Number.isFinite(step) ? delta * step : 0
  const next = base + offset
  if (next < min) return min
  if (next > max) return max
  return next
}

const LEADING_EMOJI_RE = /^\p{Extended_Pictographic}/u
const MAX_SEGMENT_TOTAL_WIDTH = 24

/**
 * 防呆静态审计：检查分页与控件声明的布局与文案约束。
 * 输出：违规描述列表；空数组表示通过。
 */
export function auditSettingsTabs(tabs: readonly SettingsTab[]): readonly string[] {
  const issues: string[] = []
  const tabIds = new Set<string>()
  const rowIds = new Set<string>()

  for (const tab of tabs) {
    if (tab.id.trim().length === 0) issues.push("tab has empty id")
    if (tab.label.trim().length === 0) issues.push(`tab ${tab.id} has empty label`)
    if (LEADING_EMOJI_RE.test(tab.label.trim())) issues.push(`tab ${tab.id} has leading emoji`)
    if (tabIds.has(tab.id)) issues.push(`duplicate tab id: ${tab.id}`)
    tabIds.add(tab.id)

    for (const row of tab.rows) {
      if (row.id.trim().length === 0) issues.push(`tab ${tab.id} has row with empty id`)
      if (rowIds.has(row.id)) issues.push(`duplicate row id: ${row.id}`)
      rowIds.add(row.id)

      if (row.kind === "note") {
        if (row.text.trim().length === 0) issues.push(`note ${row.id} has empty text`)
        continue
      }

      if (row.label.trim().length === 0) issues.push(`row ${row.id} has empty label`)
      if (LEADING_EMOJI_RE.test(row.label.trim())) issues.push(`row ${row.id} has leading emoji`)

      if (row.kind === "segment") {
        const total = row.options.reduce((sum, opt) => sum + displayWidth(opt.label), 0)
        if (total > MAX_SEGMENT_TOTAL_WIDTH) {
          issues.push(`segment ${row.id} total label width ${String(total)} > ${String(MAX_SEGMENT_TOTAL_WIDTH)}`)
        }
      }
    }
  }

  return issues
}
