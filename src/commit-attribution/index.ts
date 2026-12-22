import type { Plugin } from "@opencode/plugin"

import {
  buildCoauthorTrailers,
  type CoauthorContext,
  type CommitAttributionSettings,
} from "../shared/coauthor.ts"
import { setBounded } from "../shared/bounded.ts"
import { asRecord, firstNonEmptyString } from "../shared/json.ts"

const MAX_PENDING_CALLS = 512
import { rewriteGitCommitCommand } from "./git-command.ts"
import {
  AttributionTracker,
  modelHistoryKey,
  parseModelOverride,
  type SessionModel,
  type SubagentDispatch,
} from "./tracker.ts"

/** V2 model.request 钩子事件（只关心 primary 请求）。 */
export type ModelRequestEvent = {
  readonly sessionID: string
  readonly agent: string
  readonly kind: string
  readonly model: {
    readonly id?: string
    readonly modelID?: string
    readonly providerID?: string
  }
}

/** V2 execute.before 工具钩子事件；input 可替换以改写命令。 */
export type ToolBeforeEvent = {
  readonly tool: string
  readonly sessionID: string
  readonly agent: string
  readonly id: string
  input: unknown
}

/** V2 execute.after 工具钩子事件。 */
export type ToolAfterEvent = {
  readonly tool: string
  readonly sessionID: string
  readonly agent: string
  readonly id: string
  readonly input: unknown
  readonly status: "completed" | "error"
  readonly result?: unknown
}

/** 提交署名功能句柄。 */
export type CommitAttribution = {
  readonly tracker: AttributionTracker
  /** 输入：会话 ID；输出：无。预期：清理该会话的模型与待署名子代理，不碰其他会话。 */
  forget(sessionID: string): void
  dispose(): Promise<void>
}

/** 插件上下文里用到的会话信息子集。 */
type SessionInfo = {
  readonly parentID?: string
  readonly agent?: string
  readonly model?: { readonly id: string; readonly providerID: string }
}

/** 派发子代理的待完成调用记录。 */
type PendingSubagentCall = {
  readonly parentSessionID: string
  readonly dispatchID: number
}

/** 已被改写的提交调用记录；成功后用它精确清理本次包含的子代理与模型历史。 */
type PendingCommitCall = {
  readonly sessionID: string
  readonly dispatchIDs: readonly number[]
  readonly modelKeys: readonly string[]
}

/**
 * 输入：插件上下文 + 设置读取函数 + 可选追踪器。
 * 输出：注册好 model.request / execute.before / execute.after 钩子的句柄。
 * 预期：所有追踪按 sessionID 隔离；任何设置读取或会话查询失败都 fail-open 不影响工具执行。
 */
export async function createCommitAttribution(args: {
  readonly ctx: Plugin.Context
  readonly readSettings: () => Promise<CommitAttributionSettings>
  readonly tracker?: AttributionTracker
}): Promise<CommitAttribution> {
  const { ctx } = args
  const tracker = args.tracker ?? new AttributionTracker()
  const pendingSubagentCalls = new Map<string, PendingSubagentCall>()
  const pendingCommits = new Map<string, PendingCommitCall>()

  /** 输入：会话 ID + 工具调用 ID；输出：复合键。预期：不同会话使用相同 callID 也不会互相覆盖。 */
  const callKey = (sessionID: string, callID: string): string => `${sessionID}\u0000${callID}`

  /** 输入：无；输出：当前设置或 undefined。预期：读取失败时静默跳过，不阻断提交。 */
  const readSettingsSafe = async (): Promise<CommitAttributionSettings | undefined> => {
    try {
      return await args.readSettings()
    } catch {
      return undefined
    }
  }

  /** 输入：model.request 事件；输出：无。预期：只记录 primary 请求，按 sessionID 隔离。 */
  const handleModelRequest = (event: ModelRequestEvent): void => {
    if (event.kind !== "primary") return
    const modelID = firstNonEmptyString(event.model.id, event.model.modelID) ?? ""
    if (modelID.trim().length === 0) return
    tracker.recordModel(event.sessionID, {
      providerID: event.model.providerID ?? "",
      modelID,
      agent: event.agent,
    })
  }

  /** 输入：子代理工具调用前事件；输出：无。预期：记录待署名子代理（功能关闭时不记录）。 */
  const handleSubagentBefore = async (event: ToolBeforeEvent): Promise<void> => {
    const input = toolArgs(event.input)
    if (input === undefined) return
    const agent = firstNonEmptyString(input["agent"], input["subagent_type"], input["subagent"], input["agentID"])
    if (agent === undefined) return
    const childSessionID = firstNonEmptyString(
      input["sessionID"],
      input["session_id"],
      input["task_id"],
      input["taskID"],
    )
    const modelOverride = firstNonEmptyString(input["model"])

    const settings = await readSettingsSafe()
    if (settings === undefined || !settings.enabled || !settings.subagentEnabled) return

    const dispatchID = tracker.recordSubagent(event.sessionID, {
      agent,
      ...(childSessionID === undefined ? {} : { childSessionID }),
      ...(modelOverride === undefined ? {} : { modelOverride }),
    })
    setBounded(
      pendingSubagentCalls,
      callKey(event.sessionID, event.id),
      {
        parentSessionID: event.sessionID,
        dispatchID,
      },
      MAX_PENDING_CALLS,
    )
  }

  /** 输入：shell 工具调用前事件；输出：无。预期：识别 git commit 并注入共作者 trailer。 */
  const handleShellBefore = async (event: ToolBeforeEvent): Promise<void> => {
    const input = toolArgs(event.input)
    if (input === undefined) return
    const command = input["command"]
    if (typeof command !== "string") return
    if (!command.includes("git") || !command.includes("commit")) return

    const settings = await readSettingsSafe()
    if (!settings?.enabled) return

    const sessionInfo = await readSessionInfo(ctx, event.sessionID)
    const trackedModel = tracker.getModel(event.sessionID)
    const fallbackModel = sessionModelFromInfo(sessionInfo)
    const mainModel = trackedModel ?? fallbackModel
    const isSubagent = sessionInfo?.parentID !== undefined && sessionInfo.parentID.length > 0
    const ownLineEnabled = isSubagent ? settings.subagentEnabled : settings.mainEnabled

    const mainContext: CoauthorContext | undefined =
      mainModel === undefined || !ownLineEnabled
        ? undefined
        : {
            modelID: mainModel.modelID,
            providerID: mainModel.providerID,
            agent: mainModel.agent ?? event.agent,
          }

    const modelHistory = ownLineEnabled && settings.includeSwitchedModels ? tracker.getModelHistory(event.sessionID) : []
    const switchedMainContexts: CoauthorContext[] = modelHistory.map((model) => ({
      modelID: model.modelID,
      providerID: model.providerID,
      agent: model.agent ?? event.agent,
    }))
    const attributedModelKeys = modelHistory.map((model) => modelHistoryKey(model))

    const pending = tracker.pendingSubagents(event.sessionID)
    const subagentContexts: CoauthorContext[] = []
    const attributedDispatchIDs: number[] = []
    if (settings.subagentEnabled) {
      for (const entry of pending) {
        const resolved = await resolveSubagentModel(ctx, tracker, entry, mainModel)
        if (resolved === undefined) continue
        attributedDispatchIDs.push(entry.id)
        subagentContexts.push({
          modelID: resolved.modelID,
          providerID: resolved.providerID,
          agent: entry.agent,
          subagent: entry.agent,
        })
      }
    }

    const effectiveSettings: CommitAttributionSettings = isSubagent
      ? { ...settings, mainTemplate: settings.subagentTemplate }
      : settings
    const trailers = buildCoauthorTrailers(effectiveSettings, mainContext, subagentContexts, switchedMainContexts)
    if (trailers.length === 0) return

    const rewritten = rewriteGitCommitCommand(command, trailers)
    if (!rewritten.changed) return

    replaceCommand(event, input, rewritten.command)
    if (attributedDispatchIDs.length > 0 || attributedModelKeys.length > 0) {
      setBounded(
        pendingCommits,
        callKey(event.sessionID, event.id),
        {
          sessionID: event.sessionID,
          dispatchIDs: attributedDispatchIDs,
          modelKeys: attributedModelKeys,
        },
        MAX_PENDING_CALLS,
      )
    }
  }

  /** 输入：工具调用前事件；输出：无。预期：按工具类型分发，其他工具直接忽略。 */
  const handleToolBefore = async (event: ToolBeforeEvent): Promise<void> => {
    if (event.tool === "subagent" || event.tool === "task") {
      await handleSubagentBefore(event)
      return
    }
    if (event.tool === "shell" || event.tool === "bash") {
      await handleShellBefore(event)
    }
  }

  /** 输入：工具调用后事件；输出：无。预期：绑定子会话、失败派发清理、成功提交清空已包含子代理。 */
  const handleToolAfter = (event: ToolAfterEvent): void => {
    const key = callKey(event.sessionID, event.id)
    const subagentCall = pendingSubagentCalls.get(key)
    if (subagentCall !== undefined) {
      pendingSubagentCalls.delete(key)
      if (event.status === "error") {
        tracker.removeSubagents(subagentCall.parentSessionID, [subagentCall.dispatchID])
      } else {
        const childSessionID = readChildSessionID(event.result)
        if (childSessionID !== undefined) {
          tracker.attachSubagentSession(subagentCall.parentSessionID, subagentCall.dispatchID, childSessionID)
        }
      }
    }

    const commitCall = pendingCommits.get(key)
    if (commitCall !== undefined) {
      pendingCommits.delete(key)
      if (event.status === "completed") {
        tracker.removeSubagents(commitCall.sessionID, commitCall.dispatchIDs)
        tracker.removeModels(commitCall.sessionID, commitCall.modelKeys)
      }
    }
  }

  /** 输入：会话 ID；输出：无。预期：会话删除时清理该会话状态与挂起调用。 */
  const forget = (sessionID: string): void => {
    tracker.forget(sessionID)
    for (const [callID, call] of pendingSubagentCalls) {
      if (call.parentSessionID === sessionID) pendingSubagentCalls.delete(callID)
    }
    for (const [callID, call] of pendingCommits) {
      if (call.sessionID === sessionID) pendingCommits.delete(callID)
    }
  }

  const modelRegistration = await ctx.session.hook("model.request", (event) => {
    handleModelRequest(event)
  })
  const beforeRegistration = await ctx.tool.hook("execute.before", (event) => handleToolBefore(event))
  const afterRegistration = await ctx.tool.hook("execute.after", (event) => {
    handleToolAfter(event)
  })

  return {
    tracker,
    forget,
    async dispose() {
      await Promise.all([modelRegistration.dispose(), beforeRegistration.dispose(), afterRegistration.dispose()])
    },
  }
}

const TOP_LEVEL_TOOL_KEYS = [
  "command",
  "agent",
  "subagent_type",
  "subagent",
  "agentID",
  "model",
  "sessionID",
  "session_id",
  "task_id",
  "taskID",
] as const

/** 输入：任意工具输入；输出：参数对象。预期：兼容直接参数与 { args: {...} } 包装。 */
function toolArgs(input: unknown): Record<string, unknown> | undefined {
  const record = asRecord(input)
  if (record === undefined) return undefined
  const nested = asRecord(record["args"])
  return nested !== undefined && TOP_LEVEL_TOOL_KEYS.every((key) => record[key] === undefined)
    ? nested
    : record
}

/** 输入：记录字段；输出：非空字符串或 undefined。 */
function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/** 输入：插件上下文 + 会话 ID；输出：会话信息子集或 undefined。预期：查询失败静默忽略。 */
async function readSessionInfo(ctx: Plugin.Context, sessionID: string): Promise<SessionInfo | undefined> {
  try {
    const record = asRecord(await ctx.session.get({ sessionID }))
    if (record === undefined) return undefined
    const parentID = stringField(record, "parentID")
    const agent = stringField(record, "agent")
    const modelRecord = asRecord(record["model"])
    const id = stringField(modelRecord, "id") ?? stringField(modelRecord, "modelID")
    return {
      ...(parentID === undefined ? {} : { parentID }),
      ...(agent === undefined ? {} : { agent }),
      ...(id !== undefined && id.trim().length > 0
        ? { model: { id, providerID: stringField(modelRecord, "providerID") ?? "" } }
        : {}),
    }
  } catch {
    return undefined
  }
}

/** 输入：会话信息；输出：会话当前模型或 undefined。 */
function sessionModelFromInfo(info: SessionInfo | undefined): SessionModel | undefined {
  if (info?.model === undefined) return undefined
  return {
    providerID: info.model.providerID,
    modelID: info.model.id,
    ...(info.agent === undefined ? {} : { agent: info.agent }),
  }
}

/**
 * 输入：插件上下文 + 追踪器 + 派发项 + 父模型。
 * 输出：子代理实际模型；解析顺序：子会话 model.request > 子会话 session.get > 派发 model 覆盖 > 父模型。
 */
async function resolveSubagentModel(
  ctx: Plugin.Context,
  tracker: AttributionTracker,
  entry: SubagentDispatch,
  parentModel: SessionModel | undefined,
): Promise<SessionModel | undefined> {
  let resolved = entry.childSessionID === undefined ? undefined : tracker.getModel(entry.childSessionID)
  if (resolved === undefined && entry.childSessionID !== undefined) {
    resolved = sessionModelFromInfo(await readSessionInfo(ctx, entry.childSessionID))
  }
  if (resolved === undefined && entry.modelOverride !== undefined) {
    const parsed = parseModelOverride(entry.modelOverride)
    if (parsed !== undefined) {
      resolved = {
        providerID: parsed.providerID.length > 0 ? parsed.providerID : (parentModel?.providerID ?? ""),
        modelID: parsed.modelID,
        agent: entry.agent,
      }
    }
  }
  return resolved ?? (parentModel === undefined ? undefined : { ...parentModel, agent: entry.agent })
}

/** 输入：execute.after 的 result；输出：子会话 ID 或 undefined。预期：兼容 sessionID/sessionId/session_id。 */
function readChildSessionID(result: unknown): string | undefined {
  const metadata = asRecord(asRecord(result)?.["metadata"])
  if (metadata === undefined) return undefined
  return firstNonEmptyString(
    metadata["sessionID"],
    metadata["sessionId"],
    metadata["session_id"],
    metadata["childSessionID"],
  )
}

/** 输入：工具事件 + 原参数对象 + 改写后命令；输出：无。预期：原地替换 event.input.command 且保留其他参数。 */
function replaceCommand(event: ToolBeforeEvent, args: Record<string, unknown>, command: string): void {
  const original = asRecord(event.input)
  if (original === undefined) return
  const nested = asRecord(original["args"])
  if (nested !== undefined && args === nested) {
    event.input = { ...original, args: { ...nested, command } }
  } else {
    event.input = { ...original, command }
  }
}
