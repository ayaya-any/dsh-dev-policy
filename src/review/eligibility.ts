/**
 * AI 复核资格判定。
 *
 * 纯函数：只读入参，不做 IO、不读配置、不访问宿主。资格完全由确定性事实决定，
 * 因此同一组事实永远得到同一个结论，`dev_policy_status` 与审计也能复现它。
 *
 * 设计 §3.1 的资格要求：
 *   - 只处理本插件把宿主 `allow` 提升为原生 `ask` 的请求
 *   - 确定性分类 + 部署允许的动作清单（{@link REVIEWABLE_ACTIONS} 只能被收窄）
 *   - 受信任工作区、可验证的目标与效果、有效沙箱事实、可读的用户任务授权摘录
 *   - 配置降级、Provider 缺失、预算耗尽时一律走原生人工应答
 */

import { isWithin } from '../security/paths.js'
import { analyseShellCommand } from '../parser/powershell.js'
import {
  REVIEWABLE_ACTIONS,
  REVIEW_MAX_TARGETS,
  REVIEW_MODES,
  REVIEW_ON_DENY_MODES,
  REVIEW_TIMEOUT_MAX_MS,
  REVIEW_TIMEOUT_MIN_MS,
  REVIEW_DEFAULT_TIMEOUT_MS,
  type EligibilityVerdict,
  type ReviewMode,
  type ReviewOnDeny,
} from './contracts.js'

/** 判定所需的分析事实子集；与 `core/contracts.ts` 的 `Analysis` 兼容。 */
export interface ReviewAnalysisFacts {
  executables?: readonly { trusted: boolean }[]
  /** 归一化程序名。 */
  executable: string | null
  /** 子命令。 */
  subcommand: string | null
  /** 归类出的操作。 */
  operations: readonly string[]
  /** 目标绝对路径。 */
  targets: readonly string[]
  /** 目标是否都在工作区内。 */
  pathsWithinWorkspace: boolean
  /** 是否解析成功。 */
  parseOk: boolean
  /** 是否为复合命令。 */
  compound: boolean
  /** 是否为动态命令。 */
  dynamic: boolean
  /** 是否可能联网。 */
  requiresNetwork: boolean
  /** 是否改动受管环境变量。 */
  modifiesEnvironment: boolean
  /** 是否再入 shell 或对生成文本求值。 */
  invokesShell?: boolean
}

/** `evaluateReviewEligibility` 的输入。 */
export interface EligibilityInput {
  /** 原始命令，仅用于确认属于受支持的固定参数形态。 */
  command: string
  /** 宿主工具名。 */
  tool: string
  /** 策略结论。 */
  decision: string
  /** 策略原因码。 */
  reason: string
  /** 分析事实。 */
  analysis: ReviewAnalysisFacts
  /** 工作区是否为配置里的受信任根目录。 */
  trustedWorkspace: boolean
  /** 会话工作区根目录。 */
  workspaceRoot: string
  /** 本会话生效的沙箱模式。 */
  sandboxMode: string
  /** 沙箱模式白名单（`policy.sandboxModes`）。 */
  sandboxModes: readonly string[]
  /** 合并后的生效配置。 */
  config: Record<string, any>
  /** 配置是否因校验失败而降级。 */
  degraded: boolean
  /** 是否是本插件把宿主 `allow` 提升成 `ask` 的请求。 */
  escalated: boolean
  /** 用户任务摘录；读不到时为 `null`。 */
  taskExcerpt: string | null
  /** 宿主是否组合出 `ctx.llm`。 */
  providerAvailable: boolean
  /** 当前会话的拒绝预算是否已经耗尽。 */
  budgetExhausted?: boolean
  /** 同一回合内是否已经有语义等价的拒绝。 */
  duplicateDenial?: boolean
  /** 命令是否疑似包含机密（命中脱敏模式）。 */
  secretLike?: boolean
}

/** 归一化后的 `review` 配置视图。 */
export interface ReviewConfigView {
  /** 是否启用复核。 */
  enabled: boolean
  /** 待审请求由谁处理。 */
  mode: ReviewMode
  /** 部署选定的 Provider。 */
  provider: string
  /** 部署选定的模型。 */
  model: string
  /** 单次推理超时（毫秒）。 */
  timeoutMs: number
  /** 允许委托复核的操作清单（已按可复核超集收窄）。 */
  operations: string[]
  /** 模型拒绝后的处置方式。 */
  onDeny: ReviewOnDeny
}

/** `review` 小节的默认值。 */
export const REVIEW_CONFIG_DEFAULTS = Object.freeze({
  enabled: false,
  mode: 'ask-user' as ReviewMode,
  provider: '',
  model: '',
  timeoutMs: REVIEW_DEFAULT_TIMEOUT_MS,
  operations: [] as string[],
  onDeny: 'reject' as ReviewOnDeny,
})

/**
 * 从生效配置里读出归一化的 `review` 视图。
 *
 * 任何类型错误都退回默认值：schema 已经会报告这些错误，这里只保证运行期不会抛错。
 */
export function readReviewConfig(config: unknown): ReviewConfigView {
  const section = isPlainObject(config) ? config.review : undefined
  const source = isPlainObject(section) ? section : {}
  const mode = typeof source.mode === 'string' && (REVIEW_MODES as readonly string[]).includes(source.mode)
    ? source.mode as ReviewMode
    : REVIEW_CONFIG_DEFAULTS.mode
  const timeout = typeof source.timeoutMs === 'number' && Number.isFinite(source.timeoutMs)
    ? Math.min(Math.max(Math.round(source.timeoutMs), REVIEW_TIMEOUT_MIN_MS), REVIEW_TIMEOUT_MAX_MS)
    : REVIEW_CONFIG_DEFAULTS.timeoutMs
  const operations: string[] = []
  if (Array.isArray(source.operations)) {
    for (const entry of source.operations) {
      if (typeof entry !== 'string' || entry === '') continue
      if (!operations.includes(entry)) operations.push(entry)
    }
  }
  const onDeny: ReviewOnDeny = (REVIEW_ON_DENY_MODES as readonly string[]).includes(source.onDeny)
    ? source.onDeny as ReviewOnDeny
    : REVIEW_CONFIG_DEFAULTS.onDeny
  return {
    enabled: source.enabled === true,
    mode,
    provider: typeof source.provider === 'string' ? source.provider.trim() : '',
    model: typeof source.model === 'string' ? source.model.trim() : '',
    timeoutMs: timeout,
    operations,
    onDeny,
  }
}

/** 判断部署是否已经具备启用复核的完整配置（不涉及本次请求）。 */
export function isReviewConfigured(view: ReviewConfigView): boolean {
  return view.enabled
    && view.mode === 'approve-for-me'
    && view.provider !== ''
    && view.model !== ''
    && view.operations.length > 0
}

/**
 * 判定一次请求能否交给 Reviewer。
 *
 * 顺序固定：先看部署配置，再看请求来源与策略结论，最后看动作事实、工作区与沙箱。
 * 任何一个条件不成立都返回不可复核，并给出稳定的原因码。
 */
export function evaluateReviewEligibility(input: EligibilityInput): EligibilityVerdict {
  const view = readReviewConfig(input.config)
  const enabled = view.enabled
  if (!enabled) return verdict(false, 'review-disabled', enabled)
  if (view.mode !== 'approve-for-me') return verdict(false, 'review-mode-manual', enabled)
  if (input.degraded) return verdict(false, 'review-config-degraded', enabled)
  if (view.provider === '' || view.model === '') return verdict(false, 'review-provider-unconfigured', enabled)
  if (!input.providerAvailable) return verdict(false, 'review-provider-unavailable', enabled)

  if (input.tool !== 'dev_exec') return verdict(false, 'review-tool-not-supported', enabled)
  if (!input.escalated) return verdict(false, 'review-not-escalated', enabled)
  if (input.decision !== 'ask') return verdict(false, 'review-decision-not-ask', enabled)
  if (input.budgetExhausted === true) return verdict(false, 'review-budget-exhausted', enabled)
  if (input.duplicateDenial === true) return verdict(false, 'review-duplicate-denial', enabled)

  const analysis = input.analysis
  const operations = analysis.operations ?? []
  // 对齐 Codex 的 sandbox 优先模式：无法静态证明的命令可以交给 Reviewer，
  // 但必须显式在 review.operations 里启用 sandboxed-command。Reviewer 只看到
  // 脱敏后的请求；真正的执行仍然由宿主 sandbox 约束。
  const sandboxedCandidate = analysis.parseOk !== true
    || analysis.compound === true
    || analysis.dynamic === true
    || operations.length === 0
    || operations.includes('unknown')
  const sandboxed = sandboxedCandidate && view.operations.includes('sandboxed-command')

  if (sandboxed) {
    if (analysis.invokesShell === true) return verdict(false, 'review-compound-command', enabled)
    if (analysis.modifiesEnvironment === true) return verdict(false, 'review-environment-change', enabled)
    if (analysis.requiresNetwork === true) return verdict(false, 'review-network-access', enabled)
  } else {
    if (analysis.parseOk !== true) return verdict(false, 'review-parse-incomplete', enabled)
    if (analysis.executables?.some((identity) => !identity.trusted)) return verdict(false, 'review-untrusted-executable', enabled)
    if (analysis.compound === true) return verdict(false, 'review-compound-command', enabled)
    if (analysis.dynamic === true) return verdict(false, 'review-dynamic-command', enabled)
    if (analysis.invokesShell === true) return verdict(false, 'review-compound-command', enabled)
    if (analysis.modifiesEnvironment === true) return verdict(false, 'review-environment-change', enabled)
  }

  const executable = (analysis.executable ?? '').toLowerCase()
  const subcommand = (analysis.subcommand ?? '').toLowerCase()
  const action = sandboxed
    ? REVIEWABLE_ACTIONS.find((entry) => entry.kind === 'sandboxed-command')
    : REVIEWABLE_ACTIONS.find((entry) =>
      entry.operation !== undefined
      && operations.includes(entry.operation)
      && (entry.executable === '*' || entry.executable === executable)
      && (entry.subcommands.includes('*') || entry.subcommands.includes(subcommand)))
  if (!action) return verdict(false, 'review-action-not-reviewable', enabled)
  if (analysis.requiresNetwork === true && action.allowNetwork !== true) {
    return verdict(false, 'review-network-access', enabled)
  }
  if (action.requireTrustedWorkspace === true && input.trustedWorkspace !== true) {
    return verdict(false, 'review-untrusted-workspace', enabled)
  }
  if (!sandboxed) {
    for (const operation of operations) {
      if (!view.operations.includes(operation)) return verdict(false, 'review-operation-not-allowed', enabled)
    }
  }

  if (!sandboxed) {
    const parsed = analyseShellCommand(input.command)
    if (!parsed.parseOk || parsed.statements.length !== 1) {
      return verdict(false, 'review-parse-incomplete', enabled)
    }
    if (action.kind === 'git-commit') {
      const args = parsed.statements[0]?.args
      if (args?.length !== 3 || args[0] !== 'commit' || args[1] !== '-m' || args[2].trim() === '') {
        return verdict(false, 'review-unsupported-commit-form', enabled)
      }
    } else if (parsed.statements[0]?.program === null) {
      return verdict(false, 'review-parse-incomplete', enabled)
    }
  }

  if (input.workspaceRoot.trim() === '') return verdict(false, 'review-untrusted-workspace', enabled)
  if (!input.sandboxModes.includes(input.sandboxMode)) return verdict(false, 'review-sandbox-mode', enabled)
  if (input.sandboxMode !== 'workspace-write') return verdict(false, 'review-sandbox-mode', enabled)
  // 静态已知动作仍要求目标在工作区内；sandboxed 模式允许 Reviewer 看到
  // 边界请求，实际执行仍由 sandbox 决定是否放行。
  if (!sandboxed) {
    if (analysis.pathsWithinWorkspace !== true) return verdict(false, 'review-targets-outside-workspace', enabled)
    const targets = analysis.targets ?? []
    if (targets.length > REVIEW_MAX_TARGETS) return verdict(false, 'review-too-many-targets', enabled)
    for (const target of targets) {
      if (!isWithin(input.workspaceRoot, target)) return verdict(false, 'review-targets-outside-workspace', enabled)
    }
  }

  if (typeof input.taskExcerpt !== 'string' || input.taskExcerpt.trim() === '') {
    return verdict(false, 'review-missing-task', enabled)
  }
  // 疑似包含机密的参数在脱敏后无法评估，因此直接转人工（设计 §3.3）。
  if (input.secretLike === true) return verdict(false, 'review-secret-like-arguments', enabled)

  return verdict(true, 'eligible', enabled)
}

/** 组装一个资格结论。 */
function verdict(eligible: boolean, reason: string, enabled: boolean): EligibilityVerdict {
  return { eligible, reason, enabled }
}

/** 判断一个值是否是普通对象（映射），而不是数组、`null` 或类实例。 */
function isPlainObject(value: unknown): value is Record<string, any> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
