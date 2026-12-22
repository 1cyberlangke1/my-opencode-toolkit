import type { Plugin } from "@opencode/plugin"
import { describe, expect, it, vi } from "vitest"

import { registerToolkitRpc } from "../src/rpc-handlers.ts"
import { createSchedulingContinuation } from "../src/scheduling/continuation.ts"
import type { ScheduledJob } from "../src/scheduling/types.ts"
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts"

describe("round-13 regressions (my-opencode-toolkit)", () => {
  it("TK-1: aged recurring cron job in Plan mode is removed instead of postponed indefinitely", async () => {
    const DAY_MS = 24 * 60 * 60 * 1000
    const createdAt = 1_700_000_000_000
    const nowMs = createdAt + 8 * DAY_MS
    const jobs = new Map<string, ScheduledJob>([
      [
        "job-aged",
        {
          id: "job-aged",
          sessionID: "s1",
          prompt: "aged recurring check",
          cron: "0 * * * *",
          recurring: true,
          createdAt,
          nextRunAt: nowMs - 1_000,
        },
      ],
    ])
    const removed: string[] = []
    const skipped: string[] = []
    const postponed: number[] = []

    const store = {
      listDue: (at: number) => [...jobs.values()].filter((j) => j.nextRunAt !== undefined && j.nextRunAt <= at),
      listJobs: (sessionID: string) => [...jobs.values()].filter((j) => j.sessionID === sessionID),
      all: () => [...jobs.values()],
      markFired: vi.fn(() => Promise.resolve(undefined)),
      markAttempted: vi.fn(() => Promise.resolve(undefined)),
      postpone: vi.fn((job: ScheduledJob, nextAt: number) => {
        postponed.push(nextAt)
        job.retryAt = nextAt
        job.nextRunAt = nextAt
        return Promise.resolve(undefined)
      }),
      removeJobs: vi.fn((ids: readonly string[]) => {
        for (const id of ids) {
          removed.push(id)
          jobs.delete(id)
        }
        return Promise.resolve(undefined)
      }),
      forgetSession: vi.fn(() => undefined),
      flush: vi.fn(() => Promise.resolve(undefined)),
    }

    const ctx = {
      location: { directory: "/repo" },
      session: {
        get: vi.fn(() => Promise.resolve({ id: "s1", agent: "plan", location: { directory: "/repo" } })),
      },
      event: { on: () => () => undefined },
    } as unknown as Plugin.Context

    const continuation = createSchedulingContinuation({
      ctx,
      store: store as never,
      roles: {
        isSubagent: () => Promise.resolve(false),
        forget: () => undefined,
      },
      enabled: () => Promise.resolve(true),
      now: () => nowMs,
      locateSession: () => Promise.resolve({ kind: "found", directory: "/repo" }),
      notifySkipped: (_kind, sessionID) => {
        skipped.push(sessionID)
      },
    })

    try {
      await continuation.handle({ type: "session.execution.succeeded", data: { sessionID: "s1" } })
      expect(removed).toEqual(["job-aged"])
      expect(jobs.size).toBe(0)
      expect(postponed).toHaveLength(0)
      expect(skipped).toHaveLength(0)
    } finally {
      continuation.dispose()
    }
  })

  it("TK-2 & TK-3: providerSave trims id/baseURL before persisting and rejects non-object model entries", async () => {
    const saved: unknown[] = []
    let handlers: Record<string, (input: unknown) => Promise<unknown>> = {}
    const ctx = {
      location: { directory: "/repo" },
      session: { list: vi.fn(() => Promise.resolve({ data: [] })), get: vi.fn(), remove: vi.fn() },
      provider: { reload: vi.fn(() => Promise.resolve(undefined)) },
      model: { reload: vi.fn(() => Promise.resolve(undefined)) },
      rpc: {
        register: (_def: unknown, impl: Record<string, (input: unknown) => Promise<unknown>>) => {
          handlers = impl
          return Promise.resolve({ dispose: () => Promise.resolve() })
        },
      },
    } as unknown as Plugin.Context

    await registerToolkitRpc({
      ctx,
      scheduling: {} as never,
      stats: {} as never,
      subagents: {} as never,
      onSettingsSaved: () => Promise.resolve(undefined),
      providerService: {
        getProviders: () => Promise.resolve({ ok: true, providers: [] }),
        saveProvider: (provider: unknown) => {
          saved.push(provider)
          return Promise.resolve({ ok: true })
        },
        deleteProvider: () => Promise.resolve({ ok: true }),
        fetchAndMatchModels: () => Promise.resolve({ ok: true, models: [] }),
        rematchModel: (modelID: string) =>
          Promise.resolve({
            id: modelID,
            name: modelID,
            matched: true,
            limit: { context: 128000, output: 4096 },
            capabilities: { tools: true, input: ["text"], output: ["text"] },
          }),
      } as never,
    })

    const providerSave = handlers["providerSave"]
    expect(providerSave).toBeDefined()

    const badRes = await providerSave?.({
      provider: {
        id: "my-provider",
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: "https://api.example.com/v1" },
        models: { m1: null },
      },
    })
    expect(badRes).toEqual({ ok: false, error: "Invalid provider payload" })
    expect(saved).toHaveLength(0)

    const okRes = await providerSave?.({
      provider: {
        id: "  my-provider  ",
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: "  https://api.example.com/v1  " },
        models: { m1: { id: "m1", name: "M1", enabled: true } },
      },
    })
    expect(okRes).toEqual({ ok: true })
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({
      id: "my-provider",
      options: { baseURL: "https://api.example.com/v1" },
    })
  })

  it("TK-4: sessionsPrune falls back to settings retentionDays when retentionDays is 0", async () => {
    const DAY_MS = 24 * 60 * 60 * 1000
    const now = Date.now()
    const removedIDs: string[] = []
    let handlers: Record<string, (input: unknown) => Promise<unknown>> = {}
    const ctx = {
      location: { directory: "/repo" },
      storage: {
        get: () =>
          Promise.resolve({
            ...DEFAULT_SETTINGS,
            sessionCleanup: { ...DEFAULT_SETTINGS.sessionCleanup, retentionDays: 30 },
          }),
      },
      session: {
        list: vi.fn(() =>
          Promise.resolve({
            data: [
              {
                id: "s-5days",
                title: "5 days old",
                time: { created: now - 5 * DAY_MS, updated: now - 5 * DAY_MS },
              },
            ],
          }),
        ),
        get: vi.fn(() =>
          Promise.resolve({
            id: "s-5days",
            location: { directory: "/repo" },
            time: { created: now - 5 * DAY_MS, updated: now - 5 * DAY_MS },
          }),
        ),
        remove: vi.fn(({ sessionID }: { sessionID: string }) => {
          removedIDs.push(sessionID)
          return Promise.resolve(undefined)
        }),
      },
      rpc: {
        register: (_def: unknown, impl: Record<string, (input: unknown) => Promise<unknown>>) => {
          handlers = impl
          return Promise.resolve({ dispose: () => Promise.resolve() })
        },
      },
    } as unknown as Plugin.Context

    await registerToolkitRpc({
      ctx,
      scheduling: {} as never,
      stats: {} as never,
      subagents: {} as never,
      onSettingsSaved: () => Promise.resolve(undefined),
      providerService: {
        getProviders: () => Promise.resolve({ ok: true, providers: [] }),
        saveProvider: () => Promise.resolve({ ok: true }),
        deleteProvider: () => Promise.resolve({ ok: true }),
        fetchAndMatchModels: () => Promise.resolve({ ok: true, models: [] }),
        rematchModel: (modelID: string) =>
          Promise.resolve({
            id: modelID,
            name: modelID,
            matched: true,
            limit: { context: 128000, output: 4096 },
            capabilities: { tools: true, input: ["text"], output: ["text"] },
          }),
      } as never,
    })

    const sessionsPrune = handlers["sessionsPrune"]
    expect(sessionsPrune).toBeDefined()

    const res = (await sessionsPrune?.({ retentionDays: 0, dryRun: true })) as {
      readonly retentionDays: number
      readonly matchedCount: number
    }
    expect(res.retentionDays).toBe(30)
    expect(res.matchedCount).toBe(0)
    expect(removedIDs).toHaveLength(0)
  })
})
