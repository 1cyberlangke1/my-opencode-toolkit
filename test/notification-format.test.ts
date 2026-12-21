import { describe, expect, it } from "vitest"

import {
  buildWindowsToastScript,
  escapeAppleScriptText,
  escapePowerShellSingleQuotedText,
} from "../src/notification/format.ts"

describe("notification formatting", () => {
  it("PowerShell 单引号双写", () => {
    expect(escapePowerShellSingleQuotedText("it's")).toBe("it''s")
  })

  it("AppleScript 转义反斜杠与双引号", () => {
    expect(escapeAppleScriptText('a\\b"c')).toBe('a\\\\b\\"c')
  })

  it("PowerShell Unicode 弯引号双写转义", () => {
    expect(escapePowerShellSingleQuotedText("\u2018a\u2019\u201Ab\u201B")).toBe(
      "\u2018\u2018a\u2019\u2019\u201A\u201Ab\u201B\u201B",
    )
  })

  it("toast 脚本是一行且包含转义后的内容", () => {
    const script = buildWindowsToastScript("t'<", "m&")
    expect(script).not.toContain("\n")
    expect(script).toContain("t''<")
    expect(script).toContain("m&")
    expect(script).toContain("ToastNotificationManager")
  })
})
