import { EventEmitter } from "node:events"
import type { FSWatcher } from "node:fs"
import { resolve } from "node:path"

type FakeListener = (eventType: string, filename: string | null) => void

export type FakeDirWatchHarness = {
  readonly watchDir: (
    dir: string,
    options: { persistent: boolean },
    listener: FakeListener,
  ) => FSWatcher
  readonly emit: (dir: string, filename: string | null, eventType?: string) => void
  readonly watchedDirs: () => string[]
}

/**
 * 确定性的内存目录监听器替身，仅替代 node:fs.watch 事件派发；
 * 磁盘读写、stat 指纹、目录重挂、防抖与自写入过滤全部走真实代码路径。
 */
export function createFakeDirWatch(): FakeDirWatchHarness {
  const listeners = new Map<string, Set<FakeListener>>()

  return {
    watchDir: (dir, _options, listener) => {
      const key = resolve(dir)
      let set = listeners.get(key)
      if (set === undefined) {
        set = new Set()
        listeners.set(key, set)
      }
      set.add(listener)

      const emitter = new EventEmitter()
      const watcher = Object.assign(emitter, {
        close: () => {
          set.delete(listener)
          if (set.size === 0) listeners.delete(key)
        },
        ref: () => watcher,
        unref: () => watcher,
      }) as unknown as FSWatcher
      return watcher
    },
    emit: (dir, filename, eventType = "change") => {
      const set = listeners.get(resolve(dir))
      if (set === undefined) return
      for (const listener of [...set]) {
        listener(eventType, filename)
      }
    },
    watchedDirs: () => [...listeners.keys()],
  }
}
