/**
 * 服务端上下文轨迹采集器（为 TUI `/trace` 弹窗提供实时上下文快照）。
 *
 * 输入：`ctx.session.hook("context")` 的系统提示词/工具目录浅快照，以及 `ctx.session.context({ sessionID })`。
 * 输出：`ContextTraceData`（按轮次组织的系统/用户/上下文/助手/工具/子调用/压缩轨迹条目）。
 * 预期：
 *   - 热路径（`recordContext`）仅做浅引用记录且有界缓存（最多 64 会话），不拷贝大字符串、不影响响应速度；
 *   - 仅在用户主动打开 `/trace` 弹窗时才调用 `ctx.session.context` 解析完整消息与计时；
 *   - 不修改任何发送给模型的消息或系统提示词，对前缀缓存零影响。
 */

import type { Plugin } from "@opencode/plugin"

import { setBounded } from "../shared/bounded.ts"
import { asRecord } from "../shared/json.ts"
import { isSyntheticUserMessage } from "../shared/messages.ts"
import type {
  ContextTraceData,
  TraceEntry,
  TraceEntryStatus,
  TraceTokens,
  TraceToolCatalogItem,
} from "../shared/rpc-trace.ts"

const MAX_SNAPSHOTS = 64
const PREVIEW_LIMIT = 240

/** 不对应上下文内容的纯状态事件类型，渲染轨迹时跳过。 */
const IGNORED_MESSAGE_TYPES = new Set([
  "idle",
  "agent-switched",
  "model-switched",
  "location-switched",
])

type ContextSnapshot = {
  readonly systemTexts: readonly string[]
  readonly tools: readonly TraceToolCatalogItem[]
  readonly agent?: string
  readonly model?: string
  readonly capturedAt: number
}

export type TraceRecorder = {
  /** 在 `session.hook("context")` 中记录最新系统提示词与工具目录快照。 */
  readonly recordContext: (event: {
    readonly sessionID: string
    readonly agent?: string
    readonly model?: { readonly providerID?: string; readonly id?: string; readonly variant?: string | undefined }
    readonly system?: readonly unknown[]
    readonly tools?: Record<string, unknown>
  }) => void
  /** 为指定会话组装完整上下文轨迹数据（仅打开弹窗时按需调用）。 */
  readonly buildTrace: (ctx: Plugin.Context, sessionID: string) => Promise<ContextTraceData>
  /** 会话删除时释放快照。 */
  readonly forget: (sessionID: string) => void
  /** 插件卸载时清空所有快照。 */
  readonly dispose: () => void
}

/** 将多行文本压成适合单行预览的摘要。 */
function collapsePreview(raw: string): string {
  const oneLine = raw.replace(/\s+/g, " ").trim()
  if (oneLine.length <= PREVIEW_LIMIT) return oneLine
  return `${oneLine.slice(0, PREVIEW_LIMIT - 1)}…`
}

/** 安全提取毫秒时间戳（兼容 number / Date / Effect DateTimeUtc / ISO string）。 */
function toEpochMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : undefined
  }
  if (typeof value === "string") {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : undefined
  }
  const rec = asRecord(value)
  if (rec !== undefined && typeof rec["epochMillis"] === "number" && Number.isFinite(rec["epochMillis"])) {
    return rec["epochMillis"]
  }
  return undefined
}

function safeJson(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function formatModelRef(model: unknown): string | undefined {
  const rec = asRecord(model)
  if (rec === undefined) return undefined
  const providerID = typeof rec["providerID"] === "string" ? rec["providerID"].trim() : ""
  const id = typeof rec["id"] === "string" ? rec["id"].trim() : ""
  if (providerID.length === 0 || id.length === 0) return undefined
  const variant = typeof rec["variant"] === "string" && rec["variant"].trim().length > 0 ? `#${rec["variant"].trim()}` : ""
  return `${providerID}/${id}${variant}`
}

function extractSystemTexts(parts: readonly unknown[] | undefined): readonly string[] {
  if (!Array.isArray(parts)) return []
  const out: string[] = []
  for (const part of parts) {
    if (typeof part === "string") {
      if (part.trim().length > 0) out.push(part)
      continue
    }
    const rec = asRecord(part)
    if (rec !== undefined && typeof rec["text"] === "string" && rec["text"].trim().length > 0) {
      out.push(rec["text"])
    }
  }
  return out
}

function extractToolsCatalog(tools: Record<string, unknown> | undefined): readonly TraceToolCatalogItem[] {
  if (tools === undefined) return []
  const out: TraceToolCatalogItem[] = []
  for (const [name, value] of Object.entries(tools)) {
    const rec = asRecord(value)
    const description = typeof rec?.["description"] === "string" ? rec["description"] : ""
    out.push({ name, description })
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  return out
}

function extractTokens(value: unknown): TraceTokens | undefined {
  const rec = asRecord(value)
  if (rec === undefined) return undefined
  const input = typeof rec["input"] === "number" && Number.isFinite(rec["input"]) ? rec["input"] : undefined
  const output = typeof rec["output"] === "number" && Number.isFinite(rec["output"]) ? rec["output"] : undefined
  const reasoning = typeof rec["reasoning"] === "number" && Number.isFinite(rec["reasoning"]) ? rec["reasoning"] : undefined
  const cacheRec = asRecord(rec["cache"])
  const cacheRead =
    typeof cacheRec?.["read"] === "number" && Number.isFinite(cacheRec["read"]) ? cacheRec["read"] : undefined
  const cacheWrite =
    typeof cacheRec?.["write"] === "number" && Number.isFinite(cacheRec["write"]) ? cacheRec["write"] : undefined
  const sum = (input ?? 0) + (output ?? 0) + (reasoning ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
  if (input === undefined && output === undefined && reasoning === undefined && cacheRead === undefined && cacheWrite === undefined) {
    return undefined
  }
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    total: sum,
  }
}

function extractToolContent(content: unknown): string {
  if (!Array.isArray(content)) return ""
  const lines: string[] = []
  for (const item of content) {
    const rec = asRecord(item)
    if (rec === undefined) continue
    if (rec["type"] === "text" && typeof rec["text"] === "string") {
      lines.push(rec["text"])
    } else if (rec["type"] === "file") {
      const name = typeof rec["name"] === "string" ? rec["name"] : typeof rec["uri"] === "string" ? rec["uri"] : "file"
      const mime = typeof rec["mime"] === "string" ? rec["mime"] : ""
      lines.push(`[file: ${name}${mime.length > 0 ? ` (${mime})` : ""}]`)
    }
  }
  return lines.join("\n")
}

function isSubagentToolName(name: string): boolean {
  const lower = name.trim().toLowerCase()
  return lower === "subagent" || lower === "task"
}

export function createTraceRecorder(now: () => number = Date.now): TraceRecorder {
  const snapshots = new Map<string, ContextSnapshot>()

  return {
    recordContext(event) {
      const systemTexts = extractSystemTexts(event.system)
      const tools = extractToolsCatalog(event.tools)
      const model = formatModelRef(event.model)
      setBounded(
        snapshots,
        event.sessionID,
        {
          systemTexts,
          tools,
          ...(typeof event.agent === "string" && event.agent.length > 0 ? { agent: event.agent } : {}),
          ...(model !== undefined ? { model } : {}),
          capturedAt: now(),
        },
        MAX_SNAPSHOTS,
      )
    },

    async buildTrace(ctx, sessionID) {
      const [session, messages] = await Promise.all([
        ctx.session.get({ sessionID }).catch(() => undefined),
        ctx.session.context({ sessionID }).catch(() => []),
      ])
      const snapshot = snapshots.get(sessionID)
      const entries: TraceEntry[] = []

      const pushEntry = (partial: Omit<TraceEntry, "index">): number => {
        const index = entries.length
        entries.push({ ...partial, index })
        return index
      }

      // 1. 初始系统提示词（优先使用 context 钩子捕获的真实系统提示词）
      if (snapshot !== undefined && snapshot.systemTexts.length > 0) {
        const joined = snapshot.systemTexts.join("\n\n---\n\n")
        pushEntry({
          id: "system:0",
          turn: 0,
          step: 0,
          kind: "system",
          lane: 0,
          title: "Initial System Prompt",
          preview: collapsePreview(joined),
          rawContent: joined,
          ...(snapshot.agent !== undefined ? { agent: snapshot.agent } : {}),
          ...(snapshot.model !== undefined ? { model: snapshot.model } : {}),
          startedAt: snapshot.capturedAt,
          status: "completed",
        })
      }

      let currentTurn = 0
      let stepInTurn = 0
      let requestNumber = 0
      let latestAgent = snapshot?.agent
      let latestModel = snapshot?.model

      for (const rawMsg of messages) {
        const msg = asRecord(rawMsg)
        if (msg === undefined) continue
        const type = typeof msg["type"] === "string" ? msg["type"] : ""
        if (IGNORED_MESSAGE_TYPES.has(type)) continue

        const id = typeof msg["id"] === "string" ? msg["id"] : `msg:${String(entries.length)}`
        const timeRec = asRecord(msg["time"])
        const createdAt = toEpochMs(timeRec?.["created"])
        const completedAt = toEpochMs(timeRec?.["completed"])

        if (type === "system") {
          const text = typeof msg["text"] === "string" ? msg["text"] : safeJson(msg)
          pushEntry({
            id,
            turn: currentTurn,
            step: 0,
            kind: "system",
            lane: 0,
            title: "System",
            preview: collapsePreview(text),
            rawContent: text,
            ...(createdAt !== undefined ? { startedAt: createdAt } : {}),
            status: "completed",
          })
          continue
        }

        if (type === "user" || type === "media-user") {
          const metadata = asRecord(msg["metadata"])
          const isSynthetic =
            msg["synthetic"] === true ||
            isSyntheticUserMessage({ type: "user", ...(metadata !== undefined ? { metadata } : {}) })
          const text = typeof msg["text"] === "string" ? msg["text"] : ""
          const files = Array.isArray(msg["files"]) ? msg["files"] : []
          const rawParts = [text]
          if (files.length > 0) {
            rawParts.push(`\n[Attachments (${String(files.length)})]\n${safeJson(files)}`)
          }
          const rawContent = rawParts.filter((s) => s.length > 0).join("\n")

          if (isSynthetic) {
            pushEntry({
              id,
              turn: Math.max(1, currentTurn),
              step: 0,
              kind: "context",
              lane: 0,
              title: "Context",
              preview: collapsePreview(text || rawContent),
              rawContent,
              ...(createdAt !== undefined ? { startedAt: createdAt } : {}),
              status: "completed",
            })
          } else {
            currentTurn += 1
            stepInTurn = 0
            pushEntry({
              id,
              turn: currentTurn,
              step: 0,
              kind: "user",
              lane: 0,
              title: "User",
              preview: collapsePreview(text || rawContent),
              rawContent,
              ...(createdAt !== undefined ? { startedAt: createdAt } : {}),
              status: "completed",
            })
          }
          continue
        }

        if (type === "synthetic" || type === "skill" || type === "shell") {
          const text = typeof msg["text"] === "string" ? msg["text"] : safeJson(msg)
          const label =
            type === "skill"
              ? `Skill${typeof msg["name"] === "string" ? `: ${msg["name"]}` : ""}`
              : type === "shell"
                ? "Shell Context"
                : "Context"
          pushEntry({
            id,
            turn: Math.max(1, currentTurn),
            step: 0,
            kind: "context",
            lane: 0,
            title: label,
            preview: collapsePreview(text),
            rawContent: text,
            ...(createdAt !== undefined ? { startedAt: createdAt } : {}),
            status: "completed",
          })
          continue
        }

        if (type === "assistant") {
          if (currentTurn === 0) currentTurn = 1
          stepInTurn += 1
          requestNumber += 1

          const agent = typeof msg["agent"] === "string" ? msg["agent"] : undefined
          const model = formatModelRef(msg["model"])
          if (agent !== undefined) latestAgent = agent
          if (model !== undefined) latestModel = model

          const content = Array.isArray(msg["content"]) ? msg["content"] : []
          const textParts: string[] = []
          const reasoningParts: string[] = []
          let reasoningMs = 0
          const toolParts: Record<string, unknown>[] = []

          for (const part of content) {
            const pRec = asRecord(part)
            if (pRec === undefined) continue
            if (pRec["type"] === "text" && typeof pRec["text"] === "string") {
              textParts.push(pRec["text"])
            } else if (pRec["type"] === "reasoning" && typeof pRec["text"] === "string") {
              reasoningParts.push(pRec["text"])
              const rTime = asRecord(pRec["time"])
              const rStart = toEpochMs(rTime?.["created"])
              const rEnd = toEpochMs(rTime?.["completed"])
              if (rStart !== undefined && rEnd !== undefined && rEnd >= rStart) {
                reasoningMs += rEnd - rStart
              }
            } else if (pRec["type"] === "tool") {
              toolParts.push(pRec)
            }
          }

          const bodyText = textParts.join("\n").trim()
          const reasoningText = reasoningParts.join("\n").trim()
          const finish = typeof msg["finish"] === "string" ? msg["finish"] : undefined
          const errRec = asRecord(msg["error"])
          const errMsg = typeof errRec?.["message"] === "string" ? errRec["message"] : undefined
          const isError = errRec !== undefined || finish === "error"
          const status: TraceEntryStatus = isError ? "error" : completedAt !== undefined || finish !== undefined ? "completed" : "running"
          const tokens = extractTokens(msg["tokens"])
          const cost = typeof msg["cost"] === "number" && Number.isFinite(msg["cost"]) ? msg["cost"] : undefined
          const durationMs =
            createdAt !== undefined && completedAt !== undefined && completedAt >= createdAt
              ? completedAt - createdAt
              : undefined

          const previewSource =
            bodyText.length > 0
              ? bodyText
              : reasoningText.length > 0
                ? `[思考] ${reasoningText}`
                : toolParts.length > 0
                  ? toolParts
                      .map((tp) => (typeof tp["name"] === "string" ? tp["name"] : "tool"))
                      .join(", ")
                  : errMsg ?? ""
          const rawContent =
            bodyText.length > 0
              ? bodyText
              : errMsg !== undefined
                ? `Error: ${errMsg}`
                : safeJson(msg)

          const parentIndex = pushEntry({
            id,
            turn: currentTurn,
            step: stepInTurn,
            kind: "assistant",
            lane: 1,
            title: model ?? "Assistant",
            preview: collapsePreview(previewSource),
            rawContent,
            ...(reasoningText.length > 0 ? { reasoning: reasoningText } : {}),
            ...(model !== undefined ? { model } : {}),
            ...(agent !== undefined ? { agent } : {}),
            status,
            ...(finish !== undefined ? { finish } : {}),
            ...(isError ? { isError: true } : {}),
            ...(createdAt !== undefined ? { startedAt: createdAt } : {}),
            ...(completedAt !== undefined ? { completedAt } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(reasoningMs > 0 ? { reasoningMs } : {}),
            ...(tokens !== undefined ? { tokens } : {}),
            ...(cost !== undefined ? { cost } : {}),
            requestNumber,
          })

          // 子工具调用条目（挂载在当前助手节点下）
          for (let ti = 0; ti < toolParts.length; ti += 1) {
            const tp = toolParts[ti]
            if (tp === undefined) continue
            const toolName = typeof tp["name"] === "string" ? tp["name"] : "tool"
            const toolId = typeof tp["id"] === "string" ? tp["id"] : `${id}:tool:${String(ti)}`
            const state = asRecord(tp["state"])
            const rawStatus = typeof state?.["status"] === "string" ? state["status"] : "completed"
            const toolStatus: TraceEntryStatus =
              rawStatus === "error" || rawStatus === "running" || rawStatus === "streaming"
                ? rawStatus
                : "completed"
            const inputRaw = state !== undefined && "input" in state ? safeJson(state["input"]) : ""
            const outputFromContent = extractToolContent(state?.["content"])
            const errObj = asRecord(state?.["error"])
            const errText =
              typeof errObj?.["message"] === "string"
                ? errObj["message"]
                : errObj !== undefined
                  ? safeJson(errObj)
                  : ""
            const outputRaw = toolStatus === "error" ? (errText || outputFromContent) : outputFromContent
            const tTime = asRecord(tp["time"]) ?? asRecord(state?.["time"])
            const tCreated = toEpochMs(tTime?.["created"]) ?? createdAt
            const tCompleted = toEpochMs(tTime?.["completed"])
            const tDuration =
              tCreated !== undefined && tCompleted !== undefined && tCompleted >= tCreated
                ? tCompleted - tCreated
                : undefined
            const isSub = isSubagentToolName(toolName)
            const previewText = `${toolName}${inputRaw.length > 0 ? ` · ${collapsePreview(inputRaw)}` : ""}`

            pushEntry({
              id: toolId,
              turn: currentTurn,
              step: stepInTurn,
              kind: isSub ? "subtool" : "tool",
              lane: 2,
              title: toolName,
              preview: collapsePreview(previewText),
              rawContent: outputRaw.length > 0 ? outputRaw : inputRaw,
              ...(inputRaw.length > 0 ? { inputRaw } : {}),
              ...(outputRaw.length > 0 ? { outputRaw } : {}),
              ...(model !== undefined ? { model } : {}),
              ...(agent !== undefined ? { agent } : {}),
              status: toolStatus,
              ...(toolStatus === "error" ? { isError: true } : {}),
              ...(tCreated !== undefined ? { startedAt: tCreated } : {}),
              ...(tCompleted !== undefined ? { completedAt: tCompleted } : {}),
              ...(tDuration !== undefined ? { durationMs: tDuration } : {}),
              requestNumber,
              parentIndex,
            })
          }
          continue
        }

        if (
          type === "compaction" ||
          type === "compaction-completed" ||
          type === "compaction-running" ||
          type === "compaction-failed"
        ) {
          const rawStatus = typeof msg["status"] === "string" ? msg["status"] : ""
          const isError = type === "compaction-failed" || rawStatus === "failed" || rawStatus === "error"
          const isRunning = type === "compaction-running" || rawStatus === "running"
          const status: TraceEntryStatus = isRunning ? "running" : isError ? "error" : "completed"
          const summary =
            typeof msg["summary"] === "string" && msg["summary"].length > 0
              ? msg["summary"]
              : typeof msg["text"] === "string" && msg["text"].length > 0
                ? msg["text"]
                : safeJson(msg)
          const model = formatModelRef(msg["model"])
          if (model !== undefined) latestModel = model
          const tokens = extractTokens(msg["tokens"])
          const cost = typeof msg["cost"] === "number" && Number.isFinite(msg["cost"]) ? msg["cost"] : undefined
          const reason = typeof msg["reason"] === "string" ? msg["reason"] : undefined
          const title = reason !== undefined ? `Compaction (${reason})` : "Compaction"

          pushEntry({
            id,
            turn: currentTurn,
            step: 0,
            kind: "compaction",
            lane: 0,
            title,
            preview: collapsePreview(summary),
            rawContent: summary,
            ...(model !== undefined ? { model } : {}),
            ...(tokens !== undefined ? { tokens } : {}),
            ...(cost !== undefined ? { cost } : {}),
            status,
            ...(isError ? { isError: true } : {}),
            ...(createdAt !== undefined ? { startedAt: createdAt } : {}),
            ...(completedAt !== undefined ? { completedAt } : {}),
          })
          continue
        }

        // 兜底保留未知类型的上下文消息，避免静默丢失
        const fallbackText =
          typeof msg["text"] === "string" && msg["text"].length > 0
            ? msg["text"]
            : typeof msg["summary"] === "string" && msg["summary"].length > 0
              ? msg["summary"]
              : safeJson(msg)
        pushEntry({
          id,
          turn: Math.max(0, currentTurn),
          step: 0,
          kind: "context",
          lane: 0,
          title: type.length > 0 ? type : "Context",
          preview: collapsePreview(fallbackText),
          rawContent: fallbackText,
          ...(createdAt !== undefined ? { startedAt: createdAt } : {}),
          status: "completed",
        })
      }

      const sessionRec = asRecord(session)
      const title =
        typeof sessionRec?.["title"] === "string" && sessionRec["title"].trim().length > 0
          ? sessionRec["title"].trim()
          : sessionID

      return {
        sessionID,
        title,
        ...(latestAgent !== undefined ? { agent: latestAgent } : {}),
        ...(latestModel !== undefined ? { model: latestModel } : {}),
        entries,
        tools: snapshot?.tools ?? [],
        totalTurns: currentTurn,
        capturedAt: now(),
      }
    },

    forget(sessionID) {
      snapshots.delete(sessionID)
    },

    dispose() {
      snapshots.clear()
    },
  }
}
