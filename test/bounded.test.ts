import { describe, expect, it } from "vitest"

import { BoundedSet, addBounded, setBounded } from "../src/shared/bounded.ts"

describe("setBounded", () => {
  it("超出上限时淘汰最旧键", () => {
    const map = new Map<string, number>()
    setBounded(map, "a", 1, 2)
    setBounded(map, "b", 2, 2)
    setBounded(map, "c", 3, 2)
    expect([...map.keys()]).toEqual(["b", "c"])
  })

  it("重复写入刷新顺序，不会被优先淘汰", () => {
    const map = new Map<string, number>()
    setBounded(map, "a", 1, 2)
    setBounded(map, "b", 2, 2)
    setBounded(map, "a", 3, 2)
    setBounded(map, "c", 4, 2)
    expect([...map.keys()]).toEqual(["a", "c"])
    expect(map.get("a")).toBe(3)
  })
})

describe("addBounded", () => {
  it("超出上限时淘汰最旧元素，重复元素刷新顺序", () => {
    const set = new Set<string>()
    addBounded(set, "a", 2)
    addBounded(set, "b", 2)
    addBounded(set, "a", 2)
    addBounded(set, "c", 2)
    expect([...set]).toEqual(["a", "c"])
  })
})

describe("BoundedSet", () => {
  it("保留最近写入的 N 个元素并支持删除/清空", () => {
    const set = new BoundedSet<string>(2)
    set.add("a")
    set.add("b")
    set.add("c")
    expect(set.size).toBe(2)
    expect(set.has("a")).toBe(false)
    expect(set.has("c")).toBe(true)
    expect(set.delete("c")).toBe(true)
    expect(set.size).toBe(1)
    set.clear()
    expect(set.size).toBe(0)
  })

  it("非法上限至少保留 1 个元素", () => {
    const set = new BoundedSet<number>(0)
    set.add(1)
    set.add(2)
    expect(set.size).toBe(1)
    expect(set.has(2)).toBe(true)
  })
})
