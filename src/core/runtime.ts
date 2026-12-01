/**
 * 预执行监听、最终守卫、`dev_exec`、审计日志、提示词上下文与只读工具共用的运行时状态。
 *
 * 所有需要知道「本次会话生效的配置是什么」的地方都走这里，因此同一个决策、它的审计记录
 * 和它的解释永远不会互相矛盾。
 */

import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

import { loadPolicyConfig, type LoadedPolicy } from '../config/load.js'
import { analyseExecCommand, analyseFsCall } from '../policy/classify.js'
import { isManagedTool, isRawShellTool, isFsWriteTool } from '../policy/catalog.js'
import { evaluateCall, unitsOf } from '../policy/engine.js'
import {
  DECISION,
  OPERATION,
  POLICY_PRESET_KEY,
  SANDBOX_MODE,
  TOOL_KIND,
  type Analysis,
  type CallContext,
  type PolicyResult,
  type SandboxMode,
} from './contracts.js'
import { isProtectedPath, isWithin, type ProtectedPathResult } from '../security/paths.js'
import { resolveWorkspaceDirs } from '../environment/dirs.js'
import { createAuditLog, looksSecret, redact } from '../audit/log.js'
import { createLlmReviewProvider, type ReviewProvider } from '../review/adapter.js'
import { createReviewAnswerer } from '../review/answerer.js'
import {
  REVIEW_REASON_DISPLAY_MAX_CHARS,
  REVIEW_TASK_MAX_CHARS,
  REVIEWABLE_ACTIONS,
  REVIEW_RECORD_TTL_MS,
  type ReviewRecord,
  type ReviewSettlement,
} from '../review/contracts.js'
import { REVIEW_PROMPT_VERSION } from '../review/prompt.js'
import {
  evaluateReviewEligibility,
  isReviewConfigured,
  readReviewConfig,
} from '../review/eligibility.js'
import { createReviewRegistry, fingerprintOf, reviewKeyOf } from '../review/registry.js'

/** 宿主日志器的最小适配面：`warn` 必须有，`info` 可能不存在。 */
interface Logger {
  warn: (...args: any[]) => void
  info?: (...args: any[]) => void
}

/** 创建运行时的选项。 */
interface RuntimeOptions {
  /** Cordis 上下文；这是宿主边界，保持 `any`。 */
  ctx: any
  /** 插件行 patch 里声明的 `config`。 */
  rowConfig?: Record<string, unknown>
  /** 宿主日志器。 */
  logger?: Logger
  /** 宿主环境事实。 */
  environment?: { dshHome?: string; userProfile?: string }
  /** 插件版本号，用于状态输出。 */
  version?: string
}

/** 一次调用的身份事实，供引擎、审计与状态诊断共用。 */
interface CallIdentity {
  /** 会话标识；宿主未暴露时为 `null`。 */
  sessionId: string | null
  /** agent 标识；宿主未暴露时为 `null`。 */
  agentId: string | null
  /** 工具调用标识。 */
  callId: string | null
  /** 当前生效的预设 id。 */
  profile: string
  /** 本次调用归属的工作区根目录。 */
  workspaceRoot: string
  /** 工作区是否为配置里的受信任根目录。 */
  trusted: boolean
  /** 本会话生效的沙箱模式。 */
  sandboxMode: SandboxMode
  /** 后端报告的沙箱约束强度。 */
  sandboxEnforcement: string | null
}

/** 一次沙箱完整性失败；出现后 `dev_exec` 停用。 */
interface GuardFailure {
  /** 稳定的失败原因码。 */
  reason: string
  /** 记录时间，ISO 字符串。 */
  at: string
}

/** 引擎做硬边界判断时使用的外部助手。 */
interface PolicyHelpers {
  /** 判断目标路径是否受保护。 */
  isProtectedPath: (target: string) => ProtectedPathResult
}

/**
 * 引擎给出的策略结果，外加被升级时才会出现的 `escalation` 说明。
 *
 * 共享词汇表里的 `PolicyResult` 只保留契约字段；升级说明由引擎按需附加，
 * 因此在这里做一次局部收窄，而不是往词汇表里加字段。
 */
type DecisionResult = PolicyResult & { escalation?: string }

/** `decide` 的调用范围。 */
interface DecideScope {
  /** 工作区根目录。 */
  workspaceRoot: string
  /** 工具名；省略时取执行对象上的 `name`。 */
  toolName?: string
}

/** `dev_policy_validate` 输出里的一条路径检查。 */
interface PathCheck {
  /** 被检查的字段与取值。 */
  path: string
  /** 是否通过。 */
  ok: boolean
  /** 给人看的说明。 */
  message: string
}

/**
 * 创建运行时。
 *
 * 返回的对象会被多个消费方按需取用（预执行闸门、最终守卫、`dev_exec`、审计、提示词
 * 上下文与只读工具），因此这里不写死返回类型，而是交给实现推断；真正有结构的成员
 * （例如 `identityFor` 的返回值）一律用具名 `interface` 声明。
 */
export function createRuntime(options: RuntimeOptions) {
  const ctx = options.ctx
  const rowConfig = options.rowConfig ?? {}
  const logger: Logger = options.logger ?? { warn: () => {}, info: () => {} }
  const environment = options.environment ?? {}
  const userProfile = environment.userProfile || homedir()
  // Desktop does not always export DSH_HOME. Use the same default for config and audit.
  const dshHome = environment.dshHome || join(userProfile, '.dsh')

  /** 以宿主执行对象为键的决策快照。 */
  const snapshots = new WeakMap<object, Record<string, any>>()
  /** 每个会话最近一次的决策，供 `dev_policy_status` 使用。 */
  const lastDecision = new Map<string, Record<string, any>>()
  let guardFailure: GuardFailure | null = null
  let decisionCount = 0
  /** 审批上下文缓存：callId → 审批卡片要展示的事实。 */
  const approvalContexts = new Map<string, Record<string, any>>()
  const APPROVAL_CONTEXT_LIMIT = 64
  /** 设置页面的 HTTP 接口是否已经挂上宿主；由 `apply` 注册后回填，供诊断输出。 */
  let settingsRoute: { registered: boolean; path: string; error?: string } = {
    registered: false,
    path: '/dsh-dev-policy-7342',
    error: '尚未注册',
  }

  const auditDirectory = resolveAuditDirectory()
  const bootstrap = loadPolicyConfig({ workspaceRoot: '', dshHome, userProfile, rowConfig })
  const audit = createAuditLog({
    enabled: bootstrap.config?.audit?.enabled !== false,
    directory: auditDirectory,
    maxFileBytes: bootstrap.config?.audit?.maxFileBytes,
    retentionDays: bootstrap.config?.audit?.retentionDays,
    logger,
  })

  /** AI 复核：待审快照、已结算结论与拒绝预算都只存在进程内，不落盘。 */
  const reviewRegistry = createReviewRegistry()
  /** 插件卸载 / 热重载时中止仍在等待的推理。 */
  const reviewLifecycle = new AbortController()
  /** Provider 适配器按 `ctx.llm` 实例缓存；服务被替换时自动重建。 */
  let reviewProviderCache: { llm: any; provider: ReviewProvider } | null = null

  /**
   * 复核 Answerer：挂在 `approval/request` 上，先于人工应答取得合格请求。
   *
   * 依赖里的读取函数都是声明在本作用域的函数声明，因此这里可以提前构造；
   * 真正的宿主事实只在每次审批请求发生时读取。
   */
  const reviewAnswerer = createReviewAnswerer({
    registry: reviewRegistry,
    reviewer: () => currentReviewProvider(),
    facts: {
      configFor: (workspaceRoot: string) => {
        const loaded = configFor(workspaceRoot)
        return { config: loaded.config, revision: loaded.revision, degraded: loaded.degraded === true }
      },
      workspaceFor: (session: any) => workspaceForSession(session),
      sandboxModeFor: (session: any) => sandboxModeForSession(session),
      turnFor: (session: any) => readTurnOf(session),
      sessionSelected: (session: any) => sessionSelected(session),
    },
    audit: { record: audit.record },
    logger,
    lifecycle: reviewLifecycle.signal,
  })

  /**
   * 解析审计目录。
   */
  function resolveAuditDirectory(): string {
    const configured = readConfigValue('audit', 'dir')
    if (typeof configured === 'string' && configured.trim() !== '') {
      // 配置里的相对目录锚定在 DSH 主目录，绝不锚定在宿主恰好所处的工作目录。
      return isAbsolute(configured) ? configured : resolve(dshHome, configured)
    }
    return resolve(dshHome, 'dev-policy', 'audit')
  }

  /**
   * 读取一个配置值；任何失败都当成未配置。
   */
  function readConfigValue(section: string, key: string): unknown {
    try {
      const loaded = loadPolicyConfig({ workspaceRoot: '', dshHome, userProfile, rowConfig })
      return loaded.config?.[section]?.[key]
    } catch {
      return undefined
    }
  }

  /**
   * 为一个工作区加载当前生效的策略。
   */
  function configFor(workspaceRoot: string): LoadedPolicy {
    return loadPolicyConfig({ workspaceRoot: workspaceRoot ?? '', dshHome, userProfile, rowConfig })
  }

  /**
   * 用一份给定的插件行配置重新加载生效策略。
   *
   * 设置保存会触发宿主重新挂载本插件；在重挂载完成之前，本运行时仍然持有旧的
   * `rowConfig`。保存响应需要展示刚写入的值，因此必须显式传入新的行配置重新计算，
   * 不能复用 {@link configFor}。
   */
  function configForRow(nextRowConfig: Record<string, unknown>, workspaceRoot: string): LoadedPolicy {
    return loadPolicyConfig({ workspaceRoot: workspaceRoot ?? '', dshHome, userProfile, rowConfig: nextRowConfig })
  }

  /**
   * 取一份宿主服务清单；每次调用都重新读，避免持有可能已经释放的服务。
   */
  function services(): Record<string, any> {
    return {
      shell: safeGet('shell'),
      shellEnv: safeGet('shellEnv'),
      sandboxPolicy: safeGet('sandboxPolicy'),
      workingDirectory: safeGet('workingDirectory'),
      subprocess: safeGet('subprocess'),
    }
  }

  /**
   * 从上下文里取一个服务；取不到或抛错时返回 `undefined`。
   */
  function safeGet(name: string): any {
    try {
      return typeof ctx.get === 'function' ? ctx.get(name) : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 判断这次调用所属会话是否选中了本插件发布的权限选项。
   *
   * 只有在输入框下方的权限菜单里选中 `dev-policy` 时，本插件才接管审查；其它
   * 选项（read-only、workspace-write、用户自定义）一律交回宿主默认链路。
   * 读不到选择时按「未选中」处理，绝不越权接管。
   */
  function isPolicyActive(exec: any): boolean {
    const presets = safeGet('permissionPresets')
    const session = exec?.agent?.session
    if (!presets || session === undefined || typeof presets.current !== 'function') return false
    try {
      return presets.current(session) === POLICY_PRESET_KEY
    } catch {
      return false
    }
  }

  /**
   * 一次执行的会话工作区根目录。
   */
  async function workspaceFor(exec: any): Promise<string> {
    const workingDirectory = safeGet('workingDirectory')
    const agent = exec?.agent
    if (workingDirectory && agent) {
      try {
        if (typeof workingDirectory.ensure === 'function') {
          const ensured = await workingDirectory.ensure(agent, exec?.signal)
          if (typeof ensured === 'string' && ensured.trim() !== '') return ensured
        }
        if (typeof workingDirectory.get === 'function') {
          const current = workingDirectory.get(agent.session)
          if (typeof current === 'string' && current.trim() !== '') return current
        }
      } catch {
        // 落到沙箱策略给出的根目录。
      }
    }
    const sandboxPolicy = safeGet('sandboxPolicy')
    if (sandboxPolicy && typeof sandboxPolicy.workspaceRoot === 'string' && sandboxPolicy.workspaceRoot !== '') {
      return sandboxPolicy.workspaceRoot
    }
    return process.cwd()
  }

  /* ---------------------------------------------------------------- */
  /* AI 复核（设计 §3.1–§3.4）                                          */
  /* ---------------------------------------------------------------- */

  /**
   * 只读地解析会话当前的工作区根目录；解析不到返回 `null`。
   *
   * 供复核 Answerer 在等待推理前后核对事实：工作区变了就不能沿用旧结论。
   */
  function workspaceForSession(session: any): string | null {
    const workingDirectory = safeGet('workingDirectory')
    if (workingDirectory && session !== undefined && typeof workingDirectory.get === 'function') {
      try {
        const current = workingDirectory.get(session)
        if (typeof current === 'string' && current.trim() !== '') return current
      } catch {
        // 落到沙箱策略给出的根目录。
      }
    }
    const sandboxPolicy = safeGet('sandboxPolicy')
    if (sandboxPolicy && typeof sandboxPolicy.workspaceRoot === 'string' && sandboxPolicy.workspaceRoot !== '') {
      return sandboxPolicy.workspaceRoot
    }
    return null
  }

  /** 解析会话当前的沙箱模式；解析不到返回 `unknown`。 */
  function sandboxModeForSession(session: any): string {
    const sandboxPolicy = safeGet('sandboxPolicy')
    try {
      const policy = sandboxPolicy?.resolve(session === undefined ? {} : { session })
      if (policy && typeof policy.mode === 'string') return policy.mode
    } catch {
      // 读不到就按 unknown 处理。
    }
    return 'unknown'
  }

  /** 会话是否仍然在权限菜单里选中本插件。 */
  function sessionSelected(session: any): boolean {
    const presets = safeGet('permissionPresets')
    if (!presets || session === undefined || typeof presets.current !== 'function') return false
    try {
      return presets.current(session) === POLICY_PRESET_KEY
    } catch {
      return false
    }
  }

  /**
   * 取当前可用的 Reviewer Provider。
   *
   * 宿主没有组合出 `ctx.llm`（或它的 `stream` 不可用）时返回 `null`，复核资格随之失败，
   * 请求回到原生人工应答。
   */
  function currentReviewProvider(): ReviewProvider | null {
    const llm = safeGet('llm')
    if (!llm || typeof llm.stream !== 'function') return null
    if (reviewProviderCache !== null && reviewProviderCache.llm === llm) return reviewProviderCache.provider
    const provider = createLlmReviewProvider(ctx)
    if (provider === null) return null
    reviewProviderCache = { llm, provider }
    return provider
  }

  /**
   * 读最近一条直接用户指令的截断摘录。
   *
   * 只取 `source.kind === 'user'` 的文本块，忽略工具结果、项目指令与压缩检查点。读不到
   * （宿主没有暴露会话日志、或还没有用户消息）时返回 `null`，复核资格随之失败。
   */
  function readTaskExcerpt(agent: any): string | null {
    try {
      const session = agent?.session
      if (!session || typeof session.snapshotEvents !== 'function') return null
      // 子 Agent 的「用户消息」由父模型撰写，不是用户原话；首批只复核顶层会话，
      // 子 Agent 的调用继续走人工审批（设计 §3.1 的「用户任务授权」）。
      const header = session.header
      if (header && (header.origin === 'subagent' || header.parentSession !== undefined)) return null
      const events = session.snapshotEvents()
      if (!Array.isArray(events)) return null
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]
        if (!event || event.type !== 'user/message') continue
        const source = event.data?.source
        if (!source || source.kind !== 'user') continue
        const content = event.data?.content
        if (!Array.isArray(content)) continue
        const text = content
          .filter((block: any) => block && block.type === 'text' && typeof block.text === 'string')
          .map((block: any) => block.text)
          .join('\n')
          .trim()
        if (text === '') continue
        // 取尾部：长指令里真正要执行的要求通常在最后。
        return text.length > REVIEW_TASK_MAX_CHARS ? text.slice(-REVIEW_TASK_MAX_CHARS) : text
      }
    } catch {
      // 读不到会话日志不是错误，只是没有授权证据。
    }
    return null
  }

  /** 读会话当前回合号；读不到返回 `null`。 */
  function readTurnOf(session: any): number | null {
    try {
      if (!session || typeof session.snapshotEvents !== 'function') return null
      const events = session.snapshotEvents()
      if (!Array.isArray(events)) return null
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]
        if (!event || event.type !== 'turn/start') continue
        const turn = event.data?.turn
        return typeof turn === 'number' && Number.isFinite(turn) ? turn : null
      }
    } catch {
      // 忽略。
    }
    return null
  }

  /** 一次资格判定的结果，同时写进决策快照供守卫复核。 */
  interface ReviewPreparation {
    /** 是否可以交给 Reviewer。 */
    eligible: boolean
    /** 稳定原因码。 */
    reason: string
    /** 回合号。 */
    turn: number | null
    /** 操作指纹。 */
    fingerprint: string
  }

  /**
   * 判断一次 `dev_exec` 调用能否交给 Reviewer，并在合格时记录待审快照。
   *
   * 调用方保证：只有「本插件把宿主 `allow` 提升为 `ask`」的路径才会走到这里。任何一步
   * 不成立都只是「不自动复核」，原生人工审批照常发生。
   */
  function prepareReview(input: {
    exec: any
    analysis: Analysis
    result: PolicyResult
    workspaceRoot: string
  }): ReviewPreparation {
    const { exec, analysis, result, workspaceRoot } = input
    const identity = identityFor(exec, workspaceRoot)
    const loaded = configFor(workspaceRoot)
    const turn = readTurnOf(exec?.agent?.session)
    const taskExcerpt = readTaskExcerpt(exec?.agent)
    if (identity.sessionId === null || identity.callId === null) {
      reviewRegistry.noteSkip('review-missing-identity')
      return { eligible: false, reason: 'review-missing-identity', turn, fingerprint: '' }
    }

    const command = typeof exec?.arguments?.command === 'string' ? exec.arguments.command : ''
    const targets = relativiseTargets(analysis.targets, workspaceRoot)
    const fingerprint = fingerprintOf({
      sessionId: identity.sessionId,
      tool: result.call.tool,
      executable: analysis.executable,
      subcommand: analysis.subcommand,
      operations: analysis.operations ?? [],
      targets,
      requiresNetwork: analysis.requiresNetwork === true,
      modifiesEnvironment: analysis.modifiesEnvironment === true,
      configRevision: result.call.policyRevision,
    })

    const sandboxModes: string[] = Array.isArray(loaded.config?.policy?.sandboxModes)
      ? loaded.config.policy.sandboxModes.filter((mode: unknown): mode is string => typeof mode === 'string')
      : ['workspace-write']

    // 同一回合里已经拒绝过语义等价的操作：资格检查本身不需要失败，记录一条
    // `reuseDenial` 快照，由 Answerer 直接返回 `rejected`，不再调用模型。
    const duplicateDenial = reviewRegistry.hasDuplicateDenial(identity.sessionId, turn, fingerprint)
    const verdict = evaluateReviewEligibility({
      command,
      tool: result.call.tool,
      decision: result.decision,
      reason: result.reason,
      analysis,
      trustedWorkspace: result.call.trustedWorkspace,
      workspaceRoot,
      sandboxMode: result.call.sandboxMode,
      sandboxModes,
      config: loaded.config ?? {},
      degraded: loaded.degraded === true,
      escalated: true,
      taskExcerpt,
      providerAvailable: currentReviewProvider() !== null,
      budgetExhausted: reviewRegistry.budgetExhausted(identity.sessionId, turn),
      duplicateDenial: false,
      secretLike: looksSecret(command),
    })

    if (!verdict.eligible) {
      reviewRegistry.noteSkip(verdict.reason)
      return { eligible: false, reason: verdict.reason, turn, fingerprint }
    }

    const now = Date.now()
    const record: ReviewRecord = {
      key: reviewKeyOf(identity.sessionId, identity.callId),
      sessionId: identity.sessionId,
      agentId: identity.agentId,
      callId: identity.callId,
      turn,
      tool: result.call.tool,
      command,
      workspaceRoot,
      configRevision: result.call.policyRevision,
      sandboxMode: result.call.sandboxMode,
      sandboxEnforcement: result.call.sandboxEnforcement,
      decision: result.decision,
      reason: result.reason,
      message: result.message,
      profile: result.call.profile,
      trustedWorkspace: result.call.trustedWorkspace,
      ruleIds: [...result.ruleIds],
      executable: analysis.executable,
      subcommand: analysis.subcommand,
      operations: [...(analysis.operations ?? [])],
      targets,
      requiresNetwork: analysis.requiresNetwork === true,
      modifiesEnvironment: analysis.modifiesEnvironment === true,
      compound: analysis.compound === true,
      dynamic: analysis.dynamic === true,
      parseOk: analysis.parseOk !== false,
      taskExcerpt: taskExcerpt ?? '',
      fingerprint,
      ...(duplicateDenial ? { reuseDenial: true } : {}),
      createdAt: now,
      expiresAt: now + REVIEW_RECORD_TTL_MS,
    }
    reviewRegistry.record(record)
    return { eligible: true, reason: duplicateDenial ? 'review-duplicate-denial' : 'eligible', turn, fingerprint }
  }

  /** 读一次调用的复核结论；读不到返回 `null`。 */
  function reviewSettlementFor(exec: any): ReviewSettlement | null {
    const sessionId = stringOrNull(exec?.agent?.session?.id)
    const callId = stringOrNull(exec?.callId)
    if (sessionId === null || callId === null) return null
    return reviewRegistry.settlementFor(reviewKeyOf(sessionId, callId))
  }

  /** 丢弃一次调用仍在册的待审快照（调用已经结束时）。 */
  function forgetReview(exec: any): void {
    const sessionId = stringOrNull(exec?.agent?.session?.id)
    const callId = stringOrNull(exec?.callId)
    if (sessionId === null || callId === null) return
    reviewRegistry.forget(reviewKeyOf(sessionId, callId))
  }

  /**
   * 组装决策快照。
   *
   * `dev_exec` 的原有守卫、复核守卫与审计归集共用这一份结构，字段名只在这里定义一次。
   */
  function snapshotFor(
    exec: any,
    result: PolicyResult,
    workspaceRoot: string,
    review: ReviewPreparation,
  ): Record<string, any> {
    return {
      command: typeof exec?.arguments?.command === 'string' ? exec.arguments.command : '',
      argumentsJson: JSON.stringify(exec?.arguments ?? {}),
      configRevision: result.call.policyRevision,
      workspaceRoot,
      decision: result.decision,
      reason: result.reason,
      ruleIds: [...result.ruleIds],
      escalation: (result as any).escalation ?? null,
      profile: result.call.profile,
      sandboxMode: result.call.sandboxMode,
      analysis: analysisFacts(result.analysis),
      review,
      at: Date.now(),
    }
  }

  /** 原始 shell 也将人工批准绑定到同一组参数、配置、工作区和程序文件。 */
  function revalidateShellExec(exec: any, snapshot: any): { reason: string; code: string } | null {
    const workspaceRoot = resolveStatusWorkspace(exec)
    const loaded = configFor(workspaceRoot)
    if (workspaceRoot !== snapshot.workspaceRoot || loaded.revision !== snapshot.configRevision
        || sandboxModeForSession(exec?.agent?.session) !== snapshot.sandboxMode
        || JSON.stringify(exec?.arguments ?? {}) !== snapshot.argumentsJson) {
      return { code: 'DEV_POLICY_STALE_SNAPSHOT', reason: '审批之后调用参数、工作区、配置或沙箱发生了变化。' }
    }
    const current = analyseExecCommand(snapshot.command, { workspaceRoot, trustedToolRoots: loaded.config?.tools?.trustedRoots })
    if (!sameFacts(current.executables ?? [], snapshot.analysis?.executables ?? [])) {
      return { code: 'DEV_POLICY_STALE_EXECUTABLE', reason: '审批之后程序身份发生了变化，该调用需要重新审批。' }
    }
    return null
  }

  /** 把复核结论投影成审批卡片可展示的脱敏字段。 */
  function projectReviewSettlement(settlement: ReviewSettlement): Record<string, any> {
    return {
      status: settlement.outcome,
      decision: settlement.decision,
      reasonCode: settlement.reasonCode,
      reason: redact(settlement.reason, REVIEW_REASON_DISPLAY_MAX_CHARS),
      model: settlement.model,
      promptVersion: settlement.promptVersion,
      durationMs: settlement.durationMs,
      at: settlement.at,
    }
  }

  /**
   * 复核通过后的最终守卫。
   *
   * 设计 §3.2.4：进入工具分发前，用当前调用与快照重新验证资格和安全边界。参数、工作区、
   * 配置、沙箱或关键目标事实有变化时结束该次调用，后续操作重新审批。人工批准的调用
   * 沿用原有守卫，不在这里额外收紧。
   */
  function revalidateReviewedExec(exec: any, snapshot: any): { reason: string; code: string } | null {
    const review = snapshot?.review
    if (!review || review.eligible !== true) return null
    const settlement = reviewSettlementFor(exec)
    if (settlement === null || settlement.outcome !== 'approved') return null

    const workspaceRoot = typeof snapshot.workspaceRoot === 'string' ? snapshot.workspaceRoot : ''
    const loaded = configFor(workspaceRoot)
    if (loaded.revision !== snapshot.configRevision) {
      return { code: 'DEV_POLICY_REVIEW_STALE_CONFIG', reason: 'AI 复核之后配置发生了变化，该调用需要重新审批。' }
    }
    const view = readReviewConfig(loaded.config)
    if (!isReviewConfigured(view) || loaded.degraded === true) {
      return { code: 'DEV_POLICY_REVIEW_DISABLED', reason: 'AI 复核已被停用，该调用需要重新审批。' }
    }
    const session = exec?.agent?.session
    if (!sessionSelected(session)) {
      return { code: 'DEV_POLICY_REVIEW_STALE_SELECTION', reason: '会话已不再选中「开发策略审查」，该调用需要重新审批。' }
    }
    const currentWorkspace = workspaceForSession(session)
    if (currentWorkspace !== null && currentWorkspace !== workspaceRoot) {
      return { code: 'DEV_POLICY_REVIEW_STALE_WORKSPACE', reason: '会话工作区发生了变化，该调用需要重新审批。' }
    }
    if (sandboxModeForSession(session) !== snapshot.sandboxMode) {
      return { code: 'DEV_POLICY_REVIEW_STALE_SANDBOX', reason: '沙箱模式发生了变化，该调用需要重新审批。' }
    }
    const command = typeof exec?.arguments?.command === 'string' ? exec.arguments.command : ''
    const current = analysisFacts(analyseExecCommand(command, {
      workspaceRoot,
      isDirectory: loaded.config?.isDirectory,
      trustedToolRoots: loaded.config?.tools?.trustedRoots,
    }))
    if (!sameFacts(current, snapshot.analysis)) {
      return { code: 'DEV_POLICY_REVIEW_STALE_CALL', reason: '命令的目标或效果与复核时不一致，该调用需要重新审批。' }
    }
    return null
  }

  /** 复核与设置的只读状态投影。 */
  function reviewStatus(workspaceRoot: string): Record<string, any> {
    const loaded = configFor(workspaceRoot)
    const view = readReviewConfig(loaded.config)
    return {
      enabled: view.enabled,
      mode: view.mode,
      configured: isReviewConfigured(view) && loaded.degraded !== true && currentReviewProvider() !== null,
      provider: view.provider,
      model: view.model,
      timeoutMs: view.timeoutMs,
      operations: [...view.operations],
      onDeny: view.onDeny,
      reviewableActions: REVIEWABLE_ACTIONS.map((entry) => entry.executable === '*'
        ? `${entry.operation}（任意程序）`
        : `${entry.executable} ${entry.subcommands.join('/')}`),
      promptVersion: REVIEW_PROMPT_VERSION,
      pending: reviewRegistry.pendingCount(),
      lastSkip: reviewRegistry.lastSkip(),
      stats: reviewRegistry.stats(),
    }
  }

  /**
   * 汇总一次调用的身份事实。
   */
  function identityFor(exec: any, workspaceRoot: string): CallIdentity {
    const loaded = configFor(workspaceRoot)
    const sessionId = stringOrNull(exec?.agent?.session?.id) ?? stringOrNull(exec?.agent?.id)
    const agentId = stringOrNull(exec?.agent?.id)
    const callId = stringOrNull(exec?.callId)
    const trustedRoots = loaded.config?.workspace?.trustedRoots ?? []
    const trustCurrent = loaded.config?.workspace?.trustCurrentWorkspace !== false
    const trusted = (trustCurrent && workspaceRoot !== '')
      || (Array.isArray(trustedRoots) && trustedRoots.some((root: any) => isWithin(root, workspaceRoot)))

    let sandboxMode: SandboxMode = SANDBOX_MODE.UNKNOWN
    let sandboxEnforcement: string | null = null
    const sandboxPolicy = safeGet('sandboxPolicy')
    try {
      const session = exec?.agent?.session
      const policy = sandboxPolicy?.resolve(session === undefined ? {} : { session })
      if (policy && typeof policy.mode === 'string') sandboxMode = policy.mode as SandboxMode
    } catch {
      sandboxMode = SANDBOX_MODE.UNKNOWN
    }

    return {
      sessionId,
      agentId,
      callId,
      profile: loaded.config?.profile ?? 'windows-dev',
      workspaceRoot,
      trusted,
      sandboxMode,
      sandboxEnforcement,
    }
  }

  /**
   * 为引擎构造不可变的调用事实。
   */
  function callContextFor(exec: any, identity: CallIdentity, toolName: string): CallContext {
    const loaded = configFor(identity.workspaceRoot)
    return {
      tool: toolName,
      sessionId: identity.sessionId,
      agentId: identity.agentId,
      callId: identity.callId,
      workspaceRoot: identity.workspaceRoot,
      profile: identity.profile,
      trustedWorkspace: identity.trusted,
      sandboxMode: identity.sandboxMode,
      sandboxEnforcement: identity.sandboxEnforcement,
      policyRevision: loaded.revision,
    }
  }

  /**
   * 归类一次调用。
   */
  async function analyse(toolName: string, args: any, workspaceRoot: string): Promise<Analysis> {
    const configured = configFor(workspaceRoot)
    if (isRawShellTool(toolName) || toolName === 'dev_exec') {
      const command = typeof args?.command === 'string' ? args.command : ''
      return analyseExecCommand(command, { workspaceRoot, isDirectory: configured.config?.isDirectory,
        trustedToolRoots: configured.config?.tools?.trustedRoots })
    }
    return analyseFsCall(toolName, args ?? {}, { workspaceRoot })
  }

  /**
   * 组装引擎需要的外部助手。
   */
  function helpersFor(workspaceRoot: string): PolicyHelpers {
    const loaded = configFor(workspaceRoot)
    const extraPatterns = loaded.config?.workspace?.protectedPaths ?? []
    const variables: Record<string, string> = { WORKSPACE: workspaceRoot, DSH_HOME: dshHome, USERPROFILE: userProfile }
    return {
      isProtectedPath: (target: string) => isProtectedPath(target, {
        workspaceRoot,
        extraPatterns,
        variables,
        userProfile,
        dshHome,
      }),
    }
  }

  /**
   * 评估一次调用。预执行、守卫复核、`dev_exec` 与 `dev_policy_explain` 共用这一条路径。
   */
  function decide(exec: any, analysis: Analysis, scope: DecideScope): PolicyResult {
    const identity = identityFor(exec, scope.workspaceRoot)
    const call = callContextFor(exec, identity, scope.toolName ?? String(exec?.name ?? ''))
    const loaded = configFor(scope.workspaceRoot)
    // `evaluateCall` 对受管工具总会给出结果；这里沿用原实现的宽松约定。
    const result = evaluateCall({
      call,
      analysis,
      config: loaded.config,
      helpers: helpersFor(scope.workspaceRoot),
    }) as PolicyResult
    decisionCount += 1
    if (identity.sessionId) {
      lastDecision.set(identity.sessionId, {
        decision: result.decision,
        tool: call.tool,
        reason: result.reason,
        at: new Date().toISOString(),
      })
    }
    // 审批 UI 需要「这一次调用为什么被要求确认」。这里复用刚刚算出的结果，不重新判断，
    // 只把与审批卡片有关的字段投影出来；callId 是宿主给的同一次调用的稳定标识。
    if (identity.callId) {
      rememberApprovalContext(identity.callId, result, analysis, identity)
    }
    return result
  }

  /**
   * 缓存一次调用的审批上下文（按 callId，容量有限，先入先出）。
   *
   * 只保存审批卡片要展示的事实，**不保存**命令原文、环境变量值与任何凭据。目标路径
   * 相对化到工作区，避免把用户主目录的绝对路径泄给浏览器。
   */
  function rememberApprovalContext(
    callId: string,
    result: PolicyResult,
    analysis: Analysis,
    identity: { workspaceRoot: string; sessionId: string | null; profile: string },
  ): void {
    const context: Record<string, any> = {
      callId,
      /** 会话标识：只在进程内用于关联复核结论，不投影给浏览器。 */
      sessionId: identity.sessionId,
      decision: result.decision,
      reason: result.reason,
      ruleIds: Array.isArray(result.ruleIds) ? [...result.ruleIds] : [],
      priority: typeof result.priority === 'number' ? result.priority : 0,
      message: typeof result.message === 'string' ? result.message : '',
      tool: result.call?.tool ?? null,
      executable: analysis?.executable ?? null,
      subcommand: analysis?.subcommand ?? null,
      operations: Array.isArray(analysis?.operations) ? [...analysis.operations] : [],
      targets: relativiseTargets(analysis?.targets, identity.workspaceRoot),
      requiresNetwork: analysis?.requiresNetwork === true,
      modifiesEnvironment: analysis?.modifiesEnvironment === true,
      compound: analysis?.compound === true,
      parseOk: analysis?.parseOk !== false,
      profile: identity.profile,
      sandboxMode: result.call?.sandboxMode ?? 'unknown',
      sandboxEnforcement: result.call?.sandboxEnforcement ?? null,
      escalation: (result as any).escalation ?? null,
      /** AI 复核结论；还没有结算时为 `null`。读取时按需从注册表补齐。 */
      aiReview: null as Record<string, any> | null,
      recordedAt: new Date().toISOString(),
    }
    approvalContexts.set(callId, context)
    if (approvalContexts.size > APPROVAL_CONTEXT_LIMIT) {
      const oldest = approvalContexts.keys().next()
      if (!oldest.done) approvalContexts.delete(oldest.value)
    }
  }

  /**
   * 工作区内的目标转成相对路径；工作区外的保留绝对路径（审批人需要知道它到底在哪）。
   */
  function relativiseTargets(targets: unknown, workspaceRoot: string): string[] {
    if (!Array.isArray(targets)) return []
    return targets
      .filter((target): target is string => typeof target === 'string' && target !== '')
      .slice(0, 50)
      .map((target) => {
        const normalisedRoot = workspaceRoot.replace(/[\\/]+$/, '')
        if (normalisedRoot !== '' && target.toLowerCase().startsWith(normalisedRoot.toLowerCase() + '\\')) {
          return target.slice(normalisedRoot.length + 1).replace(/\\/g, '/')
        }
        if (normalisedRoot !== '' && target.toLowerCase().startsWith(normalisedRoot.toLowerCase() + '/')) {
          return target.slice(normalisedRoot.length + 1).replace(/\\/g, '/')
        }
        return target.replace(/\\/g, '/')
      })
  }

  /**
   * 为一次执行记录决策快照。
   */
  function setSnapshot(exec: any, snapshot: Record<string, any>): void {
    snapshots.set(exec, snapshot)
  }

  /**
   * 取回一次执行的决策快照。
   *
   * 快照是异构的动态文档：闸门阶段写入命令与决策，审计归集阶段读取
   * `executable`、`ruleIds` 等字段，因此这里保持 `any`，不假装有一份固定结构。
   */
  function getSnapshot(exec: any): any {
    return snapshots.get(exec)
  }

  /**
   * 丢弃一次执行的决策快照。
   */
  function clearSnapshot(exec: any): void {
    snapshots.delete(exec)
  }

  /**
   * 汇总 `dev_policy_status` 需要的全部状态。
   */
  function statusFor(exec: any): Record<string, any> {
    const workspaceRoot = resolveStatusWorkspace(exec)
    const loaded = configFor(workspaceRoot)
    const identity = identityFor(exec, workspaceRoot)
    const profileConfig = loaded.config?.profiles?.[loaded.config?.profile] ?? {}
    const dirs = resolveWorkspaceDirs(profileConfig, {
      workspaceRoot,
      variables: { WORKSPACE: workspaceRoot, DSH_HOME: dshHome, USERPROFILE: userProfile },
    })
    const shell = safeGet('shell')
    const executorAvailable = Boolean(shell && typeof shell.execute === 'function' && shell.sandboxMode !== undefined)

    return {
      version: options.version ?? '',
      profile: loaded.config?.profile ?? 'windows-dev',
      workspaceRoot,
      workspaceTrusted: identity.trusted,
      sandboxMode: identity.sandboxMode,
      sandboxEnforcement: identity.sandboxEnforcement,
      executorAvailable,
      guardFailure,
      settingsRoute,
      directories: {
        build: dirs.build,
        cache: dirs.cache,
        temp: dirs.temp,
        config: dirs.config,
        venv: dirs.venv,
      },
      directoriesOutsideWorkspace: dirs.outsideWorkspace,
      ruleCount: Array.isArray(loaded.config?.rules) ? loaded.config.rules.length : 0,
      matchedRecently: decisionCount,
      shellTools: profileConfig?.shellTools ?? loaded.config?.policy?.shellTools ?? 'ask',
      auditEnabled: loaded.config?.audit?.enabled !== false,
      auditDirectory,
      configErrors: loaded.errors ?? [],
      configWarnings: loaded.warnings ?? [],
      lastDecision: identity.sessionId ? lastDecision.get(identity.sessionId) : undefined,
      layers: loaded.layers ?? [],
      review: reviewStatus(workspaceRoot),
    }
  }

  /**
   * 只做读取时用的工作区解析，不触发任何副作用。
   */
  function resolveStatusWorkspace(exec: any): string {
    const agent = exec?.agent
    const workingDirectory = safeGet('workingDirectory')
    if (workingDirectory && agent && typeof workingDirectory.get === 'function') {
      try {
        const current = workingDirectory.get(agent.session)
        if (typeof current === 'string' && current.trim() !== '') return current
      } catch {
        // 忽略。
      }
    }
    const sandboxPolicy = safeGet('sandboxPolicy')
    if (sandboxPolicy && typeof sandboxPolicy.workspaceRoot === 'string' && sandboxPolicy.workspaceRoot !== '') {
      return sandboxPolicy.workspaceRoot
    }
    return process.cwd()
  }

  /**
   * 不执行命令，只复现一条命令的决策。
   */
  function explainCommand(command: string, workspaceRoot: string): Record<string, any> {
    const loaded = configFor(workspaceRoot)
    const analysis = analyseExecCommand(command, { workspaceRoot, trustedToolRoots: loaded.config?.tools?.trustedRoots })
    const identity = identityFor(undefined, workspaceRoot)
    const call = callContextFor(undefined, identity, 'dev_exec')
    // 同 `decide`：受管入口总会得到结果。
    const result = evaluateCall({
      call,
      analysis,
      config: loaded.config,
      helpers: helpersFor(workspaceRoot),
    }) as DecisionResult
    const caveats: string[] = []
    if (loaded.degraded) caveats.push('某个配置层未通过校验，自动放行已停用，所有受管调用都需要人工确认')
    if (identity.sandboxMode === SANDBOX_MODE.UNKNOWN) caveats.push('当前上下文中无法解析出沙箱模式')
    if (analysis.dynamic) caveats.push('该命令使用了变量或生成的文本，真实调用无法与本次分析绑定')
    return {
      command,
      decision: result.decision,
      reason: result.reason,
      profile: call.profile,
      ruleIds: result.ruleIds,
      message: result.message,
      escalation: result.escalation ?? null,
      analysis,
      caveats,
    }
  }

  /**
   * 校验当前生效的配置，并逐项检查配置目录。
   */
  function validateConfiguration(exec: any, workspaceRootOverride?: string): Record<string, any> {
    const workspaceRoot = typeof workspaceRootOverride === 'string' && workspaceRootOverride !== ''
      ? workspaceRootOverride
      : resolveStatusWorkspace(exec)
    const loaded = configFor(workspaceRoot)
    const profileConfig = loaded.config?.profiles?.[loaded.config?.profile] ?? {}
    const dirs = resolveWorkspaceDirs(profileConfig, {
      workspaceRoot,
      variables: { WORKSPACE: workspaceRoot, DSH_HOME: dshHome, USERPROFILE: userProfile },
    })
    const pathChecks: PathCheck[] = []
    for (const [key, value] of Object.entries({
      build: dirs.build,
      cache: dirs.cache,
      temp: dirs.temp,
      config: dirs.config,
      venv: dirs.venv,
    })) {
      const within = isWithin(workspaceRoot, value)
      pathChecks.push({
        path: `${key}: ${value}`,
        ok: within,
        message: within ? '位于工作区内' : '解析到工作区之外，将被拒绝',
      })
    }
    for (const root of loaded.config?.workspace?.trustedRoots ?? []) {
      pathChecks.push({ path: `受信任根目录：${root}`, ok: true, message: '已配置' })
    }
    const trustedRoots = loaded.config?.workspace?.trustedRoots ?? []
    const trustCurrent = loaded.config?.workspace?.trustCurrentWorkspace !== false
    const workspaceTrusted = trustCurrent || (Array.isArray(trustedRoots)
      && trustedRoots.some((root: any) => {
        try { return isWithin(root, workspaceRoot) } catch { return false }
      }))
    return {
      layers: loaded.layers,
      preset: loaded.config?.profile,
      revision: loaded.revision,
      errors: loaded.errors,
      warnings: loaded.warnings,
      violations: loaded.violations,
      pathChecks,
      ruleSummary: (loaded.config?.rules ?? []).map((rule: any) => ({
        id: rule.id,
        action: rule.action,
        priority: rule.priority ?? 0,
      })),
      workspaceRoot,
      workspaceTrusted,
      trustedRoots,
      review: reviewStatus(workspaceRoot),
    }
  }

  /**
   * 为一次提示词组装生成动态上下文。
   */
  function stateText(assembleContext?: { agent?: any }): string {
    const agent = assembleContext?.agent
    const exec = agent ? { agent } : undefined
    const status = statusFor(exec)
    const parts: string[] = [
      `当前生效的开发策略：预设 \`${status.profile}\`，工作区 \`${status.workspaceRoot}\`，沙箱 \`${status.sandboxMode}\`${status.sandboxEnforcement ? `（${status.sandboxEnforcement}）` : ''}，工作区${status.workspaceTrusted ? '受信任' : '不受信任'}。`,
      `构建目录 \`${status.directories.build}\`，缓存目录 \`${status.directories.cache}\`，临时目录 \`${status.directories.temp}\`，venv \`${status.directories.venv}\`。`,
      `已配置 ${status.ruleCount} 条规则；${status.shellTools === 'restrict' ? '原始 shell 工具已对该 agent 隐藏' : '原始 shell 调用需要确认'}。`,
    ]
    if (!status.executorAvailable) parts.push('`dev_exec` 不可用：未组合出可约束进程的 shell 执行器。')
    if (status.guardFailure) parts.push('`dev_exec` 因沙箱完整性校验失败已停用；请查看 `dev_policy_status`。')
    if (status.configErrors?.length) parts.push(`存在 ${status.configErrors.length} 个配置错误；请运行 \`dev_policy_validate\`。`)
    if (status.review) {
      const review = status.review
      if (review.configured === true) {
        parts.push(`AI 复核：已启用（${review.provider}/${review.model}，模式 \`${review.mode}\`，可复核 ${review.operations.length > 0 ? review.operations.join(', ') : '（无）'}）；不符合条件、超时或出错时仍由人工审批。`)
      } else if (review.enabled === true) {
        parts.push(`AI 复核：已启用但尚不能生效（模式 \`${review.mode}\`，provider/model 或可复核操作缺失）；当前仍由人工审批。`)
      } else {
        parts.push('AI 复核：未启用，所有需要确认的调用都由人工审批。')
      }
    }
    return parts.join(' ')
  }

  return {
    config: (workspaceRoot: string) => configFor(workspaceRoot).config,
    configFor,
    /** 用给定的行配置重新加载；设置保存后的响应使用，避免读到旧快照。 */
    configForRow,
    workspaceFor,
    identityFor,
    callContextFor,
    analyse,
    decide,
    helpersFor,
    services,
    snapshot: { get: getSnapshot, set: setSnapshot, clear: clearSnapshot },
    /** 组装 `dev_exec` 的决策快照（闸门、守卫与审计共用）。 */
    snapshotFor,
    revalidateShellExec,
    /** AI 复核：资格判定、审批应答、守卫复核与状态投影。 */
    review: {
      prepare: (input: { exec: any; analysis: Analysis; result: PolicyResult; workspaceRoot: string }) => prepareReview(input),
      handleApproval: (request: any, next: any) => reviewAnswerer.handle(request, next),
      settlementFor: (exec: any) => reviewSettlementFor(exec),
      forget: (exec: any) => forgetReview(exec),
      revalidate: (exec: any, snapshot: any) => revalidateReviewedExec(exec, snapshot),
      status: (workspaceRoot: string) => reviewStatus(workspaceRoot),
      invalidate: (reason: string) => reviewRegistry.invalidate(reason),
      dispose: () => { reviewLifecycle.abort(new Error('dev-policy review disposed')) },
    },
    audit: { record: audit.record, flush: audit.flush },
    logger,
    guardFailure: {
      get: () => guardFailure,
      set: (value: any) => { guardFailure = value },
      clear: () => { guardFailure = null },
    },
    statusFor,
    explainCommand,
    validateConfiguration,
    stateText,
    isPolicyActive,
    /**
     * 按 callId 取一次调用的审批上下文；读不到返回 null。
     *
     * AI 复核结论在读取时按需从注册表补齐：复核可能发生在上下文写入之后（等待推理
     * 期间），这样卡片轮询时总能看到最新结论，而不需要额外的推送通道。
     */
    approvalContextFor: (callId: unknown): Record<string, any> | null => {
      if (typeof callId !== 'string' || callId === '') return null
      const context = approvalContexts.get(callId)
      if (context === undefined) return null
      if (context.aiReview === null || context.aiReview === undefined) {
        const sessionId = typeof context.sessionId === 'string' ? context.sessionId : ''
        if (sessionId !== '') {
          const settlement = reviewRegistry.settlementFor(reviewKeyOf(sessionId, callId))
          if (settlement !== null) context.aiReview = projectReviewSettlement(settlement)
        }
      }
      return context
    },
    management: {
      statusFor: (exec: any) => statusFor(exec),
      explainCommand: (command: string, workspaceRoot: string) => explainCommand(command, workspaceRoot),
      validateConfiguration: (exec?: any, workspaceRoot?: string) => validateConfiguration(exec, workspaceRoot),
      isPolicyActive: (exec: any) => isPolicyActive(exec),
    },
    devExec: {
      isPolicyActive: (exec: any) => isPolicyActive(exec),
      // 配置是分层合并出来的动态文档：执行器只声明自己用到的那部分字段，
      // 因此这两处保持 `any`，不让两份局部视图互相约束。
      config: (): any => bootstrap.config,
      configFor: (workspaceRoot: string): any => configFor(workspaceRoot).config,
      workspaceFor: (exec: any) => {
        const workspaceRoot = resolveStatusWorkspace(exec)
        return identityFor(exec, workspaceRoot)
      },
      decide: (exec: any, analysis: Analysis) => {
        const workspaceRoot = resolveStatusWorkspace(exec)
        return decide(exec, analysis, { workspaceRoot, toolName: 'dev_exec' })
      },
      snapshot: { get: getSnapshot, clear: clearSnapshot },
      audit: { record: audit.record },
      logger,
      services: {
        get: (name: string) => safeGet(name),
      },
      guardFailure: {
        get: () => guardFailure,
        set: (value: any) => { guardFailure = value },
      },
      helpersFor,
    },
    auditDirectory,
    /** 由插件入口回填设置接口的注册结果。 */
    setSettingsRoute: (value: { registered: boolean; path: string; error?: string }) => {
      settingsRoute = value
    },
  }
}

/**
 * 只接受非空字符串，其它输入一律当 `null`。
 */
function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * 归一化分析事实，供决策快照与复核守卫比较。
 *
 * 只保留会影响最终执行的字段；分析器的临时结构（例如复合命令的 `units`）不参与比较。
 */
function analysisFacts(analysis: Analysis): Record<string, any> {
  const extended = analysis as Analysis & { invokesShell?: boolean }
  return {
    executable: extended.executable ?? null,
    executables: extended.executables ?? [],
    subcommand: extended.subcommand ?? null,
    operations: [...(extended.operations ?? [])],
    targets: [...(extended.targets ?? [])],
    rejectedPaths: [...(extended.rejectedPaths ?? [])],
    pathsWithinWorkspace: extended.pathsWithinWorkspace !== false,
    parseOk: extended.parseOk !== false,
    compound: extended.compound === true,
    dynamic: extended.dynamic === true,
    requiresNetwork: extended.requiresNetwork === true,
    modifiesEnvironment: extended.modifiesEnvironment === true,
    invokesShell: extended.invokesShell === true,
  }
}

/** 比较两份分析事实是否等价；序列化失败按「不等价」处理。 */
function sameFacts(left: unknown, right: unknown): boolean {
  try {
    return JSON.stringify(left) === JSON.stringify(right)
  } catch {
    return false
  }
}

export { DECISION, OPERATION, TOOL_KIND, isFsWriteTool, isManagedTool, unitsOf }
