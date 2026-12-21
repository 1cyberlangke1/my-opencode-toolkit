/** @jsxImportSource @opentui/solid */
import { describe, expect, it } from "bun:test"
import { createRoot } from "solid-js"

import { resolveMessages } from "../src/i18n/index.ts"
import type { RuleEntry, RulesListData } from "../src/shared/rpc-rules.ts"
import { RulesDialogView } from "../src/tui/rules-dialog.tsx"
import { openRulesDialog } from "../src/tui/rules-opener.tsx"
import { createHostContext, mountTuiE2e } from "./e2e-harness.tsx"

function sampleRulesData(): RulesListData {
  const longLines = Array.from({ length: 30 }, (_, i) => `- 规则条目 ${String(i + 1)}：保持代码清晰`).join("\n")
  const entries: readonly RuleEntry[] = [
    {
      id: "C:\\Users\\35317\\.config\\opencode\\AGENTS.md",
      path: "C:\\Users\\35317\\.config\\opencode\\AGENTS.md",
      displayPath: "~/.config/opencode/AGENTS.md",
      scope: "global",
      status: "active",
      exists: true,
      lines: 72,
      bytes: 2400,
      estimatedTokens: 1200,
      updatedAt: 1787019900000,
      content: `# 全局规则\n${longLines}`,
      truncated: false,
    },
    {
      id: "C:\\Users\\35317\\.claude\\CLAUDE.md",
      path: "C:\\Users\\35317\\.claude\\CLAUDE.md",
      displayPath: "~/.claude/CLAUDE.md",
      scope: "global",
      status: "lazy",
      exists: true,
      lines: 53,
      bytes: 1600,
      estimatedTokens: 665,
      updatedAt: 1787019900000,
      content: "# Claude Fallback",
      truncated: false,
    },
    {
      id: "D:\\Git_Repository\\my-opencode-toolkit\\AGENTS.md",
      path: "D:\\Git_Repository\\my-opencode-toolkit\\AGENTS.md",
      displayPath: "AGENTS.md",
      scope: "project",
      status: "missing",
      exists: false,
      lines: 0,
      bytes: 0,
      estimatedTokens: 0,
      updatedAt: 0,
      content: "",
      truncated: false,
    },
    {
      id: "D:\\Git_Repository\\my-opencode-toolkit\\packages\\web\\AGENTS.md",
      path: "D:\\Git_Repository\\my-opencode-toolkit\\packages\\web\\AGENTS.md",
      displayPath: "packages/web/AGENTS.md",
      scope: "nested",
      status: "lazy",
      exists: true,
      lines: 124,
      bytes: 3100,
      estimatedTokens: 963,
      updatedAt: 1787019900000,
      content: "# Web Package Rules",
      truncated: false,
    },
    {
      id: "D:\\Git_Repository\\my-opencode-toolkit\\docs\\guide.md",
      path: "D:\\Git_Repository\\my-opencode-toolkit\\docs\\guide.md",
      displayPath: "docs/guide.md",
      scope: "instruction",
      status: "active",
      exists: true,
      lines: 73,
      bytes: 2100,
      estimatedTokens: 1600,
      updatedAt: 1787019900000,
      content: "# Extra Guide",
      truncated: false,
    },
  ]
  return {
    workspaceDir: "D:\\Git_Repository\\my-opencode-toolkit",
    projectRoot: "D:\\Git_Repository\\my-opencode-toolkit",
    globalDir: "C:\\Users\\35317\\.config\\opencode",
    entries,
    totalLines: 145,
    totalTokens: 2800,
  }
}

describe("RulesDialogView E2E", () => {
  it("纯键盘全流程（零鼠标）：焦点接管、列表严格对齐、防碰撞、搜索/滚动/编辑保存/新建模板/外部打开/刷新/关闭", async () => {
    let currentData = sampleRulesData()
    const savedCalls: { path: string; content: string }[] = []
    const openedCalls: string[] = []
    let refreshCount = 0
    let closed = false

    const e2e = await mountTuiE2e(
      (context) => (
        <RulesDialogView
          context={context}
          copy={() => resolveMessages("zh")}
          initialData={currentData}
          locale={() => "zh"}
          onRefresh={async () => {
            refreshCount += 1
            return currentData
          }}
          onSave={async (path, content) => {
            savedCalls.push({ path, content })
            currentData = {
              ...currentData,
              entries: currentData.entries.map((item) =>
                item.path === path
                  ? { ...item, exists: true, status: "active", content, lines: content.split("\n").length }
                  : item,
              ),
            }
            return { ok: true }
          }}
          onOpenExternal={async (path) => {
            openedCalls.push(path)
            return { ok: true, editor: "code" }
          }}
          onClose={() => {
            closed = true
          }}
        />
      ),
      { width: 124, height: 34, withBackgroundFocus: true },
    )

    try {
      // 1. 纯键盘合约：弹窗打开即 blur 底层输入框焦点、高优先级 modal 层、无无效 "enter" 键名
      e2e.assertPureKeyboardContract()

      // 2. 几何与排版完整性：底栏在边框内、统一搜索栏完整、无外溢
      e2e.assertModalFrame({
        mustContainInside: ["AGENTS 规则管理", "▍ ⌕", "↑↓ 切换"],
      })

      // 3. 左侧列表五种层级（全局/项目/子目录/引用 + 未创建）路径起始列严格对齐（0 列偏差）
      e2e.assertRowsAligned(
        ["~/.config/", "~/.claude/", "AGENTS.md", "packages/", "docs/guide"],
        (row) => {
          const tokens = ["~/.config/", "~/.claude/", "AGENTS.md", "packages/", "docs/guide"]
          return tokens.find((t) => row.includes(t)) ?? ""
        },
      )

      // 4. 右侧长路径与元信息（行数/token/时间）留白防撞车
      e2e.assertNoCollision("C:\\Users\\35317", "…", "72L ·", 2)

      // 5. 纯键盘预览滚动（PgDn / Ctrl+D / PgUp）
      expect(await e2e.pressKey("pagedown")).toBe(true)
      expect(await e2e.pressKey("ctrl+d")).toBe(true)
      expect(e2e.frame()).toContain("规则条目 20")
      expect(await e2e.pressKey("pageup")).toBe(true)

      // 6. 纯键盘进入/退出搜索（/ → esc 清空 / / → return 退出），退出后焦点干净且单键恢复
      expect(await e2e.pressKey("/")).toBe(true)
      expect(await e2e.pressKey("escape")).toBe(true)
      expect(await e2e.pressKey("/")).toBe(true)
      expect(await e2e.pressKey("return")).toBe(true)

      // 7. 纯键盘进入内置编辑并 Ctrl+S 原子保存
      expect(await e2e.pressKey("e")).toBe(true)
      expect(e2e.frame()).toContain("保存 Ctrl+S")
      expect(await e2e.pressKey("ctrl+s", 20)).toBe(true)
      expect(savedCalls.length).toBe(1)

      // 8. 纯键盘 ↓ 移动两次切到未创建的项目 AGENTS.md，按 n 一键按模板新建
      expect(await e2e.pressKey("down")).toBe(true)
      expect(await e2e.pressKey("down")).toBe(true)
      expect(e2e.frame()).toContain("新建模板")
      expect(await e2e.pressKey("n", 20)).toBe(true)
      expect(savedCalls.length).toBe(2)
      expect(savedCalls[1]?.path).toBe("D:\\Git_Repository\\my-opencode-toolkit\\AGENTS.md")

      // 9. 纯键盘 o 触发外部编辑器打开、r 刷新、Esc 关闭
      expect(await e2e.pressKey("o", 20)).toBe(true)
      expect(openedCalls).toEqual(["D:\\Git_Repository\\my-opencode-toolkit\\AGENTS.md"])
      expect(await e2e.pressKey("r", 20)).toBe(true)
      expect(refreshCount).toBeGreaterThanOrEqual(3)

      expect(await e2e.pressKey("escape")).toBe(true)
      expect(closed).toBe(true)

      // 全程零焦点窃取、零宿主键位穿透
      expect(e2e.host.focusTheftEvents).toEqual([])
      expect(e2e.host.backgroundKeyLeaks).toEqual([])
    } finally {
      e2e.destroy()
    }
  })

  it("窄屏纯键盘支持 Return 进详情、Esc 回列表、再 Esc 关闭，且 openRulesDialog 优先挂载 app slot", async () => {
    let closed = false
    const e2e = await mountTuiE2e(
      (context) => (
        <RulesDialogView
          context={context}
          copy={() => resolveMessages("zh")}
          initialData={sampleRulesData()}
          locale={() => "zh"}
          onRefresh={async () => sampleRulesData()}
          onSave={async () => ({ ok: true })}
          onOpenExternal={async () => ({ ok: true, editor: "code" })}
          onClose={() => {
            closed = true
          }}
        />
      ),
      { width: 76, height: 26, withBackgroundFocus: true },
    )

    try {
      e2e.assertPureKeyboardContract()
      // 窄屏初始在列表页，按 return 进入详情页
      expect(await e2e.pressKey("return")).toBe(true)
      expect(e2e.frame()).toContain("[ ← 返回 ]")
      expect(e2e.frame()).toContain("[生效中]")
      // 按 escape 退回列表页（不直接关闭）
      expect(await e2e.pressKey("escape")).toBe(true)
      expect(closed).toBe(false)
      // 再次 escape 关闭弹窗
      expect(await e2e.pressKey("escape")).toBe(true)
      expect(closed).toBe(true)
    } finally {
      e2e.destroy()
    }

    const host = createHostContext({ width: 76, height: 26 })
    await createRoot(async (dispose) => {
      await openRulesDialog({
        context: host.context,
        copy: () => resolveMessages("zh"),
        locale: () => "zh",
        loadRules: async () => sampleRulesData(),
        saveRule: async () => ({ ok: true }),
        openExternal: async () => ({ ok: true, editor: "code" }),
      })
      expect(host.isSlotMounted()).toBe(true)
      dispose()
    })
  })
})
