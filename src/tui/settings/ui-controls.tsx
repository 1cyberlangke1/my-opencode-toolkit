/**
 * 设置面板行右侧控件渲染器。
 *
 * 输入：设置行数据、行悬浮状态 thunk、最大列宽及段/步进器悬浮回调。
 * 输出：对应行类型（toggle / segment / select / stepper / text / action）的 SolidJS 控件节点。
 * 预期：`rowHovered()`、`hoveredSeg()` 与 `hoveredStep()` 均只在 JSX 属性或 thunk 内读取，保持响应式更新。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { MouseEvent } from "@opentui/core"
import { For, Show } from "solid-js"

import { displayWidth, fitSingleLine } from "../../shared/display-width.ts"
import type { SettingsRow, StepperRow, TextRow } from "./kit-types.ts"
import { keyedHoverProps, StepperButton } from "./ui-primitives.tsx"

export function SettingsRowControl(props: {
  readonly context: Context
  readonly row: SettingsRow
  readonly rowHovered: () => boolean
  readonly maxValueCols: number
  readonly hoveredSeg: () => string | undefined
  readonly setHoveredSeg: (key: string | undefined) => void
  readonly hoveredStep: () => string | undefined
  readonly setHoveredStep: (key: string | undefined) => void
  readonly onStartInlineEdit: (row: StepperRow | TextRow) => void
}) {
  const { row } = props
  if (row.kind === "header" || row.kind === "note") return null
  const theme = () => props.context.theme
  const muted = row.dimmed === true
  const valueFg = () => (props.rowHovered() ? theme().text.feedback.info.base : muted ? theme().text.muted : theme().text.base)

  if (row.kind === "toggle") {
    const fg = () =>
      row.value
        ? muted ? theme().text.muted : theme().text.feedback.success.base
        : props.rowHovered() ? theme().text.base : theme().text.muted
    return <text fg={fg()} wrapMode="none" selectable={false}>{row.value ? "[●]" : "[○]"}</text>
  }

  if (row.kind === "segment") {
    return (
      <box flexDirection="row" gap={0} flexShrink={0}>
        <For each={row.options}>
          {(opt, idx) => {
            const selected = opt.value === row.value
            const segKey = `${row.id}:${opt.value}`
            const segHovered = () => props.hoveredSeg() === segKey
            return (
              <>
                <Show when={idx() > 0}>
                  <text fg={theme().text.muted} wrapMode="none" selectable={false}>{" │ "}</text>
                </Show>
                <text
                  fg={
                    segHovered()
                      ? theme().text.feedback.info.base
                      : selected && !muted
                        ? theme().text.base
                        : theme().text.muted
                  }
                  wrapMode="none"
                  selectable={false}
                  {...keyedHoverProps(segKey, props.hoveredSeg, props.setHoveredSeg)}
                  onMouseUp={(event: MouseEvent) => {
                    event.stopPropagation()
                    void row.onChange(opt.value)
                  }}
                >
                  {selected ? <b>{opt.label}</b> : opt.label}
                </text>
              </>
            )
          }}
        </For>
      </box>
    )
  }

  if (row.kind === "select") {
    return (
      <box flexDirection="row" gap={1} flexShrink={0}>
        <text fg={valueFg()} wrapMode="none" selectable={false}>
          {fitSingleLine(row.display, Math.max(1, props.maxValueCols - 2))}
        </text>
        <text
          fg={props.rowHovered() ? theme().text.feedback.info.base : theme().text.muted}
          wrapMode="none"
          selectable={false}
        >
          ▾
        </text>
      </box>
    )
  }

  if (row.kind === "stepper") {
    const hoverFor = (key: string) => (active: boolean) => {
      if (active) props.setHoveredStep(key)
      else if (props.hoveredStep() === key) props.setHoveredStep(undefined)
    }
    const btn = (suffix: string, label: string, onPress: () => void) => (
      <StepperButton
        label={label}
        hovered={props.hoveredStep() === `${row.id}:${suffix}`}
        muted={muted}
        context={props.context}
        onHover={hoverFor(`${row.id}:${suffix}`)}
        onPress={onPress}
      />
    )
    return (
      <box flexDirection="row" gap={1} flexShrink={0}>
        {btn("-", "◀", () => { void row.onStep(-1) })}
        {btn("val", row.display, () => { props.onStartInlineEdit(row) })}
        {btn("+", "▶", () => { void row.onStep(1) })}
        <Show when={row.preview !== undefined && props.maxValueCols > displayWidth(row.display) + 8}>
          <text fg={theme().text.muted} wrapMode="none" selectable={false}>
            {fitSingleLine(row.preview ?? "", Math.max(1, props.maxValueCols - displayWidth(row.display) - 8))}
          </text>
        </Show>
      </box>
    )
  }

  if (row.kind === "text") {
    return <text fg={valueFg()} wrapMode="none" selectable={false}>{fitSingleLine(row.display, props.maxValueCols)}</text>
  }

  const detail = () =>
    row.detail !== undefined ? fitSingleLine(row.detail, Math.max(1, props.maxValueCols - 2)) : undefined
  return (
    <box flexDirection="row" gap={1} flexShrink={0}>
      <Show when={detail() !== undefined}>
        <text
          fg={props.rowHovered() ? theme().text.base : theme().text.muted}
          wrapMode="none"
          selectable={false}
        >
          {detail()}
        </text>
      </Show>
      <text
        fg={props.rowHovered() ? theme().text.feedback.info.base : theme().text.muted}
        wrapMode="none"
        selectable={false}
      >
        ›
      </text>
    </box>
  )
}
