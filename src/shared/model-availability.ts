/**
 * 输入：模型引用列表（`providerID/modelID` 或带 `#variant` 变体后缀）。
 * 输出：去除 `#variant` 并转小写后的可用基础引用集合；输入为空或全部无效时返回 undefined。
 * 预期：供子代理模型守卫运行时与 TUI 设置弹窗共用同一套“可用模型”判定逻辑。
 */
export function buildAvailableBaseSet(refs: readonly string[] | undefined): ReadonlySet<string> | undefined {
  if (refs === undefined || refs.length === 0) return undefined
  const set = new Set<string>()
  for (const ref of refs) {
    const trimmed = ref.trim()
    const hash = trimmed.indexOf("#")
    const base = (hash >= 0 ? trimmed.slice(0, hash) : trimmed).trim().toLowerCase()
    if (base.length > 0) set.add(base)
  }
  return set.size > 0 ? set : undefined
}

/**
 * 输入：白名单条目列表与可用基础引用集合。
 * 输出：保留仍可用条目的 effective 与被剔除的 pruned 列表。
 * 预期：可用集合为空（提供商列表未就绪或拉取失败）时原样返回，避免误删。
 */
export function pruneAllowedModelsByBaseSet(
  allowedModels: readonly string[],
  availableBaseSet: ReadonlySet<string> | undefined,
): {
  readonly effective: readonly string[]
  readonly pruned: readonly string[]
} {
  if (availableBaseSet === undefined || availableBaseSet.size === 0) {
    return { effective: [...allowedModels], pruned: [] }
  }
  const effective: string[] = []
  const pruned: string[] = []
  for (const entry of allowedModels) {
    const trimmed = entry.trim()
    const hash = trimmed.indexOf("#")
    const base = (hash >= 0 ? trimmed.slice(0, hash) : trimmed).trim().toLowerCase()
    if (base.length > 0 && availableBaseSet.has(base)) {
      effective.push(entry)
    } else {
      pruned.push(entry)
    }
  }
  return { effective, pruned }
}
