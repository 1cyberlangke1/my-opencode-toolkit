import { describe, expect, it } from "vitest"

import { globalRegistry, globalSerialRegistry, runSerial } from "../src/shared/serial.ts"

function createDeferred<T = void>(): {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

describe("runSerial", () => {
  it("同一个键的任务按调用顺序执行", async () => {
    const registry = new Map<string, Promise<unknown>>()
    const order: number[] = []
    const gate = createDeferred()

    const first = runSerial(registry, "ses_a", async () => {
      await gate.promise
      order.push(1)
    })
    const second = runSerial(registry, "ses_a", () => {
      order.push(2)
      return Promise.resolve()
    })

    await Promise.resolve()
    expect(order).toEqual([])
    gate.resolve()
    await Promise.all([first, second])

    expect(order).toEqual([1, 2])
  })

  it("任务失败不会卡住后续任务", async () => {
    const registry = new Map<string, Promise<unknown>>()

    await expect(
      runSerial(registry, "ses_a", () => Promise.reject(new Error("boom"))),
    ).rejects.toThrow("boom")
    await expect(runSerial(registry, "ses_a", () => Promise.resolve(7))).resolves.toBe(7)
  })

  it("不同键互不阻塞", async () => {
    const registry = new Map<string, Promise<unknown>>()
    const order: string[] = []
    const slowGate = createDeferred()

    const slow = runSerial(registry, "slow", async () => {
      await slowGate.promise
      order.push("slow")
    })
    await runSerial(registry, "fast", () => {
      order.push("fast")
      return Promise.resolve()
    })
    expect(order).toEqual(["fast"])
    slowGate.resolve()
    await slow

    expect(order).toEqual(["fast", "slow"])
  })

  it("globalSerialRegistry 对同一符号返回同一个 Map", () => {
    const key = Symbol.for("my-opencode-toolkit.test-serial")
    const first = globalSerialRegistry(key)
    const second = globalSerialRegistry(key)
    expect(first).toBe(second)
  })

  it("globalRegistry 只创建一次，不同符号互不影响", () => {
    const key = Symbol.for("my-opencode-toolkit.test-registry")
    const other = Symbol.for("my-opencode-toolkit.test-registry-other")
    let created = 0
    const factory = (): { readonly id: number } => {
      created += 1
      return { id: created }
    }

    const first = globalRegistry(key, factory)
    const second = globalRegistry(key, factory)
    const third = globalRegistry(other, factory)

    expect(first).toBe(second)
    expect(third).not.toBe(first)
    expect(created).toBe(2)
  })

  it("读改写包进同一个键时不丢更新", async () => {
    // 模拟统计累加：读存档 → 等异步 IO → 写回。没有串行时三个任务都读到 0，最后只剩 3。
    const registry = new Map<string, Promise<unknown>>()
    let stored: number | undefined
    const g1 = createDeferred()
    const g2 = createDeferred()
    const g3 = createDeferred()
    const add = (value: number, gate: ReturnType<typeof createDeferred<void>>) =>
      runSerial(registry, "ses_a", async () => {
        const current = stored ?? 0
        await gate.promise
        stored = current + value
      })

    const tasks = [add(1, g1), add(2, g2), add(3, g3)]
    g1.resolve()
    g2.resolve()
    g3.resolve()
    await Promise.all(tasks)

    expect(stored).toBe(6)
  })
})
