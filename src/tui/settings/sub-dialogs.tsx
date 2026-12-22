/**
 * 与 `SettingsPanel` 同源的统一风格子弹窗组件库。
 *
 * 输入：TUI 上下文、标题、选项/输入框/确认文案与本地化底栏提示。
 * 输出：Promise 化的 `showUnifiedSelect`、`showUnifiedPrompt`、`showUnifiedConfirm`、`showUnifiedAlert` 与进度框句柄。
 * 预期：全插件所有二级交互共用同一套顶栏 `esc` 悬停变红、行高亮、单行截断与单次 `onMouseUp` 防闪退交互，不再混用原生旧弹窗。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { TextareaRenderable } from "@opentui/core"
import { createMemo, createSignal, For, Show } from "solid-js"

import {
  applyCompactCentered,
  DialogButton,
  DialogShell,
  DialogText,
  resolveDialogWidth,
  runUnifiedDialog,
} from "./dialog-shell.tsx"
import { displayWidth, FocusTextarea } from "./ui-kit.tsx"
import { DialogEmptyRow, DialogOptionRow, SearchBar } from "./ui-primitives.tsx"

export type UnifiedSelectOption<V extends string = string> = {
  readonly title: string
  readonly value: V
  readonly detail?: string
  readonly description?: string
  readonly tone?: "default" | "add" | "danger"
}

type UnifiedSelectOptions<V extends string = string> = {
  readonly title: string
  readonly options: readonly UnifiedSelectOption<V>[]
  readonly current?: V
  readonly description?: string
  readonly emptyText?: string
  readonly hint?: string
  readonly placeholder?: string
}

type UnifiedPromptOptions = {
  readonly title: string
  readonly value?: string
  readonly placeholder?: string
  readonly description?: string
  readonly hint?: string
}

type UnifiedConfirmOptions = {
  readonly title: string
  readonly message: string
  readonly confirmLabel?: string
  readonly cancelLabel?: string
  readonly danger?: boolean
  readonly hint?: string
}

type UnifiedAlertOptions = {
  readonly title: string
  readonly message: string
  readonly okLabel?: string
  readonly hint?: string
}

type UnifiedProgressHandle = {
  readonly update: (line: string, ratio?: number) => void
  readonly close: () => void
}

/** 统一风格选择弹窗：支持键盘上下回车、Esc 取消、鼠标悬停高亮与单击直选。 */
export function showUnifiedSelect<V extends string>(
  context: Context,
  options: UnifiedSelectOptions<V>,
): Promise<V | undefined> {
  const initialIndex = Math.max(
    0,
    options.current !== undefined
      ? options.options.findIndex((item) => item.value === options.current)
      : 0,
  )
  const searchable = options.placeholder !== undefined

  return runUnifiedDialog<V | undefined>(
    context,
    (value) => value === undefined,
    ({ finish, bindModal, dk, width }) => {
      const [cursor, setCursor] = createSignal(initialIndex)
      const [hoveredIdx, setHoveredIdx] = createSignal<number | undefined>(undefined)
      const [query, setQuery] = createSignal("")
      const theme = () => context.theme

      const filtered = createMemo(() => {
        const needle = query().trim().toLowerCase()
        if (!searchable || needle.length === 0) return options.options
        return options.options.filter(
          (item) =>
            item.title.toLowerCase().includes(needle) ||
            (item.detail?.toLowerCase().includes(needle) ?? false) ||
            (item.description?.toLowerCase().includes(needle) ?? false),
        )
      })

      const moveUp = () => setCursor((idx) => Math.max(0, idx - 1))
      const moveDown = () =>
        setCursor((idx) => Math.min(Math.max(0, filtered().length - 1), idx + 1))

      bindModal((copy) => [
        ["up", copy.keyUp, moveUp],
        ...(searchable ? [] : ([["k", copy.keyUp, moveUp]] as const)),
        ["down", copy.keyDown, moveDown],
        ...(searchable ? [] : ([["j", copy.keyDown, moveDown]] as const)),
        [
          "enter",
          copy.keySelect,
          () => {
            const item = filtered()[cursor()]
            if (item !== undefined) finish(item.value)
          },
        ],
        ["escape", copy.keyClose, () => { finish(undefined); }],
      ])

      const listHeight = () => {
        const rawH = context.renderer.height
        const safeH = Number.isFinite(rawH) && rawH > 0 ? rawH : 24
        return Math.max(
          1,
          Math.min(
            Math.max(1, filtered().length),
            Math.max(4, safeH - (searchable ? 12 : 10)),
          ),
        )
      }
      return (
        <DialogShell
          context={context}
          title={options.title}
          width={width()}
          onClose={() => { finish(undefined); }}
          hint={options.hint ?? dk().selectHint}
        >
          <Show when={options.description !== undefined && options.description.length > 0}>
            <DialogText context={context} text={options.description ?? ""} muted />
          </Show>
          <Show when={searchable}>
            <SearchBar
              context={context}
              value={query()}
              placeholder={options.placeholder ?? ""}
              onChange={(text) => {
                setQuery(text)
                setCursor(0)
              }}
              countText={`${String(filtered().length)}/${String(options.options.length)}`}
              countEmpty={filtered().length === 0}
            />
          </Show>
          <scrollbox height={listHeight()} width="100%" flexShrink={1}>
            <Show
              when={filtered().length > 0}
              fallback={<DialogEmptyRow theme={theme} text={options.emptyText ?? dk().emptySearch} />}
            >
              <For each={filtered()}>
                {(item, idx) => {
                  const active = () => idx() === cursor()
                  const hovered = () => hoveredIdx() === idx()
                  const highlighted = () => active() || hovered()
                  const isAdd = item.tone === "add" || item.title.trimStart().startsWith("+")
                  const isDanger = item.tone === "danger"
                  const hasDetail = item.detail !== undefined && item.detail.length > 0
                  const innerWidth = () => Math.max(8, width() - 6)
                  const reservedDetailCols = () =>
                    hasDetail ? Math.min(Math.max(8, displayWidth(item.detail ?? "")), Math.floor(innerWidth() * 0.4)) : 0
                  const maxTitleCols = () => Math.max(8, innerWidth() - (hasDetail ? reservedDetailCols() + 2 : 0))
                  const maxDetailCols = () => {
                    if (!hasDetail) return 0
                    const titleUsed = Math.min(displayWidth(item.title), maxTitleCols())
                    return Math.max(0, innerWidth() - titleUsed - 2)
                  }
                  const titleFg = () => {
                    if (isDanger) return highlighted() ? theme().text.feedback.error.base : theme().text.feedback.warning.base
                    if (isAdd) return highlighted() ? theme().text.feedback.success.base : theme().text.feedback.info.base
                    return theme().text.base
                  }
                  return (
                    <DialogOptionRow
                      theme={theme}
                      active={active}
                      hovered={hovered}
                      hoverKey={idx}
                      hoveredKey={hoveredIdx}
                      setHoveredKey={setHoveredIdx}
                      onPress={() => {
                        setCursor(idx())
                        finish(item.value)
                      }}
                      title={item.title}
                      titleFg={titleFg}
                      maxTitleCols={maxTitleCols}
                      detail={item.detail}
                      maxDetailCols={maxDetailCols}
                    />
                  )
                }}
              </For>
            </Show>
          </scrollbox>
        </DialogShell>
      )
    },
  )
}

/** 统一风格文本输入弹窗：内联 textarea + Enter 保存 / Esc 取消。 */
export function showUnifiedPrompt(
  context: Context,
  options: UnifiedPromptOptions,
): Promise<string | undefined> {
  return runUnifiedDialog<string | undefined>(
    context,
    (value) => value === undefined,
    ({ finish, bindModal, dk, width }) => {
      const [textValue, setTextValue] = createSignal(options.value ?? "")
      let inputRef: TextareaRenderable | undefined

      bindModal((copy) => [
        ["enter", copy.keyCommit, () => { finish(inputRef !== undefined && !inputRef.isDestroyed ? inputRef.plainText : textValue()) }],
        ["escape", copy.keyCancelEdit, () => { finish(undefined) }],
      ])

      return (
        <DialogShell
          context={context}
          title={options.title}
          width={width()}
          onClose={() => { finish(undefined) }}
          hint={options.hint ?? dk().promptHint}
        >
          <Show when={options.description !== undefined && options.description.length > 0}>
            <DialogText context={context} text={options.description ?? ""} muted />
          </Show>
          <box
            flexDirection="row"
            width="100%"
            height={1}
            paddingLeft={1}
            paddingRight={1}
            backgroundColor={context.theme.background.raised.high}
          >
            <FocusTextarea
              context={context}
              value={textValue()}
              placeholder={options.placeholder ?? ""}
              refCb={(node) => { inputRef = node }}
              onChange={setTextValue}
            />
          </box>
        </DialogShell>
      )
    },
  )
}

/** 统一风格确认弹窗：支持左右切换、回车确认、Esc 取消与按钮悬浮变色。 */
export function showUnifiedConfirm(
  context: Context,
  options: UnifiedConfirmOptions,
): Promise<boolean> {
  return runUnifiedDialog<boolean>(
    context,
    (value) => !value,
    ({ finish, bindModal, dk, width }) => {
      const [selected, setSelected] = createSignal<"confirm" | "cancel">("cancel")

      bindModal((copy) => [
        ["left", copy.keyPrev, () => setSelected("confirm")],
        ["right", copy.keyNext, () => setSelected("cancel")],
        ["tab", copy.keyToggle, () => setSelected((cur) => (cur === "confirm" ? "cancel" : "confirm"))],
        ["enter", copy.keyConfirm, () => { finish(selected() === "confirm") }],
        ["escape", copy.keyCancelEdit, () => { finish(false) }],
      ])

      const dialogCopy = dk()
      return (
        <DialogShell
          context={context}
          title={options.title}
          width={width()}
          onClose={() => { finish(false) }}
          hint={options.hint ?? dialogCopy.confirmHint}
        >
          <DialogText context={context} text={options.message} />
          <box flexDirection="row" gap={2} paddingLeft={1}>
            <DialogButton
              context={context}
              label={options.confirmLabel ?? dialogCopy.ok}
              active={selected() === "confirm"}
              accent={options.danger === true ? "danger" : "success"}
              onPress={() => { finish(true) }}
            />
            <DialogButton
              context={context}
              label={options.cancelLabel ?? dialogCopy.cancel}
              active={selected() === "cancel"}
              mutedWhenIdle
              onPress={() => { finish(false) }}
            />
          </box>
        </DialogShell>
      )
    },
    () => false,
  )
}

/** 统一风格提示框：显示单条消息与可悬浮确认按钮。 */
export function showUnifiedAlert(
  context: Context,
  options: UnifiedAlertOptions,
): Promise<void> {
  return runUnifiedDialog<undefined>(
    context,
    () => true,
    ({ finish, bindModal, dk, width }) => {
      bindModal((copy) => [
        ["enter", copy.ok, () => { finish(undefined) }],
        ["escape", copy.keyClose, () => { finish(undefined) }],
      ])

      const dialogCopy = dk()
      return (
        <DialogShell
          context={context}
          title={options.title}
          width={width()}
          onClose={() => { finish(undefined) }}
          hint={options.hint ?? dialogCopy.alertHint}
        >
          <DialogText context={context} text={options.message} />
          <box flexDirection="row" paddingLeft={1}>
            <DialogButton context={context} label={options.okLabel ?? dialogCopy.ok} onPress={() => { finish(undefined) }} />
          </box>
        </DialogShell>
      )
    },
  ).then(() => undefined)
}

const PROGRESS_PARTIAL_BLOCKS = [" ", "▏", "▎", "▍", "▌", "▋", "▊", "▉"] as const

/** 按 1/8 格亚字符精度拼出已填充段与剩余段，保证进度条平滑推进。 */
function formatProgressBar(ratio: number, cells: number): { readonly filled: string; readonly rest: string; readonly pct: string } {
  const clamped = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0
  const total = Math.max(8, cells)
  const exact = clamped * total
  const full = Math.floor(exact)
  const partialIdx = Math.floor((exact - full) * 8)
  const hasPartial = full < total && partialIdx > 0
  const filled = `${"█".repeat(full)}${hasPartial ? (PROGRESS_PARTIAL_BLOCKS[partialIdx] ?? "") : ""}`
  const restCount = Math.max(0, total - full - (hasPartial ? 1 : 0))
  const rest = "░".repeat(restCount)
  const pct = `${Math.round(clamped * 100).toString().padStart(3, " ")}%`
  return { filled, rest, pct }
}

/** 统一风格原地刷新进度框（可选带实时进度条与百分比）。 */
export function showUnifiedProgress(
  context: Context,
  title: string,
  initial: string,
  initialRatio?: number,
): UnifiedProgressHandle {
  const [message, setMessage] = createSignal(initial)
  const [ratio, setRatio] = createSignal<number | undefined>(initialRatio)
  let closed = false
  const markClosed = () => { closed = true }
  const clearIfOpen = () => {
    if (closed) return
    closed = true
    context.ui.dialog.clear()
  }
  context.ui.dialog.show(() => {
    const width = () => resolveDialogWidth(context, 58)
    const barCells = () => Math.max(12, Math.min(36, width() - 12))
    const bar = () => {
      const current = ratio()
      return current === undefined ? undefined : formatProgressBar(current, barCells())
    }
    return (
      <DialogShell context={context} title={title} width={width()} onClose={clearIfOpen}>
        <DialogText context={context} text={message()} muted />
        <Show when={bar()}>
          {(parts) => (
            <box flexDirection="row" gap={1} paddingLeft={1} paddingRight={1}>
              <text wrapMode="none" selectable={false}>
                <span style={{ fg: context.theme.text.feedback.info.base }}>{parts().filled}</span>
                <span style={{ fg: context.theme.text.muted }}>{parts().rest}</span>
              </text>
              <text fg={context.theme.text.base} wrapMode="none" selectable={false}>
                {parts().pct}
              </text>
            </box>
          )}
        </Show>
      </DialogShell>
    )
  }, markClosed)
  applyCompactCentered(context)
  return {
    update: (line: string, nextRatio?: number) => {
      if (closed) return
      setMessage(line)
      if (nextRatio !== undefined) setRatio(nextRatio)
    },
    close: clearIfOpen,
  }
}
