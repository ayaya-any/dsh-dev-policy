/**
 * 三个只读管理工具（设计 §7）。
 *
 * 三者都返回纯文本，使模型始终拿到同一种稳定形状，输出 schema 也保持在宿主支持的
 * JSON Schema 子集内。它们都不会运行命令、写入配置或更改权限。
 */

export const STATUS_TOOL_NAME = 'dev_policy_status'
export const EXPLAIN_TOOL_NAME = 'dev_policy_explain'
export const VALIDATE_TOOL_NAME = 'dev_policy_validate'

import { REVIEW_SKIP_LABELS } from '../review/contracts.js'

const TEXT_OUTPUT = Object.freeze({
  schema: { type: 'string' },
  render: (_args: any, value: unknown) => [{ type: 'text', text: typeof value === 'string' ? value : String(value ?? '') }],
})

/** 管理工具访问宿主运行时所需的能力。 */
interface ManagementRuntime {
  statusFor: (exec: any) => Record<string, any>
  explainCommand: (command: string, workspaceRoot: string) => Record<string, any>
  validateConfiguration: (exec?: any) => Record<string, any>
}

/**
 * 构造三个只读管理工具的定义。
 */
export function createManagementTools(runtime: ManagementRuntime): Array<Record<string, any>> {
  return [
    {
      name: STATUS_TOOL_NAME,
      description: '报告当前生效的 dsh-dev-policy 预设、工作区、沙箱能力、已配置目录、规则数量与配置诊断。只读。',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: TEXT_OUTPUT,
      async execute(_args: any, exec: any) {
        return renderStatus(runtime.statusFor(exec))
      },
    },
    {
      name: EXPLAIN_TOOL_NAME,
      description: '使用与真实调用相同的分析器复现某条命令的策略决策，但不会运行它。返回决策、命中的规则 ID、原因码及其使用的分析事实。只读。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          command: { type: 'string', description: '要分析的命令行，与传给 dev_exec 的形式完全一致。' },
        },
        required: ['command'],
      },
      output: TEXT_OUTPUT,
      async execute(args: any, exec: any) {
        const command = typeof args?.command === 'string' ? args.command : ''
        if (command.trim() === '') throw invalidArgs('`command` 必须是非空字符串')
        return renderExplanation(runtime.explainCommand(command, runtime.statusFor(exec).workspaceRoot))
      },
    },
    {
      name: VALIDATE_TOOL_NAME,
      description: '校验已加载的 dsh-dev-policy 配置分层：schema、路径、规则与合并结果。只读；不会写入配置或更改权限。',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: TEXT_OUTPUT,
      async execute(_args: any, exec: any) {
        return renderValidation(runtime.validateConfiguration(exec))
      },
    },
  ]
}

/**
 * 构造带 `INVALID_ARGS` 错误码的参数错误。
 */
function invalidArgs(message: string): Error {
  const error: Error & { code?: string } = new Error(`参数无效：${message}`)
  error.code = 'INVALID_ARGS'
  return error
}

/**
 * 把 AI 复核状态追加到 `dev_policy_status` 的输出里。
 *
 * 只读投影：未启用时一行说明，启用后补充模式、可复核操作、在册请求、最近一次未通过资格
 * 的原因与计数。任何字段缺失都跳过，不编造。
 */
function pushReviewStatus(lines: string[], review: any): void {
  if (!review || typeof review !== 'object') {
    lines.push('AI 复核：状态不可用')
    return
  }
  if (review.configured === true) {
    const operations = Array.isArray(review.operations) && review.operations.length > 0
      ? review.operations.join(', ')
      : '（无）'
    lines.push(`AI 复核：已启用（${review.provider}/${review.model}，模式 ${review.mode}，超时 ${review.timeoutMs}ms，可复核 ${operations}，拒绝处置 ${review.onDeny ?? 'reject'}）`)
  } else if (review.enabled === true) {
    lines.push(`AI 复核：已启用但未生效（模式 ${review.mode}）；请检查 review.provider / review.model / review.operations`)
  } else {
    lines.push('AI 复核：未启用（全部需要确认的调用都由人工审批）')
  }
  const actions = Array.isArray(review.reviewableActions) ? review.reviewableActions : []
  if (actions.length > 0) lines.push(`可复核动作：${actions.join('、')}`)
  if (typeof review.pending === 'number' && review.pending > 0) {
    lines.push(`AI 复核在册：${review.pending} 条待审请求`)
  }
  if (review.lastSkip && typeof review.lastSkip.reason === 'string') {
    const label = REVIEW_SKIP_LABELS[review.lastSkip.reason] ?? review.lastSkip.reason
    lines.push(`AI 复核最近未通过：${label}（${review.lastSkip.reason}）`)
  }
  const stats = review.stats
  if (stats && typeof stats === 'object') {
    const parts = [
      `推理 ${stats.reviews ?? 0}`,
      `批准 ${stats.approved ?? 0}`,
      `拒绝 ${stats.denied ?? 0}`,
      `人工 ${stats.human ?? 0}`,
      `失败 ${stats.failures ?? 0}`,
      `复用拒绝 ${stats.reused ?? 0}`,
    ]
    const budget = stats.budgetExhausted === true ? '（预算已耗尽，本回合后续请求转人工）' : ''
    lines.push(`AI 复核计数：${parts.join('，')}；连续拒绝 ${stats.consecutiveDenials ?? 0}${budget}`)
  }
}

/**
 * 渲染 `dev_policy_status` 的纯文本结果。
 */
function renderStatus(status: Record<string, any>): string {  const lines: string[] = [
    `dsh-dev-policy ${status.version ?? ''}`.trim(),
    `预设：${status.profile}`,
    `工作区：${status.workspaceRoot || '（未解析）'}`,
  ]
  if (status.workspaceTrusted) lines.push('工作区信任：受信任根（构建与测试可自动运行）')
  else lines.push('工作区信任：不受信任（构建与测试需要确认）')

  lines.push(`沙箱：${status.sandboxMode}${status.sandboxEnforcement ? `（强制模式：${status.sandboxEnforcement}）` : ''}`)
  if (status.executorAvailable === false) lines.push('执行：dev_exec 不可用，未组合任何受限的 shell 执行器')
  else lines.push('执行：dev_exec 可用（仅在选中「开发策略审查」的会话中执行）')
  if (status.settingsRoute) {
    lines.push(status.settingsRoute.registered === true
      ? `设置接口：已注册 ${status.settingsRoute.path}`
      : `设置接口：未注册（${status.settingsRoute.error ?? '未知原因'}）`)
  }
  if (status.guardFailure) lines.push(`守卫失败：${status.guardFailure.reason}，位置 ${status.guardFailure.at}，dev_exec 已禁用`)

  lines.push('目录：')
  for (const [key, value] of Object.entries(status.directories ?? {})) {
    lines.push(`  ${key}：${value}`)
  }
  lines.push(`规则：已配置 ${status.ruleCount} 条，本次会话匹配 ${status.matchedRecently ?? 0} 条`)
  lines.push(`shell 工具：${status.shellTools}`)
  lines.push(`审计：${status.auditEnabled ? status.auditDirectory : '已禁用'}`)
  pushReviewStatus(lines, status.review)

  if (Array.isArray(status.configErrors) && status.configErrors.length > 0) {
    lines.push('配置错误：')
    for (const error of status.configErrors.slice(0, 20)) {
      lines.push(`  - ${error.path}：${error.message}（${error.layer}${error.source ? `：${error.source}` : ''}）`)
    }
  } else {
    lines.push('配置错误：无')
  }

  if (Array.isArray(status.configWarnings) && status.configWarnings.length > 0) {
    lines.push('配置警告：')
    for (const warning of status.configWarnings.slice(0, 20)) {
      lines.push(`  - ${warning.path}：${warning.message}`)
    }
  }

  if (status.lastDecision) {
    lines.push(`最近决策：${status.lastDecision.decision}，工具 ${status.lastDecision.tool}（${status.lastDecision.reason}）`)
  }
  if (Array.isArray(status.layers) && status.layers.length > 0) {
    lines.push(`分层：${status.layers.join(' -> ')}`)
  }
  return lines.join('\n')
}

/**
 * 渲染 `dev_policy_explain` 的纯文本结果。
 */
function renderExplanation(result: Record<string, any>): string {
  const lines: string[] = [
    `命令：${result.command}`,
    `决策：${result.decision}`,
    `原因：${result.reason}`,
    `预设：${result.profile}`,
    `规则 ID：${result.ruleIds?.length ? result.ruleIds.join(', ') : '（无）'}`,
    `说明：${result.message}`,
  ]
  if (result.escalation) lines.push(`升级：${result.escalation}`)

  const analysis = result.analysis ?? {}
  lines.push('事实：')
  lines.push(`  可执行文件：${analysis.executable ?? '（无法识别）'}`)
  lines.push(`  子命令：${analysis.subcommand ?? '（无）'}`)
  lines.push(`  操作：${(analysis.operations ?? []).join(', ') || '（无）'}`)
  lines.push(`  路径均在工作区内：${analysis.pathsWithinWorkspace === false ? '否' : '是'}`)
  lines.push(`  解析成功：${analysis.parseOk === false ? '否' : '是'}`)
  lines.push(`  复合命令：${analysis.compound ? '是' : '否'}`)
  lines.push(`  动态：${analysis.dynamic ? '是' : '否'}`)
  if (analysis.requiresNetwork) lines.push('  需要网络：是')
  if (analysis.modifiesEnvironment) lines.push('  修改环境：是')
  if (Array.isArray(analysis.targets) && analysis.targets.length > 0) {
    lines.push(`  目标：${analysis.targets.join(', ')}`)
  }
  if (Array.isArray(analysis.warnings) && analysis.warnings.length > 0) {
    lines.push('警告：')
    for (const warning of analysis.warnings) lines.push(`  - ${warning}`)
  }
  if (Array.isArray(result.caveats) && result.caveats.length > 0) {
    lines.push('注意事项：')
    for (const caveat of result.caveats) lines.push(`  - ${caveat}`)
  }
  lines.push('说明：本次分析不会运行命令；宿主决定真实调用，仍可能询问或拒绝。')
  return lines.join('\n')
}

/**
 * 渲染 `dev_policy_validate` 的纯文本结果。
 */
function renderValidation(validation: Record<string, any>): string {
  const lines: string[] = [`分层：${(validation.layers ?? []).join(' -> ') || '（无）'}`]
  if (validation.preset) lines.push(`生效预设：${validation.preset}`)
  if (validation.revision) lines.push(`修订：${validation.revision}`)

  const review = validation.review
  if (review && typeof review === 'object') {
    if (review.configured === true) {
      lines.push(`AI 复核：已启用（${review.provider}/${review.model}，模式 ${review.mode}）`)
    } else if (review.enabled === true) {
      lines.push(`AI 复核：启用但未生效（模式 ${review.mode}）；需要 review.provider、review.model 与非空 review.operations`)
    } else {
      lines.push('AI 复核：未启用')
    }
    if (Array.isArray(review.reviewableActions) && review.reviewableActions.length > 0) {
      lines.push(`可复核动作：${review.reviewableActions.join('、')}`)
    }
    if (Array.isArray(review.operations)) {
      lines.push(`已允许复核的操作：${review.operations.length > 0 ? review.operations.join('、') : '（无）'}`)
    }
  }

  const errors = validation.errors ?? []
  lines.push(errors.length === 0 ? 'schema：无错误' : `schema：${errors.length} 个错误`)
  for (const error of errors.slice(0, 40)) {
    lines.push(`  - ${error.path}：${error.message}（${error.layer}${error.source ? `：${error.source}` : ''}）`)
  }

  const violations = validation.violations ?? []
  if (violations.length > 0) {
    lines.push(`项目收紧违规：${violations.length} 条`)
    for (const violation of violations.slice(0, 20)) {
      lines.push(`  - ${violation.path}：${violation.message}`)
    }
  }

  if (Array.isArray(validation.pathChecks)) {
    lines.push('路径检查：')
    for (const check of validation.pathChecks.slice(0, 30)) {
      lines.push(`  - ${check.path}：${check.ok ? '通过' : `未通过：${check.message}`}`)
    }
  }

  if (Array.isArray(validation.ruleSummary)) {
    lines.push('规则：')
    for (const rule of validation.ruleSummary.slice(0, 40)) {
      lines.push(`  - ${rule.id}（${rule.action}，优先级 ${rule.priority}）`)
    }
  }

  if (validation.workspaceTrusted) {
    lines.push(`工作区信任：${validation.workspaceRoot}（当前工作区受信任）`)
  } else if (typeof validation.workspaceRoot === 'string') {
    lines.push(`工作区信任：未受信任（${validation.workspaceRoot}）`)
  }
  if (validation.trustedRoots?.length) lines.push(`额外受信任根：${validation.trustedRoots.join(', ')}`)
  else if (validation.workspaceTrusted) lines.push('额外受信任根：（无，当前工作区由 trustCurrentWorkspace 信任）')
  else lines.push('受信任根：（无，构建与测试将需要确认）')
  return lines.join('\n')
}
