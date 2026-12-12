import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

/** 插件配置文件：内容是 JSONC，后缀是 .json。 */
export const CONFIG_FILE = "my-opencode-toolkit.json"

/** 输入：无；输出：OpenCode 全局配置目录。 */
export function globalConfigDirectory(): string {
  const explicit = process.env["OPENCODE_CONFIG_DIR"]
  if (explicit !== undefined && explicit.length > 0) return resolve(explicit)
  const home = process.env["OPENCODE_TEST_HOME"] ?? homedir()
  const xdg = process.env["XDG_CONFIG_HOME"]
  return xdg !== undefined && xdg.length > 0 ? join(xdg, "opencode") : join(home, ".config", "opencode")
}

/** 输入：配置目录；输出：插件配置文件路径。 */
export function configFile(directory: string): string {
  return join(directory, CONFIG_FILE)
}

/** 输入：起始目录；输出：从根到起始目录的 `.opencode` 配置路径（远→近）。 */
export function projectConfigFiles(directory: string): string[] {
  const files: string[] = []
  let current = resolve(directory)
  for (;;) {
    files.push(configFile(join(current, ".opencode")))
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return files.toReversed()
}

/** 输入：项目目录；输出：全局 + 项目层路径（低→高）。 */
export function fallbackConfigFiles(directory: string): string[] {
  return [configFile(globalConfigDirectory()), ...projectConfigFiles(directory)]
}

/** resolveConfigFiles 的进程级缓存上限；实际目录数量通常只有个位数。 */
const RESOLVE_CACHE_MAX = 128

/**
 * 输入：目录 + 全局配置目录；输出：层路径列表。
 * 预期：从项目目录一路向上拼接的项目层路径只和这两个值有关；命中时直接复用，
 *       避免每次 loadSettings 都同步 walk 一遍目录树。
 */
const resolveCache = new Map<string, readonly string[]>()

/** 输入：无；输出：无。预期：测试或显式刷新时清空路径缓存。 */
export function clearConfigPathsCache(): void {
  resolveCache.clear()
}

/**
 * 输入：项目目录 + TUI 传来的层。
 * 输出：实际读取/写入顺序。
 * 预期：显式层原样返回；否则「全局 + 远项目 → 近项目」，按目录 memoize。
 */
export function resolveConfigFiles(directory: string, layers: readonly string[] | undefined): string[] {
  if (layers !== undefined && layers.length > 0) return [...layers]
  const root = resolve(directory)
  // 全局目录受环境变量影响；把它放进 key 里，环境变化时自然换一条缓存。
  const globalDirectory = globalConfigDirectory()
  const key = `${root}\u0000${globalDirectory}`
  const hit = resolveCache.get(key)
  if (hit !== undefined) return [...hit]
  const files = [configFile(globalDirectory), ...projectConfigFiles(root)]
  resolveCache.set(key, files)
  while (resolveCache.size > RESOLVE_CACHE_MAX) {
    const oldest = resolveCache.keys().next().value
    if (oldest === undefined) break
    resolveCache.delete(oldest)
  }
  return [...files]
}
