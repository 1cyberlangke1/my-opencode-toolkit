/**
 * 子代理模型白名单多选弹窗。
 *
 * 输入：TUI 上下文、文案、当前可用模型列表与已选模型白名单。
 * 输出：Promise<readonly string[] | undefined>（确认保存返回新列表，取消返回 undefined）。
 * 预期：
 *   - 已选模型置顶展示，支持 Tab 在「全部 / 仅看已选」间切换；
 *   - 窗口化渲染（只挂载当前视口行），500+ 模型下搜索/翻页零卡顿，键盘光标自动滚动跟随；
 *   - 支持 ↑↓ / PageUp / PageDown 移动、Enter / 鼠标单击勾选、Ctrl+A 全选/反选当前筛选、
 *     一键清理已下架不可用模型、一键清空、Ctrl+S / 保存按钮落盘。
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
 * 输出：合并去重后的多选列表；初始已选模型置顶（包含已下架的不可用条目），方便一眼核对与清理。
 */
export function buildSubagentModelPickerItems(
  availableModels: readonly AvailableModelInfo[],
  selected: readonly string[],
  unavailableLabel: string,
): readonly SubagentModelPickerItem[] {
  const initialSelectedSet = new Set(
    selected.map((raw) => raw.trim().toLowerCase()).filter((item) => item.length > 0),
  )
  const selectedItems: SubagentModelPickerItem[] = []
  const unselectedItems: SubagentModelPickerItem[] = []
  const seen = new Set<string>()

  for (const model of availableModels) {
    const ref = `${model.providerID}/${model.id}`
    const lower = ref.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    const detail = model.name.length > 0 && model.name !== model.id ? model.name : ""
    const item: SubagentModelPickerItem = { ref, detail }
    if (initialSelectedSet.has(lower)) selectedItems.push(item)
    else unselectedItems.push(item)
  }

  for (const raw of selected) {
    const trimmed = raw.trim()
    if (trimmed.length === 0) continue
    const lower = trimmed.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    selectedItems.push({ ref: trimmed, detail: unavailableLabel, unavailable: true })
  }

  return [...selectedItems, ...unselectedItems]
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

/**
 * 输入：当前已选集合 + 当前筛选命中的模型引用列表。
 * 输出：若筛选结果已全部选中则全部取消选中，否则全部加入选中（不影响筛选外的其它已选项）。
 */
export function toggleFilteredModels(
  current: readonly string[],
  filteredRefs: readonly string[],
): readonly string[] {
  if (filteredRefs.length === 0) return current
  const currentSet = new Set(current.map((item) => item.toLowerCase()))
  const allChecked = filteredRefs.every((ref) => currentSet.has(ref.toLowerCase()))
  if (allChecked) {
    const removeSet = new Set(filteredRefs.map((ref) => ref.toLowerCase()))
    return current.filter((item) => !removeSet.has(item.toLowerCase()))
  }
  const next = [...current]
  for (const ref of filteredRefs) {
    const lower = ref.toLowerCase()
    if (!currentSet.has(lower)) {
      currentSet.add(lower)
      next.push(ref)
    }
  }
  return next
}

/**
 * 输入：目标光标、当前窗口偏移、列表总数与视口行数。
 * 输出：保证光标落在可见窗口内的新偏移量。
 */
export function clampViewportOffset(
  cursor: number,
  offset: number,
  total: number,
  viewportSize: number,
): number {
  const maxOffset = Math.max(0, total - viewportSize)
  let next = Math.max(0, Math.min(offset, maxOffset))
  if (cursor < next) next = cursor
  else if (cursor >= next + viewportSize) next = cursor - viewportSize + 1
  return Math.max(0, Math.min(next, maxOffset))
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
  const unavailableSet = new Set(
    allItems.filter((item) => item.unavailable === true).map((item) => item.ref.toLowerCase()),
  )

  return runUnifiedDialog<readonly string[] | undefined>(
    context,
    (value) => value === undefined,
    ({ finish, bindModal, dk, width }) => {
      const [selected, setSelected] = createSignal<readonly string[]>([...options.selected])
      const [cursor, setCursor] = createSignal(0)
      const [scrollOffset, setScrollOffset] = createSignal(0)
      const [hoveredIdx, setHoveredIdx] = createSignal<number | undefined>(undefined)
      const [query, setQuery] = createSignal("")
      const [onlySelected, setOnlySelected] = createSignal(false)
      const theme = () => context.theme

      const selectedSet = createMemo(() => new Set(selected().map((item) => item.toLowerCase())))
      const unavailableSelectedCount = createMemo(
        () => selected().filter((item) => unavailableSet.has(item.toLowerCase())).length,
      )

      const filtered = createMemo(() => {
        const needle = query().trim().toLowerCase()
        const activeSelected = selectedSet()
        const filterSelected = onlySelected()
        return allItems.filter((item) => {
          if (filterSelected && !activeSelected.has(item.ref.toLowerCase())) return false
          if (needle.length === 0) return true
          return item.ref.toLowerCase().includes(needle) || item.detail.toLowerCase().includes(needle)
        })
      })

      const listHeight = () =>
        Math.max(1, Math.min(Math.max(1, filtered().length), Math.max(4, context.renderer.height - 14)))

      const moveTo = (nextCursor: number) => {
        const total = filtered().length
        const clamped = Math.max(0, Math.min(Math.max(0, total - 1), nextCursor))
        setCursor(clamped)
        setScrollOffset((prev) => clampViewportOffset(clamped, prev, total, listHeight()))
      }

      const moveUp = () => { moveTo(cursor() - 1) }
      const moveDown = () => { moveTo(cursor() + 1) }
      const pageUp = () => { moveTo(cursor() - Math.max(1, listHeight() - 1)) }
      const pageDown = () => { moveTo(cursor() + Math.max(1, listHeight() - 1)) }

      const toggleAt = (index: number) => {
        const item = filtered()[index]
        if (item === undefined) return
        setSelected((prev) => toggleSelectedModel(prev, item.ref))
      }

      const toggleFilterMode = () => {
        setOnlySelected((prev) => !prev)
        setCursor(0)
        setScrollOffset(0)
      }

      const toggleAllFiltered = () => {
        const refs = filtered().map((item) => item.ref)
        setSelected((prev) => toggleFilteredModels(prev, refs))
      }

      const pruneUnavailable = () => {
        setSelected((prev) => prev.filter((item) => !unavailableSet.has(item.toLowerCase())))
      }

      const save = () => { finish([...selected()]) }

      const visibleWindow = createMemo(() => {
        const list = filtered()
        const height = listHeight()
        const offset = clampViewportOffset(cursor(), scrollOffset(), list.length, height)
        return {
          offset,
          items: list.slice(offset, offset + height),
        }
      })

      bindModal((dialogCopy) => [
        ["up", dialogCopy.keyUp, moveUp],
        ["down", dialogCopy.keyDown, moveDown],
        ["pageup", dialogCopy.keyUp, pageUp],
        ["pagedown", dialogCopy.keyDown, pageDown],
        ["tab", copy.menu.subagentModelGuardFilterSelected, toggleFilterMode],
        ["ctrl+a", copy.menu.subagentModelGuardToggleAllKey, toggleAllFiltered],
        ["enter", copy.menu.subagentModelGuardToggleKey, () => { toggleAt(cursor()); }],
        ["ctrl+s", copy.menu.subagentModelGuardSave, save],
        ["escape", dialogCopy.keyClose, () => { finish(undefined); }],
      ])

      const countSummary = () => {
        const list = filtered()
        const height = listHeight()
        if (list.length > height) {
          const start = visibleWindow().offset + 1
          const end = Math.min(list.length, visibleWindow().offset + height)
          return `${String(start)}-${String(end)}/${String(list.length)}`
        }
        return `${String(list.length)}/${String(allItems.length)}`
      }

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
                  setScrollOffset(0)
                }}
              />
            </box>
            <text
              flexShrink={0}
              fg={onlySelected() ? theme().text.feedback.info.base : theme().text.muted}
              wrapMode="none"
              selectable={false}
              onMouseUp={toggleFilterMode}
            >
              {`[${onlySelected() ? copy.menu.subagentModelGuardFilterSelected : copy.menu.subagentModelGuardFilterAll}]`}
            </text>
            <text
              flexShrink={0}
              fg={filtered().length === 0 ? theme().text.feedback.warning.base : theme().text.muted}
              wrapMode="none"
              selectable={false}
            >
              {countSummary()}
            </text>
          </box>
          <box flexDirection="column" height={listHeight()} width="100%" flexShrink={1}>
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
              <For each={visibleWindow().items}>
                {(item, localIdx) => {
                  const absoluteIdx = () => visibleWindow().offset + localIdx()
                  const active = () => absoluteIdx() === cursor()
                  const hovered = () => hoveredIdx() === absoluteIdx()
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
                      onMouseOver={() => setHoveredIdx(absoluteIdx())}
                      onMouseOut={() => { if (hoveredIdx() === absoluteIdx()) setHoveredIdx(undefined) }}
                      onMouseUp={() => {
                        moveTo(absoluteIdx())
                        toggleAt(absoluteIdx())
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
          </box>
          <box flexDirection="row" justifyContent="flex-end" width="100%" gap={2} paddingLeft={1} paddingRight={1}>
            <Show when={unavailableSelectedCount() > 0}>
              <DialogButton
                context={context}
                label={copy.menu.subagentModelGuardPruneBtn(unavailableSelectedCount())}
                accent="info"
                onPress={pruneUnavailable}
              />
            </Show>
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
