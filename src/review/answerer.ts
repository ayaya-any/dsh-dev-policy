/**
 * AI 复核的 Answerer。
 *
 * 设计 §3.2：复核处理器先于人工应答取得符合资格的请求，再由同一原生链路负责结算。
 *
 * 处理器挂在宿主的 `approval/request` waterfall 上（`prepend: true`，因此排在
 * Web/Desktop 的人工应答者之前）。它只认领闸门已经记录过快照的那一次调用，其余请求
 * 原样调用 `next()`：
 *
 *   - 模型 `approve` 且请求事实仍一致 → `'allowed-once'`
 *   - 模型 `deny`                      → `'rejected'`
 *   - 模型 `human` / 超时 / Provider 错误 / 非法响应 / 证据缺失 / 事实变化 → `next()`
 *   - 宿主取消                          → `'cancelled'`（由宿主审批服务原生结算）
 *
 * 每个请求最多发起一次推理：快照在开始推理之前就已被原子取用。迟到的响应只用于审计。
 */

import { redact } from '../audit/log.js'
import { isReviewConfigured, readReviewConfig } from './eligibility.js'
import { buildReviewInput, renderReviewMessages, REVIEW_PROMPT_VERSION, REVIEW_SYSTEM_PROMPT } from './prompt.js'
import { parseReviewOutput } from './protocol.js'
import { createTimeoutSignal, combineSignals, type ReviewProvider } from './adapter.js'
import type { ReviewRegistry, ReviewSettlementInput } from './registry.js'
import type { ReviewOutcome, ReviewRecord, ReviewSettlement } from './contracts.js'

/** 宿主审批接口的关闭词汇（`ApprovalOutcome`）。 */
export type ApprovalOutcomeValue = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** Answerer 需要的宿主事实。全部在调用发生时才读取，绝不缓存会话对象。 */
export interface ReviewHostFacts {
  /** 读工作区当前生效的配置。 */
  configFor: (workspaceRoot: string) => { config: Record<string, any>; revision: string; degraded: boolean }
  /** 读会话当前的工作区根目录；读不到时返回 `null`。 */
  workspaceFor: (session: any) => string | null
  /** 读会话当前的沙箱模式。 */
  sandboxModeFor: (session: any) => string
  /** 读会话当前的回合号；读不到时返回 `null`。 */
  turnFor: (session: any) => number | null
  /** 会话是否仍然选中本插件的权限项。 */
  sessionSelected: (session: any) => boolean
}

/** 记录一条审计的接口。 */
export interface ReviewAuditSink {
  record: (entry: Record<string, unknown>) => void
}

/** `createReviewAnswerer` 的依赖。 */
export interface ReviewAnswererDeps {
  /** 待审请求注册表。 */
  registry: ReviewRegistry
  /** 取当前可用的 Provider；宿主未组合出 `ctx.llm` 时返回 `null`。 */
  reviewer: () => ReviewProvider | null
  /** 宿主事实读取器。 */
  facts: ReviewHostFacts
  /** 审计接收器。 */
  audit: ReviewAuditSink
  /** 插件日志器。 */
  logger: { warn: (...args: any[]) => void }
  /** 插件生命周期信号；卸载时中止仍在等待的推理。 */
  lifecycle: AbortSignal
  /** 时间来源；默认系统时钟。 */
  clock?: { now: () => number }
  /** 结算回调：运行时用它把脱敏结论投影到审批上下文。 */
  onSettled?: (record: ReviewRecord, settlement: ReviewSettlement) => void
}

/** 复核 Answerer 的对外表面。 */
export interface ReviewAnswerer {
  /** 处理一次 `approval/request`。 */
  handle: (request: any, next: () => Promise<ApprovalOutcomeValue>) => Promise<ApprovalOutcomeValue>
}

/**
 * 创建复核 Answerer。
 *
 * 返回的 `handle` 永不抛错：任何内部异常都收敛成 `next()`，把决定权交回原生人工应答。
 */
export function createReviewAnswerer(deps: ReviewAnswererDeps): ReviewAnswerer {
  const clock = deps.clock ?? { now: () => Date.now() }

  async function handle(
    request: any,
    next: () => Promise<ApprovalOutcomeValue>,
  ): Promise<ApprovalOutcomeValue> {
    try {
      return await run(request, next)
    } catch (error) {
      deps.logger.warn('dsh-dev-policy: AI 复核处理失败，转人工应答：%s', messageOf(error))
      return next()
    }
  }

  async function run(request: any, next: () => Promise<ApprovalOutcomeValue>): Promise<ApprovalOutcomeValue> {
    const agent = request?.agent
    const session = agent?.session
    const sessionId = typeof session?.id === 'string' ? session.id : ''
    const agentId = typeof agent?.id === 'string' ? agent.id : null
    const callId = typeof request?.callId === 'string' ? request.callId : ''
    const toolName = typeof request?.toolName === 'string' ? request.toolName : ''
    // 关联需要的标识缺一不可；缺了就完全交回原生链。
    if (sessionId === '' || callId === '' || toolName === '') return next()

    const record = deps.registry.take({ sessionId, agentId, toolName, callId })
    if (record === null) return next()

    // 同一回合内已经拒绝过语义等价的操作：直接复用拒绝结论，不再调用模型，
    // 也不把请求重新交给人工。这是 README/设计里的 duplicate-denial 路径。
    if (record.reuseDenial === true) {
      settleWith(record, {
        outcome: 'duplicate-denial',
        decision: null,
        reasonCode: null,
        reason: '同一回合内等价操作已被复核拒绝，复用该结论',
        model: null,
        promptVersion: REVIEW_PROMPT_VERSION,
        durationMs: 0,
      }, 'rejected')
      return 'rejected'
    }

    // 请求在进入复核前就已经被宿主取消：不要发起推理，否则会为一次已取消的
    // 操作用户命令原文和任务摘录送给模型。
    if (request?.signal?.aborted === true) {
      settleWith(record, {
        outcome: 'cancelled',
        decision: null,
        reasonCode: null,
        reason: '审批请求在复核开始前已被取消',
        model: null,
        promptVersion: REVIEW_PROMPT_VERSION,
        durationMs: 0,
      }, 'cancelled')
      return 'cancelled'
    }

    const startedAt = clock.now()

    // ---- 等待前的事实复核：配置、会话选择、工作区、沙箱 --------------------
    const stale = staleReason(record, session)
    if (stale !== null) {
      settleWith(record, { outcome: 'stale', decision: null, reasonCode: null, reason: stale, model: null, promptVersion: REVIEW_PROMPT_VERSION, durationMs: 0 }, null)
      return next()
    }

    const provider = deps.reviewer()
    if (provider === null) {
      settleWith(record, { outcome: 'provider-error', decision: null, reasonCode: null, reason: '未组合出可用的模型 Provider', model: null, promptVersion: REVIEW_PROMPT_VERSION, durationMs: 0 }, null)
      return next()
    }

    const view = readReviewConfig(deps.facts.configFor(record.workspaceRoot).config)
    const timeout = createTimeoutSignal(view.timeoutMs)
    const requestSignal: AbortSignal | undefined = request?.signal
    const combined = combineSignals([
      ...(requestSignal === undefined ? [] : [requestSignal]),
      deps.lifecycle,
      timeout.signal,
    ])

    // 取消：宿主自己会把请求结算成 `cancelled`，这里只需尽早停掉推理。
    let cancelled = false
    const onAbort = (): void => { cancelled = true }
    combined.signal.addEventListener('abort', onAbort, { once: true })

    let result
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    try {
      // `createTimeoutSignal` 只是协作式的：如果 Provider 不理会 signal，await 会
      // 永远挂住，而本监听器是 prepend，用户连原生审批卡片都看不到。因此这里再用
      // 一个独立的 Promise.race 做硬超时兜底；迟到的结果只被忽略。
      const reviewPromise = Promise.resolve().then(() => provider.review({
        provider: view.provider,
        model: view.model,
        sessionId,
        promptVersion: REVIEW_PROMPT_VERSION,
        system: REVIEW_SYSTEM_PROMPT,
        messages: renderReviewMessages(buildReviewInput(record, {
          profile: record.profile,
          message: record.message,
          trustedWorkspace: record.trustedWorkspace,
        })),
        timeoutMs: view.timeoutMs,
        signal: combined.signal,
      }))
      const raced = await Promise.race([
        reviewPromise.then(
          (value) => ({ kind: 'result' as const, value }),
          (error) => ({ kind: 'error' as const, error }),
        ),
        new Promise<{ kind: 'timeout' }>((resolve) => {
          // 这个计时器必须保持 ref：它本身就是兜底，`unref` 会让事件循环在
          // Provider 永不结束时提前退出，审批请求反而永远不返回。
          timeoutTimer = setTimeout(() => resolve({ kind: 'timeout' }), view.timeoutMs)
        }),
      ])
      if (raced.kind === 'timeout') {
        settleWith(record, {
          outcome: 'timeout',
          decision: null,
          reasonCode: null,
          reason: '复核推理超时',
          model: `${view.provider}:${view.model}`,
          promptVersion: REVIEW_PROMPT_VERSION,
          durationMs: Math.max(0, clock.now() - startedAt),
        }, null)
        return next()
      }
      if (raced.kind === 'error') {
        settleWith(record, {
          outcome: 'provider-error',
          decision: null,
          reasonCode: null,
          reason: redact(messageOf(raced.error), 200),
          model: `${view.provider}:${view.model}`,
          promptVersion: REVIEW_PROMPT_VERSION,
          durationMs: Math.max(0, clock.now() - startedAt),
        }, null)
        return next()
      }
      result = raced.value
    } finally {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      combined.signal.removeEventListener('abort', onAbort)
      combined.dispose()
      timeout.dispose()
    }

    const durationMs = Math.max(0, clock.now() - startedAt)
    const model = `${view.provider}:${view.model}`

    // ---- 推理失败：一律回落人工 -------------------------------------------
    if (!result.ok) {
      const outcome: ReviewOutcome = result.failure === 'timeout'
        ? 'timeout'
        : result.failure === 'cancelled'
          ? 'cancelled'
          : result.failure === 'invalid-response'
            ? 'invalid-response'
            : 'provider-error'
      settleWith(record, {
        outcome,
        decision: null,
        reasonCode: null,
        reason: redact(result.message, 200),
        model,
        promptVersion: REVIEW_PROMPT_VERSION,
        durationMs,
      }, null)
      if (outcome === 'cancelled' && lifecycleCancelled(deps.lifecycle) !== true) return 'cancelled'
      return next()
    }

    // 迟到的响应只用于诊断：取消已经发生，结论不再参与决策。
    // 超时是「复核没有结论」，必须回到人工（`next()`），不能伪装成宿主取消。
    if (cancelled || combined.signal.aborted) {
      const timedOut = timeout.signal.aborted
      settleWith(record, {
        outcome: timedOut ? 'timeout' : 'cancelled',
        decision: null,
        reasonCode: null,
        reason: timedOut ? '复核推理超时' : '请求已取消，迟到的复核结论被丢弃',
        model,
        promptVersion: REVIEW_PROMPT_VERSION,
        durationMs,
      }, null)
      if (timedOut) return next()
      if (lifecycleCancelled(deps.lifecycle) === true) return next()
      return 'cancelled'
    }

    // ---- 严格校验模型输出 --------------------------------------------------
    const parsed = parseReviewOutput(result.text)
    if (!parsed.ok) {
      settleWith(record, {
        outcome: 'invalid-response',
        decision: null,
        reasonCode: null,
        reason: parsed.error,
        model,
        promptVersion: REVIEW_PROMPT_VERSION,
        durationMs,
      }, null)
      return next()
    }

    // ---- 结算前再核对一次事实：参数之外的任何变化都重新审批 -----------------
    const changed = staleReason(record, session)
    if (changed !== null) {
      settleWith(record, {
        outcome: 'stale',
        decision: parsed.value.decision,
        reasonCode: parsed.value.reasonCode,
        reason: changed,
        model,
        promptVersion: REVIEW_PROMPT_VERSION,
        durationMs,
      }, null)
      return next()
    }

    // 模型拒绝但部署允许“一次性覆盖”：先在原生审批里询问用户；无论用户允许
    // 一次、拒绝还是取消，都把最终审批结论写进同一条复核审计。
    if (parsed.value.decision === 'deny' && view.onDeny === 'ask-user') {
      const denial = {
        outcome: 'denied' as const,
        decision: 'deny' as const,
        reasonCode: parsed.value.reasonCode,
        reason: parsed.value.reason,
        model,
        promptVersion: REVIEW_PROMPT_VERSION,
        durationMs,
      }
      // 先让审批卡片看到模型拒绝结论；人工作答后再写最终审计与计数。
      deps.registry.preview(record, denial)
      const approval = await next()
      settleWith(record, {
        ...denial,
        // 人工允许一次时不要把该操作加入“等价拒绝复用”或拒绝预算；人工确认
        // 拒绝时才保留复用与预算语义。
        recordDenial: approval !== 'allowed-once',
        countAsDenial: approval !== 'allowed-once',
      }, approval)
      return approval
    }

    const settlement = settleWith(record, {
      outcome: parsed.value.decision === 'approve' ? 'approved' : parsed.value.decision === 'deny' ? 'denied' : 'human',
      decision: parsed.value.decision,
      reasonCode: parsed.value.reasonCode,
      reason: parsed.value.reason,
      model,
      promptVersion: REVIEW_PROMPT_VERSION,
      durationMs,
    }, parsed.value.decision === 'approve' ? 'allowed-once' : parsed.value.decision === 'deny' ? 'rejected' : null)

    if (settlement.outcome === 'approved') return 'allowed-once'
    if (settlement.outcome === 'denied') return 'rejected'
    return next()
  }

  /**
   * 检查请求事实是否仍然与快照一致。
   *
   * 返回 `null` 表示仍然一致；否则返回一句可以直接写进审计的说明。
   */
  function staleReason(record: ReviewRecord, session: any): string | null {
    if (clock.now() >= record.expiresAt) return '待审快照已过期'
    const loaded = deps.facts.configFor(record.workspaceRoot)
    if (loaded.revision !== record.configRevision) return '配置在等待复核期间发生了变化'
    if (loaded.degraded) return '配置未通过校验，复核已停用'
    const view = readReviewConfig(loaded.config)
    if (!isReviewConfigured(view)) return '部署已不再启用自动复核'
    if (deps.facts.sessionSelected(session) !== true) return '会话已不再选中开发策略审查'
    const currentTurn = deps.facts.turnFor(session)
    if (record.turn !== null && currentTurn !== null && currentTurn !== record.turn) {
      return '审批请求已经越过原回合'
    }
    const workspaceRoot = deps.facts.workspaceFor(session)
    if (workspaceRoot !== null && workspaceRoot !== record.workspaceRoot) return '会话工作区发生了变化'
    const sandboxMode = deps.facts.sandboxModeFor(session)
    if (sandboxMode !== record.sandboxMode) return '沙箱模式发生了变化'
    return null
  }

  /** 结算并（可选）写一条审计。 */
  function settleWith(
    record: ReviewRecord,
    input: ReviewSettlementInput,
    approvalOutcome: ApprovalOutcomeValue | null,
  ): ReviewSettlement {
    const settlement = deps.registry.settle(record, input)
    try {
      deps.audit.record({
        sessionId: record.sessionId,
        agentId: record.agentId,
        callId: record.callId,
        tool: record.tool,
        executable: record.executable,
        subcommand: record.subcommand,
        profile: record.profile,
        ruleIds: record.ruleIds,
        policyDecision: record.decision,
        reason: record.reason,
        outcome: 'review',
        reviewOutcome: settlement.outcome,
        reviewDecision: settlement.decision,
        reviewReasonCode: settlement.reasonCode,
        reviewReason: settlement.reason,
        reviewModel: settlement.model,
        reviewPromptVersion: settlement.promptVersion,
        reviewDurationMs: settlement.durationMs,
        approvalOutcome,
      })
    } catch (error) {
      deps.logger.warn('dsh-dev-policy: 复核审计写入失败：%s', messageOf(error))
    }
    try {
      deps.onSettled?.(record, settlement)
    } catch {
      // 投影失败绝不影响审批结论。
    }
    return settlement
  }

  return { handle }
}

/** 插件生命周期是否已经中止（热重载 / 卸载）。 */
function lifecycleCancelled(signal: AbortSignal): boolean {
  return signal.aborted === true
}

/** 取出错误信息文本。 */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}
