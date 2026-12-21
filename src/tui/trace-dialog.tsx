/**
 * DeepSeek Harness 风格 TUI 上下文轨迹可视化弹窗（`/trace`）。
 *
 * 输入：TUI 上下文、国际化文案与 `ContextTraceData` 加载函数。
 * 输出：可交互、三档响应式（宽屏左右分栏 / 中屏上下分栏 / 窄屏单栏切换）、高度随内容自适应的大尺寸轨迹浮层弹窗。
 * 预期：
 *   - 通过 `ui.slot({ append: "app" })` 挂载全屏居中圆角大浮层，宽度占终端 ~94%，高度贴合内容（上限 ~92%）避免底部大片留白；
 *   - 复用 `ui-primitives.tsx` 的 `SearchBar`（`▍ ⌕`）、`HoverButton`、`CloseButton` 与 `wheelScrollHandler`，保证全插件风格与悬停反馈统一；
 *   - 列表与详情区域均支持鼠标滚轮滚动与键盘导航，窗口化渲染零卡顿。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { MouseEvent } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"

import type { Messages } from "../i18n/index.ts"
import { displayWidth, fitSingleLine } from "../shared/display-width.ts"
import type { ContextTraceData, TraceEntry, TraceEntryKind } from "../shared/rpc-trace.ts"
import {
  blurFocusedRenderable,
  CloseButton,
  HoverButton,
  pushModalKeymapMode,
  SearchBar,
  wheelScrollHandler,
} from "./settings/ui-primitives.tsx"
import {
  buildSwimlaneGrid,
  detailTabsForEntry,
  filterTraceEntries,
  formatThroughput,
  formatTraceDuration,
  formatTraceTimestamp,
  resolveTraceLayout,
  wrapTextLines,
  type SwimlaneCell,
  type TraceDetailTabId,
  type TraceTimelineMode,
} from "./trace-model.ts"

function padToWidth(text: string, width: number): string {
  const fitted = fitSingleLine(text, width)
  const pad = width - displayWidth(fitted)
  return pad > 0 ? fitted + " ".repeat(pad) : fitted
}

/** DeepSeek Harness 暗色语义色板（面向终端 TrueColor 优化对比度与悬停反馈）。 */
const PALETTE = {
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

type OverviewActionId = "preview" | "thinking"

type OverviewRow =
  | { readonly kind: "kv"; readonly label: string; readonly value: string; readonly valueFg?: string }
  | {
      readonly kind: "line"
      readonly text: string
      readonly fg: string
      readonly actionId?: OverviewActionId
      readonly onClick?: () => void
    }

type SwimlaneRun = {
  readonly text: string
  readonly fg: string
  readonly bg?: string
  readonly entryIndex?: number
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
  return { fg: PALETTE.pills[cell.kind].bar }
}

/** 把相邻同色单元格合并成段，大幅减少 OpenTUI 文本节点数。 */
function compressLaneRuns(cells: readonly SwimlaneCell[]): readonly SwimlaneRun[] {
  const runs: SwimlaneRun[] = []
  for (const cell of cells) {
    const color = cellColor(cell)
    const prev = runs[runs.length - 1]
    if (
      prev?.fg === color.fg &&
      prev.bg === color.bg &&
      prev.entryIndex === cell.entryIndex
    ) {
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

function roleLabel(kind: TraceEntryKind, copy: Messages["trace"]): string {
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

function roleStyle(entry: TraceEntry): { readonly fg: string; readonly bg: string } {
  if (entry.isError === true) return PALETTE.pills.error
  return PALETTE.pills[entry.kind]
}

function tabLabel(tab: TraceDetailTabId, copy: Messages["trace"]): string {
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

function statusLabel(entry: TraceEntry, copy: Messages["trace"]): string {
  if (entry.isError === true || entry.status === "error") return copy.statusError
  if (entry.status === "running" || entry.status === "streaming") return copy.statusRunning
  return copy.statusCompleted
}

function formatEntryMetric(entry: TraceEntry): string {
  const parts: string[] = []
  const tok = entry.tokens?.total
  if (tok !== undefined && tok > 0) {
    parts.push(tok >= 1000 ? `${(tok / 1000).toFixed(1)}k` : String(tok))
  }
  if (entry.durationMs !== undefined && entry.durationMs > 0) {
    parts.push(formatTraceDuration(entry.durationMs))
  }
  return parts.join(" · ")
}

export type TraceDialogViewProps = {
  readonly context: Context
  readonly copy: Messages
  readonly data: ContextTraceData
  readonly onRefresh?: () => Promise<ContextTraceData | undefined>
  readonly onClose: () => void
  /** 测试可覆盖初始聚焦状态（默认列表聚焦）。 */
  readonly initialSelectedIndex?: number
  readonly initialDetailOpen?: boolean
  readonly initialTab?: TraceDetailTabId
}

/**
 * 可独立挂载测试的 DeepSeek Harness 风格轨迹弹窗主体组件。
 */
export function TraceDialogView(props: TraceDialogViewProps) {
  const t = () => props.copy.trace
  const [traceData, setTraceData] = createSignal<ContextTraceData>(props.data)
  const [timelineMode, setTimelineMode] = createSignal<TraceTimelineMode>("sequence")
  const [collapseTurns, setCollapseTurns] = createSignal(false)
  const [collapseCalls, setCollapseCalls] = createSignal(false)
  const [collapseSubCalls, setCollapseSubCalls] = createSignal(false)
  const [searchQuery, setSearchQuery] = createSignal("")
  const [searchFocused, setSearchFocused] = createSignal(false)
  const [cursor, setCursor] = createSignal(props.initialSelectedIndex ?? 0)
  const [listOffset, setListOffset] = createSignal(0)
  const [detailOpen, setDetailOpen] = createSignal(props.initialDetailOpen ?? false)
  const [focusPane, setFocusPane] = createSignal<"list" | "detail">("list")
  const [activeTab, setActiveTab] = createSignal<TraceDetailTabId>(props.initialTab ?? "overview")
  const [detailScroll, setDetailScroll] = createSignal(0)
  const [thinkingExpanded, setThinkingExpanded] = createSignal(false)
  const [refreshing, setRefreshing] = createSignal(false)

  const popModalMode = pushModalKeymapMode(props.context)
  onCleanup(() => {
    popModalMode?.()
  })
  onMount(() => {
    blurFocusedRenderable(props.context)
    setTimeout(() => {
      if (!searchFocused()) blurFocusedRenderable(props.context)
    }, 10)
  })

  // 泳道色块、列表行与概述可点击区块的悬停态（其余按钮均由 HoverButton/CloseButton/SearchBar 内置）
  const [hoveredLaneEntry, setHoveredLaneEntry] = createSignal<number | undefined>(undefined)
  const [hoveredRowIdx, setHoveredRowIdx] = createSignal<number | undefined>(undefined)
  const [hoveredOverviewAction, setHoveredOverviewAction] = createSignal<OverviewActionId | undefined>(undefined)

  // 第一阶段宽度布局（不依赖高度，避免与高度自适应形成响应式环路）
  const baseLayout = createMemo(() =>
    resolveTraceLayout(props.context.renderer.width, props.context.renderer.height, detailOpen()),
  )

  const filtered = createMemo(() =>
    filterTraceEntries(traceData().entries, {
      collapseTurns: collapseTurns(),
      collapseCalls: collapseCalls(),
      collapseSubCalls: collapseSubCalls(),
      searchQuery: searchQuery(),
    }),
  )

  const clampedCursor = createMemo(() => {
    const list = filtered().visible
    if (list.length === 0) return 0
    return Math.max(0, Math.min(cursor(), list.length - 1))
  })

  const selectedEntry = createMemo<TraceEntry | undefined>(
    () => filtered().visible[clampedCursor()],
  )

  const availableTabs = createMemo<readonly TraceDetailTabId[]>(() => {
    const entry = selectedEntry()
    if (entry === undefined) return ["overview"]
    return detailTabsForEntry(entry, traceData().tools.length > 0)
  })

  createEffect(() => {
    const tabs = availableTabs()
    if (!tabs.includes(activeTab())) {
      setActiveTab(tabs[0] ?? "overview")
    }
  })

  // 概述页签行（抽成独立 memo，支持键盘与滚轮平滑滚动以及高度自适应）
  const overviewRows = createMemo<readonly OverviewRow[]>(() => {
    const entry = selectedEntry()
    if (entry === undefined) return []
    const tabs = availableTabs()
    const contentW = Math.max(20, baseLayout().detailWidth - 4)
    const throughput = formatThroughput(entry)
    const genMs =
      entry.durationMs !== undefined && entry.reasoningMs !== undefined
        ? Math.max(0, entry.durationMs - entry.reasoningMs)
        : undefined

    const rows: OverviewRow[] = []
    if (entry.requestNumber !== undefined || entry.model !== undefined) {
      rows.push({
        kind: "kv",
        label: t().fieldSource,
        value: fitSingleLine(
          [
            entry.requestNumber !== undefined ? t().requestNumber(entry.requestNumber) : "",
            entry.model ?? "",
          ]
            .filter(Boolean)
            .join(" · "),
          Math.max(12, contentW - 8),
        ),
      })
    }
    rows.push({
      kind: "kv",
      label: t().fieldStatus,
      value: `${statusLabel(entry, t())}${entry.finish !== undefined ? ` (${entry.finish})` : ""}`,
      ...(entry.isError === true ? { valueFg: PALETTE.pills.error.fg } : {}),
    })
    if (entry.tokens !== undefined) {
      const cachePart =
        (entry.tokens.cacheRead ?? 0) > 0 ? ` cache:${String(entry.tokens.cacheRead ?? 0)}` : ""
      rows.push({
        kind: "kv",
        label: t().fieldTokens,
        value: fitSingleLine(
          `${String(entry.tokens.total ?? 0)} tok (in:${String(entry.tokens.input ?? 0)} out:${String(entry.tokens.output ?? 0)}${cachePart})`,
          Math.max(12, contentW - 8),
        ),
      })
    }

    const timingRows: OverviewRow[] = []
    if (entry.startedAt !== undefined || entry.durationMs !== undefined) {
      timingRows.push({ kind: "line", text: `${t().sectionTiming} ›`, fg: PALETTE.accent })
      if (entry.startedAt !== undefined) {
        timingRows.push({ kind: "kv", label: t().fieldStartedAt, value: formatTraceTimestamp(entry.startedAt) })
      }
      if (entry.durationMs !== undefined) {
        timingRows.push({ kind: "kv", label: t().fieldTotalDuration, value: formatTraceDuration(entry.durationMs) })
      }
      if (entry.reasoningMs !== undefined && entry.reasoningMs > 0) {
        timingRows.push({ kind: "kv", label: t().fieldReasoningDuration, value: formatTraceDuration(entry.reasoningMs) })
      }
      if (genMs !== undefined) {
        timingRows.push({ kind: "kv", label: t().fieldGenDuration, value: formatTraceDuration(genMs) })
      }
      if (throughput !== undefined) {
        timingRows.push({ kind: "kv", label: t().fieldThroughput, value: throughput })
      }
    }

    rows.push({
      kind: "line",
      text: `${t().sectionPreview} ›`,
      fg: PALETTE.accent,
      actionId: "preview",
      onClick: () => {
        const nextTab = tabs.includes("preview")
          ? "preview"
          : tabs.includes("output")
            ? "output"
            : tabs[1] ?? "overview"
        setActiveTab(nextTab)
        setDetailScroll(0)
      },
    })
    if (entry.reasoning !== undefined && entry.reasoning.length > 0) {
      rows.push({
        kind: "line",
        text: `│ ${thinkingExpanded() ? "v" : "›"} ${t().thinkingLabel} (${String(entry.reasoning.length)})`,
        fg: PALETTE.pills.assistant.fg,
        actionId: "thinking",
        onClick: () => {
          setThinkingExpanded((v) => !v)
        },
      })
      if (thinkingExpanded()) {
        for (const line of wrapTextLines(entry.reasoning, Math.max(14, contentW - 2)).slice(0, 12)) {
          rows.push({ kind: "line", text: `│ ${line}`, fg: PALETTE.mutedText })
        }
      }
    }
    for (const line of wrapTextLines(entry.rawContent || entry.preview, contentW).slice(0, 10)) {
      rows.push({ kind: "line", text: line, fg: PALETTE.bodyText })
    }
    for (const tr of timingRows) rows.push(tr)
    return rows
  })

  // 详情页文本行（支持滚动与自动换行）
  const detailLines = createMemo<readonly string[]>(() => {
    const entry = selectedEntry()
    if (entry === undefined) return []
    const tab = activeTab()
    const contentW = Math.max(20, baseLayout().detailWidth - 4)

    if (tab === "systemPrompt" || tab === "raw") {
      return wrapTextLines(entry.rawContent || t().emptyContent, contentW)
    }
    if (tab === "preview") {
      const blocks: string[] = []
      if (entry.reasoning !== undefined && entry.reasoning.length > 0) {
        blocks.push(`[${t().thinkingLabel}]`, entry.reasoning, "")
      }
      blocks.push(entry.rawContent || t().emptyContent)
      return wrapTextLines(blocks.join("\n"), contentW)
    }
    if (tab === "input") {
      return wrapTextLines((entry.inputRaw ?? entry.rawContent) || t().emptyContent, contentW)
    }
    if (tab === "output") {
      return wrapTextLines(entry.outputRaw ?? t().emptyContent, contentW)
    }
    if (tab === "tools") {
      const tools = traceData().tools
      if (tools.length === 0) return [t().emptyTools]
      const lines: string[] = []
      for (const tool of tools) {
        lines.push(`• ${tool.name}`)
        if (tool.description.length > 0) {
          for (const wrapped of wrapTextLines(tool.description, Math.max(16, contentW - 2))) {
            lines.push(`  ${wrapped}`)
          }
        }
      }
      return lines
    }
    return []
  })

  const detailTotalLines = createMemo(() =>
    activeTab() === "overview" ? overviewRows().length : detailLines().length,
  )

  // 根据当前列表与详情内容精确计算所需主体行数，避免内容少时底部大片空洞
  const neededBodyRows = createMemo(() => {
    const listRows = Math.max(1, filtered().visible.length)
    const detailRows = detailOpen() && selectedEntry() !== undefined ? detailTotalLines() + 5 : 0
    if (baseLayout().mode === "stacked" && detailRows > 0) {
      return Math.min(12, listRows) + 1 + Math.min(20, detailRows)
    }
    return Math.max(listRows, detailRows)
  })

  const layout = createMemo(() =>
    resolveTraceLayout(
      props.context.renderer.width,
      props.context.renderer.height,
      detailOpen(),
      neededBodyRows(),
    ),
  )
  const innerWidth = createMemo(() => Math.max(40, layout().dialogWidth - 4))
  const detailViewportHeight = createMemo(() => Math.max(4, layout().detailHeight - 5))

  const syncListOffset = (nextIdx: number): void => {
    const h = Math.max(3, layout().listHeight)
    const total = filtered().visible.length
    const maxOff = Math.max(0, total - h)
    let off = Math.min(listOffset(), maxOff)
    if (nextIdx < off) off = nextIdx
    else if (nextIdx >= off + h) off = nextIdx - h + 1
    setListOffset(Math.max(0, Math.min(off, maxOff)))
  }

  const scrollListBy = (delta: number): void => {
    const h = Math.max(3, layout().listHeight)
    const maxOff = Math.max(0, filtered().visible.length - h)
    setListOffset((prev) => Math.max(0, Math.min(prev + delta, maxOff)))
  }

  const selectRow = (visibleIdx: number, openInspector: boolean): void => {
    const total = filtered().visible.length
    if (total === 0) return
    const next = Math.max(0, Math.min(visibleIdx, total - 1))
    setCursor(next)
    syncListOffset(next)
    setDetailScroll(0)
    if (openInspector) {
      setDetailOpen(true)
      if (layout().mode === "compact") setFocusPane("detail")
    }
  }

  const selectByEntryIndex = (entryIndex: number): void => {
    const idx = filtered().visible.findIndex((item) => item.index === entryIndex)
    if (idx >= 0) selectRow(idx, true)
  }

  const visibleSlice = createMemo(() => {
    const list = filtered().visible
    const h = Math.max(3, layout().listHeight)
    const maxOff = Math.max(0, list.length - h)
    const start = Math.max(0, Math.min(listOffset(), maxOff))
    return {
      start,
      items: list.slice(start, start + h),
    }
  })

  const swimlane = createMemo(() =>
    buildSwimlaneGrid({
      entries: traceData().entries,
      width: layout().timelineWidth,
      mode: timelineMode(),
      selectedIndex: selectedEntry()?.index,
      matchedIndices: filtered().matchedIndices,
      hasSearch: filtered().hasSearch,
    }),
  )

  const laneRuns = createMemo(() => [
    compressLaneRuns(swimlane().lanes[0]),
    compressLaneRuns(swimlane().lanes[1]),
    compressLaneRuns(swimlane().lanes[2]),
  ] as const)

  const scrollDetailBy = (delta: number): void => {
    const total = detailTotalLines()
    const maxScroll = Math.max(0, total - detailViewportHeight())
    setDetailScroll((prev) => Math.max(0, Math.min(prev + delta, maxScroll)))
  }

  const doRefresh = async (): Promise<void> => {
    if (props.onRefresh === undefined || refreshing()) return
    setRefreshing(true)
    try {
      const fresh = await props.onRefresh()
      if (fresh !== undefined) setTraceData(fresh)
    } finally {
      setRefreshing(false)
    }
  }

  const dk = () => props.copy.dialog
  props.context.keymap.layer(() => ({
    mode: "modal",
    priority: 50,
    commands: [
      {
        title: dk().keyClose,
        group: dk().groupDialog,
        bind: "escape",
        run() {
          if (searchFocused()) {
            setSearchFocused(false)
            blurFocusedRenderable(props.context)
            return
          }
          if (detailOpen() && (layout().mode === "compact" || focusPane() === "detail")) {
            setDetailOpen(false)
            setFocusPane("list")
            return
          }
          props.onClose()
        },
      },
      {
        title: dk().keyUp,
        group: dk().groupDialog,
        bind: "up",
        run() {
          if (searchFocused()) return
          if (detailOpen() && focusPane() === "detail") {
            scrollDetailBy(-1)
            return
          }
          selectRow(clampedCursor() - 1, detailOpen() && layout().mode !== "compact")
        },
      },
      {
        title: dk().keyDown,
        group: dk().groupDialog,
        bind: "down",
        run() {
          if (searchFocused()) return
          if (detailOpen() && focusPane() === "detail") {
            scrollDetailBy(1)
            return
          }
          selectRow(clampedCursor() + 1, detailOpen() && layout().mode !== "compact")
        },
      },
      {
        title: dk().keyPrev,
        group: dk().groupDialog,
        bind: "pageup",
        run() {
          if (searchFocused()) return
          if (detailOpen() && focusPane() === "detail") {
            scrollDetailBy(-detailViewportHeight())
            return
          }
          const step = Math.max(1, layout().listHeight - 1)
          selectRow(clampedCursor() - step, detailOpen() && layout().mode !== "compact")
        },
      },
      {
        title: dk().keyNext,
        group: dk().groupDialog,
        bind: "pagedown",
        run() {
          if (searchFocused()) return
          if (detailOpen() && focusPane() === "detail") {
            scrollDetailBy(detailViewportHeight())
            return
          }
          const step = Math.max(1, layout().listHeight - 1)
          selectRow(clampedCursor() + step, detailOpen() && layout().mode !== "compact")
        },
      },
      {
        title: dk().keySelect,
        group: dk().groupDialog,
        bind: "return",
        run() {
          if (searchFocused()) {
            setSearchFocused(false)
            blurFocusedRenderable(props.context)
            return
          }
          if (selectedEntry() !== undefined) {
            setDetailOpen(true)
            setFocusPane("detail")
          }
        },
      },
      {
        title: dk().keyNextTab,
        group: dk().groupDialog,
        bind: "tab",
        run() {
          if (searchFocused()) {
            setSearchFocused(false)
            blurFocusedRenderable(props.context)
            return
          }
          if (!detailOpen()) {
            if (selectedEntry() !== undefined) {
              setDetailOpen(true)
              setFocusPane("detail")
            }
            return
          }
          if (focusPane() === "list") {
            setFocusPane("detail")
          } else {
            const tabs = availableTabs()
            const curIdx = tabs.indexOf(activeTab())
            if (curIdx >= 0 && curIdx < tabs.length - 1) {
              setActiveTab(tabs[curIdx + 1] ?? "overview")
              setDetailScroll(0)
            } else {
              setFocusPane("list")
            }
          }
        },
      },
      {
        title: t().toolbarDuration,
        group: dk().groupDialog,
        bind: "d",
        run() {
          if (searchFocused()) return
          setTimelineMode((m) => (m === "sequence" ? "duration" : "sequence"))
        },
      },
      {
        title: t().toolbarTurns,
        group: dk().groupDialog,
        bind: "t",
        run() {
          if (searchFocused()) return
          setCollapseTurns((v) => !v)
        },
      },
      {
        title: t().toolbarCalls,
        group: dk().groupDialog,
        bind: "c",
        run() {
          if (searchFocused()) return
          setCollapseCalls((v) => !v)
        },
      },
      {
        title: t().toolbarSubCalls,
        group: dk().groupDialog,
        bind: "s",
        run() {
          if (searchFocused()) return
          setCollapseSubCalls((v) => !v)
        },
      },
      {
        title: t().searchLabel,
        group: dk().groupDialog,
        bind: "/",
        run() {
          setSearchFocused(true)
        },
      },
      {
        title: t().refreshLabel,
        group: dk().groupDialog,
        bind: "r",
        run() {
          if (searchFocused()) return
          void doRefresh()
        },
      },
      {
        title: t().tabOverview,
        group: dk().groupDialog,
        bind: "1",
        run() {
          if (searchFocused() || !detailOpen()) return
          const tab = availableTabs()[0]
          if (tab !== undefined) {
            setActiveTab(tab)
            setDetailScroll(0)
          }
        },
      },
      {
        title: t().tabPreview,
        group: dk().groupDialog,
        bind: "2",
        run() {
          if (searchFocused() || !detailOpen()) return
          const tab = availableTabs()[1]
          if (tab !== undefined) {
            setActiveTab(tab)
            setDetailScroll(0)
          }
        },
      },
      {
        title: t().tabRaw,
        group: dk().groupDialog,
        bind: "3",
        run() {
          if (searchFocused() || !detailOpen()) return
          const tab = availableTabs()[2]
          if (tab !== undefined) {
            setActiveTab(tab)
            setDetailScroll(0)
          }
        },
      },
    ],
  }))

  const laneLabels = () => [t().laneInput, t().laneModel, t().laneTool] as const

  const renderDetailPane = () => {
    const entry = selectedEntry()
    if (entry === undefined) return null
    const tabs = availableTabs()
    const style = roleStyle(entry)
    const stepText =
      entry.turn === 0
        ? t().initialSystem
        : entry.step > 0
          ? t().turnStep(entry.turn, entry.step)
          : t().turnBadge(entry.turn)

    return (
      <box
        flexDirection="column"
        width={layout().detailWidth}
        height={layout().detailHeight}
        flexShrink={0}
        paddingLeft={1}
        paddingRight={1}
        onMouseUp={() => {
          setFocusPane("detail")
        }}
        onMouseScroll={wheelScrollHandler((delta) => {
          setFocusPane("detail")
          scrollDetailBy(delta)
        })}
      >
        {/* 详情顶栏：角色胶囊 + 轮次步骤 + 统一关闭按钮 */}
        <box flexDirection="row" justifyContent="space-between" height={1} width="100%" flexShrink={0}>
          <box flexDirection="row" gap={1}>
            <text fg={style.fg} bg={style.bg} wrapMode="none" selectable={false}>
              {` ${roleLabel(entry.kind, t())} `}
            </text>
            <text fg={PALETTE.mutedText} wrapMode="none" selectable={false}>
              {fitSingleLine(stepText, Math.max(10, layout().detailWidth - 18))}
            </text>
          </box>
          <CloseButton
            context={props.context}
            label={layout().mode === "compact" ? ` ${t().backLabel} ` : " × "}
            idleBg={PALETTE.panelBg}
            hoverBg={PALETTE.pills.error.bg}
            onPress={() => {
              setDetailOpen(false)
              setFocusPane("list")
            }}
          />
        </box>

        {/* 页签栏：全部复用 HoverButton，天生自带悬停高亮 */}
        <box flexDirection="row" gap={1} height={1} width="100%" flexShrink={0}>
          <For each={tabs}>
            {(tab) => (
              <HoverButton
                context={props.context}
                label={` ${tabLabel(tab, t())} `}
                active={activeTab() === tab}
                bold={activeTab() === tab}
                idleBg={PALETTE.panelBg}
                hoverBg={PALETTE.hoverBg}
                activeBg={PALETTE.accentBg}
                onPress={() => {
                  setActiveTab(tab)
                  setDetailScroll(0)
                  setFocusPane("detail")
                }}
              />
            )}
          </For>
        </box>

        <text fg={PALETTE.border} wrapMode="none" selectable={false}>
          {"─".repeat(Math.max(8, layout().detailWidth - 2))}
        </text>

        {/* 概述页签（支持鼠标滚轮与键盘滚动） */}
        <Show when={activeTab() === "overview"}>
          {(() => {
            const viewH = detailViewportHeight()
            const rows = overviewRows()
            const maxStart = Math.max(0, rows.length - viewH)
            const start = Math.min(detailScroll(), maxStart)
            const visibleRows = rows.slice(start, start + viewH)
            return (
              <>
                <box flexDirection="column" flexGrow={1} overflow="hidden">
                  <For each={visibleRows}>
                    {(row) =>
                      row.kind === "kv" ? (
                        <box flexDirection="row" justifyContent="space-between" height={1} flexShrink={0}>
                          <text fg={PALETTE.mutedText} wrapMode="none" selectable={false}>
                            {row.label}
                          </text>
                          <text fg={row.valueFg ?? PALETTE.bodyText} wrapMode="none" selectable={false}>
                            {row.value}
                          </text>
                        </box>
                      ) : (
                        <text
                          fg={
                            row.actionId !== undefined && hoveredOverviewAction() === row.actionId
                              ? PALETTE.accentHover
                              : row.fg
                          }
                          bg={
                            row.actionId !== undefined && hoveredOverviewAction() === row.actionId
                              ? PALETTE.hoverBg
                              : PALETTE.panelBg
                          }
                          height={1}
                          flexShrink={0}
                          wrapMode="none"
                          selectable={false}
                          {...(row.actionId !== undefined
                            ? {
                                onMouseOver: () => {
                                  setHoveredOverviewAction(row.actionId)
                                },
                                onMouseOut: () => {
                                  if (hoveredOverviewAction() === row.actionId) {
                                    setHoveredOverviewAction(undefined)
                                  }
                                },
                              }
                            : {})}
                          {...(row.onClick !== undefined
                            ? {
                                onMouseUp: (event: MouseEvent) => {
                                  event.stopPropagation()
                                  row.onClick?.()
                                },
                              }
                            : {})}
                        >
                          {row.text}
                        </text>
                      )
                    }
                  </For>
                </box>
                <box flexDirection="row" justifyContent="space-between" height={1} flexShrink={0}>
                  <text fg={PALETTE.dimText} wrapMode="none" selectable={false}>
                    {rows.length > viewH
                      ? t().lineRange(start + 1, Math.min(rows.length, start + viewH), rows.length)
                      : ""}
                  </text>
                  <text fg={PALETTE.dimText} wrapMode="none" selectable={false}>
                    {rows.length > viewH ? "滚轮 / ↑↓" : ""}
                  </text>
                </box>
              </>
            )
          })()}
        </Show>

        {/* 原文 / 预览 / 入参 / 结果 / 系统提示词 / 工具目录 滚动阅读器 */}
        <Show when={activeTab() !== "overview"}>
          <box flexDirection="column" flexGrow={1} overflow="hidden">
            <For each={detailLines().slice(detailScroll(), detailScroll() + detailViewportHeight())}>
              {(line) => (
                <text fg={PALETTE.bodyText} wrapMode="none" selectable={false}>
                  {line}
                </text>
              )}
            </For>
          </box>
          <box flexDirection="row" justifyContent="space-between" height={1} flexShrink={0}>
            <text fg={PALETTE.dimText} wrapMode="none" selectable={false}>
              {detailLines().length > 0
                ? t().lineRange(
                    detailScroll() + 1,
                    Math.min(detailLines().length, detailScroll() + detailViewportHeight()),
                    detailLines().length,
                  )
                : t().emptyContent}
            </text>
            <text fg={PALETTE.dimText} wrapMode="none" selectable={false}>
              滚轮 / ↑↓ / PgUp·PgDn
            </text>
          </box>
        </Show>
      </box>
    )
  }

  const renderListPane = () => {
    const showGutter = layout().showTurnGutter
    const showMetrics = layout().showListMetrics
    const gutterW = showGutter ? 8 : 0
    const metricW = showMetrics ? 14 : 0
    const pillW = 8
    const previewW = Math.max(12, layout().listWidth - gutterW - pillW - metricW - 4)
    const activeTurn = selectedEntry()?.turn

    return (
      <box
        flexDirection="column"
        width={layout().listWidth}
        height={layout().listHeight}
        flexShrink={0}
        overflow="hidden"
        onMouseUp={() => {
          setFocusPane("list")
        }}
        onMouseScroll={wheelScrollHandler(scrollListBy)}
      >
        <Show
          when={filtered().visible.length > 0}
          fallback={
            <box paddingLeft={1} paddingTop={1}>
              <text fg={PALETTE.mutedText} wrapMode="none" selectable={false}>
                {filtered().hasSearch ? props.copy.dialog.emptySearch : t().emptyTrace}
              </text>
            </box>
          }
        >
          <For each={visibleSlice().items}>
            {(entry, localIdx) => {
              const globalIdx = () => visibleSlice().start + localIdx()
              const isSelected = () => globalIdx() === clampedCursor()
              const isHovered = () => hoveredRowIdx() === globalIdx()
              const prevEntry = () => filtered().visible[globalIdx() - 1]
              const isTurnStart = () =>
                entry.turn > 0 && (prevEntry() === undefined || prevEntry()?.turn !== entry.turn)
              const style = roleStyle(entry)
              const turnText = () =>
                isTurnStart()
                  ? padToWidth(t().turnBadge(entry.turn), gutterW)
                  : entry.kind === "assistant"
                    ? padToWidth("  •", gutterW)
                    : " ".repeat(gutterW)
              const metricText = () => (showMetrics ? formatEntryMetric(entry) : "")
              const pillText = ` ${roleLabel(entry.kind, t())} `
              const pillSlotW = 8
              const pillLead = " ".repeat(Math.max(0, pillSlotW - displayWidth(pillText)))
              const subPrefix = entry.kind === "subtool" ? "└ " : ""
              const rowBg = () =>
                isSelected()
                  ? PALETTE.selectedRowBg
                  : isHovered()
                    ? PALETTE.hoverRowBg
                    : PALETTE.panelBg

              return (
                <box
                  flexDirection="row"
                  width="100%"
                  height={1}
                  flexShrink={0}
                  backgroundColor={rowBg()}
                  onMouseOver={() => {
                    setHoveredRowIdx(globalIdx())
                  }}
                  onMouseOut={() => {
                    if (hoveredRowIdx() === globalIdx()) setHoveredRowIdx(undefined)
                  }}
                  onMouseUp={(event: MouseEvent) => {
                    event.stopPropagation()
                    selectRow(globalIdx(), true)
                  }}
                >
                  <Show when={showGutter}>
                    <text
                      fg={
                        isTurnStart() && activeTurn === entry.turn
                          ? PALETTE.accent
                          : entry.kind === "assistant"
                            ? entry.isError === true
                              ? PALETTE.pills.error.bar
                              : PALETTE.dimText
                            : PALETTE.dimText
                      }
                      bg={isTurnStart() && activeTurn === entry.turn ? PALETTE.accentBg : rowBg()}
                      wrapMode="none"
                      selectable={false}
                    >
                      {turnText()}
                    </text>
                  </Show>
                  <text fg={PALETTE.bodyText} bg={rowBg()} wrapMode="none" selectable={false}>
                    {pillLead}
                  </text>
                  <text fg={style.fg} bg={style.bg} wrapMode="none" selectable={false}>
                    {pillText}
                  </text>
                  <text
                    flexGrow={1}
                    fg={isSelected() || isHovered() ? PALETTE.bodyText : PALETTE.mutedText}
                    bg={rowBg()}
                    wrapMode="none"
                    selectable={false}
                  >
                    {` ${subPrefix}${fitSingleLine(entry.preview || entry.title, Math.max(8, previewW - subPrefix.length))}`}
                  </text>
                  <Show when={showMetrics && metricText().length > 0}>
                    <text fg={isHovered() ? PALETTE.mutedText : PALETTE.dimText} bg={rowBg()} flexShrink={0} wrapMode="none" selectable={false}>
                      {` ${fitSingleLine(metricText(), metricW)}`}
                    </text>
                  </Show>
                </box>
              )
            }}
          </For>
        </Show>
      </box>
    )
  }

  const searchBoxWidth = () => Math.max(18, Math.min(34, Math.floor(innerWidth() * 0.28)))

  return (
    <box
      flexDirection="column"
      width={layout().dialogWidth}
      height={layout().dialogHeight}
      border
      borderStyle="rounded"
      borderColor={PALETTE.border}
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={PALETTE.panelBg}
      onMouseUp={(event: MouseEvent) => {
        event.stopPropagation()
      }}
    >
      {/* 顶栏：会话标题 · 轨迹 · 模型 + 统一关闭按钮 */}
      <box flexDirection="row" justifyContent="space-between" height={1} width="100%" flexShrink={0}>
        <box flexDirection="row" gap={2} flexShrink={1}>
          <text fg={PALETTE.bodyText} wrapMode="none" selectable={false}>
            <b>{fitSingleLine(traceData().title, Math.max(12, Math.floor(innerWidth() * 0.35)))}</b>
          </text>
          <text fg={PALETTE.accent} wrapMode="none" selectable={false}>
            <b>{t().title}</b>
          </text>
          <Show when={traceData().model !== undefined && innerWidth() >= 72}>
            <text fg={PALETTE.dimText} wrapMode="none" selectable={false}>
              {fitSingleLine(traceData().model ?? "", 32)}
            </text>
          </Show>
        </box>
        <CloseButton
          context={props.context}
          idleBg={PALETTE.panelBg}
          hoverBg={PALETTE.pills.error.bg}
          onPress={props.onClose}
        />
      </box>

      {/* 工具栏：统一 HoverButton + 统一 SearchBar (`▍ ⌕`) */}
      <box flexDirection="row" justifyContent="space-between" height={1} width="100%" flexShrink={0}>
        <box flexDirection="row" gap={1} flexShrink={1}>
          <HoverButton
            context={props.context}
            label={` ${timelineMode() === "duration" ? "[*]" : "[ ]"} ${t().toolbarDuration} `}
            active={timelineMode() === "duration"}
            idleBg={PALETTE.panelBg}
            hoverBg={PALETTE.hoverBg}
            activeBg={PALETTE.accentBg}
            onPress={() => {
              setTimelineMode((m) => (m === "sequence" ? "duration" : "sequence"))
            }}
          />
          <HoverButton
            context={props.context}
            label={` ${collapseTurns() ? "[+]" : "[-]"} ${t().toolbarTurns} `}
            active={collapseTurns()}
            idleBg={PALETTE.panelBg}
            hoverBg={PALETTE.hoverBg}
            activeBg={PALETTE.accentBg}
            onPress={() => {
              setCollapseTurns((v) => !v)
            }}
          />
          <HoverButton
            context={props.context}
            label={` ${collapseCalls() ? "[+]" : "[-]"} ${t().toolbarCalls} `}
            active={collapseCalls()}
            idleBg={PALETTE.panelBg}
            hoverBg={PALETTE.hoverBg}
            activeBg={PALETTE.accentBg}
            onPress={() => {
              setCollapseCalls((v) => !v)
            }}
          />
          <HoverButton
            context={props.context}
            label={` ${collapseSubCalls() ? "[+]" : "[-]"} ${t().toolbarSubCalls} `}
            active={collapseSubCalls()}
            idleBg={PALETTE.panelBg}
            hoverBg={PALETTE.hoverBg}
            activeBg={PALETTE.accentBg}
            onPress={() => {
              setCollapseSubCalls((v) => !v)
            }}
          />
          <Show when={props.onRefresh !== undefined && innerWidth() >= 84}>
            <HoverButton
              context={props.context}
              label={` [r] ${t().refreshLabel} `}
              active={refreshing()}
              idleBg={PALETTE.panelBg}
              hoverBg={PALETTE.hoverBg}
              activeBg={PALETTE.accentBg}
              onPress={() => {
                void doRefresh()
              }}
            />
          </Show>
        </box>

        <SearchBar
          context={props.context}
          width={searchBoxWidth()}
          value={searchQuery()}
          placeholder={t().searchPlaceholder}
          focused={searchFocused()}
          hoverBg={PALETTE.hoverBg}
          onRequestFocus={() => {
            setSearchFocused(true)
          }}
          onChange={(val) => {
            setSearchQuery(val)
            setCursor(0)
            setListOffset(0)
          }}
          {...(filtered().hasSearch
            ? {
                countText: `${String(filtered().visible.length)}/${String(traceData().entries.length)}`,
                countEmpty: filtered().visible.length === 0,
              }
            : {})}
        />
      </box>

      {/* 三泳道总览时间轴（输入 / 模型 / 工具） */}
      <box flexDirection="column" height={3} width="100%" flexShrink={0}>
        <For each={[0, 1, 2] as const}>
          {(laneIdx) => (
            <box flexDirection="row" height={1} width="100%" flexShrink={0}>
              <text fg={PALETTE.dimText} wrapMode="none" selectable={false}>
                {`${padToWidth(laneLabels()[laneIdx], 4)} │ `}
              </text>
              <For each={laneRuns()[laneIdx]}>
                {(run) => {
                  const isHovered = () =>
                    run.entryIndex !== undefined && hoveredLaneEntry() === run.entryIndex
                  return (
                    <text
                      fg={isHovered() ? PALETTE.accentHover : run.fg}
                      bg={isHovered() ? PALETTE.hoverBg : (run.bg ?? PALETTE.panelBg)}
                      wrapMode="none"
                      selectable={false}
                      {...(run.entryIndex !== undefined
                        ? {
                            onMouseOver: () => {
                              setHoveredLaneEntry(run.entryIndex)
                            },
                            onMouseOut: () => {
                              if (hoveredLaneEntry() === run.entryIndex) {
                                setHoveredLaneEntry(undefined)
                              }
                            },
                            onMouseUp: (event: MouseEvent) => {
                              event.stopPropagation()
                              if (run.entryIndex !== undefined) selectByEntryIndex(run.entryIndex)
                            },
                          }
                        : {})}
                    >
                      {run.text}
                    </text>
                  )
                }}
              </For>
            </box>
          )}
        </For>
      </box>

      <text fg={PALETTE.border} wrapMode="none" selectable={false}>
        {"─".repeat(innerWidth())}
      </text>

      {/* 响应式主体：宽屏左右分栏 / 中屏上下分栏 / 窄屏单栏切换 */}
      <Show when={layout().mode === "split"}>
        <box flexDirection="row" width="100%" height={layout().listHeight} flexShrink={0}>
          {renderListPane()}
          <Show when={detailOpen() && selectedEntry() !== undefined}>
            <box flexDirection="column" width={1} height={layout().listHeight} flexShrink={0}>
              <For each={Array.from({ length: layout().listHeight })}>
                {() => (
                  <text fg={PALETTE.border} wrapMode="none" selectable={false}>
                    │
                  </text>
                )}
              </For>
            </box>
            {renderDetailPane()}
          </Show>
        </box>
      </Show>

      <Show when={layout().mode === "stacked"}>
        <box flexDirection="column" width="100%" flexShrink={0}>
          {renderListPane()}
          <Show when={detailOpen() && selectedEntry() !== undefined}>
            <text fg={PALETTE.border} wrapMode="none" selectable={false}>
              {"─".repeat(innerWidth())}
            </text>
            {renderDetailPane()}
          </Show>
        </box>
      </Show>

      <Show when={layout().mode === "compact"}>
        <Show when={detailOpen() && selectedEntry() !== undefined} fallback={renderListPane()}>
          {renderDetailPane()}
        </Show>
      </Show>

      {/* 底栏快捷键与计数提示 */}
      <box flexDirection="row" justifyContent="space-between" height={1} width="100%" flexShrink={0}>
        <text fg={PALETTE.dimText} wrapMode="none" selectable={false}>
          {fitSingleLine(t().footerHint, Math.max(16, innerWidth() - 22))}
        </text>
        <text fg={PALETTE.dimText} wrapMode="none" selectable={false}>
          {`${String(filtered().visible.length)}/${String(traceData().entries.length)} · ${t().turnsCount(traceData().totalTurns)}`}
        </text>
      </box>
    </box>
  )
}

/**
 * 打开当前会话的上下文轨迹大弹窗（`/trace`）。
 * 优先挂载在 `app` slot 全屏浮层中以突破默认 dialog 尺寸上限；无 slot 的极简上下文自动回退 `dialog.show`。
 */
export async function openTraceDialog(args: {
  readonly context: Context
  readonly copy: () => Messages
  readonly loadTrace: () => Promise<ContextTraceData | undefined>
}): Promise<void> {
  const data = await args.loadTrace()
  if (data === undefined) {
    args.context.ui.toast.show({
      message: args.copy().trace.noSession,
      variant: "warning",
    })
    return
  }

  if (typeof args.context.ui.slot === "function") {
    return new Promise<void>((resolve) => {
      let settled = false
      const close = (): void => {
        if (settled) return
        settled = true
        setTimeout(() => {
          dispose()
          resolve()
        }, 0)
      }

      const dispose = args.context.ui.slot({
        append: "app",
        render: () => (
          <box
            position="absolute"
            top={0}
            left={0}
            width="100%"
            height="100%"
            zIndex={100}
            justifyContent="center"
            alignItems="center"
            backgroundColor={PALETTE.backdropBg}
            onMouseUp={close}
          >
            <TraceDialogView
              context={args.context}
              copy={args.copy()}
              data={data}
              onRefresh={args.loadTrace}
              onClose={close}
            />
          </box>
        ),
      })
    })
  }

  return new Promise<void>((resolve) => {
    let settled = false
    const close = (): void => {
      if (settled) return
      settled = true
      setTimeout(() => {
        args.context.ui.dialog.clear()
        resolve()
      }, 0)
    }

    args.context.ui.dialog.show(
      () => (
        <TraceDialogView
          context={args.context}
          copy={args.copy()}
          data={data}
          onRefresh={args.loadTrace}
          onClose={close}
        />
      ),
      () => {
        if (settled) return
        settled = true
        resolve()
      },
    )
    args.context.ui.dialog.set({ size: "xlarge", centered: true })
  })
}
