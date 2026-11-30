/**
 * dsh-dev-policy —— 一个 DeepSeek Harness 插件包（Bundle）：对受管工具调用施加
 * 用户自有的 allow/ask/deny 策略，并提供一个受控的执行入口。
 *
 * 装配方式（设计文档 §4.1）：
 *   - `tools/pre-execute` 计算决策，并且只会收紧宿主本来就会放行的结果；宿主给出的
 *     deny/cancel/ask 决策原样保留
 *   - `ctx.tools.guard` 在审批通过之后、真正分发之前，用为这次调用记录的事实复核硬边界
 *   - 只有在同时组合出可约束进程的 shell 执行器、shell 环境注册表与沙箱策略服务时，
 *     才注册 `dev_exec`
 *   - `tools/result` 把宿主的最终结果并入审计记录
 *   - `systemPrompt` 说明本部署的约定与当前生效的状态
 */

import { createRuntime } from './core/runtime.js'
import { DECISION, type Analysis, type PolicyResult } from './core/contracts.js'
import { createDevExecTool } from './executor/dev-exec.js'
import { isManagedTool, isRawShellTool, RAW_SHELL_TOOLS } from './policy/catalog.js'
import { registerPromptSections } from './prompt/sections.js'
import { createManagementTools } from './tools/management.js'
import { registerSettingsRoutes } from './api/settings-routes.js'

export const name = 'dsh-dev-policy'

/**
 * 激活只需要 `tools`。执行类服务是单独注入的：没有可约束进程的执行器的部署仍然保留
 * 策略层与诊断能力，只是 `dev_exec` 不可用，而不是整个插件失效。
 */
export const inject = ['tools']

export const VERSION = '0.5.0'

/** 运行时对象的形状，直接取自工厂函数的推断结果。 */
type Runtime = ReturnType<typeof createRuntime>

/** 插件自己的日志器：`warn` 必有，`info` 可选。 */
interface PluginLogger {
  warn: (...args: any[]) => void
  info: (...args: any[]) => void
}

/** `deny` 辅助函数的返回值。 */
interface DenyVerdict {
  kind: 'deny'
  reason: string
  info: { name: string; code: string }
}

/**
 * 插件入口。
 *
 * @param ctx 本插件 fiber 的 Cordis 上下文（宿主边界，保持 `any`）
 * @param config patch 里这一行的 `config`
 */
export function apply(ctx: any, config: Record<string, unknown> = {}): void {
  const logger = makeLogger(ctx)
  const runtime = createRuntime({
    ctx,
    rowConfig: config,
    logger,
    environment: {
      dshHome: process.env.DSH_HOME ?? '',
      userProfile: process.env.USERPROFILE ?? '',
    },
    version: VERSION,
  })

  // ---- 面向模型的约定与实时状态 ----------------------------------------
  const systemPrompt = safeGet(ctx, 'systemPrompt')
  if (systemPrompt) {
    for (const dispose of registerPromptSections(systemPrompt, {
      stateText: (assembleContext?: any) => runtime.stateText(assembleContext),
    })) {
      ctx.effect(() => dispose, 'dev-policy: 提示词贡献')
    }
  }

  // ---- 只读诊断 --------------------------------------------------------
  for (const definition of createManagementTools(runtime.management)) {
    ctx.effect(() => ctx.tools.register(definition), `dev-policy: ${definition.name}`)
  }

  // ---- 决策闸门 --------------------------------------------------------
  ctx.effect(() => ctx.on('tools/pre-execute', async (exec: any, next: any) => {
    const toolName = String(exec?.name ?? '')
    if (!isManagedTool(toolName)) return next()
    // 只有会话在权限菜单里选中了本插件的选项时，才接管审查；否则完全交回宿主链路。
    if (!runtime.isPolicyActive(exec)) return next()

    // 先让宿主链路决定；本插件只会在此基础上收紧。
    const downstream = await next()

    // catch 分支必然返回，因此这三项在正常路径上一定已经赋值。
    let result!: PolicyResult
    let workspaceRoot!: string
    let analysis!: Analysis
    try {
      workspaceRoot = await runtime.workspaceFor(exec)
      analysis = await runtime.analyse(toolName, exec.arguments, workspaceRoot)
      result = runtime.decide(exec, analysis, { workspaceRoot, toolName })
    } catch (error) {
      logger.warn('dsh-dev-policy: 决策失败（%s）：%s', toolName, messageOf(error))
      // 失败即拒绝，但保留宿主自己的拒绝。
      return downstream.kind === 'allow'
        ? deny('开发策略无法对该调用作出决策，因此予以拒绝。')
        : downstream
    }

    // 快照把审批绑定到这次确切的调用与这个确切的配置版本。
    if (toolName === 'dev_exec' || isRawShellTool(toolName)) {
      // AI 复核只处理「本插件把宿主 `allow` 提升为原生 `ask`」这一小部分请求；
      // 规则直接放行与硬拒绝都不会发起任何推理。
      const escalated = toolName === 'dev_exec' && result.decision === DECISION.ASK && downstream.kind === 'allow'
      const review = escalated
        ? runtime.review.prepare({ exec, analysis, result, workspaceRoot })
        : { eligible: false, reason: 'review-not-escalated', turn: null, fingerprint: '' }
      runtime.snapshot.set(exec, runtime.snapshotFor(exec, result, workspaceRoot, review))
      if (result.decision === DECISION.DENY) {
        auditDecision(runtime, exec, result, 'blocked-before-approval')
      }
    } else if (result.decision === DECISION.DENY) {
      // 文件工具没有执行快照；至少把策略拒绝本身写进审计，否则只有 host-error。
      auditDecision(runtime, exec, result, 'blocked-before-approval')
    }

    if (result.decision === DECISION.DENY) {
      return deny(result.message)
    }

    if (result.decision === DECISION.ASK) {
      if (downstream.kind !== 'allow') return downstream
      // 决策说明本身已经是中文，因此两个 locale 键都填同一份中文文案；
      // 宿主仍然同时拿到 `en` 与 `zh`，结构不变。
      return {
        kind: 'ask',
        reason: result.message,
        displayReason: {
          en: `开发策略：${result.message}`,
          zh: `开发策略：${result.message}`,
        },
      }
    }

    return downstream
  }), 'dev-policy: 预执行闸门')

  // ---- 最终守卫 --------------------------------------------------------
  // 同步且只会拒绝，因此在宿主自身的守卫之上保持单调。
  ctx.effect(() => ctx.tools.guard((exec: any) => {
    const toolName = String(exec?.name ?? '')
    if (!isManagedTool(toolName)) return undefined
    if (!runtime.isPolicyActive(exec)) return undefined
    if (toolName !== 'dev_exec' && !isRawShellTool(toolName)) return undefined
    const snapshot = runtime.snapshot.get(exec)
    if (!snapshot) {
      // 没有决策就进入分发，说明闸门没有运行（或决策已被丢弃）：宁可拒绝，也不执行
      // 未经校验的调用。
      return {
        reason: `${toolName} 在没有开发策略决策的情况下进入分发阶段，因此被拒绝。`,
        info: { name: 'DevPolicyError', code: 'DEV_POLICY_MISSING_SNAPSHOT' },
      }
    }
    if (snapshot.decision === DECISION.DENY) {
      return { reason: '开发策略拒绝了该调用。', info: { name: 'DevPolicyError', code: 'DEV_POLICY_DENIED' } }
    }
    const command = typeof exec?.arguments?.command === 'string' ? exec.arguments.command : ''
    if (snapshot.command !== command) {
      return {
        reason: '策略决策之后命令发生了变化，因此该调用被拒绝。',
        info: { name: 'DevPolicyError', code: 'DEV_POLICY_STALE_SNAPSHOT' },
      }
    }
    if (isRawShellTool(toolName)) {
      const denial = runtime.revalidateShellExec(exec, snapshot)
      return denial ? { reason: denial.reason, info: { name: 'DevPolicyError', code: denial.code } } : undefined
    }
    // AI 复核通过之后，用当前事实复核一次：配置、工作区、沙箱或关键目标事实有变化时
    // 结束该次调用，后续操作重新审批（设计 §3.2.4）。
    const reviewDenial = runtime.review.revalidate(exec, snapshot)
    if (reviewDenial) {
      return {
        reason: reviewDenial.reason,
        info: { name: 'DevPolicyError', code: reviewDenial.code },
      }
    }
    const guardFailure = runtime.guardFailure.get()
    if (guardFailure) {
      return {
        reason: `dev_exec 在沙箱完整性校验失败后已停用（${guardFailure.reason}）。`,
        info: { name: 'DevPolicyError', code: 'DEV_POLICY_GUARD_FAILURE' },
      }
    }
    return undefined
  }), 'dev-policy: 最终守卫')

  // ---- AI 复核应答者 ----------------------------------------------------
  // 设计 §3.2：复核处理器先于人工应答取得符合资格的请求。`prepend` 让本监听器排在
  // Web/Desktop 的人工应答者之前；它只认领闸门已经记录过快照的那一次调用，其余请求
  // 原样 `next()`，因此审批链、取消语义与审计事件完全沿用宿主实现。
  ctx.effect(() => ctx.on(
    'approval/request',
    (request: any, next: any) => runtime.review.handleApproval(request, next),
    { prepend: true },
  ), 'dev-policy: AI 复核应答者')
  // 插件卸载 / 热重载时中止仍在等待的推理，让请求回到原生人工应答。
  ctx.effect(() => () => runtime.review.dispose(), 'dev-policy: AI 复核生命周期')

  // ---- 审计归集 --------------------------------------------------------
  ctx.effect(() => ctx.on('tools/result', (exec: any, result: any) => {
    const toolName = String(exec?.name ?? '')
    if (!isManagedTool(toolName)) return
    try {
      const snapshot = runtime.snapshot.get(exec)
      const settlement = runtime.review.settlementFor(exec)
      runtime.audit.record({
        sessionId: exec?.agent?.session?.id ?? null,
        agentId: exec?.agent?.id ?? null,
        callId: exec?.callId ?? null,
        tool: toolName,
        executable: snapshot?.analysis?.executable ?? null,
        subcommand: snapshot?.analysis?.subcommand ?? null,
        profile: snapshot?.profile ?? null,
        ruleIds: snapshot?.ruleIds ?? [],
        policyDecision: snapshot?.decision ?? null,
        reason: snapshot?.reason ?? null,
        escalation: snapshot?.escalation ?? null,
        outcome: result?.isError === true ? 'host-error' : 'host-success',
        errorCode: result?.error?.info?.code ?? null,
        reviewOutcome: settlement?.outcome ?? null,
        reviewDecision: settlement?.decision ?? null,
        reviewReasonCode: settlement?.reasonCode ?? null,
        reviewDurationMs: settlement?.durationMs,
      })
      runtime.snapshot.clear(exec)
      // 调用已经结束：丢弃仍在册的待审快照（已结算的复核结论保留到容量上限）。
      runtime.review.forget(exec)
    } catch (error) {
      logger.warn('dsh-dev-policy: 审计归集失败：%s', messageOf(error))
    }
  }), 'dev-policy: 结果观测')

  // ---- 受控执行入口 ----------------------------------------------------
  ctx.inject(['shell', 'shellEnv', 'sandboxPolicy'], (scope: any) => {
    const shell = safeGet(scope, 'shell')
    if (!shell || typeof shell.execute !== 'function') {
      logger.warn('dsh-dev-policy: 未组合出 shell 执行器，dev_exec 保持不可用')
      return
    }
    if (shell.sandboxMode === undefined) {
      logger.warn('dsh-dev-policy: 已组合的 shell 执行器不约束进程，dev_exec 保持不可用')
      return
    }
    const tool = createDevExecTool(runtime.devExec)
    scope.effect(() => scope.tools.register(tool), 'dev-policy: dev_exec')
  })

  // ---- 可选的原始 shell 工具限制 ----------------------------------------
  // `windows-strict` 按 agent 隐藏原始 shell 入口。限制需要一个带作用域的上下文，
  // 因此在创建 agent 时施加，并随该 agent 一起释放。
  ctx.effect(() => ctx.on('agent/created', (payload: any) => {
    const agent = payload?.agent
    if (!agent) return
    try {
      // 未选中「开发策略审查」的会话不由本插件改造工具表；否则 strict 预设会
      // 隐藏原始 shell，而 dev_exec 又因未选中而拒绝，导致该会话完全没有执行入口。
      if (!runtime.isPolicyActive({ agent })) return
      const workspaceRoot = runtime.statusFor({ agent }).workspaceRoot
      const profileConfig = runtime.configFor(workspaceRoot).config?.profiles?.[runtime.configFor(workspaceRoot).config?.profile] ?? {}
      const mode = profileConfig.shellTools ?? runtime.configFor(workspaceRoot).config?.policy?.shellTools ?? 'ask'
      if (mode !== 'restrict') return
      const registered = new Set((safeGet(ctx, 'tools')?.definitions?.() ?? []).map((definition: any) => String(definition?.name ?? '')))
      const denyList = RAW_SHELL_TOOLS
        .filter((toolName: string) => registered.has(toolName))
      if (denyList.length === 0) return
      const dispose = agent.ctx.tools.restrict({ deny: denyList })
      if (typeof agent.ctx.effect === 'function') {
        agent.ctx.effect(() => dispose, 'dev-policy: shell 限制')
      }
      logger.info?.('dsh-dev-policy: 已对该 agent 隐藏原始 shell 工具（%s）', denyList.join(', '))
    } catch (error) {
      logger.warn('dsh-dev-policy: 无法限制原始 shell 工具：%s', messageOf(error))
    }
  }), 'dev-policy: shell 限制')

  // ---- 设置页面的 Host 接口 -------------------------------------------
  // 浏览器半侧通过这条前缀路由读状态、保存设置。`webServer` 由另一行提供，激活顺序
  // 不保证在 apply 时已挂载，因此用 ctx.inject 等它就绪后再注册；没有 webServer 的
  // 部署只是没有设置 UI，策略能力不受影响。
  ctx.inject(['webServer'], (scope: any) => {
    try {
      const disposeRoutes = registerSettingsRoutes({ ctx: scope, runtime, version: VERSION, logger })
      if (typeof disposeRoutes === 'function') {
        scope.effect(() => disposeRoutes, 'dev-policy: 设置接口')
        runtime.setSettingsRoute?.({ registered: true, path: '/dsh-dev-policy-7342' })
      } else {
        runtime.setSettingsRoute?.({ registered: false, path: '/dsh-dev-policy-7342', error: '未组合 webServer 或注册失败（详见插件日志）' })
      }
    } catch (error) {
      runtime.setSettingsRoute?.({ registered: false, path: '/dsh-dev-policy-7342', error: messageOf(error) })
      logger.warn('dsh-dev-policy: 设置接口注册失败：%s', messageOf(error))
    }
  })

  logger.info?.('dsh-dev-policy %s 已加载', VERSION)
}

/* ------------------------------------------------------------------ */
/* 辅助函数                                                            */
/* ------------------------------------------------------------------ */

/**
 * 从上下文里取一个服务；取不到或抛错时返回 `undefined`。
 */
function safeGet(ctx: any, name: string): any {
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

/**
 * 构造一个拒绝结论。
 */
function deny(reason: string): DenyVerdict {
  return {
    kind: 'deny',
    reason,
    info: { name: 'DevPolicyError', code: 'DEV_POLICY_DENIED' },
  }
}

/**
 * 把闸门阶段的拒绝写进审计。
 */
function auditDecision(runtime: Runtime, exec: any, result: PolicyResult, outcome: string): void {
  try {
    runtime.audit.record({
      sessionId: exec?.agent?.session?.id ?? null,
      agentId: exec?.agent?.id ?? null,
      callId: exec?.callId ?? null,
      tool: result.call.tool,
      executable: result.analysis?.executable ?? null,
      subcommand: result.analysis?.subcommand ?? null,
      profile: result.call.profile,
      ruleIds: result.ruleIds,
      policyDecision: result.decision,
      reason: result.reason,
      outcome,
      message: result.message,
    })
  } catch {
    // 审计绝不能影响决策。
  }
}

/**
 * 包一层日志器：优先用宿主提供的 logger，否则退回 stderr，且任何日志失败都不能
 * 影响插件本身。
 */
function makeLogger(ctx: any): PluginLogger {
  const fallback: PluginLogger = {
    warn: (...args: any[]) => process.stderr.write(`[dsh-dev-policy] ${format(args)}\n`),
    info: () => {},
  }
  if (!ctx || !ctx.logger) return fallback
  const logger = ctx.logger
  return {
    warn: (...args: any[]) => {
      try {
        if (typeof logger.warn === 'function') logger.warn(...args)
        else if (typeof logger === 'function') logger('warn')(...args)
      } catch {
        fallback.warn(...args)
      }
    },
    info: (...args: any[]) => {
      try {
        if (typeof logger.info === 'function') logger.info(...args)
      } catch {
        // 忽略日志失败。
      }
    },
  }
}

/**
 * 极简的 `printf` 风格格式化，支持 `%s`、`%d`、`%i`、`%o`、`%O` 与 `%c`。
 */
function format(args: any[]): string {
  const [first, ...rest] = args
  let index = 0
  return String(first).replace(/%[sdioOc]/g, (token: string) => {
    const value = rest[index]
    index += 1
    if (token === '%d' || token === '%i') return String(Number(value))
    if (token === '%c') return ''
    if (token === '%o' || token === '%O') return JSON.stringify(value)
    return String(value)
  })
}

/**
 * 取出错误信息。
 */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export { isRawShellTool }
