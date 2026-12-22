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
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"

import type { Messages } from "../i18n/index.ts"
import { fitSingleLine } from "../shared/display-width.ts"
import { clampViewportOffset, stepScrollOffset } from "./layout.ts"
import type {
  RuleEntry,
  RuleOpenExternalResult,
  RuleSaveResult,
  RulesListData,
} from "../shared/rpc-rules.ts"
import {
  defaultRuleTemplate,
  filterRuleEntries,
  formatRuleTokens,
  resolveRulesLayout,
  wrapPreviewLines,
} from "./rules-model.ts"
import { RulesDetailPane, RulesListPane } from "./rules-panes.tsx"
import {
  bindKeys,
  blurFocusedRenderable,
  CloseButton,
  HoverButton,
  installModalFocusTrap,
  SearchBar,
} from "./settings/ui-primitives.tsx"
import { PALETTE } from "./trace-theme.ts"

type RulesDialogProps = {
  readonly context: Context
  readonly copy: () => Messages
  readonly initialData: RulesListData
  readonly locale: () => "zh" | "en"
  readonly onRefresh: () => Promise<RulesListData>
  readonly onSave: (path: string, content: string) => Promise<RuleSaveResult>
  readonly onOpenExternal: (path: string) => Promise<RuleOpenExternalResult>
  readonly onClose: () => void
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
  let disposed = false
  const isDisposed = (): boolean => disposed
  onCleanup(() => {
    disposed = true
  })

  const theme = () => props.context.theme
  const r = () => props.copy().rules

  installModalFocusTrap(props.context, () => searchFocused() || editing())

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

  // 固定弹窗高度（按终端比例撑满，即使选中空文件/未创建条目或搜索无结果也不上下跳动）。
  const layout = createMemo(() =>
    resolveRulesLayout(props.context.renderer.width, props.context.renderer.height),
  )

  const previewLines = createMemo(() => {
    const entry = selectedEntry()
    if (entry === undefined || !entry.exists || entry.status === "url") return []
    const gutter = 6
    const maxCols = Math.max(16, layout().detailWidth - gutter - 2)
    return wrapPreviewLines(entry.content, maxCols)
  })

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
    setListScroll((prev) => clampViewportOffset(idx, prev, total, view))
  })

  const selectAt = (index: number): void => {
    const list = filtered()
    if (list.length === 0) return
    const clamped = Math.max(0, Math.min(list.length - 1, index))
    const target = list[clamped]
    if (target === undefined) return
    if (editing()) cancelInlineEdit()
    setSelectedPath(target.path)
    setPreviewScroll(0)
  }

  const scrollPreviewBy = (delta: number): void => {
    setPreviewScroll((prev) => stepScrollOffset(prev, delta, previewLines().length, previewViewportRows()))
  }

  const scrollListBy = (delta: number): void => {
    const total = filtered().length
    if (total === 0) return
    setListScroll((prev) => stepScrollOffset(prev, delta, total, listViewportRows()))
  }

  const startInlineEdit = (): void => {
    const entry = selectedEntry()
    if (entry === undefined || entry.status === "url") return
    setSelectedPath(entry.path)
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

  const saveAndRefresh = async (path: string, content: string): Promise<boolean> => {
    let res: { readonly ok: boolean; readonly error?: string }
    try { res = await props.onSave(path, content) } catch (err) {
      if (!isDisposed()) props.context.ui.toast.show({ message: err instanceof Error ? err.message : r().saveFailed, variant: "error" })
      return false
    }
    if (isDisposed()) return false
    if (!res.ok) { props.context.ui.toast.show({ message: res.error ?? r().saveFailed, variant: "error" }); return false }
    try {
      const fresh = await props.onRefresh()
      if (!isDisposed()) setData(fresh)
    } catch {
      if (!isDisposed()) props.context.ui.toast.show({ message: r().loadFailed, variant: "warning" })
    }
    return !isDisposed()
  }

  const runBusy = async (task: () => Promise<void>): Promise<void> => {
    if (busy() || isDisposed()) return
    setBusy(true)
    try {
      await task()
    } finally {
      if (!isDisposed()) setBusy(false)
    }
  }

  const commitInlineEdit = async (): Promise<void> => {
    const entry = selectedEntry()
    if (entry === undefined) return
    await runBusy(async () => {
      const content = editorRef !== undefined && !editorRef.isDestroyed ? editorRef.plainText : draft()
      if (!(await saveAndRefresh(entry.path, content)) || isDisposed()) return
      if (editing() && selectedPath() === entry.path) {
        setEditing(false)
        setPreviewScroll(0)
        blurFocusedRenderable(props.context)
      }
      props.context.ui.toast.show({ message: r().savedToast(entry.displayPath), variant: "success" })
    })
  }

  const createFromTemplate = async (): Promise<void> => {
    const entry = selectedEntry()
    if (entry === undefined || entry.exists || entry.status === "url") return
    await runBusy(async () => {
      if (!(await saveAndRefresh(entry.path, defaultRuleTemplate(entry.scope, props.locale()))) || isDisposed()) return
      setSelectedPath(entry.path)
      setPreviewScroll(0)
      props.context.ui.toast.show({ message: r().createdToast(entry.displayPath), variant: "success" })
    })
  }

  const triggerOpenExternal = async (): Promise<void> => {
    const entry = selectedEntry()
    if (entry === undefined || entry.status === "url") return
    await runBusy(async () => {
      if (!entry.exists && (!(await saveAndRefresh(entry.path, defaultRuleTemplate(entry.scope, props.locale()))) || isDisposed())) return
      try {
        const res = await props.onOpenExternal(entry.path)
        if (isDisposed()) return
        if (!res.ok) { props.context.ui.toast.show({ message: res.error ?? r().openExternalFailed, variant: "warning" }); return }
        props.context.ui.toast.show({ message: r().openedExternalToast(res.editor ?? "editor"), variant: "info" })
      } catch (err) {
        if (!isDisposed()) props.context.ui.toast.show({ message: err instanceof Error ? err.message : r().openExternalFailed, variant: "error" })
      }
    })
  }

  const refreshRules = async (): Promise<void> => {
    await runBusy(async () => {
      try {
        const fresh = await props.onRefresh()
        if (isDisposed()) return
        setData(fresh)
        props.context.ui.toast.show({ message: r().refreshedToast, variant: "info" })
      } catch {
        if (!isDisposed()) props.context.ui.toast.show({ message: r().loadFailed, variant: "warning" })
      }
    })
  }

  const exitSearch = (clearQuery = false): void => {
    if (clearQuery) {
      setQuery("")
      setListScroll(0)
      setPreviewScroll(0)
    }
    setSearchFocused(false)
    blurFocusedRenderable(props.context)
  }

  const handleEscape = (): void => {
    if (editing()) {
      cancelInlineEdit()
      return
    }
    if (searchFocused()) {
      exitSearch(true)
      return
    }
    if (!layout().wide && narrowPane() === "detail") {
      setNarrowPane("list")
      return
    }
    props.onClose()
  }

  const modalLayer = (
    commands: Parameters<typeof bindKeys>[1],
  ) => ({
    mode: "modal" as const,
    priority: 50,
    commands: bindKeys(props.copy().dialog.groupDialog, commands),
  })

  props.context.keymap.layer(() => {
    const d = props.copy().dialog
    if (editing()) {
      return modalLayer([
        ["ctrl+s", r().actionSave, () => { void commitInlineEdit() }],
        ["escape", r().actionCancel, cancelInlineEdit],
      ])
    }
    if (searchFocused()) {
      return modalLayer([
        ["escape", d.keyClose, () => { exitSearch(true) }],
        ["return", d.keySelect, () => { exitSearch(false) }],
        ["up", d.keyUp, () => { selectAt(selectedIndex() - 1) }],
        ["down", d.keyDown, () => { selectAt(selectedIndex() + 1) }],
      ])
    }
    return modalLayer([
      ["up", d.keyUp, () => { selectAt(selectedIndex() - 1) }],
      ["down", d.keyDown, () => { selectAt(selectedIndex() + 1) }],
      ["pageup", d.keyUp, () => { scrollPreviewBy(-Math.max(3, previewViewportRows() - 2)) }],
      ["pagedown", d.keyDown, () => { scrollPreviewBy(Math.max(3, previewViewportRows() - 2)) }],
      ["ctrl+u", d.keyUp, () => { scrollPreviewBy(-Math.max(3, Math.floor(previewViewportRows() / 2))) }],
      ["ctrl+d", d.keyDown, () => { scrollPreviewBy(Math.max(3, Math.floor(previewViewportRows() / 2))) }],
      ["return", r().actionEdit, () => {
        if (!layout().wide && narrowPane() === "list") { setNarrowPane("detail"); return }
        startInlineEdit()
      }],
      ["e", r().actionEdit, startInlineEdit],
      ["n", r().actionCreate, () => { void createFromTemplate() }],
      ["o", r().actionOpenExternal, () => { void triggerOpenExternal() }],
      ["r", r().actionRefresh, () => { void refreshRules() }],
      ["/", r().searchPlaceholder, () => { setSearchFocused(true) }],
      ["escape", d.keyClose, handleEscape],
    ])
  })

  const visibleList = createMemo(() => {
    const list = filtered()
    const start = Math.max(0, Math.min(listScroll(), Math.max(0, list.length - listViewportRows())))
    return list.slice(start, start + listViewportRows())
  })

  const effectivePreviewScroll = () =>
    Math.max(0, Math.min(previewScroll(), Math.max(0, previewLines().length - previewViewportRows())))

  const visiblePreview = createMemo(() => {
    const lines = previewLines()
    const start = effectivePreviewScroll()
    return lines.slice(start, start + previewViewportRows())
  })

  const showList = () => layout().wide || narrowPane() === "list"
  const showDetail = () => layout().wide || narrowPane() === "detail"

  return (
    <box
      position="absolute" top={0} left={0} width="100%" height="100%"
      alignItems="center" justifyContent="center" backgroundColor={PALETTE.backdropBg} zIndex={200}
      onMouseUp={(event: MouseEvent) => { event.stopPropagation() }}
    >
      <box
        flexDirection="column" width={layout().width} height={layout().height}
        backgroundColor={theme().background.base} border borderColor={theme().border.base}
        paddingLeft={1} paddingRight={1} gap={1}
      >
        {/* 顶栏 */}
        <box flexDirection="row" justifyContent="space-between" alignItems="center" width="100%" height={1} flexShrink={0} gap={2}>
          <box flexDirection="row" alignItems="center" gap={2} flexShrink={1}>
            <text fg={theme().text.base} wrapMode="none" selectable={false}><b>{r().title}</b></text>
            <text fg={theme().text.muted} wrapMode="none" selectable={false}>
              {fitSingleLine(
                r().summaryStats(data().entries.filter((e) => e.exists).length, data().totalLines, formatRuleTokens(data().totalTokens)),
                Math.max(8, layout().width - 28),
              )}
            </text>
          </box>
          <box flexDirection="row" alignItems="center" gap={1} flexShrink={0}>
            <HoverButton context={props.context} label={r().actionRefresh} onPress={() => { void refreshRules() }} />
            <CloseButton context={props.context} onPress={handleEscape} />
          </box>
        </box>

        {/* 统一搜索栏 */}
        <SearchBar
          context={props.context}
          width={Math.max(12, layout().width - 4)}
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
            <RulesListPane
              context={props.context}
              copy={props.copy}
              layout={layout}
              filteredCount={() => filtered().length}
              visibleList={visibleList}
              selectedPath={() => selectedEntry()?.path}
              hoveredPath={hoveredPath}
              onHoverPath={setHoveredPath}
              onSelectItem={(path) => {
                if (searchFocused()) exitSearch()
                const idx = filtered().findIndex((e) => e.path === path)
                if (idx >= 0) selectAt(idx)
                if (!layout().wide) setNarrowPane("detail")
              }}
              onScrollBy={scrollListBy}
            />
          </Show>

          <Show when={layout().wide}>
            <box width={1} height="100%" backgroundColor={theme().border.base} flexShrink={0} />
          </Show>

          <Show when={showDetail()}>
            <RulesDetailPane
              context={props.context}
              copy={props.copy}
              layout={layout}
              selectedEntry={selectedEntry}
              editing={editing}
              draft={draft}
              previewLines={previewLines}
              visiblePreview={visiblePreview}
              previewScroll={effectivePreviewScroll}
              previewViewportRows={previewViewportRows}
              onBackToList={() => {
                if (editing()) cancelInlineEdit()
                setNarrowPane("list")
              }}
              onCreateTemplate={() => {
                void createFromTemplate()
              }}
              onStartEdit={startInlineEdit}
              onOpenExternal={() => {
                void triggerOpenExternal()
              }}
              onCommitEdit={() => {
                void commitInlineEdit()
              }}
              onCancelEdit={cancelInlineEdit}
              onScrollPreviewBy={scrollPreviewBy}
              onEditorRef={(node) => {
                editorRef = node
              }}
              onDraftChange={() => {
                if (editorRef !== undefined && !editorRef.isDestroyed) setDraft(editorRef.plainText)
              }}
            />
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
