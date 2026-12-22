import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { afterEach, describe, expect, it } from "vitest"

import { scanCommand } from "../src/commit-attribution/shell-scan.ts"
import { saveCustomProvider } from "../src/provider/config.ts"
import { isAllowedRulePath } from "../src/rules/entry.ts"
import { createStatsTracker } from "../src/stats-tracker.ts"
import { loadStats, saveStats } from "../src/stats-store.ts"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function makeStatsFixture(messages: unknown[]) {
  const data = new Map<string, unknown>()
  const storage = {
    get: (key: string) => Promise.resolve(data.get(key)),
    set: (key: string, value: unknown) => {
      data.set(key, value)
      return Promise.resolve()
    },
    remove: (key: string) => {
      data.delete(key)
      return Promise.resolve()
    },
    scan: (opts: { prefix: string }) =>
      Promise.resolve({
        entries: [...data.entries()]
          .filter(([k]) => k.startsWith(opts.prefix))
          .map(([k, v]) => ({ key: k, value: v })),
      }),
  }
  const location = { directory: "/proj" }
  const ctx = {
    storage,
    location,
    session: {
      get: (input: { sessionID: string }) => Promise.resolve({ id: input.sessionID, location }),
      context: () => Promise.resolve(messages),
    },
  } as unknown as Plugin.Context
  return { ctx, storage }
}

describe("Round-6 regressions (RED -> GREEN)", () => {
  it("#1 P1 isAllowedRulePath rejects .md symlink pointing to package.json or .env inside root", () => {
    const root = makeTempDir("r6-rule-ext-")
    const home = makeTempDir("r6-rule-home-")
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") }

    writeFileSync(join(root, "package.json"), "{}\n", "utf8")
    writeFileSync(join(root, ".env"), "SECRET=1\n", "utf8")
    writeFileSync(join(root, "real.md"), "# ok\n", "utf8")

    const linkPkg = join(root, "sneaky-pkg.md")
    const linkEnv = join(root, "sneaky-env.md")
    const linkMd = join(root, "ok-link.md")
    try {
      symlinkSync(join(root, "package.json"), linkPkg)
      symlinkSync(join(root, ".env"), linkEnv)
      symlinkSync(join(root, "real.md"), linkMd)
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return
      throw error
    }

    expect(isAllowedRulePath(linkPkg, root, env)).toBe(false)
    expect(isAllowedRulePath(linkEnv, root, env)).toBe(false)
    expect(isAllowedRulePath(linkMd, root, env)).toBe(true)
  })

  it("#2 P1 isAllowedRulePath rejects dangling symlinks pointing outside allowed roots and handles symlink loops", () => {
    const root = makeTempDir("r6-rule-dangling-root-")
    const outside = makeTempDir("r6-rule-dangling-outside-")
    const home = makeTempDir("r6-rule-dangling-home-")
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") }

    const absDangling = join(root, "dangling-abs.md")
    try {
      symlinkSync(join(outside, "missing.md"), absDangling)
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return
      throw error
    }
    expect(isAllowedRulePath(absDangling, root, env)).toBe(false)

    const relDangling = join(root, "dangling-rel.md")
    symlinkSync(join("..", basename(outside), "missing.md"), relDangling)
    expect(isAllowedRulePath(relDangling, root, env)).toBe(false)

    // Symlink loop must terminate cleanly without hanging or throwing
    const loopA = join(root, "loop-a.md")
    const loopB = join(root, "loop-b.md")
    symlinkSync(loopB, loopA)
    symlinkSync(loopA, loopB)
    expect(typeof isAllowedRulePath(loopA, root, env)).toBe("boolean")
  })

  it("#3a P2 statsForPanel does not resurrect stale stored.lastInput when recordCompaction cleared it in memory", async () => {
    const sessionID = "ses_r6_compact_mem"
    const { ctx, storage } = makeStatsFixture([
      {
        type: "assistant",
        tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
        content: [],
      },
      { type: "compaction", status: "completed" },
    ])
    await saveStats(storage, sessionID, {
      steps: 1,
      input: 1000,
      output: 100,
      cached: 0,
      lastInput: 1000,
      tools: {},
    })

    const tracker = createStatsTracker(ctx)
    try {
      await tracker.recordCompaction(sessionID)
      const panel = await tracker.statsForPanel(sessionID)
      expect(panel.lastInput).toBeUndefined()
      expect((await loadStats(storage, sessionID))?.lastInput).toBeUndefined()
    } finally {
      await tracker.dispose()
    }
  })

  it("#3b P2 statsForPanel does not resurrect stale stored.lastInput when buildStats cleared it after compaction", async () => {
    const sessionID = "ses_r6_compact_cold"
    const { ctx, storage } = makeStatsFixture([
      {
        type: "assistant",
        tokens: { input: 50000, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
        content: [],
      },
      { type: "compaction", status: "completed" },
    ])
    await saveStats(storage, sessionID, {
      steps: 1,
      input: 50000,
      output: 200,
      cached: 0,
      lastInput: 50000,
      tools: {},
    })

    const tracker = createStatsTracker(ctx)
    try {
      const panel = await tracker.statsForPanel(sessionID)
      expect(panel.lastInput).toBeUndefined()
      expect((await loadStats(storage, sessionID))?.lastInput).toBeUndefined()
    } finally {
      await tracker.dispose()
    }
  })

  it("#4 P2 saveCustomProvider preserves inline JSONC comments inside existing limit and capabilities", async () => {
    const dir = makeTempDir("r6-provider-jsonc-")
    const configPath = join(dir, "opencode.jsonc")
    writeFileSync(
      configPath,
      [
        "{",
        '  "provider": {',
        '    "custom": {',
        '      "npm": "@ai-sdk/openai-compatible",',
        '      "name": "Custom",',
        '      "options": { "baseURL": "https://api.example.com/v1" },',
        '      "models": {',
        '        "m1": {',
        '          "name": "Model 1",',
        '          "limit": {',
        "            // keep-limit-comment",
        '            "context": 32000,',
        '            "output": 4096,',
        '            "extraLimit": 123',
        "          },",
        '          "capabilities": {',
        "            // keep-caps-comment",
        '            "tools": true,',
        '            "input": ["text"],',
        '            "output": ["text"],',
        '            "extraCap": true',
        "          }",
        "        }",
        "      }",
        "    }",
        "  }",
        "}",
      ].join("\n"),
      "utf8",
    )

    const result = await saveCustomProvider(configPath, {
      id: "custom",
      npm: "@ai-sdk/openai-compatible",
      name: "Custom",
      options: { baseURL: "https://api.example.com/v1" },
      models: {
        m1: {
          id: "m1",
          name: "Model 1 Updated",
          limit: { context: 64000, output: 8192 },
          capabilities: { tools: false, input: ["text", "image"], output: ["text"] },
        },
      },
    })
    expect(result.ok).toBe(true)

    const updated = readFileSync(configPath, "utf8")
    expect(updated).toContain("// keep-limit-comment")
    expect(updated).toContain("// keep-caps-comment")
    expect(updated).toContain('"extraLimit": 123')
    expect(updated).toContain('"extraCap": true')
    expect(updated).toContain('"context": 64000')
    expect(updated).toContain('"output": 8192')
    expect(updated).toContain('"tools": false')
  })

  it("#5 P2 scanCommand skips # comments containing ) inside $(...) and (...) at word boundaries", () => {
    const cmdSub = "echo $(echo hi # )\necho still-inside)"
    const resSub = scanCommand(cmdSub)
    expect(resSub.ok).toBe(true)
    expect(resSub.statements).toHaveLength(1)
    expect(resSub.statements[0]?.[0]?.value).toBe("echo")
    expect(resSub.statements[0]?.[1]?.value).toBe("$(echo hi # )\necho still-inside)")

    const subshell = "(echo hi # )\necho done)"
    const resShell = scanCommand(subshell)
    expect(resShell.ok).toBe(true)
    expect(resShell.statements).toHaveLength(1)
    expect(resShell.statements[0]?.[0]?.value).toBe(subshell)

    // Non-comment # (not at word boundary) should still work properly
    const paramLen = "echo $(echo ${#var})"
    const resParam = scanCommand(paramLen)
    expect(resParam.ok).toBe(true)
    expect(resParam.statements).toHaveLength(1)
    expect(resParam.statements[0]?.[1]?.value).toBe("$(echo ${#var})")

    // Top-level and double-quoted ${#var} / ${#arr[@]} must NOT be treated as a # comment
    const directParam = scanCommand("echo ${#var}")
    expect(directParam.ok).toBe(true)
    expect(directParam.statements).toHaveLength(1)
    expect(directParam.statements[0]?.[1]?.value).toBe("${#var}")

    const quotedParam = scanCommand('echo "${#arr[@]}" && git commit -m fix')
    expect(quotedParam.ok).toBe(true)
    expect(quotedParam.statements).toHaveLength(2)
  })
})
