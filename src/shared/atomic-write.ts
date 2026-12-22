import { randomUUID } from "node:crypto"
import { chmod, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises"
import { dirname } from "node:path"

import { errorMessage } from "./json.ts"

/** Windows 上 rename 撞上杀软/索引器瞬时占用时值得重试的错误码。 */
const RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"])

/** rename 退避序列；总等待约 1.26 秒，覆盖典型扫描窗口。 */
const RENAME_RETRY_DELAYS_MS = [20, 40, 80, 160, 320, 640]

/** 写入结果；失败时 error 可直接展示。 */
type AtomicWriteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string }

/** 输入：文本；输出：剥掉末尾 NUL 后的文本。预期：历史事故是合法 JSON 后被追加 NUL。 */
export function stripTrailingNulls(text: string): string {
  let end = text.length
  while (end > 0 && text.charCodeAt(end - 1) === 0) end -= 1
  return end === text.length ? text : text.slice(0, end)
}

/** 输入：临时文件路径 + 文本 + 可选权限；输出：无；预期：写完并 fsync 后才返回。 */
async function writeSynced(temp: string, text: string, mode?: number): Promise<void> {
  const handle = await open(temp, "w")
  try {
    await handle.writeFile(text, "utf8")
    await handle.sync()
  } finally {
    await handle.close()
  }
  if (mode !== undefined) {
    try {
      await chmod(temp, mode)
    } catch {
      // Windows 不支持完整 POSIX mode；保留默认权限即可。
    }
  }
}

/** 输入：目标路径；输出：无；预期：尽力 fsync 目录，平台不支持时静默跳过。 */
async function syncDirectory(path: string): Promise<void> {
  try {
    const handle = await open(dirname(path), "r")
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch {
    // Windows 对目录句柄支持不完整；文件本身已 fsync。
  }
}

/** 输入：临时文件 → 目标；输出：无；预期：瞬时占用按退避重试，持续失败则抛出。 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error ? String(error.code) : ""
      if (attempt >= RENAME_RETRY_DELAYS_MS.length || !RENAME_RETRY_CODES.has(code)) throw error
      const delay = RENAME_RETRY_DELAYS_MS[attempt]
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
}

/**
 * 输入：目标路径 + 完整文本。
 * 输出：成功或错误。
 * 预期：同目录唯一临时文件写完并 fsync，再原子 rename；失败绝不覆盖原目标；
 *       成功后读回逐字比对，临时文件在 finally 中清理。
 */
export async function writeTextAtomic(path: string, text: string): Promise<AtomicWriteResult> {
  const temp = `${path}.${process.pid.toString()}.${randomUUID()}.tmp`
  // 输入：目标路径 + 文本；输出：写入结果。预期：rename 成功后临时文件已被原子替换走，不再冗余 rm。
  let renamed = false
  try {
    await mkdir(dirname(path), { recursive: true })
    let mode: number | undefined
    try {
      mode = (await stat(path)).mode
    } catch {
      // 目标不存在：使用系统默认权限。
    }
    await writeSynced(temp, text, mode)
    if ((await readFile(temp, "utf8")) !== text) {
      return { ok: false, error: `atomic write verification failed: ${path}` }
    }
    const tempIno = (await stat(temp).catch(() => undefined))?.ino
    await renameWithRetry(temp, path)
    renamed = true
    await syncDirectory(path)
    if ((await readFile(path, "utf8")) !== text) {
      // 若 inode 已变，说明另一个并发原子写已经成功替换该文件，不误报写入失败。
      const currentIno = (await stat(path).catch(() => undefined))?.ino
      if (tempIno !== undefined && currentIno !== undefined && currentIno !== tempIno) {
        return { ok: true }
      }
      return { ok: false, error: `atomic write verification failed: ${path}` }
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  } finally {
    // 输入：临时路径；输出：无。预期：rename 成功即跳过清理，失败路径仍删除残留临时文件。
    if (!renamed) await rm(temp, { force: true }).catch(() => undefined)
  }
}
