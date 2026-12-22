/**
 * `/trace` 弹窗详情检查器的内容行构建器（纯函数：概述行与页签文本行）。
 *
 * 输入：当前选中轨迹条目、国际化文案、详情栏可用宽度、当前页签、思考展开态与工具目录。
 * 输出：`OverviewRow[]`（概述页签）或 `string[]`（原文/预览/入参/输出/工具目录页签）。
 * 预期：纯计算无 UI 状态依赖，供 `trace-dialog.tsx` 的 `createMemo` 直接复用。
 */

import type { Messages } from "../i18n/index.ts"
import { fitSingleLine } from "../shared/display-width.ts"
import type { TraceEntry, TraceToolCatalogItem } from "../shared/rpc-trace.ts"
import {
  formatThroughput,
  formatTraceDuration,
  formatTraceTimestamp,
  wrapTextLines,
  type TraceDetailTabId,
} from "./trace-model.ts"
import { PALETTE, statusLabel, type OverviewRow } from "./trace-theme.ts"

/** 构造详情栏「概述」页签的渲染行列表。 */
export function buildOverviewRows(args: {
  readonly entry: TraceEntry
  readonly copy: Messages["trace"]
  readonly tabs: readonly TraceDetailTabId[]
  readonly contentWidth: number
  readonly thinkingExpanded: boolean
  readonly onOpenPreviewTab: (tab: TraceDetailTabId) => void
  readonly onToggleThinking: () => void
}): readonly OverviewRow[] {
  const { entry, copy: t, tabs, contentWidth: contentW } = args
  const throughput = formatThroughput(entry)
  const genMs =
    entry.durationMs !== undefined && entry.reasoningMs !== undefined
      ? Math.max(0, entry.durationMs - entry.reasoningMs)
      : undefined

  const rows: OverviewRow[] = []
  if (entry.requestNumber !== undefined || entry.model !== undefined) {
    rows.push({
      kind: "kv",
      label: t.fieldSource,
      value: fitSingleLine(
        [
          entry.requestNumber !== undefined ? t.requestNumber(entry.requestNumber) : "",
          entry.model ?? "",
        ]
          .filter(Boolean)
          .join(" · "),
        Math.max(1, contentW - 8),
      ),
    })
  }
  rows.push({
    kind: "kv",
    label: t.fieldStatus,
    value: `${statusLabel(entry, t)}${entry.finish !== undefined ? ` (${entry.finish})` : ""}`,
    ...(entry.isError === true ? { valueFg: PALETTE.pills.error.fg } : {}),
  })
  if (entry.tokens !== undefined) {
    const cachePart =
      (entry.tokens.cacheRead ?? 0) > 0 ? ` cache:${String(entry.tokens.cacheRead ?? 0)}` : ""
    rows.push({
      kind: "kv",
      label: t.fieldTokens,
      value: fitSingleLine(
        `${String(entry.tokens.total ?? 0)} tok (in:${String(entry.tokens.input ?? 0)} out:${String(entry.tokens.output ?? 0)}${cachePart})`,
        Math.max(1, contentW - 8),
      ),
    })
  }

  const timingRows: OverviewRow[] = []
  if (entry.startedAt !== undefined || entry.durationMs !== undefined) {
    timingRows.push({ kind: "line", text: `${t.sectionTiming} ›`, fg: PALETTE.accent })
    if (entry.startedAt !== undefined) {
      timingRows.push({ kind: "kv", label: t.fieldStartedAt, value: formatTraceTimestamp(entry.startedAt) })
    }
    if (entry.durationMs !== undefined) {
      timingRows.push({ kind: "kv", label: t.fieldTotalDuration, value: formatTraceDuration(entry.durationMs) })
    }
    if (entry.reasoningMs !== undefined && entry.reasoningMs > 0) {
      timingRows.push({ kind: "kv", label: t.fieldReasoningDuration, value: formatTraceDuration(entry.reasoningMs) })
    }
    if (genMs !== undefined) {
      timingRows.push({ kind: "kv", label: t.fieldGenDuration, value: formatTraceDuration(genMs) })
    }
    if (throughput !== undefined) {
      timingRows.push({ kind: "kv", label: t.fieldThroughput, value: throughput })
    }
  }

  rows.push({
    kind: "line",
    text: `${t.sectionPreview} ›`,
    fg: PALETTE.accent,
    actionId: "preview",
    onClick: () => {
      const nextTab = tabs.includes("preview")
        ? "preview"
        : tabs.includes("output")
          ? "output"
          : tabs[1] ?? "overview"
      args.onOpenPreviewTab(nextTab)
    },
  })
  if (entry.reasoning !== undefined && entry.reasoning.length > 0) {
    rows.push({
      kind: "line",
      text: `│ ${args.thinkingExpanded ? "v" : "›"} ${t.thinkingLabel} (${String(entry.reasoning.length)})`,
      fg: PALETTE.pills.assistant.fg,
      actionId: "thinking",
      onClick: args.onToggleThinking,
    })
    if (args.thinkingExpanded) {
      for (const line of wrapTextLines(entry.reasoning, Math.max(1, contentW - 2)).slice(0, 12)) {
        rows.push({ kind: "line", text: `│ ${line}`, fg: PALETTE.mutedText })
      }
    }
  }
  for (const line of wrapTextLines(entry.rawContent || entry.preview, contentW).slice(0, 10)) {
    rows.push({ kind: "line", text: line, fg: PALETTE.bodyText })
  }
  for (const tr of timingRows) rows.push(tr)
  return rows
}

/** 构造详情栏非概述页签（原文/预览/入参/输出/工具目录）的换行文本列表。 */
export function buildDetailLines(args: {
  readonly entry: TraceEntry
  readonly tab: TraceDetailTabId
  readonly copy: Messages["trace"]
  readonly tools: readonly TraceToolCatalogItem[]
  readonly contentWidth: number
}): readonly string[] {
  const { entry, tab, copy: t, tools, contentWidth: contentW } = args

  if (tab === "systemPrompt" || tab === "raw") {
    return wrapTextLines(entry.rawContent || t.emptyContent, contentW)
  }
  if (tab === "preview") {
    const blocks: string[] = []
    if (entry.reasoning !== undefined && entry.reasoning.length > 0) {
      blocks.push(`[${t.thinkingLabel}]`, entry.reasoning, "")
    }
    blocks.push(entry.rawContent || t.emptyContent)
    return wrapTextLines(blocks.join("\n"), contentW)
  }
  if (tab === "input") {
    return wrapTextLines((entry.inputRaw ?? entry.rawContent) || t.emptyContent, contentW)
  }
  if (tab === "output") {
    return wrapTextLines(
      entry.outputRaw !== undefined && entry.outputRaw.length > 0 ? entry.outputRaw : t.emptyContent,
      contentW,
    )
  }
  if (tab === "tools") {
    if (tools.length === 0) return [t.emptyTools]
    const lines: string[] = []
    for (const tool of tools) {
      lines.push(`• ${tool.name}`)
      if (tool.description.length > 0) {
        for (const wrapped of wrapTextLines(tool.description, Math.max(16, contentW - 2))) {
          lines.push(`  ${wrapped}`)
        }
      }
    }
    return lines
  }
  return []
}
