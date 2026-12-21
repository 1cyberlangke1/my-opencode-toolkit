import { asRecord } from "../shared/json.ts"
import type { SessionIdentity } from "../shared/session.ts"
import {
  DEFAULT_CRON_JITTER_CONFIG,
  jitteredNextCronRunMs,
  oneShotJitteredNextCronRunMs,
  parseCronExpression,
} from "./cron.ts"
import type { StoredJob } from "./store-types.ts"
import type { ScheduledJob } from "./types.ts"

/** 输入：任务；输出：下一次触发毫秒。预期：recurring 带正向抖动，one-shot 带提前量。 */
export function computeNext(job: ScheduledJob, fromMs: number): number | null {
  return job.recurring === true
    ? jitteredNextCronRunMs(job.cron, fromMs, job.id)
    : oneShotJitteredNextCronRunMs(job.cron, fromMs, job.id)
}

/** 输入：任务 + 本实例 directory/workspaceID；输出：可持久化形状。预期：剥离 durable/nextRunAt 等运行时字段。 */
export function toStored(job: Omit<ScheduledJob, "durable">, directory?: string, workspaceID?: string): StoredJob {
  return {
    id: job.id,
    sessionID: job.sessionID,
    cron: job.cron,
    prompt: job.prompt,
    createdAt: job.createdAt,
    ...(job.lastFiredAt === undefined ? {} : { lastFiredAt: job.lastFiredAt }),
    ...(job.fireAt === undefined ? {} : { fireAt: job.fireAt }),
    ...(job.retryAt === undefined ? {} : { retryAt: job.retryAt }),
    ...(job.requestedAt === undefined ? {} : { requestedAt: job.requestedAt }),
    ...(job.lastAttemptAt === undefined ? {} : { lastAttemptAt: job.lastAttemptAt }),
    ...(job.recurring === true ? { recurring: true } : {}),
    ...(job.permanent === true ? { permanent: true } : {}),
    ...(directory === undefined ? {} : { directory }),
    ...(workspaceID === undefined ? {} : { workspaceID }),
  }
}

/** 输入：任意值；输出：合法任务或 null。预期：跳过字段缺失/类型错误的条目。 */
export function parseStored(value: unknown): StoredJob | null {
  const record = asRecord(value)
  if (record === undefined) return null
  const { id, sessionID, cron, prompt, createdAt } = record
  if (typeof id !== "string" || id.length === 0) return null
  if (typeof sessionID !== "string" || sessionID.length === 0) return null
  if (typeof cron !== "string" || parseCronExpression(cron) === null) return null
  if (typeof prompt !== "string") return null
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return null
  const num = (key: string): number | undefined => {
    const v = record[key]
    return typeof v === "number" && Number.isFinite(v) ? v : undefined
  }
  const str = (key: string): string | undefined => {
    const v = record[key]
    return typeof v === "string" && v.length > 0 ? v : undefined
  }
  const lastFiredAt = num("lastFiredAt")
  const fireAt = num("fireAt")
  const retryAt = num("retryAt")
  const requestedAt = num("requestedAt")
  const lastAttemptAt = num("lastAttemptAt")
  const directory = str("directory")
  const workspaceID = str("workspaceID")
  return {
    id,
    sessionID,
    cron,
    prompt,
    createdAt,
    ...(lastFiredAt === undefined ? {} : { lastFiredAt }),
    ...(fireAt === undefined ? {} : { fireAt }),
    ...(retryAt === undefined ? {} : { retryAt }),
    ...(requestedAt === undefined ? {} : { requestedAt }),
    ...(lastAttemptAt === undefined ? {} : { lastAttemptAt }),
    ...(record["recurring"] === true ? { recurring: true } : {}),
    ...(record["permanent"] === true ? { permanent: true } : {}),
    ...(directory === undefined ? {} : { directory }),
    ...(workspaceID === undefined ? {} : { workspaceID }),
  }
}

/** 输入：持久化任务 + 目标 location；输出：位置字段已改写的副本。预期：不丢其它字段。 */
export function relocateStored(stored: StoredJob, location: SessionIdentity): StoredJob {
  return toStored(stored, location.directory, location.workspaceID)
}

/**
 * 输入：持久化任务。
 * 输出：运行时任务；算不出下次触发或已过点的一次性任务返回 `null`。
 * 预期：`keepPast` 用于会话 move 恢复——已到点的一次性任务应立即补跑，而不是静默丢弃。
 */
export function toRuntime(stored: StoredJob, keepPast: boolean): ScheduledJob | null {
  const job: ScheduledJob = { ...stored, durable: true }
  const staleRetry =
    stored.retryAt !== undefined && stored.lastAttemptAt !== undefined && stored.lastAttemptAt >= stored.retryAt
  const activeRetryAt = staleRetry ? undefined : stored.retryAt
  if (staleRetry) delete job.retryAt
  const next =
    activeRetryAt ??
    (job.recurring === true
      ? computeNext(job, Math.max(job.lastFiredAt ?? job.createdAt, job.lastAttemptAt ?? 0))
      : (stored.fireAt ?? computeNext(job, job.createdAt)))
  if (next === null) return null
  if (
    job.recurring !== true &&
    activeRetryAt === undefined &&
    stored.lastAttemptAt !== undefined &&
    stored.lastAttemptAt >= next
  ) {
    return null
  }
  if (!keepPast && job.recurring !== true && next <= Date.now()) return null
  if (job.recurring !== true) job.fireAt = next
  job.nextRunAt = next
  return job
}

/**
 * 输入：任务 + 当前时刻。
 * 输出：是否已过 7 天自动过期。
 * 预期：one-shot、permanent 与 `maxAgeMs === 0` 都不过期。
 */
export function isRecurringTaskAged(
  task: ScheduledJob,
  nowMs: number,
  maxAgeMs: number = DEFAULT_CRON_JITTER_CONFIG.recurringMaxAgeMs,
): boolean {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0 || !Number.isFinite(nowMs)) return false
  return task.recurring === true && task.permanent !== true && nowMs - task.createdAt >= maxAgeMs
}
