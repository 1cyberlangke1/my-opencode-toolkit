import type { Plugin } from "@opencode/plugin"

import { setBounded } from "../shared/bounded.ts"
import { asRecord, firstNonEmptyString, formatModelRef } from "../shared/json.ts"
import { ownsSession } from "../shared/session.ts"
import type { SessionRoles } from "../shared/session-role.ts"
import type { SubagentModelGuardSettings } from "../shared/settings.ts"
import { sendSyntheticPrompt } from "../shared/synthetic.ts"

const MAX_TRACKED_SESSIONS = 1024
/** 提供商可用模型列表短缓存 TTL；收到 model.updated / provider.updated 事件会立即失效。 */
const DEFAULT_AVAILABLE_MODELS_TTL_MS = 10_000

/** 子代理模型守卫句柄。 */
export type SubagentModelGuardHandle = {
  /** 在主会话 prompt 边界按需追加一条允许模型声明（仅首次或白名单变更时追加，不改写前缀缓存）。 */
  readonly triggerPrompt: (sessionID: string) => Promise<void>
  /** 在 `execute.before` 钩子中拦截违规的 `subagent` 模型调用，抛错并附带白名单列表。 */
  readonly handleToolBefore: (event: {
    readonly tool: string
    readonly sessionID: string
    readonly input: unknown
  }) => Promise<void>
  /** 收到 model.updated / provider.updated 事件时立即失效可用模型短缓存。 */
  readonly invalidateAvailableModels: () => void
  /** 会话删除或上下文压缩结束时释放追踪状态，使压缩后的下一轮 prompt 自动补发策略声明。 */
  readonly forget: (sessionID: string) => void
  /** 插件卸载时释放所有状态。 */
  readonly dispose: () => void
}

/** 策略声明的变更明细（供尾部追加提示明确告知主代理哪些模型被移除或新增）。 */
export type PolicyNoticeChanges = {
  readonly added?: readonly string[]
  readonly removed?: readonly string[]
  readonly removedUnavailable?: readonly string[]
}

/** 单会话已通知的策略快照。 */
type SessionPolicyState = {
  readonly allowedModels: readonly string[]
  readonly hash: string
}

type AvailableModelsCacheEntry = {
  readonly baseSet: ReadonlySet<string>
  readonly at: number
}

/** 去除模型引用尾部的 `#variant` 变体后缀。 */
function stripModelVariant(ref: string): string {
  const hash = ref.indexOf("#")
  return hash >= 0 ? ref.slice(0, hash) : ref
}

/**
 * 输入：候选模型（`providerID/modelID` 或 `providerID/modelID#variant`）与白名单。
 * 输出：是否在白名单内。
 * 预期：大小写不敏感；白名单中的无变体项 `provider/model` 自动覆盖该模型的所有 `#variant`，
 *       而带 `#variant` 的白名单项仅匹配该特定变体。
 */
export function isModelAllowed(candidate: string, allowedModels: readonly string[]): boolean {
  const normalized = candidate.trim().toLowerCase()
  if (normalized.length === 0) return false
  const base = stripModelVariant(normalized)
  for (const entry of allowedModels) {
    const allowed = entry.trim().toLowerCase()
    if (allowed.length === 0) continue
    if (allowed === normalized) return true
    if (!allowed.includes("#") && allowed === base) return true
  }
  return false
}

function toAvailableBaseSet(refs: readonly string[] | undefined): ReadonlySet<string> | undefined {
  if (refs === undefined || refs.length === 0) return undefined
  const set = new Set<string>()
  for (const ref of refs) {
    const base = stripModelVariant(ref.trim()).toLowerCase()
    if (base.length > 0) set.add(base)
  }
  return set.size > 0 ? set : undefined
}

function pruneWithBaseSet(
  allowedModels: readonly string[],
  availableBaseSet: ReadonlySet<string> | undefined,
): {
  readonly effective: readonly string[]
  readonly pruned: readonly string[]
} {
  if (availableBaseSet === undefined || availableBaseSet.size === 0) {
    return { effective: [...allowedModels], pruned: [] }
  }
  const effective: string[] = []
  const pruned: string[] = []
  for (const entry of allowedModels) {
    const base = stripModelVariant(entry.trim()).toLowerCase()
    if (base.length > 0 && availableBaseSet.has(base)) {
      effective.push(entry)
    } else {
      pruned.push(entry)
    }
  }
  return { effective, pruned }
}

/**
 * 输入：上一次与当前白名单。
 * 输出：大小写不敏感计算出的新增与移除模型列表。
 */
export function diffModelLists(
  previous: readonly string[],
  next: readonly string[],
): {
  readonly added: readonly string[]
  readonly removed: readonly string[]
} {
  const prevSet = new Set(previous.map((m) => m.trim().toLowerCase()))
  const nextSet = new Set(next.map((m) => m.trim().toLowerCase()))
  const added = next.filter((m) => !prevSet.has(m.trim().toLowerCase()))
  const removed = previous.filter((m) => !nextSet.has(m.trim().toLowerCase()))
  return { added, removed }
}

function formatCodeList(models: readonly string[]): string {
  return models.map((m) => `\`${m}\``).join(", ")
}

/**
 * 输入：当前有效允许模型列表、是否为会话中途变更、以及新增/移除/下架明细。
 * 输出：追加到对话尾部的简明策略声明（不修改 system prompt，保护前缀缓存）。
 */
export function formatAllowedModelsNotice(
  allowedModels: readonly string[],
  isUpdate: boolean,
  changes?: PolicyNoticeChanges,
): string {
  const removedSet = new Set<string>()
  const unavailableSet = new Set((changes?.removedUnavailable ?? []).map((m) => m.trim().toLowerCase()))
  const removedEntries: string[] = []
  for (const model of [...(changes?.removed ?? []), ...(changes?.removedUnavailable ?? [])]) {
    const key = model.trim().toLowerCase()
    if (key.length === 0 || removedSet.has(key)) continue
    removedSet.add(key)
    removedEntries.push(unavailableSet.has(key) ? `\`${model}\` (unavailable in provider)` : `\`${model}\``)
  }

  const added = (changes?.added ?? []).filter((m) => m.trim().length > 0)
  const tag = isUpdate ? "[Subagent Model Policy Updated]" : "[Subagent Model Policy]"
  const parts: string[] = [
    allowedModels.length > 0
      ? isUpdate
        ? `${tag} Allowed models for the \`subagent\` tool are now: ${formatCodeList(allowedModels)}.`
        : `${tag} When invoking the \`subagent\` tool, you may only use these allowed models: ${formatCodeList(allowedModels)}.`
      : `${tag} No allowed models for the \`subagent\` tool are currently available.`,
  ]
  if (removedEntries.length > 0) {
    parts.push(`${isUpdate ? "Removed" : "Removed unavailable models"}: ${removedEntries.join(", ")}.`)
  }
  if (isUpdate && added.length > 0) {
    parts.push(`Added: ${formatCodeList(added)}.`)
  }
  parts.push(
    allowedModels.length > 0
      ? `Always pass one of these${isUpdate ? " allowed models" : ""} in \`model\` (or omit \`model\` only if the target agent's configured model is in this list); any other model will be rejected.`
      : "Do not invoke `subagent` until at least one available model is allowed.",
  )
  return parts.join(" ")
}

/**
 * 输入：上一次被限制的模型列表（可选）。
 * 输出：守卫在会话中途被关闭时的尾部解除声明。
 */
function formatPolicyDisabledNotice(previousAllowed: readonly string[]): string {
  const suffix =
    previousAllowed.length > 0
      ? ` Previously restricted allowlist (${formatCodeList(previousAllowed)}) is no longer enforced.`
      : ""
  return `[Subagent Model Policy Updated] Subagent model allowlist restriction has been disabled.${suffix}`
}

/**
 * 输入：被拒绝的模型（或无法确认继承模型时为 `undefined`）、当前有效白名单与被剔除的不可用模型。
 * 输出：返还给主代理的清晰错误信息，包含完整可用模型列表以便立即重试。
 */
export function buildDisallowedModelError(
  attemptedModel: string | undefined,
  allowedModels: readonly string[],
  prunedUnavailable: readonly string[] = [],
): string {
  if (allowedModels.length === 0) {
    const unavailableNote =
      prunedUnavailable.length > 0
        ? ` Removed unavailable models: ${prunedUnavailable.join(", ")}.`
        : ""
    return `Subagent call blocked by subagentModelGuard: no allowed subagent models are currently available in active providers.${unavailableNote}`
  }
  const list = allowedModels.map((m) => `- ${m}`).join("\n")
  if (attemptedModel === undefined || attemptedModel.length === 0) {
    return [
      "Subagent call blocked by subagentModelGuard: no `model` was specified and the inherited model could not be verified against the allowlist.",
      "Retry with an explicit `model` from the allowed subagent models:",
      list,
    ].join("\n")
  }
  return [
    `Subagent model \`${attemptedModel}\` is not in the allowed subagent models list.`,
    "Retry with one of the allowed models:",
    list,
  ].join("\n")
}

async function readAvailableModelRefs(ctx: Plugin.Context): Promise<readonly string[] | undefined> {
  try {
    const modelApi = asRecord(ctx)?.["model"]
    const listFn = asRecord(modelApi)?.["list"]
    if (typeof listFn !== "function") return undefined
    const listRes: unknown = await (listFn as () => Promise<unknown>).call(modelApi)
    const rawData = Array.isArray(listRes) ? listRes : asRecord(listRes)?.["data"]
    if (!Array.isArray(rawData)) return undefined
    const refs: string[] = []
    for (const item of rawData) {
      const m = asRecord(item)
      if (m === undefined || m["enabled"] === false) continue
      const ref = formatModelRef(m)
      if (ref !== undefined) refs.push(stripModelVariant(ref))
    }
    return refs.length > 0 ? refs : undefined
  } catch {
    return undefined
  }
}

async function readEntityModel(fetch: () => Promise<unknown>): Promise<string | undefined> {
  try {
    const res: unknown = await fetch()
    const data = asRecord(res)?.["data"] ?? res
    return formatModelRef(asRecord(data)?.["model"])
  } catch {
    return undefined
  }
}

function readInputString(input: Record<string, unknown>, ...keys: readonly string[]): string {
  return firstNonEmptyString(...keys.map((key) => input[key])) ?? ""
}

/** 计算白名单的规范化哈希（大小写不敏感，按条目换行拼接）。 */
function hashAllowedModels(models: readonly string[]): string {
  return models.map((m) => m.trim().toLowerCase()).join("\n")
}

/**
 * 输入：历史中已注入的策略声明文本（兼容旧版未写结构化 metadata 的消息）。
 * 输出：解析出的允许模型列表；无法识别时返回 undefined。
 */
export function parseAllowedModelsFromPolicyText(text: string): readonly string[] | undefined {
  if (!text.includes("[Subagent Model Policy")) return undefined
  if (text.includes("No allowed models for the `subagent` tool are currently available.")) {
    return []
  }
  const match = /(?:only use these allowed models|for the `subagent` tool are now):\s*(`[^`]+`(?:,\s*`[^`]+`)*)/.exec(
    text,
  )
  if (match === null) return undefined
  const segment = match[1] ?? ""
  const models: string[] = []
  for (const hit of segment.matchAll(/`([^`]+)`/g)) {
    const model = hit[1]?.trim()
    if (model !== undefined && model.length > 0) models.push(model)
  }
  return models.length > 0 ? models : undefined
}

function readMessageText(message: Record<string, unknown>): string {
  if (typeof message["text"] === "string") return message["text"]
  const content = message["content"]
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        const rec = asRecord(part)
        return typeof rec?.["text"] === "string" ? rec["text"] : ""
      })
      .join("\n")
  }
  return ""
}

/**
 * 输入：插件上下文与会话 ID。
 * 输出：从当前活跃上下文（最近一次已完成压缩之后）恢复出的最新策略快照；无活跃策略时返回 undefined。
 * 预期：OpenCode 重启或插件重载后，避免对同一会话重复注入完全相同的 `[Subagent Model Policy]`。
 */
async function restoreLastNotifiedFromContext(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<SessionPolicyState | undefined> {
  const contextFn = asRecord(ctx.session)?.["context"]
  if (typeof contextFn !== "function") return undefined
  const messages = await (contextFn as (arg: { readonly sessionID: string }) => Promise<unknown>)
    .call(ctx.session, { sessionID })
    .catch(() => undefined)
  if (!Array.isArray(messages)) return undefined

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = asRecord(messages[i])
    if (msg === undefined) continue
    if (msg["type"] === "compaction") {
      const status = msg["status"]
      if (status === undefined || status === "completed") return undefined
      continue
    }
    const meta = asRecord(msg["metadata"])
    if (meta?.["subagentModelGuard"] !== true) continue
    const text = readMessageText(msg)
    if (meta["subagentModelGuardDisabled"] === true || text.includes("restriction has been disabled")) {
      return undefined
    }
    const rawAllowed = meta["subagentModelGuardAllowed"]
    const allowedFromMeta = Array.isArray(rawAllowed)
      ? rawAllowed.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : undefined
    const allowedModels = allowedFromMeta ?? parseAllowedModelsFromPolicyText(text)
    if (allowedModels === undefined) continue
    const rawHash = meta["subagentModelGuardHash"]
    const hash = typeof rawHash === "string" ? rawHash : hashAllowedModels(allowedModels)
    return { allowedModels, hash }
  }
  return undefined
}

/**
 * 创建子代理模型白名单守卫。
 *
 * - 关闭或白名单为空时完全零注入、零拦截，与原生 OpenCode 行为一致；
 * - 默认开启 `pruneUnavailableModels`：自动剔除当前提供商列表中已下架或不可用的模型；
 *   内置 10s 短缓存 + `invalidateAvailableModels()` 事件即时失效，热路径零重复 RPC 往返；
 * - 开启后在主会话 prompt 边界按需追加一次性/变更后的尾部 synthetic 提示，明确说明新增与删除的模型，
 *   不改写 system prompt 或工具定义，不破坏前缀缓存；
 * - 在 `execute.before` 对 `subagent` 工具做硬校验，不静默改写参数，而是抛出 `Error`（由 SDK 包装为 `Tool.Error`）并返回完整白名单供主代理重试。
 */
export function createSubagentModelGuard(deps: {
  readonly ctx: Plugin.Context
  readonly roles: SessionRoles
  readonly readSettings: () => Promise<SubagentModelGuardSettings>
  readonly listAvailableModelRefs?: () => Promise<readonly string[] | undefined>
  readonly availableModelsTtlMs?: number
}): SubagentModelGuardHandle {
  const { ctx, roles, readSettings } = deps
  const getAvailableModelRefs = deps.listAvailableModelRefs ?? (() => readAvailableModelRefs(ctx))
  const ttlMs = deps.availableModelsTtlMs ?? DEFAULT_AVAILABLE_MODELS_TTL_MS
  const lastNotified = new Map<string, SessionPolicyState>()
  const hydratedSessions = new Set<string>()
  let availableCache: AvailableModelsCacheEntry | undefined
  let lastKnownBaseSet: ReadonlySet<string> | undefined
  let cacheEpoch = 0

  const getAvailableBaseSet = async (): Promise<ReadonlySet<string> | undefined> => {
    const now = Date.now()
    const age = availableCache !== undefined ? now - availableCache.at : -1
    if (ttlMs > 0 && availableCache !== undefined && age >= 0 && age < ttlMs) {
      return availableCache.baseSet
    }
    const epoch = cacheEpoch
    const baseSet = toAvailableBaseSet(await getAvailableModelRefs())
    if (baseSet !== undefined && epoch === cacheEpoch) {
      lastKnownBaseSet = baseSet
      if (ttlMs > 0) {
        availableCache = { baseSet, at: now }
      }
    }
    return baseSet ?? lastKnownBaseSet
  }

  const resolveEffective = async (
    settings: SubagentModelGuardSettings,
  ): Promise<{ readonly effective: readonly string[]; readonly pruned: readonly string[] }> => {
    if (!settings.pruneUnavailableModels) {
      return { effective: [...settings.allowedModels], pruned: [] }
    }
    const baseSet = await getAvailableBaseSet()
    return pruneWithBaseSet(settings.allowedModels, baseSet)
  }

  const sendNotice = async (
    sessionID: string,
    text: string,
    extraMetadata?: Readonly<Record<string, unknown>>,
  ): Promise<boolean> => {
    try {
      await sendSyntheticPrompt(ctx, {
        sessionID,
        text,
        metadata: { subagentModelGuard: true, ...extraMetadata },
      })
      return true
    } catch {
      // 注入失败不影响正常对话，下次 prompt 会重试
      return false
    }
  }

  const ensureHydrated = async (sessionID: string): Promise<SessionPolicyState | undefined> => {
    const existing = lastNotified.get(sessionID)
    if (existing !== undefined || hydratedSessions.has(sessionID)) return existing
    hydratedSessions.add(sessionID)
    if (hydratedSessions.size > MAX_TRACKED_SESSIONS) {
      const oldest = hydratedSessions.values().next().value
      if (oldest !== undefined) hydratedSessions.delete(oldest)
    }
    const restored = await restoreLastNotifiedFromContext(ctx, sessionID)
    if (restored !== undefined) {
      setBounded(lastNotified, sessionID, restored, MAX_TRACKED_SESSIONS)
    }
    return restored
  }

  const triggerPrompt = async (sessionID: string): Promise<void> => {
    const settings = await readSettings()
    const isGuardActive = settings.enabled && settings.allowedModels.length > 0

    if (!isGuardActive && !lastNotified.has(sessionID) && hydratedSessions.has(sessionID)) return
    if (await roles.isSubagent(sessionID)) return
    if (!(await ownsSession(ctx, sessionID))) return

    const previous = await ensureHydrated(sessionID)

    if (!isGuardActive) {
      if (previous === undefined) return
      if (
        await sendNotice(sessionID, formatPolicyDisabledNotice(previous.allowedModels), {
          subagentModelGuardDisabled: true,
        })
      ) {
        lastNotified.delete(sessionID)
      }
      return
    }

    const { effective, pruned } = await resolveEffective(settings)
    const hash = hashAllowedModels(effective)
    if (previous?.hash === hash) return

    const isUpdate = previous !== undefined
    const diff = isUpdate ? diffModelLists(previous.allowedModels, effective) : { added: [], removed: [] }
    const text = formatAllowedModelsNotice(effective, isUpdate, {
      added: diff.added,
      removed: diff.removed,
      removedUnavailable: pruned,
    })

    if (
      await sendNotice(sessionID, text, {
        subagentModelGuardHash: hash,
        subagentModelGuardAllowed: [...effective],
      })
    ) {
      setBounded(lastNotified, sessionID, { allowedModels: effective, hash }, MAX_TRACKED_SESSIONS)
    }
  }

  const handleToolBefore = async (event: {
    readonly tool: string
    readonly sessionID: string
    readonly input: unknown
  }): Promise<void> => {
    const normalizedTool = event.tool.trim().toLowerCase()
    if (normalizedTool !== "subagent" && normalizedTool !== "task") return
    const settings = await readSettings()
    if (!settings.enabled || settings.allowedModels.length === 0) return

    const { effective, pruned } = await resolveEffective(settings)

    const rawInput = asRecord(event.input) ?? {}
    const nestedArgs = asRecord(rawInput["args"])
    const readField = (...keys: readonly string[]): string =>
      readInputString(rawInput, ...keys) || (nestedArgs !== undefined ? readInputString(nestedArgs, ...keys) : "")
    const rawTopModel = rawInput["model"]
    const hasTopModel =
      rawTopModel !== undefined &&
      rawTopModel !== null &&
      (typeof rawTopModel !== "string" || rawTopModel.trim().length > 0)
    const rawModel = hasTopModel ? rawTopModel : nestedArgs?.["model"]
    const explicitModel = readField("model") || (rawModel !== undefined ? (formatModelRef(rawModel) ?? "") : "")
    if (explicitModel.length > 0) {
      if (!isModelAllowed(explicitModel, effective)) {
        throw new Error(buildDisallowedModelError(explicitModel, effective, pruned))
      }
      return
    }
    if (rawModel !== undefined && rawModel !== null && typeof rawModel !== "string") {
      throw new Error(buildDisallowedModelError(undefined, effective, pruned))
    }

    // 续跑已有子代理会话且未显式覆盖模型时放行，避免打断既有子会话。
    const resumedSessionID = readField("sessionID", "session_id")
    if (resumedSessionID.length > 0) return

    // 未显式传 model：按 OpenCode 优先级依次解析 agent.model -> 父会话模型。
    const agentID = readField("agent", "subagent_type", "subagent", "agentID")
    const inherited =
      (agentID.length > 0 ? await readEntityModel(() => ctx.agent.get({ agentID })) : undefined) ??
      (await readEntityModel(() => ctx.session.get({ sessionID: event.sessionID })))

    if (inherited === undefined || !isModelAllowed(inherited, effective)) {
      throw new Error(buildDisallowedModelError(inherited, effective, pruned))
    }
  }

  return {
    triggerPrompt,
    handleToolBefore,
    invalidateAvailableModels: () => {
      cacheEpoch += 1
      availableCache = undefined
    },
    forget: (sessionID) => {
      lastNotified.delete(sessionID)
      hydratedSessions.add(sessionID)
    },
    dispose: () => {
      cacheEpoch += 1
      availableCache = undefined
      lastKnownBaseSet = undefined
      lastNotified.clear()
      hydratedSessions.clear()
    },
  }
}
