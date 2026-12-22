/**
 * 上下文轨迹弹窗的纯计算模型（时间轴投影、折叠筛选、响应式布局与原文分行）。
 *
 * 输入：`TraceEntry[]`、折叠开关、搜索词、时间轴模式与终端尺寸。
 * 输出：三泳道单元格数组、可见行列表、响应式布局参数与详情页签。
 * 预期：纯函数零 UI 依赖，可直接用 vitest 做 100% 确定性单测。
 */

import { displayWidth } from "../shared/display-width.ts"
import type { TraceEntry, TraceEntryKind } from "../shared/rpc-trace.ts"

/** 时间轴投影模式：等宽顺序 vs 实际耗时比例。 */
export type TraceTimelineMode = "sequence" | "duration"

/** 响应式布局模式：宽屏左右分栏 / 中屏上下分栏 / 窄屏单栏切换。 */
type TraceLayoutMode = "split" | "stacked" | "compact"

/** 详情检查器页签 ID。 */
export type TraceDetailTabId =
  | "overview"
  | "preview"
  | "raw"
  | "input"
  | "output"
  | "systemPrompt"
  | "tools"

/** 单个泳道单元格（对应终端里的一列字符）。 */
export type SwimlaneCell = {
  readonly char: string
  readonly kind?: TraceEntryKind
  readonly isError?: boolean
  /** true 表示模型思考/等待段（使用深紫色区分）。 */
  readonly isReasoning?: boolean
  readonly entryIndex?: number
  readonly isDivider?: boolean
  readonly selected?: boolean
  readonly dimmed?: boolean
}

/** 三泳道投影结果（固定 3 行：0=输入、1=模型、2=工具）。 */
type SwimlaneGrid = {
  readonly lanes: readonly [readonly SwimlaneCell[], readonly SwimlaneCell[], readonly SwimlaneCell[]]
  readonly width: number
}

/** 响应式尺寸计算结果。 */
export type TraceLayout = {
  readonly mode: TraceLayoutMode
  readonly dialogWidth: number
  readonly dialogHeight: number
  readonly timelineWidth: number
  readonly listWidth: number
  readonly listHeight: number
  readonly detailWidth: number
  readonly detailHeight: number
  readonly showListMetrics: boolean
  readonly showTurnGutter: boolean
}

/**
 * 输入：终端宽高、是否打开了详情面板与可选的内容所需主体行数。
 * 输出：三档响应式大弹窗布局尺寸（宽 ~94%，高按内容自适应并封顶 ~92%；≥106 左右分栏，76..105 上下分栏，<76 单栏切换）。
 */
export function resolveTraceLayout(
  termWidth: number,
  termHeight: number,
  detailOpen: boolean,
  contentRows?: number,
): TraceLayout {
  const rawW = Number.isFinite(termWidth) && termWidth > 0 ? Math.floor(termWidth) : 80
  const rawH = Number.isFinite(termHeight) && termHeight > 0 ? Math.floor(termHeight) : 24
  const safeW = Math.max(16, rawW)
  const safeH = Math.max(10, rawH)
  // 大弹窗宽度（占终端 ~94%），高度按实际内容自适应收缩并在内容多时展开至 ~92% 满高，避免底部大块空白
  const dialogWidth = Math.min(safeW, Math.max(46, Math.min(safeW - 2, Math.floor(safeW * 0.94))))
  const maxDialogHeight = Math.min(safeH, Math.max(16, Math.min(safeH - 2, Math.floor(safeH * 0.92))))
  // 弹窗内部可用高度：总高 - 上下边框(2) - 顶栏(1) - 工具栏(1) - 三泳道(3) - 分隔线(1) - 底栏(1) = dialogHeight - 9
  const maxBodyHeight = Math.max(1, maxDialogHeight - 9)
  const minBodyHeight = Math.min(maxBodyHeight, 10)
  const bodyHeight =
    contentRows !== undefined && Number.isFinite(contentRows)
      ? Math.max(minBodyHeight, Math.min(maxBodyHeight, Math.ceil(contentRows) + 1))
      : maxBodyHeight
  const dialogHeight = Math.min(safeH, bodyHeight + 9)
  // 弹窗内部可用宽度：总宽 - 左右边框(2) - 左右内边距(2) = dialogWidth - 4
  const innerWidth = Math.max(40, dialogWidth - 4)
  const timelineWidth = Math.max(20, innerWidth - 7)

  const mode: TraceLayoutMode =
    dialogWidth >= 106 ? "split" : dialogWidth >= 76 ? "stacked" : "compact"
  const base = {
    mode,
    dialogWidth,
    dialogHeight,
    timelineWidth,
    listWidth: innerWidth,
    listHeight: bodyHeight,
    detailWidth: 0,
    detailHeight: 0,
    showListMetrics: false,
    showTurnGutter: true,
  }

  if (mode === "split") {
    if (!detailOpen) return { ...base, showListMetrics: innerWidth >= 68 }
    const detailWidth = Math.max(40, Math.min(Math.floor(innerWidth * 0.48), Math.max(66, Math.floor(innerWidth * 0.44))))
    const listWidth = Math.max(36, innerWidth - detailWidth - 1)
    return { ...base, listWidth, detailWidth, detailHeight: bodyHeight, showListMetrics: listWidth >= 66 }
  }

  if (mode === "stacked") {
    if (!detailOpen) return { ...base, showListMetrics: innerWidth >= 68 }
    const usable = Math.max(2, bodyHeight - 1)
    const detailHeight = Math.min(usable - 1, Math.max(Math.min(7, Math.ceil(usable * 0.54)), Math.floor(bodyHeight * 0.54)))
    const listHeight = Math.max(1, usable - detailHeight)
    return { ...base, listHeight, detailWidth: innerWidth, detailHeight }
  }

  return { ...base, detailWidth: innerWidth, detailHeight: bodyHeight, showTurnGutter: innerWidth >= 56 }
}

const EMPTY_MATCHED_INDICES: ReadonlySet<number> = new Set<number>()

/** 判断条目是否命中已规范化的搜索关键词（大小写不敏感，零临时数组分配）。 */
function matchesTraceNeedle(entry: TraceEntry, needle: string): boolean {
  return (
    entry.title.toLowerCase().includes(needle) ||
    entry.preview.toLowerCase().includes(needle) ||
    entry.rawContent.toLowerCase().includes(needle) ||
    entry.reasoning?.toLowerCase().includes(needle) === true ||
    entry.inputRaw?.toLowerCase().includes(needle) === true ||
    entry.outputRaw?.toLowerCase().includes(needle) === true ||
    entry.model?.toLowerCase().includes(needle) === true ||
    entry.agent?.toLowerCase().includes(needle) === true
  )
}

type TraceFilterOptions = {
  readonly collapseTurns: boolean
  readonly collapseCalls: boolean
  readonly collapseSubCalls: boolean
  readonly searchQuery: string
}

/**
 * 输入：全量轨迹条目与折叠/搜索选项。
 * 输出：当前列表应展示的条目子集，以及命中搜索的索引集合（用于顶部三泳道降暗未命中项）。
 */
export function filterTraceEntries(
  entries: readonly TraceEntry[],
  options: TraceFilterOptions,
): {
  readonly visible: readonly TraceEntry[]
  readonly matchedIndices: ReadonlySet<number>
  readonly hasSearch: boolean
} {
  const needle = options.searchQuery.trim().toLowerCase()
  const hasSearch = needle.length > 0
  const matchedIndices = hasSearch ? new Set<number>() : EMPTY_MATCHED_INDICES
  const seenTurns = options.collapseTurns ? new Set<number>() : undefined
  const visible: TraceEntry[] = []

  for (const entry of entries) {
    if (hasSearch) {
      if (!matchesTraceNeedle(entry, needle)) continue
      ;(matchedIndices as Set<number>).add(entry.index)
    }
    if (options.collapseCalls && (entry.kind === "tool" || entry.kind === "subtool")) continue
    if (options.collapseSubCalls && entry.kind === "subtool") continue
    if (seenTurns !== undefined && entry.turn > 0) {
      if (seenTurns.has(entry.turn)) continue
      seenTurns.add(entry.turn)
    }
    visible.push(entry)
  }

  return { visible, matchedIndices, hasSearch }
}

/**
 * 将轨迹条目投影为三泳道（输入 / 模型 / 工具）的等宽或耗时色带网格。
 * 预期：每条非空泳道至少占 1 列，轮次切换处插入竖向分隔符，选中条目高亮，未命中搜索项降暗。
 */
export function buildSwimlaneGrid(args: {
  readonly entries: readonly TraceEntry[]
  readonly width: number
  readonly mode: TraceTimelineMode
  readonly selectedIndex: number | undefined
  readonly matchedIndices: ReadonlySet<number>
  readonly hasSearch: boolean
}): SwimlaneGrid {
  const width = Number.isFinite(args.width) ? Math.max(8, Math.floor(args.width)) : 8
  const emptyLane = (): SwimlaneCell[] => Array.from({ length: width }, () => ({ char: " " }))
  const lanes: [SwimlaneCell[], SwimlaneCell[], SwimlaneCell[]] = [emptyLane(), emptyLane(), emptyLane()]

  const { entries } = args
  if (entries.length === 0) {
    return { lanes, width }
  }

  const weights = entries.map((entry) => {
    if (args.mode === "sequence") return 1
    const ms = entry.durationMs !== undefined && Number.isFinite(entry.durationMs) ? entry.durationMs : 0
    return ms > 0 ? Math.max(120, ms) : 120
  })
  const totalWeight = weights.reduce((acc, w) => acc + w, 0)

  let cursor = 0
  let prevTurn = entries[0]?.turn ?? 0

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    if (entry === undefined) continue
    const w = weights[i] ?? 1
    const nextCursor = cursor + w
    const colStart = Math.min(width - 1, Math.floor((cursor / totalWeight) * width))
    const colEnd = Math.min(width, Math.max(colStart + 1, Math.floor((nextCursor / totalWeight) * width)))

    // 轮次边界竖线（当轮次递增且位置不在最左侧）
    if (entry.turn > 0 && entry.turn !== prevTurn && colStart > 0 && colStart < width) {
      for (const lane of lanes) {
        if (lane[colStart]?.entryIndex === undefined) {
          lane[colStart] = { char: "│", isDivider: true }
        }
      }
    }
    prevTurn = entry.turn

    const selected = args.selectedIndex === entry.index
    const dimmed = args.hasSearch && !args.matchedIndices.has(entry.index)
    const spanCols = Math.max(1, colEnd - colStart)
    const reasoningRatio =
      entry.kind === "assistant" &&
      entry.reasoningMs !== undefined &&
      entry.durationMs !== undefined &&
      entry.durationMs > 0
        ? Math.min(0.85, Math.max(0, entry.reasoningMs / entry.durationMs))
        : entry.kind === "assistant" && entry.reasoning !== undefined && entry.reasoning.length > 0
          ? 0.35
          : 0
    const reasoningCols = spanCols >= 2 && reasoningRatio > 0 ? Math.max(1, Math.round(spanCols * reasoningRatio)) : 0

    const laneIdx: number = entry.lane
    const targetLane = laneIdx === 0 || laneIdx === 1 || laneIdx === 2 ? lanes[laneIdx] : undefined
    if (targetLane === undefined) {
      cursor = nextCursor
      continue
    }
    for (let col = colStart; col < colEnd; col += 1) {
      // 保留紧邻块之间 1 列空隙（仅在块宽 >= 3 且非末尾列时），增强 DeepSeek Harness 分块感
      if (spanCols >= 3 && col === colEnd - 1 && !selected) continue
      const isReasoning = col - colStart < reasoningCols
      targetLane[col] = {
        char: !selected && isReasoning ? "▓" : "█",
        kind: entry.kind,
        ...(entry.isError === true ? { isError: true } : {}),
        ...(isReasoning ? { isReasoning: true } : {}),
        entryIndex: entry.index,
        selected,
        dimmed,
      }
    }
    cursor = nextCursor
  }

  return { lanes, width }
}

/** 按记录类型返回详情检查器专属页签列表（对齐 DeepSeek Harness detailTabs）。 */
export function detailTabsForEntry(
  entry: TraceEntry,
  hasToolsCatalog: boolean,
): readonly TraceDetailTabId[] {
  if (entry.kind === "system") {
    return hasToolsCatalog ? ["overview", "systemPrompt", "tools"] : ["overview", "systemPrompt"]
  }
  if (entry.kind === "tool" || entry.kind === "subtool") {
    return ["overview", "input", "output"]
  }
  if (entry.kind === "compaction") {
    return ["overview", "raw"]
  }
  return ["overview", "preview", "raw"]
}

/** 格式化毫秒时间戳为 `YYYY-MM-DD HH:mm:ss.SSS`。 */
export function formatTraceTimestamp(ms: number): string {
  if (!Number.isFinite(ms)) return "-"
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return "-"
  const pad = (n: number, len = 2): string => String(n).padStart(len, "0")
  return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
}

/** 格式化耗时（毫秒 → `8.32s` / `420ms`）。 */
export function formatTraceDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "-"
  if (ms < 1000) return `${String(Math.round(ms))}ms`
  return `${(ms / 1000).toFixed(2)}s`
}

/** 计算输出吞吐量（tok/s）。 */
export function formatThroughput(entry: TraceEntry): string | undefined {
  if (entry.durationMs === undefined || !Number.isFinite(entry.durationMs) || entry.durationMs <= 0) return undefined
  const outTokens = (entry.tokens?.output ?? 0) + (entry.tokens?.reasoning ?? 0)
  if (!Number.isFinite(outTokens) || outTokens <= 0) return undefined
  const sec = entry.durationMs / 1000
  if (!Number.isFinite(sec) || sec <= 0) return undefined
  const rate = outTokens / sec
  if (!Number.isFinite(rate)) return undefined
  return `${rate.toFixed(1)} tok/s`
}

/** 按显示宽度将长文本拆成可滚动的物理行，兼顾 CJK 宽字符与长 JSON 行。 */
export function wrapTextLines(text: string, maxWidth: number): readonly string[] {
  const limit = Number.isFinite(maxWidth) ? Math.max(12, Math.floor(maxWidth)) : 12
  const rawLines = text.replace(/\r\n/g, "\n").split("\n")
  const out: string[] = []
  for (const line of rawLines) {
    if (line.length === 0) {
      out.push("")
      continue
    }
    if (displayWidth(line) <= limit) {
      out.push(line)
      continue
    }
    let current = ""
    let currentWidth = 0
    for (const ch of line) {
      const chW = displayWidth(ch)
      if (currentWidth + chW > limit && current.length > 0) {
        out.push(current)
        current = ch
        currentWidth = chW
      } else {
        current += ch
        currentWidth += chW
      }
    }
    if (current.length > 0) out.push(current)
  }
  return out
}
