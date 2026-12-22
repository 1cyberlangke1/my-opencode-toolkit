import type { Plugin } from "@opencode/plugin"

import { setBounded } from "./shared/bounded.ts"
import { asRecord } from "./shared/json.ts"
import type { PanelSubagent, PanelSubagentDetail } from "./shared/rpc.ts"

/** 输入：任意值；输出：正有限数，否则 0。 */
export function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * 输入：step 事件里的 tokens 原始值。
 * 输出：本步的 input / output / cached。
 * 预期：input = 非缓存输入 + `cache.read` + `cache.write`；output 含 reasoning；cached 只算读。
 *       形状不对的字段按 0；`input` 缺失时整体按空步处理。
 */
export function tokenParts(value: unknown): { input: number; output: number; cached: number } {
  const record = asRecord(value)
  if (record === undefined) return { input: 0, output: 0, cached: 0 }
  const cache = asRecord(record["cache"]) ?? {}
  return {
    input: count(record["input"]) + count(cache["read"]) + count(cache["write"]),
    output: count(record["output"]) + count(record["reasoning"]),
    cached: count(cache["read"]),
  }
}

/** 单个会话的累计统计。展示时只读；统计累加时持有可变副本。 */
export type SessionStats = {
  steps: number
  /** 总提示词 token：`input + cache.read + cache.write`。 */
  input: number
  output: number
  /** 缓存命中 token：只算 `cache.read`。 */
  cached: number
  /** 最近一步的提示词输入 token（单次请求上下文规模，用于计费悬崖判定）。 */
  lastInput?: number
  /** 最近一次缓存命中时刻（ms epoch，用于官方 5 分钟 TTL 倒计时）。 */
  lastCachedAt?: number
  /** 最近一次被调用的工具名；没有记录时为 undefined。 */
  lastTool?: string
  tools: Record<string, number>
}

/** 输入：无；输出：全零统计。预期：每次返回新对象，调用方可安全修改。 */
export function emptyStats(): SessionStats {
  return { steps: 0, input: 0, output: 0, cached: 0, tools: Object.create(null) as Record<string, number> }
}

/**
 * 输入：累计统计。
 * 输出：浅拷贝（含 tools 字典）。
 * 预期：面板在多个 await 之后才读取统计，不能持有会被增量修改的引用。
 */
export function copyStats(stats: SessionStats): SessionStats {
  const tools = Object.create(null) as Record<string, number>
  for (const [k, v] of Object.entries(stats.tools)) tools[k] = v
  return { ...stats, tools }
}

/**
 * 输入：工具计数字典。
 * 输出：按调用次数降序排列的 `{ name, count }[]`。
 */
export function sortedToolCounts(tools: Readonly<Record<string, number>>): { name: string; count: number }[] {
  return Object.entries(tools)
    .map(([name, count]) => ({ name, count }))
    .sort((left, right) => right.count - left.count)
}

/** 输入：无；输出：空的子代理详情对象。 */
export function emptySubagentDetail(): PanelSubagentDetail {
  return { steps: 0, input: 0, output: 0, cached: 0, hitRate: 0, tools: [] }
}

/**
 * 输入：插件上下文 + 父会话 ID。
 * 输出：按更新时间倒序的子代理摘要。
 * 预期：只返回列表所需字段，不读子会话消息；只取最新一页（默认按更新时间倒序），显式排除归档会话，按 id 去重。
 */
export async function listSubagents(
  ctx: Plugin.Context,
  sessionID: string,
  limit = 20,
): Promise<readonly PanelSubagent[]> {
  const listed = await ctx.session
    .list({ parentID: sessionID, archived: false, order: "desc", limit })
    .catch(() => undefined)
  if (listed === undefined) return []

  const seen = new Set<string>()
  return listed.data
    .filter((session) => {
      if (seen.has(session.id)) return false
      seen.add(session.id)
      return true
    })
    .map((session) => {
      const cache = session.tokens.cache
      const updated = count(session.time.updated)
      const cacheRead = count(cache.read)
      const providerID = typeof session.model?.providerID === "string" && session.model.providerID.length > 0
        ? session.model.providerID
        : undefined
      const modelID = typeof session.model?.id === "string" && session.model.id.length > 0
        ? session.model.id
        : undefined
      return {
        id: session.id,
        title: session.title ?? session.id,
        ...(session.agent === undefined ? {} : { agent: session.agent }),
        ...(providerID === undefined ? {} : { providerID }),
        ...(modelID === undefined ? {} : { modelID }),
        ...(session.outcome === undefined ? {} : { outcome: session.outcome }),
        updatedAt: updated,
        input: count(session.tokens.input) + cacheRead + count(cache.write),
        // 与详情口径一致：output 含 reasoning。
        output: count(session.tokens.output) + count(session.tokens.reasoning),
        cached: cacheRead,
      }
    })
    .sort((left, right) => {
      // 运行中的子代理（outcome === undefined）优先保留，避免 40+ 波次会话里早批活跃子代理被已完成子代理挤出 limit。
      const leftRunning = left.outcome === undefined ? 1 : 0
      const rightRunning = right.outcome === undefined ? 1 : 0
      if (leftRunning !== rightRunning) return rightRunning - leftRunning
      return right.updatedAt - left.updatedAt
    })
    .slice(0, limit)
}

/** 子代理列表缓存有效期：面板连续刷新时避免重复翻页，同时把列表陈旧窗口限制在 1.5s 内。 */
export const SUBAGENT_LIST_CACHE_TTL_MS = 1_500

/** 子代理列表缓存条目上限；超出后按插入顺序淘汰最旧会话。 */
const MAX_SUBAGENT_LIST_CACHE_ENTRIES = 128

/** 子代理列表短缓存：按会话隔离，会话事件/面板刷新时显式失效。 */
export type SubagentListCache = {
  /** 输入：父会话 ID；输出：子代理摘要列表。预期：TTL 内复用上次结果。 */
  list(sessionID: string): Promise<readonly PanelSubagent[]>
  /** 输入：父会话 ID；输出：无。预期：丢弃该会话缓存，下次读取重新翻页。 */
  invalidate(sessionID: string): void
  /** 输入：无；输出：无。预期：子代理被删除/归档时清空所有父会话缓存，立即反映最新存活列表。 */
  invalidateAll(): void
  /** 输入：父会话 ID；输出：无。预期：会话删除时同时释放缓存。 */
  forget(sessionID: string): void
}

/**
 * 输入：插件上下文 + 可选 TTL/容量/时钟。
 * 输出：带 TTL 与容量上限的子代理列表缓存。
 * 预期：缓存只存列表（不缓存 token 详情）；键必须是 sessionID，天然按会话隔离。
 *       过期条目在读取时惰性删除；容量满时按插入顺序淘汰最旧条目。
 */
export function createSubagentListCache(
  ctx: Plugin.Context,
  options?: { readonly ttlMs?: number; readonly maxEntries?: number; readonly now?: () => number },
): SubagentListCache {
  const ttlMs = options?.ttlMs ?? SUBAGENT_LIST_CACHE_TTL_MS
  const maxEntries = options?.maxEntries ?? MAX_SUBAGENT_LIST_CACHE_ENTRIES
  const now = options?.now ?? (() => Date.now())
  const entries = new Map<string, { readonly expiresAt: number; readonly list: readonly PanelSubagent[] }>()
  let generation = 0

  return {
    async list(sessionID) {
      const cached = entries.get(sessionID)
      if (cached !== undefined) {
        const current = now()
        if (cached.expiresAt > current && cached.expiresAt - current <= ttlMs) return cached.list
        entries.delete(sessionID)
      }

      const startGen = generation
      const list = await listSubagents(ctx, sessionID)
      if (generation === startGen) {
        setBounded(entries, sessionID, { expiresAt: now() + ttlMs, list }, maxEntries)
      }
      return list
    },
    invalidate(sessionID) {
      generation += 1
      entries.delete(sessionID)
    },
    invalidateAll() {
      generation += 1
      entries.clear()
    },
    forget(sessionID) {
      generation += 1
      entries.delete(sessionID)
    },
  }
}

/**
 * 输入：插件上下文 + 子会话 ID。
 * 输出：子会话的 token/tool 详情。
 * 预期：复用 buildStats；读取失败时返回空详情，不影响面板其他区域。
 */
export async function buildSubagentDetail(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<PanelSubagentDetail> {
  const stats = await buildStats(ctx, sessionID)
  if (stats === undefined) return emptySubagentDetail()
  return {
    steps: stats.steps,
    input: stats.input,
    output: stats.output,
    cached: stats.cached,
    hitRate: hitRatePercent(stats.input, stats.cached),
    tools: sortedToolCounts(stats.tools),
  }
}

/**
 * 输入：插件上下文 + 会话 ID。
 * 输出：从 OpenCode 已存消息重建的统计；读取失败时返回 undefined。
 * 预期：只统计 assistant 消息的 tokens 与 tool 片段。
 *       读取失败与真实空历史必须区分，避免首次重建用空值覆盖已有存档。
 */
export async function buildStats(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<SessionStats | undefined> {
  const messages = await ctx.session.context({ sessionID }).catch(() => undefined)
  if (messages === undefined) return undefined
  let steps = 0
  let input = 0
  let output = 0
  let cached = 0
  let lastInput: number | undefined
  let lastTool: string | undefined
  const tools: Record<string, number> = Object.create(null) as Record<string, number>

  for (const message of messages) {
    // 已完成的压缩会缩减当前上下文：累计统计保持纯加法不变，但压缩前的 lastInput 已过期。
    if (message.type === "compaction") {
      const status = (message as { readonly status?: unknown }).status
      if (status === undefined || status === "completed") lastInput = undefined
      continue
    }
    if (message.type !== "assistant") continue
    steps += 1
    const tokens = message.tokens
    if (tokens !== undefined) {
      // 与 readStepTokens 保持同一口径：input 是完整提示词，cached 只算读命中。
      const cache = tokens.cache
      const cacheRead = count(cache.read)
      const cacheWrite = count(cache.write)
      const stepInput = count(tokens.input) + cacheRead + cacheWrite
      input += stepInput
      output += count(tokens.output) + count(tokens.reasoning)
      cached += cacheRead
      if (stepInput > 0) lastInput = stepInput
    }
    for (const part of message.content) {
      if (part.type !== "tool") continue
      const name = part.name
      tools[name] = (Object.hasOwn(tools, name) ? (tools[name] ?? 0) : 0) + 1
      lastTool = name
    }
  }

  return {
    steps,
    input,
    output,
    cached,
    ...(lastInput === undefined ? {} : { lastInput }),
    ...(lastTool === undefined ? {} : { lastTool }),
    tools,
  }
}

/**
 * 输入：完整提示词 token（含缓存读写）与命中 token（`cache.read`）。
 * 输出：缓存命中率百分比，向下截断到两位小数。
 * 预期：分母为 0 时返回 0；结果夹在 0..100；`100` 只代表真实全命中。
 */
export function hitRatePercent(input: number, cached: number): number {
  if (!Number.isFinite(input) || !Number.isFinite(cached) || input <= 0 || cached <= 0) return 0
  return Math.floor(Math.min(1, cached / input) * 10_000) / 100
}
