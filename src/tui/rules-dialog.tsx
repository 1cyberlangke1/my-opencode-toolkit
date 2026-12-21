/**
 * `/rules` 规则文件管理 TUI 弹窗（管理全局/项目/子目录 AGENTS.md、CLAUDE.md 与 instructions）。
 *
 * 输入：TUI 上下文、国际化文案与规则读写/外部打开回调。
 * 输出：全屏浮动大弹窗（挂载至 `app` 槽位，高度紧凑自适应），复用公共 `SearchBar`、`HoverButton`、`CloseButton`、`wheelScrollHandler`。
 * 预期：
 *   - 左侧展示按加载优先级排列的全部规则层级、行数与估算 token；
 *   - 右侧支持带行号预览、滚轮/翻页滚动、原地多行编辑（Ctrl+S 原子保存）、一键按模板新建与一键外部编辑器打开；
 *   - 宽屏双栏、窄屏单栏切换，所有可交互控件带悬停变色反馈。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { MouseEvent, TextareaRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"

import type { Messages } from "../i18n/index.ts"
import { displayWidth, fitSingleLine } from "../shared/display-width.ts"
import type {
  RuleEntry,
  RuleOpenExternalResult,
  RuleSaveResult,
  RuleScope,
  RulesListData,
  RuleStatus,
} from "../shared/rpc-rules.ts"
import {
  defaultRuleTemplate,
  filterRuleEntries,
  formatRuleTokens,
  formatRuleUpdatedAt,
  resolveRulesLayout,
  wrapPreviewLines,
} from "./rules-model.ts"
import {
  bindKeys,
  blurFocusedRenderable,
  CloseButton,
  HoverButton,
  pushModalKeymapMode,
  SearchBar,
  wheelScrollHandler,
} from "./settings/ui-primitives.tsx"

export type RulesDialogProps = {
  readonly context: Context
  readonly copy: () => Messages
  readonly initialData: RulesListData
  readonly locale: () => "zh" | "en"
  readonly onRefresh: () => Promise<RulesListData>
  readonly onSave: (path: string, content: string) => Promise<RuleSaveResult>
  readonly onOpenExternal: (path: string) => Promise<RuleOpenExternalResult>
  readonly onClose: () => void
}

type RulesOpenOptions = {
  readonly context: Context
  readonly copy: () => Messages
  readonly locale: () => "zh" | "en"
  readonly loadRules: () => Promise<RulesListData>
  readonly saveRule: (path: string, content: string) => Promise<RuleSaveResult>
  readonly openExternal: (path: string) => Promise<RuleOpenExternalResult>
}

function scopeLabel(scope: RuleScope, r: Messages["rules"]): string {
  if (scope === "global") return r.scopeGlobal
  if (scope === "project") return r.scopeProject
  if (scope === "nested") return r.scopeNested
  return r.scopeInstruction
}

function statusLabel(status: RuleStatus, r: Messages["rules"]): string {
  if (status === "active") return r.statusActive
  if (status === "fallback") return r.statusFallback
  if (status === "lazy") return r.statusLazy
  if (status === "url") return r.statusUrl
  return r.statusMissing
}

function scopeBadgeColors(
  scope: RuleScope,
  status: RuleStatus,
  theme: Context["theme"],
): { readonly fg: Context["theme"]["text"]["base"] | string; readonly bg: Context["theme"]["background"]["base"] | string } {
  if (status === "missing") {
    return { fg: theme.text.muted, bg: theme.background.raised.high }
  }
  if (scope === "global") {
    return { fg: theme.text.feedback.info.base, bg: theme.background.raised.high }
  }
  if (scope === "project") {
    return { fg: theme.text.feedback.success.base, bg: theme.background.raised.high }
  }
  if (scope === "nested") {
    return { fg: theme.text.feedback.warning.base, bg: theme.background.raised.high }
  }
  return { fg: theme.text.base, bg: theme.background.raised.high }
}

const SCOPE_BADGE_WIDTH = 8

/** 将层级标签按真实终端显示宽度居中补齐到固定列宽，保证列表每一行严格对齐。 */
function padScopeBadge(label: string): string {
  const fitted = fitSingleLine(label, SCOPE_BADGE_WIDTH - 2)
  const w = displayWidth(fitted)
  const pad = Math.max(0, SCOPE_BADGE_WIDTH - w)
  const left = Math.floor(pad / 2)
  const right = pad - left
  return `${" ".repeat(left)}${fitted}${" ".repeat(right)}`
}

export function RulesDialogView(props: RulesDialogProps) {
  const [data, setData] = createSignal<RulesListData>(props.initialData)
  const [query, setQuery] = createSignal("")
  const [searchFocused, setSearchFocused] = createSignal(false)
  const [selectedPath, setSelectedPath] = createSignal<string | undefined>(
    props.initialData.entries[0]?.path,
  )
  const [listScroll, setListScroll] = createSignal(0)
  const [previewScroll, setPreviewScroll] = createSignal(0)
  const [hoveredPath, setHoveredPath] = createSignal<string | undefined>(undefined)
  const [narrowPane, setNarrowPane] = createSignal<"list" | "detail">("list")
  const [editing, setEditing] = createSignal(false)
  const [draft, setDraft] = createSignal("")
  const [busy, setBusy] = createSignal(false)

  let editorRef: TextareaRenderable | undefined

  const theme = () => props.context.theme
  const r = () => props.copy().rules

  const popModalMode = pushModalKeymapMode(props.context)
  onCleanup(() => {
    popModalMode?.()
  })

  onMount(() => {
    blurFocusedRenderable(props.context)
    setTimeout(() => {
      if (!searchFocused() && !editing()) blurFocusedRenderable(props.context)
    }, 10)
  })

  const filtered = createMemo(() => filterRuleEntries(data().entries, query()))

  const selectedIndex = createMemo(() => {
    const list = filtered()
    if (list.length === 0) return -1
    const cur = selectedPath()
    const idx = cur === undefined ? -1 : list.findIndex((item) => item.path === cur)
    return idx >= 0 ? idx : 0
  })

  const selectedEntry = createMemo<RuleEntry | undefined>(() => {
    const list = filtered()
    const idx = selectedIndex()
    return idx >= 0 ? list[idx] : undefined
  })

  // 两段式无环高度计算：先算水平布局，再按左右栏内容行数紧凑收敛总高。
  const baseLayout = createMemo(() =>
    resolveRulesLayout(props.context.renderer.width, props.context.renderer.height),
  )

  const previewLines = createMemo(() => {
    const entry = selectedEntry()
    if (entry === undefined || !entry.exists || entry.status === "url") return []
    const gutter = 6
    const maxCols = Math.max(16, baseLayout().detailWidth - gutter - 2)
    return wrapPreviewLines(entry.content, maxCols)
  })

  const neededBodyRows = createMemo(() => {
    const listRows = Math.max(4, filtered().length + 2)
    const detailRows = editing()
      ? 24
      : Math.max(8, previewLines().length + 6)
    return baseLayout().wide ? Math.max(listRows, detailRows) : Math.max(listRows, 14)
  })

  const layout = createMemo(() =>
    resolveRulesLayout(
      props.context.renderer.width,
      props.context.renderer.height,
      neededBodyRows(),
    ),
  )

  const listViewportRows = () => Math.max(4, layout().bodyHeight - 1)
  const previewViewportRows = () => Math.max(5, layout().bodyHeight - 5)

  createEffect(() => {
    const idx = selectedIndex()
    const total = filtered().length
    const view = listViewportRows()
    if (idx < 0 || total === 0) {
      setListScroll(0)
      return
    }
    const maxOffset = Math.max(0, total - view)
    setListScroll((prev) => {
      let next = Math.max(0, Math.min(prev, maxOffset))
      if (idx < next) next = idx
      else if (idx >= next + view) next = idx - view + 1
      return Math.max(0, Math.min(next, maxOffset))
    })
  })

  const selectAt = (index: number): void => {
    const list = filtered()
    if (list.length === 0) return
    const clamped = Math.max(0, Math.min(list.length - 1, index))
    const target = list[clamped]
    if (target === undefined) return
    if (editing()) setEditing(false)
    setSelectedPath(target.path)
    setPreviewScroll(0)
  }

  const scrollPreviewBy = (delta: number): void => {
    const maxOffset = Math.max(0, previewLines().length - previewViewportRows())
    setPreviewScroll((prev) => Math.max(0, Math.min(maxOffset, prev + delta)))
  }

  const scrollListBy = (delta: number): void => {
    const total = filtered().length
    if (total === 0) return
    const maxOffset = Math.max(0, total - listViewportRows())
    setListScroll((prev) => Math.max(0, Math.min(maxOffset, prev + delta)))
  }

  const startInlineEdit = (): void => {
    const entry = selectedEntry()
    if (entry === undefined || entry.status === "url") return
    const initialText = entry.exists
      ? entry.content
      : defaultRuleTemplate(entry.scope, props.locale())
    setDraft(initialText)
    setSearchFocused(false)
    setEditing(true)
    if (!layout().wide) setNarrowPane("detail")
  }

  const cancelInlineEdit = (): void => {
    setEditing(false)
    setDraft("")
    blurFocusedRenderable(props.context)
  }

  const commitInlineEdit = async (): Promise<void> => {
    const entry = selectedEntry()
    if (entry === undefined || busy()) return
    setBusy(true)
    try {
      const content = editorRef !== undefined && !editorRef.isDestroyed ? editorRef.plainText : draft()
      const res = await props.onSave(entry.path, content)
      if (!res.ok) {
        props.context.ui.toast.show({
          message: res.error ?? r().saveFailed,
          variant: "error",
        })
        return
      }
      const fresh = await props.onRefresh()
      setData(fresh)
      setSelectedPath(entry.path)
      setEditing(false)
      setPreviewScroll(0)
      blurFocusedRenderable(props.context)
      props.context.ui.toast.show({
        message: r().savedToast(entry.displayPath),
        variant: "success",
      })
    } finally {
      setBusy(false)
    }
  }

  const createFromTemplate = async (): Promise<void> => {
    const entry = selectedEntry()
    if (entry === undefined || entry.exists || entry.status === "url" || busy()) return
    setBusy(true)
    try {
      const content = defaultRuleTemplate(entry.scope, props.locale())
      const res = await props.onSave(entry.path, content)
      if (!res.ok) {
        props.context.ui.toast.show({
          message: res.error ?? r().saveFailed,
          variant: "error",
        })
        return
      }
      const fresh = await props.onRefresh()
      setData(fresh)
      setSelectedPath(entry.path)
      setPreviewScroll(0)
      props.context.ui.toast.show({
        message: r().createdToast(entry.displayPath),
        variant: "success",
      })
    } finally {
      setBusy(false)
    }
  }

  const triggerOpenExternal = async (): Promise<void> => {
    const entry = selectedEntry()
    if (entry === undefined || entry.status === "url" || busy()) return
    setBusy(true)
    try {
      if (!entry.exists) {
        const created = await props.onSave(entry.path, defaultRuleTemplate(entry.scope, props.locale()))
        if (!created.ok) {
          props.context.ui.toast.show({
            message: created.error ?? r().saveFailed,
            variant: "error",
          })
          return
        }
        setData(await props.onRefresh())
      }
      const res = await props.onOpenExternal(entry.path)
      if (!res.ok) {
        props.context.ui.toast.show({
          message: res.error ?? r().openExternalFailed,
          variant: "warning",
        })
        return
      }
      props.context.ui.toast.show({
        message: r().openedExternalToast(res.editor ?? "editor"),
        variant: "info",
      })
    } finally {
      setBusy(false)
    }
  }

  const refreshRules = async (): Promise<void> => {
    if (busy()) return
    setBusy(true)
    try {
      const fresh = await props.onRefresh()
      setData(fresh)
      props.context.ui.toast.show({ message: r().refreshedToast, variant: "info" })
    } finally {
      setBusy(false)
    }
  }

  const handleEscape = (): void => {
    if (editing()) {
      cancelInlineEdit()
      return
    }
    if (searchFocused()) {
      setSearchFocused(false)
      blurFocusedRenderable(props.context)
      return
    }
    if (!layout().wide && narrowPane() === "detail") {
      setNarrowPane("list")
      return
    }
    props.onClose()
  }

  props.context.keymap.layer(() => {
    const g = props.copy().dialog.groupDialog
    if (editing()) {
      return {
        mode: "modal",
        priority: 50,
        commands: bindKeys(g, [
          ["ctrl+s", r().actionSave, () => { void commitInlineEdit() }],
          ["escape", r().actionCancel, cancelInlineEdit],
        ]),
      }
    }
    if (searchFocused()) {
      return {
        mode: "modal",
        priority: 50,
        commands: bindKeys(g, [
          ["escape", props.copy().dialog.keyClose, () => {
            setSearchFocused(false)
            blurFocusedRenderable(props.context)
          }],
          ["return", props.copy().dialog.keySelect, () => {
            setSearchFocused(false)
            blurFocusedRenderable(props.context)
          }],
          ["up", props.copy().dialog.keyUp, () => { selectAt(selectedIndex() - 1) }],
          ["down", props.copy().dialog.keyDown, () => { selectAt(selectedIndex() + 1) }],
        ]),
      }
    }
    return {
      mode: "modal",
      priority: 50,
      commands: bindKeys(g, [
        ["up", props.copy().dialog.keyUp, () => { selectAt(selectedIndex() - 1) }],
        ["down", props.copy().dialog.keyDown, () => { selectAt(selectedIndex() + 1) }],
        ["pageup", props.copy().dialog.keyUp, () => { scrollPreviewBy(-Math.max(3, previewViewportRows() - 2)) }],
        ["pagedown", props.copy().dialog.keyDown, () => { scrollPreviewBy(Math.max(3, previewViewportRows() - 2)) }],
        ["ctrl+u", props.copy().dialog.keyUp, () => { scrollPreviewBy(-Math.max(3, Math.floor(previewViewportRows() / 2))) }],
        ["ctrl+d", props.copy().dialog.keyDown, () => { scrollPreviewBy(Math.max(3, Math.floor(previewViewportRows() / 2))) }],
        ["return", r().actionEdit, () => {
          if (!layout().wide && narrowPane() === "list") {
            setNarrowPane("detail")
            return
          }
          startInlineEdit()
        }],
        ["e", r().actionEdit, startInlineEdit],
        ["n", r().actionCreate, () => { void createFromTemplate() }],
        ["o", r().actionOpenExternal, () => { void triggerOpenExternal() }],
        ["r", r().actionRefresh, () => { void refreshRules() }],
        ["/", r().searchPlaceholder, () => { setSearchFocused(true) }],
        ["escape", props.copy().dialog.keyClose, handleEscape],
      ]),
    }
  })

  const visibleList = createMemo(() => {
    const list = filtered()
    const start = listScroll()
    return list.slice(start, start + listViewportRows())
  })

  const visiblePreview = createMemo(() => {
    const lines = previewLines()
    const start = previewScroll()
    return lines.slice(start, start + previewViewportRows())
  })

  const showList = () => layout().wide || narrowPane() === "list"
  const showDetail = () => layout().wide || narrowPane() === "detail"

  return (
    <box
      position="absolute"
      top={0}
      left={0}
      width="100%"
      height="100%"
      alignItems="center"
      justifyContent="center"
      zIndex={200}
      onMouseUp={(event: MouseEvent) => {
        event.stopPropagation()
      }}
    >
      <box
        flexDirection="column"
        width={layout().width}
        height={layout().height}
        backgroundColor={theme().background.base}
        border
        borderColor={theme().border.base}
        paddingLeft={1}
        paddingRight={1}
        gap={1}
      >
        {/* 顶栏 */}
        <box
          flexDirection="row"
          justifyContent="space-between"
          alignItems="center"
          width="100%"
          height={1}
          flexShrink={0}
          gap={2}
        >
          <box flexDirection="row" alignItems="center" gap={2} flexShrink={1}>
            <text fg={theme().text.base} wrapMode="none" selectable={false}>
              <b>{r().title}</b>
            </text>
            <text fg={theme().text.muted} wrapMode="none" selectable={false}>
              {r().summaryStats(
                data().entries.filter((e) => e.exists).length,
                data().totalLines,
                formatRuleTokens(data().totalTokens),
              )}
            </text>
          </box>
          <box flexDirection="row" alignItems="center" gap={1} flexShrink={0}>
            <HoverButton
              context={props.context}
              label={r().actionRefresh}
              onPress={() => { void refreshRules() }}
            />
            <CloseButton context={props.context} onPress={handleEscape} />
          </box>
        </box>

        {/* 统一搜索栏 */}
        <SearchBar
          context={props.context}
          width={Math.max(24, layout().width - 4)}
          value={query()}
          placeholder={r().searchPlaceholder}
          focused={searchFocused()}
          onRequestFocus={() => {
            if (!editing()) setSearchFocused(true)
          }}
          onChange={(text) => {
            setQuery(text)
            setListScroll(0)
            setPreviewScroll(0)
          }}
          countText={`${String(filtered().length)}/${String(data().entries.length)}`}
          countEmpty={filtered().length === 0}
        />

        {/* 主体区域：宽屏左右分栏 / 窄屏单栏切换 */}
        <box flexDirection="row" width="100%" height={layout().bodyHeight} gap={1} flexShrink={1}>
          <Show when={showList()}>
            <box
              flexDirection="column"
              width={layout().wide ? layout().listWidth : "100%"}
              height="100%"
              flexShrink={0}
              onMouseScroll={wheelScrollHandler(scrollListBy, 2)}
            >
              <Show
                when={filtered().length > 0}
                fallback={
                  <box paddingLeft={1} paddingRight={1} height={1}>
                    <text fg={theme().text.muted} wrapMode="none" selectable={false}>
                      {props.copy().dialog.emptySearch}
                    </text>
                  </box>
                }
              >
                <For each={visibleList()}>
                  {(item) => {
                    const active = () => selectedEntry()?.path === item.path
                    const hovered = () => hoveredPath() === item.path
                    const highlighted = () => active() || hovered()
                    const badge = () => scopeBadgeColors(item.scope, item.status, theme())
                    const meta = () =>
                      item.status === "url"
                        ? "URL"
                        : item.exists
                          ? `${String(item.lines)}L · ${formatRuleTokens(item.estimatedTokens)}`
                          : r().statusMissing
                    const metaWidth = () => displayWidth(meta())
                    // 精确扣除：左右内边距(2) + 指示符(1) + 固定徽章(8) + 3 处 gap(3) + 元信息宽
                    const pathCols = () => Math.max(8, layout().listWidth - 2 - 1 - SCOPE_BADGE_WIDTH - 3 - metaWidth())
                    return (
                      <box
                        flexDirection="row"
                        alignItems="center"
                        width="100%"
                        height={1}
                        gap={1}
                        paddingLeft={1}
                        paddingRight={1}
                        backgroundColor={highlighted() ? theme().background.raised.high : theme().background.base}
                        onMouseOver={() => { setHoveredPath(item.path) }}
                        onMouseOut={() => {
                          if (hoveredPath() === item.path) setHoveredPath(undefined)
                        }}
                        onMouseUp={() => {
                          if (searchFocused()) {
                            setSearchFocused(false)
                            blurFocusedRenderable(props.context)
                          }
                          const idx = filtered().findIndex((e) => e.path === item.path)
                          if (idx >= 0) selectAt(idx)
                          if (!layout().wide) setNarrowPane("detail")
                        }}
                      >
                        <text
                          width={1}
                          flexShrink={0}
                          fg={active() ? theme().text.feedback.info.base : theme().text.muted}
                          wrapMode="none"
                          selectable={false}
                        >
                          {active() ? "▸" : " "}
                        </text>
                        <text
                          width={SCOPE_BADGE_WIDTH}
                          flexShrink={0}
                          fg={badge().fg}
                          bg={badge().bg}
                          wrapMode="none"
                          selectable={false}
                        >
                          {padScopeBadge(scopeLabel(item.scope, r()))}
                        </text>
                        <text
                          flexGrow={1}
                          flexShrink={1}
                          fg={item.exists ? theme().text.base : theme().text.muted}
                          wrapMode="none"
                          selectable={false}
                        >
                          {fitSingleLine(item.displayPath, pathCols())}
                        </text>
                        <text
                          flexShrink={0}
                          fg={item.exists ? theme().text.muted : theme().text.feedback.warning.base}
                          wrapMode="none"
                          selectable={false}
                        >
                          {meta()}
                        </text>
                      </box>
                    )
                  }}
                </For>
              </Show>
            </box>
          </Show>

          <Show when={layout().wide}>
            <box width={1} height="100%" backgroundColor={theme().border.base} flexShrink={0} />
          </Show>

          <Show when={showDetail()}>
            <box
              flexDirection="column"
              flexGrow={1}
              width={layout().wide ? layout().detailWidth : "100%"}
              height="100%"
              gap={1}
              onMouseScroll={wheelScrollHandler(scrollPreviewBy, 3)}
            >
              <Show
                when={selectedEntry()}
                fallback={
                  <box paddingLeft={1}>
                    <text fg={theme().text.muted} wrapMode="none" selectable={false}>
                      {r().emptySelection}
                    </text>
                  </box>
                }
              >
                {(entry) => (
                  <>
                    {/* 详情头部与操作栏 */}
                    <box
                      flexDirection="row"
                      justifyContent="space-between"
                      alignItems="center"
                      width="100%"
                      height={1}
                      flexShrink={0}
                      gap={1}
                    >
                      <box flexDirection="row" alignItems="center" gap={1} flexShrink={1}>
                        <Show when={!layout().wide}>
                          <HoverButton
                            context={props.context}
                            label={r().actionBack}
                            onPress={() => {
                              if (editing()) cancelInlineEdit()
                              setNarrowPane("list")
                            }}
                          />
                        </Show>
                        <text fg={theme().text.base} wrapMode="none" selectable={false}>
                          <b>{fitSingleLine(entry().displayPath, Math.max(10, layout().detailWidth - (layout().wide ? 34 : 46)))}</b>
                        </text>
                        <text fg={theme().text.feedback.info.base} wrapMode="none" selectable={false}>
                          {`[${statusLabel(entry().status, r())}]`}
                        </text>
                      </box>
                      <box flexDirection="row" alignItems="center" gap={1} flexShrink={0}>
                        <Show
                          when={editing()}
                          fallback={
                            <>
                              <Show when={!entry().exists && entry().status !== "url"}>
                                <HoverButton
                                  context={props.context}
                                  label={r().actionCreate}
                                  tone="info"
                                  onPress={() => { void createFromTemplate() }}
                                />
                              </Show>
                              <Show when={entry().status !== "url"}>
                                <HoverButton
                                  context={props.context}
                                  label={r().actionEdit}
                                  tone="info"
                                  onPress={startInlineEdit}
                                />
                                <HoverButton
                                  context={props.context}
                                  label={r().actionOpenExternal}
                                  onPress={() => { void triggerOpenExternal() }}
                                />
                              </Show>
                            </>
                          }
                        >
                          <HoverButton
                            context={props.context}
                            label={r().actionSave}
                            tone="info"
                            active
                            onPress={() => { void commitInlineEdit() }}
                          />
                          <HoverButton
                            context={props.context}
                            label={r().actionCancel}
                            tone="danger"
                            onPress={cancelInlineEdit}
                          />
                        </Show>
                      </box>
                    </box>

                    {/* 元信息行 */}
                    <box flexDirection="row" justifyContent="space-between" width="100%" height={1} flexShrink={0} gap={2}>
                      {(() => {
                        const detailMeta =
                          entry().exists && entry().status !== "url"
                            ? `${String(entry().lines)}L · ${formatRuleTokens(entry().estimatedTokens)} · ${formatRuleUpdatedAt(entry().updatedAt)}`
                            : ""
                        const pathBudget = Math.max(12, layout().detailWidth - displayWidth(detailMeta) - (detailMeta.length > 0 ? 2 : 0))
                        return (
                          <>
                            <text flexGrow={1} flexShrink={1} fg={theme().text.muted} wrapMode="none" selectable={false}>
                              {fitSingleLine(entry().path, pathBudget)}
                            </text>
                            <Show when={detailMeta.length > 0}>
                              <text flexShrink={0} fg={theme().text.muted} wrapMode="none" selectable={false}>
                                {detailMeta}
                              </text>
                            </Show>
                          </>
                        )
                      })()}
                    </box>

                    {/* 正文预览区 / 内置多行编辑区 */}
                    <Show
                      when={editing()}
                      fallback={
                        <box flexDirection="column" flexGrow={1} width="100%">
                          <Show
                            when={entry().status !== "url"}
                            fallback={
                              <box paddingLeft={1}>
                                <text fg={theme().text.muted} wrapMode="word" selectable={false}>
                                  {r().remoteUrlHint}
                                </text>
                              </box>
                            }
                          >
                            <Show
                              when={entry().exists}
                              fallback={
                                <box paddingLeft={1}>
                                  <text fg={theme().text.muted} wrapMode="word" selectable={false}>
                                    {r().missingFileHint}
                                  </text>
                                </box>
                              }
                            >
                              <Show
                                when={previewLines().length > 0}
                                fallback={
                                  <box paddingLeft={1}>
                                    <text fg={theme().text.muted} wrapMode="none" selectable={false}>
                                      {r().emptyFile}
                                    </text>
                                  </box>
                                }
                              >
                                <For each={visiblePreview()}>
                                  {(line) => (
                                    <box flexDirection="row" width="100%" height={1} gap={1}>
                                      <text
                                        width={4}
                                        flexShrink={0}
                                        fg={theme().text.muted}
                                        wrapMode="none"
                                        selectable={false}
                                      >
                                        {line.lineNumber !== undefined
                                          ? String(line.lineNumber).padStart(4, " ")
                                          : "    "}
                                      </text>
                                      <text fg={theme().text.base} wrapMode="none" selectable={false}>
                                        {line.text}
                                      </text>
                                    </box>
                                  )}
                                </For>
                              </Show>
                            </Show>
                          </Show>
                        </box>
                      }
                    >
                      <box
                        flexDirection="column"
                        flexGrow={1}
                        width="100%"
                        backgroundColor={theme().background.raised.high}
                        paddingLeft={1}
                        paddingRight={1}
                      >
                        <textarea
                          ref={(node: TextareaRenderable) => {
                            editorRef = node
                            setTimeout(() => {
                              if (!node.isDestroyed) node.focus()
                            }, 1)
                          }}
                          flexGrow={1}
                          width="100%"
                          wrapMode="word"
                          initialValue={draft()}
                          textColor={theme().text.formfield.base}
                          focusedTextColor={theme().text.formfield.base}
                          cursorColor={theme().text.base}
                          onContentChange={() => {
                            if (editorRef !== undefined) setDraft(editorRef.plainText)
                          }}
                        />
                      </box>
                    </Show>

                    {/* 右栏滚动进度条 / 编辑提示 */}
                    <Show when={!editing() && previewLines().length > previewViewportRows()}>
                      <box flexDirection="row" justifyContent="flex-end" width="100%" height={1} flexShrink={0}>
                        <text fg={theme().text.muted} wrapMode="none" selectable={false}>
                          {props.copy().trace.lineRange(
                            previewScroll() + 1,
                            Math.min(previewLines().length, previewScroll() + previewViewportRows()),
                            previewLines().length,
                          )}
                        </text>
                      </box>
                    </Show>
                  </>
                )}
              </Show>
            </box>
          </Show>
        </box>

        {/* 底栏快捷键提示 */}
        <box
          flexDirection="row"
          justifyContent="space-between"
          alignItems="center"
          width="100%"
          height={1}
          flexShrink={0}
        >
          <text fg={theme().text.muted} wrapMode="none" selectable={false}>
            {fitSingleLine(
              editing() ? r().footerHintEditing : r().footerHint,
              Math.max(24, layout().width - 4),
            )}
          </text>
        </box>
      </box>
    </box>
  )
}

/** 打开 `/rules` 规则管理浮动大弹窗（优先挂载到 `app` 槽位，不支持时退回 `dialog.show`）。 */
export async function openRulesDialog(options: RulesOpenOptions): Promise<void> {
  let initialData: RulesListData
  try {
    initialData = await options.loadRules()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    options.context.ui.toast.show({
      message: `${options.copy().rules.loadFailed}: ${message}`,
      variant: "error",
    })
    return
  }

  let closed = false
  let disposeSlot: (() => void) | undefined
  const close = (): void => {
    if (closed) return
    closed = true
    setTimeout(() => {
      if (disposeSlot !== undefined) {
        disposeSlot()
        disposeSlot = undefined
      } else {
        options.context.ui.dialog.clear()
      }
    }, 0)
  }

  const renderView = () => (
    <RulesDialogView
      context={options.context}
      copy={options.copy}
      initialData={initialData}
      locale={options.locale}
      onRefresh={options.loadRules}
      onSave={options.saveRule}
      onOpenExternal={options.openExternal}
      onClose={close}
    />
  )

  if (typeof options.context.ui.slot === "function") {
    disposeSlot = options.context.ui.slot({
      append: "app",
      render: renderView,
    })
    return
  }

  options.context.ui.dialog.show(renderView)
}
