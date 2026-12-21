import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { scanCommand } from "../src/commit-attribution/shell-scan.ts"
import { saveCustomProvider } from "../src/provider/config.ts"
import { matchModelCapabilities } from "../src/provider/matcher.ts"
import { computeNextCronRun, parseCronExpression } from "../src/scheduling/cron.ts"
import { createPostponeQueue } from "../src/scheduling/store-postpone.ts"
import { evaluateBillingGuard } from "../src/shared/billing-guard.ts"
import { parseBillingRules } from "../src/shared/billing-rules.ts"
import { matchesAnyCanonicalModel } from "../src/shared/model-fuzzy.ts"
import { buildStats } from "../src/stats.ts"
import { loadStats } from "../src/stats-store.ts"
import { createStatsTracker } from "../src/stats-tracker.ts"
import { safeJson } from "../src/trace/extract.ts"
import { getModelSelectionState, toggleSelectedModel } from "../src/tui/settings/subagent-models-helpers.ts"
import { resolveTraceLayout } from "../src/tui/trace-model.ts"

describe("round-11 regressions (my-opencode-toolkit)", () => {
  it("TK-1 #1: postpone queue dispose()/flushAll() waits for in-flight flushSession() writes", async () => {
    let writeFinished = false
    let releaseWrite: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseWrite = resolve
    })

    const data = new Map<string, unknown>([
      [
        "schedule:s1",
        {
          version: 1,
          jobs: [{ id: "aaaa1111", sessionID: "s1", cron: "*/5 * * * *", prompt: "p", createdAt: 1000 }],
        },
      ],
    ])
    const store = {
      get: (k: string) => Promise.resolve(data.get(k)),
      set: async (k: string, v: unknown) => {
        await gate
        data.set(k, v)
        writeFinished = true
      },
      remove: (k: string) => {
        data.delete(k)
        return Promise.resolve()
      },
      scan: ({ prefix }: { prefix: string }) =>
        Promise.resolve({
          entries: [...data.entries()]
            .filter(([k]) => k.startsWith(prefix))
            .map(([key, value]) => ({ key, value })),
        }),
    }

    const queue = createPostponeQueue(store)
    queue.enqueue("s1", "aaaa1111", 9999)
    const inFlightFlush = queue.flushSession("s1")
    await new Promise((r) => setTimeout(r, 15))

    let disposeResolved = false
    const disposePromise = queue.dispose().then(() => {
      disposeResolved = true
    })
    await new Promise((r) => setTimeout(r, 15))
    expect(disposeResolved).toBe(false)
    expect(writeFinished).toBe(false)

    releaseWrite?.()
    await Promise.all([inFlightFlush, disposePromise])
    expect(disposeResolved).toBe(true)
    expect(writeFinished).toBe(true)
  })

  it("TK-1 #2: computeNextCronRun avoids DST fall-back double-fire on 01:59 EDT -> 01:00 EST rollover", () => {
    const prevTz = process.env["TZ"]
    process.env["TZ"] = "America/New_York"
    try {
      const fields = parseCronExpression("0 1 * * *")
      expect(fields).not.toBeNull()
      if (fields === null) return
      const from0100EDT = new Date("2026-11-01T01:00:00-04:00")
      const from0159EDT = new Date("2026-11-01T01:59:00-04:00")
      const nextA = computeNextCronRun(fields, from0100EDT)
      const nextB = computeNextCronRun(fields, from0159EDT)
      expect(nextA?.toISOString()).toBe("2026-11-02T06:00:00.000Z")
      expect(nextB?.toISOString()).toBe("2026-11-02T06:00:00.000Z")
    } finally {
      if (prevTz === undefined) delete process.env["TZ"]
      else process.env["TZ"] = prevTz
    }
  })

  it("TK-2 #1: billing guard nextTransitionAt skips internal boundaries between contiguous identical windows", () => {
    const rules = parseBillingRules([
      {
        id: "test-provider",
        label: "Test Provider",
        kind: "time-window",
        provider: "test",
        modelKeywords: ["gpt"],
        windows: [
          {
            label: "peak",
            daysOfWeek: [1, 2, 3, 4, 5],
            startMinuteUtc: 0,
            endMinuteUtc: 1440,
          },
        ],
      },
    ])
    expect(rules.length).toBe(1)
    // Monday 2026-01-05T12:00:00Z -> continuous Mon..Fri peak; actual transition is Saturday 2026-01-10T00:00:00Z
    const now = Date.UTC(2026, 0, 5, 12, 0, 0)
    const status = evaluateBillingGuard({
      rules,
      model: { providerID: "test", id: "gpt-5" },
      now,
    })
    const tw = status.timeWindows[0]
    expect(tw?.inWindow).toBe(true)
    expect(tw?.nextTransitionAt).toBe(Date.UTC(2026, 0, 10, 0, 0, 0))
  })

  it("TK-2 #2: parseBillingRules rejects non-integer daysOfWeek and startMinuteUtc instead of rounding", () => {
    const rules = parseBillingRules([
      {
        id: "frac-provider",
        label: "Frac Provider",
        kind: "time-window",
        provider: "frac",
        modelKeywords: ["m1"],
        windows: [
          {
            label: "peak",
            daysOfWeek: [1.5],
            startMinuteUtc: 60.7,
            endMinuteUtc: 120,
          },
        ],
      },
    ])
    expect(rules.find((p) => p.id === "frac-provider")).toBeUndefined()
  })

  it("TK-2 #3: shell-scan skipBalanced ignores 'case' appearing outside the balanced $(...) span", () => {
    const cmd = 'echo $(echo hi) && git commit -m "handle edge case"'
    const scanned = scanCommand(cmd)
    expect(scanned.ok).toBe(true)
  })

  it("TK-3 #1: matchesAnyCanonicalModel does not false-match base model to qualified canonical via substring shortcut", () => {
    expect(matchesAnyCanonicalModel(["deepseek-v3"], ["deepseek-v3-turbo"])).toBe(false)
    expect(matchesAnyCanonicalModel(["claude-sonnet-4"], ["claude-sonnet-4-thinking"])).toBe(false)
    expect(matchesAnyCanonicalModel(["gpt-4-mini"], ["gpt-4-mini-high"])).toBe(false)
    expect(matchesAnyCanonicalModel(["deepseek-r1"], ["deepseek-r1-zero"])).toBe(false)
  })

  it("TK-3 #2: saveCustomProvider recovers when provider/options/models nodes are null in JSONC", async () => {
    const dir = await mkdtemp(join(tmpdir(), "r11-provider-"))
    try {
      const file = join(dir, "opencode.jsonc")
      await writeFile(file, '{\n  "provider": null\n}\n', "utf8")
      const res1 = await saveCustomProvider(file, {
        id: "my-custom",
        npm: "@ai-sdk/openai-compatible",
        name: "My Custom",
        options: { baseURL: "https://example.com/v1", apiKey: "sk-test" },
        models: { "m-1": { id: "m-1", name: "Model 1" } },
      })
      expect(res1.ok).toBe(true)

      await writeFile(
        file,
        '{\n  "provider": { "my-custom": { "options": null, "models": null } }\n}\n',
        "utf8",
      )
      const res2 = await saveCustomProvider(file, {
        id: "my-custom",
        npm: "@ai-sdk/openai-compatible",
        name: "My Custom",
        options: { baseURL: "https://example.com/v1" },
        models: { "m-1": { id: "m-1", name: "Model 1" } },
      })
      expect(res2.ok).toBe(true)
      const saved = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>
      expect(saved["provider"]).toBeDefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("TK-3 #4: matchModelCapabilities invalidates cache when knownModels array is mutated in place", () => {
    const models = [
      {
        id: "alpha-1",
        name: "Alpha 1",
        limit: { context: 100_000, output: 4_096 },
      },
    ]
    const first = matchModelCapabilities("alpha-1", models)
    expect(first.limit.context).toBe(100_000)

    models[0] = {
      id: "beta-2",
      name: "Beta 2",
      limit: { context: 200_000, output: 8_192 },
    }
    const second = matchModelCapabilities("beta-2", models)
    expect(second.limit.context).toBe(200_000)
  })

  it("TK-4 #1: safeJson handles circular objects in milliseconds without stalling the event loop", () => {
    const obj: Record<string, unknown> = { name: "root" }
    obj["self"] = obj
    const t0 = performance.now()
    const out = safeJson(obj)
    const elapsed = performance.now() - t0
    expect(out).toContain("Circular")
    expect(elapsed).toBeLessThan(50)
  })

  it("TK-4 #2: stats tools maps safely count Object.prototype names like toString and __proto__", async () => {
    const stats = await buildStats({
      session: {
        context: () =>
          Promise.resolve([
            {
              type: "assistant",
              content: [
                { type: "tool", name: "toString" },
                { type: "tool", name: "__proto__" },
              ],
            },
          ]),
      },
    } as never, "s1")
    const toStringKey = ["to", "String"].join("")
    const protoKey = "__proto__"
    expect(stats?.tools[toStringKey]).toBe(1)
    expect(stats?.tools[protoKey]).toBe(1)

    const mem = new Map<string, unknown>()
    const storage = {
      get: (k: string) => Promise.resolve(mem.get(k)),
      set: (k: string, v: unknown) => {
        mem.set(k, v)
        return Promise.resolve()
      },
      remove: (k: string) => {
        mem.delete(k)
        return Promise.resolve()
      },
    }
    const tracker = createStatsTracker({
      location: { directory: "/work" },
      session: {
        get: () => Promise.resolve({ location: { directory: "/work" } }),
        context: () => Promise.resolve([]),
      },
      storage,
    } as never)
    await tracker.recordTool("s1", "toString")
    await tracker.recordTool("s1", "__proto__")
    await tracker.flush("s1")
    const loaded = await loadStats(storage, "s1")
    expect(loaded?.tools[toStringKey]).toBe(1)
    expect(loaded?.tools[protoKey]).toBe(1)
    await tracker.dispose()
  })

  it("TK-5 #1: resolveTraceLayout never overflows dialogHeight vertically in stacked mode", () => {
    for (const termHeight of [18, 19, 20, 21, 22]) {
      const l = resolveTraceLayout(100, termHeight, true)
      expect(l.mode).toBe("stacked")
      expect(l.listHeight + 1 + l.detailHeight).toBeLessThanOrEqual(l.dialogHeight - 9)
    }
    const tallSmall = resolveTraceLayout(100, 40, true, 5)
    expect(tallSmall.mode).toBe("stacked")
    expect(tallSmall.listHeight + 1 + tallSmall.detailHeight).toBeLessThanOrEqual(tallSmall.dialogHeight - 9)
  })

  it("TK-5 #2: toggleSelectedModel unchecks standalone #variant row even when base model is also selected", () => {
    const selected = ["anthropic/claude-3-opus", "anthropic/claude-3-opus#custom"]
    const ref = "anthropic/claude-3-opus#custom"
    expect(getModelSelectionState(selected, ref).status).toBe("all")
    const after = toggleSelectedModel(selected, ref)
    expect(after).toEqual([])
    expect(getModelSelectionState(after, ref).status).toBe("none")
  })
})
