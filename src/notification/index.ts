import type { Plugin } from "@opencode/plugin"

import type { SessionRoles } from "../shared/session-role.ts"
import { localeOf, resolveMessages, type Messages } from "../i18n/index.ts"
import { setBounded } from "../shared/bounded.ts"
import { readEventSessionID } from "../shared/events.ts"
import { truncate } from "../shared/format.ts"
import { isSyntheticUserMessage } from "../shared/messages.ts"
import { loadSettings } from "../shared/settings-store.ts"
import type { Settings } from "../shared/settings.ts"
import { ownsSession } from "../shared/session.ts"
import { createSender, type NotificationSender } from "./send.ts"

/** 通知类型。 */
type NotificationKind = "completed" | "question" | "permission"

/** 同一会话完成通知的去重窗口（idle 与 execution.succeeded 会同时到达）。 */
const COMPLETE_DEDUPE_MS = 1000
/** 完成通知去重表的容量上限，避免未删除会话导致缓存无界增长。 */
const MAX_DEDUPE_ENTRIES = 500

/** 预览文本上限。 */
const PREVIEW_MAX = 200

/** 通知控制器。 */
export type Notifier = {
  /** 输入：会话事件；输出：无。预期：完成/权限事件按设置发系统通知。 */
  handle(event: { readonly type: string; readonly data: unknown }): Promise<void>
  /** 输入：工具名 + 会话；输出：无。预期：`question` 工具触发提问通知。 */
  handleToolBefore(input: { readonly tool: string; readonly sessionID: string }): Promise<void>
  /** 输入：无；输出：无。预期：清理去重缓存。 */
  dispose(): void
}

/** 输入：文本；输出：空白折叠成单行。 */
function collapse(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
}

/**
 * 输入：插件上下文、存储、会话角色、可选发送函数与平台。
 * 输出：通知控制器。
 * 预期：发送失败静默；子代理在 onlyMainSession 下不通知；完成通知带消息预览。
 */
export function createNotifier(args: {
  readonly ctx: Plugin.Context
  readonly roles: SessionRoles
  /** 测试注入；生产路径从 JSONC 读取。 */
  readonly settings?: Settings
  readonly send?: NotificationSender
  readonly platform?: NodeJS.Platform
  readonly now?: () => number
}): Notifier {
  const { ctx, roles } = args
  const currentSettings = async (): Promise<Settings> => args.settings ?? loadSettings(ctx)
  const send = args.send ?? createSender(args.platform ?? process.platform)
  const clock = args.now ?? Date.now
  const lastCompleteAt = new Map<string, number>()

  /**
   * 输入：会话 ID + 文案。
   * 输出：`User: ...` / `Assistant: ...` 两行（可能为空）。
   * 预期：取最后一条用户文本与最后一条助手文本的最后一行；读取失败返回空。
   */
  const buildPreview = async (sessionID: string, messages: Messages): Promise<string[]> => {
    const history = await ctx.session.context({ sessionID }).catch(() => undefined)
    if (history === undefined) return []

    let userText = ""
    let assistantText = ""
    for (let index = history.length - 1; index >= 0; index -= 1) {
      const message = history[index]
      if (message === undefined) continue
      if (userText === "" && message.type === "user" && !isSyntheticUserMessage(message)) {
        userText = collapse(message.text)
      }
      if (assistantText === "" && message.type === "assistant") {
        const text = message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n")
        assistantText = collapse(text)
      }
      if (userText !== "" && assistantText !== "") break
    }

    return [
      userText === "" ? "" : `${messages.notification.user}: ${truncate(userText, PREVIEW_MAX)}`,
      assistantText === "" ? "" : `${messages.notification.assistant}: ${truncate(assistantText, PREVIEW_MAX)}`,
    ].filter(Boolean)
  }

  /** 输入：会话 + 设置 + 通知类型；输出：无。预期：标题带会话名，发送失败静默。 */
  const notify = async (sessionID: string, settings: Settings, kind: NotificationKind): Promise<void> => {
    const messages = resolveMessages(localeOf(settings.lang))
    const session = await ctx.session.get({ sessionID }).catch(() => undefined)
    const name = session?.title?.trim() ?? ""
    const title = name.length > 0 ? `${messages.notification.title} · ${name}` : messages.notification.title
    const detail = kind === "completed" ? await buildPreview(sessionID, messages) : []
    const body = [messages.notification[kind], ...detail].join("\n")

    try {
      await send(title, body)
    } catch {
      // 通知是尽力而为，失败不影响会话
    }
  }

  /** 输入：会话 ID + 设置；输出：是否应通知。预期：onlyMainSession 时跳过子代理。 */
  const allowed = async (sessionID: string, settings: Settings): Promise<boolean> => {
    if (!settings.notification.onlyMainSession) return true
    return !(await roles.isSubagent(sessionID))
  }

  /**
   * 输入：会话 ID。
   * 输出：该会话是否属于当前插件实例的 location。
   * 预期：插件按 location 各加载一份，系统通知是副作用；只让会话所属 location 的实例发送，
   *       避免同一完成/权限事件弹出多次。读不到会话时拒绝——宁可少发一次，也不能重复弹窗。
   */
  const inLocation = (sessionID: string): Promise<boolean> => ownsSession(ctx, sessionID)

  const NOTIFY_FLAG = {
    completed: "onComplete",
    permission: "onPermission",
    question: "onQuestion",
  } as const satisfies Record<NotificationKind, keyof Settings["notification"]>

  /** 输入：会话 ID + 通知类型；输出：允许发送时的设置，否则 undefined。 */
  const resolveNotifiableSettings = async (
    sessionID: string,
    kind: NotificationKind,
  ): Promise<Settings | undefined> => {
    const settings = await currentSettings()
    if (!settings.enabled || !settings.notification.enabled || !settings.notification[NOTIFY_FLAG[kind]]) {
      return undefined
    }
    if (!(await inLocation(sessionID)) || !(await allowed(sessionID, settings))) return undefined
    return settings
  }

  return {
    async handle(event) {
      const sessionID = readEventSessionID(event)
      if (sessionID === undefined) return

      if (event.type === "session.deleted") {
        lastCompleteAt.delete(sessionID)
        return
      }

      const kind: NotificationKind | undefined =
        event.type === "session.idle" || event.type === "session.execution.succeeded"
          ? "completed"
          : event.type === "permission.asked"
            ? "permission"
            : undefined
      // step/usage 等高频事件与通知无关：先过滤，避免无谓的 settings 读取和 session.get。
      if (kind === undefined) return

      const settings = await resolveNotifiableSettings(sessionID, kind)
      if (settings === undefined) return

      // idle 与 execution.succeeded 是同一轮结束的两个信号，合并成一次通知。
      if (kind === "completed") {
        const at = clock()
        const last = lastCompleteAt.get(sessionID)
        if (last !== undefined && Number.isFinite(at) && Number.isFinite(last) && at >= last && at - last < COMPLETE_DEDUPE_MS) {
          return
        }
        if (Number.isFinite(at)) setBounded(lastCompleteAt, sessionID, at, MAX_DEDUPE_ENTRIES)
      }
      await notify(sessionID, settings, kind)
    },

    async handleToolBefore(input) {
      if (typeof input.tool !== "string" || input.tool.toLowerCase() !== "question") return
      const settings = await resolveNotifiableSettings(input.sessionID, "question")
      if (settings === undefined) return
      await notify(input.sessionID, settings, "question")
    },

    dispose() {
      lastCompleteAt.clear()
    },
  }
}
