import { stat } from "node:fs/promises"

import { resolveConfigFiles } from "./config-paths.ts"
import { diffConfig, nearestExistingConfig, readMergedConfig, writeConfigValues } from "./settings-file.ts"
import { normalizeSettings, type Settings } from "./settings.ts"

/** 读取/写入设置需要的上下文。 */
export type SettingsContext = {
  readonly location?: { readonly directory?: string }
}

/** 设置文件很短，短缓存避免 context/tool 热路径反复 stat + 解析。 */
const SETTINGS_CACHE_TTL_MS = 1_000
const SETTINGS_CACHE_MAX = 64

/** 单层文件的 stat 指纹；`known === false` 表示 stat 失败，下次必须重新读盘。 */
type LayerFingerprint = {
  readonly path: string
  readonly known: boolean
  readonly mtimeMs: number | null
  readonly size: number | null
}

type SettingsCacheEntry = {
  readonly value: Settings
  readonly fingerprints: readonly LayerFingerprint[]
  at: number
}

const settingsCache = new Map<string, SettingsCacheEntry>()

/** 输入：路径列表；输出：缓存键。 */
function cacheKey(paths: readonly string[]): string {
  return paths.join("\u0000")
}

/** 输入：单个路径；输出：指纹。预期：ENOENT 视为稳定的「文件不存在」，其它错误标记未知。 */
async function fingerprintOf(path: string): Promise<LayerFingerprint> {
  try {
    const info = await stat(path)
    return { path, known: true, mtimeMs: info.mtimeMs, size: info.size }
  } catch (error) {
    const notFound =
      typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"
    return { path, known: notFound, mtimeMs: null, size: null }
  }
}

/** 输入：层路径；输出：并行 stat 的指纹。预期：层数有限，一次 Promise.all 完成。 */
function fingerprintAll(paths: readonly string[]): Promise<LayerFingerprint[]> {
  return Promise.all(paths.map(fingerprintOf))
}

/** 输入：缓存指纹 + 当前指纹；输出：是否完全一致。预期：未知指纹一律视为不一致。 */
function sameFingerprints(
  left: readonly LayerFingerprint[],
  right: readonly LayerFingerprint[],
): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const cached = left[index]
    const current = right[index]
    if (cached === undefined || current === undefined) return false
    if (!cached.known || !current.known) return false
    if (cached.path !== current.path || cached.mtimeMs !== current.mtimeMs || cached.size !== current.size) {
      return false
    }
  }
  return true
}

/** 输入：缓存键 + 条目；输出：无。预期：刷新 LRU 顺序并维持容量上限。 */
function setCacheEntry(key: string, entry: SettingsCacheEntry): void {
  settingsCache.delete(key)
  settingsCache.set(key, entry)
  while (settingsCache.size > SETTINGS_CACHE_MAX) {
    const oldest = settingsCache.keys().next().value
    if (oldest === undefined) break
    settingsCache.delete(oldest)
  }
}

/** 输入：无；输出：无；预期：测试或显式刷新时清空短缓存。 */
export function clearSettingsCache(): void {
  settingsCache.clear()
}

/** 输入：层路径 + 缓存键；输出：设置。预期：先取指纹再读文件，避免把新指纹配旧解析结果。 */
async function readAndCache(paths: readonly string[], key: string): Promise<Settings> {
  const fingerprints = await fingerprintAll(paths)
  const merged = await readMergedConfig(paths)
  const value = normalizeSettings(merged.values)
  setCacheEntry(key, { value, fingerprints, at: Date.now() })
  return value
}

/** 输入：上下文 + 可选层 + 是否强制校验指纹；输出：设置。 */
async function loadSettingsInternal(
  ctx: SettingsContext,
  layers: readonly string[] | undefined,
  validateFingerprint: boolean,
): Promise<Settings> {
  const paths = resolveConfigFiles(ctx.location?.directory ?? process.cwd(), layers)
  const key = cacheKey(paths)
  const hit = settingsCache.get(key)
  if (hit !== undefined) {
    // 普通热路径先吃短 TTL；prompt 边界等场景直接校验指纹，外部改了文件立刻重读。
    if (!validateFingerprint && Date.now() - hit.at < SETTINGS_CACHE_TTL_MS) return hit.value
    const current = await fingerprintAll(paths)
    if (sameFingerprints(hit.fingerprints, current)) {
      hit.at = Date.now()
      return hit.value
    }
  }
  return readAndCache(paths, key)
}

/**
 * 输入：插件上下文 + 可选层路径。
 * 输出：JSONC 合并后的设置。
 * 预期：默认值 < 全局 < 远项目 < 近项目；坏层跳过；不读 storage。
 *       短 TTL 内直接复用；TTL 过期后并行 stat 指纹，未变化时零 readFile/JSONC 解析。
 */
export async function loadSettings(ctx: SettingsContext, layers?: readonly string[]): Promise<Settings> {
  return loadSettingsInternal(ctx, layers, false)
}

/**
 * 输入：插件上下文 + 可选层路径。
 * 输出：与磁盘一致的设置。
 * 预期：跳过 TTL，直接并行 stat 全部层；指纹一致时返回缓存对象、不读文件不解析，
 *       外部编辑（mtimeMs 或 size 变化）会立即触发重新读取。
 */
export async function loadSettingsFresh(
  ctx: SettingsContext,
  layers?: readonly string[],
): Promise<Settings> {
  return loadSettingsInternal(ctx, layers, true)
}

/**
 * 输入：插件上下文 + 完整设置 + 可选层路径。
 * 输出：实际写入的目标文件路径（无变更返回 undefined）；失败抛错。
 * 预期：只写变化键；优先最近已存在的项目文件，否则全局。
 */
export async function saveSettings(
  ctx: SettingsContext,
  settings: Settings,
  layers?: readonly string[],
): Promise<string | undefined> {
  const paths = resolveConfigFiles(ctx.location?.directory ?? process.cwd(), layers)
  const target = await nearestExistingConfig(paths)
  if (target === undefined) throw new Error("no plugin config path")
  const merged = await readMergedConfig(paths)
  const normalized = normalizeSettings(settings)
  const patch = diffConfig(merged.values, { ...normalized })
  if (patch === undefined) return target
  const result = await writeConfigValues(target, patch)
  if (!result.ok) throw new Error(result.error)
  settingsCache.delete(cacheKey(paths))
  return target
}
