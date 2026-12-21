import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const repoRoot = resolve(import.meta.dir, "..")

describe("Round-5 TUI regressions (RED -> GREEN)", () => {
  test("#11 P1 main.tsx checks seq !== settingsSeq after settings reload before applySettings/settingsSet", () => {
    const src = readFileSync(resolve(repoRoot, "src/tui/main.tsx"), "utf8")
    const updateIdx = src.indexOf("const update = async")
    const body = src.slice(updateIdx, updateIdx + 800)
    const afterReloadIdx = body.indexOf("applySettings(next)")
    const beforeApply = body.slice(0, afterReloadIdx)
    expect(beforeApply).toContain("if (seq !== settingsSeq) return")
  })

  test("#21 P2 rules-dialog.tsx wraps onSave and onOpenExternal in try/catch with error toast", () => {
    const src = readFileSync(resolve(repoRoot, "src/tui/rules-dialog.tsx"), "utf8")
    const saveIdx = src.indexOf("const saveAndRefresh")
    const saveBlock = src.slice(saveIdx, saveIdx + 450)
    expect(saveBlock).toMatch(/try\s*\{[\s\S]*props\.onSave\([\s\S]*\}\s*catch/)

    const openIdx = src.indexOf("const triggerOpenExternal")
    const openBlock = src.slice(openIdx, openIdx + 800)
    expect(openBlock).toMatch(/try\s*\{[\s\S]*props\.onOpenExternal\([\s\S]*\}\s*catch/)
  })

  test("#22 P2 trace-dialog.tsx catches errors in doRefresh and shows error toast", () => {
    const src = readFileSync(resolve(repoRoot, "src/tui/trace-dialog.tsx"), "utf8")
    const refreshIdx = src.indexOf("const doRefresh")
    const refreshBlock = src.slice(refreshIdx, refreshIdx + 450)
    expect(refreshBlock).toContain("catch")
    expect(refreshBlock).toContain("toast.show")
  })

  test("#23 P2 provider dialogs wrap all provider RPC calls in try/catch with toast feedback", () => {
    const editSrc = readFileSync(resolve(repoRoot, "src/tui/provider-edit-dialog.ts"), "utf8")
    expect(editSrc).toMatch(/try\s*\{[\s\S]*client\.providerSave\([\s\S]*\}\s*catch/)
    expect(editSrc).toMatch(/try\s*\{[\s\S]*client\.providerModelsFetch\([\s\S]*\}\s*catch/)
    expect(editSrc).toMatch(/try\s*\{[\s\S]*client\.providerDelete\([\s\S]*\}\s*catch/)

    const menuSrc = readFileSync(resolve(repoRoot, "src/tui/provider-menu.ts"), "utf8")
    expect(menuSrc).toMatch(/try\s*\{[\s\S]*client\.providerModelsFetch\([\s\S]*\}\s*catch/)
    expect(menuSrc).toMatch(/try\s*\{[\s\S]*client\.providerSave\([\s\S]*\}\s*catch/)

    const modelSrc = readFileSync(resolve(repoRoot, "src/tui/provider-model-dialog.ts"), "utf8")
    expect(modelSrc.match(/try\s*\{[\s\S]*?client\.providerModelMatch\([\s\S]*?\}\s*catch/g)).toHaveLength(2)
  })
})
