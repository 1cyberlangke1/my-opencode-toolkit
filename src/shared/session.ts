import type { Plugin } from "@opencode/plugin"

import { setBounded } from "./bounded.ts"

/** 会话位置查询结果。
 *
 * 输入：会话 ID。
 * 输出三种状态：找到（带目录）、结构化确认不存在、查询失败。
 * 预期：调用方必须区分「不存在」和「查不到」——前者可以清理数据，后者只能稍后重试。
 */
export type SessionLocation =
  | {
      readonly kind: "found"
      readonly directory: string
      readonly workspaceID?: string | undefined
    }
  | { readonly kind: "missing" }
  | { readonly kind: "unknown" }

/** 一个 location 的身份：目录 + 可选工作区。 */
export type SessionIdentity = {
  readonly directory: string
  readonly workspaceID?: string | undefined
}

/** 输入：目录字符串；输出：归一化后的目录路径（统一斜杠、去尾斜杠、Windows 盘符大小写归一）。 */
function normalizeLocationDirectory(directory: string): string {
  const slashed = directory.replaceAll("\\", "/")
  const trimmed =
    slashed.length > 1 && !/^[a-zA-Z]:\/$/.test(slashed) ? slashed.replace(/\/+$/, "") : slashed
  if (/^[a-zA-Z]:(?:\/|$)/.test(trimmed)) {
    return `${trimmed.slice(0, 1).toLowerCase()}${trimmed.slice(1)}`
  }
  return trimmed
}

/**
 * 输入：两个 location。
 * 输出：是否严格同一 location。
 * 预期：目录和 workspaceID 都要一致；两者都缺省 workspaceID 才算相同。
 *       兼容 Windows 路径分隔符（`/` vs `\\`）、尾斜杠与盘符大小写差异。
 */
export function sameLocation(a: SessionIdentity, b: SessionIdentity): boolean {
  return (
    normalizeLocationDirectory(a.directory) === normalizeLocationDirectory(b.directory) &&
    a.workspaceID === b.workspaceID
  )
}

/** 输入：任意异常；输出：是否是结构化的会话不存在。预期：不靠错误文案匹配。 */
function isSessionMissingError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const record = error as Record<string, unknown>
  if (record["_tag"] === "Session.NotFoundError") return true
  const status = record["status"] ?? record["statusCode"] ?? record["code"]
  return status === 404 || status === "404" || status === "not_found"
}

/**
 * 输入：插件上下文 + 会话 ID。
 * 输出：该会话的位置状态。
 * 预期：查询失败不当作不存在，避免误删别的实例的任务或状态。
 *       这里始终查真实状态；需要重复判断归属时走 `ownsSession` 的实例内缓存。
 */
export async function locateSession(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<SessionLocation> {
  try {
    const session = await ctx.session.get({ sessionID })
    // 公开类型只声明 directory；运行时 Session 位置可能带 workspaceID，按结构读取。
    const location: SessionIdentity = session.location
    return { kind: "found", directory: location.directory, workspaceID: location.workspaceID }
  } catch (error) {
    return isSessionMissingError(error) ? { kind: "missing" } : { kind: "unknown" }
  }
}

/** 每个 location 实例最多缓存多少个会话的归属判断。 */
export const SESSION_OWNERSHIP_CACHE_MAX = 512

/**
 * 否定结果（不存在/查询失败/别的 location）的短缓存时间。
 *
 * 正结果可以一直复用，直到 `session.moved` / `session.deleted` 显式失效；
 * 否定结果可能只是事件早于会话落库的瞬时窗口，必须尽快重查，宁可多查一次也不能长期误拒。
 */
export const SESSION_OWNERSHIP_NEGATIVE_TTL_MS = 5_000

/** 单条归属缓存：并发调用共享同一个 Promise，避免同一事件在多个 handler 里重复 session.get。 */
type OwnershipEntry = {
  promise: Promise<boolean>
  value: boolean | undefined
  at: number
}

/** 每个 ctx 一份缓存；ctx 是每个 location 实例独有的对象，WeakMap 随实例回收。 */
const ownershipCaches = new WeakMap<Plugin.Context, Map<string, OwnershipEntry>>()

/** 输入：插件上下文；输出：该实例的归属缓存。预期：不同 location 实例互不共享。 */
function cacheFor(ctx: Plugin.Context): Map<string, OwnershipEntry> {
  const existing = ownershipCaches.get(ctx)
  if (existing !== undefined) return existing
  const created = new Map<string, OwnershipEntry>()
  ownershipCaches.set(ctx, created)
  return created
}

/** 输入：缓存项；输出：是否还能复用。预期：等待中的查询始终复用；否定结果只在 TTL 内复用。 */
function isFresh(entry: OwnershipEntry): boolean {
  if (entry.value === undefined) return true
  if (entry.value) return true
  const age = Date.now() - entry.at
  return age >= 0 && age < SESSION_OWNERSHIP_NEGATIVE_TTL_MS
}

/**
 * 输入：插件上下文 + 会话 ID。
 * 输出：会话是否属于本实例 location。
 * 预期：不存在或查询失败一律 false——宁可少记一次，也不能跨 location 重复记账。
 *       结果按实例缓存：同一事件被多个 handler 检查时只查一次 session.get；
 *       `session.moved` / `session.deleted` 必须调用 `forgetSessionOwnership` 失效。
 */
export async function ownsSession(ctx: Plugin.Context, sessionID: string): Promise<boolean> {
  const cache = cacheFor(ctx)
  const existing = cache.get(sessionID)
  if (existing !== undefined && isFresh(existing)) {
    // 刷新 LRU 顺序，避免活跃会话被新会话挤出。
    setBounded(cache, sessionID, existing, SESSION_OWNERSHIP_CACHE_MAX)
    return existing.promise
  }

  const entry: OwnershipEntry = {
    promise: Promise.resolve(false),
    value: undefined,
    at: Date.now(),
  }
  entry.promise = locateSession(ctx, sessionID).then((located) => {
    const owned = located.kind === "found" && sameLocation(located, ctx.location)
    entry.value = owned
    entry.at = Date.now()
    return owned
  })
  setBounded(cache, sessionID, entry, SESSION_OWNERSHIP_CACHE_MAX)
  return entry.promise
}

/**
 * 输入：插件上下文 + 会话 ID。
 * 输出：无。
 * 预期：会话移动或删除后必须调用，避免旧 location 的肯定结果继续放行记账/通知。
 */
export function forgetSessionOwnership(ctx: Plugin.Context, sessionID: string): void {
  cacheFor(ctx).delete(sessionID)
}

/**
 * 输入：插件上下文。
 * 输出：当前缓存的会话数量。
 * 预期：只用于测试与诊断，验证缓存确实有界。
 */
export function sessionOwnershipCacheSize(ctx: Plugin.Context): number {
  return cacheFor(ctx).size
}
