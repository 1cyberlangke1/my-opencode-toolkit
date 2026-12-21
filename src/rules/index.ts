/**
 * AGENTS.md / CLAUDE.md / instructions 规则文件管理模块入口（薄 barrel）。
 *
 * 实现按职责拆分在：
 * - `entry.ts`：条目读取、路径格式化、token 估算与安全边界校验
 * - `discover.ts`：全局/项目/嵌套/instructions 发现与汇总
 * - `io.ts`：原子保存与外部 GUI 编辑器拉起
 */

export { discoverRules } from "./discover.ts"
export { estimateRuleTokens, findProjectRoot } from "./entry.ts"
export {
  openRuleInExternalEditor,
  resolveExternalEditorCommand,
  saveRuleFile,
  splitEditorCommand,
} from "./io.ts"
