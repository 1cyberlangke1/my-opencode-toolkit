/**
 * 上下文轨迹数据提取与单行预览压缩工具（纯函数）。
 *
 * 输入：宿主 `session.hook("context")` 与 `session.context()` 返回的原始结构。
 * 输出：规范化的预览文本、毫秒时间戳、模型引用、工具目录、token 统计与工具输出文本。
 * 预期：纯函数零副作用；`collapsePreview` 走 O(PREVIEW_LIMIT) 提前终止扫描，避免对大文本做全量正则替换。
 */

import { asRecord } from "../shared/json.ts"
import type { TraceTokens, TraceToolCatalogItem } from "../shared/rpc-trace.ts"

const PREVIEW_LIMIT = 240

/** 安全提取有限数字（非 number 或 NaN/Infinity 返回 undefined）。 */
export function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function isWhitespaceCode(code: number): boolean {
  return (
    code === 32 ||
    (code >= 9 && code <= 13) ||
    code === 0xa0 ||
    code === 0x3000 ||
    code === 0xfeff ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029
  )
}

/**
 * 将多行文本压成适合单行预览的摘要（折叠连续空白并在超长时截断加 `…`）。
 * 预期：收集满 `PREVIEW_LIMIT` 且确认后面仍有非空白字符时立即返回，大字符串下 O(240) 完成。
 */
export function collapsePreview(raw: string): string {
  const n = raw.length
  let i = 0
  while (i < n && isWhitespaceCode(raw.charCodeAt(i))) i += 1
  if (i >= n) return ""
  let out = ""
  let inWs = false
  while (i < n) {
    const c = raw.charCodeAt(i)
    if (isWhitespaceCode(c)) {
      inWs = true
      i += 1
      continue
    }
    if (inWs) {
      if (out.length >= PREVIEW_LIMIT) {
        let end = PREVIEW_LIMIT - 1
        if (end > 0) {
          const prev = out.charCodeAt(end - 1)
          if (prev >= 0xd800 && prev <= 0xdbff) end -= 1
        }
        return `${out.slice(0, end)}…`
      }
      out += " "
      inWs = false
    }
    if (out.length >= PREVIEW_LIMIT) {
      let end = PREVIEW_LIMIT - 1
      if (end > 0) {
        const prev = out.charCodeAt(end - 1)
        if (prev >= 0xd800 && prev <= 0xdbff) end -= 1
      }
      return `${out.slice(0, end)}…`
    }
    const start = i
    const limit = Math.min(n, start + (PREVIEW_LIMIT - out.length))
    i += 1
    while (i < limit && !isWhitespaceCode(raw.charCodeAt(i))) i += 1
    out += raw.slice(start, i)
  }
  return out
}

export function safeJson(value: unknown): string {
  if (typeof value === "string") return value
  try {
    const ancestors: object[] = []
    const serialized = JSON.stringify(
      value,
      function (this: unknown, _key: string, val: unknown): unknown {
        if (typeof val !== "object" || val === null) return val
        while (ancestors.length > 0 && ancestors.at(-1) !== this) ancestors.pop()
        if (ancestors.includes(val)) return "[Circular]"
        ancestors.push(val)
        return val
      },
      2,
    ) as string | undefined
    if (serialized !== undefined) return serialized
    if (value === undefined) return ""
    return typeof value === "symbol" || typeof value === "function"
      ? value.toString()
      : Object.prototype.toString.call(value)
  } catch {
    try {
      return String(value)
    } catch {
      return Object.prototype.toString.call(value)
    }
  }
}

export function extractSystemTexts(parts: readonly unknown[] | undefined): readonly string[] {
  if (!Array.isArray(parts)) return []
  const out: string[] = []
  for (const part of parts) {
    if (typeof part === "string") {
      if (part.trim().length > 0) out.push(part)
      continue
    }
    const rec = asRecord(part)
    if (rec !== undefined && typeof rec["text"] === "string" && rec["text"].trim().length > 0) {
      out.push(rec["text"])
    }
  }
  return out
}

export function extractToolsCatalog(tools: Record<string, unknown> | undefined): readonly TraceToolCatalogItem[] {
  if (tools === undefined) return []
  const out: TraceToolCatalogItem[] = []
  for (const [name, value] of Object.entries(tools)) {
    const rec = asRecord(value)
    const description = typeof rec?.["description"] === "string" ? rec["description"] : ""
    out.push({ name, description })
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  return out
}

export function extractTokens(value: unknown): TraceTokens | undefined {
  const rec = asRecord(value)
  if (rec === undefined) return undefined
  const input = finiteNumber(rec["input"])
  const output = finiteNumber(rec["output"])
  const reasoning = finiteNumber(rec["reasoning"])
  const cacheRec = asRecord(rec["cache"])
  const cacheRead = finiteNumber(cacheRec?.["read"])
  const cacheWrite = finiteNumber(cacheRec?.["write"])
  const sum = (input ?? 0) + (output ?? 0) + (reasoning ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
  if (
    input === undefined &&
    output === undefined &&
    reasoning === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined
  ) {
    return undefined
  }
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    total: sum,
  }
}

export function extractToolContent(content: unknown): string {
  if (!Array.isArray(content)) return ""
  const lines: string[] = []
  for (const item of content) {
    const rec = asRecord(item)
    if (rec === undefined) continue
    if (rec["type"] === "text" && typeof rec["text"] === "string") {
      lines.push(rec["text"])
    } else if (rec["type"] === "file") {
      const name =
        typeof rec["name"] === "string"
          ? rec["name"]
          : typeof rec["uri"] === "string"
            ? rec["uri"]
            : "file"
      const mime = typeof rec["mime"] === "string" ? rec["mime"] : ""
      lines.push(`[file: ${name}${mime.length > 0 ? ` (${mime})` : ""}]`)
    }
  }
  return lines.join("\n")
}

export function isSubagentToolName(name: string): boolean {
  const lower = name.trim().toLowerCase()
  return lower === "subagent" || lower === "task"
}
