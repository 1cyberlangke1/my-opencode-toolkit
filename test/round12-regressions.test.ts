import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { describe, expect, it } from "vitest"

import { createCommitAttribution } from "../src/commit-attribution/index.ts"
import { discoverRules } from "../src/rules/discover.ts"
import { isWithinDirectory, readRuleFileEntry } from "../src/rules/entry.ts"
import { DEFAULT_COMMIT_ATTRIBUTION_SETTINGS } from "../src/shared/coauthor.ts"

describe("round-12 regressions (my-opencode-toolkit)", () => {
  it("TK-1: commit-attribution replaces top-level input.command when both input.command and input.args.command match", async () => {
    const beforeHooks: ((event: {
      readonly tool: string
      readonly sessionID: string
      readonly agent: string
      readonly id: string
      input: unknown
    }) => void | Promise<void>)[] = []
    const modelHooks: ((event: {
      readonly sessionID: string
      readonly agent: string
      readonly kind: string
      readonly model: { readonly id?: string; readonly providerID: string }
    }) => void)[] = []

    const ctx = {
      location: { directory: "/repo" },
      session: {
        get: () => Promise.resolve({ id: "s1", model: { providerID: "anthropic", id: "claude-sonnet-4" } }),
        messages: () => Promise.resolve([]),
        hook: (name: string, fn: never) => {
          if (name === "model.request") modelHooks.push(fn)
          return Promise.resolve({ dispose: () => Promise.resolve() })
        },
      },
      tool: {
        hook: (name: string, fn: never) => {
          if (name === "execute.before") beforeHooks.push(fn)
          return Promise.resolve({ dispose: () => Promise.resolve() })
        },
      },
    } as unknown as Plugin.Context

    const attribution = await createCommitAttribution({
      ctx,
      readSettings: () =>
        Promise.resolve({
          ...DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
          enabled: true,
          mode: "coauthor",
        }),
    })

    try {
      for (const hook of modelHooks) {
        hook({
          sessionID: "s1",
          agent: "build",
          kind: "chat",
          model: { providerID: "anthropic", id: "claude-sonnet-4" },
        })
      }

      const cmd = 'git commit -m "feat: demo"'
      const event = {
        tool: "bash",
        sessionID: "s1",
        agent: "build",
        id: "call-1",
        input: {
          command: cmd,
          args: { command: cmd },
        },
      }

      for (const hook of beforeHooks) await hook(event)

      const rewritten = event.input as {
        readonly command: string
        readonly args: { readonly command: string }
      }
      expect(rewritten.command).toContain("Co-authored-by:")
      expect(rewritten.args.command).toBe(cmd)
    } finally {
      await attribution.dispose()
    }
  })

  it("TK-2: rules/entry accepts '..'-prefixed filenames inside project root and formats displayPath cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tk-r12-dotdot-"))
    try {
      const home = join(dir, "home")
      const project = join(dir, "project")
      await mkdir(home, { recursive: true })
      await mkdir(project, { recursive: true })
      const dotdotFile = join(project, "..rules.md")
      await writeFile(dotdotFile, "# Dot-dot rule\n", "utf8")

      expect(isWithinDirectory(dotdotFile, project)).toBe(true)
      expect(isWithinDirectory(join(dir, "outside.md"), project)).toBe(false)

      const entry = await readRuleFileEntry({
        path: dotdotFile,
        scope: "instruction",
        status: "active",
        projectRoot: project,
        home,
      })
      expect(entry.exists).toBe(true)
      expect(entry.displayPath).toBe("..rules.md")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("TK-3: discoverRules skips project opencode.json instructions when OPENCODE_DISABLE_PROJECT_CONFIG=1", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tk-r12-disable-proj-"))
    try {
      const home = join(dir, "home")
      const globalConfigDir = join(home, ".config", "opencode")
      const project = join(dir, "project")
      const projectOpencode = join(project, ".opencode")
      await mkdir(globalConfigDir, { recursive: true })
      await mkdir(projectOpencode, { recursive: true })
      await mkdir(join(project, ".git"), { recursive: true })

      await writeFile(join(globalConfigDir, "global-inst.md"), "# Global\n", "utf8")
      await writeFile(
        join(globalConfigDir, "opencode.json"),
        JSON.stringify({ instructions: ["global-inst.md"] }),
        "utf8",
      )

      await writeFile(join(project, "proj-root-inst.md"), "# Project Root\n", "utf8")
      await writeFile(
        join(project, "opencode.json"),
        JSON.stringify({ instructions: ["proj-root-inst.md"] }),
        "utf8",
      )

      await writeFile(join(project, "proj-dot-inst.md"), "# Project Dot\n", "utf8")
      await writeFile(
        join(projectOpencode, "opencode.json"),
        JSON.stringify({ instructions: ["proj-dot-inst.md"] }),
        "utf8",
      )

      const res = await discoverRules(project, {
        OPENCODE_TEST_HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      })
      const paths = res.entries.map((entry) => entry.path)
      expect(paths.some((p) => p.endsWith("global-inst.md"))).toBe(true)
      expect(paths.some((p) => p.endsWith("proj-root-inst.md"))).toBe(false)
      expect(paths.some((p) => p.endsWith("proj-dot-inst.md"))).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
