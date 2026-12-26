import type { Plugin } from "@opencode/plugin"

import type { ProviderService } from "./provider/service.ts"
import type { CustomProviderConfig, KnownModelRef } from "./provider/types.ts"
import type { QuotaService } from "./quota/index.ts"
import type { SchedulingHandle } from "./scheduling/index.ts"
import { DEFAULT_MAX_AGE_DAYS } from "./scheduling/types.ts"
import { discoverRules, openRuleInExternalEditor, saveRuleFile } from "./rules/index.ts"
import { deleteManagedSession, listManagedSessions, pruneExpiredSessions } from "./sessions/index.ts"
import { asRecord } from "./shared/json.ts"
import {
  ToolkitRpc,
  type AvailableModelInfo,
  type PanelData,
  type SessionsPruneProgressEvent,
} from "./shared/rpc.ts"
import { clearSettingsCache, loadSettings, saveSettings } from "./shared/settings-store.ts"
import { applyEditorEnvironment, MIN_SESSION_RETENTION_DAYS, normalizeSettings, type Settings } from "./shared/settings.ts"
import { ownsSession } from "./shared/session.ts"
import { MS_PER_DAY } from "./shared/timer.ts"
import type { TraceRecorder } from "./trace/index.ts"
import type { StatsTracker } from "./stats-tracker.ts"
import { loadStats } from "./stats-store.ts"
import {
  buildStats,
  buildSubagentDetail,
  emptyStats,
  emptySubagentDetail,
  hitRatePercent,
  sortedToolCounts,
  type SessionStats,
  type SubagentListCache,
} from "./stats.ts"

function nonEmptyStrings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.filter((item): item is string => typeof item === "string" && item.length > 0)
  return items.length === 0 ? undefined : items
}

function readString(input: unknown, key: string): string {
  const value = asRecord(input)?.[key]
  return typeof value === "string" ? value : ""
}

function panelStats(stats: SessionStats, subagents: number): PanelData["stats"] {
  return {
    ...stats,
    hitRate: hitRatePercent(stats.input, stats.cached),
    lastTool: stats.lastTool ?? null,
    tools: sortedToolCounts(stats.tools),
    subagents,
  }
}

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : ["text"]

async function listRawModels(ctx: Plugin.Context): Promise<readonly Record<string, unknown>[]> {
  try {
    const listRes: unknown = await ctx.model.list()
    const rawData = Array.isArray(listRes) ? listRes : asRecord(listRes)?.["data"]
    if (!Array.isArray(rawData)) return []
    const records: Record<string, unknown>[] = []
    for (const item of rawData) {
      const m = asRecord(item)
      if (m !== undefined) records.push(m)
    }
    return records
  } catch {
    return []
  }
}

/** 输入：任意值；输出：模型列表。预期：`ctx.model.list()` 形状不稳定，统一归一化成已知模型。 */
export async function listKnownModels(ctx: Plugin.Context): Promise<readonly KnownModelRef[]> {
  const result: KnownModelRef[] = []
  for (const m of await listRawModels(ctx)) {
    const id = typeof m["id"] === "string" ? m["id"] : ""
    const name = typeof m["name"] === "string" ? m["name"] : id
    const rawLimit = asRecord(m["limit"])
    const limit =
      rawLimit !== undefined && typeof rawLimit["context"] === "number" && typeof rawLimit["output"] === "number"
        ? { context: rawLimit["context"], output: rawLimit["output"] }
        : undefined
    const rawCap = asRecord(m["capabilities"])
    const capabilities = rawCap
      ? { tools: rawCap["tools"] !== false, input: stringList(rawCap["input"]), output: stringList(rawCap["output"]) }
      : undefined
    result.push({ id, name, limit, capabilities })
  }
  return result
}

/**
 * 输入：模型原始 `variants` 字段（兼容 OpenCode v2 `Array<{ id, disabled? }>`、`string[]` 与对象映射）。
 * 输出：去重保序的可用思考强度 / 变体 ID 列表。
 */
export function extractModelVariants(raw: unknown): readonly string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (value: unknown) => {
    if (typeof value !== "string") return
    const trimmed = value.trim()
    if (trimmed.length === 0 || trimmed.includes("#")) return
    const lower = trimmed.toLowerCase()
    if (seen.has(lower)) return
    seen.add(lower)
    out.push(trimmed)
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") {
        push(item)
      } else {
        const rec = asRecord(item)
        if (rec !== undefined && rec["disabled"] !== true) push(rec["id"])
      }
    }
    return out
  }
  const map = asRecord(raw)
  if (map !== undefined) {
    for (const [key, val] of Object.entries(map)) {
      const rec = asRecord(val)
      if (rec?.["disabled"] === true) continue
      push(key)
    }
  }
  return out
}

/** 输入：插件上下文；输出：当前已连接提供商的全部可用模型列表（按 providerID/id 排序并去重）。 */
export async function listAvailableModels(ctx: Plugin.Context): Promise<readonly AvailableModelInfo[]> {
  const seen = new Set<string>()
  const result: AvailableModelInfo[] = []
  for (const m of await listRawModels(ctx)) {
    if (m["enabled"] === false) continue
    const providerID = typeof m["providerID"] === "string" ? m["providerID"].trim() : ""
    const rawId = typeof m["id"] === "string" ? m["id"].trim() : ""
    const id = rawId.length > 0 ? rawId : typeof m["modelID"] === "string" ? m["modelID"].trim() : ""
    if (providerID.length === 0 || id.length === 0) continue
    const key = `${providerID}/${id}`.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const name = typeof m["name"] === "string" && m["name"].trim().length > 0 ? m["name"].trim() : id
    const variants = extractModelVariants(m["variants"])
    result.push(variants.length > 0 ? { providerID, id, name, variants } : { providerID, id, name })
  }
  result.sort((a, b) => a.providerID.localeCompare(b.providerID) || a.id.localeCompare(b.id))
  return result
}

/** RPC 注册参数。 */
export type ToolkitRpcArgs = {
  readonly ctx: Plugin.Context
  readonly scheduling: SchedulingHandle
  readonly stats: StatsTracker
  /** 子代理列表短缓存；TTL 内复用，会话事件/面板刷新时由 setup 失效。 */
  readonly subagents: SubagentListCache
  readonly providerService: ProviderService
  /** 设置写盘成功后刷新命令/工具并标记自写；失败也要继续返回新设置。 */
  readonly onSettingsSaved: (next: Settings, target: string | undefined) => Promise<void>
  /** 批量清理过期会话时的实时进度广播回调。 */
  readonly onPruneProgress?: (progress: SessionsPruneProgressEvent) => void
  /** 读取下次后台自动清理过期会话的计划时刻（ms epoch）。 */
  readonly getSessionPruneNextAt?: () => number | undefined
  /** 当前会话上下文轨迹记录器。 */
  readonly traceRecorder?: TraceRecorder
  /** 已登录套餐配额查询服务。 */
  readonly quotaService?: QuotaService
}

/**
 * 输入：插件上下文 + 各功能句柄。
 * 输出：已注册的 RPC 句柄。
 * 预期：设置、面板、子代理、提供商管理全部集中在这里；`panelGet` 先合并刷盘统计，
 *       再按会话返回目标/循环/任务/统计/子代理。
 */
export async function registerToolkitRpc(args: ToolkitRpcArgs) {
  const { ctx, scheduling, stats, subagents: subagentCache, providerService } = args
  const reloadAll = (): Promise<unknown> =>
    Promise.all([
      ctx.provider.reload().catch(() => undefined),
      ctx.model.reload().catch(() => undefined),
    ])

  return ctx.rpc.register(ToolkitRpc, {
    settingsGet: async (input) => {
      // 设置面板/外部同步读取必须是新鲜值；清掉短缓存后再读。
      clearSettingsCache()
      return loadSettings(ctx, nonEmptyStrings(asRecord(input)?.["layers"]))
    },
    settingsSet: async (input) => {
      // RPC 定义是 PortableDefinition，运行时才知道 input 形状；这里再归一化一次兜底。
      const layers = nonEmptyStrings(asRecord(input)?.["layers"])
      const next = normalizeSettings(input)
      applyEditorEnvironment(next.editor)
      const target = await saveSettings(ctx, next, layers)
      await args.onSettingsSaved(next, target).catch(() => undefined)
      return loadSettings(ctx, layers)
    },
    panelGet: async (input) => {
      const sessionID = readString(input, "sessionID")

      // RPC 可能被任意实例接收；不属于本实例的会话不读写本实例内存/调度状态，
      // 但 storage 跨实例共享：只读回查持久化统计（或只读从历史重建且不落盘），
      // 避免多会话/跨目录查看时底栏误显示 0。
      if (sessionID.length > 0 && !(await ownsSession(ctx, sessionID))) {
        const [storedStats, subagents] = await Promise.all([
          loadStats(ctx.storage, sessionID).catch(() => null),
          subagentCache.list(sessionID),
        ])
        const statsValue = storedStats ?? (await buildStats(ctx, sessionID)) ?? emptyStats()
        return {
          loops: [],
          jobs: [],
          stats: panelStats(statsValue, subagents.length),
          subagents,
        }
      }

      const [currentStats, subagents] = await Promise.all([
        sessionID.length > 0 ? stats.statsForPanel(sessionID) : Promise.resolve(undefined),
        subagentCache.list(sessionID),
      ])
      const statsValue = currentStats ?? emptyStats()
      const sessionPruneNextAt = args.getSessionPruneNextAt?.()

      return {
        loops: scheduling.scheduler.listLoops(sessionID).map((loop) => ({
          id: loop.id,
          mode: loop.mode,
          prompt: loop.prompt,
          ...(loop.nextFireAt === undefined ? {} : { nextFireAt: loop.nextFireAt }),
        })),
        jobs: scheduling.jobs.listJobs(sessionID).map((job) => ({
          id: job.id,
          cron: job.cron,
          prompt: job.prompt,
          recurring: job.recurring === true,
          ...(job.requestedAt === undefined ? {} : { requestedAt: job.requestedAt }),
          ...(job.recurring === true && job.permanent !== true
            ? { expiresAt: job.createdAt + DEFAULT_MAX_AGE_DAYS * MS_PER_DAY }
            : {}),
          ...(job.nextRunAt === undefined ? {} : { nextRunAt: job.nextRunAt }),
        })),
        stats: panelStats(statsValue, subagents.length),
        subagents,
        ...(sessionPruneNextAt === undefined ? {} : { sessionPruneNextAt }),
      }
    },
    subagentGet: async (input) => {
      const sessionID = readString(input, "sessionID")
      // 只读拉取子代理详情（仅读 ctx.session.context，不写盘）：允许跨目录/非归属实例查看，避免展开返回全零。
      if (sessionID.length === 0) return emptySubagentDetail()
      return buildSubagentDetail(ctx, sessionID)
    },
    providersGet: async () => providerService.getProviders(),
    providerSave: async (input) => {
      const rawProvider = asRecord(asRecord(input)?.["provider"])
      if (rawProvider === undefined) return { ok: false, error: "Missing provider payload" }
      const id = typeof rawProvider["id"] === "string" ? rawProvider["id"].trim() : ""
      const npm = typeof rawProvider["npm"] === "string" ? rawProvider["npm"].trim() : ""
      const options = asRecord(rawProvider["options"])
      const baseURL = typeof options?.["baseURL"] === "string" ? options["baseURL"].trim() : ""
      const models = asRecord(rawProvider["models"])
      const modelsValid =
        models !== undefined &&
        Object.values(models).every((entry) => asRecord(entry) !== undefined)
      if (
        id.length === 0 ||
        id === "__proto__" ||
        id === "constructor" ||
        id === "prototype" ||
        npm.length === 0 ||
        baseURL.length === 0 ||
        !modelsValid
      ) {
        return { ok: false, error: "Invalid provider payload" }
      }
      const provider = {
        ...rawProvider,
        id,
        npm,
        options: { ...options, baseURL },
        models,
      } as unknown as CustomProviderConfig
      const saveRes = await providerService.saveProvider(provider)
      if (saveRes.ok) await reloadAll()
      return saveRes
    },
    providerDelete: async (input) => {
      const providerID = readString(input, "providerID").trim()
      if (
        providerID.length === 0 ||
        providerID === "__proto__" ||
        providerID === "constructor" ||
        providerID === "prototype"
      ) {
        return { ok: false, error: "Invalid providerID" }
      }
      const delRes = await providerService.deleteProvider(providerID)
      if (delRes.ok) await reloadAll()
      return delRes
    },
    providerModelsFetch: async (input) => {
      const record = asRecord(input)
      const baseURL = typeof record?.["baseURL"] === "string" ? record["baseURL"] : ""
      const apiKey = typeof record?.["apiKey"] === "string" ? record["apiKey"] : undefined
      return providerService.fetchAndMatchModels(baseURL, apiKey)
    },
    providerModelMatch: async (input) => {
      const matched = await providerService.rematchModel(readString(input, "modelID"))
      return {
        model: {
          id: matched.id,
          name: matched.name,
          enabled: true,
          limit: matched.limit,
          capabilities: matched.capabilities,
        },
      }
    },
    availableModelsGet: async () => ({
      ok: true,
      models: await listAvailableModels(ctx),
    }),
    sessionsList: async (input) => {
      const record = asRecord(input)
      const search = typeof record?.["search"] === "string" ? record["search"] : undefined
      const includeArchived = typeof record?.["includeArchived"] === "boolean" ? record["includeArchived"] : undefined
      return listManagedSessions(ctx.session, {
        ...(search !== undefined ? { search } : {}),
        ...(includeArchived !== undefined ? { includeArchived } : {}),
      })
    },
    sessionDelete: async (input) => deleteManagedSession(ctx.session, readString(input, "sessionID")),
    sessionsPrune: async (input) => {
      const record = asRecord(input)
      const settings = await loadSettings(ctx)
      const rawRetention = record?.["retentionDays"]
      const retentionDays =
        typeof rawRetention === "number" &&
        Number.isFinite(rawRetention) &&
        rawRetention >= MIN_SESSION_RETENTION_DAYS
          ? rawRetention
          : settings.sessionCleanup.retentionDays
      const dryRun = record?.["dryRun"] === true
      const excludeSessionIDs = nonEmptyStrings(record?.["excludeSessionIDs"])
      return pruneExpiredSessions(ctx.session, {
        retentionDays,
        dryRun,
        ...(excludeSessionIDs !== undefined ? { excludeSessionIDs } : {}),
        ...(!dryRun && args.onPruneProgress !== undefined ? { onProgress: args.onPruneProgress } : {}),
      })
    },
    contextTraceGet: async (input) => {
      const sessionID = readString(input, "sessionID")
      if (args.traceRecorder === undefined || sessionID.length === 0 || !(await ownsSession(ctx, sessionID))) {
        return {
          sessionID,
          title: "",
          entries: [],
          tools: [],
          totalTurns: 0,
          capturedAt: Date.now(),
        }
      }
      return args.traceRecorder.buildTrace(ctx, sessionID)
    },
    rulesList: async () => discoverRules(ctx.location.directory),
    ruleSave: async (input) => {
      const targetPath = readString(input, "path")
      const content = readString(input, "content")
      if (targetPath.length === 0) return { ok: false, error: "Missing path" }
      return saveRuleFile(ctx.location.directory, targetPath, content)
    },
    ruleOpenExternal: async (input) => {
      const targetPath = readString(input, "path")
      if (targetPath.length === 0) return { ok: false, error: "Missing path" }
      const explicit = readString(input, "editorCommand").trim()
      const settings = await loadSettings(ctx)
      const editorCommand = explicit.length > 0 ? explicit : (settings.editor.enabled ? settings.editor.command.trim() : "")
      return openRuleInExternalEditor(ctx.location.directory, targetPath, editorCommand)
    },
    quotaGet: async () => {
      if (args.quotaService === undefined) {
        return { ok: true, plans: [], fetchedAt: Date.now() }
      }
      return args.quotaService.getSnapshot()
    },
  })
}
