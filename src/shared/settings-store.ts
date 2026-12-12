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

const settingsCache = new Map<string, { readonly at: number; readonly value: Settings }>()

/** 输入：路径列表；输出：缓存键。 */
function cacheKey(paths: readonly string[]): string {
  return paths.join("\u0000")
}

/** 输入：无；输出：无；预期：测试或显式刷新时清空短缓存。 */
export function clearSettingsCache(): void {
  settingsCache.clear()
}

/**
 * 输入：插件上下文 + 可选层路径。
 * 输出：JSONC 合并后的设置。
 * 预期：默认值 < 全局 < 远项目 < 近项目；坏层跳过；不读 storage。
 */
export async function loadSettings(ctx: SettingsContext, layers?: readonly string[]): Promise<Settings> {
  const paths = resolveConfigFiles(ctx.location?.directory ?? process.cwd(), layers)
  const key = cacheKey(paths)
  const hit = settingsCache.get(key)
  if (hit !== undefined && Date.now() - hit.at < SETTINGS_CACHE_TTL_MS) return hit.value
  const merged = await readMergedConfig(paths)
  const value = normalizeSettings(merged.values)
  settingsCache.delete(key)
  settingsCache.set(key, { at: Date.now(), value })
  while (settingsCache.size > SETTINGS_CACHE_MAX) {
    const oldest = settingsCache.keys().next().value
    if (oldest === undefined) break
    settingsCache.delete(oldest)
  }
  return value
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
