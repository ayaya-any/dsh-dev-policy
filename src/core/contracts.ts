/**
 * dsh-dev-policy 的共享词汇表。
 *
 * 所有模块都用这里定义的术语交流，因此策略引擎、命令分析器、执行器与只读诊断工具
 * 对同一套模型保持一致。本文件不接触宿主，只是纯数据与纯函数。
 */

/**
 * 一次策略决策。`allow` 只表示「本插件没有异议，可以继续沿宿主的审批链前进」；
 * 它既不会绕过宿主审批或沙箱，也不代表工具一定会执行。
 */
export type Decision = 'allow' | 'ask' | 'deny'

/**
 * 一次被归类的操作。单次调用可能归出多个操作，此时以最严格的一个为准。
 */
export type Operation =
  | 'fs-read'
  | 'fs-search'
  | 'fs-write'
  | 'fs-delete'
  | 'fs-move'
  | 'git-read'
  | 'git-add'
  | 'git-branch-create'
  | 'git-write'
  | 'git-remote-read'
  | 'git-remote-write'
  | 'git-hard-reset'
  | 'git-force-clean-with-ignored'
  | 'git-force-push'
  | 'build'
  | 'test'
  | 'dependency-install'
  | 'dependency-restore'
  | 'script-exec'
  | 'environment-modify'
  | 'global-install'
  | 'git-global-config'
  | 'credential-access'
  | 'tool-info'
  | 'unknown'

/**
 * 受管工具的粗分类。
 */
export type ToolKind = 'fs-read' | 'fs-write' | 'fs-search' | 'exec' | 'unknown'

/**
 * 本插件所依赖的那部分沙箱策略。
 */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access' | 'unknown'

/**
 * 被决策的这次调用的不可变事实。每次调用都从宿主的工具执行对象构造一次，
 * 之后不再修改。
 */
export interface CallContext {
  /** 宿主工具名。 */
  tool: string
  /** 会话标识；宿主未暴露时为 `null`。 */
  sessionId: string | null
  /** agent 标识；宿主未暴露时为 `null`。 */
  agentId: string | null
  /** 工具调用标识。 */
  callId: string | null
  /** 用于路径判断的会话工作目录。 */
  workspaceRoot: string
  /** 当前生效的策略预设 id。 */
  profile: string
  /** `workspaceRoot` 是否为配置里的受信任根目录。 */
  trustedWorkspace: boolean
  /** 本会话生效的沙箱模式。 */
  sandboxMode: SandboxMode
  /** 后端报告的沙箱约束强度。 */
  sandboxEnforcement: string | null
  /** 标识做出本次决策的配置快照。 */
  policyRevision: string
}

/**
 * 命令/路径分析器的输出。只有事实，没有决策。
 */
export interface Analysis {
  /** shell 输入里每个程序的真实路径、信任状态与文件身份；文件工具不含此字段。 */
  executables?: import('../security/executables.js').ExecutableIdentity[]
  /** 工具粗分类。 */
  toolKind: ToolKind
  /** 归一化后的程序名：小写、无扩展名。 */
  executable: string | null
  /** 适配器识别出的子命令。 */
  subcommand: string | null
  /** 归类出的操作，可能为空。 */
  operations: Operation[]
  /** 该调用会读取、写入或删除的绝对路径。 */
  targets: string[]
  /** 无法被安全解析（ADS、尾随点/空格、设备路径等）的目标，命中即硬拒绝。 */
  rejectedPaths?: string[]
  /** 所有目标都位于工作区根目录之内。 */
  pathsWithinWorkspace: boolean
  /** 输入无法安全解析时为 `false`。 */
  parseOk: boolean
  /** 面向人的解析问题。 */
  parseErrors: string[]
  /** 值得展示给用户的非致命事实。 */
  warnings: string[]
  /** 多条语句、管道或重定向时为 `true`。 */
  compound: boolean
  /** 含变量、子表达式或非字面量参数时为 `true`。 */
  dynamic: boolean
  /** 只读 PowerShell 表达式/管道的保守白名单命中了整条命令。 */
  safeReadOnly?: boolean
  /** 预计会使用网络时为 `true`。 */
  requiresNetwork: boolean
  /** 调用会写入受管环境变量时为 `true`。 */
  modifiesEnvironment: boolean
  /** 对本次归类的把握程度：`high` / `medium` / `low`。 */
  confidence: string | null
}

/**
 * 一次解释完整的策略结果。
 */
export interface PolicyResult {
  /** 最终决策。 */
  decision: Decision
  /** 稳定的原因码，见 `REASON`。 */
  reason: string
  /** 所有命中的规则，最具体的一条在最前。 */
  ruleIds: string[]
  /** 主匹配规则的优先级（没有匹配时为 0）。 */
  priority: number
  /** 一句用户可以直接照做的话。 */
  message: string
  /** 本次决策所用的分析事实。 */
  analysis: Analysis
  /** 本次决策所用的调用事实。 */
  call: CallContext
}

/** 决策从轻到重的顺序。 */
export const DECISION_RANK = Object.freeze({ allow: 0, ask: 1, deny: 2 })

export const DECISION = Object.freeze(
  { ALLOW: 'allow', ASK: 'ask', DENY: 'deny' } as const,
)

export const SANDBOX_MODE = Object.freeze(
  {
    READ_ONLY: 'read-only',
    WORKSPACE_WRITE: 'workspace-write',
    DANGER_FULL_ACCESS: 'danger-full-access',
    UNKNOWN: 'unknown',
  } as const,
)

export const TOOL_KIND = Object.freeze(
  {
    FS_READ: 'fs-read',
    FS_WRITE: 'fs-write',
    FS_SEARCH: 'fs-search',
    EXEC: 'exec',
    UNKNOWN: 'unknown',
  } as const,
)

export const OPERATION = Object.freeze(
  {
    FS_READ: 'fs-read',
    FS_SEARCH: 'fs-search',
    FS_WRITE: 'fs-write',
    FS_DELETE: 'fs-delete',
    FS_MOVE: 'fs-move',
    GIT_READ: 'git-read',
    GIT_ADD: 'git-add',
    GIT_BRANCH_CREATE: 'git-branch-create',
    GIT_WRITE: 'git-write',
    GIT_REMOTE_READ: 'git-remote-read',
    GIT_REMOTE_WRITE: 'git-remote-write',
    GIT_HARD_RESET: 'git-hard-reset',
    GIT_FORCE_CLEAN_IGNORED: 'git-force-clean-with-ignored',
    GIT_FORCE_PUSH: 'git-force-push',
    BUILD: 'build',
    TEST: 'test',
    DEPENDENCY_INSTALL: 'dependency-install',
    DEPENDENCY_RESTORE: 'dependency-restore',
    SCRIPT_EXEC: 'script-exec',
    ENVIRONMENT_MODIFY: 'environment-modify',
    GLOBAL_INSTALL: 'global-install',
    GIT_GLOBAL_CONFIG: 'git-global-config',
    CREDENTIAL_ACCESS: 'credential-access',
    TOOL_INFO: 'tool-info',
    UNKNOWN: 'unknown',
  } as const,
)

/** 全部操作 id，顺序与文档中的列举顺序一致。 */
export const OPERATIONS = Object.freeze(Object.values(OPERATION) as Operation[])

export const PRESET = Object.freeze(
  {
    DEV: 'windows-dev',
    STRICT: 'windows-strict',
    BUILD: 'windows-build',
  } as const,
)

export const PRESETS = Object.freeze(Object.values(PRESET) as string[])
export const DEFAULT_PRESET = PRESET.DEV

/**
 * 输入框下方权限菜单里本插件那一项的 key（`permission-presets` 预设表里的键）。
 *
 * 只有该会话选中的是这个 key 时，插件才接管工具调用审查；`custom` 与 `auto` 是
 * 宿主保留名，不能使用。
 */
export const POLICY_PRESET_KEY = 'dev-policy'

/**
 * 稳定的原因码。`dev_policy_explain`、审计日志与测试都比较这些字符串，
 * 因此它们属于插件的公开接口。
 */
export const REASON = Object.freeze({
  // 硬边界：这些原因码的优先级高于任何规则。
  DENY_ESCAPE: 'deny-path-outside-workspace',
  DENY_PROTECTED: 'deny-protected-path',
  DENY_SYSTEM: 'deny-system-path',
  DENY_CREDENTIALS: 'deny-credentials',
  DENY_MANAGED_ENV: 'deny-managed-environment',
  DENY_GLOBAL_INSTALL: 'deny-global-install',
  DENY_BYPASS_TOOL: 'deny-policy-bypass-tool',
  DENY_SANDBOX_MODE: 'deny-unsupported-sandbox-mode',
  DENY_SANDBOX_UNAVAILABLE: 'deny-sandbox-unavailable',
  DENY_COMPAT: 'deny-incompatible-host',
  DENY_DYNAMIC: 'deny-unanalysable-call',
  DENY_UNSAFE_PATH: 'deny-unsafe-path',
  DENY_SCRIPT_EXECUTION: 'deny-script-execution',
  // 规则层。
  RULE_ALLOW: 'rule-allow',
  RULE_ASK: 'rule-ask',
  RULE_DENY: 'rule-deny',
  // 预设层。
  PRESET_ALLOW: 'preset-allow',
  COMPOUND_ALLOW: 'compound-allow',
  READ_ONLY_ALLOW: 'read-only-allow',
  PRESET_DENY: 'preset-deny',
  PRESET_DEFAULT: 'preset-default',
  CONFIG_DEGRADED: 'config-degraded',
  RAW_SHELL_ASK: 'raw-shell-requires-approval',
  // 兜底。
  FALLBACK_UNKNOWN_TOOL: 'fallback-unknown-tool',
  FALLBACK_UNKNOWN_COMMAND: 'fallback-unknown-command',
  FALLBACK_PARSE_ERROR: 'fallback-parse-error',
  FALLBACK_UNMATCHED: 'fallback-unmatched',
  OUTSIDE_WORKSPACE: 'outside-workspace-scope',
  // 执行期失败。
  EXEC_STALE_SNAPSHOT: 'exec-stale-decision-snapshot',
  EXEC_NOT_TRUSTED: 'exec-workspace-not-trusted',
  EXEC_BAD_MODE: 'exec-unsupported-sandbox-mode',
  EXEC_NO_BACKEND: 'exec-backend-unavailable',
  EXEC_REFUSED: 'exec-refused-by-policy',
})

/** 硬边界原因码；命中任意一个都会结束本次调用，不再看规则。 */
export const HARD_BOUNDARY_REASONS = Object.freeze([
  REASON.DENY_ESCAPE,
  REASON.DENY_PROTECTED,
  REASON.DENY_SYSTEM,
  REASON.DENY_CREDENTIALS,
  REASON.DENY_MANAGED_ENV,
  REASON.DENY_GLOBAL_INSTALL,
  REASON.DENY_BYPASS_TOOL,
  REASON.DENY_SANDBOX_MODE,
  REASON.DENY_SANDBOX_UNAVAILABLE,
  REASON.DENY_COMPAT,
  REASON.DENY_DYNAMIC,
  REASON.DENY_UNSAFE_PATH,
  REASON.DENY_SCRIPT_EXECUTION,
])

/**
 * 合并多个决策，保留最严格的一个。
 */
export function strictest(...decisions: Array<Decision | null | undefined>): Decision {
  let winner: Decision = DECISION.ALLOW
  for (const decision of decisions) {
    if (!decision) continue
    if (DECISION_RANK[decision] > DECISION_RANK[winner]) winner = decision
  }
  return winner
}

/** 判断某个值是否为合法决策。 */
export function isDecision(value: unknown): value is Decision {
  return value === DECISION.ALLOW || value === DECISION.ASK || value === DECISION.DENY
}

/** 判断某个值是否为合法操作。 */
export function isOperation(value: unknown): value is Operation {
  return typeof value === 'string' && OPERATIONS.includes(value as Operation)
}

/** 判断某个值是否为合法沙箱模式。 */
export function isSandboxMode(value: unknown): value is SandboxMode {
  return Object.values(SANDBOX_MODE).includes(value as SandboxMode)
}

/**
 * 归一化程序名以便比较：转成小写，去掉 `.exe` 后缀，并去掉目录部分。
 */
export function normaliseExecutable(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().replace(/^["']|["']$/g, '')
  if (!trimmed) return null
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed
  return base.toLowerCase().replace(/\.(exe|cmd|bat|ps1|com)$/i, '')
}
