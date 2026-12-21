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
import { fitSingleLine } from "../shared/display-width.ts"
import type { ContextTraceData, TraceEntry } from "../shared/rpc-trace.ts"
import {
  blurFocusedRenderable,
  CloseButton,
  HoverButton,
  pushModalKeymapMode,
  SearchBar,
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
  type TraceDetailTabId,
  type TraceTimelineMode,
} from "./trace-model.ts"
import { TraceDetailPane, TraceListPane } from "./trace-panes.tsx"
import {
  compressLaneRuns,
  type OverviewActionId,
  type OverviewRow,
  padToWidth,
  PALETTE,
  statusLabel,
} from "./trace-theme.ts"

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

  const renderDetailPane = () => (
    <TraceDetailPane
      context={props.context}
      copy={t()}
      layout={layout}
      entry={selectedEntry}
      availableTabs={availableTabs}
      activeTab={activeTab}
      detailScroll={detailScroll}
      detailViewportHeight={detailViewportHeight}
      overviewRows={overviewRows}
      detailLines={detailLines}
      hoveredOverviewAction={hoveredOverviewAction}
      onFocusDetail={() => {
        setFocusPane("detail")
      }}
      onCloseDetail={() => {
        setDetailOpen(false)
        setFocusPane("list")
      }}
      onSelectTab={(tab) => {
        setActiveTab(tab)
        setDetailScroll(0)
        setFocusPane("detail")
      }}
      onScrollDetailBy={scrollDetailBy}
      onHoverOverviewAction={setHoveredOverviewAction}
    />
  )

  const renderListPane = () => (
    <TraceListPane
      copy={props.copy}
      layout={layout}
      visibleEntries={() => filtered().visible}
      hasSearch={() => filtered().hasSearch}
      visibleSlice={visibleSlice}
      clampedCursor={clampedCursor}
      hoveredRowIdx={hoveredRowIdx}
      activeTurn={() => selectedEntry()?.turn}
      onFocusList={() => {
        setFocusPane("list")
      }}
      onScrollListBy={scrollListBy}
      onHoverRow={setHoveredRowIdx}
      onSelectRow={(idx) => {
        selectRow(idx, true)
      }}
    />
  )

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
