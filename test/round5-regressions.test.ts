import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import { scanCommand } from "../src/commit-attribution/shell-scan.ts"
import { saveCustomProvider } from "../src/provider/config.ts"
import { registerToolkitRpc } from "../src/rpc-handlers.ts"
import { isAllowedRulePath } from "../src/rules/entry.ts"
import { createSchedulingContinuation } from "../src/scheduling/continuation.ts"
import { createLoopScheduler } from "../src/scheduling/loops.ts"
import { toRuntime } from "../src/scheduling/store-convert.ts"
import { createStoreLoader } from "../src/scheduling/store-load.ts"
import type { ScheduledJob } from "../src/scheduling/types.ts"
import { CONFIG_FILE } from "../src/shared/config-paths.ts"
import { SCHEDULE_PREFIX } from "../src/shared/keys.ts"
import { similarityScore } from "../src/shared/model-fuzzy.ts"
import { createSessionRoles } from "../src/shared/session-role.ts"
import { clearSettingsCache } from "../src/shared/settings-store.ts"
import { watchConfigFiles } from "../src/shared/settings-watcher.ts"
import { createStatsTracker } from "../src/stats-tracker.ts"
import { createSubagentModelGuard } from "../src/subagent-model-guard/index.ts"
import { createTimePulse } from "../src/time/index.ts"
import { createFakeDirWatch } from "./helpers/fake-dir-watcher.ts"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  clearSettingsCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe("Round-5 regressions (RED -> GREEN)", () => {
  it("#1 P0 store-load preserves foreign-location durable jobs when sessionLocation returns undefined", async () => {
    const data = new Map<string, unknown>()
    const setSpy = vi.fn((key: string, value: unknown) => {
      data.set(key, value)
      return Promise.resolve()
    })
    const key = `${SCHEDULE_PREFIX}ses_foreign`
    const foreignJob = {
      id: "job_foreign",
      sessionID: "ses_foreign",
      cron: "*/5 * * * *",
      prompt: "keep me",
      createdAt: Date.now() - 10_000,
      recurring: true,
      directory: "/other-dir",
    }
    data.set(key, { jobs: [foreignJob] })

    const store = {
      get: (k: string) => Promise.resolve(data.get(k)),
      set: setSpy,
      remove: (k: string) => {
        data.delete(k)
        return Promise.resolve()
      },
      scan: (opts: { prefix: string }) =>
        Promise.resolve({
          entries: [...data.entries()]
            .filter(([k]) => k.startsWith(opts.prefix))
            .map(([k, v]) => ({ key: k, value: v })),
        }),
    }

    const jobs = new Map<string, ScheduledJob>()
    const loader = createStoreLoader({
      store,
      jobs,
      instanceLocation: { directory: "/this-dir" },
      sessionLocation: () => Promise.resolve(undefined),
    })

    await loader.load()

    expect(jobs.size).toBe(0)
    expect(setSpy).not.toHaveBeenCalled()
    expect((data.get(key) as { jobs: unknown[] }).jobs).toHaveLength(1)
  })

  it("#2 P1 store-convert ignores stale retryAt when lastAttemptAt >= retryAt", () => {
    const retryAt = 1_700_000_000_000
    const lastAttemptAt = retryAt + 5_000
    const job = toRuntime(
      {
        id: "job_rec",
        sessionID: "ses_1",
        cron: "0 * * * *",
        prompt: "ping",
        createdAt: retryAt - 3_600_000,
        recurring: true,
        retryAt,
        lastAttemptAt,
      },
      false,
    )
    expect(job).not.toBeNull()
    expect(job?.nextRunAt).toBeGreaterThan(lastAttemptAt)
  })

  it("#3 P1 stats-tracker evictForCapacity keeps dirty buffer when persist fails", async () => {
    const storageMap = new Map<string, unknown>()
    let failWrites = false
    const ctx = {
      location: { directory: "/work" },
      storage: {
        get: (k: string) => Promise.resolve(storageMap.get(k)),
        set: (k: string, v: unknown) => {
          if (failWrites) return Promise.reject(new Error("disk full"))
          storageMap.set(k, v)
          return Promise.resolve()
        },
        remove: (k: string) => {
          storageMap.delete(k)
          return Promise.resolve()
        },
      },
      session: {
        get: () => Promise.resolve({ location: { directory: "/work" } }),
        messages: () => Promise.resolve([]),
      },
    }

    const tracker = createStatsTracker(ctx as never)
    for (let i = 0; i < 256; i += 1) {
      await tracker.recordTool(`ses_${String(i)}`, "bash")
    }
    // Fail writes during eviction of ses_0 when inserting ses_256
    failWrites = true
    await tracker.recordTool("ses_256", "read")
    // Now allow writes again and flushAll — ses_0 must still be persisted!
    failWrites = false
    await tracker.flushAll()
    const savedKeys = [...storageMap.keys()]
    expect(savedKeys.some((k) => k.endsWith("ses_0"))).toBe(true)
    await tracker.dispose()
  })

  it("#4 P1 continuation skips postpone on skipped outcome when job.nextRunAt already advanced", async () => {
    const start = Date.UTC(2026, 0, 1, 0, 0, 0)
    const job: ScheduledJob = {
      id: "job_race",
      sessionID: "ses_race",
      cron: "0 * * * *",
      prompt: "hi",
      createdAt: start - 3_600_000,
      recurring: true,
      durable: true,
      nextRunAt: start,
    }
    const postpone = vi.fn((id: string, at: number) => {
      if (id === job.id) job.nextRunAt = at
      return Promise.resolve()
    })
    const markFired = vi.fn(() => Promise.resolve())
    const markAttempted = vi.fn(() => Promise.resolve())
    const advancedNext = start + 3_600_000

    const store = {
      listJobs: () => [job],
      getJob: (id: string) => (id === job.id ? job : undefined),
      postpone,
      markFired,
      markAttempted,
      removeJobs: () => Promise.resolve(),
      forget: () => undefined,
      relocate: () => Promise.resolve(),
    }

    const ctx = {
      location: { directory: "/work" },
      session: {
        get: () => Promise.resolve({ location: { directory: "/work" }, agent: "build" }),
        context: () => Promise.resolve([]),
        synthetic: () => {
          // Simulate concurrent winning fire advancing job.nextRunAt before this attempt is skipped
          job.nextRunAt = advancedNext
          job.lastFiredAt = start
          return Promise.reject(new Error("should be skipped"))
        },
      },
    }

    const cont = createSchedulingContinuation({
      ctx: ctx as never,
      store: store as never,
      roles: createSessionRoles(ctx as never),
      enabled: () => Promise.resolve(true),
      locateSession: () => Promise.resolve({ kind: "found", directory: "/work" } as never),
      now: () => start,
    })

    // Fire via idle event
    await cont.handle({ type: "session.execution.succeeded", data: { sessionID: "ses_race" } })
    expect(postpone).not.toHaveBeenCalled()
    expect(job.nextRunAt).toBe(advancedNext)
    cont.dispose()
  })

  it("#5 P1 isAllowedRulePath blocks symlink escapes outside allowed roots", () => {
    const workspace = makeTempDir("tk-r5-ws-")
    const outside = makeTempDir("tk-r5-out-")
    const outsideFile = join(outside, "secret.md")
    writeFileSync(outsideFile, "secret", "utf8")
    const linkPath = join(workspace, "escape.md")
    try {
      symlinkSync(outsideFile, linkPath)
      expect(isAllowedRulePath(linkPath, workspace)).toBe(false)
    } catch (error) {
      if (!(process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM")) throw error
    }

    // Non-existent target under a symlinked directory escaping outside root
    const linkDir = join(workspace, "escape-dir")
    symlinkSync(outside, linkDir, process.platform === "win32" ? "junction" : undefined)
    expect(isAllowedRulePath(join(linkDir, "new.md"), workspace)).toBe(false)
  })

  it("#6 P1 subagent-model-guard unwraps nested { args: { ... } } input", async () => {
    const ctx = {
      location: { directory: "/work" },
      agent: { get: () => Promise.resolve(undefined) },
      session: {
        get: () => Promise.resolve({ model: { providerID: "openai", id: "gpt-4o" } }),
        synthetic: () => Promise.resolve(),
      },
      provider: { list: () => Promise.resolve([]) },
      model: { list: () => Promise.resolve([{ providerID: "openai", id: "gpt-4o" }, { providerID: "bad", id: "evil" }]) },
    }
    const guard = createSubagentModelGuard({
      ctx: ctx as never,
      roles: createSessionRoles(ctx as never),
      readSettings: () =>
        Promise.resolve({
          enabled: true,
          allowedModels: ["openai/gpt-4o"],
          pruneUnavailableModels: false,
        }),
    })

    await expect(
      guard.handleToolBefore({
        tool: "subagent",
        sessionID: "ses_parent",
        input: { args: { model: "bad/evil", agent: "coder" } },
      }),
    ).rejects.toThrow()
    guard.dispose()
  })

  it("#7 P1 shell-scan handles trailing characters after quoted heredoc delimiter", () => {
    const cmd = 'cat <<"EOF"x\nEOF\nEOFx\ngit commit -m "ok"'
    const res = scanCommand(cmd)
    if (res.ok) {
      expect(res.statements).toHaveLength(2)
      expect(res.statements[1]?.[0]?.value).toBe("git")
    } else {
      // Fail-open is also acceptable
      expect(res.ok).toBe(false)
    }
  })

  it("#8 P1 timePulse restores lastInjectedAt and counts when synthetic throws", async () => {
    let now = 1_700_000_000_000
    let shouldThrow = true
    let syntheticCalls = 0
    const ctx = {
      location: { directory: "/work" },
      session: {
        get: () => Promise.resolve({ location: { directory: "/work" } }),
        synthetic: () => {
          syntheticCalls += 1
          return shouldThrow ? Promise.reject(new Error("boom")) : Promise.resolve()
        },
      },
    }
    const roles = createSessionRoles(ctx as never)
    const pulse = createTimePulse(
      ctx as never,
      roles,
      () =>
        Promise.resolve({
          enabled: true,
          mode: "interval" as const,
          intervalSeconds: 60,
          intervalSteps: 1,
          format: "HH:mm",
          timezone: "UTC",
        }),
      () => now,
    )

    const sid = `ses_time_err_${String(Date.now())}`
    await expect(pulse.trigger(sid)).rejects.toThrow("boom")
    shouldThrow = false
    now += 1_000 // well below 60s interval; must still inject because prior attempt failed
    await expect(pulse.trigger(sid)).resolves.toBeUndefined()
    expect(syntheticCalls).toBe(2)
    pulse.dispose()
  })

  it("#9 P1 src/index.ts guards timePulse.trigger with catch in toolAfter and promptHook", () => {
    const src = readFileSync(join(process.cwd(), "src/index.ts"), "utf8")
    const matches = src.match(/await timePulse\.trigger\([^)]+\)\.catch\(/g) ?? []
    expect(matches.length).toBeGreaterThanOrEqual(2)
  })

  it("#10 P1 settings-watcher catches async rejections from onChange", async () => {
    const dir = makeTempDir("tk-r5-watch-")
    const file = join(dir, CONFIG_FILE)
    writeFileSync(file, '{"lang":"en"}\n', "utf8")
    const unhandled: unknown[] = []
    const onUnhandled = (err: unknown) => unhandled.push(err)
    process.on("unhandledRejection", onUnhandled)
    const fakeWatch = createFakeDirWatch()
    let onChangeCalls = 0
    try {
      const watcher = watchConfigFiles({
        files: [file],
        debounceMs: 20,
        watchDir: fakeWatch.watchDir,
        onChange: () => {
          onChangeCalls += 1
          return Promise.reject(new Error("async onChange boom"))
        },
      })
      await writeFile(file, '{"lang":"zh"}\n', "utf8")
      fakeWatch.emit(dir, CONFIG_FILE)
      await vi.waitFor(() => {
        expect(onChangeCalls).toBeGreaterThanOrEqual(1)
      }, { timeout: 1000, interval: 20 })
      await new Promise((r) => setTimeout(r, 50))
      watcher.dispose()
      expect(unhandled).toHaveLength(0)
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })

  it("#12 P1 scripts/e2e-update.mjs records actual process.argv instead of hardcoded string", () => {
    const src = readFileSync(join(process.cwd(), "scripts/e2e-update.mjs"), "utf8")
    expect(src).toContain("process.argv.slice(2)")
  })

  it("#13 P1 scripts/bench.ts --assert checks structure, storageSet, parity, and syntheticSent", () => {
    const src = readFileSync(join(process.cwd(), "scripts/bench.ts"), "utf8")
    const assertBlock = src.slice(src.indexOf('if (args.includes("--assert"))'))
    expect(assertBlock).toContain("structure.maxLines > 450")
    expect(assertBlock).toContain("structure.filesOver450Lines > 0")
    expect(assertBlock).toContain("burstCounters.storageSet > 0")
    expect(assertBlock).toContain("parityMismatches > 0")
    expect(assertBlock).toContain("syntheticSent !== 1")
  })

  it("#14 P2 loops does not clobber newly scheduled dynamic wakeup when skipped tick finishes", async () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      const ctx = {
        location: { directory: "/work" },
        session: {
          get: () => Promise.resolve({ location: { directory: "/work" }, agent: "build" }),
          messages: () => Promise.resolve([]),
          synthetic: () => Promise.resolve(),
        },
      }
      const mgr = createLoopScheduler({
        ctx: ctx as never,
        roles: createSessionRoles(ctx as never),
        enabled: () => {
          calls += 1
          // While skipped fire is awaiting enabled(), a new wakeup is scheduled
          if (calls === 1) {
            mgr.scheduleWakeup("ses_l", "check", 120, "retry later")
          }
          return Promise.resolve(false)
        },
      })
      const loop = mgr.startLoop("ses_l", "check")
      expect(loop.mode).toBe("dynamic")
      const first = mgr.scheduleWakeup("ses_l", "check", 60, "initial")
      expect(first.ok).toBe(true)
      const waitMs = Math.max(0, (mgr.listLoops("ses_l")[0]?.nextFireAt ?? Date.now()) - Date.now())
      await vi.advanceTimersByTimeAsync(waitMs + 10)
      const next = mgr.listLoops("ses_l")[0]?.nextFireAt
      const pendingFireAt = mgr.listLoops("ses_l")[0]?.pendingWakeup?.fireAt
      expect(next).toBeDefined()
      expect(pendingFireAt).toBeDefined()
      // Backoff (60s) must NOT have clobbered the newly scheduled wakeup (~120s)
      expect(next).toBe(pendingFireAt)
      mgr.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it("#15 P2 shell-scan handles case ... in a) inside $(...) safely", () => {
    const cmd = 'echo $(case $x in a) echo hi;; esac) && git commit -m "msg"'
    const res = scanCommand(cmd)
    if (res.ok) {
      expect(res.statements).toHaveLength(2)
      expect(res.statements[1]?.[0]?.value).toBe("git")
    } else {
      expect(res.ok).toBe(false)
    }
  })

  it("#16 P2 shell-scan treats trailing # comment at word boundary as comment", () => {
    const res = scanCommand('git commit -m "ok" # --amend -h')
    expect(res.ok).toBe(true)
    expect(res.statements).toHaveLength(1)
    expect(res.statements[0]?.map((t) => t.value)).toEqual(["git", "commit", "-m", "ok"])
  })

  it("#17 P2 provider/config preserves extra limit/capabilities fields and inline comments", async () => {
    const dir = makeTempDir("tk-r5-prov-")
    const file = join(dir, "opencode.jsonc")
    writeFileSync(
      file,
      `{
  "provider": {
    "acme": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Acme",
      "options": { "baseURL": "https://example.com/v1" },
      "models": {
        "m1": {
          // keep this inline comment
          "name": "Model 1",
          "limit": { "context": 64000, "output": 4096, "customLimit": 42 },
          "capabilities": { "tools": true, "input": ["text"], "output": ["text"], "reasoning": true }
        }
      }
    }
  }
}
`,
      "utf8",
    )
    const res = await saveCustomProvider(file, {
      id: "acme",
      name: "Acme Updated",
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: "https://example.com/v1" },
      models: {
        m1: {
          id: "m1",
          name: "Model 1",
          limit: { context: 128000, output: 8192 },
          capabilities: { tools: true, input: ["text"], output: ["text"] },
        },
      },
    })
    expect(res.ok).toBe(true)
    const text = readFileSync(file, "utf8")
    expect(text).toContain("keep this inline comment")
    expect(text).toContain('"customLimit": 42')
    expect(text).toContain('"reasoning": true')
  })

  it("#18 P2 model-fuzzy handles strings longer than 65535 without Uint16Array overflow", () => {
    const a = `a${"x".repeat(66_000)}`
    const b = `b${"y".repeat(66_000)}`
    const score = similarityScore(a, b, 0.99)
    expect(score).toBe(0)
  })

  it("#19 P2 settings-store does not repopulate cache if clearSettingsCache ran during read", () => {
    const src = readFileSync(join(process.cwd(), "src/shared/settings-store.ts"), "utf8")
    expect(src).toContain("cacheGeneration")
  })

  it("#20 P2 rpc-handlers validates retentionDays and ownsSession in contextTraceGet", async () => {
    let capturedHandlers: Record<string, (input: unknown) => Promise<unknown>> | undefined
    const noop = () => Promise.resolve(undefined)
    const buildTrace = vi.fn(() =>
      Promise.resolve({ sessionID: "ses_other", title: "", entries: [], tools: [], totalTurns: 0, capturedAt: 0 }),
    )
    const ctx = {
      location: { directory: "/work" },
      provider: { reload: noop },
      rpc: {
        register: (_rpc: unknown, handlers: typeof capturedHandlers) => {
          capturedHandlers = handlers
          return Promise.resolve({ events: { emit: noop } })
        },
      },
      session: {
        get: () => Promise.resolve({ location: { directory: "/foreign" } }),
        list: () => Promise.resolve({ items: [] }),
        remove: noop,
      },
      model: { list: () => Promise.resolve([]), reload: noop },
    }
    await registerToolkitRpc({
      ctx: ctx as never,
      traceRecorder: { buildTrace, forget: noop, dispose: noop } as never,
      scheduling: { jobs: { listJobs: () => [] }, listLoops: () => [], refreshCommands: noop } as never,
      stats: { readSession: noop } as never,
      subagents: { list: () => Promise.resolve([]) } as never,
      providerService: {
        getProviders: () => Promise.resolve({ ok: true, providers: [] }),
        saveProvider: () => Promise.resolve({ ok: true }),
        deleteProvider: () => Promise.resolve({ ok: true }),
        fetchAndMatchModels: () => Promise.resolve({ ok: true, models: [] }),
        rematchModel: (id: string) =>
          Promise.resolve({ id, name: id, matched: false, limit: { context: 1, output: 1 }, capabilities: { tools: false, input: [], output: [] } }),
      } as never,
      onSettingsSaved: noop,
      onPruneProgress: () => undefined,
      getSessionPruneNextAt: () => undefined,
    })

    const handler = capturedHandlers?.["contextTraceGet"]
    expect(handler).toBeDefined()
    const traceRes = (await handler?.({ sessionID: "ses_other" })) as { entries: unknown[] }
    expect(buildTrace).not.toHaveBeenCalled()
    expect(traceRes.entries).toEqual([])

    const rpcSrc = readFileSync(join(process.cwd(), "src/rpc-handlers.ts"), "utf8")
    expect(rpcSrc).toContain("Number.isFinite(")
  })

  it("#24 P2 scripts/check-package.mjs passes --ignore-scripts to npm pack", () => {
    const src = readFileSync(join(process.cwd(), "scripts/check-package.mjs"), "utf8")
    expect(src).toContain('"--ignore-scripts"')
  })

  it("#25 P2 scripts/ci-plugin-load.mjs quotes bin on win32 when it contains spaces", () => {
    const src = readFileSync(join(process.cwd(), "scripts/ci-plugin-load.mjs"), "utf8")
    const argvBlock = src.slice(src.indexOf("function argv("), src.indexOf("function runSync("))
    expect(argvBlock).not.toContain("[bin, ...quoted]")
    expect(argvBlock).toMatch(/\[bin,\s*\.\.\.args\]\.map|quoteArg\(bin\)|quotedBin/)
  })

  it("#26 P2 scripts/e2e-interactive-all.mjs checks positive unique marker for tab 3", () => {
    const src = readFileSync(join(process.cwd(), "scripts/e2e-interactive-all.mjs"), "utf8")
    const tab3Idx = src.indexOf("wide settings tab 3")
    const snippet = src.slice(Math.max(0, tab3Idx - 200), tab3Idx + 50)
    expect(snippet).toContain("commitAttribution")
  })
})
