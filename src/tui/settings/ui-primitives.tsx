/**
 * 设置面板与全插件弹窗共用的基础 UI 原语与布局常量。
 *
 * 输入：TUI 上下文、文案覆写、按键声明、搜索状态或交互回调。
 * 输出：可复用的 `FocusTextarea`、`SearchBar`、`HoverButton`、`CloseButton`、`StepperButton`、
 *       `wheelScrollHandler`、`bindKeys`、`hoverProps` 与排版辅助函数。
 * 预期：
 *   - 全插件所有弹窗共用同一套 `▍ ⌕` 搜索框、自带悬停变色的按钮与滚轮处理器，防呆且风格统一；
 *   - 严格保持 SolidJS 响应式读取在 JSX 表达式或 thunk 内执行，不在组件顶层提前解包 signal。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { MouseEvent, TextareaRenderable } from "@opentui/core"
import { createSignal, onCleanup, onMount, Show, type JSX } from "solid-js"

import { resolveMessages } from "../../i18n/index.ts"
import { fitSingleLine } from "../../shared/display-width.ts"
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

export function keyedHoverProps<K>(
  key: K | (() => K),
  get: () => K | undefined,
  set: (value: K | undefined) => void,
) {
  const resolve = (): K => (typeof key === "function" ? (key as () => K)() : key)
  return {
    onMouseOver: () => { set(resolve()) },
    onMouseOut: () => { if (get() === resolve()) set(undefined) },
  }
}

/** 主动清掉底层会话输入框等残余焦点，防止光标穿透弹窗并截走 ↑/↓ 按键。 */
export function blurFocusedRenderable(context: Context): void {
  const renderer = context.renderer as unknown as {
    readonly currentFocusedRenderable?: { blur?: () => void } | null
  }
  renderer.currentFocusedRenderable?.blur?.()
}

/** 挂载至 `app` 槽位的全屏弹窗需显式推入 `modal` 输入模式，否则宿主的 `mode: "modal"` 快捷键层不会激活。 */
function pushModalKeymapMode(context: Context): (() => void) | undefined {
  const mode = (
    context.keymap as unknown as {
      readonly mode?: { readonly push?: (name: string) => () => void }
    }
  ).mode
  return typeof mode?.push === "function" ? mode.push("modal") : undefined
}

/** 推入 modal 键位层并在挂载后两次清掉底层残余焦点（卸载时清理定时器、弹出模式并恢复原焦点）。 */
export function installModalFocusTrap(context: Context, isInputFocused: () => boolean): void {
  const popModalMode = pushModalKeymapMode(context)
  const renderer = context.renderer as unknown as {
    readonly currentFocusedRenderable?: {
      readonly blur?: () => void
      readonly focus?: () => void
      readonly isDestroyed?: boolean
    } | null
  }
  const previousFocused = renderer.currentFocusedRenderable ?? undefined
  let blurTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => {
    if (blurTimer !== undefined) clearTimeout(blurTimer)
    popModalMode?.()
    if (previousFocused !== undefined && !previousFocused.isDestroyed) {
      previousFocused.focus?.()
    }
  })
  onMount(() => {
    blurFocusedRenderable(context)
    blurTimer = setTimeout(() => {
      blurTimer = undefined
      if (!isInputFocused()) blurFocusedRenderable(context)
    }, 10)
  })
}

/** 统一鼠标滚轮处理器：屏蔽非上下滚动并阻止冒泡，默认每次滚动 3 行。 */
export function wheelScrollHandler(onScroll: (delta: number) => void, step = 3) {
  return (event: MouseEvent): void => {
    const dir = event.scroll?.direction
    if (dir !== "up" && dir !== "down") return
    event.stopPropagation()
    onScroll(dir === "up" ? -step : step)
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
  let focusTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  onCleanup(() => {
    disposed = true
    if (focusTimer !== undefined) {
      clearTimeout(focusTimer)
      focusTimer = undefined
    }
  })
  const theme = () => props.context.theme
  return (
    <textarea
      ref={(node: TextareaRenderable) => {
        nodeRef = node
        props.refCb?.(node)
        if (focusTimer !== undefined) clearTimeout(focusTimer)
        focusTimer = setTimeout(() => {
          focusTimer = undefined
          if (!disposed && !node.isDestroyed) node.focus()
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

/**
 * 全插件统一搜索框（`▍ ⌕` + 高对比底条 + `FocusTextarea` + 可选右侧计数/附带控件）。
 * 默认始终聚焦输入；传入 `focused` + `onRequestFocus` 时支持点击或按 `/` 激活，自带悬停高亮。
 */
export function SearchBar(props: {
  readonly context: Context
  readonly value: string
  readonly placeholder: string
  readonly onChange: (text: string) => void
  readonly width?: number | "100%"
  readonly focused?: boolean
  readonly onRequestFocus?: () => void
  readonly countText?: string
  readonly countEmpty?: boolean
  readonly rightExtra?: JSX.Element
  readonly hoverBg?: Context["theme"]["background"]["base"] | string
}) {
  const [hovered, setHovered] = createSignal(false)
  const theme = () => props.context.theme
  const isEditing = () => props.focused !== false
  const iconActive = () => props.value.length > 0 || (props.focused === true) || hovered()
  const fallbackWidth = () => {
    if (typeof props.width === "number") {
      return Math.max(8, props.width - (props.countText !== undefined ? 12 : 6))
    }
    return 24
  }

  return (
    <box
      flexDirection="row"
      alignItems="center"
      width={props.width ?? "100%"}
      height={1}
      paddingRight={1}
      gap={1}
      flexShrink={0}
      backgroundColor={
        hovered() || props.focused === true
          ? (props.hoverBg ?? theme().background.raised.high)
          : theme().background.raised.high
      }
      {...hoverProps(setHovered)}
      onMouseUp={(event: MouseEvent) => {
        event.stopPropagation()
        props.onRequestFocus?.()
      }}
    >
      <text
        flexShrink={0}
        fg={iconActive() ? theme().text.feedback.info.base : theme().text.muted}
        wrapMode="none"
        selectable={false}
      >
        {"▍ ⌕"}
      </text>
      <box flexGrow={1} height={1}>
        <Show
          when={isEditing()}
          fallback={
            <text
              fg={props.value.length > 0 || hovered() ? theme().text.base : theme().text.muted}
              wrapMode="none"
              selectable={false}
            >
              {fitSingleLine(props.value.length > 0 ? props.value : props.placeholder, fallbackWidth())}
            </text>
          }
        >
          <FocusTextarea
            context={props.context}
            value={props.value}
            placeholder={props.placeholder}
            onChange={props.onChange}
          />
        </Show>
      </box>
      <Show when={props.rightExtra !== undefined}>{props.rightExtra}</Show>
      <Show when={props.countText !== undefined && props.countText.length > 0}>
        <text
          flexShrink={0}
          fg={props.countEmpty === true ? theme().text.feedback.warning.base : theme().text.muted}
          wrapMode="none"
          selectable={false}
        >
          {props.countText}
        </text>
      </Show>
    </box>
  )
}

/** 自带鼠标悬停变色的统一可交互按钮（防呆：使用即保证悬停有明确视觉反馈）。 */
export function HoverButton(props: {
  readonly context: Context
  readonly label: string
  readonly active?: boolean
  readonly bold?: boolean
  readonly tone?: "default" | "info" | "danger"
  readonly idleBg?: Context["theme"]["background"]["base"] | string
  readonly hoverBg?: Context["theme"]["background"]["base"] | string
  readonly activeBg?: Context["theme"]["background"]["base"] | string
  readonly onPress: () => void
}) {
  const [hovered, setHovered] = createSignal(false)
  const theme = () => props.context.theme
  const fg = () => {
    if (props.tone === "danger") {
      return hovered() || props.active === true ? theme().text.feedback.error.base : theme().text.muted
    }
    if (hovered()) return theme().text.feedback.info.base
    if (props.active === true) return theme().text.feedback.info.base
    return props.tone === "info" ? theme().text.feedback.info.base : theme().text.muted
  }
  const bg = () => {
    if (hovered()) return props.hoverBg ?? theme().background.raised.high
    if (props.active === true) return props.activeBg ?? theme().background.raised.high
    return props.idleBg ?? theme().background.base
  }
  return (
    <text
      fg={fg()}
      bg={bg()}
      flexShrink={0}
      wrapMode="none"
      selectable={false}
      {...hoverProps(setHovered)}
      onMouseUp={(event: MouseEvent) => {
        event.stopPropagation()
        props.onPress()
      }}
    >
      {props.bold === true ? <b>{props.label}</b> : props.label}
    </text>
  )
}

/** 统一关闭/返回按钮（悬停自动变红高亮）。 */
export function CloseButton(props: {
  readonly context: Context
  readonly label?: string
  readonly idleBg?: Context["theme"]["background"]["base"] | string
  readonly hoverBg?: Context["theme"]["background"]["base"] | string
  readonly onPress: () => void
}) {
  return (
    <HoverButton
      context={props.context}
      label={props.label ?? " esc "}
      tone="danger"
      {...(props.idleBg !== undefined ? { idleBg: props.idleBg } : {})}
      {...(props.hoverBg !== undefined ? { hoverBg: props.hoverBg } : {})}
      onPress={props.onPress}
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

function badgeColor(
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
        <CloseButton context={props.context} label="esc" onPress={props.onClose} />
      </box>
    </box>
  )
}

export function DialogEmptyRow(props: { readonly theme: () => Context["theme"]; readonly text: string }) {
  return (
    <box width="100%" height={1} paddingLeft={1} paddingRight={1} backgroundColor={props.theme().background.base}>
      <text fg={props.theme().text.muted} wrapMode="none" selectable={false}>{`  ${props.text}`}</text>
    </box>
  )
}

type ThemeColor = Context["theme"]["text"]["base"]
type DialogOptionRowProps<K> = {
  readonly theme: () => Context["theme"]; readonly active: () => boolean; readonly hovered: () => boolean
  readonly hoverKey: K | (() => K); readonly hoveredKey: () => K | undefined; readonly setHoveredKey: (v: K | undefined) => void
  readonly onPress: () => void; readonly title: string; readonly titleFg: () => ThemeColor
  readonly maxTitleCols?: (() => number) | undefined
  readonly detail?: string | undefined; readonly maxDetailCols?: (() => number) | undefined
  readonly prefix?: string | undefined; readonly prefixFg?: (() => ThemeColor) | undefined
}
export function DialogOptionRow<K>(props: DialogOptionRowProps<K>) {
  const highlighted = () => props.active() || props.hovered()
  const markerFg = () =>
    props.active() ? props.theme().text.feedback.success.base : props.hovered() ? props.theme().text.feedback.info.base : props.theme().text.muted
  return (
    <box
      flexDirection="row" justifyContent="space-between" width="100%" height={1} gap={2} paddingLeft={1} paddingRight={1}
      backgroundColor={highlighted() ? props.theme().background.raised.high : props.theme().background.base}
      {...keyedHoverProps(props.hoverKey, props.hoveredKey, props.setHoveredKey)}
      onMouseUp={props.onPress}
    >
      <box flexDirection="row" flexShrink={1}>
        <text fg={markerFg()} wrapMode="none" selectable={false}>{props.active() ? "▸ " : "  "}</text>
        <Show when={props.prefix !== undefined}><text fg={props.prefixFg?.() ?? props.theme().text.muted} wrapMode="none" selectable={false}>{props.prefix}</text></Show>
        <text fg={props.titleFg()} wrapMode="none" selectable={false}>
          {props.maxTitleCols !== undefined ? fitSingleLine(props.title, props.maxTitleCols()) : props.title}
        </text>
      </box>
      <Show when={props.detail !== undefined && props.detail.length > 0 && (props.maxDetailCols === undefined || props.maxDetailCols() > 0)}>
        <text fg={props.theme().text.muted} wrapMode="none" selectable={false}>{fitSingleLine(props.detail ?? "", props.maxDetailCols?.() ?? 24)}</text>
      </Show>
    </box>
  )
}
