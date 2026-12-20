import type { Plugin } from "@opencode/plugin"

import { setBounded } from "../shared/bounded.ts"
import { asRecord } from "../shared/json.ts"
import { ownsSession } from "../shared/session.ts"
import type { SessionRoles } from "../shared/session-role.ts"
import type { SubagentModelGuardSettings } from "../shared/settings.ts"

const MAX_TRACKED_SESSIONS = 1024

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
  /** 会话删除时释放追踪状态。 */
  readonly forget: (sessionID: string) => void
  /** 插件卸载时释放所有状态。 */
  readonly dispose: () => void
}

/** 去除模型引用首尾空白。 */
export function normalizeModelRef(raw: string): string {
  return raw.trim()
}

/** 去除模型引用尾部的 `#variant` 变体后缀。 */
export function stripModelVariant(ref: string): string {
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
  const normalized = normalizeModelRef(candidate).toLowerCase()
  if (normalized.length === 0) return false
  const base = stripModelVariant(normalized)
  for (const entry of allowedModels) {
    const allowed = normalizeModelRef(entry).toLowerCase()
    if (allowed.length === 0) continue
    if (allowed === normalized) return true
    if (!allowed.includes("#") && allowed === base) return true
  }
  return false
}

/**
 * 输入：当前允许的模型列表 + 是否为会话中途变更后的更新提示。
 * 输出：追加到对话尾部的简明策略声明（不修改 system prompt，保护前缀缓存）。
 */
export function formatAllowedModelsNotice(allowedModels: readonly string[], isUpdate: boolean): string {
  const list = allowedModels.map((m) => `\`${m}\``).join(", ")
  if (isUpdate) {
    return `[Subagent Model Policy Updated] Allowed models for the \`subagent\` tool are now: ${list}. Always pass one of these in \`model\` (or omit \`model\` only if the target agent's configured model is in this list); any other model will be rejected.`
  }
  return `[Subagent Model Policy] When invoking the \`subagent\` tool, you may only use these allowed models: ${list}. Always pass one of these in \`model\` (or omit \`model\` only if the target agent's configured model is in this list); any other model will be rejected.`
}

/**
 * 输入：被拒绝的模型（或无法确认继承模型时为 `undefined`）与当前白名单。
 * 输出：返还给主代理的清晰错误信息，包含完整可用模型列表以便立即重试。
 */
export function buildDisallowedModelError(
  attemptedModel: string | undefined,
  allowedModels: readonly string[],
): string {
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

function readModelRefObject(value: unknown): string | undefined {
  const rec = asRecord(value)
  if (rec === undefined) return undefined
  const providerID = typeof rec["providerID"] === "string" ? rec["providerID"].trim() : ""
  const modelID =
    typeof rec["id"] === "string"
      ? rec["id"].trim()
      : typeof rec["modelID"] === "string"
        ? rec["modelID"].trim()
        : ""
  if (providerID.length === 0 || modelID.length === 0) return undefined
  const variant = typeof rec["variant"] === "string" ? rec["variant"].trim() : ""
  return variant.length > 0 ? `${providerID}/${modelID}#${variant}` : `${providerID}/${modelID}`
}

async function resolveAgentModel(ctx: Plugin.Context, agentID: string): Promise<string | undefined> {
  try {
    const res: unknown = await ctx.agent.get({ agentID })
    const data = asRecord(res)?.["data"] ?? res
    return readModelRefObject(asRecord(data)?.["model"])
  } catch {
    return undefined
  }
}

async function resolveSessionModel(ctx: Plugin.Context, sessionID: string): Promise<string | undefined> {
  try {
    const res: unknown = await ctx.session.get({ sessionID })
    const data = asRecord(res)?.["data"] ?? res
    const direct = readModelRefObject(asRecord(data)?.["model"])
    if (direct !== undefined) return direct
  } catch {
    // ignore
  }
  return undefined
}

function readInputString(input: Record<string, unknown>, ...keys: readonly string[]): string {
  for (const key of keys) {
    const val = input[key]
    if (typeof val === "string") {
      const trimmed = val.trim()
      if (trimmed.length > 0) return trimmed
    }
  }
  return ""
}

/**
 * 创建子代理模型白名单守卫。
 *
 * - 关闭或白名单为空时完全零注入、零拦截，与原生 OpenCode 行为一致；
 * - 开启后在主会话 prompt 边界按需追加一次性/变更后的尾部 synthetic 提示，不改写 system prompt 或工具定义，不破坏前缀缓存；
 * - 在 `execute.before` 对 `subagent` 工具做硬校验，不静默改写参数，而是抛出 `Error`（由 SDK 包装为 `Tool.Error`）并返回完整白名单供主代理重试。
 */
export function createSubagentModelGuard(deps: {
  readonly ctx: Plugin.Context
  readonly roles: SessionRoles
  readonly readSettings: () => Promise<SubagentModelGuardSettings>
}): SubagentModelGuardHandle {
  const { ctx, roles, readSettings } = deps
  const lastNotifiedHash = new Map<string, string>()

  const triggerPrompt = async (sessionID: string): Promise<void> => {
    const settings = await readSettings()
    if (!settings.enabled || settings.allowedModels.length === 0) {
      lastNotifiedHash.delete(sessionID)
      return
    }
    if (await roles.isSubagent(sessionID)) return
    if (!(await ownsSession(ctx, sessionID))) return

    const hash = settings.allowedModels.join("\n")
    if (lastNotifiedHash.get(sessionID) === hash) return

    const isUpdate = lastNotifiedHash.has(sessionID)
    try {
      await ctx.session.synthetic({
        sessionID,
        text: formatAllowedModelsNotice(settings.allowedModels, isUpdate),
        description: "subagent-model-guard",
        delivery: "steer",
        resume: false,
        metadata: { subagentModelGuard: true },
      })
      setBounded(lastNotifiedHash, sessionID, hash, MAX_TRACKED_SESSIONS)
    } catch {
      // 注入失败不影响正常对话，下次 prompt 会重试
    }
  }

  const handleToolBefore = async (event: {
    readonly tool: string
    readonly sessionID: string
    readonly input: unknown
  }): Promise<void> => {
    if (event.tool !== "subagent") return
    const settings = await readSettings()
    if (!settings.enabled || settings.allowedModels.length === 0) return

    const input = asRecord(event.input) ?? {}
    const explicitModel = readInputString(input, "model")
    if (explicitModel.length > 0) {
      if (!isModelAllowed(explicitModel, settings.allowedModels)) {
        throw new Error(buildDisallowedModelError(explicitModel, settings.allowedModels))
      }
      return
    }

    // 续跑已有子代理会话且未显式覆盖模型时放行，避免打断既有子会话。
    const resumedSessionID = readInputString(input, "sessionID", "session_id")
    if (resumedSessionID.length > 0) return

    // 未显式传 model：按 OpenCode 优先级依次解析 agent.model -> 父会话模型。
    const agentID = readInputString(input, "agent", "subagent_type")
    const inherited =
      (agentID.length > 0 ? await resolveAgentModel(ctx, agentID) : undefined) ??
      (await resolveSessionModel(ctx, event.sessionID))

    if (inherited === undefined || !isModelAllowed(inherited, settings.allowedModels)) {
      throw new Error(buildDisallowedModelError(inherited, settings.allowedModels))
    }
  }

  return {
    triggerPrompt,
    handleToolBefore,
    forget: (sessionID) => {
      lastNotifiedHash.delete(sessionID)
    },
    dispose: () => {
      lastNotifiedHash.clear()
    },
  }
}
