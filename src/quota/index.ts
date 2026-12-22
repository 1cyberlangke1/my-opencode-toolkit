import type { QuotaPlanSnapshot, QuotaSnapshotResponse } from "../shared/quota.ts"
import { unrefTimer } from "../shared/timer.ts"
import { DEFAULT_QUOTA_ADAPTERS, type QuotaAdapter, type QuotaFetch } from "./adapters.ts"
import { readLocalAuthStore, type StoredProviderCredential } from "./auth-store.ts"

/** 服务端配额快照缓存有效期（30 秒，避免频繁打上游接口）。 */
const QUOTA_CACHE_TTL_MS = 30_000
/** 单个上游配额请求超时上限（5 秒，绝不卡死侧栏）。 */
const QUOTA_FETCH_TIMEOUT_MS = 5_000

/** 服务端配额查询服务句柄。 */
export type QuotaService = {
  /** 拉取全部已登录套餐的脱敏配额快照（带 TTL 缓存与并发去重）。 */
  getSnapshot(): Promise<QuotaSnapshotResponse>
  /** 凭证变化或手动刷新时使缓存失效。 */
  invalidate(): void
}

const defaultFetch: QuotaFetch = (url, init) => fetch(url, init)

/**
 * 输入：可选依赖注入（便于测试离线模拟凭证与上游接口）。
 * 输出：服务端配额服务。
 * 预期：单个提供商超时或报错被隔离，不影响其他已登录套餐正常返回。
 */
export function createQuotaService(options?: {
  readonly adapters?: readonly QuotaAdapter[]
  readonly readAuth?: () => Promise<ReadonlyMap<string, StoredProviderCredential>>
  readonly fetchImpl?: QuotaFetch
  readonly ttlMs?: number
  readonly timeoutMs?: number
  readonly now?: () => number
}): QuotaService {
  const adapters = options?.adapters ?? DEFAULT_QUOTA_ADAPTERS
  const readAuth = options?.readAuth ?? (() => readLocalAuthStore())
  const fetchImpl = options?.fetchImpl ?? defaultFetch
  const ttlMs = options?.ttlMs ?? QUOTA_CACHE_TTL_MS
  const timeoutMs = options?.timeoutMs ?? QUOTA_FETCH_TIMEOUT_MS
  const now = options?.now ?? (() => Date.now())

  let cached: { readonly expiresAt: number; readonly value: QuotaSnapshotResponse } | undefined
  let inFlight: Promise<QuotaSnapshotResponse> | undefined
  const lastGoodByAdapter = new Map<string, QuotaPlanSnapshot>()
  let generation = 0

  const runFetch = async (gen: number): Promise<QuotaSnapshotResponse> => {
    const startedAt = now()
    let authStore: ReadonlyMap<string, StoredProviderCredential>
    try {
      authStore = await readAuth()
    } catch {
      const fallbackPlans = [...lastGoodByAdapter.values()]
      return { ok: fallbackPlans.length > 0, plans: fallbackPlans, fetchedAt: startedAt }
    }

    const tasks = adapters.map(
      async (adapter): Promise<{ readonly plan: QuotaPlanSnapshot | undefined; readonly failed: boolean }> => {
        let credential: StoredProviderCredential | undefined
        for (const key of adapter.authKeys) {
          const hit = authStore.get(key.toLowerCase())
          if (hit !== undefined) {
            credential = hit
            break
          }
        }
        if (credential === undefined) {
          if (gen === generation) lastGoodByAdapter.delete(adapter.id)
          return { plan: undefined, failed: false }
        }

        const controller = new AbortController()
        const timer = setTimeout(() => {
          controller.abort()
        }, timeoutMs)
        unrefTimer(timer)
        try {
          const fresh = await adapter.fetch({
            credential,
            fetchImpl,
            signal: controller.signal,
            now: startedAt,
          })
          if (fresh !== undefined) {
            if (gen === generation) lastGoodByAdapter.set(adapter.id, fresh)
            return { plan: fresh, failed: false }
          }
          return { plan: lastGoodByAdapter.get(adapter.id), failed: true }
        } catch {
          return { plan: lastGoodByAdapter.get(adapter.id), failed: true }
        } finally {
          clearTimeout(timer)
        }
      },
    )

    const settled = await Promise.all(tasks)
    const hadTransientFailure = settled.some((item) => item.failed)
    const plans = settled
      .map((item) => item.plan)
      .filter((item): item is QuotaPlanSnapshot => item !== undefined)
    const allEmptyFailure = hadTransientFailure && plans.length === 0
    const result: QuotaSnapshotResponse = { ok: !allEmptyFailure, plans, fetchedAt: now() }
    // 全空瞬时失败不得写入 TTL 缓存，避免网络抖动后 30 秒内无法立即重试恢复。
    if (gen === generation && !allEmptyFailure) {
      cached = { expiresAt: result.fetchedAt + ttlMs, value: result }
    }
    return result
  }

  return {
    async getSnapshot() {
      const current = now()
      if (cached !== undefined && cached.expiresAt > current) {
        return cached.value
      }
      if (inFlight !== undefined) return inFlight
      const gen = generation
      const pending = runFetch(gen).finally(() => {
        if (inFlight === pending) inFlight = undefined
      })
      inFlight = pending
      return pending
    },
    invalidate() {
      generation += 1
      cached = undefined
      inFlight = undefined
      lastGoodByAdapter.clear()
    },
  }
}
