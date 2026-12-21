/**
 * `/trace` 弹窗的外框视图组件：顶栏、工具栏（含搜索框）、三泳道总览时间轴与底栏。
 *
 * 输入：TUI 上下文、国际化文案、只读响应式状态与操作回调。
 * 输出：纯展示型 SolidJS 子组件，供 `trace-dialog.tsx` 装配。
 * 预期：不持有状态机或键盘注册，所有交互通过回调透传给父级。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { MouseEvent } from "@opentui/core"
import { For, Show } from "solid-js"

import type { Messages } from "../i18n/index.ts"
import { fitSingleLine } from "../shared/display-width.ts"
import { CloseButton, HoverButton, SearchBar } from "./settings/ui-primitives.tsx"
import type { TraceTimelineMode } from "./trace-model.ts"
import { padToWidth, PALETTE, type SwimlaneRun } from "./trace-theme.ts"

export function TraceHeader(props: {
  readonly context: Context
  readonly title: string
  readonly traceTitle: string
  readonly model: string | undefined
  readonly innerWidth: number
  readonly onClose: () => void
}) {
  return (
    <box flexDirection="row" justifyContent="space-between" height={1} width="100%" flexShrink={0}>
      <box flexDirection="row" gap={2} flexShrink={1}>
        <text fg={PALETTE.bodyText} wrapMode="none" selectable={false}>
          <b>{fitSingleLine(props.title, Math.max(12, Math.floor(props.innerWidth * 0.35)))}</b>
        </text>
        <text fg={PALETTE.accent} wrapMode="none" selectable={false}>
          <b>{props.traceTitle}</b>
        </text>
        <Show when={props.model !== undefined && props.innerWidth >= 72}>
          <text fg={PALETTE.dimText} wrapMode="none" selectable={false}>
            {fitSingleLine(props.model ?? "", 32)}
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
  )
}

export function TraceToolbar(props: {
  readonly context: Context
  readonly copy: Messages["trace"]
  readonly innerWidth: number
  readonly timelineMode: TraceTimelineMode
  readonly collapseTurns: boolean
  readonly collapseCalls: boolean
  readonly collapseSubCalls: boolean
  readonly canRefresh: boolean
  readonly refreshing: boolean
  readonly searchQuery: string
  readonly searchFocused: boolean
  readonly hasSearch: boolean
  readonly visibleCount: number
  readonly totalCount: number
  readonly onToggleTimelineMode: () => void
  readonly onToggleTurns: () => void
  readonly onToggleCalls: () => void
  readonly onToggleSubCalls: () => void
  readonly onRefresh: () => void
  readonly onRequestSearchFocus: () => void
  readonly onSearchChange: (value: string) => void
}) {
  const searchBoxWidth = () => Math.max(18, Math.min(34, Math.floor(props.innerWidth * 0.28)))

  return (
    <box flexDirection="row" justifyContent="space-between" height={1} width="100%" flexShrink={0}>
      <box flexDirection="row" gap={1} flexShrink={1}>
        <HoverButton
          context={props.context}
          label={` ${props.timelineMode === "duration" ? "[*]" : "[ ]"} ${props.copy.toolbarDuration} `}
          active={props.timelineMode === "duration"}
          idleBg={PALETTE.panelBg}
          hoverBg={PALETTE.hoverBg}
          activeBg={PALETTE.accentBg}
          onPress={props.onToggleTimelineMode}
        />
        <HoverButton
          context={props.context}
          label={` ${props.collapseTurns ? "[+]" : "[-]"} ${props.copy.toolbarTurns} `}
          active={props.collapseTurns}
          idleBg={PALETTE.panelBg}
          hoverBg={PALETTE.hoverBg}
          activeBg={PALETTE.accentBg}
          onPress={props.onToggleTurns}
        />
        <HoverButton
          context={props.context}
          label={` ${props.collapseCalls ? "[+]" : "[-]"} ${props.copy.toolbarCalls} `}
          active={props.collapseCalls}
          idleBg={PALETTE.panelBg}
          hoverBg={PALETTE.hoverBg}
          activeBg={PALETTE.accentBg}
          onPress={props.onToggleCalls}
        />
        <HoverButton
          context={props.context}
          label={` ${props.collapseSubCalls ? "[+]" : "[-]"} ${props.copy.toolbarSubCalls} `}
          active={props.collapseSubCalls}
          idleBg={PALETTE.panelBg}
          hoverBg={PALETTE.hoverBg}
          activeBg={PALETTE.accentBg}
          onPress={props.onToggleSubCalls}
        />
        <Show when={props.canRefresh && props.innerWidth >= 84}>
          <HoverButton
            context={props.context}
            label={` [r] ${props.copy.refreshLabel} `}
            active={props.refreshing}
            idleBg={PALETTE.panelBg}
            hoverBg={PALETTE.hoverBg}
            activeBg={PALETTE.accentBg}
            onPress={props.onRefresh}
          />
        </Show>
      </box>

      <SearchBar
        context={props.context}
        width={searchBoxWidth()}
        value={props.searchQuery}
        placeholder={props.copy.searchPlaceholder}
        focused={props.searchFocused}
        hoverBg={PALETTE.hoverBg}
        onRequestFocus={props.onRequestSearchFocus}
        onChange={props.onSearchChange}
        {...(props.hasSearch
          ? {
              countText: `${String(props.visibleCount)}/${String(props.totalCount)}`,
              countEmpty: props.visibleCount === 0,
            }
          : {})}
      />
    </box>
  )
}

export function TraceSwimlaneBar(props: {
  readonly laneLabels: readonly [string, string, string]
  readonly laneRuns: readonly [readonly SwimlaneRun[], readonly SwimlaneRun[], readonly SwimlaneRun[]]
  readonly hoveredEntry: number | undefined
  readonly onHoverEntry: (entryIndex: number | undefined) => void
  readonly onSelectEntry: (entryIndex: number) => void
}) {
  return (
    <box flexDirection="column" height={3} width="100%" flexShrink={0}>
      <For each={[0, 1, 2] as const}>
        {(laneIdx) => (
          <box flexDirection="row" height={1} width="100%" flexShrink={0}>
            <text fg={PALETTE.dimText} wrapMode="none" selectable={false}>
              {`${padToWidth(props.laneLabels[laneIdx], 4)} │ `}
            </text>
            <For each={props.laneRuns[laneIdx]}>
              {(run) => {
                const isHovered = () =>
                  run.entryIndex !== undefined && props.hoveredEntry === run.entryIndex
                return (
                  <text
                    fg={isHovered() ? PALETTE.accentHover : run.fg}
                    bg={isHovered() ? PALETTE.hoverBg : (run.bg ?? PALETTE.panelBg)}
                    wrapMode="none"
                    selectable={false}
                    {...(run.entryIndex !== undefined
                      ? {
                          onMouseOver: () => {
                            props.onHoverEntry(run.entryIndex)
                          },
                          onMouseOut: () => {
                            if (props.hoveredEntry === run.entryIndex) {
                              props.onHoverEntry(undefined)
                            }
                          },
                          onMouseUp: (event: MouseEvent) => {
                            event.stopPropagation()
                            if (run.entryIndex !== undefined) props.onSelectEntry(run.entryIndex)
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
  )
}

export function TraceFooter(props: {
  readonly footerHint: string
  readonly innerWidth: number
  readonly visibleCount: number
  readonly totalCount: number
  readonly turnsLabel: string
}) {
  return (
    <box flexDirection="row" justifyContent="space-between" height={1} width="100%" flexShrink={0}>
      <text fg={PALETTE.dimText} wrapMode="none" selectable={false}>
        {fitSingleLine(props.footerHint, Math.max(16, props.innerWidth - 22))}
      </text>
      <text fg={PALETTE.dimText} wrapMode="none" selectable={false}>
        {`${String(props.visibleCount)}/${String(props.totalCount)} · ${props.turnsLabel}`}
      </text>
    </box>
  )
}
