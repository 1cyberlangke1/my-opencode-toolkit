import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import {
  discoverRules,
  estimateRuleTokens,
  findProjectRoot,
  resolveExternalEditorCommand,
  saveRuleFile,
  splitEditorCommand,
} from "../src/rules/index.ts"

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

describe("rules discovery & save", () => {
  it("按 OpenCode 层级发现全局、项目、回退 CLAUDE.md、子目录与 instructions", async () => {
    const root = await makeTempDir("rules-test-")
    const home = join(root, "home")
    const globalDir = join(home, ".config", "opencode")
    const repo = join(root, "repo")
    const pkgDir = join(repo, "packages", "web")

    await mkdir(join(repo, ".git"), { recursive: true })
    await mkdir(globalDir, { recursive: true })
    await mkdir(join(home, ".claude"), { recursive: true })
    await mkdir(pkgDir, { recursive: true })
    await mkdir(join(repo, "docs"), { recursive: true })

    await writeFile(join(home, ".claude", "CLAUDE.md"), "# Global Claude Fallback\n", "utf8")
    await writeFile(join(repo, "AGENTS.md"), "# Repo Rules\n- Run tests\n", "utf8")
    await writeFile(join(pkgDir, "AGENTS.md"), "# Web Package\n", "utf8")
    await writeFile(join(repo, "docs", "guide.md"), "# Extra Guide\n中文说明\n", "utf8")
    await writeFile(
      join(repo, "opencode.jsonc"),
      `// 注释\n{ "instructions": ["docs/guide.md", "https://example.com/rules.md"] }`,
      "utf8",
    )

    const env: NodeJS.ProcessEnv = {
      OPENCODE_TEST_HOME: home,
      OPENCODE_CONFIG_DIR: globalDir,
    }
    const prevConfigDir = process.env["OPENCODE_CONFIG_DIR"]
    process.env["OPENCODE_CONFIG_DIR"] = globalDir
    try {
      expect(findProjectRoot(pkgDir)).toBe(repo)

      const data = await discoverRules(repo, env)
      expect(data.projectRoot).toBe(repo)
      expect(data.entries.some((e) => e.scope === "global" && !e.exists && e.path === join(globalDir, "AGENTS.md"))).toBe(true)
      expect(data.entries.some((e) => e.scope === "global" && e.status === "fallback" && e.path.endsWith("CLAUDE.md"))).toBe(true)
      expect(data.entries.some((e) => e.scope === "project" && e.status === "active" && e.displayPath === "AGENTS.md")).toBe(true)
      expect(data.entries.some((e) => e.scope === "nested" && e.status === "lazy" && e.displayPath === "packages/web/AGENTS.md")).toBe(true)
      expect(data.entries.some((e) => e.scope === "instruction" && e.displayPath === "docs/guide.md" && e.exists)).toBe(true)
      expect(data.entries.some((e) => e.scope === "instruction" && e.status === "url" && e.path === "https://example.com/rules.md")).toBe(true)
      expect(data.totalLines).toBeGreaterThan(0)
      expect(data.totalTokens).toBeGreaterThan(0)
    } finally {
      if (prevConfigDir === undefined) delete process.env["OPENCODE_CONFIG_DIR"]
      else process.env["OPENCODE_CONFIG_DIR"] = prevConfigDir
    }
  })

  it("saveRuleFile 原子写入并拦截越权路径与远程 URL", async () => {
    const root = await makeTempDir("rules-save-")
    const home = join(root, "home")
    const globalDir = join(home, ".config", "opencode")
    const repo = join(root, "repo")
    await mkdir(join(repo, ".git"), { recursive: true })
    await mkdir(globalDir, { recursive: true })

    const prevConfigDir = process.env["OPENCODE_CONFIG_DIR"]
    process.env["OPENCODE_CONFIG_DIR"] = globalDir
    try {
      const target = join(repo, "AGENTS.md")
      const saved = await saveRuleFile(repo, target, "# Saved\nHello 世界\n", { OPENCODE_TEST_HOME: home })
      expect(saved.ok).toBe(true)
      expect(saved.entry?.exists).toBe(true)
      expect(saved.entry?.lines).toBe(3)
      expect(await readFile(target, "utf8")).toBe("# Saved\nHello 世界\n")

      const outside = await saveRuleFile(repo, join(root, "outside.md"), "nope", { OPENCODE_TEST_HOME: home })
      expect(outside.ok).toBe(false)

      const badExt = await saveRuleFile(repo, join(repo, "hack.sh"), "rm -rf", { OPENCODE_TEST_HOME: home })
      expect(badExt.ok).toBe(false)

      const remote = await saveRuleFile(repo, "https://example.com/a.md", "nope", { OPENCODE_TEST_HOME: home })
      expect(remote.ok).toBe(false)
    } finally {
      if (prevConfigDir === undefined) delete process.env["OPENCODE_CONFIG_DIR"]
      else process.env["OPENCODE_CONFIG_DIR"] = prevConfigDir
    }
  })

  it("resolveExternalEditorCommand 正确拆引号并拦截纯终端编辑器", () => {
    expect(splitEditorCommand(`"C:\\Program Files\\VS Code\\Code.exe" -r --wait`)).toEqual([
      "C:\\Program Files\\VS Code\\Code.exe",
      "-r",
      "--wait",
    ])

    const gui = resolveExternalEditorCommand("code --reuse-window", {}, "win32")
    expect(gui).toEqual({ ok: true, bin: "code", args: ["--reuse-window"] })

    const tty = resolveExternalEditorCommand("nvim", {}, "linux")
    expect(tty.ok).toBe(false)

    const fallbackWin = resolveExternalEditorCommand("", {}, "win32")
    expect(fallbackWin).toEqual({ ok: true, bin: "notepad.exe", args: [] })
  })

  it("estimateRuleTokens 同时覆盖中英文", () => {
    expect(estimateRuleTokens("")).toBe(0)
    expect(estimateRuleTokens("hello world")).toBeGreaterThan(0)
    expect(estimateRuleTokens("中文规则说明文档")).toBeGreaterThanOrEqual(10)
  })

  it("跳过隐藏点目录且在家目录打开时不递归扫描 Desktop 等无关目录", async () => {
    const root = await makeTempDir("rules-home-")
    const home = join(root, "home")
    const globalDir = join(home, ".config", "opencode")

    await mkdir(globalDir, { recursive: true })
    await mkdir(join(home, ".cline", "rules"), { recursive: true })
    await mkdir(join(home, ".codex"), { recursive: true })
    await mkdir(join(home, "Desktop", "random"), { recursive: true })

    await writeFile(join(globalDir, "AGENTS.md"), "# Global\n", "utf8")
    await writeFile(join(home, ".cline", "rules", "AGENTS.md"), "# Cline\n", "utf8")
    await writeFile(join(home, ".codex", "AGENTS.md"), "# Codex\n", "utf8")
    await writeFile(join(home, "Desktop", "random", "AGENTS.md"), "# Desktop\n", "utf8")

    const prevConfigDir = process.env["OPENCODE_CONFIG_DIR"]
    process.env["OPENCODE_CONFIG_DIR"] = globalDir
    try {
      const data = await discoverRules(home, {
        OPENCODE_TEST_HOME: home,
        OPENCODE_CONFIG_DIR: globalDir,
      })
      const paths = data.entries.map((e) => e.displayPath)
      expect(paths).toContain("~/.config/opencode/AGENTS.md")
      expect(paths.some((p) => p.includes(".cline") || p.includes(".codex") || p.includes("Desktop"))).toBe(false)
    } finally {
      if (prevConfigDir === undefined) delete process.env["OPENCODE_CONFIG_DIR"]
      else process.env["OPENCODE_CONFIG_DIR"] = prevConfigDir
    }
  })
})
