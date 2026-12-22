/**
 * 规则文件管理弹窗（/rules）纯状态与布局计算模块。
 *
 * 输入：终端宽高、内容行数、规则清单、搜索关键词、文本正文与列宽预算。
 * 输出：紧凑自适应弹窗布局、过滤结果、带行号折行预览行、模板内容与紧凑格式化文本。
 * 预期：纯函数零副作用、零 OpenTUI 依赖，方便单测直接锁死宽窄屏断点与紧凑高度。
 */

import { charDisplayWidth } from "../shared/display-width.ts"
import type { RuleEntry, RuleScope } from "../shared/rpc-rules.ts"

const RULES_WIDE_BREAKPOINT = 96

export type RulesLayout = {
  readonly width: number
  readonly height: number
  readonly wide: boolean
  readonly listWidth: number
  readonly detailWidth: number
  readonly bodyHeight: number
}

/**
 * 响应式大弹窗布局（紧凑自适应高度，底部不留大块空白）：
 * - 宽屏（>= 96 列）：左右分栏（左 36% 文件层级列表，右 64% 预览/编辑区）；
 * - 窄屏（< 96 列）：单栏列表/详情切换；
 * - 传入 `contentRows` 时自动贴合实际内容高度，长文件再撑开至终端 ~90% 上限。
 */
export function resolveRulesLayout(
  termWidth: number,
  termHeight: number,
  contentRows?: number,
): RulesLayout {
  const rawW = Number.isFinite(termWidth) && termWidth > 0 ? Math.floor(termWidth) : 80
  const rawH = Number.isFinite(termHeight) && termHeight > 0 ? Math.floor(termHeight) : 24
  const safeW = Math.max(16, rawW)
  const safeH = Math.max(10, rawH)
  const width = Math.min(safeW, Math.max(44, Math.min(safeW - 4, Math.floor(safeW * 0.92))))
  const maxHeight = Math.min(safeH, Math.max(14, Math.min(safeH - 2, Math.floor(safeH * 0.9))))
  // Chrome: 边框(2) + 顶栏(1) + 搜索栏(1) + 底栏(1) + 3 处 gap(3) = 8 行
  const chromeRows = 8
  const maxBodyHeight = Math.max(1, maxHeight - chromeRows)
  const bodyHeight =
    contentRows !== undefined && Number.isFinite(contentRows)
      ? Math.min(maxBodyHeight, Math.max(Math.min(10, maxBodyHeight), Math.ceil(contentRows)))
      : maxBodyHeight
  const height = Math.min(maxHeight, bodyHeight + chromeRows)
  const wide = width >= RULES_WIDE_BREAKPOINT
  const innerWidth = Math.max(12, width - 4)
  const listWidth = wide
    ? Math.max(30, Math.min(48, Math.floor(innerWidth * 0.36)))
    : innerWidth
  const detailWidth = wide ? Math.max(34, innerWidth - listWidth - 3) : innerWidth
  return { width, height, wide, listWidth, detailWidth, bodyHeight }
}

/** 按路径、层级或正文关键词过滤规则条目（大小写不敏感）。 */
export function filterRuleEntries(
  entries: readonly RuleEntry[],
  query: string,
): readonly RuleEntry[] {
  const needle = query.trim().toLowerCase()
  if (needle.length === 0) return entries
  return entries.filter(
    (entry) =>
      entry.displayPath.toLowerCase().includes(needle) ||
      entry.path.toLowerCase().includes(needle) ||
      entry.scope.toLowerCase().includes(needle) ||
      entry.content.toLowerCase().includes(needle),
  )
}

export type PreviewLine = {
  /** 1-based 原文行号；折行续行时为 undefined。 */
  readonly lineNumber?: number
  readonly text: string
}

/** 把多行文本按终端显示宽度折行，首行保留 1-based 行号、续行留空对齐。 */
export function wrapPreviewLines(content: string, maxCols: number): readonly PreviewLine[] {
  const budget = Number.isFinite(maxCols) ? Math.max(12, maxCols) : 12
  if (content.length === 0) return []
  const rawLines = content.split("\n")
  const out: PreviewLine[] = []
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    let line = rawLines[idx] ?? ""
    if (line.length > 0 && line.charCodeAt(line.length - 1) === 0x0d) {
      line = line.slice(0, -1)
    }
    const len = line.length
    if (len === 0) {
      out.push({ lineNumber: idx + 1, text: "" })
      continue
    }
    let chunkStart = 0
    let width = 0
    let first = true
    for (let i = 0; i < len; i += 1) {
      const code = line.charCodeAt(i)
      let w: number
      let step = 1
      if (code >= 0x20 && code < 0x7f) {
        w = 1
      } else {
        const cp = line.codePointAt(i) ?? 0
        w = charDisplayWidth(cp)
        if (cp > 0xffff) step = 2
      }
      if (width + w > budget && i > chunkStart) {
        const chunk = line.slice(chunkStart, i)
        out.push(first ? { lineNumber: idx + 1, text: chunk } : { text: chunk })
        first = false
        chunkStart = i
        width = w
      } else {
        width += w
      }
      if (step === 2) i += 1
    }
    if (chunkStart === 0) {
      out.push({ lineNumber: idx + 1, text: line })
    } else if (chunkStart < len) {
      out.push({ text: line.slice(chunkStart) })
    }
  }
  return out
}

/** 格式化估算 token（如 ~680t / ~2.4kt）。 */
export function formatRuleTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0t"
  if (tokens >= 1000) return `~${(tokens / 1000).toFixed(1)}kt`
  return `~${String(tokens)}t`
}

/** 格式化规则文件最后修改时间（YYYY-MM-DD HH:mm）。 */
export function formatRuleUpdatedAt(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "-"
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return "-"
  const pad = (n: number): string => String(n).padStart(2, "0")
  return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 生成新建 AGENTS.md 时的开箱即用精简模板。 */
export function defaultRuleTemplate(scope: RuleScope, locale: "zh" | "en"): string {
  if (locale === "zh") {
    if (scope === "global") {
      return [
        "# 全局 AGENTS 规则",
        "",
        "## 回复与交互偏好",
        "- 回复语言与风格约定",
        "",
        "## 通用工程规范",
        "- 修改代码后先运行类型检查与测试再汇报",
        "- 未经明确确认不执行破坏性 Git 操作",
        "",
      ].join("\n")
    }
    return [
      "# 项目 AGENTS 规则",
      "",
      "## 常用命令",
      "- 类型检查：`pnpm typecheck`",
      "- 测试：`pnpm test`",
      "",
      "## 架构与约束",
      "- 核心模块职责与边界说明",
      "- 禁止直接修改生成产物目录",
      "",
    ].join("\n")
  }
  if (scope === "global") {
    return [
      "# Global AGENTS Instructions",
      "",
      "## Preferences",
      "- Communication style and language preferences",
      "",
      "## Engineering Standards",
      "- Run typecheck and tests after code edits",
      "- Never run destructive git commands without explicit approval",
      "",
    ].join("\n")
  }
  return [
    "# Project AGENTS Instructions",
    "",
    "## Common Commands",
    "- Typecheck: `pnpm typecheck`",
    "- Test: `pnpm test`",
    "",
    "## Architecture & Constraints",
    "- Key module boundaries and conventions",
    "- Do not edit generated build artifacts directly",
    "",
  ].join("\n")
}
