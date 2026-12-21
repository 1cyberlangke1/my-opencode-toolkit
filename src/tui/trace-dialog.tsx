/**
 * DeepSeek Harness 风格 TUI 上下文轨迹可视化弹窗（`/trace`）。
 *
 * 输入：TUI 上下文、国际化文案与 `ContextTraceData` 加载函数。
 * 输出：可交互、三档响应式（宽屏左右分栏 / 中屏上下分栏 / 窄屏单栏切换）、高度随内容自适应的大尺寸轨迹浮层弹窗。
 * 预期：
 *   - 复用 `trace-content.ts`、`trace-chrome.tsx`、`trace-panes.tsx` 与 `trace-opener.tsx` 分层装配；
 *   - 列表与详情区域均支持鼠标滚轮滚动与纯键盘导航，窗口化渲染零卡顿。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { MouseEvent } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"

import type { Messages } from "../i18n/index.ts"
import type { ContextTraceData, TraceEntry } from "../shared/rpc-trace.ts"
import { blurFocusedRenderable, pushModalKeymapMode } from "./settings/ui-primitives.tsx"
import { TraceFooter, TraceHeader, TraceSwimlaneBar, TraceToolbar } from "./trace-chrome.tsx"
import { buildDetailLines, buildOverviewRows } from "./trace-content.ts"
import {
  buildSwimlaneGrid,
  detailTabsForEntry,
  filterTraceEntries,
  resolveTraceLayout,
  type TraceDetailTabId,
  type TraceTimelineMode,
} from "./trace-model.ts"
import { TraceDetailPane, TraceListPane } from "./trace-panes.tsx"
import { compressLaneRuns, PALETTE, type OverviewActionId, type OverviewRow } from "./trace-theme.ts"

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

  const [hoveredLaneEntry, setHoveredLaneEntry] = createSignal<number | undefined>(undefined)
  const [hoveredRowIdx, setHoveredRowIdx] = createSignal<number | undefined>(undefined)
  const [hoveredOverviewAction, setHoveredOverviewAction] = createSignal<OverviewActionId | undefined>(undefined)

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

  const overviewRows = createMemo<readonly OverviewRow[]>(() => {
    const entry = selectedEntry()
    if (entry === undefined) return []
    return buildOverviewRows({
      entry,
      copy: t(),
      tabs: availableTabs(),
      contentWidth: Math.max(20, baseLayout().detailWidth - 4),
      thinkingExpanded: thinkingExpanded(),
      onOpenPreviewTab: (nextTab) => {
        setActiveTab(nextTab)
        setDetailScroll(0)
      },
      onToggleThinking: () => {
        setThinkingExpanded((v) => !v)
      },
    })
  })

  const detailLines = createMemo<readonly string[]>(() => {
    const entry = selectedEntry()
    if (entry === undefined) return []
    return buildDetailLines({
      entry,
      tab: activeTab(),
      copy: t(),
      tools: traceData().tools,
      contentWidth: Math.max(20, baseLayout().detailWidth - 4),
    })
  })

  const detailTotalLines = createMemo(() =>
    activeTab() === "overview" ? overviewRows().length : detailLines().length,
  )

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
    return { start, items: list.slice(start, start + h) }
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

  const selectTabAt = (idx: number): void => {
    if (searchFocused() || !detailOpen()) return
    const tab = availableTabs()[idx]
    if (tab !== undefined) {
      setActiveTab(tab)
      setDetailScroll(0)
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
          if (!searchFocused()) setTimelineMode((m) => (m === "sequence" ? "duration" : "sequence"))
        },
      },
      {
        title: t().toolbarTurns,
        group: dk().groupDialog,
        bind: "t",
        run() {
          if (!searchFocused()) setCollapseTurns((v) => !v)
        },
      },
      {
        title: t().toolbarCalls,
        group: dk().groupDialog,
        bind: "c",
        run() {
          if (!searchFocused()) setCollapseCalls((v) => !v)
        },
      },
      {
        title: t().toolbarSubCalls,
        group: dk().groupDialog,
        bind: "s",
        run() {
          if (!searchFocused()) setCollapseSubCalls((v) => !v)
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
          if (!searchFocused()) void doRefresh()
        },
      },
      { title: t().tabOverview, group: dk().groupDialog, bind: "1", run() { selectTabAt(0) } },
      { title: t().tabPreview, group: dk().groupDialog, bind: "2", run() { selectTabAt(1) } },
      { title: t().tabRaw, group: dk().groupDialog, bind: "3", run() { selectTabAt(2) } },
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
      onFocusDetail={() => { setFocusPane("detail") }}
      onCloseDetail={() => { setDetailOpen(false); setFocusPane("list") }}
      onSelectTab={(tab) => { setActiveTab(tab); setDetailScroll(0); setFocusPane("detail") }}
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
      onFocusList={() => { setFocusPane("list") }}
      onScrollListBy={scrollListBy}
      onHoverRow={setHoveredRowIdx}
      onSelectRow={(idx) => { selectRow(idx, true) }}
    />
  )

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
      onMouseUp={(event: MouseEvent) => { event.stopPropagation() }}
    >
      <TraceHeader
        context={props.context}
        title={traceData().title}
        traceTitle={t().title}
        model={traceData().model}
        innerWidth={innerWidth()}
        onClose={props.onClose}
      />

      <TraceToolbar
        context={props.context}
        copy={t()}
        innerWidth={innerWidth()}
        timelineMode={timelineMode()}
        collapseTurns={collapseTurns()}
        collapseCalls={collapseCalls()}
        collapseSubCalls={collapseSubCalls()}
        canRefresh={props.onRefresh !== undefined}
        refreshing={refreshing()}
        searchQuery={searchQuery()}
        searchFocused={searchFocused()}
        hasSearch={filtered().hasSearch}
        visibleCount={filtered().visible.length}
        totalCount={traceData().entries.length}
        onToggleTimelineMode={() => { setTimelineMode((m) => (m === "sequence" ? "duration" : "sequence")) }}
        onToggleTurns={() => { setCollapseTurns((v) => !v) }}
        onToggleCalls={() => { setCollapseCalls((v) => !v) }}
        onToggleSubCalls={() => { setCollapseSubCalls((v) => !v) }}
        onRefresh={() => { void doRefresh() }}
        onRequestSearchFocus={() => { setSearchFocused(true) }}
        onSearchChange={(val) => { setSearchQuery(val); setCursor(0); setListOffset(0) }}
      />

      <TraceSwimlaneBar
        laneLabels={laneLabels()}
        laneRuns={laneRuns()}
        hoveredEntry={hoveredLaneEntry()}
        onHoverEntry={setHoveredLaneEntry}
        onSelectEntry={selectByEntryIndex}
      />

      <text fg={PALETTE.border} wrapMode="none" selectable={false}>
        {"─".repeat(innerWidth())}
      </text>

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

      <TraceFooter
        footerHint={t().footerHint}
        innerWidth={innerWidth()}
        visibleCount={filtered().visible.length}
        totalCount={traceData().entries.length}
        turnsLabel={t().turnsCount(traceData().totalTurns)}
      />
    </box>
  )
}
