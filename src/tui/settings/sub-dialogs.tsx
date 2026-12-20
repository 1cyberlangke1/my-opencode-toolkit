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

import { resolveMessages } from "../../i18n/index.ts"
import { bindKeys, displayWidth, fitSingleLine, FocusTextarea } from "./ui-kit.tsx"

export type UnifiedSelectOption<V extends string = string> = {
  readonly title: string
  readonly value: V
  readonly detail?: string
  readonly description?: string
  readonly tone?: "default" | "add" | "danger"
}

export type UnifiedSelectOptions<V extends string = string> = {
  readonly title: string
  readonly options: readonly UnifiedSelectOption<V>[]
  readonly current?: V
  readonly description?: string
  readonly emptyText?: string
  readonly hint?: string
  readonly placeholder?: string
}

export type UnifiedPromptOptions = {
  readonly title: string
  readonly value?: string
  readonly placeholder?: string
  readonly description?: string
  readonly hint?: string
}

export type UnifiedConfirmOptions = {
  readonly title: string
  readonly message: string
  readonly confirmLabel?: string
  readonly cancelLabel?: string
  readonly danger?: boolean
  readonly hint?: string
}

export type UnifiedAlertOptions = {
  readonly title: string
  readonly message: string
  readonly okLabel?: string
  readonly hint?: string
}

export type UnifiedProgressHandle = {
  readonly update: (line: string, ratio?: number) => void
  readonly close: () => void
}

function resolveDialogWidth(context: Context): number {
  const width = context.renderer.width
  return Math.max(44, Math.min(84, width - 4))
}

function DialogHeader(props: {
  readonly context: Context
  readonly title: string
  readonly width: number
  readonly onClose: () => void
}) {
  const [escHovered, setEscHovered] = createSignal(false)
  const theme = () => props.context.theme
  const maxTitleCols = () => Math.max(12, props.width - 10)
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
        <b>{fitSingleLine(props.title, maxTitleCols())}</b>
      </text>
      <text
        flexShrink={0}
        fg={escHovered() ? theme().text.feedback.error.base : theme().text.muted}
        wrapMode="none"
        selectable={false}
        onMouseOver={() => {
          setEscHovered(true)
        }}
        onMouseOut={() => {
          setEscHovered(false)
        }}
        onMouseUp={() => {
          props.onClose()
        }}
      >
        esc
      </text>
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

function applyCompactCentered(context: Context): void {
  context.ui.dialog.set({ size: "medium", centered: true })
}

function runUnifiedDialog<T>(
  context: Context,
  shouldClear: (value: T) => boolean,
  render: (ctx: {
    readonly finish: (value: T) => void
    readonly isSettled: () => boolean
    readonly dk: () => ReturnType<typeof resolveMessages>["dialog"]
    readonly width: () => number
  }) => unknown,
): Promise<T> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: T): void => {
      if (settled) return
      settled = true
      setTimeout(() => {
        if (shouldClear(value)) context.ui.dialog.clear()
        resolve(value)
      }, 0)
    }
    const dk = () => resolveMessages(undefined).dialog
    const width = () => resolveDialogWidth(context)
    context.ui.dialog.show(() =>
      render({ finish, isSettled: () => settled, dk, width }) as ReturnType<
        Parameters<Context["ui"]["dialog"]["show"]>[0]
      >,
    )
    applyCompactCentered(context)
  })
}

function DialogButton(props: {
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
    if (props.accent === "danger") {
      return activeOrHovered() ? theme().text.feedback.error.base : theme().text.base
    }
    if (props.accent === "success") {
      return activeOrHovered() ? theme().text.feedback.success.base : theme().text.base
    }
    if (hovered()) return theme().text.feedback.info.base
    if (props.active === true || props.mutedWhenIdle !== true) return theme().text.base
    return theme().text.muted
  }
  return (
    <box
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={activeOrHovered() ? theme().background.raised.high : theme().background.base}
      onMouseOver={() => {
        setHovered(true)
      }}
      onMouseOut={() => {
        setHovered(false)
      }}
      onMouseUp={props.onPress}
    >
      <text fg={fg()} wrapMode="none" selectable={false}>
        {`[ ${props.label} ]`}
      </text>
    </box>
  )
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
    ({ finish, isSettled, dk, width }) => {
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

      context.keymap.layer(() => {
        const copy = dk()
        return {
          mode: "modal",
          enabled: !isSettled(),
          priority: 30,
          commands: bindKeys(copy.groupDialog, [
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
          ]),
        }
      })

      const listHeight = () =>
        Math.max(
          1,
          Math.min(
            Math.max(1, filtered().length),
            Math.max(4, context.renderer.height - (searchable ? 12 : 10)),
          ),
        )
      return (
        <box flexDirection="column" gap={1} paddingLeft={1} paddingRight={1} paddingBottom={1} width="100%">
          <DialogHeader context={context} title={options.title} width={width()} onClose={() => { finish(undefined); }} />
          <Show when={options.description !== undefined && options.description.length > 0}>
            <box paddingLeft={1} paddingRight={1}>
              <text fg={theme().text.muted} wrapMode="word" selectable={false}>
                {options.description}
              </text>
            </box>
          </Show>
          <Show when={searchable}>
            <box
              flexDirection="row"
              alignItems="center"
              width="100%"
              height={1}
              paddingRight={1}
              gap={1}
              backgroundColor={theme().background.raised.high}
            >
              <text
                flexShrink={0}
                fg={query().length > 0 ? theme().text.feedback.info.base : theme().text.muted}
                wrapMode="none"
                selectable={false}
              >
                {"▍ ⌕"}
              </text>
              <box flexGrow={1} height={1}>
                <FocusTextarea
                  context={context}
                  value={query()}
                  placeholder={options.placeholder ?? ""}
                  onChange={(text) => {
                    setQuery(text)
                    setCursor(0)
                  }}
                />
              </box>
              <text
                flexShrink={0}
                fg={filtered().length === 0 ? theme().text.feedback.warning.base : theme().text.muted}
                wrapMode="none"
                selectable={false}
              >
                {`${String(filtered().length)}/${String(options.options.length)}`}
              </text>
            </box>
          </Show>
          <scrollbox height={listHeight()} width="100%" flexShrink={1}>
            <Show
              when={filtered().length > 0}
              fallback={
                <box width="100%" height={1} paddingLeft={1} paddingRight={1} backgroundColor={theme().background.base}>
                  <text fg={theme().text.muted} wrapMode="none" selectable={false}>
                    {`  ${options.emptyText ?? dk().emptySearch}`}
                  </text>
                </box>
              }
            >
              <For each={filtered()}>
                {(item, idx) => {
                  const active = () => idx() === cursor()
                  const hovered = () => hoveredIdx() === idx()
                  const isAdd = item.tone === "add" || item.title.trimStart().startsWith("+")
                  const isDanger = item.tone === "danger"
                  const labelCols = 2 + displayWidth(item.title)
                  const maxDetailCols = Math.max(8, width() - labelCols - 8)
                  return (
                    <box
                      flexDirection="row"
                      justifyContent="space-between"
                      width="100%"
                      height={1}
                      gap={2}
                      paddingLeft={1}
                      paddingRight={1}
                      backgroundColor={
                        active() || hovered() ? theme().background.raised.high : theme().background.base
                      }
                      onMouseOver={() => setHoveredIdx(idx())}
                      onMouseOut={() => {
                        if (hoveredIdx() === idx()) setHoveredIdx(undefined)
                      }}
                      onMouseUp={() => {
                        setCursor(idx())
                        finish(item.value)
                      }}
                    >
                      <box flexDirection="row" flexShrink={0}>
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
                        <text
                          fg={
                            isDanger
                              ? hovered() || active()
                                ? theme().text.feedback.error.base
                                : theme().text.feedback.warning.base
                              : isAdd
                                ? hovered() || active()
                                  ? theme().text.feedback.success.base
                                  : theme().text.feedback.info.base
                                : theme().text.base
                          }
                          wrapMode="none"
                          selectable={false}
                        >
                          {item.title}
                        </text>
                      </box>
                      <Show when={item.detail !== undefined && item.detail.length > 0}>
                        <text fg={theme().text.muted} wrapMode="none" selectable={false}>
                          {fitSingleLine(item.detail ?? "", maxDetailCols)}
                        </text>
                      </Show>
                    </box>
                  )
                }}
              </For>
            </Show>
          </scrollbox>
          <DialogFooter context={context} text={options.hint ?? dk().selectHint} />
        </box>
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
    ({ finish, isSettled, dk, width }) => {
      const [textValue, setTextValue] = createSignal(options.value ?? "")
      let inputRef: TextareaRenderable | undefined
      const theme = () => context.theme

      context.keymap.layer(() => {
        const copy = dk()
        return {
          mode: "modal",
          enabled: !isSettled(),
          priority: 30,
          commands: bindKeys(copy.groupDialog, [
            ["enter", copy.keyCommit, () => { finish(inputRef?.plainText ?? textValue()); }],
            ["escape", copy.keyCancelEdit, () => { finish(undefined); }],
          ]),
        }
      })

      return (
        <box flexDirection="column" gap={1} paddingLeft={1} paddingRight={1} paddingBottom={1} width="100%">
          <DialogHeader context={context} title={options.title} width={width()} onClose={() => { finish(undefined); }} />
          <Show when={options.description !== undefined && options.description.length > 0}>
            <box paddingLeft={1} paddingRight={1}>
              <text fg={theme().text.muted} wrapMode="word" selectable={false}>
                {options.description}
              </text>
            </box>
          </Show>
          <box
            flexDirection="row"
            width="100%"
            height={1}
            paddingLeft={1}
            paddingRight={1}
            backgroundColor={theme().background.raised.high}
          >
            <FocusTextarea
              context={context}
              value={textValue()}
              placeholder={options.placeholder ?? ""}
              refCb={(node) => {
                inputRef = node
              }}
              onChange={setTextValue}
            />
          </box>
          <DialogFooter context={context} text={options.hint ?? dk().promptHint} />
        </box>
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
    ({ finish, isSettled, dk, width }) => {
      const [selected, setSelected] = createSignal<"confirm" | "cancel">("cancel")
      const theme = () => context.theme

      context.keymap.layer(() => {
        const copy = dk()
        return {
          mode: "modal",
          enabled: !isSettled(),
          priority: 30,
          commands: bindKeys(copy.groupDialog, [
            ["left", copy.keyPrev, () => setSelected("confirm")],
            ["right", copy.keyNext, () => setSelected("cancel")],
            [
              "tab",
              copy.keyToggle,
              () => setSelected((cur) => (cur === "confirm" ? "cancel" : "confirm")),
            ],
            ["enter", copy.keyConfirm, () => { finish(selected() === "confirm"); }],
            ["escape", copy.keyCancelEdit, () => { finish(false); }],
          ]),
        }
      })

      const dialogCopy = dk()
      return (
        <box flexDirection="column" gap={1} paddingLeft={1} paddingRight={1} paddingBottom={1} width="100%">
          <DialogHeader context={context} title={options.title} width={width()} onClose={() => { finish(false); }} />
          <box paddingLeft={1} paddingRight={1}>
            <text fg={theme().text.base} wrapMode="word" selectable={false}>
              {options.message}
            </text>
          </box>
          <box flexDirection="row" gap={2} paddingLeft={1}>
            <DialogButton
              context={context}
              label={options.confirmLabel ?? dialogCopy.ok}
              active={selected() === "confirm"}
              accent={options.danger === true ? "danger" : "success"}
              onPress={() => { finish(true); }}
            />
            <DialogButton
              context={context}
              label={options.cancelLabel ?? dialogCopy.cancel}
              active={selected() === "cancel"}
              mutedWhenIdle
              onPress={() => { finish(false); }}
            />
          </box>
          <DialogFooter context={context} text={options.hint ?? dialogCopy.confirmHint} />
        </box>
      )
    },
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
    ({ finish, isSettled, dk, width }) => {
      const theme = () => context.theme
      context.keymap.layer(() => {
        const copy = dk()
        return {
          mode: "modal",
          enabled: !isSettled(),
          priority: 30,
          commands: bindKeys(copy.groupDialog, [
            ["enter", copy.ok, () => { finish(undefined) }],
            ["escape", copy.keyClose, () => { finish(undefined) }],
          ]),
        }
      })

      const dialogCopy = dk()
      return (
        <box flexDirection="column" gap={1} paddingLeft={1} paddingRight={1} paddingBottom={1} width="100%">
          <DialogHeader context={context} title={options.title} width={width()} onClose={() => { finish(undefined) }} />
          <box paddingLeft={1} paddingRight={1}>
            <text fg={theme().text.base} wrapMode="word" selectable={false}>
              {options.message}
            </text>
          </box>
          <box flexDirection="row" paddingLeft={1}>
            <DialogButton
              context={context}
              label={options.okLabel ?? dialogCopy.ok}
              onPress={() => { finish(undefined) }}
            />
          </box>
          <DialogFooter context={context} text={options.hint ?? dialogCopy.alertHint} />
        </box>
      )
    },
  ).then(() => undefined)
}

const PROGRESS_PARTIAL_BLOCKS = [" ", "▏", "▎", "▍", "▌", "▋", "▊", "▉"] as const

/** 按 1/8 格亚字符精度拼出已填充段与剩余段，保证进度条平滑推进。 */
function formatProgressBar(ratio: number, cells: number): { readonly filled: string; readonly rest: string; readonly pct: string } {
  const clamped = Math.min(1, Math.max(0, ratio))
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
  context.ui.dialog.show(() => {
    const width = () => resolveDialogWidth(context)
    const barCells = () => Math.max(12, Math.min(36, width() - 12))
    const bar = () => {
      const current = ratio()
      return current === undefined ? undefined : formatProgressBar(current, barCells())
    }
    return (
      <box flexDirection="column" gap={1} paddingLeft={1} paddingRight={1} paddingBottom={1} width="100%">
        <DialogHeader
          context={context}
          title={title}
          width={width()}
          onClose={() => {
            context.ui.dialog.clear()
          }}
        />
        <box paddingLeft={1} paddingRight={1}>
          <text fg={context.theme.text.muted} wrapMode="word" selectable={false}>
            {message()}
          </text>
        </box>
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
      </box>
    )
  })
  applyCompactCentered(context)
  return {
    update: (line: string, nextRatio?: number) => {
      setMessage(line)
      if (nextRatio !== undefined) setRatio(nextRatio)
    },
    close: () => {
      context.ui.dialog.clear()
    },
  }
}
