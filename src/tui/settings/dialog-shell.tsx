/**
 * 统一风格子弹窗的通用外壳、按钮、文案与生命周期封装。
 *
 * 输入：TUI 上下文、标题、宽度、底栏提示与渲染回调。
 * 输出：`DialogShell`、`DialogText`、`DialogButton`、`runUnifiedDialog` 与尺寸/居中辅助函数。
 * 预期：复用 `ui-primitives.tsx` 的 `hoverProps` 与 `bindKeys`，保持顶栏 `esc` 悬停变红与延迟关窗防闪退语义。
 */

import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, Show } from "solid-js"

import { resolveMessages } from "../../i18n/index.ts"
import { fitSingleLine } from "../../shared/display-width.ts"
import { bindKeys, CloseButton, hoverProps, type KeyCommandSpec } from "./ui-primitives.tsx"

let activeDialogLocale: string | undefined

/** 同步当前生效的插件语言（如 `settings().lang`），供统一弹窗与模态键位提示使用。 */
export function setActiveDialogLocale(locale: string | undefined): void {
  activeDialogLocale = locale
}

/** 读取当前生效的统一弹窗语言。 */
export function getActiveDialogLocale(): string | undefined {
  return activeDialogLocale
}

export function resolveDialogWidth(context: Context, maxWidth = 84): number {
  const raw = context.renderer.width
  const width = Number.isFinite(raw) && raw > 0 ? raw : maxWidth
  return Math.max(24, Math.min(maxWidth, width - (width < 50 ? 2 : 4)))
}

export function applyCompactCentered(context: Context): void {
  context.ui.dialog.set({ size: "medium", centered: true })
}

/**
 * 优先挂载到 `app` slot 全屏浮层、无 slot 时回退 `dialog.show` 的统一弹窗打开器。
 * 预期：统一延迟 `setTimeout(..., 0)` 关闭防闪退，返回在关闭时 resolve 的 Promise。
 */
export function openOverlayDialog(
  context: Context,
  render: (close: () => void, isSlot: boolean) => ReturnType<Parameters<Context["ui"]["dialog"]["show"]>[0]>,
  options?: { readonly dialogSize?: "medium" | "large" | "xlarge"; readonly centered?: boolean },
): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false
    let hostClosed = false
    let disposeSlot: (() => void) | undefined
    const close = (): void => {
      if (settled) return
      settled = true
      setTimeout(() => {
        if (disposeSlot !== undefined) {
          disposeSlot()
          disposeSlot = undefined
        } else if (!hostClosed) {
          context.ui.dialog.clear()
        }
        resolve()
      }, 0)
    }

    if (typeof context.ui.slot === "function") {
      disposeSlot = context.ui.slot({
        append: "app",
        render: () => render(close, true),
      })
      return
    }

    context.ui.dialog.show(
      () => render(close, false),
      () => {
        hostClosed = true
        if (settled) return
        settled = true
        resolve()
      },
    )
    if (options?.dialogSize !== undefined || options?.centered !== undefined) {
      context.ui.dialog.set({
        ...(options.dialogSize === undefined ? {} : { size: options.dialogSize }),
        ...(options.centered === undefined ? {} : { centered: options.centered }),
      })
    }
  })
}

export function DialogText(props: { readonly context: Context; readonly text: string; readonly muted?: boolean }) {
  const theme = () => props.context.theme
  return (
    <box paddingLeft={1} paddingRight={1}>
      <text fg={props.muted ? theme().text.muted : theme().text.base} wrapMode="word" selectable={false}>
        {props.text}
      </text>
    </box>
  )
}

function DialogHeader(props: {
  readonly context: Context
  readonly title: string
  readonly width: number
  readonly onClose: () => void
}) {
  const theme = () => props.context.theme
  return (
    <box
      flexDirection="row"
      justifyContent="space-between"
      width="100%"
      height={1}
      flexShrink={0}
      paddingLeft={1}
      paddingRight={1}
      gap={2}
    >
      <text fg={theme().text.base} wrapMode="none" selectable={false}>
        <b>{fitSingleLine(props.title, Math.max(12, props.width - 10))}</b>
      </text>
      <CloseButton context={props.context} label="esc" onPress={props.onClose} />
    </box>
  )
}

function DialogFooter(props: { readonly context: Context; readonly text: string }) {
  return (
    <box flexDirection="row" width="100%" flexShrink={0} minHeight={1} paddingLeft={1} paddingRight={1}>
      <text fg={props.context.theme.text.muted} wrapMode="word" selectable={false}>
        {props.text}
      </text>
    </box>
  )
}

export function DialogShell(props: {
  readonly context: Context
  readonly title: string
  readonly width: number
  readonly onClose: () => void
  readonly hint?: string
  readonly children: unknown
}) {
  return (
    <box flexDirection="column" gap={1} paddingLeft={1} paddingRight={1} paddingBottom={1} width="100%">
      <DialogHeader context={props.context} title={props.title} width={props.width} onClose={props.onClose} />
      {props.children as never}
      <Show when={props.hint !== undefined}>
        <DialogFooter context={props.context} text={props.hint ?? ""} />
      </Show>
    </box>
  )
}

export function runUnifiedDialog<T>(
  context: Context,
  shouldClear: (value: T) => boolean,
  render: (ctx: {
    readonly finish: (value: T) => void
    readonly bindModal: (entries: (copy: ReturnType<typeof resolveMessages>["dialog"]) => readonly KeyCommandSpec[]) => void
    readonly dk: () => ReturnType<typeof resolveMessages>["dialog"]
    readonly width: () => number
  }) => unknown,
  onExternalClose?: () => T,
  options?: { readonly dialogSize?: "medium" | "large" | "xlarge" },
): Promise<T> {
  const dialogSize = options?.dialogSize ?? "medium"
  const maxWidth = dialogSize === "medium" ? 58 : 84
  return new Promise((resolve) => {
    const [settled, setSettled] = createSignal(false)
    let hostClosed = false
    const finish = (value: T): void => {
      if (settled()) return
      setSettled(true)
      setTimeout(() => {
        if (!hostClosed && shouldClear(value)) context.ui.dialog.clear()
        resolve(value)
      }, 0)
    }
    const dk = () => resolveMessages(activeDialogLocale).dialog
    const width = () => resolveDialogWidth(context, maxWidth)
    const bindModal = (entries: (copy: ReturnType<typeof resolveMessages>["dialog"]) => readonly KeyCommandSpec[]) => {
      context.keymap.layer(() => {
        const copy = dk()
        return { mode: "modal", enabled: !settled(), priority: 30, commands: bindKeys(copy.groupDialog, entries(copy)) }
      })
    }
    context.ui.dialog.show(
      () =>
        render({ finish, bindModal, dk, width }) as ReturnType<
          Parameters<Context["ui"]["dialog"]["show"]>[0]
        >,
      () => {
        hostClosed = true
        if (settled()) return
        setSettled(true)
        resolve(onExternalClose !== undefined ? onExternalClose() : (undefined as T))
      },
    )
    if (dialogSize === "medium") applyCompactCentered(context)
    else context.ui.dialog.set({ size: dialogSize, centered: true })
  })
}

export function DialogButton(props: {
  readonly context: Context
  readonly label: string
  readonly active?: boolean
  readonly accent?: "danger" | "success" | "info"
  readonly mutedWhenIdle?: boolean
  readonly onPress: () => void
}) {
  const [hovered, setHovered] = createSignal(false)
  const theme = () => props.context.theme
  const activeOrHovered = () => props.active === true || hovered()
  const fg = () => {
    if (props.accent === "danger") return activeOrHovered() ? theme().text.feedback.error.base : theme().text.base
    if (props.accent === "success") return activeOrHovered() ? theme().text.feedback.success.base : theme().text.base
    if (hovered()) return theme().text.feedback.info.base
    return props.active === true || props.mutedWhenIdle !== true ? theme().text.base : theme().text.muted
  }
  return (
    <box
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={activeOrHovered() ? theme().background.raised.high : theme().background.base}
      {...hoverProps(setHovered)}
      onMouseUp={props.onPress}
    >
      <text fg={fg()} wrapMode="none" selectable={false}>
        {`[ ${props.label} ]`}
      </text>
    </box>
  )
}
