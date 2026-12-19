/**
 * 通用单窗双栏 TUI 设置面板组件。
 *
 * 输入：TUI 上下文、标题、分页树、可选更新徽章、本地化文案与初始分页 ID。
 * 输出：单窗双栏 SolidJS 设置中心（严格单行防折行、全控件悬浮变色、延迟子弹窗防闪退、全量 i18n）。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { MouseEvent, ScrollBoxRenderable, TextareaRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"

import {
  cycleValue,
  isFocusableRow,
  nextFocusableIndex,
  type HeaderUpdateBadge,
  type SelectOption,
  type SettingsRow,
  type SettingsTab,
  type StepperRow,
  type TextRow,
} from "./kit-types.ts"

const WIDE_BREAKPOINT = 72
const NAV_WIDTH = 16
const INLINE_CYCLE_LIMIT = 6

export type SettingsUiCopy = {
  readonly footerHint: string
  readonly footerHintEditing: string
  readonly footerHintPicker: string
  readonly searchPlaceholder: string
  readonly invalidInput: string
}

const DEFAULT_UI_COPY: SettingsUiCopy = {
  footerHint: "↑↓ move · ←→/space adjust · Tab section · K/J reorder · Enter edit · Esc close",
  footerHintEditing: "Enter save · Esc cancel",
  footerHintPicker: "↑↓ select · Enter confirm · Esc back",
  searchPlaceholder: "Search…",
  invalidInput: "Invalid value",
}

type InlineEditState =
  | { readonly kind: "stepper"; readonly row: StepperRow }
  | { readonly kind: "text"; readonly row: TextRow }

type PickerState = {
  readonly title: string
  readonly current: string
  readonly options: readonly SelectOption[]
  readonly onPick: (value: string) => void | Promise<void>
}

export type SettingsPanelProps = {
  readonly context: Context
  readonly title: string
  readonly tabs: () => readonly SettingsTab[]
  readonly updateBadge?: () => HeaderUpdateBadge | undefined
  readonly uiCopy?: () => SettingsUiCopy
  readonly initialTabId?: string
}

function charWidth(codePoint: number): number {
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0x9fff) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff01 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    codePoint >= 0x1f300
  ) {
    return 2
  }
  return 1
}

export function displayWidth(text: string): number {
  let width = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0)
    width += cp === undefined ? 1 : charWidth(cp)
  }
  return width
}

function takeHead(text: string, maxCols: number): string {
  let width = 0
  let out = ""
  for (const ch of text) {
    const w = charWidth(ch.codePointAt(0) ?? 0)
    if (width + w > maxCols) break
    out += ch
    width += w
  }
  return out
}

function takeTail(text: string, maxCols: number): string {
  const chars = Array.from(text)
  let width = 0
  let start = chars.length
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const ch = chars[i] ?? ""
    const w = charWidth(ch.codePointAt(0) ?? 0)
    if (width + w > maxCols) break
    width += w
    start = i
  }
  return chars.slice(start).join("")
}

export function fitSingleLine(text: string, maxCols: number): string {
  const budget = Math.max(4, maxCols)
  if (displayWidth(text) <= budget) return text
  if (text.includes("@") && budget >= 12) {
    const tailBudget = Math.min(12, Math.floor((budget - 1) / 2))
    const headBudget = Math.max(3, budget - 1 - tailBudget)
    return `${takeHead(text, headBudget)}…${takeTail(text, tailBudget)}`
  }
  return `${takeHead(text, budget - 1)}…`
}

function treePrefix(row: SettingsRow): string {
  if (row.kind === "header" || row.kind === "note" || row.indent !== 1) return ""
  return row.isLastChild === true ? "└─ " : "├─ "
}

function isAddLabel(label: string): boolean {
  return label.startsWith("+") || label.startsWith("＋")
}

export function SettingsPanel(props: SettingsPanelProps) {
  const theme = props.context.theme
  const [tabId, setTabId] = createSignal<string>(props.initialTabId ?? props.tabs()[0]?.id ?? "")
  const [cursorByTab, setCursorByTab] = createSignal<Readonly<Record<string, number>>>({})
  const [editing, setEditing] = createSignal<InlineEditState | undefined>(undefined)
  const [editText, setEditText] = createSignal<string>("")
  const [editError, setEditError] = createSignal<string | undefined>(undefined)
  const [picker, setPicker] = createSignal<PickerState | undefined>(undefined)
  const [pickerQuery, setPickerQuery] = createSignal<string>("")
  const [pickerIndex, setPickerIndex] = createSignal<number>(0)

  const [escHovered, setEscHovered] = createSignal<boolean>(false)
  const [badgeHovered, setBadgeHovered] = createSignal<boolean>(false)
  const [hoveredTabId, setHoveredTabId] = createSignal<string | undefined>(undefined)
  const [hoveredRowId, setHoveredRowId] = createSignal<string | undefined>(undefined)
  const [hoveredSeg, setHoveredSeg] = createSignal<string | undefined>(undefined)
  const [hoveredStep, setHoveredStep] = createSignal<string | undefined>(undefined)
  const [hoveredPickerIdx, setHoveredPickerIdx] = createSignal<number | undefined>(undefined)

  let listBox: ScrollBoxRenderable | undefined
  let editArea: TextareaRenderable | undefined
  let pickerInput: TextareaRenderable | undefined
  let subDialogPending = false

  const uiCopy = createMemo<SettingsUiCopy>(() => props.uiCopy?.() ?? DEFAULT_UI_COPY)

  const deferSubDialog = (task: () => void | Promise<void>): void => {
    if (subDialogPending) return
    subDialogPending = true
    setTimeout(() => {
      void Promise.resolve(task()).finally(() => {
        subDialogPending = false
      })
    }, 0)
  }

  const activeTab = createMemo<SettingsTab | undefined>(() => {
    const list = props.tabs()
    return list.find((tab) => tab.id === tabId()) ?? list[0]
  })

  const rows = createMemo<readonly SettingsRow[]>(() => activeTab()?.rows ?? [])

  const focusedIndex = createMemo<number>(() => {
    const tab = activeTab()
    if (tab === undefined) return -1
    const saved = cursorByTab()[tab.id]
    if (saved !== undefined) {
      const candidate = tab.rows[saved]
      if (candidate !== undefined && isFocusableRow(candidate)) return saved
    }
    return tab.rows.findIndex(isFocusableRow)
  })

  const focusedRow = createMemo<SettingsRow | undefined>(() => {
    const index = focusedIndex()
    return index >= 0 ? rows()[index] : undefined
  })

  const setCursor = (index: number): void => {
    const tab = activeTab()
    if (tab === undefined || index < 0) return
    setCursorByTab((prev) => ({ ...prev, [tab.id]: index }))
  }

  const moveCursor = (delta: -1 | 1): void => {
    const next = nextFocusableIndex(rows(), focusedIndex(), delta)
    if (next >= 0) setCursor(next)
  }

  const switchTab = (delta: -1 | 1): void => {
    const list = props.tabs()
    if (list.length <= 1) return
    const currentIdx = Math.max(
      0,
      list.findIndex((tab) => tab.id === activeTab()?.id),
    )
    const next = list[(currentIdx + delta + list.length) % list.length]
    if (next !== undefined) setTabId(next.id)
  }

  createEffect(() => {
    const row = focusedRow()
    if (row === undefined) return
    try {
      listBox?.scrollChildIntoView(`settings-row-${row.id}`)
    } catch {
      // 刚切页时滚动容器尚未挂载
    }
  })

  const filteredPickerOptions = createMemo<readonly SelectOption[]>(() => {
    const current = picker()
    if (current === undefined) return []
    const needle = pickerQuery().trim().toLowerCase()
    if (needle.length === 0) return current.options
    return current.options.filter((opt) =>
      `${opt.label} ${opt.value} ${opt.detail ?? ""}`.toLowerCase().includes(needle),
    )
  })

  const openPicker = (state: PickerState): void => {
    setPicker(state)
    setPickerQuery("")
    const initialIdx = Math.max(
      0,
      state.options.findIndex((opt) => opt.value === state.current),
    )
    setPickerIndex(initialIdx)
  }

  const startInlineEdit = (row: StepperRow | TextRow): void => {
    setEditText(row.initialEdit)
    setEditError(undefined)
    setEditing(row.kind === "stepper" ? { kind: "stepper", row } : { kind: "text", row })
  }

  const commitInlineEdit = (): void => {
    const current = editing()
    if (current === undefined) return
    const raw = editArea?.plainText ?? editText()
    if (current.kind === "stepper") {
      const parsed = current.row.parse(raw)
      if (parsed === undefined) {
        setEditError(uiCopy().invalidInput)
        return
      }
      setEditing(undefined)
      setEditError(undefined)
      void current.row.onCommit(parsed)
      return
    }
    const err = current.row.validate?.(raw)
    if (err !== undefined) {
      setEditError(err)
      return
    }
    setEditing(undefined)
    setEditError(undefined)
    void current.row.onCommit(raw)
  }

  const activateRow = (row: SettingsRow): void => {
    if (row.kind === "header" || row.kind === "note") return
    if (row.kind === "toggle") {
      void row.onToggle()
      return
    }
    if (row.kind === "segment") {
      const next = cycleValue(row.options, row.value, 1)
      if (next !== undefined) void row.onChange(next)
      return
    }
    if (row.kind === "select") {
      openPicker({
        title: row.label,
        current: row.value,
        options: row.options,
        onPick: (value) => row.onChange(value),
      })
      return
    }
    if (row.kind === "stepper" || row.kind === "text") {
      startInlineEdit(row)
      return
    }
    deferSubDialog(() => row.onRun())
  }

  const adjustRow = (row: SettingsRow, delta: -1 | 1): void => {
    if (row.kind === "toggle") {
      void row.onToggle()
      return
    }
    if (row.kind === "segment") {
      const next = cycleValue(row.options, row.value, delta)
      if (next !== undefined) void row.onChange(next)
      return
    }
    if (row.kind === "select" && row.options.length <= INLINE_CYCLE_LIMIT) {
      const next = cycleValue(row.options, row.value, delta)
      if (next !== undefined) void row.onChange(next)
      return
    }
    if (row.kind === "stepper") {
      void row.onStep(delta)
    }
  }

  const reorderFocusedRow = (delta: -1 | 1): void => {
    const row = focusedRow()
    if (row?.kind === "action" && row.onMove !== undefined) {
      void row.onMove(delta)
      moveCursor(delta)
    }
  }

  props.context.keymap.layer(() => ({
    mode: "modal",
    enabled: editing() === undefined && picker() === undefined,
    priority: 10,
    commands: [
      {
        bind: "up",
        title: "Up",
        group: "Settings",
        run: () => {
          moveCursor(-1)
        },
      },
      {
        bind: "k",
        title: "Up",
        group: "Settings",
        run: () => {
          moveCursor(-1)
        },
      },
      {
        bind: "down",
        title: "Down",
        group: "Settings",
        run: () => {
          moveCursor(1)
        },
      },
      {
        bind: "j",
        title: "Down",
        group: "Settings",
        run: () => {
          moveCursor(1)
        },
      },
      {
        bind: "shift+up",
        title: "Move up",
        group: "Settings",
        run: () => {
          reorderFocusedRow(-1)
        },
      },
      {
        bind: "K",
        title: "Move up",
        group: "Settings",
        run: () => {
          reorderFocusedRow(-1)
        },
      },
      {
        bind: "shift+down",
        title: "Move down",
        group: "Settings",
        run: () => {
          reorderFocusedRow(1)
        },
      },
      {
        bind: "J",
        title: "Move down",
        group: "Settings",
        run: () => {
          reorderFocusedRow(1)
        },
      },
      {
        bind: "left",
        title: "Adjust -",
        group: "Settings",
        run: () => {
          const row = focusedRow()
          if (row !== undefined) adjustRow(row, -1)
        },
      },
      {
        bind: "h",
        title: "Adjust -",
        group: "Settings",
        run: () => {
          const row = focusedRow()
          if (row !== undefined) adjustRow(row, -1)
        },
      },
      {
        bind: "right",
        title: "Adjust +",
        group: "Settings",
        run: () => {
          const row = focusedRow()
          if (row !== undefined) adjustRow(row, 1)
        },
      },
      {
        bind: "l",
        title: "Adjust +",
        group: "Settings",
        run: () => {
          const row = focusedRow()
          if (row !== undefined) adjustRow(row, 1)
        },
      },
      {
        bind: "space",
        title: "Toggle",
        group: "Settings",
        run: () => {
          const row = focusedRow()
          if (row !== undefined) activateRow(row)
        },
      },
      {
        bind: "enter",
        title: "Activate",
        group: "Settings",
        run: () => {
          const row = focusedRow()
          if (row !== undefined) activateRow(row)
        },
      },
      {
        bind: "tab",
        title: "Next tab",
        group: "Settings",
        run: () => {
          switchTab(1)
        },
      },
      {
        bind: "shift+tab",
        title: "Prev tab",
        group: "Settings",
        run: () => {
          switchTab(-1)
        },
      },
      {
        bind: "u",
        title: "Update",
        group: "Settings",
        run: () => {
          const badge = props.updateBadge?.()
          if (badge !== undefined) deferSubDialog(() => badge.onTrigger())
        },
      },
      {
        bind: "escape",
        title: "Close",
        group: "Settings",
        run: () => {
          props.context.ui.dialog.clear()
        },
      },
    ],
  }))

  props.context.keymap.layer(() => ({
    mode: "modal",
    enabled: editing() !== undefined,
    priority: 20,
    commands: [
      { bind: "enter", title: "Commit", group: "Settings", run: commitInlineEdit },
      {
        bind: "escape",
        title: "Cancel edit",
        group: "Settings",
        run: () => {
          setEditing(undefined)
          setEditError(undefined)
        },
      },
    ],
  }))

  props.context.keymap.layer(() => ({
    mode: "modal",
    enabled: picker() !== undefined,
    priority: 20,
    commands: [
      {
        bind: "up",
        title: "Picker up",
        group: "Settings",
        run: () => {
          setPickerIndex((idx) => Math.max(0, idx - 1))
        },
      },
      {
        bind: "down",
        title: "Picker down",
        group: "Settings",
        run: () => {
          const max = Math.max(0, filteredPickerOptions().length - 1)
          setPickerIndex((idx) => Math.min(max, idx + 1))
        },
      },
      {
        bind: "enter",
        title: "Picker select",
        group: "Settings",
        run: () => {
          const current = picker()
          const chosen = filteredPickerOptions()[pickerIndex()]
          if (current === undefined || chosen === undefined) return
          setPicker(undefined)
          void current.onPick(chosen.value)
        },
      },
      {
        bind: "escape",
        title: "Picker close",
        group: "Settings",
        run: () => {
          setPicker(undefined)
        },
      },
    ],
  }))

  const isWide = createMemo(() => props.context.renderer.width >= WIDE_BREAKPOINT)

  const listWidth = createMemo(() => {
    const dialogWidth = Math.max(44, Math.min(84, props.context.renderer.width - 4))
    return isWide() ? Math.max(24, dialogWidth - NAV_WIDTH - 8) : Math.max(24, dialogWidth - 6)
  })

  const bodyHeight = createMemo(() => {
    const height = props.context.renderer.height
    return Math.max(10, Math.min(24, height - 10))
  })

  const badgeColor = (tone: HeaderUpdateBadge["tone"], hovered: boolean) => {
    if (hovered) {
      return tone === "muted" ? theme.text.feedback.info.base : theme.text.base
    }
    if (tone === "warning") return theme.text.feedback.warning.base
    if (tone === "error") return theme.text.feedback.error.base
    return theme.text.muted
  }

  const footerText = createMemo(() => {
    if (picker() !== undefined) return uiCopy().footerHintPicker
    if (editing() !== undefined) return uiCopy().footerHintEditing
    return uiCopy().footerHint
  })

  const renderControl = (row: SettingsRow, rowHovered: () => boolean, maxValueCols: number) => {
    if (row.kind === "header" || row.kind === "note") return null
    const muted = row.dimmed === true
    if (row.kind === "toggle") {
      return (
        <text
          fg={
            row.value
              ? muted
                ? theme.text.muted
                : theme.text.feedback.success.base
              : rowHovered()
                ? theme.text.base
                : theme.text.muted
          }
          wrapMode="none"
          selectable={false}
        >
          {row.value ? "[●]" : "[○]"}
        </text>
      )
    }
    if (row.kind === "segment") {
      return (
        <box flexDirection="row" gap={0} flexShrink={0}>
          <For each={row.options}>
            {(opt, idx) => {
              const selected = opt.value === row.value
              const segKey = `${row.id}:${opt.value}`
              const segHovered = () => hoveredSeg() === segKey
              return (
                <>
                  <Show when={idx() > 0}>
                    <text fg={theme.text.muted} wrapMode="none" selectable={false}>
                      {" │ "}
                    </text>
                  </Show>
                  <text
                    fg={
                      segHovered()
                        ? theme.text.feedback.info.base
                        : selected && !muted
                          ? theme.text.base
                          : theme.text.muted
                    }
                    wrapMode="none"
                    selectable={false}
                    onMouseOver={() => {
                      setHoveredSeg(segKey)
                    }}
                    onMouseOut={() => {
                      if (hoveredSeg() === segKey) setHoveredSeg(undefined)
                    }}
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
          <text
            fg={rowHovered() ? theme.text.feedback.info.base : muted ? theme.text.muted : theme.text.base}
            wrapMode="none"
            selectable={false}
          >
            {fitSingleLine(row.display, Math.max(8, maxValueCols - 2))}
          </text>
          <text
            fg={rowHovered() ? theme.text.feedback.info.base : theme.text.muted}
            wrapMode="none"
            selectable={false}
          >
            ▾
          </text>
        </box>
      )
    }
    if (row.kind === "stepper") {
      const minusKey = `${row.id}:-`
      const valKey = `${row.id}:val`
      const plusKey = `${row.id}:+`
      return (
        <box flexDirection="row" gap={1} flexShrink={0}>
          <text
            fg={
              hoveredStep() === minusKey
                ? theme.text.feedback.info.base
                : muted
                  ? theme.text.muted
                  : theme.text.base
            }
            wrapMode="none"
            selectable={false}
            onMouseOver={() => {
              setHoveredStep(minusKey)
            }}
            onMouseOut={() => {
              if (hoveredStep() === minusKey) setHoveredStep(undefined)
            }}
            onMouseUp={(event: MouseEvent) => {
              event.stopPropagation()
              void row.onStep(-1)
            }}
          >
            ◀
          </text>
          <text
            fg={
              hoveredStep() === valKey
                ? theme.text.feedback.info.base
                : muted
                  ? theme.text.muted
                  : theme.text.base
            }
            wrapMode="none"
            selectable={false}
            onMouseOver={() => {
              setHoveredStep(valKey)
            }}
            onMouseOut={() => {
              if (hoveredStep() === valKey) setHoveredStep(undefined)
            }}
            onMouseUp={(event: MouseEvent) => {
              event.stopPropagation()
              startInlineEdit(row)
            }}
          >
            {row.display}
          </text>
          <text
            fg={
              hoveredStep() === plusKey
                ? theme.text.feedback.info.base
                : muted
                  ? theme.text.muted
                  : theme.text.base
            }
            wrapMode="none"
            selectable={false}
            onMouseOver={() => {
              setHoveredStep(plusKey)
            }}
            onMouseOut={() => {
              if (hoveredStep() === plusKey) setHoveredStep(undefined)
            }}
            onMouseUp={(event: MouseEvent) => {
              event.stopPropagation()
              void row.onStep(1)
            }}
          >
            ▶
          </text>
          <Show when={row.preview !== undefined}>
            <text fg={theme.text.muted} wrapMode="none" selectable={false}>
              {row.preview}
            </text>
          </Show>
        </box>
      )
    }
    if (row.kind === "text") {
      return (
        <text
          fg={
            rowHovered()
              ? theme.text.feedback.info.base
              : muted
                ? theme.text.muted
                : theme.text.base
          }
          wrapMode="none"
          selectable={false}
        >
          {fitSingleLine(row.display, maxValueCols)}
        </text>
      )
    }
    const detail =
      row.detail !== undefined ? fitSingleLine(row.detail, Math.max(8, maxValueCols - 2)) : undefined
    return (
      <box flexDirection="row" gap={1} flexShrink={0}>
        <Show when={detail !== undefined}>
          <text
            fg={rowHovered() ? theme.text.base : theme.text.muted}
            wrapMode="none"
            selectable={false}
          >
            {detail}
          </text>
        </Show>
        <text
          fg={rowHovered() ? theme.text.feedback.info.base : theme.text.muted}
          wrapMode="none"
          selectable={false}
        >
          ›
        </text>
      </box>
    )
  }

  return (
    <box
      flexDirection="column"
      width="100%"
      paddingLeft={2}
      paddingRight={2}
      paddingBottom={1}
      gap={1}
    >
      <box flexDirection="row" justifyContent="space-between" width="100%" gap={2}>
        <text fg={theme.text.base} wrapMode="none" flexShrink={1}>
          <b>{props.title}</b>
        </text>
        <box flexDirection="row" gap={2} flexShrink={0}>
          <Show when={props.updateBadge?.()}>
            {(badge) => (
              <box
                backgroundColor={badgeHovered() ? theme.background.raised.high : theme.background.base}
                onMouseOver={() => {
                  setBadgeHovered(true)
                }}
                onMouseOut={() => {
                  setBadgeHovered(false)
                }}
                onMouseUp={() => {
                  deferSubDialog(() => badge().onTrigger())
                }}
              >
                <text
                  fg={badgeColor(badge().tone, badgeHovered())}
                  wrapMode="none"
                  selectable={false}
                >
                  {badge().label}
                </text>
              </box>
            )}
          </Show>
          <text
            fg={escHovered() ? theme.text.feedback.error.base : theme.text.muted}
            wrapMode="none"
            selectable={false}
            onMouseOver={() => {
              setEscHovered(true)
            }}
            onMouseOut={() => {
              setEscHovered(false)
            }}
            onMouseUp={() => {
              props.context.ui.dialog.clear()
            }}
          >
            esc
          </text>
        </box>
      </box>

      <Show when={picker()}>
        {(current) => (
          <box flexDirection="column" gap={1} height={bodyHeight()} width="100%">
            <text fg={theme.text.base} wrapMode="none">
              <b>{current().title}</b>
            </text>
            <textarea
              ref={(node: TextareaRenderable) => {
                pickerInput = node
                setTimeout(() => {
                  if (!node.isDestroyed) node.focus()
                }, 1)
              }}
              height={1}
              wrapMode="none"
              initialValue={pickerQuery()}
              placeholder={uiCopy().searchPlaceholder}
              placeholderColor={theme.text.muted}
              textColor={theme.text.formfield.base}
              focusedTextColor={theme.text.formfield.base}
              cursorColor={theme.text.base}
              onContentChange={() => {
                setPickerQuery(pickerInput?.plainText ?? "")
                setPickerIndex(0)
              }}
            />
            <scrollbox flexGrow={1} width="100%">
              <For each={filteredPickerOptions()}>
                {(opt, idx) => {
                  const active = () => idx() === pickerIndex()
                  const hovered = () => hoveredPickerIdx() === idx()
                  const isCurrent = () => opt.value === current().current
                  const pick = () => {
                    const p = picker()
                    if (p === undefined) return
                    setPicker(undefined)
                    void p.onPick(opt.value)
                  }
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
                        active() || hovered() ? theme.background.raised.high : theme.background.base
                      }
                      onMouseOver={() => {
                        setHoveredPickerIdx(idx())
                      }}
                      onMouseOut={() => {
                        if (hoveredPickerIdx() === idx()) setHoveredPickerIdx(undefined)
                      }}
                      onMouseUp={pick}
                    >
                      <text
                        fg={hovered() ? theme.text.feedback.info.base : theme.text.base}
                        wrapMode="none"
                        selectable={false}
                      >
                        {`${isCurrent() ? "● " : "  "}${opt.label}`}
                      </text>
                      <Show when={opt.detail !== undefined}>
                        <text fg={theme.text.muted} wrapMode="none" selectable={false}>
                          {opt.detail}
                        </text>
                      </Show>
                    </box>
                  )
                }}
              </For>
            </scrollbox>
          </box>
        )}
      </Show>

      <Show when={picker() === undefined}>
        <box
          flexDirection={isWide() ? "row" : "column"}
          gap={isWide() ? 2 : 1}
          height={bodyHeight()}
          width="100%"
        >
          <box
            flexDirection={isWide() ? "column" : "row"}
            gap={isWide() ? 0 : 1}
            flexShrink={0}
            {...(isWide() ? { width: NAV_WIDTH } : { flexWrap: "wrap" as const })}
          >
            <For each={props.tabs()}>
              {(tab) => {
                const selected = () => tab.id === activeTab()?.id
                const hovered = () => hoveredTabId() === tab.id
                return (
                  <box
                    height={1}
                    paddingLeft={1}
                    paddingRight={1}
                    backgroundColor={
                      selected() || hovered() ? theme.background.raised.high : theme.background.base
                    }
                    onMouseOver={() => {
                      setHoveredTabId(tab.id)
                    }}
                    onMouseOut={() => {
                      if (hoveredTabId() === tab.id) setHoveredTabId(undefined)
                    }}
                    onMouseUp={() => {
                      setTabId(tab.id)
                    }}
                  >
                    <text
                      fg={
                        selected()
                          ? theme.text.base
                          : hovered()
                            ? theme.text.feedback.info.base
                            : theme.text.muted
                      }
                      wrapMode="none"
                      selectable={false}
                    >
                      {selected() ? <b>{`▸ ${tab.label}`}</b> : `  ${tab.label}`}
                    </text>
                  </box>
                )
              }}
            </For>
          </box>

          <scrollbox
            ref={(node: ScrollBoxRenderable) => {
              listBox = node
            }}
            flexGrow={1}
            width="100%"
          >
            <For each={rows()}>
              {(row, idx) => {
                if (row.kind === "header") {
                  return (
                    <box
                      id={`settings-row-${row.id}`}
                      paddingTop={idx() === 0 ? 0 : 1}
                      paddingLeft={1}
                      height={idx() === 0 ? 1 : 2}
                    >
                      <text fg={theme.text.muted} wrapMode="none" selectable={false}>
                        <b>{row.label}</b>
                      </text>
                    </box>
                  )
                }
                if (row.kind === "note") {
                  return (
                    <box id={`settings-row-${row.id}`} paddingLeft={row.indent === 1 ? 4 : 2}>
                      <text fg={theme.text.muted} wrapMode="word" selectable={false}>
                        {row.text}
                      </text>
                    </box>
                  )
                }
                const active = () => idx() === focusedIndex()
                const hovered = () => hoveredRowId() === row.id
                const muted = row.dimmed === true
                const prefix = treePrefix(row)
                const isAdd = row.kind === "action" && isAddLabel(row.label)
                const labelCols = 2 + displayWidth(prefix) + displayWidth(row.label)
                const maxValueCols = Math.max(12, listWidth() - labelCols - 4)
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
                    backgroundColor={
                      active() || hovered() ? theme.background.raised.high : theme.background.base
                    }
                    onMouseOver={() => {
                      setHoveredRowId(row.id)
                    }}
                    onMouseOut={() => {
                      if (hoveredRowId() === row.id) setHoveredRowId(undefined)
                    }}
                    onMouseUp={() => {
                      setCursor(idx())
                      activateRow(row)
                    }}
                  >
                    <box flexDirection="row" gap={0} flexShrink={0}>
                      <text
                        fg={
                          active()
                            ? theme.text.feedback.success.base
                            : hovered()
                              ? theme.text.feedback.info.base
                              : theme.text.muted
                        }
                        wrapMode="none"
                        selectable={false}
                      >
                        {active() ? "▸ " : "  "}
                      </text>
                      <Show when={prefix.length > 0}>
                        <text fg={theme.text.muted} wrapMode="none" selectable={false}>
                          {prefix}
                        </text>
                      </Show>
                      <text
                        fg={
                          isAdd
                            ? hovered() || active()
                              ? theme.text.feedback.success.base
                              : theme.text.feedback.info.base
                            : muted
                              ? theme.text.muted
                              : hovered()
                                ? theme.text.base
                                : theme.text.base
                        }
                        wrapMode="none"
                        selectable={false}
                      >
                        {row.label}
                      </text>
                    </box>
                    <box flexDirection="row" gap={1} flexShrink={0}>
                      {renderControl(row, hovered, maxValueCols)}
                    </box>
                  </box>
                )
              }}
            </For>
          </scrollbox>
        </box>

        <Show when={editing()}>
          {(current) => (
            <box flexDirection="row" gap={1} paddingLeft={1} paddingRight={1} width="100%">
              <text fg={theme.text.base} wrapMode="none" flexShrink={0}>
                <b>{`${current().row.label}:`}</b>
              </text>
              <textarea
                ref={(node: TextareaRenderable) => {
                  editArea = node
                  setTimeout(() => {
                    if (!node.isDestroyed) node.focus()
                  }, 1)
                }}
                height={1}
                flexGrow={1}
                wrapMode="none"
                initialValue={editText()}
                placeholder={current().row.placeholder ?? ""}
                placeholderColor={theme.text.muted}
                textColor={theme.text.formfield.base}
                focusedTextColor={theme.text.formfield.base}
                cursorColor={theme.text.base}
                onContentChange={() => {
                  setEditText(editArea?.plainText ?? "")
                  setEditError(undefined)
                }}
              />
              <Show when={editError() !== undefined}>
                <text fg={theme.text.feedback.error.base} wrapMode="none" selectable={false}>
                  {editError()}
                </text>
              </Show>
            </box>
          )}
        </Show>
      </Show>

      <box flexDirection="row" width="100%" paddingLeft={1}>
        <text fg={theme.text.muted} wrapMode="word" selectable={false}>
          {footerText()}
        </text>
      </box>
    </box>
  )
}
