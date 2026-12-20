/**
 * 设置面板与子弹窗共用的基础 UI 原语与布局常量。
 *
 * 输入：TUI 上下文、文案覆写、按键声明或悬浮回调。
 * 输出：可复用的 `FocusTextarea`、`StepperButton`、`bindKeys`、`hoverProps` 与排版辅助函数。
 * 预期：严格保持 SolidJS 响应式读取在 JSX 表达式或 thunk 内执行，不在组件顶层提前解包 signal。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { MouseEvent, TextareaRenderable } from "@opentui/core"
import { Show } from "solid-js"

import { resolveMessages } from "../../i18n/index.ts"
import type { HeaderUpdateBadge, SettingsRow } from "./kit-types.ts"

export const WIDE_BREAKPOINT = 72
export const NAV_WIDTH = 16
export const INLINE_CYCLE_LIMIT = 6

export type SettingsUiCopy = {
  readonly footerHint: string
  readonly footerHintEditing: string
  readonly footerHintPicker: string
  readonly searchPlaceholder: string
  readonly invalidInput: string
}

export function defaultUiCopy(): SettingsUiCopy {
  const menu = resolveMessages(undefined).menu
  return {
    footerHint: menu.footerHint,
    footerHintEditing: menu.footerHintEditing,
    footerHintPicker: menu.footerHintPicker,
    searchPlaceholder: menu.searchPlaceholder,
    invalidInput: menu.invalidInput,
  }
}

export type KeyCommandSpec = readonly [bind: string, title: string, run: () => void]

export function bindKeys(group: string, entries: readonly KeyCommandSpec[]) {
  return entries.map(([bind, title, run]) => ({ bind, title, group, run }))
}

export function hoverProps(setActive: (active: boolean) => void) {
  return {
    onMouseOver: () => { setActive(true) },
    onMouseOut: () => { setActive(false) },
  }
}

export function FocusTextarea(props: {
  readonly value: string
  readonly placeholder: string
  readonly context: Context
  readonly onChange: (text: string) => void
  readonly flexGrow?: number
  readonly refCb?: (node: TextareaRenderable) => void
}) {
  let nodeRef: TextareaRenderable | undefined
  const theme = () => props.context.theme
  return (
    <textarea
      ref={(node: TextareaRenderable) => {
        nodeRef = node
        props.refCb?.(node)
        setTimeout(() => {
          if (!node.isDestroyed) node.focus()
        }, 1)
      }}
      height={1}
      flexGrow={props.flexGrow ?? 1}
      wrapMode="none"
      initialValue={props.value}
      placeholder={props.placeholder}
      placeholderColor={theme().text.muted}
      textColor={theme().text.formfield.base}
      focusedTextColor={theme().text.formfield.base}
      cursorColor={theme().text.base}
      onContentChange={() => {
        props.onChange(nodeRef?.plainText ?? "")
      }}
    />
  )
}

export function StepperButton(props: {
  readonly label: string
  readonly hovered: boolean
  readonly muted: boolean
  readonly context: Context
  readonly onHover: (active: boolean) => void
  readonly onPress: () => void
}) {
  const theme = () => props.context.theme
  return (
    <text
      fg={props.hovered ? theme().text.feedback.info.base : props.muted ? theme().text.muted : theme().text.base}
      wrapMode="none"
      selectable={false}
      {...hoverProps(props.onHover)}
      onMouseUp={(event: MouseEvent) => {
        event.stopPropagation()
        props.onPress()
      }}
    >
      {props.label}
    </text>
  )
}

export function treePrefix(row: SettingsRow): string {
  if (row.kind === "header" || row.kind === "note" || row.indent !== 1) return ""
  return row.isLastChild === true ? "└─ " : "├─ "
}

export function isAddLabel(label: string): boolean {
  return label.startsWith("+") || label.startsWith("＋")
}

export function badgeColor(
  theme: Context["theme"],
  tone: HeaderUpdateBadge["tone"],
  hovered: boolean,
) {
  if (hovered) {
    return tone === "muted" ? theme.text.feedback.info.base : theme.text.base
  }
  if (tone === "warning") return theme.text.feedback.warning.base
  if (tone === "error") return theme.text.feedback.error.base
  return theme.text.muted
}

export function SettingsHeaderBar(props: {
  readonly context: Context
  readonly title: string
  readonly updateBadge?: (() => HeaderUpdateBadge | undefined) | undefined
  readonly badgeHovered: () => boolean
  readonly setBadgeHovered: (hovered: boolean) => void
  readonly escHovered: () => boolean
  readonly setEscHovered: (hovered: boolean) => void
  readonly onTriggerBadge: (badge: HeaderUpdateBadge) => void
  readonly onClose: () => void
}) {
  const theme = () => props.context.theme
  return (
    <box flexDirection="row" justifyContent="space-between" width="100%" gap={2}>
      <text fg={theme().text.base} wrapMode="none" flexShrink={1}><b>{props.title}</b></text>
      <box flexDirection="row" gap={2} flexShrink={0}>
        <Show when={props.updateBadge?.()}>
          {(badge) => (
            <box
              backgroundColor={props.badgeHovered() ? theme().background.raised.high : theme().background.base}
              {...hoverProps(props.setBadgeHovered)}
              onMouseUp={() => { props.onTriggerBadge(badge()) }}
            >
              <text fg={badgeColor(theme(), badge().tone, props.badgeHovered())} wrapMode="none" selectable={false}>
                {badge().label}
              </text>
            </box>
          )}
        </Show>
        <text
          fg={props.escHovered() ? theme().text.feedback.error.base : theme().text.muted}
          wrapMode="none"
          selectable={false}
          {...hoverProps(props.setEscHovered)}
          onMouseUp={props.onClose}
        >
          esc
        </text>
      </box>
    </box>
  )
}
