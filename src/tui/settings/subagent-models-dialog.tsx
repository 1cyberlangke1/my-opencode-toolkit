/**
 * 子代理模型白名单多选弹窗。
 *
 * 输入：TUI 上下文、文案、当前可用模型列表与已选模型白名单。
 * 输出：Promise<readonly string[] | undefined>（确认保存返回新列表，取消返回 undefined）。
 * 预期：支持即时搜索过滤、Enter / 鼠标单击快速勾选或取消 `[●]` / `[○]`、一键清空、Ctrl+S / 保存按钮落盘；
 *       已保存但当前不在线的模型仍展示并标注离线，便于随时取消勾选清理。
 */

import type { Context } from "@opencode/plugin/tui/context"
import { createMemo, createSignal, For, Show } from "solid-js"

import type { Messages } from "../../i18n/index.ts"
import type { AvailableModelInfo } from "../../shared/rpc.ts"
import { DialogButton, DialogShell, DialogText, runUnifiedDialog } from "./dialog-shell.tsx"
import { displayWidth, fitSingleLine, FocusTextarea } from "./ui-kit.tsx"

export type SubagentModelPickerItem = {
  readonly ref: string
  readonly detail: string
  readonly unavailable?: boolean
}

export type SubagentModelsDialogOptions = {
  readonly copy: Messages
  readonly availableModels: readonly AvailableModelInfo[]
  readonly selected: readonly string[]
}

/**
 * 输入：当前可用模型列表 + 已保存的白名单模型。
 * 输出：合并去重后的多选列表（已选且离线的模型排在末尾并标明离线，便于清理）。
 */
export function buildSubagentModelPickerItems(
  availableModels: readonly AvailableModelInfo[],
  selected: readonly string[],
  unavailableLabel: string,
): readonly SubagentModelPickerItem[] {
  const items: SubagentModelPickerItem[] = []
  const seen = new Set<string>()
  for (const model of availableModels) {
    const ref = `${model.providerID}/${model.id}`
    const lower = ref.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    const detail = model.name.length > 0 && model.name !== model.id ? model.name : ""
    items.push({ ref, detail })
  }
  for (const raw of selected) {
    const trimmed = raw.trim()
    if (trimmed.length === 0) continue
    const lower = trimmed.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    items.push({ ref: trimmed, detail: unavailableLabel, unavailable: true })
  }
  return items
}

/**
 * 输入：当前已选集合 + 目标模型引用。
 * 输出：切换后的新集合（大小写不敏感匹配，保留原大小写）。
 */
export function toggleSelectedModel(current: readonly string[], ref: string): readonly string[] {
  const targetLower = ref.toLowerCase()
  const exists = current.some((item) => item.toLowerCase() === targetLower)
  if (exists) {
    return current.filter((item) => item.toLowerCase() !== targetLower)
  }
  return [...current, ref]
}

/** 打开子代理允许模型多选弹窗。 */
export function showSubagentModelsDialog(
  context: Context,
  options: SubagentModelsDialogOptions,
): Promise<readonly string[] | undefined> {
  const { copy } = options
  const allItems = buildSubagentModelPickerItems(
    options.availableModels,
    options.selected,
    copy.menu.subagentModelGuardUnavailable,
  )

  return runUnifiedDialog<readonly string[] | undefined>(
    context,
    (value) => value === undefined,
    ({ finish, bindModal, dk, width }) => {
      const [selected, setSelected] = createSignal<readonly string[]>([...options.selected])
      const [cursor, setCursor] = createSignal(0)
      const [hoveredIdx, setHoveredIdx] = createSignal<number | undefined>(undefined)
      const [query, setQuery] = createSignal("")
      const theme = () => context.theme

      const selectedSet = createMemo(() => new Set(selected().map((item) => item.toLowerCase())))

      const filtered = createMemo(() => {
        const needle = query().trim().toLowerCase()
        if (needle.length === 0) return allItems
        return allItems.filter(
          (item) =>
            item.ref.toLowerCase().includes(needle) || item.detail.toLowerCase().includes(needle),
        )
      })

      const moveUp = () => setCursor((idx) => Math.max(0, idx - 1))
      const moveDown = () =>
        setCursor((idx) => Math.min(Math.max(0, filtered().length - 1), idx + 1))
      const toggleAt = (index: number) => {
        const item = filtered()[index]
        if (item === undefined) return
        setSelected((prev) => toggleSelectedModel(prev, item.ref))
      }
      const save = () => { finish([...selected()]) }

      bindModal((dialogCopy) => [
        ["up", dialogCopy.keyUp, moveUp],
        ["down", dialogCopy.keyDown, moveDown],
        ["enter", copy.menu.subagentModelGuardToggleKey, () => { toggleAt(cursor()); }],
        ["ctrl+s", copy.menu.subagentModelGuardSave, save],
        ["escape", dialogCopy.keyClose, () => { finish(undefined); }],
      ])

      const listHeight = () =>
        Math.max(1, Math.min(Math.max(1, filtered().length), Math.max(4, context.renderer.height - 14)))

      return (
        <DialogShell
          context={context}
          title={copy.menu.subagentModelGuardPickerTitle}
          width={width()}
          onClose={() => { finish(undefined); }}
          hint={copy.menu.subagentModelGuardPickerHint}
        >
          <DialogText context={context} text={copy.menu.subagentModelGuardPickerDesc} muted />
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
                placeholder={copy.menu.searchPlaceholder}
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
              {`${String(filtered().length)}/${String(allItems.length)}`}
            </text>
          </box>
          <scrollbox height={listHeight()} width="100%" flexShrink={1}>
            <Show
              when={filtered().length > 0}
              fallback={
                <box width="100%" height={1} paddingLeft={1} paddingRight={1} backgroundColor={theme().background.base}>
                  <text fg={theme().text.muted} wrapMode="none" selectable={false}>
                    {`  ${allItems.length === 0 ? copy.menu.subagentModelGuardEmpty : dk().emptySearch}`}
                  </text>
                </box>
              }
            >
              <For each={filtered()}>
                {(item, idx) => {
                  const active = () => idx() === cursor()
                  const hovered = () => hoveredIdx() === idx()
                  const highlighted = () => active() || hovered()
                  const checked = () => selectedSet().has(item.ref.toLowerCase())
                  const maxDetailCols = Math.max(8, width() - 2 - displayWidth(item.ref) - 12)
                  const markerFg = () =>
                    active()
                      ? theme().text.feedback.success.base
                      : hovered()
                        ? theme().text.feedback.info.base
                        : theme().text.muted
                  const checkFg = () =>
                    checked() ? theme().text.feedback.success.base : theme().text.muted
                  const titleFg = () =>
                    item.unavailable === true ? theme().text.feedback.warning.base : theme().text.base
                  return (
                    <box
                      flexDirection="row"
                      justifyContent="space-between"
                      width="100%"
                      height={1}
                      gap={2}
                      paddingLeft={1}
                      paddingRight={1}
                      backgroundColor={highlighted() ? theme().background.raised.high : theme().background.base}
                      onMouseOver={() => setHoveredIdx(idx())}
                      onMouseOut={() => { if (hoveredIdx() === idx()) setHoveredIdx(undefined) }}
                      onMouseUp={() => {
                        setCursor(idx())
                        toggleAt(idx())
                      }}
                    >
                      <box flexDirection="row" flexShrink={0}>
                        <text fg={markerFg()} wrapMode="none" selectable={false}>{active() ? "▸ " : "  "}</text>
                        <text fg={checkFg()} wrapMode="none" selectable={false}>{checked() ? "[●] " : "[○] "}</text>
                        <text fg={titleFg()} wrapMode="none" selectable={false}>{item.ref}</text>
                      </box>
                      <Show when={item.detail.length > 0}>
                        <text fg={theme().text.muted} wrapMode="none" selectable={false}>
                          {fitSingleLine(item.detail, maxDetailCols)}
                        </text>
                      </Show>
                    </box>
                  )
                }}
              </For>
            </Show>
          </scrollbox>
          <box flexDirection="row" justifyContent="flex-end" width="100%" gap={2} paddingLeft={1} paddingRight={1}>
            <Show when={selected().length > 0}>
              <DialogButton
                context={context}
                label={copy.menu.subagentModelGuardClear}
                accent="danger"
                onPress={() => setSelected([])}
              />
            </Show>
            <DialogButton
              context={context}
              label={copy.menu.subagentModelGuardCancel}
              mutedWhenIdle
              onPress={() => { finish(undefined); }}
            />
            <DialogButton
              context={context}
              label={`${copy.menu.subagentModelGuardSave} (${String(selected().length)})`}
              accent="success"
              active
              onPress={save}
            />
          </box>
        </DialogShell>
      )
    },
  )
}
