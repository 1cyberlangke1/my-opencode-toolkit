/**
 * 会话级模型与子代理派发追踪器。
 *
 * 输入：会话 ID + 模型/子代理事件。
 * 输出：按会话隔离的当前模型与待署名子代理列表。
 * 预期：所有状态都以 sessionID 为 key，禁止任何全局「当前会话」变量，避免跨对话串线。
 */

import { setBounded } from "../shared/bounded.ts"
import {
  EMPTY_USAGE_LEDGER,
  addUsageLedgers,
  isEmptyUsage,
  nonNegativeNumber,
  subtractUsageLedgers,
  totalTokenCount,
  type UsageLedger,
} from "./usage-trailer.ts"

const MAX_TRACKED_SESSIONS = 1024
const MAX_MODEL_HISTORY_PER_SESSION = 32
const MAX_SUBAGENTS_PER_SESSION = 128

/** 计算会话模型历史去重键。 */
export function modelHistoryKey(model: Pick<SessionModel, "providerID" | "modelID">): string {
  return `${model.providerID}/${model.modelID}`
}

/** 会话当前使用的模型与代理。 */
export type SessionModel = {
  readonly providerID: string
  readonly modelID: string
  readonly agent?: string
}

/** 父会话派发出去、等待在下次成功提交中署名的子代理。 */
export type SubagentDispatch = {
  readonly id: number
  readonly agent: string
  readonly childSessionID?: string
  readonly modelOverride?: string
  readonly inFlight?: boolean
}

/**
 * 输入：模型覆盖字符串（"provider/model#variant" 或 "model"）。
 * 输出：拆分后的 providerID/modelID；空值返回 undefined。
 * 预期：只按第一个斜杠拆 provider，保留 modelID 里的剩余斜杠；去掉 #variant。
 */
export function parseModelOverride(value: string): { providerID: string; modelID: string } | undefined {
  const withoutVariant = value.split("#")[0]?.trim() ?? ""
  if (withoutVariant.length === 0) return undefined
  const slash = withoutVariant.indexOf("/")
  if (slash === -1) return { providerID: "", modelID: withoutVariant }
  if (slash === 0) return undefined
  const providerID = withoutVariant.slice(0, slash).trim()
  const modelID = withoutVariant.slice(slash + 1).trim()
  if (providerID.length === 0 || modelID.length === 0) return undefined
  return { providerID, modelID }
}

/** 单会话下按模型分桶的用量记录。 */
export type ModelUsageBucket = {
  readonly key: string
  readonly model?: SessionModel
  readonly ledger: UsageLedger
  /** 其中原生 cost 为 0 的未计价步用量（供混合计费时按目录补算）。 */
  readonly unpricedLedger?: UsageLedger
}

function sanitizeLedger(ledger: UsageLedger): UsageLedger {
  return {
    input: nonNegativeNumber(ledger.input),
    output: nonNegativeNumber(ledger.output),
    reasoning: nonNegativeNumber(ledger.reasoning),
    cacheRead: nonNegativeNumber(ledger.cacheRead),
    cacheWrite: nonNegativeNumber(ledger.cacheWrite),
    costUsd: nonNegativeNumber(ledger.costUsd),
    steps: nonNegativeNumber(ledger.steps),
  }
}

/** 会话级追踪器：模型表、按模型分桶用量表与子代理待署名表全部按 sessionID 隔离。 */
export class AttributionTracker {
  private readonly models = new Map<string, SessionModel>()
  private readonly modelHistory = new Map<string, SessionModel[]>()
  private readonly subagents = new Map<string, SubagentDispatch[]>()
  private readonly modelUsage = new Map<string, Map<string, ModelUsageBucket>>()
  private readonly recordedUsageSessions = new Map<string, true>()
  private readonly fallbackConsumed = new Map<string, UsageLedger>()
  private readonly deferredForget = new Set<string>()
  private nextDispatchId = 1

  /** 输入：会话 ID + 模型；输出：无。预期：空 modelID 忽略；新记录缺 agent 时沿用旧 agent，并按 provider/model 去重追加到历史。 */
  recordModel(sessionID: string, model: SessionModel): void {
    const modelID = model.modelID.trim()
    if (modelID.length === 0) return
    const providerID = model.providerID.trim()
    const previous = this.models.get(sessionID)
    const agent = model.agent ?? previous?.agent
    const entry: SessionModel = {
      providerID,
      modelID,
      ...(agent === undefined ? {} : { agent }),
    }
    setBounded(this.models, sessionID, entry, MAX_TRACKED_SESSIONS)

    const key = modelHistoryKey(entry)
    const existing = this.modelHistory.get(sessionID)
    if (existing === undefined) {
      setBounded(this.modelHistory, sessionID, [entry], MAX_TRACKED_SESSIONS)
      return
    }
    const index = existing.findIndex((item) => modelHistoryKey(item) === key)
    if (index >= 0) {
      existing[index] = entry
      return
    }
    existing.push(entry)
    if (existing.length > MAX_MODEL_HISTORY_PER_SESSION) {
      existing.splice(0, existing.length - MAX_MODEL_HISTORY_PER_SESSION)
    }
  }

  /** 输入：会话 ID；输出：该会话自上次成功提交以来使用过的模型历史快照（按首次出现顺序）。 */
  getModelHistory(sessionID: string): readonly SessionModel[] {
    return (this.modelHistory.get(sessionID) ?? []).map((entry) => ({ ...entry }))
  }

  /** 输入：会话 ID + 已成功提交所包含的模型键列表；输出：无。预期：只移除指定项，避免丢掉提交期间新切换的模型。 */
  removeModels(sessionID: string, keys: readonly string[]): void {
    if (keys.length === 0) return
    const list = this.modelHistory.get(sessionID)
    if (list === undefined) return
    const keySet = new Set(keys)
    const remaining = list.filter((entry) => !keySet.has(modelHistoryKey(entry)))
    if (remaining.length === 0) this.modelHistory.delete(sessionID)
    else this.modelHistory.set(sessionID, remaining)
  }

  /** 输入：会话 ID；输出：该会话最近记录的模型（没有则 undefined）。 */
  getModel(sessionID: string): SessionModel | undefined {
    return this.models.get(sessionID)
  }

  /** 输入：父会话 ID + 子代理派发信息；输出：本次派发唯一 id。预期：按调用顺序追加。 */
  recordSubagent(
    parentSessionID: string,
    input: {
      readonly agent: string
      readonly childSessionID?: string
      readonly modelOverride?: string
      readonly inFlight?: boolean
    },
  ): number {
    const id = this.nextDispatchId
    this.nextDispatchId += 1
    const dispatch: SubagentDispatch = {
      id,
      agent: input.agent,
      ...(input.childSessionID === undefined ? {} : { childSessionID: input.childSessionID }),
      ...(input.modelOverride === undefined ? {} : { modelOverride: input.modelOverride }),
      ...(input.inFlight === undefined ? {} : { inFlight: input.inFlight }),
    }
    const list = this.subagents.get(parentSessionID)
    if (list === undefined) {
      setBounded(this.subagents, parentSessionID, [dispatch], MAX_TRACKED_SESSIONS)
    } else {
      list.push(dispatch)
      if (list.length > MAX_SUBAGENTS_PER_SESSION) {
        list.splice(0, list.length - MAX_SUBAGENTS_PER_SESSION)
      }
    }
    return id
  }

  /** 输入：父会话 ID + 派发 id；输出：无。预期：标记该派发已结束在途状态（避免 pending Map 淘汰导致误判）。 */
  markSubagentSettled(parentSessionID: string, dispatchID: number): void {
    const list = this.subagents.get(parentSessionID)
    if (list === undefined) return
    const index = list.findIndex((entry) => entry.id === dispatchID)
    if (index === -1) return
    const entry = list[index]
    if (entry?.inFlight !== true) return
    list[index] = {
      id: entry.id,
      agent: entry.agent,
      ...(entry.childSessionID === undefined ? {} : { childSessionID: entry.childSessionID }),
      ...(entry.modelOverride === undefined ? {} : { modelOverride: entry.modelOverride }),
    }
  }

  /** 输入：父会话 ID + 派发 id + 子会话 ID；输出：无。预期：只补全对应派发项的子会话 ID。 */
  attachSubagentSession(parentSessionID: string, dispatchID: number, childSessionID: string): void {
    const list = this.subagents.get(parentSessionID)
    if (list === undefined) return
    const index = list.findIndex((entry) => entry.id === dispatchID)
    if (index === -1) return
    const entry = list[index]
    if (entry === undefined) return
    list[index] = {
      id: entry.id,
      agent: entry.agent,
      childSessionID,
      ...(entry.modelOverride === undefined ? {} : { modelOverride: entry.modelOverride }),
    }
  }

  /** 输入：父会话 ID；输出：按派发顺序排列的子代理列表快照。 */
  pendingSubagents(parentSessionID: string): readonly SubagentDispatch[] {
    return (this.subagents.get(parentSessionID) ?? []).map((entry) => ({ ...entry }))
  }

  /** 输入：父会话 ID + 已成功提交所包含的派发 id 列表；输出：无。预期：只移除指定项，并释放已延迟注销的子会话缓存。 */
  removeSubagents(parentSessionID: string, dispatchIDs: readonly number[]): void {
    const list = this.subagents.get(parentSessionID)
    if (list === undefined) return
    const ids = new Set(dispatchIDs)
    const removedChildIDs: string[] = []
    const remaining: SubagentDispatch[] = []
    for (const entry of list) {
      if (ids.has(entry.id)) {
        if (entry.childSessionID !== undefined) removedChildIDs.push(entry.childSessionID)
      } else {
        remaining.push(entry)
      }
    }
    if (remaining.length === 0) this.subagents.delete(parentSessionID)
    else this.subagents.set(parentSessionID, remaining)
    this.flushDeferredChildren(removedChildIDs)
    if (this.deferredForget.size > 0 && !this.hasAnyUnattachedPendingSubagent()) {
      this.flushDeferredChildren([...this.deferredForget])
    }
  }

  /**
   * 输入：会话 ID + 本步用量增量（token 与美元花费）+ 可选模型标识。
   * 输出：无。预期：按 (sessionID, modelKey) 隔离累加，切换主代理模型后自然保留多段用量；空增量忽略。
   */
  recordUsage(sessionID: string, delta: Partial<UsageLedger>, model?: SessionModel): void {
    const effectiveModel = model ?? this.models.get(sessionID)
    const key = effectiveModel !== undefined ? modelHistoryKey(effectiveModel) : ""
    let sessionMap = this.modelUsage.get(sessionID)
    const existing = sessionMap?.get(key)
    const nextLedger = addUsageLedgers(existing?.ledger ?? EMPTY_USAGE_LEDGER, delta)
    if (isEmptyUsage(nextLedger)) return
    const deltaTokens =
      nonNegativeNumber(delta.input) +
      nonNegativeNumber(delta.output) +
      nonNegativeNumber(delta.reasoning) +
      nonNegativeNumber(delta.cacheRead) +
      nonNegativeNumber(delta.cacheWrite)
    const isUnpricedDelta = nonNegativeNumber(delta.costUsd) === 0 && deltaTokens > 0
    const nextUnpriced = isUnpricedDelta
      ? addUsageLedgers(existing?.unpricedLedger ?? EMPTY_USAGE_LEDGER, delta)
      : existing?.unpricedLedger
    sessionMap ??= new Map<string, ModelUsageBucket>()
    setBounded(this.modelUsage, sessionID, sessionMap, MAX_TRACKED_SESSIONS)
    // 刷新 LRU 顺序，避免高频活跃模型在 32 桶上限时被误淘汰
    sessionMap.delete(key)
    sessionMap.set(key, {
      key,
      ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
      ledger: nextLedger,
      ...(nextUnpriced !== undefined && !isEmptyUsage(nextUnpriced) ? { unpricedLedger: nextUnpriced } : {}),
    })
    if (sessionMap.size > MAX_MODEL_HISTORY_PER_SESSION) {
      const oldestKey = sessionMap.keys().next().value
      if (oldestKey !== undefined) sessionMap.delete(oldestKey)
    }
    setBounded(this.recordedUsageSessions, sessionID, true, MAX_TRACKED_SESSIONS)
  }

  /** 输入：会话 ID；输出：该会话自上次成功提交以来按模型分桶的用量列表（按首次出现顺序）。 */
  getModelUsages(sessionID: string): readonly ModelUsageBucket[] {
    const sessionMap = this.modelUsage.get(sessionID)
    if (sessionMap === undefined) return []
    const buckets: ModelUsageBucket[] = []
    for (const bucket of sessionMap.values()) {
      if (!isEmptyUsage(bucket.ledger)) buckets.push(bucket)
    }
    return buckets
  }

  /** 输入：会话 ID；输出：是否曾收到过该会话的实时 step 用量事件。 */
  hasRecordedUsage(sessionID: string): boolean {
    return this.recordedUsageSessions.has(sessionID)
  }

  /**
   * 输入：会话 ID + 来自 `session.get` 的会话总用量快照。
   * 输出：扣除先前已通过兜底基线提交过的部分后的净增量（若总用量或单分项回落/重置则自动复位）。
   */
  computeFallbackUsage(sessionID: string, totalFromSession: UsageLedger): UsageLedger {
    const total = sanitizeLedger(totalFromSession)
    const consumed = this.fallbackConsumed.get(sessionID)
    if (consumed === undefined) return total
    // 刷新 LRU 访问顺序，防止活跃会话被闲置会话挤出基线表
    this.fallbackConsumed.delete(sessionID)
    this.fallbackConsumed.set(sessionID, consumed)
    const base = sanitizeLedger(consumed)
    if (
      totalTokenCount(total) < totalTokenCount(base) ||
      (totalTokenCount(total) === 0 && total.costUsd < base.costUsd)
    ) {
      return total
    }
    const costDiff = total.costUsd < base.costUsd ? total.costUsd : total.costUsd - base.costUsd
    const delta: UsageLedger = {
      input: total.input < base.input ? total.input : total.input - base.input,
      output: total.output < base.output ? total.output : total.output - base.output,
      reasoning: total.reasoning < base.reasoning ? total.reasoning : total.reasoning - base.reasoning,
      cacheRead: total.cacheRead < base.cacheRead ? total.cacheRead : total.cacheRead - base.cacheRead,
      cacheWrite: total.cacheWrite < base.cacheWrite ? total.cacheWrite : total.cacheWrite - base.cacheWrite,
      costUsd: costDiff > 1e-12 ? costDiff : 0,
      steps: total.steps < base.steps ? total.steps : total.steps - base.steps,
    }
    if (delta.steps === 0 && totalTokenCount(delta) > 0) {
      return { ...delta, steps: 1 }
    }
    return delta
  }

  /**
   * 输入：会话 ID + 模型分桶键 + 本次成功提交所消耗的用量快照 + 是否来自 session.get 兜底 + 可选兜底总快照。
   * 输出：无。预期：只扣减对应模型桶的快照部分，保留提交期间并发新增的用量；兜底模式按总快照取上限避免并发双重累加。
   */
  consumeModelUsage(
    sessionID: string,
    modelKey: string,
    consumed: UsageLedger,
    fromFallback = false,
    fallbackSnapshot?: UsageLedger,
  ): void {
    const cleanConsumed = sanitizeLedger(consumed)
    if (isEmptyUsage(cleanConsumed)) return
    if (fromFallback) {
      const prev = this.fallbackConsumed.get(sessionID)
      let nextBase: UsageLedger
      if (fallbackSnapshot !== undefined) {
        const snap = sanitizeLedger(fallbackSnapshot)
        if (
          prev === undefined ||
          totalTokenCount(snap) < totalTokenCount(prev) ||
          (totalTokenCount(snap) === 0 && snap.costUsd < prev.costUsd)
        ) {
          nextBase = snap
        } else {
          const cleanPrev = sanitizeLedger(prev)
          nextBase = {
            input: snap.input < cleanPrev.input ? snap.input : Math.max(cleanPrev.input, snap.input),
            output: snap.output < cleanPrev.output ? snap.output : Math.max(cleanPrev.output, snap.output),
            reasoning: snap.reasoning < cleanPrev.reasoning ? snap.reasoning : Math.max(cleanPrev.reasoning, snap.reasoning),
            cacheRead: snap.cacheRead < cleanPrev.cacheRead ? snap.cacheRead : Math.max(cleanPrev.cacheRead, snap.cacheRead),
            cacheWrite: snap.cacheWrite < cleanPrev.cacheWrite ? snap.cacheWrite : Math.max(cleanPrev.cacheWrite, snap.cacheWrite),
            costUsd: snap.costUsd < cleanPrev.costUsd ? snap.costUsd : Math.max(cleanPrev.costUsd, snap.costUsd),
            steps: snap.steps < cleanPrev.steps ? snap.steps : Math.max(cleanPrev.steps, snap.steps),
          }
        }
      } else {
        nextBase = addUsageLedgers(prev ?? EMPTY_USAGE_LEDGER, cleanConsumed)
      }
      setBounded(this.fallbackConsumed, sessionID, nextBase, MAX_TRACKED_SESSIONS)
      return
    }
    const sessionMap = this.modelUsage.get(sessionID)
    const bucket = sessionMap?.get(modelKey)
    if (sessionMap === undefined || bucket === undefined) return
    const remaining = subtractUsageLedgers(bucket.ledger, cleanConsumed)
    const remainingUnpriced =
      bucket.unpricedLedger === undefined
        ? undefined
        : subtractUsageLedgers(bucket.unpricedLedger, cleanConsumed)
    if (isEmptyUsage(remaining) || (totalTokenCount(remaining) === 0 && remaining.costUsd === 0)) {
      sessionMap.delete(modelKey)
      if (sessionMap.size === 0) this.modelUsage.delete(sessionID)
    } else {
      const nextBucket: ModelUsageBucket = {
        key: bucket.key,
        ...(bucket.model !== undefined ? { model: bucket.model } : {}),
        ledger: remaining,
        ...(remainingUnpriced !== undefined && !isEmptyUsage(remainingUnpriced)
          ? { unpricedLedger: remainingUnpriced }
          : {}),
      }
      sessionMap.set(modelKey, nextBucket)
    }
  }

  /**
   * 输入：会话 ID；输出：无。
   * 预期：若该会话作为子会话仍被某父会话的待提交派发引用（或存在尚未绑定子会话 ID 的在途派发），
   *       则延迟释放其自身与下级孙代子代理账本直到父会话提交完成或父会话自身注销，避免子代理先注销导致漏归因。
   */
  forget(sessionID: string): void {
    if (this.isReferencedAsPendingChild(sessionID) || this.hasOtherUnattachedPendingSubagent(sessionID)) {
      this.deferredForget.add(sessionID)
      return
    }
    const ownedChildIDs = (this.subagents.get(sessionID) ?? [])
      .map((entry) => entry.childSessionID)
      .filter((id): id is string => id !== undefined)
    this.subagents.delete(sessionID)
    this.deferredForget.delete(sessionID)
    this.purgeSessionData(sessionID)
    this.flushDeferredChildren(ownedChildIDs)
    if (this.deferredForget.size > 0 && !this.hasAnyUnattachedPendingSubagent()) {
      this.flushDeferredChildren([...this.deferredForget])
    }
  }

  private hasAnyUnattachedPendingSubagent(): boolean {
    for (const list of this.subagents.values()) {
      if (list.some((entry) => entry.childSessionID === undefined && entry.inFlight === true)) return true
    }
    return false
  }

  private hasOtherUnattachedPendingSubagent(sessionID: string): boolean {
    for (const [ownerID, list] of this.subagents) {
      if (ownerID === sessionID) continue
      if (list.some((entry) => entry.childSessionID === undefined && entry.inFlight === true)) {
        return true
      }
    }
    return false
  }

  private isReferencedAsPendingChild(childSessionID: string): boolean {
    for (const list of this.subagents.values()) {
      if (list.some((entry) => entry.childSessionID === childSessionID)) return true
    }
    return false
  }

  private flushDeferredChildren(childSessionIDs: readonly string[]): void {
    const queue = [...childSessionIDs]
    const visited = new Set<string>()
    while (queue.length > 0) {
      const childID = queue.shift()
      if (childID === undefined || visited.has(childID)) continue
      visited.add(childID)
      if (!this.deferredForget.has(childID)) continue
      if (this.isReferencedAsPendingChild(childID)) continue
      const grandChildren = (this.subagents.get(childID) ?? [])
        .map((entry) => entry.childSessionID)
        .filter((id): id is string => id !== undefined)
      this.subagents.delete(childID)
      this.deferredForget.delete(childID)
      this.purgeSessionData(childID)
      for (const gc of grandChildren) queue.push(gc)
    }
  }

  private purgeSessionData(sessionID: string): void {
    this.models.delete(sessionID)
    this.modelHistory.delete(sessionID)
    this.modelUsage.delete(sessionID)
    this.recordedUsageSessions.delete(sessionID)
    this.fallbackConsumed.delete(sessionID)
  }
}
