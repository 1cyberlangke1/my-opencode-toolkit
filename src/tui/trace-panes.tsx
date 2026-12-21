/**
 * `/trace` 轨迹弹窗的列表栏与详情阅读栏视图组件。
 *
 * 输入：TUI 上下文、国际化文案、布局尺寸、窗口化切片与交互回调。
 * 输出：可复用的 `TraceListPane` 与 `TraceDetailPane` SolidJS 组件。
 * 预期：纯视图渲染与事件透传，状态机、过滤计算与键盘路由留在 `trace-dialog.tsx`。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { MouseEvent } from "@opentui/core"
import { For, Show } from "solid-js"

import type { Messages } from "../i18n/index.ts"
import { displayWidth, fitSingleLine } from "../shared/display-width.ts"
import type { TraceEntry } from "../shared/rpc-trace.ts"
import { CloseButton, HoverButton, wheelScrollHandler } from "./settings/ui-primitives.tsx"
import type { TraceDetailTabId, TraceLayout } from "./trace-model.ts"
import {
  formatEntryMetric,
  type OverviewActionId,
  type OverviewRow,
  padToWidth,
  PALETTE,
  roleLabel,
  roleStyle,
  tabLabel,
} from "./trace-theme.ts"

export type TraceDetailPaneProps = {
  readonly context: Context
  readonly copy: Messages["trace"]
  readonly layout: () => TraceLayout
  readonly entry: () => TraceEntry | undefined
  readonly availableTabs: () => readonly TraceDetailTabId[]
  readonly activeTab: () => TraceDetailTabId
  readonly detailScroll: () => number
  readonly detailViewportHeight: () => number
  readonly overviewRows: () => readonly OverviewRow[]
  readonly detailLines: () => readonly string[]
  readonly hoveredOverviewAction: () => OverviewActionId | undefined
  readonly onFocusDetail: () => void
  readonly onCloseDetail: () => void
  readonly onSelectTab: (tab: TraceDetailTabId) => void
  readonly onScrollDetailBy: (delta: number) => void
  readonly onHoverOverviewAction: (id: OverviewActionId | undefined) => void
}

export function TraceDetailPane(props: TraceDetailPaneProps) {
  return (
    <Show when={props.entry()}>
      {(entryAccessor) => {
        const entry = () => entryAccessor()
        const style = () => roleStyle(entry())
        const stepText = () => {
          const e = entry()
          return e.turn === 0
            ? props.copy.initialSystem
            : e.step > 0
              ? props.copy.turnStep(e.turn, e.step)
              : props.copy.turnBadge(e.turn)
        }
        return (
          <box
            flexDirection="column"
            width={props.layout().detailWidth}
            height={props.layout().detailHeight}
            flexShrink={0}
            paddingLeft={1}
            paddingRight={1}
            onMouseUp={() => {
              props.onFocusDetail()
            }}
            onMouseScroll={wheelScrollHandler((delta) => {
              props.onFocusDetail()
              props.onScrollDetailBy(delta)
            })}
          >
            {/* 详情顶栏：角色胶囊 + 轮次步骤 + 统一关闭按钮 */}
            <box flexDirection="row" justifyContent="space-between" height={1} width="100%" flexShrink={0}>
              <box flexDirection="row" gap={1}>
                <text fg={style().fg} bg={style().bg} wrapMode="none" selectable={false}>
                  {` ${roleLabel(entry().kind, props.copy)} `}
                </text>
                <text fg={PALETTE.mutedText} wrapMode="none" selectable={false}>
                  {fitSingleLine(stepText(), Math.max(10, props.layout().detailWidth - 18))}
                </text>
              </box>
              <CloseButton
                context={props.context}
                label={props.layout().mode === "compact" ? ` ${props.copy.backLabel} ` : " × "}
                idleBg={PALETTE.panelBg}
                hoverBg={PALETTE.pills.error.bg}
                onPress={props.onCloseDetail}
              />
            </box>

            {/* 页签栏：全部复用 HoverButton，天生自带悬停高亮 */}
            <box flexDirection="row" gap={1} height={1} width="100%" flexShrink={0}>
              <For each={props.availableTabs()}>
                {(tab) => (
                  <HoverButton
                    context={props.context}
                    label={` ${tabLabel(tab, props.copy)} `}
                    active={props.activeTab() === tab}
                    bold={props.activeTab() === tab}
                    idleBg={PALETTE.panelBg}
                    hoverBg={PALETTE.hoverBg}
                    activeBg={PALETTE.accentBg}
                    onPress={() => {
                      props.onSelectTab(tab)
                    }}
                  />
                )}
              </For>
            </box>

            <text fg={PALETTE.border} wrapMode="none" selectable={false}>
              {"─".repeat(Math.max(8, props.layout().detailWidth - 2))}
            </text>

            {/* 概述页签（支持鼠标滚轮与键盘滚动） */}
            <Show when={props.activeTab() === "overview"}>
              {(() => {
                const viewH = props.detailViewportHeight()
                const rows = props.overviewRows()
                const maxStart = Math.max(0, rows.length - viewH)
                const start = Math.min(props.detailScroll(), maxStart)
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
                                row.actionId !== undefined &&
                                props.hoveredOverviewAction() === row.actionId
                                  ? PALETTE.accentHover
                                  : row.fg
                              }
                              bg={
                                row.actionId !== undefined &&
                                props.hoveredOverviewAction() === row.actionId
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
                                      props.onHoverOverviewAction(row.actionId)
                                    },
                                    onMouseOut: () => {
                                      if (props.hoveredOverviewAction() === row.actionId) {
                                        props.onHoverOverviewAction(undefined)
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
                          ? props.copy.lineRange(
                              start + 1,
                              Math.min(rows.length, start + viewH),
                              rows.length,
                            )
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
            <Show when={props.activeTab() !== "overview"}>
              <box flexDirection="column" flexGrow={1} overflow="hidden">
                <For
                  each={props
                    .detailLines()
                    .slice(props.detailScroll(), props.detailScroll() + props.detailViewportHeight())}
                >
                  {(line) => (
                    <text fg={PALETTE.bodyText} wrapMode="none" selectable={false}>
                      {line}
                    </text>
                  )}
                </For>
              </box>
              <box flexDirection="row" justifyContent="space-between" height={1} flexShrink={0}>
                <text fg={PALETTE.dimText} wrapMode="none" selectable={false}>
                  {props.detailLines().length > 0
                    ? props.copy.lineRange(
                        props.detailScroll() + 1,
                        Math.min(
                          props.detailLines().length,
                          props.detailScroll() + props.detailViewportHeight(),
                        ),
                        props.detailLines().length,
                      )
                    : props.copy.emptyContent}
                </text>
                <text fg={PALETTE.dimText} wrapMode="none" selectable={false}>
                  滚轮 / ↑↓ / PgUp·PgDn
                </text>
              </box>
            </Show>
          </box>
        )
      }}
    </Show>
  )
}

export type TraceListPaneProps = {
  readonly copy: Messages
  readonly layout: () => TraceLayout
  readonly visibleEntries: () => readonly TraceEntry[]
  readonly hasSearch: () => boolean
  readonly visibleSlice: () => { readonly start: number; readonly items: readonly TraceEntry[] }
  readonly clampedCursor: () => number
  readonly hoveredRowIdx: () => number | undefined
  readonly activeTurn: () => number | undefined
  readonly onFocusList: () => void
  readonly onScrollListBy: (delta: number) => void
  readonly onHoverRow: (idx: number | undefined) => void
  readonly onSelectRow: (idx: number) => void
}

export function TraceListPane(props: TraceListPaneProps) {
  const t = () => props.copy.trace
  const showGutter = () => props.layout().showTurnGutter
  const showMetrics = () => props.layout().showListMetrics
  const gutterW = () => (showGutter() ? 8 : 0)
  const metricW = () => (showMetrics() ? 14 : 0)
  const pillW = 8
  const previewW = () =>
    Math.max(12, props.layout().listWidth - gutterW() - pillW - metricW() - 4)

  return (
    <box
      flexDirection="column"
      width={props.layout().listWidth}
      height={props.layout().listHeight}
      flexShrink={0}
      overflow="hidden"
      onMouseUp={() => {
        props.onFocusList()
      }}
      onMouseScroll={wheelScrollHandler(props.onScrollListBy)}
    >
      <Show
        when={props.visibleEntries().length > 0}
        fallback={
          <box paddingLeft={1} paddingTop={1}>
            <text fg={PALETTE.mutedText} wrapMode="none" selectable={false}>
              {props.hasSearch() ? props.copy.dialog.emptySearch : t().emptyTrace}
            </text>
          </box>
        }
      >
        <For each={props.visibleSlice().items}>
          {(entry, localIdx) => {
            const globalIdx = () => props.visibleSlice().start + localIdx()
            const isSelected = () => globalIdx() === props.clampedCursor()
            const isHovered = () => props.hoveredRowIdx() === globalIdx()
            const prevEntry = () => props.visibleEntries()[globalIdx() - 1]
            const isTurnStart = () =>
              entry.turn > 0 && (prevEntry() === undefined || prevEntry()?.turn !== entry.turn)
            const style = roleStyle(entry)
            const turnText = () =>
              isTurnStart()
                ? padToWidth(t().turnBadge(entry.turn), gutterW())
                : entry.kind === "assistant"
                  ? padToWidth("  •", gutterW())
                  : " ".repeat(gutterW())
            const metricText = () => (showMetrics() ? formatEntryMetric(entry) : "")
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
                  props.onHoverRow(globalIdx())
                }}
                onMouseOut={() => {
                  if (props.hoveredRowIdx() === globalIdx()) props.onHoverRow(undefined)
                }}
                onMouseUp={(event: MouseEvent) => {
                  event.stopPropagation()
                  props.onSelectRow(globalIdx())
                }}
              >
                <Show when={showGutter()}>
                  <text
                    fg={
                      isTurnStart() && props.activeTurn() === entry.turn
                        ? PALETTE.accent
                        : entry.kind === "assistant"
                          ? entry.isError === true
                            ? PALETTE.pills.error.bar
                            : PALETTE.dimText
                          : PALETTE.dimText
                    }
                    bg={isTurnStart() && props.activeTurn() === entry.turn ? PALETTE.accentBg : rowBg()}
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
                  {` ${subPrefix}${fitSingleLine(entry.preview || entry.title, Math.max(8, previewW() - subPrefix.length))}`}
                </text>
                <Show when={showMetrics() && metricText().length > 0}>
                  <text
                    fg={isHovered() ? PALETTE.mutedText : PALETTE.dimText}
                    bg={rowBg()}
                    flexShrink={0}
                    wrapMode="none"
                    selectable={false}
                  >
                    {` ${fitSingleLine(metricText(), metricW())}`}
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
