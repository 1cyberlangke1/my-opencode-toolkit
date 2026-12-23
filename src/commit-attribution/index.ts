import type { Plugin } from "@opencode/plugin"

import {
  buildCoauthorTrailers,
  renderCoauthorTemplate,
  type CoauthorContext,
  type CommitAttributionSettings,
} from "../shared/coauthor.ts"
import { setBounded } from "../shared/bounded.ts"
import { asRecord, firstNonEmptyString } from "../shared/json.ts"
import type { Lang } from "../shared/settings.ts"
import { resolveExchangeRate, type ExchangeRateResolution } from "./currency.ts"
import {
  calculateCostFromPricing,
  extractPricedModelCatalog,
  matchModelPricing,
  type PricedModelEntry,
} from "./pricing.ts"

const MAX_PENDING_CALLS = 512
const PRICING_CATALOG_TTL_MS = 60_000
import { rewriteGitCommitCommand } from "./git-command.ts"
import {
  AttributionTracker,
  modelHistoryKey,
  parseModelOverride,
  type SessionModel,
  type SubagentDispatch,
} from "./tracker.ts"
import {
  addUsageLedgers,
  buildUsageTrailers,
  extractUsageFromSessionRecord,
  isEmptyUsage,
  totalTokenCount,
  type ActorUsageSummary,
  type UsageLedger,
} from "./usage-trailer.ts"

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
  /** 输入：会话 ID + 本步用量增量 + 可选模型；输出：无。预期：在 step.ended/step.failed 时按模型累计提交前消耗。 */
  recordUsage(sessionID: string, delta: Partial<UsageLedger>, model?: SessionModel): void
  /** 输入：会话 ID；输出：无。预期：清理该会话的模型、用量与待署名子代理，不碰其他会话。 */
  forget(sessionID: string): void
  dispose(): Promise<void>
}

/** 插件上下文里用到的会话信息子集。 */
type SessionInfo = {
  readonly parentID?: string
  readonly agent?: string
  readonly model?: { readonly id: string; readonly providerID: string }
  readonly usage?: UsageLedger
}

/** 派发子代理的待完成调用记录。 */
type PendingSubagentCall = {
  readonly parentSessionID: string
  readonly dispatchID: number
}

/** 本次提交计入的单会话单模型用量扣减条目。 */
type UsageConsumptionEntry = {
  readonly sessionID: string
  readonly modelKey: string
  readonly consumed: UsageLedger
  readonly fromFallback: boolean
  readonly fallbackSnapshot?: UsageLedger
}

/** 归属于指定父会话的子代理派发引用（支持嵌套/孙代子代理）。 */
type OwnedSubagentDispatch = {
  readonly ownerSessionID: string
  readonly entry: SubagentDispatch
}

/** 已被改写的提交调用记录；成功后用它精确清理本次包含的子代理、模型历史与用量账本。 */
type PendingCommitCall = {
  readonly sessionID: string
  readonly dispatchesByOwner: readonly (readonly [string, readonly number[]])[]
  readonly modelKeys: readonly string[]
  readonly usageConsumptions: readonly UsageConsumptionEntry[]
  readonly rewrittenCommitCount: number
}

/**
 * 输入：插件上下文 + 设置读取函数 + 可选语言读取/汇率解析/追踪器。
 * 输出：注册好 model.request / execute.before / execute.after 钩子的句柄。
 * 预期：所有追踪按 sessionID 隔离；任何设置读取、汇率拉取或会话查询失败都 fail-open 不影响工具执行。
 */
export async function createCommitAttribution(args: {
  readonly ctx: Plugin.Context
  readonly readSettings: () => Promise<CommitAttributionSettings>
  readonly readLang?: () => Promise<Lang>
  readonly resolveRate?: (currency: string) => Promise<ExchangeRateResolution>
  readonly readPricedModels?: () => Promise<readonly PricedModelEntry[]>
  readonly tracker?: AttributionTracker
}): Promise<CommitAttribution> {
  const { ctx } = args
  const tracker = args.tracker ?? new AttributionTracker()
  const resolveRate = args.resolveRate ?? ((currency: string) => resolveExchangeRate(currency))
  const pendingSubagentCalls = new Map<string, PendingSubagentCall[]>()
  const pendingCommits = new Map<string, PendingCommitCall[]>()
  const inFlightBeforeCalls = new Map<string, number>()
  const earlyAfterEvents = new Map<string, ToolAfterEvent[]>()
  const activeSessionTokens = new Map<string, Set<number>>()
  let nextSessionToken = 1
  let lastKnownEnabled: boolean | undefined

  const beginSessionGuard = (sessionID: string): number => {
    const token = nextSessionToken
    nextSessionToken += 1
    let set = activeSessionTokens.get(sessionID)
    if (set === undefined) {
      set = new Set<number>()
      activeSessionTokens.set(sessionID, set)
    }
    set.add(token)
    return token
  }
  const isSessionGuardAlive = (sessionID: string, token: number): boolean =>
    activeSessionTokens.get(sessionID)?.has(token) === true
  const endSessionGuard = (sessionID: string, token: number): void => {
    const set = activeSessionTokens.get(sessionID)
    if (set === undefined) return
    set.delete(token)
    if (set.size === 0) activeSessionTokens.delete(sessionID)
  }

  const enqueueBounded = <T>(map: Map<string, T[]>, key: string, item: T): void => {
    const list = map.get(key)
    if (list !== undefined) {
      list.push(item)
      // 刷新 LRU 位置
      map.delete(key)
      map.set(key, list)
      return
    }
    setBounded(map, key, [item], MAX_PENDING_CALLS)
  }
  const dequeueMap = <T>(map: Map<string, T[]>, key: string): T | undefined => {
    const list = map.get(key)
    if (list === undefined || list.length === 0) return undefined
    const item = list.shift()
    if (list.length === 0) map.delete(key)
    return item
  }
  let cachedCatalog: { readonly entries: readonly PricedModelEntry[]; readonly fetchedAt: number } | undefined

  /** 输入：无；输出：当前 OpenCode 模型目录中带有效价格的条目（短时缓存，失败降级为空）。 */
  const readPricedModelsSafe = async (): Promise<readonly PricedModelEntry[]> => {
    if (args.readPricedModels !== undefined) {
      try {
        return await args.readPricedModels()
      } catch {
        return []
      }
    }
    const now = Date.now()
    if (cachedCatalog !== undefined && now - cachedCatalog.fetchedAt < PRICING_CATALOG_TTL_MS) {
      return cachedCatalog.entries
    }
    try {
      const listRes: unknown = await ctx.model.list()
      const rawData = Array.isArray(listRes) ? listRes : asRecord(listRes)?.["data"]
      const records: Record<string, unknown>[] = []
      if (Array.isArray(rawData)) {
        for (const item of rawData) {
          const rec = asRecord(item)
          if (rec !== undefined) records.push(rec)
        }
      }
      const entries = extractPricedModelCatalog(records)
      cachedCatalog = { entries, fetchedAt: now }
      return entries
    } catch {
      return cachedCatalog?.entries ?? []
    }
  }

  /** 输入：无；输出：当前语言设置，读取失败回落 auto。 */
  const readLangSafe = async (): Promise<Lang> => {
    if (args.readLang === undefined) return "auto"
    try {
      return await args.readLang()
    } catch {
      return "auto"
    }
  }

  /** 输入：会话 ID + 工具调用 ID；输出：复合键。预期：不同会话使用相同 callID 也不会互相覆盖。 */
  const callKey = (sessionID: string, callID: string): string => `${sessionID}\u0000${callID}`

  /** 输入：无；输出：当前设置或 undefined。预期：读取失败时静默跳过，不阻断提交。 */
  const readSettingsSafe = async (): Promise<CommitAttributionSettings | undefined> => {
    try {
      const settings = await args.readSettings()
      lastKnownEnabled = settings.enabled
      return settings
    } catch {
      return undefined
    }
  }

  /** 输入：model.request 事件；输出：无。预期：只记录 primary 请求，按 sessionID 隔离；明确关闭时不记录。 */
  const handleModelRequest = (event: ModelRequestEvent): void => {
    if (lastKnownEnabled === false) return
    if (event.kind !== "primary") return
    const modelID = firstNonEmptyString(event.model.id, event.model.modelID) ?? ""
    if (modelID.trim().length === 0) return
    tracker.recordModel(event.sessionID, {
      providerID: event.model.providerID ?? "",
      modelID,
      agent: event.agent,
    })
  }

  /** 输入：子代理工具调用前事件；输出：无。预期：记录待署名子代理（功能关闭或 await 期间会话被删时不记录）。 */
  const handleSubagentBefore = async (event: ToolBeforeEvent): Promise<void> => {
    const input = toolArgs(event.input)
    if (input === undefined) return
    const agent = firstNonEmptyString(
      input["agent"],
      input["subagent_type"],
      input["subagentType"],
      input["subagent"],
      input["agentID"],
      input["agentId"],
    )
    if (agent === undefined) return
    const childSessionID = firstNonEmptyString(
      input["sessionID"],
      input["sessionId"],
      input["session_id"],
      input["childSessionID"],
      input["childSessionId"],
      input["child_session_id"],
      input["task_id"],
      input["taskID"],
    )
    const modelOverride = firstNonEmptyString(input["model"])
    const key = callKey(event.sessionID, event.id)
    const guardToken = beginSessionGuard(event.sessionID)
    inFlightBeforeCalls.set(key, (inFlightBeforeCalls.get(key) ?? 0) + 1)
    try {
      const settings = await readSettingsSafe()
      if (!isSessionGuardAlive(event.sessionID, guardToken)) return
      const needsSubagentTracking =
        settings !== undefined &&
        settings.enabled &&
        (settings.subagentEnabled || settings.showTokenUsage || settings.showCost)
      if (!needsSubagentTracking) return

      const earlyAfter = dequeueMap(earlyAfterEvents, key)
      if (earlyAfter !== undefined) {
        if (earlyAfter.status === "error") return
        const resolvedChild = readChildSessionID(earlyAfter.result) ?? childSessionID
        tracker.recordSubagent(event.sessionID, {
          agent,
          inFlight: false,
          ...(resolvedChild === undefined ? {} : { childSessionID: resolvedChild }),
          ...(modelOverride === undefined ? {} : { modelOverride }),
        })
        return
      }

      const dispatchID = tracker.recordSubagent(event.sessionID, {
        agent,
        inFlight: true,
        ...(childSessionID === undefined ? {} : { childSessionID }),
        ...(modelOverride === undefined ? {} : { modelOverride }),
      })
      enqueueBounded(pendingSubagentCalls, key, {
        parentSessionID: event.sessionID,
        dispatchID,
      })
    } finally {
      endSessionGuard(event.sessionID, guardToken)
      const count = (inFlightBeforeCalls.get(key) ?? 1) - 1
      if (count <= 0) inFlightBeforeCalls.delete(key)
      else inFlightBeforeCalls.set(key, count)
    }
  }

  /** 输入：shell 工具调用前事件；输出：无。预期：识别 git commit 并注入共作者 trailer。 */
  const handleShellBefore = async (event: ToolBeforeEvent, shellDialect: "posix" | "powershell"): Promise<void> => {
    const input = toolArgs(event.input)
    if (input === undefined) return
    const commandField = readCommandField(input)
    if (commandField === undefined) return
    const { key: cmdKey, value: command } = commandField
    if (!/git/i.test(command) || !command.includes("commit")) return

    const key = callKey(event.sessionID, event.id)
    const guardToken = beginSessionGuard(event.sessionID)
    inFlightBeforeCalls.set(key, (inFlightBeforeCalls.get(key) ?? 0) + 1)
    try {
      const settings = await readSettingsSafe()
      if (!isSessionGuardAlive(event.sessionID, guardToken)) return
      if (!settings?.enabled) return

      const sessionInfo = await readSessionInfo(ctx, event.sessionID)
      if (!isSessionGuardAlive(event.sessionID, guardToken)) return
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

      // 递归收集直接子代理与孙代/嵌套子代理，同时跳过仍在运行尚未绑定 childSessionID 的在途派发。
      const pending = collectDescendantSubagents(tracker, event.sessionID).filter(
        (item) => item.entry.childSessionID !== undefined || item.entry.inFlight !== true,
      )
      const subagentContexts: CoauthorContext[] = []
      const attributedDispatches: OwnedSubagentDispatch[] = []
      const childSessionInfoCache = new Map<string, SessionInfo | undefined>()
      const getChildInfo = async (childSessionID: string): Promise<SessionInfo | undefined> => {
        if (childSessionInfoCache.has(childSessionID)) return childSessionInfoCache.get(childSessionID)
        const info = await readSessionInfo(ctx, childSessionID)
        childSessionInfoCache.set(childSessionID, info)
        return info
      }

      if (settings.subagentEnabled) {
        for (const item of pending) {
          const resolved = await resolveSubagentModel(ctx, tracker, item.entry, mainModel, getChildInfo)
          if (resolved === undefined) continue
          attributedDispatches.push(item)
          subagentContexts.push({
            modelID: resolved.modelID,
            providerID: resolved.providerID,
            agent: item.entry.agent,
            subagent: item.entry.agent,
          })
        }
      }

      const effectiveSettings: CommitAttributionSettings = isSubagent
        ? { ...settings, mainTemplate: settings.subagentTemplate }
        : settings
      const coauthorTrailers = buildCoauthorTrailers(
        effectiveSettings,
        mainContext,
        subagentContexts,
        switchedMainContexts,
      )

      const usageConsumptions: UsageConsumptionEntry[] = []
      const usageDispatches: OwnedSubagentDispatch[] = []
      let usageTrailers: readonly string[] = []
      if (settings.showTokenUsage || settings.showCost) {
        const collected = await collectCommitUsageEntries({
          ctx,
          tracker,
          settings: effectiveSettings,
          sessionID: event.sessionID,
          eventAgent: event.agent,
          isSubagent,
          sessionInfo,
          mainModel,
          pendingSubagents: pending,
          getChildInfo,
          ...(settings.showCost ? { resolvePricing: readPricedModelsSafe } : {}),
        })
        usageConsumptions.push(...collected.consumptions)
        usageDispatches.push(...collected.dispatches)
        if (collected.entries.length > 0) {
          const shouldFetchRate = settings.showCost && collected.entries.some((item) => item.costKnown === true)
          const [lang, exchange] = await Promise.all([
            readLangSafe(),
            shouldFetchRate
              ? resolveRate(settings.costCurrency).catch(
                  (): ExchangeRateResolution => ({ currency: "USD", rate: 1, fallbackToUsd: true }),
                )
              : Promise.resolve<ExchangeRateResolution>({ currency: "USD", rate: 1, fallbackToUsd: false }),
          ])
          usageTrailers = buildUsageTrailers({
            settings,
            entries: collected.entries,
            lang,
            exchange,
          })
        }
      }

      if (!isSessionGuardAlive(event.sessionID, guardToken)) return
      if (dequeueMap(earlyAfterEvents, key) !== undefined) return
      if (coauthorTrailers.length === 0 && usageTrailers.length === 0) return

      // 同一条 shell 命令串行多条 git commit 时：Co-authored-by 归属于每个提交，
      // 但 AI-Usage / AI-Tokens 仅记在首个实际改写的 commit 上，避免同一笔消耗被重复记账 N 次。
      const ctxObj = ctx as {
        readonly location?: { readonly directory?: string }
        readonly directory?: string
      }
      const rawDir = ctxObj.location?.directory ?? ctxObj.directory
      const workdir = typeof rawDir === "string" && rawDir.length > 0 ? rawDir : undefined
      const rewritten = rewriteGitCommitCommand(command, coauthorTrailers, usageTrailers, {
        shell: shellDialect,
        ...(workdir === undefined ? {} : { workdir }),
      })
      if (!rewritten.changed) return

      replaceCommand(event, input, cmdKey, rewritten.command)
      const grouped = new Map<string, Set<number>>()
      for (const item of [...attributedDispatches, ...usageDispatches]) {
        let set = grouped.get(item.ownerSessionID)
        if (set === undefined) {
          set = new Set<number>()
          grouped.set(item.ownerSessionID, set)
        }
        set.add(item.entry.id)
      }
      const dispatchesByOwner: (readonly [string, readonly number[]])[] = [...grouped.entries()].map(
        ([owner, ids]) => [owner, [...ids]] as const,
      )
      if (dispatchesByOwner.length > 0 || attributedModelKeys.length > 0 || usageConsumptions.length > 0) {
        enqueueBounded(pendingCommits, key, {
          sessionID: event.sessionID,
          dispatchesByOwner,
          modelKeys: attributedModelKeys,
          usageConsumptions,
          rewrittenCommitCount: rewritten.rewrittenCount ?? 1,
        })
      }
    } finally {
      endSessionGuard(event.sessionID, guardToken)
      const count = (inFlightBeforeCalls.get(key) ?? 1) - 1
      if (count <= 0) inFlightBeforeCalls.delete(key)
      else inFlightBeforeCalls.set(key, count)
    }
  }

  /** 输入：工具调用前事件；输出：无。预期：按工具类型分发，其他工具直接忽略。 */
  const handleToolBefore = async (event: ToolBeforeEvent): Promise<void> => {
    const toolName = event.tool.trim().toLowerCase()
    if (toolName === "subagent" || toolName === "task") {
      await handleSubagentBefore(event)
      return
    }
    if (toolName === "shell" || toolName === "bash" || toolName === "terminal") {
      await handleShellBefore(event, "posix")
      return
    }
    if (toolName === "powershell" || toolName === "pwsh") {
      await handleShellBefore(event, "powershell")
    }
  }

  /** 输入：工具调用后事件；输出：无。预期：绑定子会话、失败派发清理、成功提交清空已包含子代理。 */
  const handleToolAfter = (event: ToolAfterEvent): void => {
    const key = callKey(event.sessionID, event.id)
    const subagentCall = dequeueMap(pendingSubagentCalls, key)
    if (subagentCall !== undefined) {
      if (event.status === "error") {
        tracker.removeSubagents(subagentCall.parentSessionID, [subagentCall.dispatchID])
      } else {
        const childSessionID = readChildSessionID(event.result)
        if (childSessionID !== undefined) {
          tracker.attachSubagentSession(subagentCall.parentSessionID, subagentCall.dispatchID, childSessionID)
        } else {
          tracker.markSubagentSettled(subagentCall.parentSessionID, subagentCall.dispatchID)
        }
      }
      return
    }

    const commitCall = dequeueMap(pendingCommits, key)
    if (commitCall !== undefined) {
      const exitCode = readExitCode(event.result)
      const cleanCompleted = event.status === "completed" && (exitCode === undefined || exitCode === 0)
      const shouldConsume =
        cleanCompleted || (commitCall.rewrittenCommitCount >= 1 && didAnyCommitSucceed(event.result))
      if (shouldConsume) {
        for (const [ownerSessionID, dispatchIDs] of commitCall.dispatchesByOwner) {
          tracker.removeSubagents(ownerSessionID, dispatchIDs)
        }
        tracker.removeModels(commitCall.sessionID, commitCall.modelKeys)
        for (const item of commitCall.usageConsumptions) {
          tracker.consumeModelUsage(
            item.sessionID,
            item.modelKey,
            item.consumed,
            item.fromFallback,
            item.fallbackSnapshot,
          )
        }
      }
      return
    }

    if ((inFlightBeforeCalls.get(key) ?? 0) > 0) {
      enqueueBounded(earlyAfterEvents, key, event)
    }
  }

  /** 输入：会话 ID；输出：无。预期：会话删除时清理该会话状态与挂起调用，并注销在途守卫拦截写回。 */
  const forget = (sessionID: string): void => {
    activeSessionTokens.delete(sessionID)
    tracker.forget(sessionID)
    for (const [key, list] of pendingSubagentCalls) {
      const kept = list.filter((call) => call.parentSessionID !== sessionID)
      if (kept.length === 0) pendingSubagentCalls.delete(key)
      else pendingSubagentCalls.set(key, kept)
    }
    for (const [key, list] of pendingCommits) {
      const kept = list.filter((call) => call.sessionID !== sessionID)
      if (kept.length === 0) pendingCommits.delete(key)
      else pendingCommits.set(key, kept)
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
    recordUsage(sessionID, delta, model) {
      if (lastKnownEnabled === false) return
      tracker.recordUsage(sessionID, delta, model)
    },
    forget,
    async dispose() {
      await Promise.all([modelRegistration.dispose(), beforeRegistration.dispose(), afterRegistration.dispose()])
    },
  }
}

const TOP_LEVEL_TOOL_KEYS = [
  "command",
  "cmd",
  "script",
  "agent",
  "subagent_type",
  "subagentType",
  "subagent",
  "agentID",
  "agentId",
  "model",
  "sessionID",
  "sessionId",
  "session_id",
  "childSessionID",
  "childSessionId",
  "child_session_id",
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
    const usage = extractUsageFromSessionRecord(record)
    return {
      ...(parentID === undefined ? {} : { parentID }),
      ...(agent === undefined ? {} : { agent }),
      ...(id !== undefined && id.trim().length > 0
        ? { model: { id, providerID: stringField(modelRecord, "providerID") ?? "" } }
        : {}),
      ...(usage === undefined ? {} : { usage }),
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
  getChildInfo?: (childSessionID: string) => Promise<SessionInfo | undefined>,
): Promise<SessionModel | undefined> {
  let resolved = entry.childSessionID === undefined ? undefined : tracker.getModel(entry.childSessionID)
  if (resolved === undefined && entry.childSessionID !== undefined) {
    const info =
      getChildInfo !== undefined
        ? await getChildInfo(entry.childSessionID)
        : await readSessionInfo(ctx, entry.childSessionID)
    resolved = sessionModelFromInfo(info)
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

/** 提取去掉渠道前缀后的短模型名。 */
function shortModelName(modelID: string | undefined): string {
  if (modelID === undefined) return ""
  const slash = modelID.lastIndexOf("/")
  return (slash >= 0 ? modelID.slice(slash + 1) : modelID).trim()
}

/** 渲染单个 AI 的展示名（与 Co-authored-by 保持完全一致）。 */
function renderActorDisplayName(
  template: string,
  model: SessionModel | undefined,
  agent: string,
  subagent?: string,
): string {
  if (model === undefined) return subagent ?? agent
  const rendered = renderCoauthorTemplate(template, {
    modelID: model.modelID,
    providerID: model.providerID,
    agent: model.agent ?? agent,
    ...(subagent === undefined ? {} : { subagent }),
  })
    .replace(/[\r\n\0<>]+/g, "")
    .trim()
  return rendered.length > 0 ? rendered : shortModelName(model.modelID)
}

/**
 * 按每个 AI（主代理各切换模型 + 各子代理）分别汇总提交前的 token 消耗与花费。
 * 预期：
 *   1. 主代理切换模型后按时间顺序分别生成多段条目，风格与 Co-authored-by 一一对应；
 *   2. 同一角色且同一展示名的多条记录自动合并（如多个同模型子代理），保持列表整洁；
 *   3. 每个模型独立解析价格：OpenCode 原生 cost > 0 优先，否则按模型目录精确/模糊匹配单价，
 *      区分「已知免费 0 元」与「未知价格（不显示花费）」。
 */
async function collectCommitUsageEntries(args: {
  readonly ctx: Plugin.Context
  readonly tracker: AttributionTracker
  readonly settings: CommitAttributionSettings
  readonly sessionID: string
  readonly eventAgent: string
  readonly isSubagent: boolean
  readonly sessionInfo: SessionInfo | undefined
  readonly mainModel: SessionModel | undefined
  readonly pendingSubagents: readonly OwnedSubagentDispatch[]
  readonly getChildInfo: (childSessionID: string) => Promise<SessionInfo | undefined>
  readonly resolvePricing?: () => Promise<readonly PricedModelEntry[]>
}): Promise<{
  readonly entries: readonly ActorUsageSummary[]
  readonly consumptions: readonly UsageConsumptionEntry[]
  readonly dispatches: readonly OwnedSubagentDispatch[]
}> {
  const {
    ctx,
    tracker,
    settings,
    sessionID,
    eventAgent,
    isSubagent,
    sessionInfo,
    mainModel,
    pendingSubagents,
    getChildInfo,
    resolvePricing,
  } = args
  const consumptions: UsageConsumptionEntry[] = []
  const dispatches: OwnedSubagentDispatch[] = []
  let catalogPromise: Promise<readonly PricedModelEntry[]> | undefined
  const getCatalog = (): Promise<readonly PricedModelEntry[]> => {
    catalogPromise ??= resolvePricing !== undefined ? resolvePricing() : Promise.resolve([])
    return catalogPromise
  }

  /** 对单个模型分桶用量解析真实花费与价格可知性：优先 OpenCode 原生 cost > 0，混合未计价步时按目录补算。 */
  const resolveBucketCost = async (
    ledger: UsageLedger,
    model: SessionModel | undefined,
    unpricedLedger?: UsageLedger,
  ): Promise<{ readonly costUsd: number; readonly known: boolean }> => {
    if (ledger.costUsd > 0) {
      if (
        unpricedLedger !== undefined &&
        totalTokenCount(unpricedLedger) > 0 &&
        model !== undefined &&
        resolvePricing !== undefined
      ) {
        const catalog = await getCatalog()
        const matched = matchModelPricing({ providerID: model.providerID, modelID: model.modelID }, catalog)
        if (matched !== undefined) {
          return {
            costUsd: ledger.costUsd + calculateCostFromPricing(unpricedLedger, matched.tiers),
            known: true,
          }
        }
      }
      return { costUsd: ledger.costUsd, known: true }
    }
    if (totalTokenCount(ledger) === 0 || model === undefined || resolvePricing === undefined) {
      return { costUsd: 0, known: false }
    }
    const catalog = await getCatalog()
    const matched = matchModelPricing({ providerID: model.providerID, modelID: model.modelID }, catalog)
    if (matched === undefined) return { costUsd: 0, known: false }
    return { costUsd: calculateCostFromPricing(ledger, matched.tiers), known: true }
  }

  const mergedByActor = new Map<string, ActorUsageSummary>()
  const pushEntry = (entry: ActorUsageSummary): void => {
    const mergeKey = `${entry.role}\u0000${entry.actor.toLowerCase()}`
    const prev = mergedByActor.get(mergeKey)
    if (prev === undefined) {
      mergedByActor.set(mergeKey, entry)
      return
    }
    const combined = addUsageLedgers(prev, entry)
    const prevKnown = prev.costKnown === true
    const entryKnown = entry.costKnown === true
    const combinedKnown = prevKnown || entryKnown
    const combinedPartial =
      prev.costPartial === true || entry.costPartial === true || prevKnown !== entryKnown
    mergedByActor.set(mergeKey, {
      ...combined,
      actor: prev.actor,
      model: prev.model,
      role: prev.role,
      costKnown: combinedKnown,
      ...(combinedPartial ? { costPartial: true } : {}),
    })
  }

  // 1. 主代理（按切换过的各模型顺序分别生成）
  const mainRole: "main" | "subagent" = isSubagent ? "subagent" : "main"
  if (tracker.hasRecordedUsage(sessionID)) {
    const buckets = tracker.getModelUsages(sessionID)
    const currentMainKey = mainModel !== undefined ? modelHistoryKey(mainModel) : undefined
    for (const bucket of buckets) {
      const bucketModel = bucket.model ?? mainModel
      if (
        !settings.includeSwitchedModels &&
        currentMainKey !== undefined &&
        bucketModel !== undefined &&
        modelHistoryKey(bucketModel) !== currentMainKey
      ) {
        continue
      }
      consumptions.push({ sessionID, modelKey: bucket.key, consumed: bucket.ledger, fromFallback: false })
      const resolved = await resolveBucketCost(bucket.ledger, bucketModel, bucket.unpricedLedger)
      const actor = renderActorDisplayName(settings.mainTemplate, bucketModel, eventAgent)
      pushEntry({
        ...bucket.ledger,
        costUsd: resolved.costUsd,
        actor,
        model: shortModelName(bucketModel?.modelID),
        role: mainRole,
        costKnown: resolved.known,
      })
    }
  } else if (sessionInfo?.usage !== undefined) {
    const delta = tracker.computeFallbackUsage(sessionID, sessionInfo.usage)
    if (!isEmptyUsage(delta)) {
      // 兜底模式下若会话运行过多个不同模型且无原生 cost，不可用最后单个模型的单价给全量 token 估价
      const multiModelFallback = delta.costUsd === 0 && tracker.getModelHistory(sessionID).length > 1
      const resolved = multiModelFallback
        ? { costUsd: 0, known: false }
        : await resolveBucketCost(delta, mainModel)
      const actor = renderActorDisplayName(settings.mainTemplate, mainModel, eventAgent)
      pushEntry({
        ...delta,
        costUsd: resolved.costUsd,
        actor,
        model: shortModelName(mainModel?.modelID),
        role: mainRole,
        costKnown: resolved.known,
      })
      consumptions.push({
        sessionID,
        modelKey: "",
        consumed: delta,
        fromFallback: true,
        fallbackSnapshot: sessionInfo.usage,
      })
    }
  }

  // 2. 子代理（含孙代/嵌套子代理，按派发顺序各自按实际模型分别生成）
  const seenChildSessions = new Set<string>()
  for (const item of pendingSubagents) {
    const entry = item.entry
    const childID = entry.childSessionID
    if (childID === undefined || childID === sessionID || seenChildSessions.has(childID)) continue
    seenChildSessions.add(childID)

    const fallbackChildModel = await resolveSubagentModel(ctx, tracker, entry, mainModel, getChildInfo)
    if (tracker.hasRecordedUsage(childID)) {
      const buckets = tracker.getModelUsages(childID)
      if (buckets.length === 0) continue
      for (const bucket of buckets) {
        const bucketModel = bucket.model ?? fallbackChildModel
        const resolved = await resolveBucketCost(bucket.ledger, bucketModel, bucket.unpricedLedger)
        const actor = renderActorDisplayName(settings.subagentTemplate, bucketModel, entry.agent, entry.agent)
        pushEntry({
          ...bucket.ledger,
          costUsd: resolved.costUsd,
          actor,
          model: shortModelName(bucketModel?.modelID),
          role: "subagent",
          costKnown: resolved.known,
        })
        consumptions.push({ sessionID: childID, modelKey: bucket.key, consumed: bucket.ledger, fromFallback: false })
      }
      dispatches.push(item)
    } else {
      const childInfo = await getChildInfo(childID)
      if (childInfo?.usage === undefined) continue
      const delta = tracker.computeFallbackUsage(childID, childInfo.usage)
      if (isEmptyUsage(delta)) continue
      const resolved = await resolveBucketCost(delta, fallbackChildModel)
      const actor = renderActorDisplayName(settings.subagentTemplate, fallbackChildModel, entry.agent, entry.agent)
      pushEntry({
        ...delta,
        costUsd: resolved.costUsd,
        actor,
        model: shortModelName(fallbackChildModel?.modelID),
        role: "subagent",
        costKnown: resolved.known,
      })
      consumptions.push({
        sessionID: childID,
        modelKey: "",
        consumed: delta,
        fromFallback: true,
        fallbackSnapshot: childInfo.usage,
      })
      dispatches.push(item)
    }
  }

  return {
    entries: [...mergedByActor.values()],
    consumptions,
    dispatches,
  }
}

/** 递归收集直接子代理与孙代/嵌套子代理（带环保护）。 */
function collectDescendantSubagents(
  tracker: AttributionTracker,
  rootSessionID: string,
): readonly OwnedSubagentDispatch[] {
  const result: OwnedSubagentDispatch[] = []
  const visited = new Set<string>([rootSessionID])
  const queue: string[] = [rootSessionID]
  while (queue.length > 0 && result.length < 256) {
    const ownerSessionID = queue.shift()
    if (ownerSessionID === undefined) break
    for (const entry of tracker.pendingSubagents(ownerSessionID)) {
      result.push({ ownerSessionID, entry })
      const childID = entry.childSessionID
      if (childID !== undefined && !visited.has(childID)) {
        visited.add(childID)
        queue.push(childID)
      }
    }
  }
  return result
}

const GIT_COMMIT_SUCCESS_RE = /^\[[^\r\n\]]+\s+[0-9a-f]{7,40}\](?:\s|$)/m

/** 检测部分失败的链式 shell 命令输出里是否已有至少一条 git commit 成功落库（仅检查标准输出字段且行首锚定）。 */
function didAnyCommitSucceed(result: unknown): boolean {
  if (typeof result === "string") return GIT_COMMIT_SUCCESS_RE.test(result)
  const record = asRecord(result)
  if (record === undefined) return false
  for (const key of ["output", "stdout", "text"] as const) {
    const val = record[key]
    if (typeof val === "string" && GIT_COMMIT_SUCCESS_RE.test(val)) return true
  }
  return false
}

/** 从工具执行结果提取显式退出码（若存在）。 */
function readExitCode(result: unknown): number | undefined {
  const record = asRecord(result)
  if (record === undefined) return undefined
  const metadata = asRecord(record["metadata"])
  for (const candidate of [
    record["exitCode"],
    record["exit_code"],
    record["code"],
    metadata?.["exit"],
    metadata?.["exitCode"],
    metadata?.["exit_code"],
  ]) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate
  }
  return undefined
}

/** 从工具参数提取命令字段（兼容 command / cmd / script）。 */
function readCommandField(
  input: Record<string, unknown>,
): { readonly key: "command" | "cmd" | "script"; readonly value: string } | undefined {
  for (const key of ["command", "cmd", "script"] as const) {
    const value = input[key]
    if (typeof value === "string") return { key, value }
  }
  return undefined
}

/** 输入：execute.after 的 result；输出：子会话 ID 或 undefined。预期：兼容 metadata 内与顶层 sessionID/sessionId/session_id/childSessionID。 */
function readChildSessionID(result: unknown): string | undefined {
  const root = asRecord(result)
  const metadata = asRecord(root?.["metadata"])
  return (
    firstNonEmptyString(
      metadata?.["sessionID"],
      metadata?.["sessionId"],
      metadata?.["session_id"],
      metadata?.["childSessionID"],
      metadata?.["childSessionId"],
      metadata?.["child_session_id"],
    ) ??
    firstNonEmptyString(
      root?.["sessionID"],
      root?.["sessionId"],
      root?.["session_id"],
      root?.["childSessionID"],
      root?.["childSessionId"],
      root?.["child_session_id"],
    )
  )
}

/** 输入：工具事件 + 原参数对象 + 命令键名 + 改写后命令；输出：无。预期：原地替换对应命令字段且保留其他参数。 */
function replaceCommand(
  event: ToolBeforeEvent,
  args: Record<string, unknown>,
  key: "command" | "cmd" | "script",
  command: string,
): void {
  const original = asRecord(event.input)
  if (original === undefined) return
  const nested = asRecord(original["args"])
  if (nested !== undefined && args === nested) {
    event.input = { ...original, args: { ...nested, [key]: command } }
  } else {
    event.input = { ...original, [key]: command }
  }
}
