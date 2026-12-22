/**
 * 子代理模型白名单多选弹窗（支持思考强度 `#variant` 展开选择、全选、反选）。
 *
 * 输入：TUI 上下文、文案、当前可用模型列表与已选模型白名单。
 * 输出：Promise<readonly string[] | undefined>（确认保存返回新列表，取消返回 undefined）。
 * 预期：
 *   - 已选模型（含部分选思考强度的模型）置顶展示，支持 Tab 在「全部 / 仅看已选」间切换；
 *   - 带思考强度的模型勾选时默认全选（规范保存为 `provider/model`），可按 →/← 或点击右侧悬浮徽章展开逐项调整；
 *   - 窗口化渲染（只挂载当前视口行），500+ 模型下搜索/翻页零卡顿，键盘光标与滚轮自动滚动跟随；
 *   - 支持全选（Ctrl+A / 按钮）、反选（Ctrl+I / 按钮）、清理不可用、清空、保存，全控件统一悬浮变色。
 */

import type { Context } from "@opencode/plugin/tui/context"
import { createMemo, createSignal, For, Show } from "solid-js"

import type { Messages } from "../../i18n/index.ts"
import type { AvailableModelInfo } from "../../shared/rpc.ts"
import { clampViewportOffset } from "../layout.ts"
import { DialogButton, DialogShell, DialogText, runUnifiedDialog } from "./dialog-shell.tsx"
import {
  buildSubagentModelPickerItems,
  buildVisiblePickerRows,
  filterSubagentModelItems,
  getModelSelectionState,
  invertFilteredModels,
  toggleFilteredModels,
  toggleModelVariant,
  toggleSelectedModel,
} from "./subagent-models-helpers.ts"
import { ModelWithVariantsRow, VariantOptionRow } from "./subagent-models-rows.tsx"
import { displayWidth } from "./ui-kit.tsx"
import { DialogEmptyRow, DialogOptionRow, HoverButton, SearchBar, wheelScrollHandler } from "./ui-primitives.tsx"

export {
  buildSubagentModelPickerItems,
  clampViewportOffset,
  getModelSelectionState,
  invertFilteredModels,
  toggleFilteredModels,
  toggleModelVariant,
  toggleSelectedModel,
}

type SubagentModelsDialogOptions = {
  readonly copy: Messages
  readonly availableModels: readonly AvailableModelInfo[]
  readonly selected: readonly string[]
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
      const [expandedKeys, setExpandedKeys] = createSignal<ReadonlySet<string>>(new Set())
      const theme = () => context.theme

      const unavailableSelectedCount = createMemo(
        () => selected().filter((item) => unavailableSet.has(item.trim().toLowerCase())).length,
      )

      const filteredItems = createMemo(() =>
        filterSubagentModelItems(allItems, selected(), query(), onlySelected()),
      )

      const visibleRows = createMemo(() => buildVisiblePickerRows(filteredItems(), expandedKeys()))

      const listHeight = () => {
        const rawH = context.renderer.height
        const safeH = Number.isFinite(rawH) && rawH > 0 ? rawH : 24
        return Math.max(1, Math.min(Math.max(1, visibleRows().length), Math.max(4, safeH - 14)))
      }

      const moveTo = (nextCursor: number) => {
        const total = visibleRows().length
        const clamped = Math.max(0, Math.min(Math.max(0, total - 1), nextCursor))
        setCursor(clamped)
        setScrollOffset((prev) => clampViewportOffset(clamped, prev, total, listHeight()))
      }

      const moveUp = () => { moveTo(cursor() - 1) }
      const moveDown = () => { moveTo(cursor() + 1) }
      const pageUp = () => { moveTo(cursor() - Math.max(1, listHeight() - 1)) }
      const pageDown = () => { moveTo(cursor() + Math.max(1, listHeight() - 1)) }

      const clampCursor = () => {
        const total = visibleRows().length
        const next = Math.max(0, Math.min(Math.max(0, total - 1), cursor()))
        if (next !== cursor()) setCursor(next)
        setScrollOffset((prev) => clampViewportOffset(next, prev, total, listHeight()))
      }

      const setExpanded = (key: string, open: boolean) => {
        setExpandedKeys((prev) => {
          if (prev.has(key) === open) return prev
          const next = new Set(prev)
          if (open) next.add(key)
          else next.delete(key)
          return next
        })
        clampCursor()
      }

      const toggleExpandByKey = (key: string) => {
        setExpanded(key, !expandedKeys().has(key))
      }

      const expandCurrent = () => {
        const row = visibleRows()[cursor()]
        if (row?.kind !== "model") return
        if ((row.item.variants?.length ?? 0) === 0) return
        setExpanded(row.key, true)
      }

      const collapseCurrent = () => {
        const row = visibleRows()[cursor()]
        if (row === undefined) return
        if (row.kind === "variant") {
          const parentKey = row.parentRef.toLowerCase()
          const parentIdx = visibleRows().findIndex((r) => r.kind === "model" && r.key === parentKey)
          setExpanded(parentKey, false)
          if (parentIdx >= 0) moveTo(parentIdx)
          return
        }
        if (expandedKeys().has(row.key)) setExpanded(row.key, false)
      }

      const toggleAt = (index: number) => {
        const row = visibleRows()[index]
        if (row === undefined) return
        if (row.kind === "model") {
          setSelected((prev) => toggleSelectedModel(prev, row.item.ref, row.item.variants))
        } else {
          setSelected((prev) => toggleModelVariant(prev, row.parentRef, row.variant, row.allVariants))
        }
        clampCursor()
      }

      const toggleFilterMode = () => {
        setOnlySelected((prev) => !prev)
        setCursor(0)
        setScrollOffset(0)
      }

      const toggleAllFiltered = () => {
        setSelected((prev) => toggleFilteredModels(prev, filteredItems()))
        clampCursor()
      }

      const invertAllFiltered = () => {
        setSelected((prev) => invertFilteredModels(prev, filteredItems()))
        clampCursor()
      }

      const pruneUnavailable = () => {
        setSelected((prev) => prev.filter((item) => !unavailableSet.has(item.trim().toLowerCase())))
        clampCursor()
      }

      const save = () => { finish([...selected()]) }

      const allFilteredSelected = createMemo(() => {
        const list = filteredItems()
        if (list.length === 0) return false
        const current = selected()
        return list.every((item) => getModelSelectionState(current, item.ref, item.variants).status === "all")
      })

      const visibleWindow = createMemo(() => {
        const list = visibleRows()
        const height = listHeight()
        const offset = clampViewportOffset(cursor(), scrollOffset(), list.length, height)
        return { offset, items: list.slice(offset, offset + height) }
      })

      bindModal((dialogCopy) => [
        ["up", dialogCopy.keyUp, moveUp],
        ["down", dialogCopy.keyDown, moveDown],
        ["pageup", dialogCopy.keyUp, pageUp],
        ["pagedown", dialogCopy.keyDown, pageDown],
        ["right", copy.menu.subagentModelGuardExpandKey, expandCurrent],
        ["left", copy.menu.subagentModelGuardExpandKey, collapseCurrent],
        ["tab", copy.menu.subagentModelGuardFilterSelected, toggleFilterMode],
        ["ctrl+a", copy.menu.subagentModelGuardToggleAllKey, toggleAllFiltered],
        ["ctrl+i", copy.menu.subagentModelGuardInvertKey, invertAllFiltered],
        ["enter", copy.menu.subagentModelGuardToggleKey, () => { toggleAt(cursor()); }],
        ["ctrl+s", copy.menu.subagentModelGuardSave, save],
        ["escape", dialogCopy.keyClose, () => { finish(undefined); }],
      ])

      const countSummary = () => {
        const list = visibleRows()
        const height = listHeight()
        if (list.length > height) {
          const start = visibleWindow().offset + 1
          const end = Math.min(list.length, visibleWindow().offset + height)
          return `${String(start)}-${String(end)}/${String(list.length)}`
        }
        return `${String(filteredItems().length)}/${String(allItems.length)}`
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
          <SearchBar
            context={context}
            value={query()}
            placeholder={copy.menu.searchPlaceholder}
            onChange={(text) => {
              setQuery(text)
              setCursor(0)
              setScrollOffset(0)
            }}
            rightExtra={
              width() >= 56 ? (
                <box flexDirection="row" gap={1} flexShrink={0}>
                  <HoverButton
                    context={context}
                    label={`[${onlySelected() ? copy.menu.subagentModelGuardFilterSelected : copy.menu.subagentModelGuardFilterAll}]`}
                    active={onlySelected()}
                    idleBg={theme().background.raised.high}
                    onPress={toggleFilterMode}
                  />
                  <HoverButton
                    context={context}
                    label={`[${copy.menu.subagentModelGuardSelectAll}]`}
                    active={allFilteredSelected()}
                    idleBg={theme().background.raised.high}
                    onPress={toggleAllFiltered}
                  />
                  <HoverButton
                    context={context}
                    label={`[${copy.menu.subagentModelGuardInvert}]`}
                    idleBg={theme().background.raised.high}
                    onPress={invertAllFiltered}
                  />
                </box>
              ) : undefined
            }
            countText={countSummary()}
            countEmpty={visibleRows().length === 0}
          />
          <Show when={width() < 56}>
            <box flexDirection="row" gap={1} flexShrink={0} flexWrap="wrap">
              <HoverButton
                context={context}
                label={`[${onlySelected() ? copy.menu.subagentModelGuardFilterSelected : copy.menu.subagentModelGuardFilterAll}]`}
                active={onlySelected()}
                idleBg={theme().background.raised.high}
                onPress={toggleFilterMode}
              />
              <HoverButton
                context={context}
                label={`[${copy.menu.subagentModelGuardSelectAll}]`}
                active={allFilteredSelected()}
                idleBg={theme().background.raised.high}
                onPress={toggleAllFiltered}
              />
              <HoverButton
                context={context}
                label={`[${copy.menu.subagentModelGuardInvert}]`}
                idleBg={theme().background.raised.high}
                onPress={invertAllFiltered}
              />
            </box>
          </Show>
          <box
            flexDirection="column"
            height={listHeight()}
            width="100%"
            flexShrink={1}
            onMouseScroll={wheelScrollHandler((delta) => { moveTo(cursor() + delta) })}
          >
            <Show
              when={visibleRows().length > 0}
              fallback={<DialogEmptyRow theme={theme} text={allItems.length === 0 ? copy.menu.subagentModelGuardEmpty : dk().emptySearch} />}
            >
              <For each={visibleWindow().items}>
                {(row, localIdx) => {
                  const absoluteIdx = () => visibleWindow().offset + localIdx()
                  const active = () => absoluteIdx() === cursor()
                  const hovered = () => hoveredIdx() === absoluteIdx()
                  if (row.kind === "variant") {
                    const checked = () =>
                      getModelSelectionState(selected(), row.parentRef, row.allVariants).selectedVariants.some(
                        (v) => v.toLowerCase() === row.variant.toLowerCase(),
                      )
                    return (
                      <VariantOptionRow
                        theme={theme}
                        variant={row.variant}
                        isLast={row.isLast}
                        checked={checked}
                        active={active}
                        hovered={hovered}
                        hoverKey={absoluteIdx}
                        hoveredKey={hoveredIdx}
                        setHoveredKey={setHoveredIdx}
                        onPress={() => {
                          moveTo(absoluteIdx())
                          toggleAt(absoluteIdx())
                        }}
                      />
                    )
                  }
                  const item = row.item
                  const state = () => getModelSelectionState(selected(), item.ref, item.variants)
                  if (item.variants !== undefined && item.variants.length > 0) {
                    const expanded = () => expandedKeys().has(row.key)
                    return (
                      <ModelWithVariantsRow
                        context={context}
                        copy={copy}
                        item={item}
                        state={state}
                        expanded={expanded}
                        active={active}
                        hovered={hovered}
                        hoverKey={absoluteIdx}
                        hoveredKey={hoveredIdx}
                        setHoveredKey={setHoveredIdx}
                        width={width}
                        onToggleModel={() => {
                          moveTo(absoluteIdx())
                          toggleAt(absoluteIdx())
                        }}
                        onToggleExpand={() => {
                          moveTo(absoluteIdx())
                          toggleExpandByKey(row.key)
                        }}
                      />
                    )
                  }
                  const checked = () => state().status === "all"
                  const hasDetail = item.detail.length > 0
                  const innerRowCols = () => Math.max(12, width() - 12)
                  const maxTitleCols = () =>
                    hasDetail ? Math.max(12, Math.floor(innerRowCols() * 0.65)) : innerRowCols()
                  const renderedTitleCols = () => Math.min(displayWidth(item.ref), maxTitleCols())
                  const maxDetailCols = () => Math.max(0, innerRowCols() - renderedTitleCols() - 2)
                  const checkFg = () => (checked() ? theme().text.feedback.success.base : theme().text.muted)
                  const titleFg = () => (item.unavailable === true ? theme().text.feedback.warning.base : theme().text.base)
                  return (
                    <DialogOptionRow
                      theme={theme}
                      active={active}
                      hovered={hovered}
                      hoverKey={absoluteIdx}
                      hoveredKey={hoveredIdx}
                      setHoveredKey={setHoveredIdx}
                      onPress={() => {
                        moveTo(absoluteIdx())
                        toggleAt(absoluteIdx())
                      }}
                      prefix={checked() ? "[●] " : "[○] "}
                      prefixFg={checkFg}
                      title={item.ref}
                      titleFg={titleFg}
                      maxTitleCols={maxTitleCols}
                      detail={item.detail}
                      maxDetailCols={maxDetailCols}
                    />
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
                onPress={() => { setSelected([]); clampCursor() }}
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
    undefined,
    { dialogSize: "large" },
  )
}
