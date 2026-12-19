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
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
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
