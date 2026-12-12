import type { SessionIdentity } from "../shared/session.ts"
import type { ScheduledJob } from "./types.ts"

/** 存储格式版本。 */
export const STORE_VERSION = 1

/** postpone 防抖窗口：连续顺延合并成一次「读最新 → 改 → 写回」。 */
export const POSTPONE_FLUSH_DELAY_MS = 50

/** 冷启动 load 的并发上限：会话多时并行查位置，但不打爆存储/会话查询。 */
export const LOAD_CONCURRENCY = 8

/** 磁盘上的任务形状：没有运行时字段。 */
export type StoredJob = {
  readonly id: string
  readonly sessionID: string
  readonly cron: string
  readonly prompt: string
  readonly createdAt: number
  readonly lastFiredAt?: number
  readonly fireAt?: number
  readonly retryAt?: number
  readonly requestedAt?: number
  readonly lastAttemptAt?: number
  readonly recurring?: boolean
  readonly permanent?: boolean
  /** 创建任务时的 location 目录；旧数据没有这个字段。 */
  readonly directory?: string
  /** 创建任务时的 workspaceID；旧数据没有这个字段。 */
  readonly workspaceID?: string
}

export type StoredFile = {
  readonly version: number
  readonly jobs: StoredJob[]
}

/** 新增任务的输入。 */
export type AddJobInput = {
  readonly sessionID: string
  readonly cron: string
  readonly prompt: string
  readonly recurring?: boolean
  readonly durable?: boolean
  readonly permanent?: boolean
}

/** 新增任务的结果。 */
export type AddJobResult = { ok: true; job: ScheduledJob } | { ok: false; error: string }

/** 定时任务存储。 */
export type SchedulingStore = {
  /** 输入：无；输出：无。预期：从存储恢复任务并重建 nextRunAt，幂等。 */
  load(): Promise<void>
  /** 输入：任务字段；输出：新任务或错误。预期：校验 cron、匹配性与上限。 */
  addJob(input: AddJobInput): Promise<AddJobResult>
  /** 输入：会话 ID（可省）；输出：任务列表。 */
  listJobs(sessionID?: string): ScheduledJob[]
  /** 输入：任务 id；输出：任务或 undefined。 */
  getJob(id: string): ScheduledJob | undefined
  /** 输入：任务 id 列表；输出：无。预期：删除并同步持久化。 */
  removeJobs(ids: string[]): Promise<void>
  /** 输入：任务 id 列表 + 触发时刻；输出：无。预期：recurring 重排下一次。 */
  markFired(ids: string[], firedAt: number): Promise<void>
  /** 输入：任务 id + 尝试时刻；输出：无。预期：投递前落盘，崩溃重启后不重复同一次。 */
  markAttempted(id: string, at: number): Promise<void>
  /** 输入：任务 id + 顺延时刻；输出：无。预期：防抖落盘 retryAt，重启后仍按这个时间重试。 */
  postpone(id: string, at: number): Promise<void>
  /** 输入：无；输出：无。预期：立即落盘所有防抖中的 postpone。 */
  flush(): Promise<void>
  /** 输入：无；输出：无。预期：先 flush 再停止接受新的防抖写入。 */
  dispose(): Promise<void>
  /**
   * 输入：会话 ID + 新 location；输出：无。
   * 预期：把该会话 durable 任务的位置字段改到新 location，并载入本实例内存；旧存档照常可读。
   *       调用方必须先确认本实例是新 location 的归属者。
   */
  relocate(sessionID: string, location: SessionIdentity): Promise<void>
  /** 输入：任务 id 列表；输出：无。预期：只丢内存副本，不碰存储（任务属于别的 location）。 */
  forget(ids: readonly string[]): void
  /** 输入：无；输出：内存中任务总数。 */
  count(): number
}

/** 存储的 location 归属检查。 */
export type SchedulingStoreOptions = {
  /** 本实例 location；写入任务时记录目录，读取时丢弃别的目录的任务。 */
  readonly directory?: string
  /** 本实例 workspaceID；缺省表示旧版按目录归属。 */
  readonly workspaceID?: string
  /** 输入：会话 ID；输出：会话当前 location、`null`（已不存在）或 `undefined`（查询失败）。 */
  readonly sessionLocation?: (sessionID: string) => Promise<SessionIdentity | null | undefined>
}
