/**
 * dsh-dev-policy 管理的工具清单。
 *
 * 只有这里列出的工具由本插件做决策。其余工具沿用宿主自己的注册、可见性与审批行为，
 * 这正是设计对受管作用域之外工具的要求：“不存在或未纳入受管作用域的工具遵从 DSH
 * 的工具注册和可见性规则”。
 *
 * 匹配名称时不区分大小写；全局配置里 `policy.tools` 的覆盖项也可以命中同一个名称。
 */

import { TOOL_KIND } from '../core/contracts.js'

/** 一个受管工具的粗粒度类别，取值与 `core/contracts.js` 的 `ToolKind` 一致。 */
export type ToolKind = 'fs-read' | 'fs-write' | 'fs-search' | 'exec' | 'unknown'

/** 工具名 → 粗粒度类别。 */
export const MANAGED_TOOLS: Readonly<Record<string, ToolKind>> = Object.freeze({
  // 宿主原生的文件工具。
  read: TOOL_KIND.FS_READ,
  read_image: TOOL_KIND.FS_READ,
  glob: TOOL_KIND.FS_SEARCH,
  grep: TOOL_KIND.FS_SEARCH,
  write: TOOL_KIND.FS_WRITE,
  edit: TOOL_KIND.FS_WRITE,
  apply_patch: TOOL_KIND.FS_WRITE,
  str_replace_editor: TOOL_KIND.FS_WRITE,
  multi_edit: TOOL_KIND.FS_WRITE,
  // 执行入口。
  dev_exec: TOOL_KIND.EXEC,
  pwsh: TOOL_KIND.EXEC,
  powershell: TOOL_KIND.EXEC,
  bash: TOOL_KIND.EXEC,
  shell: TOOL_KIND.EXEC,
  run_code: TOOL_KIND.EXEC,
  pwsh_persistent: TOOL_KIND.EXEC,
  bash_persistent: TOOL_KIND.EXEC,
  terminal: TOOL_KIND.EXEC,
})

/**
 * 绕过命令级策略的执行入口：它们接受任意文本或程序。在 `windows-strict` 预设下
 * 这些工具会被隐藏，工作必须经由 `dev_exec` 完成。
 */
export const RAW_SHELL_TOOLS: ReadonlyArray<string> = Object.freeze([
  'pwsh',
  'powershell',
  'bash',
  'shell',
  'run_code',
  'pwsh_persistent',
  'bash_persistent',
  'terminal',
])

/** 可能改动磁盘字节的文件工具。 */
export const FS_WRITE_TOOLS: ReadonlyArray<string> = Object.freeze(['write', 'edit', 'apply_patch', 'str_replace_editor', 'multi_edit'])

/** 只读的文件工具。 */
export const FS_READ_TOOLS: ReadonlyArray<string> = Object.freeze(['read', 'read_image'])

/** 返回工具名对应的粗粒度类别，未识别时返回 `unknown`。 */
export function toolKindOf(name: string): ToolKind {
  if (typeof name !== 'string') return TOOL_KIND.UNKNOWN
  return MANAGED_TOOLS[name.toLowerCase()] ?? TOOL_KIND.UNKNOWN
}

/** 该工具是否在受管作用域内。 */
export function isManagedTool(name: string): boolean {
  return toolKindOf(name) !== TOOL_KIND.UNKNOWN
}

/** 该工具是否是绕过命令级策略的原始 shell 入口。 */
export function isRawShellTool(name: string): boolean {
  return typeof name === 'string' && RAW_SHELL_TOOLS.includes(name.toLowerCase())
}

/** 该工具是否会写入磁盘。 */
export function isFsWriteTool(name: string): boolean {
  return typeof name === 'string' && FS_WRITE_TOOLS.includes(name.toLowerCase())
}
