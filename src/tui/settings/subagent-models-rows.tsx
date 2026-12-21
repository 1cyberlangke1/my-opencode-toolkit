/**
 * 子代理模型白名单弹窗的行渲染组件（带思考强度徽章的模型行 + 展开后的思考强度子行）。
 *
 * 输入：TUI 上下文、文案、模型条目/变体行、选中状态、展开状态与交互回调。
 * 输出：与 `DialogOptionRow` 风格完全一致、支持鼠标悬浮变色与窄屏截断的单行组件。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { MouseEvent } from "@opentui/core"

import type { Messages } from "../../i18n/index.ts"
import type { ModelSelectionState, SubagentModelPickerItem } from "./subagent-models-helpers.ts"
import { displayWidth, fitSingleLine } from "./ui-kit.tsx"
import { DialogOptionRow, HoverButton, keyedHoverProps } from "./ui-primitives.tsx"

export function formatEffortBadge(
  copy: Messages,
  state: ModelSelectionState,
  total: number,
  expanded: boolean,
): string {
  const arrow = expanded ? "▾" : "▸"
  const text =
    state.status === "all"
      ? copy.menu.subagentModelGuardEffortAll(total)
      : state.status === "partial"
        ? copy.menu.subagentModelGuardEffortPartial(state.selectedVariants.length, total)
        : copy.menu.subagentModelGuardEffortNone(total)
  return `[${arrow} ${text}]`
}

export function ModelWithVariantsRow(props: {
  readonly context: Context
  readonly copy: Messages
  readonly item: SubagentModelPickerItem
  readonly state: () => ModelSelectionState
  readonly expanded: () => boolean
  readonly active: () => boolean
  readonly hovered: () => boolean
  readonly hoverKey: () => number
  readonly hoveredKey: () => number | undefined
  readonly setHoveredKey: (v: number | undefined) => void
  readonly width: () => number
  readonly onToggleModel: () => void
  readonly onToggleExpand: () => void
}) {
  const theme = () => props.context.theme
  const variants = () => props.item.variants ?? []
  const highlighted = () => props.active() || props.hovered()
  const rowBg = () => (highlighted() ? theme().background.raised.high : theme().background.base)
  const markerFg = () =>
    props.active()
      ? theme().text.feedback.success.base
      : props.hovered()
        ? theme().text.feedback.info.base
        : theme().text.muted
  const checkGlyph = () => {
    const status = props.state().status
    if (status === "all") return "[●] "
    if (status === "partial") return "[◐] "
    return "[○] "
  }
  const checkFg = () => {
    const status = props.state().status
    if (status === "all") return theme().text.feedback.success.base
    if (status === "partial") return theme().text.feedback.info.base
    return theme().text.muted
  }
  const titleFg = () => (props.item.unavailable === true ? theme().text.feedback.warning.base : theme().text.base)
  const badgeLabel = () => formatEffortBadge(props.copy, props.state(), variants().length, props.expanded())
  const maxTitleCols = () => Math.max(12, props.width() - 2 - displayWidth(badgeLabel()) - 10)

  return (
    <box
      flexDirection="row"
      justifyContent="space-between"
      width="100%"
      height={1}
      gap={2}
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={rowBg()}
      {...keyedHoverProps(props.hoverKey, props.hoveredKey, props.setHoveredKey)}
      onMouseUp={(event: MouseEvent) => {
        event.stopPropagation()
        props.onToggleModel()
      }}
    >
      <box flexDirection="row" flexShrink={1}>
        <text fg={markerFg()} wrapMode="none" selectable={false}>
          {props.active() ? "▸ " : "  "}
        </text>
        <text fg={checkFg()} wrapMode="none" selectable={false}>
          {checkGlyph()}
        </text>
        <text fg={titleFg()} wrapMode="none" selectable={false}>
          {fitSingleLine(props.item.ref, maxTitleCols())}
        </text>
      </box>
      <HoverButton
        context={props.context}
        label={badgeLabel()}
        active={props.expanded() || props.state().status === "partial"}
        tone={props.state().status === "partial" ? "info" : "default"}
        idleBg={rowBg()}
        hoverBg={theme().background.raised.high}
        activeBg={rowBg()}
        onPress={props.onToggleExpand}
      />
    </box>
  )
}

export function VariantOptionRow(props: {
  readonly theme: () => Context["theme"]
  readonly variant: string
  readonly isLast: boolean
  readonly checked: () => boolean
  readonly active: () => boolean
  readonly hovered: () => boolean
  readonly hoverKey: () => number
  readonly hoveredKey: () => number | undefined
  readonly setHoveredKey: (v: number | undefined) => void
  readonly onPress: () => void
}) {
  const branch = props.isLast ? "  └─ " : "  ├─ "
  const checkFg = () => (props.checked() ? props.theme().text.feedback.success.base : props.theme().text.muted)
  const titleFg = () => (props.checked() ? props.theme().text.base : props.theme().text.muted)
  return (
    <DialogOptionRow
      theme={props.theme}
      active={props.active}
      hovered={props.hovered}
      hoverKey={props.hoverKey}
      hoveredKey={props.hoveredKey}
      setHoveredKey={props.setHoveredKey}
      onPress={props.onPress}
      prefix={`${branch}${props.checked() ? "[●] " : "[○] "}`}
      prefixFg={checkFg}
      title={`#${props.variant}`}
      titleFg={titleFg}
    />
  )
}
