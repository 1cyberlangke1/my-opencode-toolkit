import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import { registerToolkitRpc } from "../src/rpc-handlers.ts"
import { CONFIG_FILE } from "../src/shared/config-paths.ts"
import { clearSettingsCache, loadSettings, saveSettings } from "../src/shared/settings-store.ts"
import { watchConfigFiles } from "../src/shared/settings-watcher.ts"
import { DEFAULT_SETTINGS, normalizeSettings } from "../src/shared/settings.ts"
import { createFakeDirWatch } from "./helpers/fake-dir-watcher.ts"

const tempDirs: string[] = []

afterEach(() => {
  clearSettingsCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe("Round-3 regressions (RED -> GREEN)", () => {
  it("#2 saveSettings with explicit layers invalidates default loadSettings cache", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tk-r3-cache-"))
    tempDirs.push(directory)
    const opencode = join(directory, ".opencode")
    mkdirSync(opencode, { recursive: true })
    const path = join(opencode, CONFIG_FILE)
    writeFileSync(path, '{ "lang": "zh" }\n', "utf8")
    const ctx = { location: { directory } }

    // Populate default cache key (without explicit layers)
    expect((await loadSettings(ctx)).lang).toBe("zh")

    // Save via explicit layers array containing the same file
    await saveSettings(ctx, normalizeSettings({ ...DEFAULT_SETTINGS, lang: "en" }), [path])

    // Default loadSettings(ctx) must observe the updated value immediately (no stale cache)
    expect((await loadSettings(ctx)).lang).toBe("en")
  })

  it("#4 session.deleted in src/index.ts calls traceRecorder.forget(sessionID)", () => {
    const indexSrc = readFileSync(join(process.cwd(), "src/index.ts"), "utf8")
    const deletedBlock = /if \(event\.type === "session\.deleted"\) \{[\s\S]*?\n\s*\}/.exec(indexSrc)?.[0] ?? ""
    expect(deletedBlock).toContain("traceRecorder.forget(sessionID)")
  })

  it("#5 providerDelete rejects prototype-pollution keys (__proto__, constructor, prototype)", async () => {
    let capturedHandlers: Record<string, (input: unknown) => Promise<{ ok: boolean; error?: string }>> | undefined
    const deleteProvider = vi.fn(() => Promise.resolve({ ok: true }))
    const noop = () => Promise.resolve(undefined)
    const ctx = {
      location: { directory: "/tmp" },
      provider: { reload: noop },
      rpc: {
        register: (_rpc: unknown, handlers: typeof capturedHandlers) => {
          capturedHandlers = handlers
          return Promise.resolve({ events: { emit: noop } })
        },
      },
      model: { list: () => Promise.resolve([]), reload: noop },
    }
    await registerToolkitRpc({
      ctx: ctx as never,
      traceRecorder: { get: () => undefined, recordContext: () => undefined, forget: () => undefined, dispose: () => undefined } as never,
      scheduling: { jobs: { listJobs: () => [] }, listLoops: () => [], refreshCommands: noop } as never,
      stats: { readSession: noop } as never,
      subagents: { list: () => Promise.resolve([]) } as never,
      providerService: {
        getProviders: () => Promise.resolve({ ok: true, providers: [] }),
        saveProvider: () => Promise.resolve({ ok: true }),
        deleteProvider,
        fetchAndMatchModels: () => Promise.resolve({ ok: true, models: [] }),
        rematchModel: (id: string) =>
          Promise.resolve({ id, name: id, matched: false, limit: { context: 1, output: 1 }, capabilities: { tools: false, input: [], output: [] } }),
      } as never,
      onSettingsSaved: noop,
      onPruneProgress: () => undefined,
      getSessionPruneNextAt: () => undefined,
    })

    const providerDelete = capturedHandlers?.["providerDelete"]
    expect(providerDelete).toBeDefined()
    for (const bad of ["__proto__", "constructor", "prototype"]) {
      const res = await providerDelete?.({ providerID: bad })
      expect(res?.ok).toBe(false)
      expect(deleteProvider).not.toHaveBeenCalled()
    }
  })

  it("#6 watchConfigFiles schedules every changed target file in a newly created missing dir", async () => {
    const root = mkdtempSync(join(tmpdir(), "tk-r3-burst-"))
    tempDirs.push(root)
    const missingDir = join(root, "nested-config")
    const fileA = join(missingDir, "a.json")
    const fileB = join(missingDir, "b.json")
    const changed: string[] = []

    const fakeWatch = createFakeDirWatch()
    const watcher = watchConfigFiles({
      files: [fileA, fileB],
      debounceMs: 30,
      watchDir: fakeWatch.watchDir,
      onChange: (p) => {
        changed.push(p)
      },
    })

    try {
      mkdirSync(missingDir, { recursive: true })
      await Promise.all([
        writeFile(fileA, '{"lang":"en"}\n', "utf8"),
        writeFile(fileB, '{"lang":"zh"}\n', "utf8"),
      ])
      fakeWatch.emit(root, "nested-config", "rename")
      await vi.waitFor(
        () => {
          expect(changed).toContain(fileA)
          expect(changed).toContain(fileB)
        },
        { timeout: 2500, interval: 50 },
      )
    } finally {
      watcher.dispose()
    }
  })
})
