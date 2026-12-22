import { existsSync, statSync, watch, type FSWatcher } from "node:fs"
import { stat } from "node:fs/promises"
import { basename, dirname, resolve } from "node:path"

import { unrefTimer } from "./timer.ts"

/** 默认文件变更防抖时间（毫秒）。 */
const DEFAULT_DEBOUNCE_MS = 100

/** 忽略本进程自身写入的有效期（毫秒）。 */
const SELF_SAVED_TTL_MS = 1000

/** 目录监听实现签名（默认 node:fs.watch；允许单测注入确定性替身）。 */
type DirWatchFn = (
  dir: string,
  options: { persistent: boolean },
  listener: (eventType: string, filename: string | null) => void,
) => FSWatcher

/** 配置文件监听器选项。 */
type SettingsWatcherOptions = {
  /** 要监听的配置文件绝对路径列表。 */
  readonly files: readonly string[]
  /** 配置文件发生改变（非本进程写入）时的回调。 */
  readonly onChange: (changedPath: string) => void | Promise<void>
  /** 防抖等待毫秒数；默认 100ms。 */
  readonly debounceMs?: number
  /** 可选目录监听实现（默认 node:fs.watch；仅用于确定性单测注入）。 */
  readonly watchDir?: DirWatchFn
}

/** 配置文件监听器句柄。 */
type SettingsWatcher = {
  /** 标记某个文件刚刚由本进程写入，忽略近期内的变动事件。 */
  readonly markSelfSaved: (filePath: string) => void
  /** 释放所有目录监听器并清理定时器。 */
  readonly dispose: () => void
}

/** 单个配置文件的指纹：修改时间 + 大小；文件不存在时为 null 喵。 */
type FileFingerprint = {
  readonly mtimeMs: number
  readonly size: number
}

/**
 * 输入：文件路径；输出：指纹或 null。
 * 预期：stat 失败一律归为 null，绝不抛错喵。
 */
export async function statFingerprint(
  filePath: string,
  onError?: (error: unknown) => void,
): Promise<FileFingerprint | null> {
  try {
    const info = await stat(filePath)
    return { mtimeMs: info.mtimeMs, size: info.size }
  } catch (error) {
    onError?.(error)
    return null
  }
}

/**
 * 输入：两个指纹；输出：是否完全相同。
 * 预期：null 只与 null 相等喵。
 */
function fingerprintsEqual(
  a: FileFingerprint | null,
  b: FileFingerprint | null,
): boolean {
  if (a === null || b === null) return a === b
  return a.mtimeMs === b.mtimeMs && a.size === b.size
}

/**
 * 输入：目标文件映射（全路径 -> 文件名）、watch 回调给出的 filename，以及可选的被监听目录。
 * 输出：命中的目标全路径；未命中返回 undefined。
 * 预期：优先按 watchDir 精确匹配（防止全局与项目配置同名时错配）；filename 为空时不臆测命中喵。
 */
export function matchTargetFile(
  targetFiles: ReadonlyMap<string, string>,
  filename: string | null | undefined,
  watchDir?: string,
): string | undefined {
  if (typeof filename !== "string" || filename.length === 0) return undefined
  const wanted = filename.toLowerCase()
  const wantedDir = watchDir === undefined ? undefined : resolve(watchDir).toLowerCase()
  let fallback: string | undefined
  for (const [fullPath, name] of targetFiles.entries()) {
    if (name.toLowerCase() !== wanted) continue
    if (wantedDir !== undefined && dirname(fullPath).toLowerCase() === wantedDir) return fullPath
    fallback ??= fullPath
  }
  return fallback
}

/**
 * 输入：目标路径列表与已保存的指纹表（会被更新）。
 * 输出：第一个指纹发生变化的目标路径；全部未变时返回 undefined。
 * 预期：无基线时建立基线并视为变化；基线存在且指纹未变时绝不误报喵。
 */
export async function pickChangedTargetFile(
  paths: readonly string[],
  fingerprints: Map<string, FileFingerprint | null>,
): Promise<string | undefined> {
  for (const filePath of paths) {
    const current = await statFingerprint(filePath)
    const previous = fingerprints.get(filePath)
    fingerprints.set(filePath, current)
    if (previous === undefined) return filePath
    if (!fingerprintsEqual(previous, current)) return filePath
  }
  return undefined
}

/**
 * 输入：自身保存时间表、当前时间与有效期。
 * 输出：无；预期：就地删除所有已过期条目，让表保持有界喵。
 */
export function pruneExpiredSelfSaved(
  selfSavedAt: Map<string, number>,
  nowMs: number,
  ttlMs: number = SELF_SAVED_TTL_MS,
): void {
  for (const [filePath, savedAt] of selfSavedAt) {
    if (nowMs < savedAt || nowMs - savedAt >= ttlMs) selfSavedAt.delete(filePath)
  }
}

/**
 * 输入：FSWatcher 与可选的错误回调。
 * 输出：无；预期：error 事件被安全吞掉，回调异常也不外泄喵。
 */
export function attachWatcherErrorHandler(
  watcher: FSWatcher,
  onError?: () => void,
): void {
  try {
    watcher.on("error", () => {
      try {
        onError?.()
      } catch {
        // 错误回调自身异常一律吞掉，避免拖垮事件处理器喵。
      }
    })
  } catch {
    // watcher 不支持 on 时静默忽略喵。
  }
}

function nearestExistingDir(dir: string): string | undefined {
  let current = resolve(dir)
  for (;;) {
    if (existsSync(current)) return current
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

/**
 * 监听一组配置文件所在目录的变动。
 *
 * 输入：目标文件路径、变动回调、可选防抖时间。
 * 输出：带有 markSelfSaved 与 dispose 的监听句柄。
 * 预期：
 *   1. 提取所有目标文件的 dirname 去重，在存在的目录（或最近的已存在父目录）上挂载 fs.watch。
 *   2. filename 是字符串时只认 basename 命中；无关文件（`.opencode/` 里其他文件）直接忽略。
 *   3. filename 为 null 时用异步 stat 的 (mtimeMs, size) 指纹核对，未变化绝不触发回调。
 *   4. 过滤本进程 markSelfSaved 的事件，避免自回环；过期标记定期修剪保持有界。
 */
export function watchConfigFiles(options: SettingsWatcherOptions): SettingsWatcher {
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS
  const watchDirectory: DirWatchFn =
    options.watchDir ?? ((dir, opts, listener) => watch(dir, opts, listener))
  const targetFiles = new Map<string, string>() // resolved path -> basename
  const watchedDirs = new Set<string>()
  const missingDirs = new Set<string>()
  const selfSavedAt = new Map<string, number>()
  const fingerprints = new Map<string, FileFingerprint | null>()

  for (const file of options.files) {
    const fullPath = resolve(file)
    const name = basename(fullPath)
    const dir = dirname(fullPath)
    targetFiles.set(fullPath, name)
    if (!existsSync(dir)) missingDirs.add(dir)
    try {
      const info = statSync(fullPath)
      fingerprints.set(fullPath, { mtimeMs: info.mtimeMs, size: info.size })
    } catch {
      fingerprints.set(fullPath, null)
    }
  }

  const watchers: FSWatcher[] = []
  let timer: NodeJS.Timeout | undefined
  const pendingFiles = new Set<string>()
  let disposed = false
  const isDisposed = (): boolean => disposed

  const closeQuietly = (watcher: FSWatcher): void => {
    try {
      watcher.close()
    } catch {
      // 已关闭则忽略喵。
    }
  }

  const triggerChange = (): void => {
    timer = undefined
    if (pendingFiles.size === 0 || isDisposed()) return
    const files = [...pendingFiles]
    pendingFiles.clear()
    for (const file of files) {
      void Promise.resolve(options.onChange(file)).catch(() => undefined)
    }
  }

  const scheduleChange = (filePath: string): void => {
    pendingFiles.add(filePath)
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(triggerChange, debounceMs)
    unrefTimer(timer)
  }

  const isSelfSaved = (filePath: string): boolean => {
    const lastSaved = selfSavedAt.get(filePath)
    if (lastSaved === undefined) return false
    const age = Date.now() - lastSaved
    return age >= 0 && age < SELF_SAVED_TTL_MS
  }

  const attachDirWatcher = (dir: string): void => {
    if (isDisposed() || watchedDirs.has(dir)) return
    watchedDirs.add(dir)
    try {
      const watcher = watchDirectory(dir, { persistent: false }, (_eventType, filename) => {
        void handleFilename(dir, filename).catch(() => undefined)
      })
      attachWatcherErrorHandler(watcher, () => {
        const index = watchers.indexOf(watcher)
        if (index >= 0) watchers.splice(index, 1)
        watchedDirs.delete(dir)
        closeQuietly(watcher)
        for (const fullPath of targetFiles.keys()) {
          const targetDir = dirname(fullPath)
          if (!existsSync(targetDir)) missingDirs.add(targetDir)
        }
        if (!isDisposed() && missingDirs.size > 0) reattachMissingDirs()
      })
      watchers.push(watcher)
    } catch {
      watchedDirs.delete(dir)
    }
  }

  const reattachMissingDirs = (): string[] => {
    if (missingDirs.size === 0) return []
    const newlyReady: string[] = []
    for (const dir of [...missingDirs]) {
      const existing = nearestExistingDir(dir)
      if (existing !== undefined) attachDirWatcher(existing)
      if (existsSync(dir)) {
        missingDirs.delete(dir)
        for (const fullPath of targetFiles.keys()) {
          if (dirname(fullPath) === dir) newlyReady.push(fullPath)
        }
      }
    }
    return newlyReady
  }

  const handleFilename = async (
    watchDir: string,
    filename: string | null | undefined,
  ): Promise<void> => {
    pruneExpiredSelfSaved(selfSavedAt, Date.now())
    if (isDisposed()) return
    const newlyReady = reattachMissingDirs()
    if (newlyReady.length > 0) {
      for (const filePath of newlyReady) {
        const current = await statFingerprint(filePath)
        const previous = fingerprints.get(filePath)
        fingerprints.set(filePath, current)
        if ((previous === undefined || !fingerprintsEqual(previous, current)) && !isDisposed() && !isSelfSaved(filePath)) {
          scheduleChange(filePath)
        }
      }
    }

    let matchedPath: string | undefined
    if (typeof filename === "string" && filename.length > 0) {
      const wanted = filename.toLowerCase()
      const wantedDir = resolve(watchDir).toLowerCase()
      let preferred: string | undefined
      const others: string[] = []
      for (const [fullPath, name] of targetFiles.entries()) {
        if (name.toLowerCase() !== wanted) continue
        if (preferred === undefined && dirname(fullPath).toLowerCase() === wantedDir) {
          preferred = fullPath
        } else {
          others.push(fullPath)
        }
      }
      // 严格限定回退范围：无关文件写入只回退到“忽略”，绝不猜测某个目标文件变了喵。
      if (preferred === undefined && others.length === 0) return
      // 优先检查本目录命中的候选，再核对全部同名层指纹，防全局与项目同名配置互相遮挡喵。
      const ordered = preferred === undefined ? others : [preferred, ...others]
      matchedPath = await pickChangedTargetFile(ordered, fingerprints)
    } else {
      // 只有 filename == null（系统没有给出文件名）时才做全目标指纹回退核对喵。
      matchedPath = await pickChangedTargetFile([...targetFiles.keys()], fingerprints)
    }

    if (matchedPath === undefined || isDisposed() || isSelfSaved(matchedPath)) return
    scheduleChange(matchedPath)
  }

  for (const fullPath of targetFiles.keys()) {
    const existing = nearestExistingDir(dirname(fullPath))
    if (existing !== undefined) attachDirWatcher(existing)
  }

  return {
    markSelfSaved: (filePath: string) => {
      pruneExpiredSelfSaved(selfSavedAt, Date.now())
      selfSavedAt.set(resolve(filePath), Date.now())
    },
    dispose: () => {
      disposed = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      pendingFiles.clear()
      for (const watcher of watchers) closeQuietly(watcher)
      watchers.length = 0
      watchedDirs.clear()
      missingDirs.clear()
      selfSavedAt.clear()
      fingerprints.clear()
    },
  }
}
