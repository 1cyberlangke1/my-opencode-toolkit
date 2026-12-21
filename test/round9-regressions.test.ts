import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "vitest"

import { rewriteGitCommitCommand } from "../src/commit-attribution/git-command.ts"
import { buildWindowsToastScript } from "../src/notification/format.ts"
import { saveCustomProvider } from "../src/provider/config.ts"
import { toRuntime } from "../src/scheduling/store-convert.ts"
import { createStoreLoader } from "../src/scheduling/store-load.ts"
import { evaluateBillingGuard } from "../src/shared/billing-guard.ts"
import { truncate } from "../src/shared/format.ts"
import { matchesAnyCanonicalModel, similarityScore } from "../src/shared/model-fuzzy.ts"
import { createSubagentListCache } from "../src/stats.ts"
import { safeJson } from "../src/trace/extract.ts"

describe("round-9 regressions", () => {
  test("scheduling load() write-back does not resurrect deleted jobs or overwrite concurrent updates", async () => {
    const sid = "ses_r9_load_race"
    const now = Date.now()
    const kv = new Map<string, unknown>()
    kv.set(`schedule:${sid}`, {
      jobs: [
        { id: "j1", sessionID: sid, prompt: "p1", recurring: true, cron: "0 * * * *", directory: "/old", createdAt: now - 10_000 },
        { id: "j2", sessionID: sid, prompt: "p2", recurring: true, cron: "0 * * * *", directory: "/old", createdAt: now - 10_000 },
      ],
    })
    let releaseLoc: (() => void) | undefined
    const locEntered = new Promise<void>((resolve) => {
      releaseLoc = resolve
    })
    let finishLoc: (() => void) | undefined
    const locGate = new Promise<void>((resolve) => {
      finishLoc = resolve
    })

    const store = {
      get: (key: string) => Promise.resolve(kv.get(key)),
      set: (key: string, value: unknown) => {
        kv.set(key, value)
        return Promise.resolve()
      },
      remove: (key: string) => {
        kv.delete(key)
        return Promise.resolve()
      },
      scan: (opts: { prefix: string }) =>
        Promise.resolve({
          entries: [...kv.entries()]
            .filter(([k]) => k.startsWith(opts.prefix))
            .map(([key, value]) => ({ key, value })),
        }),
    }

    const jobs = new Map()
    const loader = createStoreLoader({
      store: store as never,
      jobs,
      writeChains: new Map(),
      instanceLocation: { directory: "/new" },
      sessionLocation: async () => {
        releaseLoc?.()
        await locGate
        return { directory: "/new" }
      },
    } as never)

    const loadPromise = loader.load()
    await locEntered
    kv.set(`schedule:${sid}`, {
      jobs: [
        {
          id: "j1",
          sessionID: sid,
          prompt: "p1",
          recurring: true,
          cron: "0 * * * *",
          directory: "/new",
          createdAt: now - 10_000,
          lastFiredAt: now + 12345,
        },
      ],
    })
    finishLoc?.()
    await loadPromise

    const saved = kv.get(`schedule:${sid}`) as { jobs: { id: string; lastFiredAt?: number }[] }
    expect(saved.jobs.map((j) => j.id)).toEqual(["j1"])
    expect(saved.jobs[0]?.lastFiredAt).toBe(now + 12345)
  })

  test("toRuntime(item, true) does not re-arm an already-attempted one-shot job", () => {
    const now = Date.now()
    const runtime = toRuntime(
      {
        id: "oneshot_r9",
        sessionID: "ses_r9",
        prompt: "ping",
        cron: "",
        fireAt: now - 60_000,
        lastAttemptAt: now - 59_000,
        createdAt: now - 120_000,
      },
      true,
    )
    expect(runtime).toBeNull()
  })

  test("concurrent saveCustomProvider calls do not silently lose updates", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tk-r9-provider-"))
    const file = join(dir, "opencode.json")
    try {
      const [r1, r2] = await Promise.all([
        saveCustomProvider(file, {
          id: "alpha",
          name: "Alpha",
          npm: "@ai-sdk/openai-compatible",
          options: { baseURL: "https://a.example/v1", apiKey: "" },
          models: {},
        }),
        saveCustomProvider(file, {
          id: "beta",
          name: "Beta",
          npm: "@ai-sdk/openai-compatible",
          options: { baseURL: "https://b.example/v1", apiKey: "" },
          models: {},
        }),
      ])
      expect(r1.ok).toBe(true)
      expect(r2.ok).toBe(true)
      const parsed = JSON.parse(await readFile(file, "utf8")) as { provider?: Record<string, unknown> }
      expect(Object.keys(parsed.provider ?? {}).sort()).toEqual(["alpha", "beta"])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("rewriteGitCommitCommand fails closed on heredoc nested inside ${...} parameter expansion", () => {
    const cmd = 'echo ${x:-$(cat <<\'EOF\'\n}\n; git commit -m "not a real commit"\nEOF\n)}'
    const res = rewriteGitCommitCommand(cmd, ["Co-authored-by: AI <ai@example.com>"])
    expect(res.changed).toBe(false)
    expect(res.command).toBe(cmd)
  })

  test("buildWindowsToastScript strips lone UTF-16 surrogates left by truncate()", () => {
    const truncated = truncate("a".repeat(99) + "🚀", 100)
    const script = buildWindowsToastScript(truncated, "ok")
    expect((script as string & { isWellFormed(): boolean }).isWellFormed()).toBe(true)
  })

  test("safeJson does not throw on null-prototype circular objects", () => {
    const obj = Object.create(null) as Record<string, unknown>
    obj["self"] = obj
    expect(() => safeJson(obj)).not.toThrow()
    expect(typeof safeJson(obj)).toBe("string")
  })

  test("model-fuzzy rejects generation-tagged candidates against multi-token unversioned canonicals and non-alnum strings", () => {
    expect(matchesAnyCanonicalModel(["deepseek-flash-v3"], ["deepseek-flash"])).toBe(false)
    expect(matchesAnyCanonicalModel(["deepseek-flash-r1"], ["deepseek-flash"])).toBe(false)
    expect(
      evaluateBillingGuard({
        now: Date.UTC(2026, 11, 14, 2, 0),
        model: { providerID: "deepseek", id: "deepseek-flash-v3" },
      }).timeWindows,
    ).toEqual([])
    expect(similarityScore("---", "abc")).toBe(0)
  })

  test("createSubagentListCache does not repopulate stale data when generations map evicts an invalidated session", async () => {
    let calls = 0
    let releaseFirst: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let finishFirst: (() => void) | undefined
    const firstGate = new Promise<void>((resolve) => {
      finishFirst = resolve
    })

    const ctx = {
      session: {
        async list() {
          calls += 1
          if (calls === 1) {
            releaseFirst?.()
            await firstGate
            return {
              data: [
                {
                  id: "sub-stale",
                  parentID: "s1",
                  time: { updated: 1 },
                  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                },
              ],
            }
          }
          return {
            data: [
              {
                id: "sub-fresh",
                parentID: "s1",
                time: { updated: 2 },
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              },
            ],
          }
        },
      },
    } as never

    const cache = createSubagentListCache(ctx, { ttlMs: 10_000, maxEntries: 2 })
    const p1 = cache.list("s1")
    await started
    cache.invalidate("s1")
    cache.invalidate("s2")
    cache.invalidate("s3")
    finishFirst?.()
    await p1

    const second = await cache.list("s1")
    expect(calls).toBe(2)
    expect(second.map((s) => s.id)).toEqual(["sub-fresh"])
  })
})
