/**
 * `/trace` 上下文轨迹弹窗的语义色板、泳道合并与格式化辅助函数。
 *
 * 输入：轨迹条目、泳道单元格、国际化文案与列宽。
 * 输出：颜色样式、合并后的泳道渲染段、角色/页签/状态文案与耗时指标串。
 * 预期：纯函数零副作用，供 `trace-dialog.tsx` 与 `trace-panes.tsx` 共用。
 */

import type { Messages } from "../i18n/index.ts"
import { fitSingleLine, padEndDisplayWidth } from "../shared/display-width.ts"
import type { TraceEntry, TraceEntryKind } from "../shared/rpc-trace.ts"
import { formatTraceDuration, type SwimlaneCell, type TraceDetailTabId } from "./trace-model.ts"

export function padToWidth(text: string, width: number): string {
  return padEndDisplayWidth(fitSingleLine(text, width), width)
}

/** DeepSeek Harness 暗色语义色板（面向终端 TrueColor 优化对比度与悬停反馈）。 */
export const PALETTE = {
  backdropBg: "#090d12",
  accent: "#4f8ef7",
  accentHover: "#79b8ff",
  accentBg: "#1d3557",
  hoverBg: "#263244",
  hoverRowBg: "#1c2536",
  border: "#30363d",
  panelBg: "#161b22",
  selectedRowBg: "#1f2937",
  dimText: "#6e7681",
  mutedText: "#8b949e",
  bodyText: "#e6edf3",
  dimBlock: "#2d333b",
  pills: {
    system: { fg: "#c9d1d9", bg: "#373e47", bar: "#8b949e" },
    user: { fg: "#93c5fd", bg: "#1e3a5f", bar: "#5882c8" },
    context: { fg: "#6ee7b7", bg: "#174231", bar: "#3fa36c" },
    assistant: { fg: "#d8b4fe", bg: "#3b2654", bar: "#9b72cf", barReasoning: "#6e5494" },
    tool: { fg: "#fcd34d", bg: "#4a3614", bar: "#d29922" },
    subtool: { fg: "#67e8f9", bg: "#163f4a", bar: "#39c5cf" },
    compaction: { fg: "#d8b4fe", bg: "#3b2654", bar: "#9b72cf" },
    error: { fg: "#fca5a5", bg: "#521d22", bar: "#f85149" },
  },
} as const

export type OverviewActionId = "preview" | "thinking"

export type OverviewRow =
  | { readonly kind: "kv"; readonly label: string; readonly value: string; readonly valueFg?: string }
  | {
      readonly kind: "line"
      readonly text: string
      readonly fg: string
      readonly actionId?: OverviewActionId
      readonly onClick?: () => void
    }

export type SwimlaneRun = {
  readonly text: string
  readonly fg: string
  readonly bg?: string
  readonly entryIndex?: number
}

function lookupPill(kind: string) {
  return Object.hasOwn(PALETTE.pills, kind)
    ? PALETTE.pills[kind as keyof typeof PALETTE.pills]
    : PALETTE.pills.system
}

function cellColor(cell: SwimlaneCell): { readonly fg: string; readonly bg?: string } {
  if (cell.isDivider === true) return { fg: PALETTE.border }
  if (cell.kind === undefined) return { fg: PALETTE.border }
  if (cell.dimmed === true) return { fg: PALETTE.dimBlock }
  if (cell.selected === true) {
    return { fg: PALETTE.accent, bg: PALETTE.accentBg }
  }
  if (cell.isError === true) return { fg: PALETTE.pills.error.bar }
  if (cell.kind === "assistant" && cell.isReasoning === true) {
    return { fg: PALETTE.pills.assistant.barReasoning }
  }
  return { fg: lookupPill(cell.kind).bar }
}

/** 把相邻同色单元格合并成段，大幅减少 OpenTUI 文本节点数。 */
export function compressLaneRuns(cells: readonly SwimlaneCell[]): readonly SwimlaneRun[] {
  const runs: SwimlaneRun[] = []
  for (const cell of cells) {
    const color = cellColor(cell)
    const prev = runs[runs.length - 1]
    if (prev?.fg === color.fg && prev.bg === color.bg && prev.entryIndex === cell.entryIndex) {
      runs[runs.length - 1] = { ...prev, text: prev.text + cell.char }
    } else {
      runs.push({
        text: cell.char,
        fg: color.fg,
        ...(color.bg !== undefined ? { bg: color.bg } : {}),
        ...(cell.entryIndex !== undefined ? { entryIndex: cell.entryIndex } : {}),
      })
    }
  }
  return runs
}

export function roleLabel(kind: TraceEntryKind, copy: Messages["trace"]): string {
  switch (kind) {
    case "system":
      return copy.kindSystem
    case "user":
      return copy.kindUser
    case "context":
      return copy.kindContext
    case "assistant":
      return copy.kindAssistant
    case "tool":
      return copy.kindTool
    case "subtool":
      return copy.kindSubtool
    case "compaction":
      return copy.kindCompaction
  }
}

export function roleStyle(entry: TraceEntry): { readonly fg: string; readonly bg: string } {
  if (entry.isError === true) return PALETTE.pills.error
  return lookupPill(entry.kind)
}

export function tabLabel(tab: TraceDetailTabId, copy: Messages["trace"]): string {
  switch (tab) {
    case "overview":
      return copy.tabOverview
    case "preview":
      return copy.tabPreview
    case "raw":
      return copy.tabRaw
    case "input":
      return copy.tabInput
    case "output":
      return copy.tabOutput
    case "systemPrompt":
      return copy.tabSystemPrompt
    case "tools":
      return copy.tabTools
  }
}

export function statusLabel(entry: TraceEntry, copy: Messages["trace"]): string {
  if (entry.isError === true || entry.status === "error") return copy.statusError
  if (entry.status === "running" || entry.status === "streaming") return copy.statusRunning
  return copy.statusCompleted
}

export function formatEntryMetric(entry: TraceEntry): string {
  const parts: string[] = []
  const tok = entry.tokens?.total
  if (tok !== undefined && Number.isFinite(tok) && tok > 0) {
    parts.push(tok >= 1000 ? `${(tok / 1000).toFixed(1)}k` : String(tok))
  }
  if (entry.durationMs !== undefined && Number.isFinite(entry.durationMs) && entry.durationMs > 0) {
    parts.push(formatTraceDuration(entry.durationMs))
  }
  return parts.join(" · ")
}
