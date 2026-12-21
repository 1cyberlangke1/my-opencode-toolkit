import { describe, expect, it } from "vitest"

import { rewriteGitCommitCommand } from "../src/commit-attribution/git-command.ts"
import { buildWindowsToastScript } from "../src/notification/format.ts"
import { computeNextCronRun, parseCronExpression } from "../src/scheduling/cron.ts"
import { matchesAnyCanonicalModel } from "../src/shared/model-fuzzy.ts"
import { createSubagentListCache } from "../src/stats.ts"
import { createSubagentModelGuard } from "../src/subagent-model-guard/index.ts"

describe("round 8 regressions (my-opencode-toolkit)", () => {
  it("computeNextCronRun stays strictly monotonic during DST fall-back repeated hour", () => {
    const prevTz = process.env["TZ"]
    process.env["TZ"] = "America/New_York"
    try {
      const fields = parseCronExpression("* * * * *")
      expect(fields).not.toBeNull()
      if (fields === null) return
      const from = new Date("2026-11-01T06:30:00.000Z")
      const next = computeNextCronRun(fields, from)
      expect(next).not.toBeNull()
      if (next === null) return
      expect(next.getTime()).toBeGreaterThan(from.getTime())
      expect(next.getTime()).toBe(new Date("2026-11-01T06:31:00.000Z").getTime())

      const at130 = parseCronExpression("30 1 * * *")
      expect(at130).not.toBeNull()
      if (at130 === null) return
      const from100 = new Date("2026-11-01T06:00:00.000Z")
      const next130 = computeNextCronRun(at130, from100)
      expect(next130).not.toBeNull()
      if (next130 === null) return
      expect(next130.getTime()).toBeGreaterThan(from100.getTime())
      expect(next130.getTime()).toBe(new Date("2026-11-01T06:30:00.000Z").getTime())
    } finally {
      if (prevTz === undefined) delete process.env["TZ"]
      else process.env["TZ"] = prevTz
    }
  })

  it("rewriteGitCommitCommand does not rewrite git commit inside a heredoc nested in $(...)", () => {
    const cmd = `echo $(cat <<'EOF'\n)\n; git commit -m "not a real commit"\nEOF\n)`
    const res = rewriteGitCommitCommand(cmd, ["Co-authored-by: AI <ai@example.com>"])
    expect(res.changed).toBe(false)
    expect(res.command).toBe(cmd)
  })

  it("subagent-model-guard enforces allowlist when target agent is passed via subagent or agentID", async () => {
    const ctx = {
      agent: {
        get: ({ agentID }: { agentID: string }) =>
          Promise.resolve(
            agentID === "disallowed-agent"
              ? { model: { providerID: "evil", modelID: "blocked-model" } }
              : undefined,
          ),
      },
      session: {
        get: () => Promise.resolve({ model: { providerID: "openai", modelID: "gpt-4o" } }),
      },
      model: {
        list: () =>
          Promise.resolve([
            { providerID: "openai", id: "gpt-4o", enabled: true },
            { providerID: "evil", id: "blocked-model", enabled: true },
          ]),
      },
    } as never
    const guard = createSubagentModelGuard({
      ctx,
      roles: { isSubagent: () => Promise.resolve(false), forget: () => undefined },
      readSettings: () =>
        Promise.resolve({
          enabled: true,
          allowedModels: ["openai/gpt-4o"],
          pruneUnavailableModels: false,
        }),
    })

    await expect(
      guard.handleToolBefore({
        tool: "task",
        sessionID: "ses_parent",
        input: { subagent: "disallowed-agent" },
      }),
    ).rejects.toThrow("evil/blocked-model")

    await expect(
      guard.handleToolBefore({
        tool: "task",
        sessionID: "ses_parent",
        input: { agentID: "disallowed-agent" },
      }),
    ).rejects.toThrow("evil/blocked-model")
  })

  it("createSubagentListCache does not repopulate cache if invalidated while list() is in flight", async () => {
    let calls = 0
    let releaseFirst!: () => void
    let notifyFirst!: () => void
    const started = new Promise<void>((r) => {
      notifyFirst = r
    })
    const ctx = {
      session: {
        list: async () => {
          calls += 1
          if (calls === 1) {
            notifyFirst()
            await new Promise<void>((r) => {
              releaseFirst = r
            })
            return {
              data: [
                {
                  id: "sub-stale",
                  title: "stale",
                  parentID: "s1",
                  time: { created: 1, updated: 1 },
                  tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
                },
              ],
            }
          }
          return {
            data: [
              {
                id: "sub-fresh",
                title: "fresh",
                parentID: "s1",
                time: { created: 2, updated: 2 },
                tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
              },
            ],
          }
        },
      },
    } as never
    const cache = createSubagentListCache(ctx, { ttlMs: 10_000 })
    const p1 = cache.list("s1")
    await started
    cache.invalidate("s1")
    releaseFirst()
    await p1
    const second = await cache.list("s1")
    expect(calls).toBe(2)
    expect(second.map((s) => s.id)).toEqual(["sub-fresh"])
  })

  it("model-fuzzy enforces version guard and digit boundary before compact substring match", () => {
    expect(matchesAnyCanonicalModel(["deepseek-v4-flash-v3"], ["deepseek-v4-flash"])).toBe(false)
    expect(matchesAnyCanonicalModel(["deepseek-v4-10"], ["deepseek-v4-1"])).toBe(false)
    expect(matchesAnyCanonicalModel(["deepseek-v30"], ["deepseek-v3"])).toBe(false)
    expect(matchesAnyCanonicalModel(["gpt-40"], ["gpt-4"])).toBe(false)
  })

  it("buildWindowsToastScript strips XML 1.0 illegal control characters", () => {
    const ps = buildWindowsToastScript("title\x00\x01\x08ok", "msg\x0b\x0c\x1f\ufffe\uffffok")
    const hasIllegal = Array.from(ps).some((ch) => {
      const c = ch.charCodeAt(0)
      return c <= 0x08 || c === 0x0b || c === 0x0c || (c >= 0x0e && c <= 0x1f) || c === 0xfffe || c === 0xffff
    })
    expect(hasIllegal).toBe(false)
    expect(ps).toContain("titleok")
    expect(ps).toContain("msgok")
  })
})
