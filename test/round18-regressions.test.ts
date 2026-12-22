import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "vitest"

import { rewriteGitCommitCommand } from "../src/commit-attribution/git-command.ts"
import { createCommitAttribution } from "../src/commit-attribution/index.ts"
import { escapeAppleScriptText } from "../src/notification/format.ts"
import { deleteCustomProvider, saveCustomProvider } from "../src/provider/config.ts"
import { formatCapabilitiesEmoji } from "../src/provider/matcher.ts"
import { isAllowedRulePath } from "../src/rules/entry.ts"
import { createSchedulingContinuation } from "../src/scheduling/continuation.ts"
import { createSchedulingStore } from "../src/scheduling/store-create.ts"
import { createPostponeQueue } from "../src/scheduling/store-postpone.ts"
import { listManagedSessions } from "../src/sessions/index.ts"
import { writeTextAtomic } from "../src/shared/atomic-write.ts"
import { billingRuleMatches } from "../src/shared/billing-rules.ts"
import { truncateDisplayWidth } from "../src/shared/display-width.ts"
import { truncate } from "../src/shared/format.ts"
import { createCoalescedPanelEmitter } from "../src/shared/panel-emitter.ts"
import { forEachScannedEntry } from "../src/shared/scan.ts"
import { diffConfig, readMergedConfig } from "../src/shared/settings-file.ts"
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts"
import { createStatsTracker } from "../src/stats-tracker.ts"
import { listSubagents } from "../src/stats.ts"
import { resolveRulesLayout } from "../src/tui/rules-model.ts"
import { resolveTraceLayout } from "../src/tui/trace-model.ts"

describe("Round 18 regressions (my-opencode-toolkit)", () => {
  test("TK-R18-A-1: billingRuleMatches avoids catastrophic backtracking on wildcard globs", () => {
    const start = performance.now()
    const matched = billingRuleMatches(
      {
        id: "r1",
        kind: "context-cliff",
        label: "r1",
        modelPattern: `${"*a".repeat(23)}*b`,
        thresholdTokens: 100_000,
      },
      { id: `${"a".repeat(26)}c`, providerID: "p" },
    )
    const elapsed = performance.now() - start
    expect(matched).toBe(false)
    expect(elapsed).toBeLessThan(30)
  })

  test("TK-R18-A-2 & A-3: diffConfig and readMergedConfig use Object.hasOwn and ignore prototype keys", async () => {
    const protoToString = Object.getOwnPropertyDescriptor(Object.prototype, "toString")?.value as unknown
    const patch = diffConfig(
      { obj: { toString: protoToString } },
      { obj: { a: 1 } },
    )
    expect(patch).toEqual({ obj: { a: 1 } })

    const dir = mkdtempSync(join(tmpdir(), "tk-r18-cfg-"))
    try {
      const f1 = join(dir, "a.json")
      const f2 = join(dir, "b.json")
      writeFileSync(f1, JSON.stringify({ a: 1 }), "utf8")
      writeFileSync(f2, '{"__proto__":{"polluted":true},"b":2}', "utf8")
      const merged = await readMergedConfig([f1, f2])
      expect(Object.hasOwn(merged.values, "__proto__")).toBe(false)
      expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined()
      expect(merged.values["b"]).toBe(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("TK-R18-A-4: truncate does not split UTF-16 surrogate pairs", () => {
    const out = truncate("a😀b", 2)
    expect(out.includes("\ud83d")).toBe(false)
    expect(out).toBe("a...")
  })

  test("TK-R18-A-5: truncateDisplayWidth handles Infinity as unlimited", () => {
    expect(truncateDisplayWidth("hello", Number.POSITIVE_INFINITY)).toBe("hello")
  })

  test("TK-R18-A-6: forEachScannedEntry falls back to 1 worker when concurrency is NaN", async () => {
    const seen: string[] = []
    const store = {
      scan: () => Promise.resolve({ entries: [{ key: "p:1", value: 1 }, { key: "p:2", value: 2 }] }),
    }
    await forEachScannedEntry(
      store as never,
      "p:",
      (entry) => {
        seen.push(entry.key)
        return Promise.resolve()
      },
      10,
      Number.NaN,
    )
    expect(seen).toEqual(["p:1", "p:2"])
  })

  test("TK-R18-A-7: createCoalescedPanelEmitter guards NaN maxSessions", () => {
    const sent: string[] = []
    const emitter = createCoalescedPanelEmitter((id) => sent.push(id), {
      delayMs: 60_000,
      maxSessions: Number.NaN,
    })
    try {
      for (let i = 0; i < 70; i += 1) emitter.emit(`s${String(i)}`)
      expect(sent.length).toBeGreaterThan(0)
    } finally {
      emitter.dispose()
    }
  })

  test("TK-R18-A-8: writeTextAtomic does not overwrite existing file when lone surrogate fails round-trip", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tk-r18-atomic-"))
    try {
      const target = join(dir, "config.json")
      writeFileSync(target, '{"ok":true}', "utf8")
      const res = await writeTextAtomic(target, "bad\ud800text")
      expect(res.ok).toBe(false)
      expect(readFileSync(target, "utf8")).toBe('{"ok":true}')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("TK-R18-B-1: handleCronFire skips injection if job was cancelled during async ownership check", async () => {
    let resolveOwnership!: (v: unknown) => void
    const ownershipPromise = new Promise((r) => {
      resolveOwnership = r
    })
    const injected: string[] = []
    const store = createSchedulingStore({
      get: () => Promise.resolve(undefined),
      set: () => Promise.resolve(undefined),
      remove: () => Promise.resolve(undefined),
      scan: () => Promise.resolve({ entries: [] }),
    })
    const added = await store.addJob({
      sessionID: "s1",
      cron: "* * * * *",
      prompt: "hello",
      recurring: false,
      durable: false,
    })
    expect(added.ok).toBe(true)
    if (!added.ok) return
    added.job.nextRunAt = Date.now() - 1000

    const cont = createSchedulingContinuation({
      ctx: {
        location: { type: "local", directory: "/tmp" },
        session: {
          get: () => ownershipPromise,
          messages: () => Promise.resolve([]),
          synthetic: () => {
            injected.push("s1")
            return Promise.resolve()
          },
          prompt: () => {
            injected.push("s1")
            return Promise.resolve()
          },
        },
        storage: {},
      } as never,
      store,
      roles: { isSubagent: () => Promise.resolve(false), forget: () => undefined },
      enabled: () => Promise.resolve(true),
      locateSession: () => ownershipPromise as never,
    })

    const idlePromise = cont.handle({ type: "session.idle", sessionID: "s1" } as never)
    await Promise.resolve()
    await store.removeJobs([added.job.id])
    resolveOwnership({ id: "s1", location: { type: "local", directory: "/tmp" } })
    await idlePromise
    expect(injected).toEqual([])
  })

  test("TK-R18-B-2 & B-3: postponeQueue does not revive discarded ID on failed in-flight flush", async () => {
    let rejectWrite!: (err: Error) => void
    let markWriteStarted!: () => void
    const writeStarted = new Promise<void>((res) => {
      markWriteStarted = res
    })
    let writes = 0
    const store = {
      get: () =>
        Promise.resolve({
          version: 1,
          jobs: [{ id: "j1", sessionID: "s1", cron: "* * * * *", prompt: "hi", createdAt: 1, recurring: false }],
        }),
      set: () => {
        writes += 1
        markWriteStarted()
        return new Promise<void>((_, rej) => {
          rejectWrite = rej
        })
      },
      remove: () => Promise.resolve(undefined),
      scan: () => Promise.resolve({ entries: [] }),
    }
    const q = createPostponeQueue(store)
    q.enqueue("s1", "j1", 9999)
    const flushing = q.flushSession("s1")
    await writeStarted
    q.discard("s1", new Set(["j1"]))
    rejectWrite(new Error("disk fail"))
    await expect(flushing).rejects.toThrow("disk fail")

    // Flushing again should NOT write because j1 was discarded.
    const prevWrites = writes
    await q.flushSession("s1")
    expect(writes).toBe(prevWrites)
    await q.dispose()
  })

  test("TK-R18-B-4: store.addJob rolls back in-memory job if persistence fails", async () => {
    const store = createSchedulingStore({
      get: () => Promise.resolve(undefined),
      set: () => Promise.reject(new Error("storage down")),
      remove: () => Promise.resolve(undefined),
      scan: () => Promise.resolve({ entries: [] }),
    })
    await expect(
      store.addJob({ sessionID: "s1", cron: "* * * * *", prompt: "hi", recurring: false, durable: true }),
    ).rejects.toThrow("storage down")
    expect(store.listJobs("s1")).toEqual([])
  })

  test("TK-R18-C-1: saveCustomProvider and deleteCustomProvider reject prototype keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tk-r18-prov-"))
    try {
      const cfg = join(dir, "opencode.json")
      writeFileSync(cfg, "{}", "utf8")
      const saveRes = await saveCustomProvider(cfg, {
        id: "__proto__",
        name: "bad",
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: "https://example.com" },
        models: {},
      })
      expect(saveRes.ok).toBe(false)

      const delRes = await deleteCustomProvider(cfg, "constructor")
      expect(delRes.ok).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("TK-R18-C-2: statsTracker.recordStep ignores NaN/Infinity deltas", async () => {
    const mem = new Map<string, unknown>()
    const tracker = createStatsTracker({
      location: { directory: "/tmp" },
      storage: {
        get: (k: string) => Promise.resolve(mem.get(k)),
        set: (k: string, v: unknown) => {
          mem.set(k, v)
          return Promise.resolve()
        },
        remove: (k: string) => {
          mem.delete(k)
          return Promise.resolve()
        },
      },
      session: {
        get: () => Promise.resolve({ id: "s1", location: { directory: "/tmp" } }),
        context: () => Promise.resolve([]),
        messages: () => Promise.resolve([]),
      },
    } as never)
    await tracker.recordStep("s1", { input: 100, output: 50, cached: 20 })
    await tracker.recordStep("s1", { input: Number.NaN, output: Number.POSITIVE_INFINITY, cached: -10 })
    const panel = await tracker.statsForPanel("s1")
    expect(panel.input).toBe(100)
    expect(panel.output).toBe(50)
    expect(panel.cached).toBe(20)
    await tracker.dispose()
  })

  test("TK-R18-C-3: listSubagents sanitizes non-finite token counts and updatedAt", async () => {
    const list = await listSubagents(
      {
        session: {
          list: () =>
            Promise.resolve({
              data: [
                {
                  id: "sub1",
                  title: "Sub 1",
                  time: { updated: Number.NaN },
                  tokens: {
                    input: Number.NaN,
                    output: Number.POSITIVE_INFINITY,
                    reasoning: 0,
                    cache: { read: 10, write: Number.NaN },
                  },
                },
              ],
            }),
        },
      } as never,
      "parent1",
    )
    expect(list[0]?.input).toBe(10)
    expect(list[0]?.output).toBe(0)
    expect(list[0]?.updatedAt).toBe(0)
  })

  test("TK-R18-C-4: listManagedSessions sanitizes non-finite token sums", async () => {
    const res = await listManagedSessions({
      list: () =>
        Promise.resolve({
          data: [
            {
              id: "s1",
              title: "S1",
              location: { directory: "/tmp" },
              time: { created: 1000, updated: 2000 },
              tokens: {
                input: Number.NaN,
                output: 10,
                reasoning: 0,
                cache: { read: 5, write: 0 },
              },
            },
          ],
          cursor: { next: null },
        }),
    } as never)
    expect(res.ok).toBe(true)
    expect(res.sessions[0]?.totalTokens).toBe(15)
  })

  test("TK-R18-C-5: formatCapabilitiesEmoji ignores non-finite context limit", () => {
    const out = formatCapabilitiesEmoji({ limit: { context: Number.POSITIVE_INFINITY } })
    expect(out).not.toContain("🪟")
  })

  test("TK-R18-C-7: isAllowedRulePath fails closed on symlink loop", () => {
    const dir = mkdtempSync(join(tmpdir(), "tk-r18-sym-"))
    try {
      const a = join(dir, "a.md")
      const b = join(dir, "b.md")
      try {
        symlinkSync(b, a)
        symlinkSync(a, b)
      } catch {
        // Windows without symlink privilege: skip cleanly
        return
      }
      if (!existsSync(dir)) return
      expect(isAllowedRulePath(a, dir)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("TK-R18-D-1: rewriteGitCommitCommand recognizes Windows git.exe and backslash paths", () => {
    const r1 = rewriteGitCommitCommand('git.exe commit -m "fix"', ["Co-authored-by: Bot <b@e.com>"])
    expect(r1.changed).toBe(true)
    const r2 = rewriteGitCommitCommand('"C:\\Program Files\\Git\\cmd\\git.exe" commit -m "fix"', [
      "Co-authored-by: Bot <b@e.com>",
    ])
    expect(r2.changed).toBe(true)
  })

  test("TK-R18-D-2 & D-3: commit attribution preserves agentID and falls back when model.id is empty", async () => {
    let modelHook!: (ev: unknown) => void
    let beforeHook!: (ev: unknown) => Promise<void>
    const attr = await createCommitAttribution({
      ctx: {
        tool: {
          hook: (name: string, fn: (ev: unknown) => Promise<void>) => {
            if (name === "execute.before") beforeHook = fn
            return Promise.resolve({ dispose: () => Promise.resolve() })
          },
        },
        session: {
          hook: (_name: string, fn: (ev: unknown) => void) => {
            modelHook = fn
            return Promise.resolve({ dispose: () => Promise.resolve() })
          },
          get: () => Promise.resolve({ id: "s1" }),
        },
      } as never,
      readSettings: () =>
        Promise.resolve({
          ...DEFAULT_SETTINGS.commitAttribution,
          enabled: true,
          mainEnabled: true,
          subagentEnabled: true,
          includeSwitchedModels: false,
        }),
    })

    modelHook({
      kind: "primary",
      sessionID: "s1",
      model: { id: "", modelID: "claude-sonnet-4", providerID: "anthropic" },
    })
    expect(attr.tracker.getModel("s1")?.modelID).toBe("claude-sonnet-4")

    await beforeHook({
      id: "call1",
      sessionID: "s1",
      tool: "task",
      input: { agentID: "explore", args: { prompt: "check" } },
    })
    expect(attr.tracker.pendingSubagents("s1").length).toBe(1)
    await attr.dispose()
  })

  test("TK-R18-D-5: escapeAppleScriptText escapes CR and LF", () => {
    const escaped = escapeAppleScriptText("line1\nline2\rline3")
    expect(escaped).not.toContain("\n")
    expect(escaped).not.toContain("\r")
  })

  test("TK-R18-E-2 & E-3: resolveRulesLayout and resolveTraceLayout keep innerWidth <= dialog width on narrow terminals", () => {
    const rl = resolveRulesLayout(24, 20)
    expect(rl.listWidth).toBeLessThanOrEqual(rl.width)
    expect(rl.detailWidth).toBeLessThanOrEqual(rl.width)

    const tl = resolveTraceLayout(30, 20, false)
    expect(tl.listWidth).toBeLessThanOrEqual(tl.dialogWidth)
  })

  test("TK-R18-E-10: ci-plugin-load.mjs guards invalid CI_PLUGIN_TIMEOUT_MS", () => {
    const src = readFileSync(join(process.cwd(), "scripts", "ci-plugin-load.mjs"), "utf8")
    expect(src).toMatch(/Number\.isFinite/)
  })
})
