import { describe, expect, it } from "vitest"

import { scheduleKey } from "../src/shared/keys.ts"

describe("存储 key", () => {

  it("按会话隔离", () => {
    expect(scheduleKey("ses_a")).toBe("schedule:ses_a")
  })
})
