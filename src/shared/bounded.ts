/**
 * 有界容器的公共实现。
 *
 * 输入：Map / Set + 上限。
 * 输出：写入后容器大小不超过上限。
 * 预期：按插入顺序淘汰最旧项；重复写入同一 key 视为刷新（LRU 风格）。
 *       缓存类数据（统计、时区、面板）必须走这里，避免会话数量增长导致内存无界。
 */

/**
 * 输入：Map + key + value + 上限。
 * 输出：无。
 * 预期：重复 key 先删后插，刷新其顺序；超出上限时逐出最旧项。
 */
export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/**
 * 输入：Set 元素 + 上限。
 * 输出：无。
 * 预期：重复元素不改变顺序；超出上限时逐出最旧元素。
 */
export function addBounded<T>(set: Set<T>, value: T, max: number): void {
  set.delete(value)
  set.add(value)
  while (set.size > max) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

/**
 * 有界集合。
 *
 * 输入：容量上限。
 * 输出：只保留最近写入的 N 个元素。
 * 预期：用于墓碑/完成标记等只需短期记忆的集合；不抛异常。
 */
export class BoundedSet<T> {
  readonly #items = new Set<T>()
  readonly #max: number

  constructor(max: number) {
    this.#max = Math.max(1, Math.floor(max))
  }

  has(value: T): boolean {
    return this.#items.has(value)
  }

  add(value: T): void {
    addBounded(this.#items, value, this.#max)
  }

  delete(value: T): boolean {
    return this.#items.delete(value)
  }

  clear(): void {
    this.#items.clear()
  }

  get size(): number {
    return this.#items.size
  }
}
