/**
 * 通用单窗双栏 TUI 设置面板组件。
 *
 * 输入：TUI 上下文、标题、分页树、可选更新徽章、本地化文案与初始分页 ID。
 * 输出：单窗双栏 SolidJS 设置中心（严格单行防折行、全控件悬浮变色、延迟子弹窗防闪退、全量 i18n）。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, onCleanup, For, Show } from "solid-js"

import { resolveMessages } from "../../i18n/index.ts"
import { getActiveDialogLocale, resolveDialogWidth } from "./dialog-shell.tsx"
import { displayWidth, fitSingleLine } from "../../shared/display-width.ts"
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
import { SettingsPickerView, type PickerState } from "./ui-picker.tsx"
import {
  bindKeys,
  defaultUiCopy,
  FocusTextarea,
  INLINE_CYCLE_LIMIT,
  keyedHoverProps,
  NAV_WIDTH,
  SettingsHeaderBar,
  WIDE_BREAKPOINT,
  type SettingsUiCopy,
} from "./ui-primitives.tsx"
import { SettingsRowItem } from "./ui-row.tsx"

export { displayWidth, fitSingleLine, FocusTextarea }

type InlineEditState =
  | { readonly kind: "stepper"; readonly row: StepperRow }
  | { readonly kind: "text"; readonly row: TextRow }

type SettingsPanelProps = {
  readonly context: Context
  readonly title: string
  readonly tabs: () => readonly SettingsTab[]
  readonly updateBadge?: () => HeaderUpdateBadge | undefined
  readonly uiCopy?: () => SettingsUiCopy
  readonly dialogCopy?: () => ReturnType<typeof resolveMessages>["dialog"]
  readonly initialTabId?: string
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

  const [badgeHovered, setBadgeHovered] = createSignal<boolean>(false)
  const [hoveredTabId, setHoveredTabId] = createSignal<string | undefined>(undefined)
  const [hoveredRowId, setHoveredRowId] = createSignal<string | undefined>(undefined)
  const [hoveredSeg, setHoveredSeg] = createSignal<string | undefined>(undefined)
  const [hoveredStep, setHoveredStep] = createSignal<string | undefined>(undefined)
  const [hoveredPickerIdx, setHoveredPickerIdx] = createSignal<number | undefined>(undefined)

  let listBox: ScrollBoxRenderable | undefined
  let editArea: TextareaRenderable | undefined
  let subDialogPending = false, disposed = false
  let subDialogTimer: ReturnType<typeof setTimeout> | undefined
  let closeTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleClose = (): void => {
    if (disposed || closeTimer !== undefined) return
    closeTimer = setTimeout(() => {
      closeTimer = undefined
      if (!disposed) props.context.ui.dialog.clear()
    }, 0)
  }
  onCleanup(() => {
    disposed = true
    if (subDialogTimer !== undefined) {
      clearTimeout(subDialogTimer)
      subDialogTimer = undefined
      subDialogPending = false
    }
    if (closeTimer !== undefined) {
      clearTimeout(closeTimer)
      closeTimer = undefined
    }
  })

  const uiCopy = createMemo<SettingsUiCopy>(() => props.uiCopy?.() ?? defaultUiCopy())

  const deferSubDialog = (task: () => void | Promise<void>): void => {
    if (subDialogPending || disposed) return
    subDialogPending = true
    subDialogTimer = setTimeout(() => {
      subDialogTimer = undefined
      if (disposed) { subDialogPending = false; return }
      void Promise.resolve()
        .then(task)
        .catch((err: unknown) => {
          if (!disposed) {
            const msg = err instanceof Error ? err.message : String(err)
            props.context.ui.toast.show({ message: msg, variant: "error" })
          }
        })
        .finally(() => { subDialogPending = false })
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
    const raw = editArea !== undefined && !editArea.isDestroyed ? editArea.plainText : editText()
    if (current.kind === "stepper") {
      const parsed = current.row.parse(raw)
      if (parsed === undefined) {
        setEditError(uiCopy().invalidInput)
        return
      }
      setEditing(undefined)
      editArea = undefined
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
    editArea = undefined
    setEditError(undefined)
    void current.row.onCommit(raw)
  }

  const cycleRow = (row: Extract<SettingsRow, { kind: "segment" | "select" }>, delta: -1 | 1): void => {
    const next = cycleValue(row.options, row.value, delta)
    if (next !== undefined) void row.onChange(next)
  }

  const activateRow = (row: SettingsRow): void => {
    if (row.kind === "header" || row.kind === "note") return
    if (row.kind === "toggle") { void row.onToggle(); return }
    if (row.kind === "segment") { cycleRow(row, 1); return }
    if (row.kind === "select") {
      openPicker({ title: row.label, current: row.value, options: row.options, onPick: (value) => row.onChange(value) })
      return
    }
    if (row.kind === "stepper" || row.kind === "text") { startInlineEdit(row); return }
    deferSubDialog(() => row.onRun())
  }

  const adjustRow = (row: SettingsRow, delta: -1 | 1): void => {
    if (row.kind === "toggle") { void row.onToggle(); return }
    if (row.kind === "segment" || (row.kind === "select" && row.options.length <= INLINE_CYCLE_LIMIT)) {
      cycleRow(row, delta)
      return
    }
    if (row.kind === "stepper") void row.onStep(delta)
  }

  props.context.keymap.layer(() => {
    const dk = props.dialogCopy?.() ?? resolveMessages(getActiveDialogLocale()).dialog
    const adjust = (delta: -1 | 1) => {
      const row = focusedRow()
      if (row !== undefined) adjustRow(row, delta)
    }
    const activate = () => {
      const row = focusedRow()
      if (row !== undefined) activateRow(row)
    }
    return {
      mode: "modal",
      enabled: editing() === undefined && picker() === undefined,
      priority: 10,
      commands: bindKeys(dk.groupSettings, [
        ["up", dk.keyUp, () => { moveCursor(-1); }],
        ["k", dk.keyUp, () => { moveCursor(-1); }],
        ["down", dk.keyDown, () => { moveCursor(1); }],
        ["j", dk.keyDown, () => { moveCursor(1); }],
        ["left", dk.keyAdjustMinus, () => { adjust(-1); }],
        ["h", dk.keyAdjustMinus, () => { adjust(-1); }],
        ["right", dk.keyAdjustPlus, () => { adjust(1); }],
        ["l", dk.keyAdjustPlus, () => { adjust(1); }],
        ["space", dk.keyToggle, activate],
        ["enter", dk.keyActivate, activate],
        ["tab", dk.keyNextTab, () => { switchTab(1); }],
        ["shift+tab", dk.keyPrevTab, () => { switchTab(-1); }],
        [
          "u",
          dk.keyUpdate,
          () => {
            const badge = props.updateBadge?.()
            if (badge !== undefined) deferSubDialog(() => badge.onTrigger())
          },
        ],
        ["escape", dk.keyClose, scheduleClose],
      ]),
    }
  })

  props.context.keymap.layer(() => {
    const dk = props.dialogCopy?.() ?? resolveMessages(getActiveDialogLocale()).dialog
    return {
      mode: "modal",
      enabled: editing() !== undefined,
      priority: 20,
      commands: bindKeys(dk.groupSettings, [
        ["enter", dk.keyCommit, commitInlineEdit],
        ["escape", dk.keyCancelEdit, () => { setEditing(undefined); editArea = undefined; setEditError(undefined) }],
      ]),
    }
  })

  props.context.keymap.layer(() => {
    const dk = props.dialogCopy?.() ?? resolveMessages(getActiveDialogLocale()).dialog
    return {
      mode: "modal",
      enabled: picker() !== undefined,
      priority: 20,
      commands: bindKeys(dk.groupSettings, [
        ["up", dk.keyUp, () => setPickerIndex((idx) => Math.max(0, idx - 1))],
        [
          "down",
          dk.keyDown,
          () => {
            const max = Math.max(0, filteredPickerOptions().length - 1)
            setPickerIndex((idx) => Math.min(max, idx + 1))
          },
        ],
        [
          "enter",
          dk.keySelect,
          () => {
            const current = picker()
            const chosen = filteredPickerOptions()[pickerIndex()]
            if (current === undefined || chosen === undefined) return
            setPicker(undefined)
            void current.onPick(chosen.value)
          },
        ],
        ["escape", dk.keyClose, () => { setPicker(undefined); }],
      ]),
    }
  })

  const isWide = createMemo(() => props.context.renderer.width >= WIDE_BREAKPOINT)

  const listWidth = createMemo(() => {
    const raw = props.context.renderer.width
    const width = Number.isFinite(raw) && raw > 0 ? raw : 84
    const dialogWidth = resolveDialogWidth(props.context)
    return isWide() ? Math.max(20, dialogWidth - NAV_WIDTH - 8) : Math.max(18, dialogWidth - (width < 50 ? 2 : 6))
  })

  const bodyHeight = createMemo(() => {
    const rawH = props.context.renderer.height
    const safeH = Number.isFinite(rawH) && rawH > 0 ? rawH : 24
    return Math.max(10, Math.min(24, safeH - 10))
  })

  const footerText = createMemo(() => {
    if (picker() !== undefined) return uiCopy().footerHintPicker
    if (editing() !== undefined) return uiCopy().footerHintEditing
    return uiCopy().footerHint
  })

  return (
    <box flexDirection="column" width="100%" paddingLeft={2} paddingRight={2} paddingBottom={1} gap={1}>
      <SettingsHeaderBar
        context={props.context}
        title={props.title}
        updateBadge={props.updateBadge}
        badgeHovered={badgeHovered}
        setBadgeHovered={setBadgeHovered}
        onTriggerBadge={(badge) => { deferSubDialog(() => badge.onTrigger()) }}
        onClose={scheduleClose}
      />

      <Show when={picker()}>
        {(current) => (
          <SettingsPickerView
            context={props.context}
            current={current}
            height={bodyHeight}
            query={pickerQuery}
            placeholder={() => uiCopy().searchPlaceholder}
            options={filteredPickerOptions}
            pickerIndex={pickerIndex}
            hoveredPickerIdx={hoveredPickerIdx}
            onQueryChange={(text) => { setPickerQuery(text); setPickerIndex(0) }}
            onHover={setHoveredPickerIdx}
            onPick={(value) => {
              const p = picker()
              if (p === undefined) return
              setPicker(undefined)
              void p.onPick(value)
            }}
          />
        )}
      </Show>

      <Show when={picker() === undefined}>
        <box flexDirection={isWide() ? "row" : "column"} gap={isWide() ? 2 : 1} height={bodyHeight()} width="100%">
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
                    backgroundColor={selected() || hovered() ? theme.background.raised.high : theme.background.base}
                    {...keyedHoverProps(tab.id, hoveredTabId, setHoveredTabId)}
                    onMouseUp={() => { setTabId(tab.id) }}
                  >
                    <text
                      fg={selected() ? theme.text.base : hovered() ? theme.text.feedback.info.base : theme.text.muted}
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

          <scrollbox ref={(node: ScrollBoxRenderable) => { listBox = node }} flexGrow={1} width="100%">
            <For each={rows()}>
              {(row, idx) => (
                <SettingsRowItem
                  context={props.context}
                  row={row}
                  idx={idx}
                  focusedIndex={focusedIndex}
                  hoveredRowId={hoveredRowId}
                  setHoveredRowId={setHoveredRowId}
                  listWidth={listWidth}
                  hoveredSeg={hoveredSeg}
                  setHoveredSeg={setHoveredSeg}
                  hoveredStep={hoveredStep}
                  setHoveredStep={setHoveredStep}
                  onActivate={(index, target) => {
                    setCursor(index)
                    activateRow(target)
                  }}
                  onStartInlineEdit={startInlineEdit}
                />
              )}
            </For>
          </scrollbox>
        </box>

        <Show when={editing()}>
          {(current) => (
            <box flexDirection="row" gap={1} paddingLeft={1} paddingRight={1} width="100%">
              <text fg={theme.text.base} wrapMode="none" flexShrink={0}><b>{`${current().row.label}:`}</b></text>
              <FocusTextarea
                context={props.context}
                value={editText()}
                placeholder={current().row.placeholder ?? ""}
                refCb={(node) => { editArea = node }}
                onChange={(text) => { setEditText(text); setEditError(undefined) }}
              />
              <Show when={editError() !== undefined}>
                <text fg={theme.text.feedback.error.base} wrapMode="none" selectable={false}>{editError()}</text>
              </Show>
            </box>
          )}
        </Show>
      </Show>

      <box flexDirection="row" width="100%" paddingLeft={1}>
        <text fg={theme.text.muted} wrapMode="word" selectable={false}>{footerText()}</text>
      </box>
    </box>
  )
}
