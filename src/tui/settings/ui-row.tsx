/**
 * 设置面板单行渲染器（标题行 / 说明行 / 可交互控件行）。
 *
 * 输入：TUI 上下文、行数据、索引、聚焦与悬浮访问器、最大列宽及交互回调。
 * 输出：单行 SolidJS 布局节点，含树形前缀、激活标记、悬停高亮与右侧 `SettingsRowControl`。
 * 预期：所有响应式读取（`idx()`、`focusedIndex()`、`hoveredRowId()`）均在 thunk 或 JSX 属性内执行。
 */

import type { Context } from "@opencode/plugin/tui/context"
import { Show } from "solid-js"

import { displayWidth, fitSingleLine } from "../../shared/display-width.ts"
import type { SettingsRow, StepperRow, TextRow } from "./kit-types.ts"
import { SettingsRowControl } from "./ui-controls.tsx"
import { isAddLabel, keyedHoverProps, treePrefix } from "./ui-primitives.tsx"

export function SettingsRowItem(props: {
  readonly context: Context
  readonly row: SettingsRow
  readonly idx: () => number
  readonly focusedIndex: () => number
  readonly hoveredRowId: () => string | undefined
  readonly setHoveredRowId: (id: string | undefined) => void
  readonly listWidth: () => number
  readonly hoveredSeg: () => string | undefined
  readonly setHoveredSeg: (key: string | undefined) => void
  readonly hoveredStep: () => string | undefined
  readonly setHoveredStep: (key: string | undefined) => void
  readonly onActivate: (index: number, row: SettingsRow) => void
  readonly onStartInlineEdit: (row: StepperRow | TextRow) => void
}) {
  const { row } = props
  const theme = () => props.context.theme

  if (row.kind === "header") {
    return (
      <box
        id={`settings-row-${row.id}`}
        paddingTop={props.idx() === 0 ? 0 : 1}
        paddingLeft={1}
        height={props.idx() === 0 ? 1 : 2}
      >
        <text fg={theme().text.muted} wrapMode="none" selectable={false}><b>{row.label}</b></text>
      </box>
    )
  }

  if (row.kind === "note") {
    return (
      <box id={`settings-row-${row.id}`} paddingLeft={row.indent === 1 ? 4 : 2}>
        <text fg={theme().text.muted} wrapMode="word" selectable={false}>{row.text}</text>
      </box>
    )
  }

  const active = () => props.idx() === props.focusedIndex()
  const hovered = () => props.hoveredRowId() === row.id
  const muted = row.dimmed === true
  const prefix = treePrefix(row)
  const isAdd = row.kind === "action" && isAddLabel(row.label)
  const prefixCols = 2 + displayWidth(prefix)
  const maxLabelCols = () => Math.max(6, props.listWidth() - prefixCols - 10)
  const renderedLabel = () => fitSingleLine(row.label, maxLabelCols())
  const maxValueCols = () => Math.max(0, props.listWidth() - prefixCols - displayWidth(renderedLabel()) - 4)
  const labelFg = () => {
    if (isAdd) return hovered() || active() ? theme().text.feedback.success.base : theme().text.feedback.info.base
    return muted ? theme().text.muted : theme().text.base
  }

  return (
    <box
      id={`settings-row-${row.id}`}
      flexDirection="row"
      justifyContent="space-between"
      width="100%"
      height={1}
      gap={2}
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={active() || hovered() ? theme().background.raised.high : theme().background.base}
      {...keyedHoverProps(row.id, props.hoveredRowId, props.setHoveredRowId)}
      onMouseUp={() => { props.onActivate(props.idx(), row) }}
    >
      <box flexDirection="row" gap={0} flexShrink={1}>
        <text
          fg={
            active()
              ? theme().text.feedback.success.base
              : hovered()
                ? theme().text.feedback.info.base
                : theme().text.muted
          }
          wrapMode="none"
          selectable={false}
        >
          {active() ? "▸ " : "  "}
        </text>
        <Show when={prefix.length > 0}>
          <text fg={theme().text.muted} wrapMode="none" selectable={false}>{prefix}</text>
        </Show>
        <text fg={labelFg()} wrapMode="none" selectable={false}>{renderedLabel()}</text>
      </box>
      <box flexDirection="row" gap={1} flexShrink={0}>
        <SettingsRowControl
          context={props.context}
          row={row}
          rowHovered={hovered}
          maxValueCols={maxValueCols()}
          hoveredSeg={props.hoveredSeg}
          setHoveredSeg={props.setHoveredSeg}
          hoveredStep={props.hoveredStep}
          setHoveredStep={props.setHoveredStep}
          onStartInlineEdit={props.onStartInlineEdit}
        />
      </box>
    </box>
  )
}
