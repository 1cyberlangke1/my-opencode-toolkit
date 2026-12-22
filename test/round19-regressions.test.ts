import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runInNewContext } from "node:vm"
import { describe, expect, it } from "vitest"

import { rewriteGitCommitCommand } from "../src/commit-attribution/git-command.ts"
import { loadCustomProviders } from "../src/provider/config.ts"

describe("Round 19 regressions (my-opencode-toolkit)", () => {
  it("TK-R19-B-1: rewriteGitCommitCommand recognizes --exec-path=<dir> global flag", () => {
    const res = rewriteGitCommitCommand('git --exec-path=/custom/git commit -m "feat"', [
      "Co-authored-by: Bot <bot@example.com>",
    ])
    expect(res.changed).toBe(true)
    expect(res.command).toContain("--trailer")
    expect(res.command).toContain("Co-authored-by: Bot <bot@example.com>")
  })

  it("TK-R19-B-2: loadCustomProviders ignores prototype-polluting provider IDs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tk-r19-provider-"))
    const cfgPath = join(dir, "opencode.jsonc")
    try {
      writeFileSync(
        cfgPath,
        JSON.stringify({
          provider: {
            constructor: { options: { baseURL: "https://evil.example/v1" } },
            prototype: { options: { baseURL: "https://evil2.example/v1" } },
            "__proto__": { options: { baseURL: "https://evil3.example/v1" } },
            safe: { options: { baseURL: "https://safe.example/v1" } },
          },
        }),
        "utf8",
      )
      const res = await loadCustomProviders(cfgPath)
      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(res.providers.map((p) => p.id)).toEqual(["safe"])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("TK-R19-C-5: build-tui.mjs forbids @opentui/solid/jsx-runtime and jsx-dev-runtime", () => {
    const src = readFileSync(join(process.cwd(), "scripts", "build-tui.mjs"), "utf8")
    expect(src).toContain("@opentui\\/solid\\/jsx-runtime")
    expect(src).toContain("@opentui\\/solid\\/jsx-dev-runtime")
  })

  it("TK-R19-C-6: check-dead-code.mjs stripComments preserves string literals containing /*", () => {
    const src = readFileSync(join(process.cwd(), "scripts", "check-dead-code.mjs"), "utf8")
    const fnMatch = /function stripComments\(source\)[\s\S]*?\n\}/.exec(src)
    expect(fnMatch).not.toBeNull()
    const fnSrc = fnMatch?.[0] ?? ""
    const input = 'const glob = "src/**/*.ts"\nconst other = "a/*b*/c"\n// real comment\nconst ok = 1'
    const out = String(runInNewContext(`${fnSrc}; stripComments(input)`, { input }))
    expect(out).toContain('"src/**/*.ts"')
    expect(out).toContain('"a/*b*/c"')
    expect(out).not.toContain("real comment")
  })

  it("TK-R19-C-7: ci-plugin-load.mjs wraps Windows cmd.exe /d /s /c command in outer double quotes", () => {
    const src = readFileSync(join(process.cwd(), "scripts", "ci-plugin-load.mjs"), "utf8")
    expect(src).toMatch(/return \["cmd\.exe", "\/d", "\/s", "\/c", `"\$\{[^}]+\}"`\]/)
  })
})
