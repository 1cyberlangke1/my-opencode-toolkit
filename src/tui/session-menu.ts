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

const PRUNE_ACTION_VALUE = "__prune_old__"
const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR

export type SessionMenuOptions = {
  readonly context: Context
  readonly client: ToolkitRpcClient
  readonly copy: () => Messages
  readonly rpcOptions: () => RpcCallOptions
  readonly getRetentionDays: () => number
  readonly getCurrentSessionID?: () => string | undefined
  readonly now?: () => number
}

/** 格式化会话最近活跃的相对时间。 */
export function formatRelativeAge(updatedAt: number, nowMs: number, copy: Messages): string {
  if (updatedAt <= 0) return copy.sessions.ageUnknown
  const diff = Math.max(0, nowMs - updatedAt)
  if (diff < MS_PER_MINUTE) return copy.sessions.ageJustNow
  if (diff < MS_PER_HOUR) return copy.sessions.ageMinutes(Math.floor(diff / MS_PER_MINUTE))
  if (diff < MS_PER_DAY) return copy.sessions.ageHours(Math.floor(diff / MS_PER_HOUR))
  return copy.sessions.ageDays(Math.floor(diff / MS_PER_DAY))
}

function formatCompactTokens(tokens: number): string {
  if (tokens <= 0) return ""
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

  try {
    for (;;) {
      const text = copy()
      const retentionDays = getRetentionDays()
      const currentSessionID = getCurrentSessionID?.()
      const excludeSessionIDs = currentSessionID !== undefined && currentSessionID.length > 0 ? [currentSessionID] : []

      const listed = await client.sessionsList({ includeArchived: true }, rpcOptions())
      if (!listed.ok) {
        context.ui.toast.show({
          message: listed.error ?? text.panel.error,
          variant: "error",
        })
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

      if (choice === undefined) return

      if (choice === PRUNE_ACTION_VALUE) {
        const preview = await client.sessionsPrune(
          { retentionDays, dryRun: true, excludeSessionIDs },
          rpcOptions(),
        )
        if (!preview.ok) {
          context.ui.toast.show({
            message: preview.error ?? text.sessions.pruneFailed,
            variant: "error",
          })
          continue
        }
        if (preview.matchedCount === 0) {
          context.ui.toast.show({
            message: text.sessions.pruneNone(retentionDays),
            variant: "info",
          })
          continue
        }

        const confirmed = await showUnifiedConfirm(context, {
          title: text.sessions.pruneAction(retentionDays),
          message: text.sessions.pruneConfirm(preview.matchedCount, retentionDays),
          confirmLabel: text.sessions.confirmDeleteLabel,
          cancelLabel: text.dialog.cancel,
          danger: true,
          hint: text.menu.footerHintEditing,
        })
        if (!confirmed) continue

        const progress = showUnifiedProgress(
          context,
          text.sessions.pruneAction(retentionDays),
          text.sessions.pruneRunning(0, preview.matchedCount),
          0,
        )
        const offProgress = client.events.on("sessionsPruneProgress", (event) => {
          const { done, total } = event.data
          const ratio = total > 0 ? done / total : 1
          progress.update(text.sessions.pruneRunning(done, total), ratio)
        })
        let result
        try {
          result = await client.sessionsPrune(
            { retentionDays, dryRun: false, excludeSessionIDs },
            rpcOptions(),
          )
        } finally {
          offProgress()
          progress.close()
        }
        if (result.ok) {
          context.ui.toast.show({
            message: text.sessions.pruneSuccess(result.deletedIDs.length),
            variant: "success",
          })
        } else {
          context.ui.toast.show({
            message: result.error ?? text.sessions.prunePartial(result.deletedIDs.length, result.failedCount),
            variant: "warning",
          })
        }
        continue
      }

      const selected = listed.sessions.find((item) => item.id === choice)
      if (selected === undefined) continue

      if (selected.running || selected.id === currentSessionID) {
        context.ui.toast.show({
          message: text.sessions.cannotDeleteActive,
          variant: "warning",
        })
        continue
      }

      const confirmed = await showUnifiedConfirm(context, {
        title: text.sessions.deleteTitle,
        message: text.sessions.deleteConfirm(selected.title, selected.id),
        confirmLabel: text.sessions.confirmDeleteLabel,
        cancelLabel: text.dialog.cancel,
        danger: true,
        hint: text.menu.footerHintEditing,
      })
      if (!confirmed) continue

      const progress = showUnifiedProgress(context, text.sessions.deleteTitle, text.sessions.deleting(selected.title))
      let delRes
      try {
        delRes = await client.sessionDelete({ sessionID: selected.id }, rpcOptions())
      } finally {
        progress.close()
      }
      if (delRes.ok) {
        context.ui.toast.show({
          message: text.sessions.deleteSuccess(selected.title),
          variant: "success",
        })
      } else {
        context.ui.toast.show({
          message: delRes.error ?? text.sessions.deleteFailed,
          variant: "error",
        })
      }
    }
  } catch (error) {
    context.ui.toast.show({
      message: errorMessage(error),
      variant: "error",
    })
  }
}
