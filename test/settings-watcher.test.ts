import { mkdtemp, rm, writeFile } from "node:fs/promises"
import type { FSWatcher } from "node:fs"
import { EventEmitter } from "node:events"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test, vi } from "vitest"

import {
  attachWatcherErrorHandler,
  matchTargetFile,
  pickChangedTargetFile,
  pruneExpiredSelfSaved,
  statFingerprint,
  watchConfigFiles,
} from "../src/shared/settings-watcher.ts"
import { createFakeDirWatch, type FakeDirWatchHarness } from "./helpers/fake-dir-watcher.ts"

const cleanup: string[] = []

/** 输入：无；输出：临时工作区目录与其中的配置文件路径。预期：隔离在系统临时目录。 */
async function workspace(): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), "tk-watcher-"))
  cleanup.push(dir)
  const file = join(dir, "my-opencode-toolkit.json")
  await writeFile(file, "{}", "utf8")
  return { dir, file }
}

async function withWatcher(
  files: readonly string[],
  run: (ctx: {
    watcher: ReturnType<typeof watchConfigFiles>
    changed: string[]
    fakeWatch: FakeDirWatchHarness
  }) => Promise<void>,
  debounceMs = 30,
): Promise<void> {
  const changed: string[] = []
  const fakeWatch = createFakeDirWatch()
  const watcher = watchConfigFiles({
    files,
    debounceMs,
    watchDir: fakeWatch.watchDir,
    onChange: (changedPath) => {
      changed.push(changedPath)
    },
  })
  try {
    await run({ watcher, changed, fakeWatch })
  } finally {
    watcher.dispose()
  }
}

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("watchConfigFiles 配置监听器", () => {
  test("外部直接写入目标文件时触发回调（真实 fs.watch 冒烟）", async () => {
    const { file } = await workspace()
    const changed: string[] = []
    const watcher = watchConfigFiles({
      files: [file],
      debounceMs: 50,
      onChange: (changedPath) => {
        changed.push(changedPath)
      },
    })
    try {
      // 给 macOS FSEvents/kqueue 留出初始注册缓冲，并在冷启动丢事件时补写一次以验证真实 fs.watch 链路喵。
      await new Promise((resolve) => setTimeout(resolve, 150))
      let attempt = 0
      await writeFile(file, JSON.stringify({ lang: "en", attempt }), "utf8")
      let lastWriteAt = Date.now()
      await vi.waitFor(async () => {
        if (changed.length === 0 && Date.now() - lastWriteAt >= 600) {
          attempt += 1
          lastWriteAt = Date.now()
          await writeFile(file, JSON.stringify({ lang: "en", attempt }), "utf8")
        }
        expect(changed).toContain(file)
      }, { timeout: 5000, interval: 100 })
    } finally {
      watcher.dispose()
    }
  })

  test("本进程标记自己写入时忽略该事件", async () => {
    const { dir, file } = await workspace()
    await withWatcher([file], async ({ watcher, changed, fakeWatch }) => {
      watcher.markSelfSaved(file)
      await writeFile(file, JSON.stringify({ lang: "zh" }), "utf8")
      fakeWatch.emit(dir, "my-opencode-toolkit.json")
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(changed.length).toBe(0)
    })
  })

  test("同目录无关文件写入被忽略，不触发回调", async () => {
    const { dir, file } = await workspace()
    await withWatcher([file], async ({ changed, fakeWatch }) => {
      // `.opencode/` 里其他文件的写入只会给出无关 filename，必须严格忽略喵。
      await writeFile(join(dir, "other.json"), JSON.stringify({ lang: "en" }), "utf8")
      fakeWatch.emit(dir, "other.json")
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(changed.length).toBe(0)
    })
  })

  test("filename 匹配只认目标 basename（大小写不敏感），null 不臆测命中", async () => {
    const { file } = await workspace()
    const targets = new Map([[file, "my-opencode-toolkit.json"]])

    expect(matchTargetFile(targets, "my-opencode-toolkit.json")).toBe(file)
    expect(matchTargetFile(targets, "MY-OPENCODE-TOOLKIT.JSON")).toBe(file)
    expect(matchTargetFile(targets, "other.json")).toBeUndefined()
    expect(matchTargetFile(targets, null)).toBeUndefined()
    expect(matchTargetFile(targets, undefined)).toBeUndefined()
    expect(matchTargetFile(targets, "")).toBeUndefined()
  })

  test("filename 为 null 时靠指纹核对：未变化不误报，变化只报一次", async () => {
    const { file } = await workspace()
    const fingerprints = new Map<string, Awaited<ReturnType<typeof statFingerprint>>>()
    fingerprints.set(file, await statFingerprint(file))

    // 指纹未变（对应 filename == null 的无关目录变动）绝不触发喵。
    await expect(pickChangedTargetFile([file], fingerprints)).resolves.toBeUndefined()

    await writeFile(file, JSON.stringify({ lang: "en", extra: true }), "utf8")
    await expect(pickChangedTargetFile([file], fingerprints)).resolves.toBe(file)
    // 同一指纹的第二次核对保持安静，挡住重复事件风暴喵。
    await expect(pickChangedTargetFile([file], fingerprints)).resolves.toBeUndefined()
  })

  test("pruneExpiredSelfSaved 只删除过期条目", () => {
    const now = 10_000
    const entries = new Map<string, number>([
      ["old.json", now - 5_000],
      ["fresh.json", now - 100],
    ])

    pruneExpiredSelfSaved(entries, now, 1_000)

    expect([...entries.keys()]).toEqual(["fresh.json"])
  })

  test("watcher error 事件被安全吞掉且回调异常不外泄", () => {
    const emitter = new EventEmitter()
    let calls = 0
    attachWatcherErrorHandler(emitter as unknown as FSWatcher, () => {
      calls += 1
    })

    expect(() => emitter.emit("error", new Error("boom"))).not.toThrow()
    expect(calls).toBe(1)

    const throwing = new EventEmitter()
    attachWatcherErrorHandler(throwing as unknown as FSWatcher, () => {
      throw new Error("callback boom")
    })
    expect(() => throwing.emit("error", new Error("boom"))).not.toThrow()
  })

  test("多目录同名配置文件：修改第二层（项目配置）不会被第一层（全局配置）遮挡", async () => {
    const first = await workspace()
    const second = await workspace()
    const changed: string[] = []
    const fakeWatch = createFakeDirWatch()

    const watcher = watchConfigFiles({
      files: [first.file, second.file],
      debounceMs: 30,
      watchDir: fakeWatch.watchDir,
      onChange: (changedPath) => {
        changed.push(changedPath)
      },
    })

    try {
      await writeFile(second.file, JSON.stringify({ lang: "en", project: true }), "utf8")
      fakeWatch.emit(second.dir, "my-opencode-toolkit.json")
      await vi.waitFor(() => {
        expect(changed).toContain(second.file)
      }, { timeout: 2000, interval: 20 })
    } finally {
      watcher.dispose()
    }
  })

  test("dispose 后不再接收文件变更", async () => {
    const { dir, file } = await workspace()
    let calls = 0
    const fakeWatch = createFakeDirWatch()

    const watcher = watchConfigFiles({
      files: [file],
      debounceMs: 30,
      watchDir: fakeWatch.watchDir,
      onChange: () => {
        calls += 1
      },
    })

    watcher.dispose()
    expect(fakeWatch.watchedDirs()).toHaveLength(0)
    await writeFile(file, JSON.stringify({ lang: "auto" }), "utf8")
    fakeWatch.emit(dir, "my-opencode-toolkit.json")
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(calls).toBe(0)
  })

  test("防抖窗口内两个不同目标文件先后变动时不会丢掉第一个事件", async () => {
    const first = await workspace()
    const second = await workspace()
    const changed: string[] = []
    const fakeWatch = createFakeDirWatch()

    const watcher = watchConfigFiles({
      files: [first.file, second.file],
      debounceMs: 50,
      watchDir: fakeWatch.watchDir,
      onChange: (changedPath) => {
        changed.push(changedPath)
      },
    })

    try {
      await Promise.all([
        writeFile(first.file, JSON.stringify({ lang: "en" }), "utf8"),
        writeFile(second.file, JSON.stringify({ lang: "zh" }), "utf8"),
      ])
      fakeWatch.emit(first.dir, "my-opencode-toolkit.json")
      fakeWatch.emit(second.dir, "my-opencode-toolkit.json")
      await vi.waitFor(() => {
        expect(changed).toContain(first.file)
        expect(changed).toContain(second.file)
      }, { timeout: 2000, interval: 20 })
    } finally {
      watcher.dispose()
    }
  })

  test("多级缺失目录逐级创建后写入目标文件仍能触发回调", async () => {
    const root = await mkdtemp(join(tmpdir(), "tk-watcher-deep-"))
    cleanup.push(root)
    const level1 = join(root, "level1")
    const nestedDir = join(level1, "level2")
    const targetFile = join(nestedDir, "my-opencode-toolkit.json")
    const changed: string[] = []
    const fakeWatch = createFakeDirWatch()

    const watcher = watchConfigFiles({
      files: [targetFile],
      debounceMs: 30,
      watchDir: fakeWatch.watchDir,
      onChange: (changedPath) => {
        changed.push(changedPath)
      },
    })

    try {
      const { mkdir } = await import("node:fs/promises")
      await mkdir(level1)
      fakeWatch.emit(root, "level1", "rename")
      await mkdir(nestedDir)
      await writeFile(targetFile, JSON.stringify({ lang: "en" }), "utf8")
      fakeWatch.emit(level1, "level2", "rename")
      await vi.waitFor(() => {
        expect(changed).toContain(targetFile)
      }, { timeout: 2000, interval: 20 })
    } finally {
      watcher.dispose()
    }
  })

  test("单级缺失目录突发创建并立即写入目标文件不丢失首次事件", async () => {
    const root = await mkdtemp(join(tmpdir(), "tk-watcher-burst-"))
    cleanup.push(root)
    const subDir = join(root, "sub")
    const targetFile = join(subDir, "my-opencode-toolkit.json")
    const changed: string[] = []
    const fakeWatch = createFakeDirWatch()

    const watcher = watchConfigFiles({
      files: [targetFile],
      debounceMs: 30,
      watchDir: fakeWatch.watchDir,
      onChange: (changedPath) => {
        changed.push(changedPath)
      },
    })

    try {
      const { mkdir } = await import("node:fs/promises")
      await mkdir(subDir)
      await writeFile(targetFile, JSON.stringify({ lang: "zh" }), "utf8")
      fakeWatch.emit(root, "sub", "rename")
      await vi.waitFor(() => {
        expect(changed).toContain(targetFile)
      }, { timeout: 2000, interval: 20 })
    } finally {
      watcher.dispose()
    }
  })
})
