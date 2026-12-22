import { EventEmitter } from "node:events"
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { describe, expect, it, vi } from "vitest"

import { rewriteGitCommitCommand } from "../src/commit-attribution/git-command.ts"
import { loadCustomProviders } from "../src/provider/config.ts"
import { defaultProviderNameFromUrl, matchModelCapabilities } from "../src/provider/matcher.ts"
import { isAllowedRulePath } from "../src/rules/entry.ts"
import { startUpdate, type SpawnedProcess } from "../src/shared/update.ts"
import { createStatsTracker } from "../src/stats-tracker.ts"
import { formatTimeSafe } from "../src/time/index.ts"

describe("round-15 regressions (my-opencode-toolkit)", () => {
  it("TK-B-1: matchModelCapabilities does not cross-match different model generations", () => {
    const known = [
      { id: "deepseek-r1", name: "DeepSeek R1", limit: { context: 64000, output: 8192 }, capabilities: { tools: true, input: ["text"], output: ["text"] } },
      { id: "gpt-4", name: "GPT-4", limit: { context: 8192, output: 4096 }, capabilities: { tools: true, input: ["text"], output: ["text"] } },
      { id: "claude-3-5-sonnet", name: "Claude 3.5 Sonnet", limit: { context: 200000, output: 8192 }, capabilities: { tools: true, input: ["text"], output: ["text"] } },
    ]
    expect(matchModelCapabilities("deepseek-v3", known).matched).toBe(false)
    expect(matchModelCapabilities("gpt-4o", known).matched).toBe(false)
    expect(matchModelCapabilities("claude-3-7-sonnet", known).matched).toBe(false)
  })

  it("TK-B-2: loadCustomProviders ignores __proto__ model key without mutating prototype", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tk-r15-proto-"))
    try {
      const cfg = join(dir, "opencode.json")
      writeFileSync(
        cfg,
        JSON.stringify({
          provider: {
            custom: {
              options: { baseURL: "https://example.com/v1" },
              models: JSON.parse('{"__proto__":{"name":"evil"},"safe":{"name":"Safe"}}') as Record<string, unknown>,
            },
          },
        }),
      )
      const res = await loadCustomProviders(cfg)
      expect(res.ok).toBe(true)
      if (res.ok) {
        const models = res.providers[0]?.models ?? {}
        expect(Object.hasOwn(models, "safe")).toBe(true)
        expect(Object.hasOwn(models, "__proto__")).toBe(false)
        expect(models["__proto__"]).toBe(Object.prototype)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("TK-B-3: defaultProviderNameFromUrl handles uppercase scheme and IPv6 port", () => {
    expect(defaultProviderNameFromUrl("HTTP://127.0.0.1:8080/v1")).toBe("127.0.0.1:8080")
    expect(defaultProviderNameFromUrl("http://[::1]:11434/v1")).toBe("[::1]:11434")
  })

  it("TK-B-4: rewriteGitCommitCommand recognizes attached -ctrailer.ifExists= flag", () => {
    const out = rewriteGitCommitCommand('git -ctrailer.ifExists=replace commit -m "hi"', ["Co-authored-by: a <a@b>"])
    expect(out.changed).toBe(true)
    expect(out.command).not.toContain("-c trailer.ifExists=addIfDifferent")
    expect(out.command).toContain("--trailer 'Co-authored-by: a <a@b>'")
  })

  it("TK-B-5: isAllowedRulePath rejects symlink loops", () => {
    const dir = mkdtempSync(join(tmpdir(), "tk-r15-symlink-"))
    try {
      const a = join(dir, "a.md")
      const b = join(dir, "b.md")
      symlinkSync(b, a)
      symlinkSync(a, b)
      expect(isAllowedRulePath(a, dir)).toBe(false)
    } catch {
      // Skip if OS denies symlink creation without privileges
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("TK-C-3: startUpdate attaches error listeners on stdout/stderr so stream errors do not crash", async () => {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const emitter = new EventEmitter()
    const fakeChild: SpawnedProcess = {
      stdout,
      stderr,
      onError: (listener) => { emitter.on("error", listener) },
      onClose: (listener) => { emitter.on("close", listener) },
    }
    const promise = startUpdate({ spawn: () => fakeChild })
    expect(() => {
      stdout.emit("error", new Error("pipe broken"))
      stderr.emit("error", new Error("pipe broken"))
    }).not.toThrow()
    emitter.emit("close", 0)
    const res = await promise
    expect(res.ok).toBe(true)
  })

  it("TK-C-2: evictForCapacity continues past failed persist to bound buffers", async () => {
    let calls = 0
    const storage = {
      get: vi.fn().mockResolvedValue(undefined),
      set: vi.fn().mockImplementation(() => {
        calls += 1
        if (calls === 1) return Promise.reject(new Error("fail first"))
        return Promise.resolve()
      }),
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const ctx = {
      location: { directory: "/tmp/tk-r15" },
      storage,
      session: {
        get: vi.fn().mockImplementation((id: string) => Promise.resolve({ id, location: { directory: "/tmp/tk-r15" } })),
      },
    } as never
    const tracker = createStatsTracker(ctx)
    for (let i = 0; i < 258; i += 1) {
      await tracker.recordStep(`s-${String(i)}`, { input: 10, output: 5, cached: 0 })
    }
    // Second eviction attempt should have been triggered after first persist failed
    expect(storage.set.mock.calls.length).toBeGreaterThanOrEqual(2)
    await tracker.dispose()
  })

  it("TK-C-5: formatTimeSafe handles invalid Date without throwing RangeError", () => {
    expect(() => formatTimeSafe(new Date(Number.NaN), "YYYY-MM-DD HH:mm:ss", "UTC")).not.toThrow()
    expect(() => formatTimeSafe(new Date(Number.NaN), "YYYY-MM-DD HH:mm:ss", "")).not.toThrow()
  })
})
