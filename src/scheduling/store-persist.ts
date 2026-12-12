import { asRecord, type ScannableStore } from "../shared/json.ts"
import { scheduleKey } from "../shared/keys.ts"
import { globalSerialRegistry } from "../shared/serial.ts"
import { parseStored } from "./store-convert.ts"
import { STORE_VERSION, type StoredFile, type StoredJob } from "./store-types.ts"

/**
 * 进程级写队列：键是 `schedule:<sessionID>`。
 * 同一份存档的「读最新 → 改 → 写回」必须串行，否则两个实例并发写会丢任务。
 * 挂到 globalThis，热重载后仍然共享。
 */
export const writeChains = globalSerialRegistry(Symbol.for("my-opencode-toolkit.schedule-writes"))

/**
 * 输入：会话 ID。
 * 输出：存储里的 durable 任务（不含运行时字段）。
 * 预期：每次从存储现读，避免用实例内存里的陈旧视图覆盖别的实例刚写入的任务。
 */
export async function readStored(store: ScannableStore, sessionID: string): Promise<StoredJob[]> {
  const record = asRecord(await store.get(scheduleKey(sessionID)))
  const rawJobs = record?.["jobs"]
  if (!Array.isArray(rawJobs)) return []
  const result: StoredJob[] = []
  for (const raw of rawJobs) {
    const parsed = parseStored(raw)
    if (parsed !== null) result.push(parsed)
  }
  return result
}

/** 输入：会话 ID + durable 任务；输出：无。预期：空列表删 key，否则整体写回。 */
export async function writeStored(
  store: ScannableStore,
  sessionID: string,
  list: readonly StoredJob[],
): Promise<void> {
  if (list.length === 0) {
    await store.remove(scheduleKey(sessionID))
    return
  }
  const file: StoredFile = { version: STORE_VERSION, jobs: [...list] }
  await store.set(scheduleKey(sessionID), file)
}
