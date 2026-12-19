/**
 * 通用单窗双栏 TUI 设置面板组件。
 *
 * 输入：TUI 上下文、标题、分页树、可选更新徽章与初始分页 ID。
 * 输出：单窗双栏 SolidJS 设置中心（支持内联编辑、内联搜索选择器、规则原地排序与 NoteRow 图例）。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core"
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
  readonly initialTabId?: string
}

function treePrefix(row: SettingsRow): string {
  if (row.kind === "header" || row.kind === "note" || row.indent !== 1) return ""
  return row.isLastChild === true ? "└─ " : "├─ "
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

  let listBox: ScrollBoxRenderable | undefined
  let editArea: TextareaRenderable | undefined
  let pickerInput: TextareaRenderable | undefined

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
        setEditError("invalid")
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
    void row.onRun()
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
          if (badge !== undefined) void badge.onTrigger()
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

  const isWide = createMemo(() => {
    const width = props.context.renderer.width
    return width >= WIDE_BREAKPOINT
  })

  const bodyHeight = createMemo(() => {
    const height = props.context.renderer.height
    return Math.max(10, Math.min(24, height - 10))
  })

  const badgeColor = (tone: HeaderUpdateBadge["tone"]) => {
    if (tone === "warning") return theme.text.feedback.warning.base
    if (tone === "error") return theme.text.feedback.error.base
    return theme.text.muted
  }

  const renderControl = (row: SettingsRow) => {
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
              : theme.text.muted
          }
          selectable={false}
        >
          {row.value ? "[●]" : "[○]"}
        </text>
      )
    }
    if (row.kind === "segment") {
      return (
        <box flexDirection="row" gap={0}>
          <For each={row.options}>
            {(opt, idx) => {
              const selected = opt.value === row.value
              return (
                <>
                  <Show when={idx() > 0}>
                    <text fg={theme.text.muted} selectable={false}>
                      {" │ "}
                    </text>
                  </Show>
                  <text
                    fg={selected && !muted ? theme.text.base : theme.text.muted}
                    selectable={false}
                    onMouseDown={() => {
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
        <text fg={muted ? theme.text.muted : theme.text.base} selectable={false}>
          {`${row.display} ▾`}
        </text>
      )
    }
    if (row.kind === "stepper") {
      return (
        <box flexDirection="row" gap={1}>
          <text fg={muted ? theme.text.muted : theme.text.base} selectable={false}>
            {`◀ ${row.display} ▶`}
          </text>
          <Show when={row.preview !== undefined}>
            <text fg={theme.text.muted} selectable={false}>
              {row.preview}
            </text>
          </Show>
        </box>
      )
    }
    if (row.kind === "text") {
      return (
        <text fg={muted ? theme.text.muted : theme.text.base} selectable={false}>
          {row.display}
        </text>
      )
    }
    return (
      <text fg={theme.text.muted} selectable={false}>
        {row.detail !== undefined ? `${row.detail} ›` : "›"}
      </text>
    )
  }

  return (
    <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingBottom={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={theme.text.base}>
          <b>{props.title}</b>
        </text>
        <box flexDirection="row" gap={2}>
          <Show when={props.updateBadge?.()}>
            {(badge) => (
              <text
                fg={badgeColor(badge().tone)}
                selectable={false}
                onMouseDown={() => {
                  void badge().onTrigger()
                }}
              >
                {badge().label}
              </text>
            )}
          </Show>
          <text
            fg={escHovered() ? theme.text.feedback.error.base : theme.text.muted}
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
          <box flexDirection="column" gap={1} height={bodyHeight()}>
            <text fg={theme.text.base}>
              <b>{current().title}</b>
            </text>
            <textarea
              ref={(node: TextareaRenderable) => {
                pickerInput = node
                node.focus()
              }}
              height={1}
              initialValue={pickerQuery()}
              placeholder="Search…"
              placeholderColor={theme.text.muted}
              textColor={theme.text.formfield.base}
              focusedTextColor={theme.text.formfield.base}
              cursorColor={theme.text.base}
              onContentChange={() => {
                setPickerQuery(pickerInput?.plainText ?? "")
                setPickerIndex(0)
              }}
            />
            <scrollbox flexGrow={1}>
              <For each={filteredPickerOptions()}>
                {(opt, idx) => {
                  const active = () => idx() === pickerIndex()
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
                      paddingLeft={1}
                      paddingRight={1}
                      backgroundColor={
                        active() ? theme.background.raised.high : theme.background.base
                      }
                      onMouseDown={pick}
                    >
                      <text fg={theme.text.base} selectable={false} onMouseDown={pick}>
                        {`${isCurrent() ? "● " : "  "}${opt.label}`}
                      </text>
                      <Show when={opt.detail !== undefined}>
                        <text fg={theme.text.muted} selectable={false} onMouseDown={pick}>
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
        <box flexDirection={isWide() ? "row" : "column"} gap={isWide() ? 2 : 1} height={bodyHeight()}>
          <box
            flexDirection={isWide() ? "column" : "row"}
            gap={isWide() ? 0 : 1}
            {...(isWide() ? { width: NAV_WIDTH } : { flexWrap: "wrap" as const })}
          >
            <For each={props.tabs()}>
              {(tab) => {
                const selected = () => tab.id === activeTab()?.id
                const choose = () => {
                  setTabId(tab.id)
                }
                return (
                  <box
                    paddingLeft={1}
                    paddingRight={1}
                    backgroundColor={
                      selected() ? theme.background.raised.high : theme.background.base
                    }
                    onMouseDown={choose}
                  >
                    <text
                      fg={selected() ? theme.text.base : theme.text.muted}
                      selectable={false}
                      onMouseDown={choose}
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
          >
            <For each={rows()}>
              {(row, idx) => {
                if (row.kind === "header") {
                  return (
                    <box id={`settings-row-${row.id}`} paddingTop={idx() === 0 ? 0 : 1} paddingLeft={1}>
                      <text fg={theme.text.muted} selectable={false}>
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
                const muted = row.dimmed === true
                const click = () => {
                  setCursor(idx())
                  activateRow(row)
                }
                return (
                  <box
                    id={`settings-row-${row.id}`}
                    flexDirection="row"
                    justifyContent="space-between"
                    paddingLeft={1}
                    paddingRight={1}
                    backgroundColor={
                      active() ? theme.background.raised.high : theme.background.base
                    }
                    onMouseDown={click}
                  >
                    <box flexDirection="row" gap={0}>
                      <text
                        fg={active() ? theme.text.feedback.success.base : theme.text.muted}
                        selectable={false}
                        onMouseDown={click}
                      >
                        {active() ? "▸ " : "  "}
                      </text>
                      <Show when={treePrefix(row).length > 0}>
                        <text fg={theme.text.muted} selectable={false} onMouseDown={click}>
                          {treePrefix(row)}
                        </text>
                      </Show>
                      <text
                        fg={muted ? theme.text.muted : theme.text.base}
                        selectable={false}
                        onMouseDown={click}
                      >
                        {row.label}
                      </text>
                    </box>
                    <box flexDirection="row" gap={1}>
                      {renderControl(row)}
                    </box>
                  </box>
                )
              }}
            </For>
          </scrollbox>
        </box>

        <Show when={editing()}>
          {(current) => (
            <box flexDirection="row" gap={1} paddingLeft={1} paddingRight={1}>
              <text fg={theme.text.base}>
                <b>{`${current().row.label}:`}</b>
              </text>
              <textarea
                ref={(node: TextareaRenderable) => {
                  editArea = node
                  node.focus()
                }}
                height={1}
                flexGrow={1}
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
                <text fg={theme.text.feedback.error.base} selectable={false}>
                  {editError()}
                </text>
              </Show>
            </box>
          )}
        </Show>

        <box flexDirection="row" justifyContent="space-between" paddingLeft={1}>
          <text fg={theme.text.muted} selectable={false}>
            {"↑↓ move · ←→/space adjust · tab section · K/J reorder · enter edit · esc close"}
          </text>
        </box>
      </Show>
    </box>
  )
}
