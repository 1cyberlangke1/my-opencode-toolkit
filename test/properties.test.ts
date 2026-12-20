import { describe, expect, it } from "vitest"

import {
  DEFAULT_CRON_JITTER_CONFIG,
  cronToHuman,
  jitteredNextCronRunMs,
  nextCronRunMs,
  oneShotJitteredNextCronRunMs,
  parseCronExpression,
} from "../src/scheduling/cron.ts"
import {
  clampRetentionDays,
  deleteManagedSession,
  pruneExpiredSessions,
  type SessionApiLike,
} from "../src/sessions/index.ts"
import { buildStats, hitRatePercent } from "../src/stats.ts"
import {
  DEFAULT_COAUTHOR_EMAIL,
  DEFAULT_COAUTHOR_RULES,
  formatCoauthorTrailer,
  normalizeCoauthorRules,
  renderCoauthorTemplate,
  resolveCoauthorEmail,
} from "../src/shared/coauthor.ts"
import { parseBillingRules } from "../src/shared/billing-rules.ts"
import { displayWidth, truncateDisplayWidth } from "../src/shared/display-width.ts"
import { DEFAULT_SETTINGS, normalizeSettings } from "../src/shared/settings.ts"
import { capList } from "../src/tui/layout.ts"
import { formatAgo, formatCountdown, formatDateTime, formatIntervalSeconds } from "../src/tui/format.ts"
import { isValidTimezone } from "../src/time/index.ts"
import { rewriteGitCommitCommand } from "../src/commit-attribution/git-command.ts"
import { AttributionTracker, parseModelOverride } from "../src/commit-attribution/tracker.ts"
import { isRecurringTaskAged, parseStored, relocateStored, toStored } from "../src/scheduling/store-convert.ts"
import { createSchedulingStore } from "../src/scheduling/store-create.ts"
import { stripTrailingNulls } from "../src/shared/atomic-write.ts"
import { BoundedSet, addBounded, setBounded } from "../src/shared/bounded.ts"
import { diagnostic, diagnosticResult, renderDiagnostic } from "../src/shared/diagnostic.ts"
import { fitSingleLine } from "../src/shared/display-width.ts"
import { dispatchEvent, isHandledEventType, isIdleEvent, readEventSessionID } from "../src/shared/events.ts"
import { formatTokens, truncate } from "../src/shared/format.ts"
import { runSerial } from "../src/shared/serial.ts"
import { hideTools } from "../src/shared/tool-filter.ts"
import { checkLatestVersion } from "../src/shared/update.ts"
import { buildWindowsToastScript, escapeAppleScriptText, escapePowerShellSingleQuotedText, escapeXmlText } from "../src/notification/format.ts"
import { createNotifier } from "../src/notification/index.ts"
import { createLoopScheduler } from "../src/scheduling/loops.ts"
import { countdownColor, dim, hitRateColor } from "../src/tui/color.ts"
import { parseIntervalSeconds } from "../src/tui/format.ts"
import { auditSettingsTabs, stepLinear } from "../src/tui/settings/kit-types.ts"
import { parseRuleKeywords } from "../src/tui/settings/tabs.ts"
import type { ScannableStore } from "../src/shared/json.ts"
import type { Plugin } from "@opencode/plugin"

/** Deterministic Mulberry32 PRNG for reproducible property-based tests. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1))
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)] as T
}

function randString(rng: () => number, alphabet: string, maxLen: number): string {
  const len = randInt(rng, 0, maxLen)
  let out = ""
  for (let i = 0; i < len; i += 1) {
    out += alphabet.charAt(Math.floor(rng() * alphabet.length))
  }
  return out
}

const ADVERSARIAL_NUMBERS: readonly number[] = [
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  0,
  -0,
  -0.4,
  -0.5,
  -1,
  -100,
  0.4,
  0.9,
  1,
  Number.MAX_SAFE_INTEGER,
  Number.MIN_SAFE_INTEGER,
  Number.MAX_SAFE_INTEGER + 2,
  1e20,
]

type SessionItem = Awaited<ReturnType<SessionApiLike["list"]>>["data"][number]

function makeSession(id: string, updatedMs: number, opts?: { readonly busy?: number; readonly idle?: number; readonly directory?: string }): SessionItem {
  return {
    id,
    projectID: "proj_prop",
    title: id,
    location: { directory: opts?.directory ?? "/repo" },
    time: {
      created: new Date(updatedMs - 10_000).toISOString(),
      updated: new Date(updatedMs).toISOString(),
      ...(opts?.busy !== undefined ? { busy: new Date(opts.busy).toISOString() } : {}),
      ...(opts?.idle !== undefined ? { idle: new Date(opts.idle).toISOString() } : {}),
    },
    tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
  } as unknown as SessionItem
}

describe("property-based invariants & counterexample regressions", () => {
  it("1. cron parser, humanizer, and jitter bounds", () => {
    // Explicit counterexample regressions
    expect(parseCronExpression("*/999999999999999999999999999 * * * *")).toBeNull()
    expect(parseCronExpression("0 */999999999999999999999 * * *")).toBeNull()
    expect(parseCronExpression("1-5/999 * * * *")).toBeNull()
    expect(cronToHuman("99 99 * * *")).toBe("99 99 * * *")
    expect(cronToHuman("60 * * * *")).toBe("60 * * * *")
    expect(cronToHuman("0 25 * * *")).toBe("0 25 * * *")

    const from = Date.UTC(2026, 0, 1, 12, 0, 0)
    const base = nextCronRunMs("0 * * * *", from)
    expect(base).not.toBeNull()
    if (base === null) return

    const badTaskIds = ["-fffffff", "+fffffff", " fffff", "\tfffff", "-1", "+1", "not-hex", "", "   ", "-0"]
    for (const id of badTaskIds) {
      const recurring = jitteredNextCronRunMs("0 * * * *", from, id)
      expect(recurring).toBe(base)
      const oneShot = oneShotJitteredNextCronRunMs("0 * * * *", from, id)
      expect(oneShot).toBe(base)
    }

    // Seeded fuzzing of valid cron schedules & taskIds
    const rng = mulberry32(0x1337c0de)
    const crons = ["* * * * *", "*/5 * * * *", "0 * * * *", "30 14 * * *", "0 9 * * 1-5", "15 */2 * * *"]
    const hexChars = "0123456789abcdefABCDEF+- \t\r\nxyz"
    for (let i = 0; i < 200; i += 1) {
      const expr = pick(rng, crons)
      const taskId = randString(rng, hexChars, 12)
      const t0 = from + randInt(rng, 0, 7 * 86_400_000)
      const next = nextCronRunMs(expr, t0)
      expect(next).not.toBeNull()
      if (next === null) continue
      expect(next).toBeGreaterThan(t0)

      const jNext = jitteredNextCronRunMs(expr, t0, taskId)
      expect(jNext).not.toBeNull()
      if (jNext !== null) {
        expect(jNext).toBeGreaterThanOrEqual(next)
        expect(jNext - next).toBeLessThanOrEqual(DEFAULT_CRON_JITTER_CONFIG.recurringCapMs)
      }

      const osNext = oneShotJitteredNextCronRunMs(expr, t0, taskId)
      expect(osNext).not.toBeNull()
      if (osNext !== null) {
        expect(osNext).toBeGreaterThan(t0)
        expect(osNext).toBeLessThanOrEqual(next)
      }
    }

    // Timezone validity (empty string represents host timezone in src/time/index.ts)
    expect(isValidTimezone("Asia/Tokyo")).toBe(true)
    expect(isValidTimezone("UTC")).toBe(true)
    expect(isValidTimezone("Not/A_Real_Zone")).toBe(false)
    expect(isValidTimezone("")).toBe(true)
  })

  it("2. session prune concurrency sanitization & fail-closed delete", async () => {
    const now = Date.UTC(2026, 11, 19, 12, 0, 0)
    const oldMs = now - 60 * 86_400_000

    for (const badConcurrency of ADVERSARIAL_NUMBERS) {
      const removed: string[] = []
      const pool = [makeSession("s1", oldMs), makeSession("s2", oldMs), makeSession("s3", oldMs)]
      const api: SessionApiLike = {
        list: (input) =>
          Promise.resolve({
            data: input?.archived === true ? [] : pool,
            cursor: { previous: null, next: null },
          }),
        get: ({ sessionID }) => {
          const found = pool.find((item) => item.id === sessionID)
          return found !== undefined ? Promise.resolve(found) : Promise.reject(new Error("missing"))
        },
        remove: ({ sessionID }) => {
          removed.push(sessionID)
          return Promise.resolve()
        },
      }

      const res = await pruneExpiredSessions(api, {
        retentionDays: 30,
        nowMs: now,
        concurrency: badConcurrency,
      })
      expect(res.ok).toBe(true)
      expect(res.matchedCount).toBe(3)
      expect(res.deletedIDs.length).toBe(3)
      expect(res.deletedIDs.length).toBeLessThanOrEqual(res.matchedCount)
      expect(removed.length).toBe(3)
    }

    // Fail-closed delete when sessionApi.get() rejects
    let removeCalled = false
    const failingGetApi: SessionApiLike = {
      list: () => Promise.resolve({ data: [], cursor: { previous: null, next: null } }),
      get: () => Promise.reject(new Error("network error")),
      remove: () => {
        removeCalled = true
        return Promise.resolve()
      },
    }
    const delRes = await deleteManagedSession(failingGetApi, "ses_target")
    expect(delRes.ok).toBe(false)
    expect(removeCalled).toBe(false)

    // Retention clamp invariants
    for (const v of ADVERSARIAL_NUMBERS) {
      const clamped = clampRetentionDays(v)
      expect(Number.isInteger(clamped)).toBe(true)
      expect(clamped).toBeGreaterThanOrEqual(1)
      expect(clamped).toBeLessThanOrEqual(365)
    }
  })

  it("3. multi-location ownership isolation in session prune", async () => {
    const now = Date.UTC(2026, 11, 19, 12, 0, 0)
    const oldMs = now - 60 * 86_400_000
    const sA = makeSession("ses_a", oldMs, { directory: "/repo-a" })
    const sB = makeSession("ses_b", oldMs, { directory: "/repo-b" })
    const api: SessionApiLike = {
      list: (input) =>
        Promise.resolve({
          data: input?.archived === true ? [] : [sA, sB],
          cursor: { previous: null, next: null },
        }),
      get: ({ sessionID }) => Promise.resolve(sessionID === "ses_a" ? sA : sB),
      remove: () => Promise.resolve(),
    }
    const res = await pruneExpiredSessions(api, {
      retentionDays: 30,
      nowMs: now,
      excludeSessionIDs: ["ses_b"],
    })
    expect(res.deletedIDs).toEqual(["ses_a"])
    expect(res.skippedRunning).toBe(1)
  })

  it("4. settings normalization idempotency & interval bounds", () => {
    const rng = mulberry32(0xbeef1234)
    const garbageInputs: readonly unknown[] = [
      null,
      undefined,
      42,
      "invalid",
      [],
      { time: { intervalSeconds: Number.MAX_SAFE_INTEGER } },
      { time: { intervalSeconds: Number.POSITIVE_INFINITY } },
      { time: { intervalSeconds: Number.NaN } },
      { time: { intervalSeconds: -100 } },
      { time: { intervalSeconds: 1e20 } },
      { time: { intervalSteps: Number.MAX_SAFE_INTEGER + 10 } },
      { sessionCleanup: { retentionDays: Number.NaN } },
      { commitAttribution: { rules: "not-an-array" } },
    ]
    for (const raw of garbageInputs) {
      const normalized = normalizeSettings(raw)
      const twice = normalizeSettings(normalized)
      expect(twice).toEqual(normalized)
      expect(Number.isSafeInteger(normalized.time.intervalSeconds)).toBe(true)
      expect(normalized.time.intervalSeconds).toBeLessThanOrEqual(30 * 86_400)
      expect(normalized.time.intervalSeconds).toBeGreaterThanOrEqual(30)
    }

    for (let i = 0; i < 100; i += 1) {
      const raw = {
        enabled: rng() > 0.5,
        time: {
          intervalSeconds: pick(rng, [...ADVERSARIAL_NUMBERS, 30, 300, 3600]),
          intervalSteps: pick(rng, [...ADVERSARIAL_NUMBERS, 1, 5, 10]),
        },
      }
      const norm = normalizeSettings(raw)
      expect(normalizeSettings(norm)).toEqual(norm)
    }
    expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS)
  })

  it("5. stats hitRatePercent & buildStats conservation", async () => {
    for (const a of ADVERSARIAL_NUMBERS) {
      for (const b of ADVERSARIAL_NUMBERS) {
        const rate = hitRatePercent(a, b)
        expect(Number.isFinite(rate)).toBe(true)
        expect(rate).toBeGreaterThanOrEqual(0)
        expect(rate).toBeLessThanOrEqual(100)
      }
    }

    const fakeCtx = {
      session: {
        context: () =>
          Promise.resolve([
            {
              type: "assistant",
              tokens: {
                input: Number.NaN,
                output: Number.POSITIVE_INFINITY,
                reasoning: -50,
                cache: { read: Number.NaN, write: Number.NEGATIVE_INFINITY },
              },
              content: [],
            },
            {
              type: "assistant",
              tokens: {
                input: 100,
                output: 20,
                reasoning: 5,
                cache: { read: 40, write: 10 },
              },
              content: [],
            },
          ]),
      },
    } as unknown as Plugin.Context

    const stats = await buildStats(fakeCtx, "ses_test")
    expect(stats).toBeDefined()
    expect(stats?.input).toBe(150)
    expect(stats?.output).toBe(25)
    expect(stats?.cached).toBe(40)
    expect(Number.isFinite(stats?.input)).toBe(true)
    expect(Number.isFinite(stats?.output)).toBe(true)
    expect(Number.isFinite(stats?.cached)).toBe(true)
  })

  it("6. billing-rules rejects negative rounding bypass (-0.4)", () => {
    const parsed = parseBillingRules([
      {
        id: "neg-window",
        kind: "time-window",
        modelPattern: "claude",
        windows: [
          {
            startMinuteUtc: -0.4,
            endMinuteUtc: 60,
            label: "peak",
          },
        ],
      },
    ])
    expect(parsed.length).toBe(0)
  })

  it("7. TUI capList, formatters, and displayWidth/truncate invariants", () => {
    const items = [1, 2, 3, 4, 5]
    for (const max of ADVERSARIAL_NUMBERS) {
      const capped = capList(items, max)
      expect(Number.isFinite(capped.hidden)).toBe(true)
      expect(capped.hidden).toBeGreaterThanOrEqual(0)
      expect(capped.visible.length + capped.hidden).toBe(items.length)
    }

    for (const n of ADVERSARIAL_NUMBERS) {
      expect(formatCountdown(n)).not.toContain("NaN")
      expect(formatIntervalSeconds(n)).not.toContain("NaN")
      expect(formatDateTime(n)).not.toContain("NaN")
      expect(formatAgo(n, 1000)).not.toContain("NaN")
    }

    const rng = mulberry32(0xabcd5678)
    const alphabet = "abcXYZ012345 中文测试日本語🚀⏰\u0301\t "
    for (let i = 0; i < 200; i += 1) {
      const text = randString(rng, alphabet, 40)
      const width = randInt(rng, 0, 30)
      const truncated = truncateDisplayWidth(text, width)
      expect(displayWidth(truncated)).toBeLessThanOrEqual(width)
    }
  })

  it("8. coauthor trailer single-line & injection-free + git command attribution", () => {
    const injected = formatCoauthorTrailer("alice\r\nCo-authored-by: evil <x@y>", "a@b.com\nX-Inject: 1")
    expect(injected).toBeDefined()
    expect(injected).not.toMatch(/[\r\n\0]/)
    expect(injected?.split("\n")).toHaveLength(1)
    expect(formatCoauthorTrailer("<<<>>>\r\n", "a@b.com")).toBeUndefined()
    expect(formatCoauthorTrailer("alice", "<>\r\n ")).toBeUndefined()

    const rng = mulberry32(0x98765432)
    const chars = "abc<>\r\n\0@._- "
    for (let i = 0; i < 150; i += 1) {
      const name = randString(rng, chars, 25)
      const email = randString(rng, chars, 25)
      const trailer = formatCoauthorTrailer(name, email)
      if (trailer !== undefined) {
        expect(trailer.startsWith("Co-authored-by: ")).toBe(true)
        expect(trailer.endsWith(">")).toBe(true)
        expect(trailer).not.toMatch(/[\r\n\0]/)
        expect(trailer.match(/</g)?.length).toBe(1)
        expect(trailer.match(/>/g)?.length).toBe(1)
      }
    }

    expect(resolveCoauthorEmail(DEFAULT_COAUTHOR_RULES, "unknown-xyz", DEFAULT_COAUTHOR_EMAIL)).toBe(DEFAULT_COAUTHOR_EMAIL)
    expect(renderCoauthorTemplate("opencode-{model}", { modelID: "org/my-model" })).toBe("opencode-my-model")
    expect(normalizeCoauthorRules("bad", DEFAULT_COAUTHOR_RULES)).toEqual(DEFAULT_COAUTHOR_RULES)

    expect(rewriteGitCommitCommand("echo hello", ["Co-authored-by: a <a@b.com>"]).changed).toBe(false)
    expect(rewriteGitCommitCommand("git commit -m 'hi'", ["Co-authored-by: a <a@b.com>"]).changed).toBe(true)
  })

  it("9. scheduling store-convert, isRecurringTaskAged bounds, and postpone finite guard", async () => {
    const task = {
      id: "abcd1234",
      sessionID: "ses_prop",
      cron: "0 * * * *",
      prompt: "check",
      createdAt: 1_000_000,
      recurring: true as const,
      durable: true as const,
    }
    for (const badAge of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, -100, 0]) {
      expect(isRecurringTaskAged(task, 999_999_999_999, badAge)).toBe(false)
    }
    expect(isRecurringTaskAged(task, Number.NaN, 1000)).toBe(false)
    expect(isRecurringTaskAged(task, 1_001_000, 1000)).toBe(true)

    const rng = mulberry32(0x2026b201)
    for (let i = 0; i < 80; i += 1) {
      const id = randString(rng, "0123456789abcdef", 8) || "a1"
      const sessionID = `ses_${String(i)}`
      const dir = `/repo/${String(randInt(rng, 1, 5))}`
      const stored = toStored({ ...task, id, sessionID, createdAt: randInt(rng, 1, 10_000_000) }, dir, i % 2 === 0 ? "ws_1" : undefined)
      const reparsed = parseStored(stored)
      expect(reparsed).toEqual(stored)
      if (reparsed !== null) {
        const moved = relocateStored(reparsed, { directory: "/moved", workspaceID: "ws_2" })
        expect(moved.directory).toBe("/moved")
        expect(moved.workspaceID).toBe("ws_2")
        expect(moved.id).toBe(reparsed.id)
        expect(moved.sessionID).toBe(reparsed.sessionID)
      }
    }

    const mem = new Map<string, unknown>()
    const backing: ScannableStore = {
      get: (key) => Promise.resolve(mem.get(key)),
      set: (key, value) => {
        mem.set(key, value)
        return Promise.resolve()
      },
      remove: (key) => {
        mem.delete(key)
        return Promise.resolve()
      },
      scan: ({ prefix }) =>
        Promise.resolve({
          entries: [...mem.entries()]
            .filter(([k]) => k.startsWith(prefix))
            .map(([key, value]) => ({ key, value })),
          cursor: null,
        }),
    }
    const store = createSchedulingStore(backing, { directory: "/repo" })
    const added = await store.addJob({ sessionID: "ses_p", cron: "*/15 * * * *", prompt: "hi", durable: true })
    expect(added.ok).toBe(true)
    if (!added.ok) return
    const originalNext = added.job.nextRunAt
    for (const badAt of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      await store.postpone(added.job.id, badAt)
      expect(store.getJob(added.job.id)?.nextRunAt).toBe(originalNext)
    }
    await store.dispose()
  })

  it("10. git-command attached -m/--amend regression & rewrite idempotency", () => {
    const trailers = ["Co-authored-by: Model A <a@example.com>"]
    // Counterexample regression: -amfix already contains the message, so --amend must NOT be skipped
    expect(rewriteGitCommitCommand("git commit -amfix --amend", trailers).changed).toBe(false)
    expect(rewriteGitCommitCommand('git commit -m"fix" --amend', trailers).changed).toBe(false)
    expect(rewriteGitCommitCommand("git commit -ma --amend", trailers).changed).toBe(false)
    // Trailing m DOES consume next token
    expect(rewriteGitCommitCommand('git commit -am "fix typo"', trailers).changed).toBe(true)

    const rng = mulberry32(0x2026b202)
    const cmds = [
      "git commit -m 'hello'",
      "git commit -am 'world'",
      "cd /repo && git commit -m 'nested' && git push",
      "git -C /repo commit --author='A <a@b>' -m 'msg'",
      "git commit -amfix --amend",
      "git commit -m 'x' --amend",
      "echo git status",
      "cat <<'EOF'\ngit commit -m 'inside'\nEOF\ngit commit -m 'outside'",
    ]
    for (let i = 0; i < 120; i += 1) {
      const cmd = pick(rng, cmds)
      const once = rewriteGitCommitCommand(cmd, trailers)
      const twice = rewriteGitCommitCommand(once.command, trailers)
      // Rewrite must be idempotent
      expect(twice.changed).toBe(false)
      expect(twice.command).toBe(once.command)
    }
  })

  it("11. commit-attribution tracker isolation & parseModelOverride invariants", () => {
    expect(parseModelOverride("")).toBeUndefined()
    expect(parseModelOverride("   #variant")).toBeUndefined()
    expect(parseModelOverride("/model")).toBeUndefined()
    expect(parseModelOverride("provider/")).toBeUndefined()
    expect(parseModelOverride("provider/org/model#high")).toEqual({ providerID: "provider", modelID: "org/model" })
    expect(parseModelOverride("plain-model#low")).toEqual({ providerID: "", modelID: "plain-model" })

    const tracker = new AttributionTracker()
    const rng = mulberry32(0x2026b203)
    const sessions = ["s1", "s2", "s3"]
    for (let i = 0; i < 100; i += 1) {
      const sid = pick(rng, sessions)
      tracker.recordModel(sid, { providerID: "p", modelID: `m_${String(i)}` })
      if (i % 3 === 0) tracker.recordSubagent(sid, { agent: `a_${String(i)}` })
    }
    tracker.forget("s2")
    expect(tracker.getModel("s2")).toBeUndefined()
    expect(tracker.pendingSubagents("s2")).toEqual([])
    expect(tracker.getModel("s1")).toBeDefined()
    expect(tracker.getModel("s3")).toBeDefined()
  })

  it("12. stripTrailingNulls & hideTools own-property invariants", () => {
    const rng = mulberry32(0x2026b204)
    for (let i = 0; i < 100; i += 1) {
      const body = randString(rng, "abc{}\"01 \0", 30)
      const stripped = stripTrailingNulls(body)
      expect(stripTrailingNulls(stripped)).toBe(stripped)
      if (stripped.length > 0) expect(stripped.charCodeAt(stripped.length - 1)).not.toBe(0)
    }

    // Prototype properties must NOT be reported as removed
    const tools: Record<string, unknown> = { bash: {}, read: {} }
    expect(hideTools(tools, ["toString", "constructor", "valueOf"])).toEqual([])
    expect(hideTools(tools, ["bash"])).toEqual(["bash"])
    expect(hideTools(tools, ["bash"])).toEqual([])
    expect(Object.hasOwn(tools, "read")).toBe(true)
  })

  it("13. bounded containers enforce limit on NaN/non-positive limits & undefined keys", () => {
    const map = new Map<string | undefined, number>()
    setBounded(map, "a", 1, Number.NaN)
    expect(map.size).toBe(0)
    setBounded(map, undefined, 1, 2)
    setBounded(map, "b", 2, 2)
    setBounded(map, "c", 3, 2)
    expect(map.size).toBe(2)
    expect(map.has(undefined)).toBe(false)

    const set = new Set<string | undefined>()
    addBounded(set, "x", Number.POSITIVE_INFINITY)
    expect(set.size).toBe(0)
    addBounded(set, undefined, 2)
    addBounded(set, "a", 2)
    addBounded(set, "b", 2)
    expect(set.size).toBe(2)
    expect(set.has(undefined)).toBe(false)

    const bs = new BoundedSet<number>(Number.NaN)
    bs.add(1)
    bs.add(2)
    expect(bs.size).toBe(1)
    expect(bs.has(2)).toBe(true)

    const rng = mulberry32(0x2026b301)
    const bounded = new Map<number, number>()
    for (let i = 0; i < 300; i += 1) {
      const limit = pick(rng, [-3, 0, 1, 2, 5, 10, Number.NaN])
      setBounded(bounded, randInt(rng, 0, 15), i, limit)
      const expectedMax = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0
      expect(bounded.size).toBeLessThanOrEqual(expectedMax)
    }
  })

  it("14. color helpers always emit valid #rrggbb strings including on NaN/Infinity", () => {
    const hexRe = /^#[0-9a-f]{6}$/
    const rng = mulberry32(0x2026b302)
    const specialNums = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1e9, 0, 50, 100, 1e9]

    for (const v of specialNums) {
      expect(dim("#ef4444", v)).toMatch(hexRe)
      expect(hitRateColor(v)).toMatch(hexRe)
      expect(countdownColor(v)).toMatch(hexRe)
    }
    expect(dim("  #AABBCC  ", 0.5)).toBe("#555e66")
    expect(dim("invalid", 0.5)).toBe("#000000")
    expect(countdownColor(Number.NaN)).toBe("#ef4444")

    for (let i = 0; i < 200; i += 1) {
      const pct = rng() * 140 - 20
      const ms = rng() * 80 * 60_000 - 10 * 60_000
      expect(hitRateColor(pct)).toMatch(hexRe)
      expect(countdownColor(ms)).toMatch(hexRe)
      expect(dim("#123456", rng() * 3 - 1)).toMatch(hexRe)
    }
  })

  it("15. truncate, formatTokens & fitSingleLine respect non-finite budgets", () => {
    expect(truncate("abcdefgh", 5, Number.NaN)).toBe("abcde...")
    expect(truncate("abcdefgh", Number.POSITIVE_INFINITY)).toBe("abcdefgh")
    expect(truncate("abcdefgh", Number.NaN)).toBe("...")
    expect(fitSingleLine("hello world this is very long", Number.NaN)).toBe("hel…")
    expect(fitSingleLine("hello world this is very long", Number.POSITIVE_INFINITY)).toBe(
      "hello world this is very long",
    )
    expect(fitSingleLine("user@example.com.long.domain", 12.9)).toSatisfy(
      (s: string) => displayWidth(s) <= 12,
    )

    const rng = mulberry32(0x2026b303)
    for (let i = 0; i < 150; i += 1) {
      const text = randString(rng, "abc你好@.- ", 40)
      const budget = randInt(rng, 4, 24)
      expect(displayWidth(fitSingleLine(text, budget))).toBeLessThanOrEqual(budget)

      const val = (rng() - 0.5) * 10 ** randInt(rng, 0, 12)
      const formatted = formatTokens(val)
      expect(formatted).toMatch(/^-?\d+(?:\.\d)?[KMBTPE]?$/)
    }
  })

  it("16. notification escaping & Windows toast script stay strictly single-line", () => {
    const rng = mulberry32(0x2026b304)
    const alphabet = "abc'\"\\<>&\r\n\t; "
    for (let i = 0; i < 120; i += 1) {
      const title = randString(rng, alphabet, 40)
      const msg = randString(rng, alphabet, 60)
      const script = buildWindowsToastScript(title, msg)
      expect(script).not.toContain("\n")
      expect(script).not.toContain("\r")
      expect(escapePowerShellSingleQuotedText(title)).not.toMatch(/(?<!')'(?!')/)
      expect(escapeAppleScriptText(msg)).toBeTypeOf("string")
      expect(escapeXmlText(msg)).not.toMatch(/[<>]/)
    }
  })

  it("17. notifier survives clock rollback/NaN and non-string tool names", async () => {
    const sent: string[] = []
    let now = 10_000
    const ctx = {
      location: { directory: "/test" },
      session: {
        get: () => Promise.resolve({ title: "S", location: { directory: "/test" } }),
        context: () => Promise.resolve([]),
      },
    } as unknown as Plugin.Context
    const notifier = createNotifier({
      ctx,
      roles: { isSubagent: () => Promise.resolve(false), forget: () => undefined },
      settings: normalizeSettings({ ...DEFAULT_SETTINGS, lang: "en" }),
      send: (t) => {
        sent.push(t)
        return Promise.resolve()
      },
      now: () => now,
    })

    await notifier.handle({ type: "session.idle", data: { sessionID: "s1" } })
    expect(sent).toHaveLength(1)
    // Clock rolls backward: must not permanently suppress future notifications
    now = 5_000
    await notifier.handle({ type: "session.idle", data: { sessionID: "s1" } })
    expect(sent).toHaveLength(2)
    // NaN clock must not throw or poison cache
    now = Number.NaN
    await notifier.handle({ type: "session.idle", data: { sessionID: "s1" } })
    expect(sent).toHaveLength(3)
    // Non-string runtime tool name must not throw
    await expect(
      notifier.handleToolBefore({ tool: undefined as unknown as string, sessionID: "s1" }),
    ).resolves.toBeUndefined()
  })

  it("18. loop scheduler degrades sub-second, NaN, and negative intervals to dynamic", () => {
    const ctx = {
      location: { directory: "/work" },
      session: {
        get: () => Promise.resolve({ agent: "build" }),
        prompt: () => Promise.resolve(),
        synthetic: () => Promise.resolve(),
        context: () => Promise.resolve([]),
      },
    } as unknown as Plugin.Context
    const scheduler = createLoopScheduler({
      ctx,
      roles: { isSubagent: () => Promise.resolve(false), forget: () => undefined },
      shouldDefer: () => Promise.resolve(false),
    })

    for (const bad of [0, -1, 0.001, 0.5, 0.999, Number.NaN, Number.POSITIVE_INFINITY]) {
      const loop = scheduler.startLoop("s1", `p_${String(bad)}`, bad)
      expect(loop.mode).toBe("dynamic")
      expect(loop.intervalSeconds).toBeUndefined()
    }
    const ok = scheduler.startLoop("s1", "p_ok", 1)
    expect(ok.mode).toBe("fixed")
    expect(ok.intervalSeconds).toBe(1)
    scheduler.dispose()
  })

  it("19. settings pure helpers: parseRuleKeywords, parseIntervalSeconds, stepLinear, auditSettingsTabs", () => {
    const rng = mulberry32(0x2026b305)
    for (let i = 0; i < 120; i += 1) {
      const raw = randString(rng, "aAbBcC12,， \t", 30)
      const parsed = parseRuleKeywords(raw)
      const lower = parsed.map((k) => k.toLowerCase())
      expect(new Set(lower).size).toBe(parsed.length)
      expect(parseRuleKeywords(parsed.join(", "))).toEqual(parsed)

      const sec = randInt(rng, 30, 86_400)
      expect(parseIntervalSeconds(formatIntervalSeconds(sec))).toBe(sec)
    }

    expect(stepLinear(Number.NaN, 1, 1, 1, 100)).toBe(2)
    expect(stepLinear(10, 1, Number.NaN, 1, 100)).toBe(10)
    expect(
      auditSettingsTabs([
        { id: "   ", label: "Tab", rows: [{ kind: "header", id: "", label: "H" }] },
      ]),
    ).toEqual(expect.arrayContaining(["tab has empty id", "tab     has row with empty id"]))
  })

  it("20. update timeoutMs guard, events filtering, serial error isolation & diagnostic cleanliness", async () => {
    // Infinite / NaN timeout must not immediately fire 1ms abort
    const fetcher = (): Promise<Response> =>
      Promise.resolve(new Response(JSON.stringify({ version: "9.9.9" }), { status: 200 }))
    const resNaN = await checkLatestVersion({
      currentVersion: "0.1.0",
      fetcher,
      timeoutMs: Number.NaN,
      fresh: true,
    })
    expect(resNaN).toEqual({ kind: "update-available", currentVersion: "0.1.0", latestVersion: "9.9.9" })
    const resInf = await checkLatestVersion({
      currentVersion: "0.1.0",
      fetcher,
      timeoutMs: Number.POSITIVE_INFINITY,
      fresh: true,
    })
    expect(resInf).toEqual({ kind: "update-available", currentVersion: "0.1.0", latestVersion: "9.9.9" })

    // events invariants
    expect(isHandledEventType("session.idle")).toBe(true)
    expect(isHandledEventType("session.text.delta")).toBe(false)
    expect(readEventSessionID({ type: "x", data: { sessionID: "" } })).toBeUndefined()
    expect(isIdleEvent({ type: "session.status", data: { status: { type: "idle" } } })).toBe(true)
    const seen: string[] = []
    await dispatchEvent(
      [
        () => Promise.reject(new Error("fail")),
        () => {
          seen.push("ok")
          return Promise.resolve()
        },
      ],
      { type: "session.idle", data: { sessionID: "s1" } },
    )
    expect(seen).toEqual(["ok"])

    // serial error isolation
    const reg = new Map<string, Promise<unknown>>()
    await expect(runSerial(reg, "k", () => Promise.reject(new Error("e1")))).rejects.toThrow("e1")
    await expect(runSerial(reg, "k", () => Promise.resolve(42))).resolves.toBe(42)

    // diagnostic no explicit undefined keys
    const d = diagnostic({ tool: "t", code: "C", summary: "s" })
    expect(Object.keys(d)).toEqual(["tool", "code", "summary"])
    expect(renderDiagnostic(d)).toBe("ERROR: t: s (C)")
    const out = diagnosticResult(d, { ok: false })
    expect(out.metadata["error"]).toBe(true)
    expect(Object.keys(out.output)).toEqual(["ok", "error", "code"])
  })
})
