import type { JsonStore } from "./shared/json.ts"
import { asRecord } from "./shared/json.ts"
import { statsKey } from "./shared/keys.ts"
import { count, type SessionStats } from "./stats.ts"

/**
 * 输入：storage 读出的任意值。
 * 输出：合法统计；形状不对时为 `null`（调用方回退到空统计）。
 * 预期：绝不抛错。
 */
function parseStoredStats(value: unknown): SessionStats | null {
  const record = asRecord(value)
  if (record === undefined) return null
  if (record["steps"] === undefined || record["input"] === undefined) return null
  if (record["output"] === undefined || record["cached"] === undefined) return null
  if (record["tools"] === undefined) return null
  const tools: Record<string, number> = Object.create(null) as Record<string, number>
  const rawTools = asRecord(record["tools"])
  if (rawTools === undefined) return null
  for (const name in rawTools) {
    if (Object.hasOwn(rawTools, name)) tools[name] = count(rawTools[name])
  }
  const lastInput = count(record["lastInput"])
  const lastCachedAt = count(record["lastCachedAt"])
  const lastTool = record["lastTool"]
  const result: {
    steps: number
    input: number
    output: number
    cached: number
    lastInput?: number
    lastCachedAt?: number
    lastTool?: string
    tools: Record<string, number>
  } = {
    steps: count(record["steps"]),
    input: count(record["input"]),
    output: count(record["output"]),
    cached: count(record["cached"]),
    tools,
  }
  if (lastInput > 0) result.lastInput = lastInput
  if (lastCachedAt > 0) result.lastCachedAt = lastCachedAt
  if (typeof lastTool === "string" && lastTool.length > 0) result.lastTool = lastTool
  return result
}

/**
 * 输入：存储 + 会话 ID。
 * 输出：该会话的累计统计；没有或损坏时为 `null`。
 * 预期：只读，不创建 key。
 */
export async function loadStats(store: JsonStore, sessionID: string): Promise<SessionStats | null> {
  return parseStoredStats(await store.get(statsKey(sessionID)))
}

/**
 * 输入：存储 + 会话 ID + 当前累计。
 * 输出：无。
 * 预期：整体覆盖写；每次累加后立刻调用，崩溃最多丢最后一步。
 */
export async function saveStats(store: JsonStore, sessionID: string, stats: SessionStats): Promise<void> {
  await store.set(statsKey(sessionID), {
    steps: stats.steps,
    input: stats.input,
    output: stats.output,
    cached: stats.cached,
    ...(stats.lastInput === undefined ? {} : { lastInput: stats.lastInput }),
    ...(stats.lastCachedAt === undefined ? {} : { lastCachedAt: stats.lastCachedAt }),
    ...(stats.lastTool === undefined ? {} : { lastTool: stats.lastTool }),
    tools: { ...stats.tools },
  })
}

/**
 * 输入：存储 + 会话 ID。
 * 输出：无。
 * 预期：删除 key；不存在时不抛错（幂等）。
 */
export async function removeStats(store: JsonStore, sessionID: string): Promise<void> {
  await store.remove(statsKey(sessionID))
}
