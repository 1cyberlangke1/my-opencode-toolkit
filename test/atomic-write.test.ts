import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { stripTrailingNulls, writeTextAtomic } from "../src/shared/atomic-write.ts"

const cleanup: string[] = []

/** 输入：无；输出：临时目录。 */
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "toolkit-atomic-"))
  cleanup.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("atomic write", () => {
  it("写完读回逐字一致，且不留下临时文件", async () => {
    const dir = await tempDir()
    const path = join(dir, "config.json")
    await writeFile(path, "old", "utf8")

    expect(await writeTextAtomic(path, '{"ok":true}\n')).toEqual({ ok: true })
    expect(await readFile(path, "utf8")).toBe('{"ok":true}\n')
    expect(await readdir(dir)).toEqual(["config.json"])
  })

  it("目标不可替换时返回错误，不破坏原目标，并清理临时文件", async () => {
    const dir = await tempDir()
    const path = join(dir, "target")
    await mkdir(path)

    const result = await writeTextAtomic(path, "payload")
    expect(result.ok).toBe(false)
    expect(await readdir(dir)).toEqual(["target"])
  })

  it("只剥末尾 NUL，不误删正文", () => {
    expect(stripTrailingNulls('{"a":1}\u0000\u0000')).toBe('{"a":1}')
    expect(stripTrailingNulls('{"a":"x\\u0000"}')).toBe('{"a":"x\\u0000"}')
  })
})
