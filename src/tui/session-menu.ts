/**
 * TUI 会话管理交互流（`/sessions` 与设置中心入口共用）。
 *
 * 输入：TUI 上下文、RPC 客户端、文案访问器、当前保留天数与当前活跃会话 ID。
 * 输出：打开带实时搜索栏（`▍ ⌕`）的统一会话选择弹窗，支持查看、搜索、单删与按天数批量清理旧会话。
 */

import type { Context } from "@opencode/plugin/tui/context"

import type { Messages } from "../i18n/index.ts"
import { errorMessage } from "../shared/json.ts"
import type { ManagedSessionSummary, RpcCallOptions, ToolkitRpcClient } from "../shared/rpc-types.ts"
import {
  showUnifiedConfirm,
  showUnifiedProgress,
  showUnifiedSelect,
  type UnifiedSelectOption,
} from "./settings/sub-dialogs.tsx"

import { MS_PER_DAY, MS_PER_HOUR, MS_PER_MINUTE } from "../shared/timer.ts"

const PRUNE_ACTION_VALUE = "__prune_old__"

type SessionMenuOptions = {
  readonly context: Context
  readonly client: ToolkitRpcClient
  readonly copy: () => Messages
  readonly rpcOptions: () => RpcCallOptions
  readonly getRetentionDays: () => number
  readonly getCurrentSessionID?: () => string | undefined
  readonly now?: () => number
}

/** 格式化会话最近活跃的相对时间。 */
function formatRelativeAge(updatedAt: number, nowMs: number, copy: Messages): string {
  if (!Number.isFinite(updatedAt) || !Number.isFinite(nowMs) || updatedAt <= 0) return copy.sessions.ageUnknown
  const diff = Math.max(0, nowMs - updatedAt)
  if (diff < MS_PER_MINUTE) return copy.sessions.ageJustNow
  if (diff < MS_PER_HOUR) return copy.sessions.ageMinutes(Math.floor(diff / MS_PER_MINUTE))
  if (diff < MS_PER_DAY) return copy.sessions.ageHours(Math.floor(diff / MS_PER_HOUR))
  return copy.sessions.ageDays(Math.floor(diff / MS_PER_DAY))
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return ""
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M tok`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k tok`
  return `${String(tokens)} tok`
}

function formatSessionDetail(session: ManagedSessionSummary, nowMs: number, copy: Messages): string {
  const parts = [formatRelativeAge(session.updatedAt, nowMs, copy)]
  const tok = formatCompactTokens(session.totalTokens)
  if (tok.length > 0) parts.push(tok)
  if (session.running) parts.push(copy.sessions.runningTag)
  else if (session.archived) parts.push(copy.sessions.archivedTag)
  return parts.join(" · ")
}

function formatSessionTitle(session: ManagedSessionSummary): string {
  if (session.running) return `● ${session.title}`
  if (session.archived) return `📦 ${session.title}`
  return session.title
}

/**
 * 打开会话管理主弹窗（支持搜索、单删与按保留天数批量清理）。
 */
export async function openSessionMenu(opts: SessionMenuOptions): Promise<void> {
  const { context, client, copy, rpcOptions, getRetentionDays, getCurrentSessionID } = opts
  const now = opts.now ?? (() => Date.now())
  const toast = (message: string, variant: "info" | "success" | "warning" | "error"): void => {
    context.ui.toast.show({ message, variant })
  }
  const confirmDelete = (text: Messages, title: string, message: string): Promise<boolean> =>
    showUnifiedConfirm(context, {
      title,
      message,
      confirmLabel: text.sessions.confirmDeleteLabel,
      cancelLabel: text.dialog.cancel,
      danger: true,
      hint: text.menu.footerHintEditing,
    })

  let dialogOpen = false
  try {
    for (;;) {
      const text = copy()
      const retentionDays = getRetentionDays()
      const currentSessionID = getCurrentSessionID?.()
      const excludeSessionIDs = currentSessionID !== undefined && currentSessionID.length > 0 ? [currentSessionID] : []

      const listed = await client.sessionsList({ includeArchived: true }, rpcOptions())
      if (!listed.ok) {
        if (dialogOpen) {
          context.ui.dialog.clear()
          dialogOpen = false
        }
        toast(listed.error ?? text.panel.error, "error")
        return
      }

      const nowMs = now()
      const cutoff = nowMs - retentionDays * MS_PER_DAY
      const expiredCount = listed.sessions.filter(
        (item) => !item.running && item.id !== currentSessionID && (item.updatedAt || item.createdAt) < cutoff,
      ).length

      const options: UnifiedSelectOption[] = [
        {
          title: text.sessions.pruneAction(retentionDays),
          value: PRUNE_ACTION_VALUE,
          detail: text.sessions.pruneMatchedDetail(expiredCount),
          tone: "danger",
        },
        ...listed.sessions.map((session): UnifiedSelectOption => ({
          title: formatSessionTitle(session),
          value: session.id,
          detail: formatSessionDetail(session, nowMs, text),
          description: session.directory.length > 0 ? `${session.id} · ${session.directory}` : session.id,
        })),
      ]

      const choice = await showUnifiedSelect(context, {
        title: text.sessions.menuTitle(listed.sessions.length),
        options,
        placeholder: text.sessions.searchPlaceholder,
        emptyText: text.sessions.emptyList,
        hint: text.menu.footerHintPicker,
      })

      if (choice === undefined) {
        dialogOpen = false
        return
      }
      dialogOpen = true

      if (choice === PRUNE_ACTION_VALUE) {
        const preview = await client.sessionsPrune(
          { retentionDays, dryRun: true, excludeSessionIDs },
          rpcOptions(),
        )
        if (!preview.ok) {
          toast(preview.error ?? text.sessions.pruneFailed, "error")
          continue
        }
        if (preview.matchedCount === 0) {
          toast(text.sessions.pruneNone(retentionDays), "info")
          continue
        }
        if (!(await confirmDelete(text, text.sessions.pruneAction(retentionDays), text.sessions.pruneConfirm(preview.matchedCount, retentionDays)))) {
          dialogOpen = false
          continue
        }

        const progress = showUnifiedProgress(
          context,
          text.sessions.pruneAction(retentionDays),
          text.sessions.pruneRunning(0, preview.matchedCount),
          0,
        )
        dialogOpen = false
        let offProgress: (() => void) | undefined
        let result
        try {
          offProgress = client.events.on("sessionsPruneProgress", (event) => {
            const { done, total } = event.data
            progress.update(text.sessions.pruneRunning(done, total), total > 0 ? done / total : 1)
          })
          result = await client.sessionsPrune(
            { retentionDays, dryRun: false, excludeSessionIDs },
            rpcOptions(),
          )
        } finally {
          offProgress?.()
          progress.close()
        }
        toast(
          result.ok
            ? text.sessions.pruneSuccess(result.deletedIDs.length)
            : (result.error ?? text.sessions.prunePartial(result.deletedIDs.length, result.failedCount)),
          result.ok ? "success" : "warning",
        )
        continue
      }

      const selected = listed.sessions.find((item) => item.id === choice)
      if (selected === undefined) continue

      if (selected.running || selected.id === currentSessionID) {
        toast(text.sessions.cannotDeleteActive, "warning")
        continue
      }
      if (!(await confirmDelete(text, text.sessions.deleteTitle, text.sessions.deleteConfirm(selected.title, selected.id)))) {
        dialogOpen = false
        continue
      }

      const progress = showUnifiedProgress(context, text.sessions.deleteTitle, text.sessions.deleting(selected.title))
      dialogOpen = false
      let delRes
      try {
        delRes = await client.sessionDelete({ sessionID: selected.id }, rpcOptions())
      } finally {
        progress.close()
      }
      toast(
        delRes.ok ? text.sessions.deleteSuccess(selected.title) : (delRes.error ?? text.sessions.deleteFailed),
        delRes.ok ? "success" : "error",
      )
    }
  } catch (error) {
    if (dialogOpen) {
      context.ui.dialog.clear()
    }
    toast(errorMessage(error), "error")
  }
}
