/**
 * `/rules` 规则管理弹窗的左右两栏视图组件（文件层级列表栏 + 预览/编辑详情栏）。
 *
 * 输入：TUI 上下文、国际化文案、当前布局与受控状态/回调。
 * 输出：可复用的 SolidJS 列表栏与详情/编辑栏组件。
 * 预期：纯视图渲染与事件透传，状态机与键盘路由留在 `rules-dialog.tsx`。
 */

import type { Context } from "@opencode/plugin/tui/context"
import type { TextareaRenderable } from "@opentui/core"
import { For, Show } from "solid-js"

import type { Messages } from "../i18n/index.ts"
import { displayWidth, fitSingleLine } from "../shared/display-width.ts"
import type { RuleEntry, RuleScope, RuleStatus } from "../shared/rpc-rules.ts"
import {
  formatRuleTokens,
  formatRuleUpdatedAt,
  type PreviewLine,
  type RulesLayout,
} from "./rules-model.ts"
import { HoverButton, wheelScrollHandler } from "./settings/ui-primitives.tsx"

const SCOPE_BADGE_WIDTH = 9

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
): {
  readonly fg: Context["theme"]["text"]["base"] | string
  readonly bg: Context["theme"]["background"]["base"] | string
} {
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

/** 将层级标签按真实终端显示宽度居中补齐到固定列宽，保证列表每一行严格对齐。 */
function padScopeBadge(label: string): string {
  const fitted = fitSingleLine(label, SCOPE_BADGE_WIDTH - 2)
  const w = displayWidth(fitted)
  const pad = Math.max(0, SCOPE_BADGE_WIDTH - w)
  const left = Math.floor(pad / 2)
  const right = pad - left
  return `${" ".repeat(left)}${fitted}${" ".repeat(right)}`
}

export type RulesListPaneProps = {
  readonly context: Context
  readonly copy: () => Messages
  readonly layout: () => RulesLayout
  readonly filteredCount: () => number
  readonly visibleList: () => readonly RuleEntry[]
  readonly selectedPath: () => string | undefined
  readonly hoveredPath: () => string | undefined
  readonly onHoverPath: (path: string | undefined) => void
  readonly onSelectItem: (path: string) => void
  readonly onScrollBy: (delta: number) => void
}

export function RulesListPane(props: RulesListPaneProps) {
  const theme = () => props.context.theme
  const r = () => props.copy().rules

  return (
    <box
      flexDirection="column"
      width={props.layout().wide ? props.layout().listWidth : "100%"}
      height="100%"
      flexShrink={0}
      onMouseScroll={wheelScrollHandler(props.onScrollBy, 2)}
    >
      <Show
        when={props.filteredCount() > 0}
        fallback={
          <box paddingLeft={1} paddingRight={1} height={1}>
            <text fg={theme().text.muted} wrapMode="none" selectable={false}>
              {props.copy().dialog.emptySearch}
            </text>
          </box>
        }
      >
        <For each={props.visibleList()}>
          {(item) => {
            const active = () => props.selectedPath() === item.path
            const hovered = () => props.hoveredPath() === item.path
            const highlighted = () => active() || hovered()
            const badge = () => scopeBadgeColors(item.scope, item.status, theme())
            const meta = () =>
              item.status === "url"
                ? "URL"
                : item.exists
                  ? `${String(item.lines)}L · ${formatRuleTokens(item.estimatedTokens)}`
                  : r().statusMissing
            const metaWidth = () => displayWidth(meta())
            // 精确扣除：左右内边距(2) + 指示符(1) + 固定徽章(9) + 3 处 gap(3) + 元信息宽
            const pathCols = () =>
              Math.max(8, props.layout().listWidth - 2 - 1 - SCOPE_BADGE_WIDTH - 3 - metaWidth())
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
                onMouseOver={() => {
                  props.onHoverPath(item.path)
                }}
                onMouseOut={() => {
                  if (props.hoveredPath() === item.path) props.onHoverPath(undefined)
                }}
                onMouseUp={() => {
                  props.onSelectItem(item.path)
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
  )
}

export type RulesDetailPaneProps = {
  readonly context: Context
  readonly copy: () => Messages
  readonly layout: () => RulesLayout
  readonly selectedEntry: () => RuleEntry | undefined
  readonly editing: () => boolean
  readonly draft: () => string
  readonly previewLines: () => readonly PreviewLine[]
  readonly visiblePreview: () => readonly PreviewLine[]
  readonly previewScroll: () => number
  readonly previewViewportRows: () => number
  readonly onBackToList: () => void
  readonly onCreateTemplate: () => void
  readonly onStartEdit: () => void
  readonly onOpenExternal: () => void
  readonly onCommitEdit: () => void
  readonly onCancelEdit: () => void
  readonly onScrollPreviewBy: (delta: number) => void
  readonly onEditorRef: (node: TextareaRenderable) => void
  readonly onDraftChange: (text: string) => void
}

export function RulesDetailPane(props: RulesDetailPaneProps) {
  const theme = () => props.context.theme
  const r = () => props.copy().rules

  return (
    <box
      flexDirection="column"
      flexGrow={1}
      width={props.layout().wide ? props.layout().detailWidth : "100%"}
      height="100%"
      gap={1}
      onMouseScroll={wheelScrollHandler(props.onScrollPreviewBy, 3)}
    >
      <Show
        when={props.selectedEntry()}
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
                <Show when={!props.layout().wide}>
                  <HoverButton
                    context={props.context}
                    label={r().actionBack}
                    onPress={props.onBackToList}
                  />
                </Show>
                <text fg={theme().text.base} wrapMode="none" selectable={false}>
                  <b>
                    {fitSingleLine(
                      entry().displayPath,
                      Math.max(10, props.layout().detailWidth - (props.layout().wide ? 34 : 46)),
                    )}
                  </b>
                </text>
                <text fg={theme().text.feedback.info.base} wrapMode="none" selectable={false}>
                  {`[${statusLabel(entry().status, r())}]`}
                </text>
              </box>
              <box flexDirection="row" alignItems="center" gap={1} flexShrink={0}>
                <Show
                  when={props.editing()}
                  fallback={
                    <>
                      <Show when={!entry().exists && entry().status !== "url"}>
                        <HoverButton
                          context={props.context}
                          label={r().actionCreate}
                          tone="info"
                          onPress={props.onCreateTemplate}
                        />
                      </Show>
                      <Show when={entry().status !== "url"}>
                        <HoverButton
                          context={props.context}
                          label={r().actionEdit}
                          tone="info"
                          onPress={props.onStartEdit}
                        />
                        <HoverButton
                          context={props.context}
                          label={r().actionOpenExternal}
                          onPress={props.onOpenExternal}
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
                    onPress={props.onCommitEdit}
                  />
                  <HoverButton
                    context={props.context}
                    label={r().actionCancel}
                    tone="danger"
                    onPress={props.onCancelEdit}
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
                const pathBudget = Math.max(
                  12,
                  props.layout().detailWidth - displayWidth(detailMeta) - (detailMeta.length > 0 ? 2 : 0),
                )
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
              when={props.editing()}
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
                        when={props.previewLines().length > 0}
                        fallback={
                          <box paddingLeft={1}>
                            <text fg={theme().text.muted} wrapMode="none" selectable={false}>
                              {r().emptyFile}
                            </text>
                          </box>
                        }
                      >
                        <For each={props.visiblePreview()}>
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
                    props.onEditorRef(node)
                    setTimeout(() => {
                      if (!node.isDestroyed) node.focus()
                    }, 1)
                  }}
                  flexGrow={1}
                  width="100%"
                  wrapMode="word"
                  initialValue={props.draft()}
                  textColor={theme().text.formfield.base}
                  focusedTextColor={theme().text.formfield.base}
                  cursorColor={theme().text.base}
                  onContentChange={() => {
                    props.onDraftChange("")
                  }}
                />
              </box>
            </Show>

            {/* 右栏滚动进度条 */}
            <Show when={!props.editing() && props.previewLines().length > props.previewViewportRows()}>
              <box flexDirection="row" justifyContent="flex-end" width="100%" height={1} flexShrink={0}>
                <text fg={theme().text.muted} wrapMode="none" selectable={false}>
                  {props.copy().trace.lineRange(
                    props.previewScroll() + 1,
                    Math.min(
                      props.previewLines().length,
                      props.previewScroll() + props.previewViewportRows(),
                    ),
                    props.previewLines().length,
                  )}
                </text>
              </box>
            </Show>
          </>
        )}
      </Show>
    </box>
  )
}
