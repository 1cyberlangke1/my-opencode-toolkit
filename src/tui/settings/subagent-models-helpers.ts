/**
 * 子代理模型白名单弹窗的纯状态与树形列表计算逻辑（含思考强度 `#variant`、全选、反选）。
 *
 * 输入：可用模型列表（含可选 `variants`）、当前白名单、搜索词与展开状态。
 * 输出：归一化后的白名单数组、模型选中状态（未选/部分/全选）以及扁平化的窗口渲染行。
 * 预期：
 *   - 勾选带思考强度的模型时默认全选（规范化存储为 `provider/model`，自动覆盖全部 `#variant`）；
 *   - 取消单个思考强度时自动拆解为其余 `provider/model#variant`，全部勾回时自动合并回 `provider/model`；
 *   - 反选支持普通模型与带思考强度模型（含部分选中时的变体反选）。
 */

import { buildAvailableBaseSet, pruneAllowedModelsByBaseSet } from "../../shared/model-availability.ts"
import type { AvailableModelInfo } from "../../shared/rpc.ts"

export type SubagentModelPickerItem = {
  readonly ref: string
  readonly detail: string
  readonly variants?: readonly string[]
  readonly unavailable?: boolean
}

export type ModelSelectionStatus = "none" | "partial" | "all"

export type ModelSelectionState = {
  readonly status: ModelSelectionStatus
  readonly selectedVariants: readonly string[]
}

export type VisiblePickerRow =
  | {
      readonly kind: "model"
      readonly key: string
      readonly item: SubagentModelPickerItem
    }
  | {
      readonly kind: "variant"
      readonly key: string
      readonly parentRef: string
      readonly variant: string
      readonly allVariants: readonly string[]
      readonly isLast: boolean
    }

function splitModelVariant(raw: string): { readonly base: string; readonly variant: string | undefined } {
  const trimmed = raw.trim()
  const hash = trimmed.indexOf("#")
  if (hash < 0) return { base: trimmed, variant: undefined }
  const base = trimmed.slice(0, hash).trim()
  const variant = trimmed.slice(hash + 1).trim()
  return { base, variant: variant.length > 0 ? variant : undefined }
}

/** 计算单个模型在当前白名单中的选中状态（未选 / 部分思考强度 / 全部思考强度）。 */
export function getModelSelectionState(
  selected: readonly string[],
  ref: string,
  variants?: readonly string[],
): ModelSelectionState {
  const targetLower = ref.trim().toLowerCase()
  const targetParts = splitModelVariant(ref)
  const hasVariants = variants !== undefined && variants.length > 0
  let hasBase = false
  const selectedVariantLowers = new Set<string>()

  for (const raw of selected) {
    const trimmedLower = raw.trim().toLowerCase()
    if (!hasVariants && targetParts.variant !== undefined) {
      const { base, variant } = splitModelVariant(raw)
      if (trimmedLower === targetLower || (variant === undefined && base.toLowerCase() === targetParts.base.toLowerCase())) {
        hasBase = true
        break
      }
      continue
    }
    const { base, variant } = splitModelVariant(raw)
    if (base.toLowerCase() !== targetLower) continue
    if (variant === undefined) {
      hasBase = true
      break
    }
    selectedVariantLowers.add(variant.toLowerCase())
  }

  if (!hasVariants) {
    return { status: hasBase ? "all" : "none", selectedVariants: [] }
  }
  if (hasBase) {
    return { status: "all", selectedVariants: [...variants] }
  }
  const matched = variants.filter((v) => selectedVariantLowers.has(v.toLowerCase()))
  if (matched.length === 0) return { status: "none", selectedVariants: [] }
  if (matched.length === variants.length) return { status: "all", selectedVariants: matched }
  return { status: "partial", selectedVariants: matched }
}

/**
 * 输入：已保存白名单与当前可用模型信息列表。
 * 输出：保留仍可用条目后的 effective 与被剔除的 pruned 列表。
 * 预期：与子代理模型守卫运行时共用同一套基础引用匹配；可用列表为空时原样返回，避免误删。
 */
export function pruneUnavailableSelectedModels(
  selected: readonly string[],
  availableModels: readonly AvailableModelInfo[],
): {
  readonly effective: readonly string[]
  readonly pruned: readonly string[]
} {
  const baseSet = buildAvailableBaseSet(availableModels.map((model) => `${model.providerID}/${model.id}`))
  return pruneAllowedModelsByBaseSet(selected, baseSet)
}

/**
 * 输入：当前可用模型列表 + 已保存的白名单模型。
 * 输出：合并去重后的多选列表；初始已选模型（含仅选了部分 `#variant` 的模型及已下架条目）置顶。
 */
export function buildSubagentModelPickerItems(
  availableModels: readonly AvailableModelInfo[],
  selected: readonly string[],
  unavailableLabel: string,
): readonly SubagentModelPickerItem[] {
  const initialBaseLowers = new Set<string>()
  for (const raw of selected) {
    const { base } = splitModelVariant(raw)
    if (base.length > 0) initialBaseLowers.add(base.toLowerCase())
  }

  const selectedItems: SubagentModelPickerItem[] = []
  const unselectedItems: SubagentModelPickerItem[] = []
  const seenBase = new Set<string>()
  const knownVariantsByBase = new Map<string, ReadonlySet<string>>()

  for (const model of availableModels) {
    const ref = `${model.providerID}/${model.id}`
    const lower = ref.toLowerCase()
    if (seenBase.has(lower)) continue
    seenBase.add(lower)
    const detail = model.name.length > 0 && model.name !== model.id ? model.name : ""
    const variants = model.variants !== undefined && model.variants.length > 0 ? [...model.variants] : undefined
    if (variants !== undefined) {
      knownVariantsByBase.set(lower, new Set(variants.map((v) => v.toLowerCase())))
    }
    const item: SubagentModelPickerItem =
      variants !== undefined ? { ref, detail, variants } : { ref, detail }
    if (initialBaseLowers.has(lower)) selectedItems.push(item)
    else unselectedItems.push(item)
  }

  const seenExact = new Set<string>(seenBase)
  for (const raw of selected) {
    const trimmed = raw.trim()
    if (trimmed.length === 0) continue
    const lower = trimmed.toLowerCase()
    if (seenExact.has(lower)) continue
    const { base, variant } = splitModelVariant(trimmed)
    const baseLower = base.toLowerCase()
    if (variant === undefined && seenBase.has(baseLower)) continue
    if (variant !== undefined && knownVariantsByBase.get(baseLower)?.has(variant.toLowerCase()) === true) {
      // 该 `#variant` 已归属到上方对应模型的思考强度子项，无需重复列为独立条目
      continue
    }
    seenExact.add(lower)
    const baseAvailable = seenBase.has(baseLower)
    selectedItems.push(
      baseAvailable
        ? { ref: trimmed, detail: "" }
        : { ref: trimmed, detail: unavailableLabel, unavailable: true },
    )
  }

  return [...selectedItems, ...unselectedItems]
}

function removeModelEntries(current: readonly string[], ref: string, includeVariants: boolean): string[] {
  const targetLower = ref.trim().toLowerCase()
  return current.filter((item) => {
    const lower = item.trim().toLowerCase()
    if (lower === targetLower) return false
    const { base, variant } = splitModelVariant(item)
    if (base.toLowerCase() === targetLower && (variant === undefined || includeVariants)) return false
    return true
  })
}

/**
 * 输入：当前已选集合 + 目标模型引用（可选变体列表）。
 * 输出：切换后的新集合。若当前未全选（未选或部分选），则默认全选该模型（存入 `provider/model`）；
 *       若当前已全选，则取消该模型及其全部思考强度。
 */
export function toggleSelectedModel(
  current: readonly string[],
  ref: string,
  variants?: readonly string[],
): readonly string[] {
  const hasVariants = variants !== undefined && variants.length > 0
  const state = getModelSelectionState(current, ref, variants)
  let cleaned = removeModelEntries(current, ref, hasVariants)
  if (state.status === "all") {
    if (!hasVariants) {
      const { base, variant } = splitModelVariant(ref)
      if (variant !== undefined) cleaned = removeModelEntries(cleaned, base, false)
    }
    return cleaned
  }
  return [...cleaned, ref]
}

/**
 * 输入：当前已选集合、基础模型引用、目标思考强度与该模型全部可用思考强度。
 * 输出：切换该思考强度后的规范化白名单：
 *   - 全选后自动合并回 `provider/model`（默认全选规范形式）；
 *   - 从 `provider/model` 取消某一项时自动拆解为其余 `provider/model#variant`；
 *   - 全部取消时移除该模型。
 */
export function toggleModelVariant(
  current: readonly string[],
  baseRef: string,
  variant: string,
  allVariants: readonly string[],
): readonly string[] {
  if (allVariants.length === 0) return current
  const state = getModelSelectionState(current, baseRef, allVariants)
  const activeLowers = new Set(state.selectedVariants.map((v) => v.toLowerCase()))
  const targetLower = variant.toLowerCase()
  if (activeLowers.has(targetLower)) activeLowers.delete(targetLower)
  else activeLowers.add(targetLower)

  const baseLower = baseRef.toLowerCase()
  const knownSet = new Set(allVariants.map((v) => v.toLowerCase()))
  const rest = current.filter((item) => {
    const { base, variant: v } = splitModelVariant(item)
    if (base.toLowerCase() !== baseLower) return true
    if (v === undefined) return false
    return !knownSet.has(v.toLowerCase())
  })

  const nextSelected = allVariants.filter((v) => activeLowers.has(v.toLowerCase()))
  if (nextSelected.length === 0) return rest
  if (nextSelected.length === allVariants.length) return [...rest, baseRef]
  return [...rest, ...nextSelected.map((v) => `${baseRef}#${v}`)]
}

/**
 * 输入：当前已选集合 + 当前筛选命中的模型列表（支持直接传 `string[]` 保持向后兼容）。
 * 输出：若筛选结果已全部全选则全部取消，否则全部全选（带思考强度的模型默认全选所有强度）。
 */
export function toggleFilteredModels(
  current: readonly string[],
  filtered: readonly (string | SubagentModelPickerItem)[],
): readonly string[] {
  if (filtered.length === 0) return current
  const items: readonly SubagentModelPickerItem[] = filtered.map((entry) =>
    typeof entry === "string" ? { ref: entry, detail: "" } : entry,
  )
  const allChecked = items.every(
    (item) => getModelSelectionState(current, item.ref, item.variants).status === "all",
  )
  let next: readonly string[] = [...current]
  if (allChecked) {
    for (const item of items) {
      next = removeModelEntries(next, item.ref, item.variants !== undefined && item.variants.length > 0)
    }
    return next
  }
  for (const item of items) {
    const state = getModelSelectionState(next, item.ref, item.variants)
    if (state.status !== "all") {
      next = [...removeModelEntries(next, item.ref, item.variants !== undefined && item.variants.length > 0), item.ref]
    }
  }
  return next
}

/**
 * 输入：当前已选集合 + 当前筛选命中的模型列表。
 * 输出：反选后的白名单（未选 ↔ 全选；若某模型当前处于部分思考强度选中状态，则反选其思考强度）。
 */
export function invertFilteredModels(
  current: readonly string[],
  filteredItems: readonly SubagentModelPickerItem[],
): readonly string[] {
  if (filteredItems.length === 0) return current
  const initialStates = filteredItems.map((item) => getModelSelectionState(current, item.ref, item.variants))
  let next: readonly string[] = [...current]
  for (let i = 0; i < filteredItems.length; i += 1) {
    const item = filteredItems[i]
    const state = initialStates[i]
    if (item === undefined || state === undefined) continue
    const variants = item.variants
    const hasVariants = variants !== undefined && variants.length > 0
    if (!hasVariants || state.status === "none" || state.status === "all") {
      const cleaned = removeModelEntries(next, item.ref, hasVariants)
      next = state.status === "all" ? cleaned : [...cleaned, item.ref]
      continue
    }
    // 部分选中时反选其思考强度集合
    const prevSet = new Set(state.selectedVariants.map((v) => v.toLowerCase()))
    const inverted = variants.filter((v) => !prevSet.has(v.toLowerCase()))
    const baseLower = item.ref.toLowerCase()
    const knownSet = new Set(variants.map((v) => v.toLowerCase()))
    const rest = next.filter((entry) => {
      const { base, variant: v } = splitModelVariant(entry)
      if (base.toLowerCase() !== baseLower) return true
      if (v === undefined) return false
      return !knownSet.has(v.toLowerCase())
    })
    if (inverted.length === 0) next = rest
    else if (inverted.length === variants.length) next = [...rest, item.ref]
    else next = [...rest, ...inverted.map((v) => `${item.ref}#${v}`)]
  }
  return next
}

/** 计算当前筛选命中的模型列表（支持按模型名、显示名或 `#variant` 搜索，以及「仅看已选」过滤）。 */
export function filterSubagentModelItems(
  allItems: readonly SubagentModelPickerItem[],
  selected: readonly string[],
  query: string,
  onlySelected: boolean,
): readonly SubagentModelPickerItem[] {
  const needle = query.trim().toLowerCase()
  return allItems.filter((item) => {
    if (onlySelected && getModelSelectionState(selected, item.ref, item.variants).status === "none") {
      return false
    }
    if (needle.length === 0) return true
    if (item.ref.toLowerCase().includes(needle) || item.detail.toLowerCase().includes(needle)) {
      return true
    }
    if (item.variants !== undefined) {
      const refLower = item.ref.toLowerCase()
      return item.variants.some((v) => {
        const vLower = v.toLowerCase()
        return vLower.includes(needle) || `#${vLower}`.includes(needle) || `${refLower}#${vLower}`.includes(needle)
      })
    }
    return false
  })
}

/** 将筛选后的模型列表与已展开的思考强度集合拍平为窗口化渲染行列表。 */
export function buildVisiblePickerRows(
  filteredItems: readonly SubagentModelPickerItem[],
  expandedSet: ReadonlySet<string>,
): readonly VisiblePickerRow[] {
  const rows: VisiblePickerRow[] = []
  for (const item of filteredItems) {
    const key = item.ref.toLowerCase()
    rows.push({ kind: "model", key, item })
    if (item.variants !== undefined && item.variants.length > 0 && expandedSet.has(key)) {
      const total = item.variants.length
      for (let i = 0; i < total; i += 1) {
        const variant = item.variants[i]
        if (variant === undefined) continue
        rows.push({
          kind: "variant",
          key: `${key}#${variant.toLowerCase()}`,
          parentRef: item.ref,
          variant,
          allVariants: item.variants,
          isLast: i === total - 1,
        })
      }
    }
  }
  return rows
}
