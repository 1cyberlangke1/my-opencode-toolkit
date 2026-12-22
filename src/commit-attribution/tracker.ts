/**
 * 会话级模型与子代理派发追踪器。
 *
 * 输入：会话 ID + 模型/子代理事件。
 * 输出：按会话隔离的当前模型与待署名子代理列表。
 * 预期：所有状态都以 sessionID 为 key，禁止任何全局「当前会话」变量，避免跨对话串线。
 */

import { setBounded } from "../shared/bounded.ts"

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

/** 会话级追踪器：模型表与子代理待署名表全部按 sessionID 隔离。 */
export class AttributionTracker {
  private readonly models = new Map<string, SessionModel>()
  private readonly modelHistory = new Map<string, SessionModel[]>()
  private readonly subagents = new Map<string, SubagentDispatch[]>()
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
    input: { readonly agent: string; readonly childSessionID?: string; readonly modelOverride?: string },
  ): number {
    const id = this.nextDispatchId
    this.nextDispatchId += 1
    const dispatch: SubagentDispatch = {
      id,
      agent: input.agent,
      ...(input.childSessionID === undefined ? {} : { childSessionID: input.childSessionID }),
      ...(input.modelOverride === undefined ? {} : { modelOverride: input.modelOverride }),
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

  /** 输入：父会话 ID + 派发 id + 子会话 ID；输出：无。预期：只补全对应派发项的子会话 ID。 */
  attachSubagentSession(parentSessionID: string, dispatchID: number, childSessionID: string): void {
    const list = this.subagents.get(parentSessionID)
    if (list === undefined) return
    const index = list.findIndex((entry) => entry.id === dispatchID)
    if (index === -1) return
    const entry = list[index]
    if (entry === undefined) return
    list[index] = { ...entry, childSessionID }
  }

  /** 输入：父会话 ID；输出：按派发顺序排列的子代理列表快照。 */
  pendingSubagents(parentSessionID: string): readonly SubagentDispatch[] {
    return (this.subagents.get(parentSessionID) ?? []).map((entry) => ({ ...entry }))
  }

  /** 输入：父会话 ID + 已成功提交所包含的派发 id 列表；输出：无。预期：只移除指定项。 */
  removeSubagents(parentSessionID: string, dispatchIDs: readonly number[]): void {
    const list = this.subagents.get(parentSessionID)
    if (list === undefined) return
    const ids = new Set(dispatchIDs)
    const remaining = list.filter((entry) => !ids.has(entry.id))
    if (remaining.length === 0) this.subagents.delete(parentSessionID)
    else this.subagents.set(parentSessionID, remaining)
  }

  /** 输入：会话 ID；输出：无。预期：会话删除时清理它自己的模型与待署名表，不碰其他会话。 */
  forget(sessionID: string): void {
    this.models.delete(sessionID)
    this.modelHistory.delete(sessionID)
    this.subagents.delete(sessionID)
  }
}
