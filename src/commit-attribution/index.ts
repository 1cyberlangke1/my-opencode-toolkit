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
}

/** 已被改写的提交调用记录；成功后用它精确清理本次包含的子代理、模型历史与用量账本。 */
type PendingCommitCall = {
  readonly sessionID: string
  readonly dispatchIDs: readonly number[]
  readonly modelKeys: readonly string[]
  readonly usageConsumptions: readonly UsageConsumptionEntry[]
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
  const pendingSubagentCalls = new Map<string, PendingSubagentCall>()
  const pendingCommits = new Map<string, PendingCommitCall>()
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
    const needsSubagentTracking =
      settings !== undefined &&
      settings.enabled &&
      (settings.subagentEnabled || settings.showTokenUsage || settings.showCost)
    if (!needsSubagentTracking) return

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
    if (!/git/i.test(command) || !command.includes("commit")) return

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
    const childSessionInfoCache = new Map<string, SessionInfo | undefined>()
    const getChildInfo = async (childSessionID: string): Promise<SessionInfo | undefined> => {
      if (childSessionInfoCache.has(childSessionID)) return childSessionInfoCache.get(childSessionID)
      const info = await readSessionInfo(ctx, childSessionID)
      childSessionInfoCache.set(childSessionID, info)
      return info
    }

    if (settings.subagentEnabled) {
      for (const entry of pending) {
        const resolved = await resolveSubagentModel(ctx, tracker, entry, mainModel, getChildInfo)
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
    const coauthorTrailers = buildCoauthorTrailers(
      effectiveSettings,
      mainContext,
      subagentContexts,
      switchedMainContexts,
    )

    const usageConsumptions: UsageConsumptionEntry[] = []
    const usageDispatchIDs: number[] = []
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
      usageDispatchIDs.push(...collected.dispatchIDs)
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

    if (coauthorTrailers.length === 0 && usageTrailers.length === 0) return

    // 同一条 shell 命令串行多条 git commit 时：Co-authored-by 归属于每个提交，
    // 但 AI-Usage / AI-Tokens 仅记在首个实际改写的 commit 上，避免同一笔消耗被重复记账 N 次。
    const rewritten = rewriteGitCommitCommand(command, coauthorTrailers, usageTrailers)
    if (!rewritten.changed) return

    replaceCommand(event, input, rewritten.command)
    const allDispatchIDs = [...new Set([...attributedDispatchIDs, ...usageDispatchIDs])]
    if (allDispatchIDs.length > 0 || attributedModelKeys.length > 0 || usageConsumptions.length > 0) {
      setBounded(
        pendingCommits,
        callKey(event.sessionID, event.id),
        {
          sessionID: event.sessionID,
          dispatchIDs: allDispatchIDs,
          modelKeys: attributedModelKeys,
          usageConsumptions,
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
        for (const item of commitCall.usageConsumptions) {
          tracker.consumeModelUsage(item.sessionID, item.modelKey, item.consumed, item.fromFallback)
        }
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
    recordUsage(sessionID, delta, model) {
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
  readonly pendingSubagents: readonly SubagentDispatch[]
  readonly getChildInfo: (childSessionID: string) => Promise<SessionInfo | undefined>
  readonly resolvePricing?: () => Promise<readonly PricedModelEntry[]>
}): Promise<{
  readonly entries: readonly ActorUsageSummary[]
  readonly consumptions: readonly UsageConsumptionEntry[]
  readonly dispatchIDs: readonly number[]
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
  const dispatchIDs: number[] = []
  let catalogPromise: Promise<readonly PricedModelEntry[]> | undefined
  const getCatalog = (): Promise<readonly PricedModelEntry[]> => {
    catalogPromise ??= resolvePricing !== undefined ? resolvePricing() : Promise.resolve([])
    return catalogPromise
  }

  /** 对单个模型分桶用量解析真实花费与价格可知性：优先 OpenCode 原生 cost > 0，否则查表/模糊匹配单价。 */
  const resolveBucketCost = async (
    ledger: UsageLedger,
    model: SessionModel | undefined,
  ): Promise<{ readonly costUsd: number; readonly known: boolean }> => {
    if (ledger.costUsd > 0) return { costUsd: ledger.costUsd, known: true }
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
    const combinedKnown = prev.costKnown === true && entry.costKnown === true
    mergedByActor.set(mergeKey, {
      ...combined,
      actor: prev.actor,
      model: prev.model,
      role: prev.role,
      costKnown: combinedKnown,
    })
  }

  // 1. 主代理（按切换过的各模型顺序分别生成）
  const mainRole: "main" | "subagent" = isSubagent ? "subagent" : "main"
  if (tracker.hasRecordedUsage(sessionID)) {
    const buckets = tracker.getModelUsages(sessionID)
    const currentMainKey = mainModel !== undefined ? modelHistoryKey(mainModel) : undefined
    for (const bucket of buckets) {
      const bucketModel = bucket.model ?? mainModel
      consumptions.push({ sessionID, modelKey: bucket.key, consumed: bucket.ledger, fromFallback: false })
      if (
        !settings.includeSwitchedModels &&
        currentMainKey !== undefined &&
        bucketModel !== undefined &&
        modelHistoryKey(bucketModel) !== currentMainKey
      ) {
        continue
      }
      const resolved = await resolveBucketCost(bucket.ledger, bucketModel)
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
      const resolved = await resolveBucketCost(delta, mainModel)
      const actor = renderActorDisplayName(settings.mainTemplate, mainModel, eventAgent)
      pushEntry({
        ...delta,
        costUsd: resolved.costUsd,
        actor,
        model: shortModelName(mainModel?.modelID),
        role: mainRole,
        costKnown: resolved.known,
      })
      consumptions.push({ sessionID, modelKey: "", consumed: delta, fromFallback: true })
    }
  }

  // 2. 子代理（按派发顺序，各自按实际模型分别生成）
  const seenChildSessions = new Set<string>()
  for (const entry of pendingSubagents) {
    const childID = entry.childSessionID
    if (childID === undefined || childID === sessionID || seenChildSessions.has(childID)) continue
    seenChildSessions.add(childID)

    const fallbackChildModel = await resolveSubagentModel(ctx, tracker, entry, mainModel, getChildInfo)
    if (tracker.hasRecordedUsage(childID)) {
      const buckets = tracker.getModelUsages(childID)
      if (buckets.length === 0) continue
      for (const bucket of buckets) {
        const bucketModel = bucket.model ?? fallbackChildModel
        const resolved = await resolveBucketCost(bucket.ledger, bucketModel)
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
      dispatchIDs.push(entry.id)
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
      consumptions.push({ sessionID: childID, modelKey: "", consumed: delta, fromFallback: true })
      dispatchIDs.push(entry.id)
    }
  }

  return {
    entries: [...mergedByActor.values()],
    consumptions,
    dispatchIDs,
  }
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
