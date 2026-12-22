import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { ProviderService } from "../src/provider/service.ts"
import { saveCustomProvider } from "../src/provider/config.ts"
import { claimCronMessage, releaseCronMessage } from "../src/scheduling/fire-lock.ts"
import { AttributionTracker } from "../src/commit-attribution/tracker.ts"
import { createSubagentModelGuard } from "../src/subagent-model-guard/index.ts"
import { pruneExpiredSessions } from "../src/sessions/index.ts"
import { en } from "../src/i18n/en.ts"

const tempDirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  releaseCronMessage("r16-cron-rollback")
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe("Round 16 regressions (my-opencode-toolkit)", () => {
  it("TK-R16-01: ProviderService refreshes knownModels cache after clock rollback", async () => {
    const nowSpy = vi.spyOn(Date, "now")
    nowSpy.mockReturnValue(1_000_000)

    const listKnownModels = vi.fn(() => Promise.resolve([{ id: "m1", name: "M1" }]))
    const service = new ProviderService({ listKnownModels })

    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response(JSON.stringify({ data: [{ id: "m1" }] }), { status: 200 }))),
    )
    await service.fetchAndMatchModels("https://example.invalid/v1")
    expect(listKnownModels).toHaveBeenCalledTimes(1)

    nowSpy.mockReturnValue(999_000)
    await service.fetchAndMatchModels("https://example.invalid/v1")
    expect(listKnownModels).toHaveBeenCalledTimes(2)
  })

  it("TK-R16-02: subagent model guard refreshes available models cache after clock rollback", async () => {
    const nowSpy = vi.spyOn(Date, "now")
    nowSpy.mockReturnValue(1_000_000)

    const listAvailableModelRefs = vi.fn(() => Promise.resolve(["openai/gpt-5"]))
    const ctx = {
      session: {
        get: () => Promise.resolve({ id: "sess-1" }),
        prompt: () => Promise.resolve(undefined),
      },
    } as never
    const roles = {
      isSubagent: () => Promise.resolve(false),
    } as never
    const guard = createSubagentModelGuard({
      ctx,
      roles,
      readSettings: () =>
        Promise.resolve({
          enabled: true,
          allowedModels: ["openai/gpt-5"],
          pruneUnavailableModels: true,
        }),
      listAvailableModelRefs,
      availableModelsTtlMs: 60_000,
    })

    await guard.handleToolBefore({ tool: "subagent", sessionID: "sess-1", input: { model: "openai/gpt-5" } })
    expect(listAvailableModelRefs).toHaveBeenCalledTimes(1)

    nowSpy.mockReturnValue(999_000)
    await guard.handleToolBefore({ tool: "subagent", sessionID: "sess-1", input: { model: "openai/gpt-5" } })
    expect(listAvailableModelRefs).toHaveBeenCalledTimes(2)
  })

  it("TK-R16-03: claimCronMessage expires old claims after clock rollback", () => {
    const nowSpy = vi.spyOn(Date, "now")
    nowSpy.mockReturnValue(1_000_000)
    expect(claimCronMessage("r16-cron-rollback", "sess-a")).toBe(true)
    expect(claimCronMessage("r16-cron-rollback", "sess-b")).toBe(false)

    nowSpy.mockReturnValue(999_000)
    expect(claimCronMessage("r16-cron-rollback", "sess-b")).toBe(true)
  })

  it("TK-R16-04: AttributionTracker caps per-session pending subagents", () => {
    const tracker = new AttributionTracker()
    for (let i = 0; i < 200; i += 1) {
      tracker.recordSubagent("sess-cap", { agent: `worker-${String(i)}` })
    }
    const pending = tracker.pendingSubagents("sess-cap")
    expect(pending.length).toBeLessThanOrEqual(128)
    expect(pending[pending.length - 1]?.agent).toBe("worker-199")
  })

  it("TK-R16-05: pruneExpiredSessions emits throttled progress after clock rollback", async () => {
    const nowSpy = vi.spyOn(Date, "now")
    const oldTime = 1_000_000
    nowSpy.mockReturnValue(oldTime + 60 * 86_400_000)

    const emitted: number[] = []
    let step = 0
    const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
    const sessionApi = {
      list: ({ archived }: { archived?: boolean }) =>
        Promise.resolve({
          data: archived
            ? []
            : [
                { id: "s1", title: "1", location: { directory: "/tmp" }, tokens, time: { created: oldTime, updated: oldTime } },
                { id: "s2", title: "2", location: { directory: "/tmp" }, tokens, time: { created: oldTime, updated: oldTime } },
                { id: "s3", title: "3", location: { directory: "/tmp" }, tokens, time: { created: oldTime, updated: oldTime } },
              ],
          cursor: { next: null },
        }),
      get: ({ sessionID }: { sessionID: string }) => {
        step += 1
        if (step === 2) nowSpy.mockReturnValue(oldTime + 60 * 86_400_000 - 5_000)
        return Promise.resolve({ id: sessionID, time: { created: oldTime, updated: oldTime } })
      },
      remove: () => Promise.resolve(undefined),
    }

    await pruneExpiredSessions(sessionApi as never, {
      retentionDays: 30,
      concurrency: 1,
      onProgress: (p) => {
        emitted.push(p.done)
      },
    })
    expect(emitted).toContain(2)
  })

  it("TK-R16-06: saveCustomProvider skips prototype keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tk-r16-proto-"))
    tempDirs.push(dir)
    const cfg = join(dir, "opencode.json")
    writeFileSync(cfg, JSON.stringify({ provider: {} }), "utf8")

    const models = Object.create(null) as Record<string, { id: string; name: string }>
    models["safe-model"] = { id: "safe-model", name: "Safe" }
    for (const key of ["__proto__", "constructor", "prototype"]) {
      Object.defineProperty(models, key, {
        value: { id: key, name: "Evil" },
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }

    const res = await saveCustomProvider(cfg, {
      id: "demo",
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: "https://example.invalid/v1" },
      models,
    })
    expect(res.ok).toBe(true)

    const raw = readFileSync(cfg, "utf8")
    expect(raw).toContain("safe-model")
    expect(raw).not.toContain("__proto__")
    expect(raw).not.toContain("\"constructor\"")
    expect(raw).not.toContain("\"prototype\"")
  })

  it("TUI-R16-03: English subagent filterAll and selectAll labels are distinct", () => {
    expect(en.menu.subagentModelGuardFilterAll).not.toBe(en.menu.subagentModelGuardSelectAll)
  })
})
