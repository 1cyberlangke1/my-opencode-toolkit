import type { Plugin } from "@opencode/plugin"

import type { GoalController } from "./goal/controller.ts"
import type { ProviderService } from "./provider/service.ts"
import type { CustomProviderConfig, KnownModelRef } from "./provider/types.ts"
import type { SchedulingHandle } from "./scheduling/index.ts"
import { DEFAULT_MAX_AGE_DAYS } from "./scheduling/types.ts"
import { deleteManagedSession, listManagedSessions, pruneExpiredSessions } from "./sessions/index.ts"
import { asRecord } from "./shared/json.ts"
import { ToolkitRpc, type PanelData, type PanelSubagentDetail } from "./shared/rpc.ts"
import { clearSettingsCache, loadSettings, saveSettings } from "./shared/settings-store.ts"
import { applyEditorEnvironment, normalizeSettings, type Settings } from "./shared/settings.ts"
import { ownsSession } from "./shared/session.ts"
import type { StatsTracker } from "./stats-tracker.ts"
import {
  buildSubagentDetail,
  emptyStats,
  hitRatePercent,
  type SessionStats,
  type SubagentListCache,
} from "./stats.ts"

/** 输入：RPC 参数；输出：配置层路径。 */
function readLayers(input: unknown): readonly string[] | undefined {
  const record = asRecord(input)
  const value = record?.["layers"]
  if (!Array.isArray(value)) return undefined
  const layers = value.filter((item): item is string => typeof item === "string" && item.length > 0)
  return layers.length === 0 ? undefined : layers
}

/** 输入：无；输出：空面板。预期：会话不属于本实例时返回它，而不是别的目录的数据。 */
function emptyPanel(): PanelData {
  return {
    goal: null,
    loops: [],
    jobs: [],
    stats: { steps: 0, input: 0, output: 0, cached: 0, hitRate: 0, subagents: 0, lastTool: null, tools: [] },
    subagents: [],
  }
}

/** 输入：无；输出：空子代理详情。 */
function emptyDetail(): PanelSubagentDetail {
  return { steps: 0, input: 0, output: 0, cached: 0, hitRate: 0, tools: [] }
}

/** 输入：已落盘统计；输出：面板统计字段。 */
function panelStats(stats: SessionStats, subagents: number): PanelData["stats"] {
  const tools = Object.entries(stats.tools)
    .map(([name, count]) => ({ name, count }))
    .sort((left, right) => right.count - left.count)
  return {
    ...stats,
    hitRate: hitRatePercent(stats.input, stats.cached),
    lastTool: stats.lastTool ?? null,
    tools,
    subagents,
  }
}

/** 输入：任意值；输出：模型列表。预期：`ctx.model.list()` 形状不稳定，统一归一化成已知模型。 */
export async function listKnownModels(ctx: Plugin.Context): Promise<readonly KnownModelRef[]> {
  try {
    const listRes: unknown = await ctx.model.list()
    const raw = Array.isArray(listRes)
      ? listRes
      : typeof listRes === "object" && listRes !== null && Array.isArray((listRes as Record<string, unknown>)["data"])
      ? ((listRes as Record<string, unknown>)["data"] as unknown[])
      : []
    const result: KnownModelRef[] = []
    for (const item of raw) {
      const m = asRecord(item)
      if (m === undefined) continue
      const id = typeof m["id"] === "string" ? m["id"] : ""
      const name = typeof m["name"] === "string" ? m["name"] : id
      const rawLimit = asRecord(m["limit"])
      const limit =
        rawLimit !== undefined && typeof rawLimit["context"] === "number" && typeof rawLimit["output"] === "number"
          ? { context: rawLimit["context"], output: rawLimit["output"] }
          : undefined
      const rawCap = asRecord(m["capabilities"])
      const capabilities =
        rawCap !== undefined
          ? {
              tools: rawCap["tools"] !== false,
              input: Array.isArray(rawCap["input"])
                ? rawCap["input"].filter((x): x is string => typeof x === "string")
                : ["text"],
              output: Array.isArray(rawCap["output"])
                ? rawCap["output"].filter((x): x is string => typeof x === "string")
                : ["text"],
            }
          : undefined
      result.push({ id, name, limit, capabilities })
    }
    return result
  } catch {
    return []
  }
}

/** RPC 注册参数。 */
export type ToolkitRpcArgs = {
  readonly ctx: Plugin.Context
  readonly goalController: GoalController
  readonly scheduling: SchedulingHandle
  readonly stats: StatsTracker
  /** 子代理列表短缓存；TTL 内复用，会话事件/面板刷新时由 setup 失效。 */
  readonly subagents: SubagentListCache
  readonly providerService: ProviderService
  /** 设置写盘成功后刷新命令/工具并标记自写；失败也要继续返回新设置。 */
  readonly onSettingsSaved: (next: Settings, target: string | undefined) => Promise<void>
}

/**
 * 输入：插件上下文 + 各功能句柄。
 * 输出：已注册的 RPC 句柄。
 * 预期：设置、面板、子代理、提供商管理全部集中在这里；`panelGet` 先合并刷盘统计，
 *       再按会话返回目标/循环/任务/统计/子代理。
 */
export async function registerToolkitRpc(args: ToolkitRpcArgs) {
  const { ctx, goalController, scheduling, stats, subagents: subagentCache, providerService } = args

  return ctx.rpc.register(ToolkitRpc, {
    settingsGet: async (input) => {
      // 设置面板/外部同步读取必须是新鲜值；清掉短缓存后再读。
      clearSettingsCache()
      return loadSettings(ctx, readLayers(input))
    },
    settingsSet: async (input) => {
      // RPC 定义是 PortableDefinition，运行时才知道 input 形状；这里再归一化一次兜底。
      const layers = readLayers(input)
      const next = normalizeSettings(input)
      applyEditorEnvironment(next.editor)
      const target = await saveSettings(ctx, next, layers)
      await args.onSettingsSaved(next, target).catch(() => undefined)
      return loadSettings(ctx, layers)
    },
    panelGet: async (input) => {
      const record = asRecord(input)
      const requested = record?.["sessionID"]
      const sessionID = typeof requested === "string" ? requested : ""

      // RPC 可能被任意实例接收；不属于本实例的会话读不到数据，直接返回空面板。
      if (sessionID.length > 0 && !(await ownsSession(ctx, sessionID))) return emptyPanel()

      // 面板是自然刷盘点；统计、目标、子代理三路互不依赖，并行取数不改变任一路的先后语义。
      // 预期：`hasNoGoal` 否定缓存命中时连 `getGoal` 的存储读都省掉；子代理列表只翻一次页（另有 1.5s TTL）。
      const [currentStats, current, subagents] = await Promise.all([
        sessionID.length > 0 ? stats.statsForPanel(sessionID) : Promise.resolve(undefined),
        sessionID.length > 0 && goalController.hasNoGoal?.(sessionID) === true
          ? Promise.resolve(null)
          : goalController.getGoal(sessionID),
        subagentCache.list(sessionID),
      ])
      const statsValue = currentStats ?? emptyStats()

      return {
        goal:
          current === null
            ? null
            : {
                objective: current.objective,
                status: current.status,
                tokensUsed: current.tokensUsed,
                timeUsedSeconds: current.timeUsedSeconds,
                updatedAt: current.updatedAt,
                ...(current.inputTokens === undefined ? {} : { inputTokens: current.inputTokens }),
                ...(current.outputTokens === undefined ? {} : { outputTokens: current.outputTokens }),
                ...(current.cachedTokens === undefined ? {} : { cachedTokens: current.cachedTokens }),
                ...(current.tokenBudget === undefined ? {} : { tokenBudget: current.tokenBudget }),
              },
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
            ? { expiresAt: job.createdAt + DEFAULT_MAX_AGE_DAYS * 24 * 60 * 60 * 1000 }
            : {}),
          ...(job.nextRunAt === undefined ? {} : { nextRunAt: job.nextRunAt }),
        })),
        stats: panelStats(statsValue, subagents.length),
        subagents,
      }
    },
    subagentGet: async (input) => {
      const record = asRecord(input)
      const requested = record?.["sessionID"]
      const sessionID = typeof requested === "string" ? requested : ""
      if (sessionID.length === 0) return emptyDetail()
      // 子代理会话同样必须属于本实例目录，避免跨 location 读别人的统计。
      if (!(await ownsSession(ctx, sessionID))) return emptyDetail()
      return buildSubagentDetail(ctx, sessionID)
    },
    providersGet: async () => {
      return providerService.getProviders()
    },
    providerSave: async (input) => {
      const record = asRecord(input)
      const provider = record?.["provider"] as CustomProviderConfig | undefined
      if (provider === undefined) return { ok: false, error: "Missing provider payload" }
      const saveRes = await providerService.saveProvider(provider)
      if (saveRes.ok) {
        await Promise.all([
          ctx.provider.reload().catch(() => undefined),
          ctx.model.reload().catch(() => undefined),
        ])
      }
      return saveRes
    },
    providerDelete: async (input) => {
      const record = asRecord(input)
      const providerID = typeof record?.["providerID"] === "string" ? record["providerID"] : ""
      if (providerID.length === 0) return { ok: false, error: "Missing providerID" }
      const delRes = await providerService.deleteProvider(providerID)
      if (delRes.ok) {
        await Promise.all([
          ctx.provider.reload().catch(() => undefined),
          ctx.model.reload().catch(() => undefined),
        ])
      }
      return delRes
    },
    providerModelsFetch: async (input) => {
      const record = asRecord(input)
      const baseURL = typeof record?.["baseURL"] === "string" ? record["baseURL"] : ""
      const apiKey = typeof record?.["apiKey"] === "string" ? record["apiKey"] : undefined
      return providerService.fetchAndMatchModels(baseURL, apiKey)
    },
    providerModelMatch: async (input) => {
      const record = asRecord(input)
      const modelID = typeof record?.["modelID"] === "string" ? record["modelID"] : ""
      const matched = await providerService.rematchModel(modelID)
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
    sessionsList: async (input) => {
      const record = asRecord(input)
      const search = typeof record?.["search"] === "string" ? record["search"] : undefined
      const includeArchived = typeof record?.["includeArchived"] === "boolean" ? record["includeArchived"] : undefined
      return listManagedSessions(ctx.session, {
        ...(search !== undefined ? { search } : {}),
        ...(includeArchived !== undefined ? { includeArchived } : {}),
      })
    },
    sessionDelete: async (input) => {
      const record = asRecord(input)
      const sessionID = typeof record?.["sessionID"] === "string" ? record["sessionID"] : ""
      return deleteManagedSession(ctx.session, sessionID)
    },
    sessionsPrune: async (input) => {
      const record = asRecord(input)
      const settings = await loadSettings(ctx)
      const retentionDays =
        typeof record?.["retentionDays"] === "number"
          ? record["retentionDays"]
          : settings.sessionCleanup.retentionDays
      const dryRun = record?.["dryRun"] === true
      const rawExclude = record?.["excludeSessionIDs"]
      const excludeSessionIDs = Array.isArray(rawExclude)
        ? rawExclude.filter((item): item is string => typeof item === "string" && item.length > 0)
        : undefined
      return pruneExpiredSessions(ctx.session, {
        retentionDays,
        dryRun,
        ...(excludeSessionIDs !== undefined ? { excludeSessionIDs } : {}),
      })
    },
  })
}
