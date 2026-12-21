/**
 * 插件存储能接受的 JSON 值。
 *
 * 预期：只包含 JSON 原生类型，保证 `ctx.storage.set` 能直接落盘。
 */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue }

/**
 * 插件存储的最小接口。
 *
 * 输入：key 与 JSON 值。
 * 输出：读取返回 `unknown`（调用方负责校验），写入无返回。
 * 预期：与 `ctx.storage` 结构兼容，测试里可用内存实现替换。
 */
export type JsonStore = {
  get(key: string): Promise<unknown>
  set(key: string, value: JsonValue): Promise<void>
  remove(key: string): Promise<void>
}

/** 带分页扫描能力的存储（`ctx.storage` 满足）。 */
export type ScannableStore = JsonStore & {
  scan(options: {
    prefix: string
    limit?: number
    after?: string
  }): Promise<{ entries: readonly { key: string; value: unknown }[]; next?: string }>
}

/**
 * 输入：任意值。
 * 输出：普通对象则返回自身，否则 `undefined`。
 * 预期：用于把存储里读出的 `unknown` 收窄成可按 key 访问的记录；数组不算记录。
 */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

/** 输入：任意值；输出：是否是普通对象（非数组、非 null）。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 输入：未知异常；输出：是否为文件不存在（ENOENT）错误。 */
export function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"
}

/** 输入：未知异常；输出：人类可读的错误消息。 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 输入：OpenCode SDK 返回的时间字段（number / Date / Effect DateTimeUtc / ISO string）；输出：毫秒时间戳或 undefined。 */
export function parseEpochMs(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : undefined
  }
  if (typeof value === "string") {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : undefined
  }
  const epochMillis = asRecord(value)?.["epochMillis"]
  return typeof epochMillis === "number" && Number.isFinite(epochMillis) ? epochMillis : undefined
}

/** 输入：任意值列表；输出：第一个非空字符串（已 trim）。 */
export function firstNonEmptyString(...values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== "string") continue
    const trimmed = value.trim()
    if (trimmed.length > 0) return trimmed
  }
  return undefined
}

/**
 * 输入：模型对象（`{ providerID, id | modelID, variant? }`）。
 * 输出：`providerID/id` 或 `providerID/id#variant`；缺失必填字段时返回 `undefined`。
 */
export function formatModelRef(model: unknown): string | undefined {
  const rec = asRecord(model)
  if (rec === undefined) return undefined
  const providerID = typeof rec["providerID"] === "string" ? rec["providerID"].trim() : ""
  const id = firstNonEmptyString(rec["id"], rec["modelID"]) ?? ""
  if (providerID.length === 0 || id.length === 0) return undefined
  const variant = typeof rec["variant"] === "string" ? rec["variant"].trim() : ""
  return variant.length > 0 ? `${providerID}/${id}#${variant}` : `${providerID}/${id}`
}

/**
 * 输入：任意值数组。
 * 输出：去空白、大小写不敏感去重后的非空字符串列表（保留首次出现的原始大小写）。
 */
export function dedupeTrimmedStrings(values: readonly unknown[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of values) {
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    if (trimmed.length === 0) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}
