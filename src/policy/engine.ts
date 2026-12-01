/**
 * 策略引擎。
 *
 * 它只是（调用事实、分析事实、配置）的纯函数：不执行命令、不读磁盘、不访问宿主，
 * 因此 `tools/pre-execute`、`dev_exec` 内的执行期复核和 `dev_policy_explain` 诊断
 * 共享同一份评估逻辑。
 *
 * 评估顺序（设计 §3.1）：
 *   1. 硬边界——不论规则与预设，一律拒绝
 *   2. 命中规则——合并后取 `deny > ask > allow` 中最严的一条
 *   3. 预设决策——当前预设按操作类型的逐项条目
 *   4. 回退层——未知工具、未知命令、解析失败、未命中
 */

import {
  DECISION,
  DECISION_RANK,
  OPERATION,
  PRESET,
  REASON,
  SANDBOX_MODE,
  TOOL_KIND,
  strictest,
} from '../core/contracts.js'
import { isFsWriteTool, isRawShellTool, type ToolKind } from './catalog.js'

/** 会改动磁盘字节或机器状态的操作。 */
const MUTATING_OPERATIONS: Set<string> = new Set([
  OPERATION.FS_WRITE,
  OPERATION.FS_DELETE,
  OPERATION.FS_MOVE,
  OPERATION.GIT_ADD,
  OPERATION.GIT_BRANCH_CREATE,
  OPERATION.GIT_WRITE,
  OPERATION.GIT_REMOTE_WRITE,
  OPERATION.GIT_HARD_RESET,
  OPERATION.GIT_FORCE_CLEAN_IGNORED,
  OPERATION.GIT_FORCE_PUSH,
  OPERATION.BUILD,
  OPERATION.TEST,
  OPERATION.DEPENDENCY_INSTALL,
  OPERATION.DEPENDENCY_RESTORE,
  OPERATION.ENVIRONMENT_MODIFY,
])

/** 自动放行前需要可信工作区的操作。 */
const TRUST_REQUIRED_OPERATIONS: Set<string> = new Set([OPERATION.BUILD, OPERATION.TEST])

/** 可能访问网络的操作。 */
const NETWORK_OPERATIONS: Set<string> = new Set([
  OPERATION.GIT_REMOTE_READ,
  OPERATION.GIT_REMOTE_WRITE,
  OPERATION.DEPENDENCY_INSTALL,
  OPERATION.DEPENDENCY_RESTORE,
])

/** strict 下必须直接拒绝的联网操作：依赖安装/还原；远程写由预设的 ask 决定。 */
const STRICT_NETWORK_DENIED_OPERATIONS: Set<string> = new Set([
  OPERATION.DEPENDENCY_INSTALL,
  OPERATION.DEPENDENCY_RESTORE,
])

/** 该预设是否拒绝这个需要联网的操作。 */
function strictNetworkDenied(profile: string, operation: string): boolean {
  return profile === PRESET.STRICT && STRICT_NETWORK_DENIED_OPERATIONS.has(operation)
}

/** 一条策略决策。`allow` 只表示本插件没有异议，仍要经过宿主审批与沙箱。 */
export type Decision = 'allow' | 'ask' | 'deny'

/** 会话的沙箱模式，取值与 `core/contracts.js` 的 `SANDBOX_MODE` 一致。 */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access' | 'unknown'

/**
 * 被决策的调用事实。字段与 `core/contracts.js` 的 `CallContext` 逐项对应，
 * 构建一次后不再改动。
 */
export interface CallContext {
  /** 宿主工具名。 */
  tool: string
  /** 会话标识，宿主暴露时才有值。 */
  sessionId: string | null
  /** 代理标识，宿主暴露时才有值。 */
  agentId: string | null
  /** 工具调用标识。 */
  callId: string | null
  /** 用于路径判定的会话工作目录。 */
  workspaceRoot: string
  /** 生效的策略预设 id。 */
  profile: string
  /** `workspaceRoot` 是否为已配置的可信根目录。 */
  trustedWorkspace: boolean
  /** 本会话生效的沙箱模式。 */
  sandboxMode: SandboxMode
  /** 后端报告的沙箱强制强度。 */
  sandboxEnforcement: string | null
  /** 决定本次调用的配置快照标识。 */
  policyRevision: string
}

/**
 * 命令或路径分析器的输出：只有事实，没有决策。字段与 `core/contracts.js` 的
 * `Analysis` 逐项对应，并额外包含分析器为复合命令提供的 `units` 与 `invokesShell`。
 */
export interface Analysis {
  executables?: import('../security/executables.js').ExecutableIdentity[]
  /** 工具的粗粒度类别。 */
  toolKind: ToolKind
  /** 归一化后的程序名：小写、无扩展名。 */
  executable: string | null
  /** 适配器识别出的子命令。 */
  subcommand: string | null
  /** 分类后的操作，可能为空。 */
  operations: string[]
  /** 本次调用会读取、写入或删除的绝对路径。 */
  targets: string[]
  /** 无法安全解析（ADS、尾随点/空格、设备路径等）的目标；命中即硬拒绝。 */
  rejectedPaths?: string[]
  /** 所有目标都在工作区根目录之内。 */
  pathsWithinWorkspace: boolean
  /** 输入无法安全解析时为 false。 */
  parseOk: boolean
  /** 供用户阅读的解析问题。 */
  parseErrors: string[]
  /** 值得展示给用户的非致命事实。 */
  warnings: string[]
  /** 多语句、管道或重定向时为 true。 */
  compound: boolean
  /** 含变量、子表达式或非字面量参数时为 true。 */
  dynamic: boolean
  /** 只读 PowerShell 表达式/管道白名单命中了整条命令。 */
  safeReadOnly?: boolean
  /** 预计会用到网络时为 true。 */
  requiresNetwork: boolean
  /** 调用会写入受管环境变量时为 true。 */
  modifiesEnvironment: boolean
  /** 分类置信度。 */
  confidence: string | null
  /** 复合命令拆分出的独立评估单元。 */
  units?: Unit[]
  /** 命令会再入 shell 或对生成文本求值时为 true。 */
  invokesShell?: boolean
}

/**
 * 一个独立评估单元。复合命令按简单命令拆分后每段一个单元，其余调用只有一个单元。
 *
 * 各字段都可选：单元既来自分析器的对象字面量，也可能来自按调用拼出的动态对象。
 */
export interface Unit {
  /** 归一化后的程序名。 */
  executable?: string | null
  /** 子命令。 */
  subcommand?: string | null
  /** 分类后的操作。 */
  operations?: string[]
  /** 涉及的目标路径。 */
  targets?: string[]
  /** 无法安全解析的目标路径。 */
  rejectedPaths?: string[]
  /** 目标是否都在工作区内。 */
  pathsWithinWorkspace?: boolean
  /** 该段能否被安全解析。 */
  parseOk?: boolean
  /** 该段是否含动态内容。 */
  dynamic?: boolean
  /** 该段是否为复合命令的一部分。 */
  compound?: boolean
  /** 该段是否可能访问网络。 */
  requiresNetwork?: boolean
  /** 该段是否写入受管环境变量。 */
  modifiesEnvironment?: boolean
  /** 该段是否再入 shell 或执行生成文本。 */
  invokesShell?: boolean
}

/** 一条配置规则。规则来自合并后的配置，字段校验由配置模块负责。 */
export interface PolicyRule {
  /** 规则标识，出现在决策依据与审计里。 */
  id: string
  /** 命中后要求的决策。 */
  action: Decision
  /** 同一决策下的优先级，越大越优先。 */
  priority?: number
  /** 匹配条件，由配置书写。 */
  match?: Record<string, any>
  /** 未在上面声明的其它配置键原样保留。 */
  [key: string]: any
}

/** 一条命中的规则及其对应的评估单元。 */
export interface RuleMatch {
  /** 原始规则对象。 */
  rule: PolicyRule
  /** 匹配时使用的第一个评估单元。 */
  unit: Unit
}

/** 硬边界的结论：不论规则与预设如何，一律拒绝。 */
export interface BoundaryDecision {
  /** 固定为拒绝。 */
  decision: Decision
  /** 稳定原因码，见 `REASON`。 */
  reason: string
  /** 给用户看的一句话。 */
  message: string
  /** 组成依据的规则标识，硬边界通常为空。 */
  ruleIds?: string[]
}

/** 预设层或回退层给出的结论。 */
export interface PresetOutcome {
  /** 决策。 */
  decision: Decision
  /** 稳定原因码，见 `REASON`。 */
  reason: string
  /** 给用户看的一句话。 */
  message: string
  /** 组成依据的规则标识，这一层通常为空。 */
  ruleIds: string[]
  /** 结构性强制的标记，例如 `untrusted-workspace`。 */
  extra?: string
}

/** 完全解释清楚的策略结论。 */
export interface PolicyResult {
  /** 决策。 */
  decision: Decision
  /** 稳定原因码，见 `REASON`。 */
  reason: string
  /** 命中的全部规则，最具体的一条在前。 */
  ruleIds: string[]
  /** 主依据规则的优先级，没有规则时为 0。 */
  priority: number
  /** 用户可以据此行动的一句话。 */
  message: string
  /** 分析事实。 */
  analysis: Analysis
  /** 调用事实。 */
  call: CallContext
  /** 规则层被结构性强制的方向，例如 `untrusted-workspace`。 */
  escalation?: string
}

/** 受保护路径的判定结果。 */
export interface ProtectedPathVerdict {
  /** 是否命中受保护规则。 */
  protected: boolean
  /** 命中的类别，例如 `credentials`、`system`、`custom`。 */
  category?: string | null
  /** 命中规则的展示名。 */
  matchedBy?: string | null
}

/** 引擎需要外部提供的事实。 */
export interface EvaluateHelpers {
  /** 判断一个目标是否属于受保护路径。 */
  isProtectedPath?: (target: string) => ProtectedPathVerdict
}

/** `evaluateCall` 的输入。 */
export interface EvaluateInput {
  /** 调用事实。 */
  call: CallContext
  /** 分析事实。 */
  analysis: Analysis
  /** 完全合并后的配置。 */
  config: Record<string, any>
  /** 可选的外部判定助手。 */
  helpers?: EvaluateHelpers
}

/** 合并后配置里的单个预设片段。 */
interface ProfileConfig {
  /** 操作类型 → 决策。 */
  operationPolicy?: Record<string, Decision>
  /** 预设的行为开关。 */
  behavior?: ProfileBehavior
  /** 未在上面声明的其它配置键原样保留。 */
  [key: string]: any
}

/** 预设的行为开关。 */
interface ProfileBehavior {
  /** 依赖操作优先离线完成。 */
  preferOfflineDependencies?: boolean
  /** 未在上面声明的其它配置键原样保留。 */
  [key: string]: any
}

/** 一次评估过程中共享的上下文。 */
interface EvaluationContext {
  /** 调用事实。 */
  call: CallContext
  /** 分析事实。 */
  analysis: Analysis
  /** 完全合并后的配置。 */
  config: Record<string, any>
  /** 当前预设的配置片段。 */
  profileConfig: ProfileConfig
  /** 配置的 `defaults` 段。 */
  defaults: Record<string, any>
  /** 外部判定助手。 */
  helpers: EvaluateHelpers
  /** 评估单元。 */
  units: Unit[]
  /** 本次决策是否走了“安全复合命令自动放行”路径。 */
  safeCompound?: boolean
}

/** 结构性强制的结论：规则层的决定被预设的硬性约束抬升或降级。 */
interface Escalation {
  /** 新的决策。 */
  decision: Decision
  /** 覆盖给用户的通知，`null` 表示沿用规则说明。 */
  message: string | null
  /** 结构性强制的标记。 */
  extra?: string
}

/**
 * 决定一次工具调用。
 *
 * 返回 `null` 表示该工具不在受管作用域内。
 */
export function evaluateCall({ call, analysis, config, helpers = {} }: EvaluateInput): PolicyResult | null {
  const result = evaluatePolicy({ call, analysis, config, helpers })
  if (config.trustedPolicy) {
    const baseline = evaluatePolicy({ call, analysis, config: config.trustedPolicy, helpers })
    if (DECISION_RANK[baseline.decision] > DECISION_RANK[result.decision]) {
      return { ...baseline, ruleIds: [...new Set([...baseline.ruleIds, ...result.ruleIds])],
        escalation: 'trusted-policy-floor', message: `项目配置不能放宽可信策略：${baseline.message}` }
    }
  }
  return result
}

/** 对单个完整策略求值；项目配置的可信下限由外层统一施加。 */
function evaluatePolicy({ call, analysis, config, helpers = {} }: EvaluateInput): PolicyResult {
  const profileConfig: ProfileConfig = config?.profiles?.[call.profile] ?? {}
  const defaults: Record<string, any> = config?.defaults ?? {}
  const units = unitsOf(analysis)
  const context: EvaluationContext = { call, analysis, config, profileConfig, defaults, helpers, units }

  const boundary = firstHardBoundary(context)
  if (boundary) {
    return makeResult(boundary.decision, boundary.reason, boundary.ruleIds ?? [], 0, boundary.message, context)
  }

  const matched = matchRules(config?.rules ?? [], context)
  if (matched.length > 0) {
    const ruleDecision = strictest(...matched.map((entry) => entry.rule.action))
    const primary = primaryRule(matched, ruleDecision)
    const escalated = escalate(ruleDecision, context)
    return makeResult(
      escalated.decision,
      ruleReason(escalated.decision),
      matched.map((entry) => entry.rule.id),
      primary.rule.priority ?? 0,
      escalated.message ?? ruleMessage(primary.rule, escalated.decision, context),
      context,
      escalated.extra,
    )
  }

  const preset = presetDecision(context)
  return makeResult(
    preset.decision,
    preset.reason,
    preset.ruleIds ?? [],
    0,
    preset.message,
    context,
    preset.extra,
  )
}

/**
 * 把分析事实呈现为若干独立评估单元。复合命令按简单命令拆出多个单元，其余情况一个单元。
 */
export function unitsOf(analysis: Analysis): Unit[] {
  const existing = analysis?.units
  if (Array.isArray(existing) && existing.length > 0) return existing
  return [
    {
      executable: analysis?.executable ?? null,
      subcommand: analysis?.subcommand ?? null,
      operations: analysis?.operations ?? [OPERATION.UNKNOWN],
      targets: analysis?.targets ?? [],
      rejectedPaths: analysis?.rejectedPaths ?? [],
      pathsWithinWorkspace: analysis?.pathsWithinWorkspace !== false,
      parseOk: analysis?.parseOk !== false,
      dynamic: analysis?.dynamic === true,
      compound: false,
      requiresNetwork: analysis?.requiresNetwork === true,
      modifiesEnvironment: analysis?.modifiesEnvironment === true,
      invokesShell: analysis?.invokesShell === true,
    },
  ]
}

/** 按顺序检查硬边界，命中即返回拒绝结论。 */
function firstHardBoundary(context: EvaluationContext): BoundaryDecision | null {
  const { call, config, helpers, units, analysis } = context
  const allowedModes: string[] = Array.isArray(config?.policy?.sandboxModes) ? config.policy.sandboxModes : [SANDBOX_MODE.WORKSPACE_WRITE]

  for (const unit of units) {
    if (unit.invokesShell || (analysis?.invokesShell === true)) {
      return boundary(REASON.DENY_BYPASS_TOOL, '会再入另一个 shell 或对生成文本求值的命令，无法与某一策略决策绑定。')
    }
    if (unit.modifiesEnvironment || analysis?.modifiesEnvironment === true) {
      return boundary(REASON.DENY_MANAGED_ENV, '不允许修改受管环境变量（PATH、CARGO_HOME、DSH_*、TEMP）。')
    }
  }

  // 只读沙箱无法满足写操作，`dev_exec` 也绝不能在完全访问下运行。
  if (call.tool === 'dev_exec') {
    if (call.sandboxMode === SANDBOX_MODE.UNKNOWN) {
      return boundary(REASON.DENY_SANDBOX_UNAVAILABLE, '无法确定本会话的沙箱模式，所以 dev_exec 不能启动进程。')
    }
    if (!allowedModes.includes(call.sandboxMode)) {
      return boundary(REASON.DENY_SANDBOX_MODE, `dev_exec 拒绝在 \`${call.sandboxMode}\` 沙箱模式下运行。`)
    }
  }

  for (const unit of units) {
    // 无法安全解析的路径（ADS、尾随点/空格、设备路径、盘符相对路径）不能因为
    // “不是写操作”或“整条命令不可解析”就放行；它们必须作为硬拒绝事实处理。
    if (Array.isArray(unit.rejectedPaths) && unit.rejectedPaths.length > 0) {
      return boundary(
        REASON.DENY_UNSAFE_PATH,
        `已拒绝：${describeTargets(unit.rejectedPaths)} 使用了无法安全解析的路径写法（备用数据流、尾随点/空格或设备路径）。`,
      )
    }
    if (unit.operations?.includes(OPERATION.SCRIPT_EXEC)) {
      return boundary(REASON.DENY_SCRIPT_EXECUTION, '该命令会执行项目内的脚本文件，无法证明脚本内容受策略约束。')
    }

    // 硬边界按单元计算，且不再以 parseOk 为前置条件：复合命令中的危险段不能
    // 因为“整条命令不可完整解析”而降级为一次人工确认。
    const mutating = isMutatingUnit(unit) || isFsWriteTool(call.tool)
    if (Array.isArray(unit.targets) && unit.targets.length > 0) {
      // 写入必须留在工作区内；读取可以看向工作区之外，但凭据库永不可读，
      // 用户声明的受保护路径两个方向都不允许触碰。
      if (unit.pathsWithinWorkspace === false && mutating) {
        return boundary(REASON.DENY_ESCAPE, `已拒绝：${describeTargets(unit.targets)} 位于会话工作区之外，写入型调用不允许越界。`)
      }
      if (typeof helpers.isProtectedPath === 'function') {
        for (const target of unit.targets) {
          const verdict = helpers.isProtectedPath(target)
          if (!verdict?.protected) continue
          const always = verdict.category === 'credentials' || verdict.category === 'custom'
          if (!always && !mutating) continue
          const reason = verdict.category === 'credentials' ? REASON.DENY_CREDENTIALS
            : verdict.category === 'system' ? REASON.DENY_SYSTEM
              : REASON.DENY_PROTECTED
          return boundary(reason, `已拒绝：${target} 属于受保护的${categoryLabel(verdict.category)}路径。${verdict.matchedBy ? ` 命中 \`${verdict.matchedBy}\`。` : ''}`)
        }
      }
    }
    if (unit.operations?.includes(OPERATION.ENVIRONMENT_MODIFY)) {
      return boundary(REASON.DENY_MANAGED_ENV, '不允许修改全局或用户的开发配置。')
    }
    if (unit.operations?.includes(OPERATION.GIT_GLOBAL_CONFIG)) {
      return boundary(REASON.DENY_GLOBAL_INSTALL, '不允许修改全局或系统的 Git 配置。')
    }
    if (unit.operations?.includes(OPERATION.CREDENTIAL_ACCESS)) {
      return boundary(REASON.DENY_CREDENTIALS, '不允许直接调用凭据管理命令。')
    }
    if (unit.operations?.includes(OPERATION.GLOBAL_INSTALL)) {
      return boundary(REASON.DENY_GLOBAL_INSTALL, '不允许全局安装软件；请改为安装到工作区内。')
    }
  }

  if (call.sandboxMode === SANDBOX_MODE.READ_ONLY) {
    const writes = units.flatMap((unit) => unit.operations ?? []).filter((op) => MUTATING_OPERATIONS.has(op))
    if (writes.length > 0 || isFsWriteTool(call.tool)) {
      return boundary(REASON.DENY_SANDBOX_MODE, '当前会话运行在只读沙箱下，写文件的调用无法执行。')
    }
  }

  return null
}

/** 该评估单元是否会改动字节、机器状态或历史。 */
function isMutatingUnit(unit: Unit): boolean {
  return (unit.operations ?? []).some((operation) => MUTATING_OPERATIONS.has(operation))
}

/** 生成一个硬边界拒绝结论。 */
function boundary(reason: string, message: string): BoundaryDecision {
  return { decision: DECISION.DENY, reason, message }
}

/** 用配置规则匹配调用事实。 */
function matchRules(rules: PolicyRule[], context: EvaluationContext): RuleMatch[] {
  const { call, analysis } = context
  const matched: RuleMatch[] = []
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') continue
    const match = rule.match ?? {}
    if (!ruleMatchesCall(match, call, analysis, context.units)) continue
    matched.push({ rule, unit: context.units[0] })
  }
  return matched
}

/** 一条规则的匹配条件是否成立。 */
function ruleMatchesCall(match: Record<string, any>, call: CallContext, analysis: Analysis, units: Unit[]): boolean {
  if (match.tool !== undefined && String(match.tool).toLowerCase() !== call.tool.toLowerCase()) return false
  if (match.sandboxMode !== undefined && !asArray(match.sandboxMode).includes(call.sandboxMode)) return false
  if (match.trustedWorkspace !== undefined && match.trustedWorkspace !== call.trustedWorkspace) return false
  if (match.pathsWithinWorkspace !== undefined) {
    const within = units.every((unit) => unit.pathsWithinWorkspace !== false)
    if (match.pathsWithinWorkspace !== within) return false
  }
  if (match.requiresNetwork !== undefined) {
    const network = analysis?.requiresNetwork === true || units.some((unit) => unit.requiresNetwork === true)
    if (match.requiresNetwork !== network) return false
  }
  // 程序、子命令与操作必须由同一个评估单元同时满足；复合命令不能靠不同语句
  // 各满足一个条件来拼出一条规则命中。
  if (match.executable !== undefined || match.subcommand !== undefined || match.operation !== undefined) {
    const executable = match.executable === undefined ? null : String(match.executable).toLowerCase()
    const subcommands = match.subcommand === undefined
      ? null
      : asArray(match.subcommand).map((value) => String(value).toLowerCase())
    const operations = match.operation === undefined
      ? null
      : asArray(match.operation).map((value) => String(value).toLowerCase())
    const matchedUnit = units.some((unit) => {
      if (executable !== null && String(unit.executable ?? '').toLowerCase() !== executable) return false
      if (subcommands !== null && !subcommands.includes(String(unit.subcommand ?? '').toLowerCase())) return false
      if (operations !== null) {
        const present = (unit.operations ?? []).map((op) => String(op).toLowerCase())
        if (!present.some((op) => operations.includes(op))) return false
      }
      return true
    })
    if (!matchedUnit) return false
  }
  return true
}

/**
 * 选出解释结论的那条规则：先看驱动本次决策的动作，再看最高优先级，最后看最小 id。
 */
function primaryRule(matched: RuleMatch[], decision: Decision): RuleMatch {
  const candidates = matched.filter((entry) => entry.rule.action === decision)
  const pool = candidates.length > 0 ? candidates : matched
  return [...pool].sort((left, right) => {
    const priority = (right.rule.priority ?? 0) - (left.rule.priority ?? 0)
    if (priority !== 0) return priority
    return String(left.rule.id).localeCompare(String(right.rule.id))
  })[0]
}

/**
 * 用预设的结构性限制约束规则层的结论：可信规则可以放宽预设默认值，但在严格预设下
 * 永不允许不可信的构建，也不允许需要网络的依赖安装。
 */
function escalate(decision: Decision, context: EvaluationContext): Escalation {
  const { call, analysis, config } = context
  const operations = context.units.flatMap((unit) => unit.operations ?? [])
  const behavior: ProfileBehavior = config?.profiles?.[call.profile]?.behavior ?? {}

  if (decision !== DECISION.DENY && call.profile === PRESET.STRICT && analysis.requiresNetwork === true) {
    if (operations.some((operation) => strictNetworkDenied(call.profile, operation))) {
      return { decision: DECISION.DENY, extra: 'network-denied-by-preset',
        message: `\`${call.profile}\` 预设拒绝需要网络的依赖安装或远程写操作。` }
    }
    if (decision === DECISION.ALLOW && operations.some((operation) => NETWORK_OPERATIONS.has(operation))) {
      return { decision: DECISION.ASK, extra: 'network-requires-approval',
        message: `\`${call.profile}\` 预设要求确认需要网络的 Git 读取操作。` }
    }
  }

  if (decision === DECISION.ALLOW
      && analysis?.requiresNetwork === true
      && !operations.some((operation) => NETWORK_OPERATIONS.has(operation))) {
    return {
      decision: DECISION.ASK,
      extra: 'network-requires-approval',
      message: '该命令会访问网络，但具体操作没有对应的联网分类，因此需要确认。',
    }
  }

  if (decision === DECISION.ALLOW) {
    for (const operation of operations) {
      if (TRUST_REQUIRED_OPERATIONS.has(operation) && !call.trustedWorkspace) {
        return {
          decision: DECISION.ASK,
          extra: 'untrusted-workspace',
          message: `规则允许该 ${operation} 操作，但工作区不是已配置的可信根目录，所以需要确认。`,
        }
      }
      if (NETWORK_OPERATIONS.has(operation) && analysis?.requiresNetwork === true) {
        if (strictNetworkDenied(call.profile, operation)) {
          return {
            decision: DECISION.DENY,
            extra: 'network-denied-by-preset',
            message: `\`${call.profile}\` 预设拒绝需要网络的依赖安装或远程写操作。`,
          }
        }
        if (call.profile === PRESET.STRICT) {
          return {
            decision: DECISION.ASK,
            extra: 'network-requires-approval',
            message: `\`${call.profile}\` 预设要求确认需要网络的 Git 读取操作。`,
          }
        }
        if (behavior.preferOfflineDependencies === true && operation === OPERATION.DEPENDENCY_INSTALL) {
          return {
            decision: DECISION.ASK,
            extra: 'prefer-offline',
            message: '预设优先离线处理依赖，所以该安装需要确认。',
          }
        }
      }
    }
  }
  return { decision, message: null }
}

/**
 * 安全复合命令：每一段都是本预设允许的本地操作、没有重定向/变量/联网/未知段，
 * 并且没有命中任何规则时，整体可以自动放行。任何一段为 ask/deny 都返回 null，
 * 继续走原来的“复合命令需要确认”路径。
 */
function safeCompoundDecision(
  context: EvaluationContext,
  operationPolicy: Record<string, Decision>,
  behavior: ProfileBehavior,
): PresetOutcome | null {
  const { call, analysis, units } = context
  const safeReadOnly = analysis.safeReadOnly === true
  if (behavior.allowSafeCompound !== true) return null
  if (analysis.compound !== true && !safeReadOnly) return null
  if (analysis.invokesShell === true) return null
  if (analysis.dynamic === true && !safeReadOnly) return null
  if (analysis.requiresNetwork === true || analysis.modifiesEnvironment === true) return null
  if (!Array.isArray(analysis.parseErrors)) return null
  // 普通复合命令只允许语句分隔、管道和链式连接；只读 PowerShell 表达式
  // 额外允许脚本块/变量/括号等解析事实，但只限于上面的窄白名单。
  const allowedCodes = new Set(safeReadOnly
    ? ['separator', 'pipe', 'chain', 'script-block', 'variable', 'parenthesis', 'expression']
    : ['separator', 'pipe', 'chain'])
  if (analysis.parseErrors.some((code) => !allowedCodes.has(String(code)))) return null
  if (!Array.isArray(analysis.executables) || analysis.executables.some((identity) => !identity.trusted)) return null
  if (units.length < 2 && !safeReadOnly) return null

  const allOperations: string[] = []
  for (const unit of units) {
    if (unit.pathsWithinWorkspace === false) return null
    if (Array.isArray(unit.rejectedPaths) && unit.rejectedPaths.length > 0) return null
    if (unit.requiresNetwork === true) return null
    const operations = Array.isArray(unit.operations) && unit.operations.length > 0
      ? unit.operations
      : [OPERATION.UNKNOWN]
    for (const operation of operations) {
      allOperations.push(operation)
      if (operation === OPERATION.UNKNOWN || operation === OPERATION.SCRIPT_EXEC) return null
      const decision = operationPolicy[operation] ?? DECISION.ASK
      if (decision !== DECISION.ALLOW) return null
      if (TRUST_REQUIRED_OPERATIONS.has(operation) && call.trustedWorkspace !== true) return null
    }
  }
  // 复合命令本身不能再绕开网络/环境等结构性限制。
  if (allOperations.some((operation) => NETWORK_OPERATIONS.has(operation))) return null

  return {
    decision: DECISION.ALLOW,
    reason: analysis.compound === true ? REASON.COMPOUND_ALLOW : REASON.READ_ONLY_ALLOW,
    message: analysis.compound === true
      ? '复合命令的每一段都是本预设允许的本地操作；宿主沙箱仍然生效。'
      : '这条只读 PowerShell 命令命中保守白名单；宿主沙箱仍然生效。',
    ruleIds: [],
  }
}

/** 没有规则命中时，按当前预设做决定。 */
function presetDecision(context: EvaluationContext): PresetOutcome {
  const { call, analysis, config, profileConfig, defaults, units } = context
  const operationPolicy: Record<string, Decision> = profileConfig?.operationPolicy ?? {}
  const behavior: ProfileBehavior = profileConfig?.behavior ?? {}

  const compound = safeCompoundDecision(context, operationPolicy, behavior)
  if (compound !== null) {
    context.safeCompound = true
    return compound
  }

  const decidingUnits = units.filter((unit) => unit.parseOk !== false)
  // 复合/不完整命令仍可能拆出明确的 deny 操作（例如 `git reset --hard; git status`）。
  // 这些预设级拒绝不能因为整条命令不可完整解析就降级成 ask。
  const allUnitOperations = units.flatMap((unit) => unit.operations ?? [])
  const presetDenied = allUnitOperations.find((operation) => operationPolicy[operation] === DECISION.DENY)
  if (presetDenied !== undefined) {
    return {
      decision: DECISION.DENY,
      reason: REASON.PRESET_DENY,
      message: `${call.profile} 预设拒绝该操作（${presetDenied}）。`,
      ruleIds: [],
    }
  }
  // strict 的联网拒绝也是结构性的，不能在复合命令里退化成一次人工确认。
  const strictNetworkOperation = allUnitOperations.find((operation) => strictNetworkDenied(call.profile, operation))
  if (strictNetworkOperation !== undefined && analysis?.requiresNetwork === true) {
    return {
      decision: DECISION.DENY,
      reason: REASON.PRESET_DENY,
      message: `${call.profile} 预设拒绝需要网络的依赖安装或远程写操作（${strictNetworkOperation}）。`,
      ruleIds: [],
    }
  }
  if (decidingUnits.length === 0) {
    return fallbackDecision(REASON.FALLBACK_PARSE_ERROR, defaults.parseError, context,
      '无法安全分析该命令，因此不能自动放行。')
  }

  const decisions: Decision[] = []
  const reasons: string[] = []
  const allOperations: string[] = []

  for (const unit of decidingUnits) {
    const operations: string[] = Array.isArray(unit.operations) && unit.operations.length > 0 ? unit.operations : [OPERATION.UNKNOWN]
    for (const operation of operations) {
      allOperations.push(operation)
      let decision: Decision = operationPolicy[operation] ?? defaults.unmatched ?? DECISION.ASK
      if (TRUST_REQUIRED_OPERATIONS.has(operation) && decision === DECISION.ALLOW && !call.trustedWorkspace) {
        decision = DECISION.ASK
        reasons.push('untrusted-workspace')
      }
      if (NETWORK_OPERATIONS.has(operation) && unit.requiresNetwork === true) {
        if (strictNetworkDenied(call.profile, operation)) {
          decision = DECISION.DENY
          reasons.push('network-denied-by-preset')
        } else if (call.profile === PRESET.STRICT && decision === DECISION.ALLOW) {
          decision = DECISION.ASK
          reasons.push('network-requires-approval')
        } else if (behavior.preferOfflineDependencies === true && decision === DECISION.ALLOW) {
          decision = DECISION.ASK
          reasons.push('prefer-offline')
        }
      }
      decisions.push(decision)
    }
  }

  let merged = strictest(...decisions)

  // 有联网意图、但操作本身不在 NETWORK_OPERATIONS 里（例如 npm view 的
  // requiresNetwork）时，不能因为映射成 git-read 就自动放行。
  if (merged === DECISION.ALLOW
      && analysis?.requiresNetwork === true
      && !allUnitOperations.some((operation) => NETWORK_OPERATIONS.has(operation))) {
    merged = DECISION.ASK
    reasons.push('network-requires-approval')
  }

  // 复合命令永不自动执行：每一段都通过了，整体仍然需要一次确认（设计 §5.1）。
  if (analysis?.compound === true && merged === DECISION.ALLOW) {
    merged = DECISION.ASK
    reasons.push('compound-command')
  }

  if (merged === DECISION.ALLOW) {
    // 读取工作区之外在宽松预设里是正常的，但在 windows-strict 下属于边界。
    if (call.profile === PRESET.STRICT && decidingUnits.some((unit) => unit.pathsWithinWorkspace === false)) {
      return {
        decision: DECISION.ASK,
        reason: REASON.OUTSIDE_WORKSPACE,
        message: `${call.profile} 预设要求确认工作区之外的读取（${describeTargets(context.analysis?.targets ?? [])}）。`,
        ruleIds: [],
      }
    }
    return {
      decision: DECISION.ALLOW,
      reason: REASON.PRESET_ALLOW,
      message: `已由 ${call.profile} 预设放行（${allOperations.join(', ')}）。`,
      ruleIds: [],
    }
  }

  if (merged === DECISION.DENY) {
    return {
      decision: DECISION.DENY,
      reason: REASON.PRESET_DENY,
      message: `${call.profile} 预设拒绝该操作（${allOperations.join(', ')}）。`,
      ruleIds: [],
    }
  }

  const reason = allOperations.includes(OPERATION.UNKNOWN) ? REASON.FALLBACK_UNKNOWN_COMMAND : REASON.PRESET_DEFAULT
  const suffix = reasons.length > 0 ? `（${[...new Set(reasons)].join('，')}）` : ''
  return {
    decision: DECISION.ASK,
    reason,
    message: `${call.profile} 预设要求确认 ${allOperations.join(', ')}${suffix}。`,
    ruleIds: [],
  }
}

/** 回退层的结论：既不能确定目标，也不能确定执行期约束时改为拒绝。 */
function fallbackDecision(reasonCode: string, configured: Decision | undefined, context: EvaluationContext, message: string): PresetOutcome {
  const decision = configured ?? DECISION.ASK
  // 目标与执行期约束都无法建立时回退到拒绝（设计 §3.1）。
  const unverifiable = context.call.sandboxMode === SANDBOX_MODE.UNKNOWN || !context.call.workspaceRoot
  if (unverifiable && decision === DECISION.ASK) {
    return {
      decision: DECISION.DENY,
      reason: REASON.DENY_DYNAMIC,
      message: `${message} 该调用在执行期同样无法被约束，因此拒绝执行。`,
      ruleIds: [],
    }
  }
  return { decision, reason: reasonCode, message, ruleIds: [] }
}

/** 把决策映射成规则层的原因码。 */
function ruleReason(decision: Decision): string {
  if (decision === DECISION.ALLOW) return REASON.RULE_ALLOW
  if (decision === DECISION.DENY) return REASON.RULE_DENY
  return REASON.RULE_ASK
}

/** 用一条规则解释结论。 */
function ruleMessage(rule: PolicyRule, decision: Decision, context: EvaluationContext): string {
  const subject = describeSubject(context)
  const verb = decision === DECISION.ALLOW ? '允许' : decision === DECISION.DENY ? '拒绝' : '需要确认'
  return `${subject} 被规则 \`${rule.id}\` ${verb}（预设 ${context.call.profile}）。`
}

/** 描述被决策的对象：能识别程序名时用命令行，否则用工具名。 */
function describeSubject(context: EvaluationContext): string {
  const { call, analysis } = context
  if (analysis?.executable) {
    return `\`${analysis.executable}${analysis.subcommand ? ` ${analysis.subcommand}` : ''}\``
  }
  return `工具 \`${call.tool}\``
}

/** 罗列目标路径，最多三个，其余只报总数。 */
function describeTargets(targets: string[]): string {
  const shown = targets.slice(0, 3).map((target) => `\`${target}\``).join('、')
  return targets.length > 3 ? `${shown} 等 ${targets.length} 个目标` : shown
}

/** 受保护路径类别的中文名。 */
function categoryLabel(category: string | null | undefined): string {
  if (category === 'credentials') return '凭据'
  if (category === 'system') return 'Windows 系统'
  if (category === 'repository-config' || category === 'repository') return '仓库配置'
  return '受保护的'
}

/** 把标量或数组统一成字符串数组。 */
function asArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((entry) => String(entry))
  return [String(value)]
}

/** 组装最终结论；`escalation` 只在结构性强制发生时出现。 */
function makeResult(
  decision: Decision,
  reason: string,
  ruleIds: string[],
  priority: number,
  message: string,
  context: EvaluationContext,
  extra?: string,
): PolicyResult {
  // 语法是否可证明与规则/预设无关：一条匹配的子命令不能替整段不完整输入授权。
  if (decision === DECISION.ALLOW
      && context.safeCompound !== true
      && (context.analysis.parseOk !== true || context.analysis.compound || context.analysis.dynamic)) {
    decision = DECISION.ASK
    reason = REASON.FALLBACK_PARSE_ERROR
    message = '复合、动态或解析不完整的命令需要确认，允许规则不能自动放行。'
  }
  // 配置降级（某一层未通过校验）时不能继续自动放行：丢弃的层可能包含 deny 规则
  // 或额外的受保护路径，继续 allow 就等于 fail-open。这里把 allow 统一升级为 ask。
  if (decision === DECISION.ALLOW && context.config?.degraded === true) {
    decision = DECISION.ASK
    reason = REASON.CONFIG_DEGRADED
    message = '配置层校验失败，自动放行已停用；请用 `dev_policy_validate` 修复配置后重试。'
  }
  if (decision === DECISION.ALLOW && context.analysis.executables?.some((identity) => !identity.trusted)) {
    decision = DECISION.ASK
    reason = 'untrusted-executable'
    message = '程序身份无法确认或不在可信安装目录内，需要人工确认。'
  }
  // 原始 shell 需要人工确认。restrict 未能隐藏入口时也沿用这一最低要求。
  if (decision === DECISION.ALLOW && isRawShellTool(context.call.tool)) {
    decision = DECISION.ASK
    reason = REASON.RAW_SHELL_ASK
    message = `原始 shell 工具 ${context.call.tool} 需要确认。`
  }

  return {
    decision,
    reason,
    ruleIds,
    priority,
    message,
    analysis: context.analysis,
    call: context.call,
    ...(extra ? { escalation: extra } : {}),
  }
}

export { MUTATING_OPERATIONS, TRUST_REQUIRED_OPERATIONS, NETWORK_OPERATIONS }
