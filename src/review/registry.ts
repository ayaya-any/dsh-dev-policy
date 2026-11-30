/**
 * 待审请求注册表与复核计数。
 *
 * 负责三件事（设计 §3.2、§3.4）：
 *   1. 保存闸门记录下来的「这一次调用」快照，并按宿主审批请求**原子取用一次**；
 *   2. 保存已结算的复核结论，供审批卡片、审计与诊断读取；
 *   3. 维护每会话／每回合的连续拒绝计数、拒绝窗口与语义等价拒绝，给预算判定用。
 *
 * 本模块是纯内存状态，不接触宿主、不读写磁盘。注册表有容量与存活时间上限，因此长时间
 * 运行不会无限增长；配置变化或热重载时调用 `invalidate` 让所有在册记录立即失效。
 */

import {
  REVIEW_BUDGET,
  REVIEW_RECORD_LIMIT,
  REVIEW_RECORD_TTL_MS,
  type ReviewOutcome,
  type ReviewRecord,
  type ReviewSettlement,
  type ReviewStats,
} from './contracts.js'

/** 一次审批请求里用于关联的最小标识。 */
export interface ReviewRequestIdentity {
  /** 会话标识。 */
  sessionId: string
  /** agent 标识；宿主未暴露时为 `null`。 */
  agentId: string | null
  /** 工具名。 */
  toolName: string
  /** 工具调用标识。 */
  callId: string
}

/** 计数用的时间来源。 */
export interface ReviewClock {
  /** 当前毫秒时间戳。 */
  now: () => number
}

/** `settle` 需要的附加事实。 */
export interface ReviewSettlementInput {
  /** 复核结论。 */
  outcome: ReviewOutcome
  /** 模型决定；失败路径为 `null`。 */
  decision: ReviewSettlement['decision']
  /** 原因码；失败路径为 `null`。 */
  reasonCode: ReviewSettlement['reasonCode']
  /** 简短理由；失败路径为空串。 */
  reason: string
  /** 模型标识；未发起推理时为 `null`。 */
  model: string | null
  /** 提示词版本。 */
  promptVersion: string
  /** 推理耗时（毫秒）。 */
  durationMs: number
  /**
   * 是否把这次拒绝记入“等价操作拒绝复用”集合。
   *
   * 默认 `true`；当人工允许一次覆盖了模型拒绝时传 `false`，避免下一次等价操作
   * 被静默自动拒绝。
   */
  recordDenial?: boolean
  /**
   * 是否把这次拒绝计入本回合的连续拒绝/窗口预算。
   *
   * 默认 `true`；人工允许一次覆盖模型拒绝时传 `false`，避免覆盖几次后预算被耗尽。
   */
  countAsDenial?: boolean
}

/** 复核注册表。 */
export interface ReviewRegistry {
  /** 记录一条待审请求。 */
  record: (record: ReviewRecord) => void
  /** 按审批请求原子取用；取不到或标识不匹配时返回 `null`。 */
  take: (identity: ReviewRequestIdentity) => ReviewRecord | null
  /** 结算一次复核，并更新统计与拒绝预算。 */
  settle: (record: ReviewRecord, input: ReviewSettlementInput) => ReviewSettlement
  /**
   * 只登记一条可见的待结算结论，不写统计、预算或审计。
   *
   * 用于 `onDeny: ask-user`：审批卡片需要在人工作答前就看到模型拒绝结论；人工作答
   * 后再由 `settle` 写最终审计与计数。
   */
  preview: (record: ReviewRecord, input: ReviewSettlementInput) => ReviewSettlement
  /** 读一次调用的复核结论。 */
  settlementFor: (key: string) => ReviewSettlement | null
  /** 丢弃一条待审记录（调用结束时）。 */
  forget: (key: string) => void
  /** 让所有待审记录失效，返回被丢弃的条数。 */
  invalidate: (reason: string) => number
  /** 记录一次「资格未通过」的原因，供诊断。 */
  noteSkip: (reason: string) => void
  /** 最近一次资格未通过的原因。 */
  lastSkip: () => { reason: string; at: string } | null
  /** 判断某会话／回合的复核预算是否耗尽。 */
  budgetExhausted: (sessionId: string, turn: number | null) => boolean
  /** 判断同一回合内是否已经有语义等价的拒绝。 */
  hasDuplicateDenial: (sessionId: string, turn: number | null, fingerprint: string) => boolean
  /** 统计快照。 */
  stats: () => ReviewStats
  /** 在册的待审记录条数。 */
  pendingCount: () => number
}

/** `createReviewRegistry` 的选项。 */
export interface ReviewRegistryOptions {
  /** 时间来源；默认系统时钟。 */
  clock?: ReviewClock
  /** 在册记录上限。 */
  limit?: number
  /** 记录存活时间（毫秒）。 */
  ttlMs?: number
}

/** 一个会话在一个回合里的复核预算状态。 */
interface SessionBudget {
  /** 预算归属的回合；回合变化时重置。 */
  turn: number | null
  /** 连续拒绝次数。 */
  consecutiveDenials: number
  /** 最近若干次复核的结论（`true` 表示拒绝）。 */
  window: boolean[]
  /** 本回合已被拒绝的操作指纹。 */
  denied: Set<string>
}

/** 组装待审记录的关联键。 */
export function reviewKeyOf(sessionId: string, callId: string): string {
  return `${sessionId}\u0000${callId}`
}

/**
 * 计算操作指纹。
 *
 * 设计 §3.4：包含会话、操作类型、规范化目标和可判定的副作用。这里再加上配置修订号，
 * 使「配置变了」也算作不同的操作——配置变化后应当重新复核，而不是复用旧拒绝。
 */
export function fingerprintOf(input: {
  sessionId: string
  tool: string
  executable: string | null
  subcommand: string | null
  operations: readonly string[]
  targets: readonly string[]
  requiresNetwork: boolean
  modifiesEnvironment: boolean
  configRevision: string
}): string {
  const operations = [...new Set(input.operations.map((entry) => entry.toLowerCase()))].sort()
  const targets = [...new Set(input.targets.map((entry) => normaliseTarget(entry)))].sort()
  return [
    input.sessionId,
    input.tool,
    input.executable ?? '',
    (input.subcommand ?? '').toLowerCase(),
    operations.join(','),
    targets.join('|'),
    input.requiresNetwork ? 'net' : '-',
    input.modifiesEnvironment ? 'env' : '-',
    input.configRevision,
  ].join('\u0000')
}

/** 目标路径的比较形式：统一分隔符、忽略大小写、去掉尾部斜杠。 */
function normaliseTarget(target: string): string {
  return target.trim().toLowerCase().replace(/[\\/]+/g, '/').replace(/\/+$/g, '')
}

/**
 * 创建复核注册表。
 */
export function createReviewRegistry(options: ReviewRegistryOptions = {}): ReviewRegistry {
  const clock: ReviewClock = options.clock ?? { now: () => Date.now() }
  const limit = positive(options.limit, REVIEW_RECORD_LIMIT)
  const ttlMs = positive(options.ttlMs, REVIEW_RECORD_TTL_MS)

  /** 待审记录：按插入顺序保存，超出上限时丢弃最旧的一条。 */
  const pending = new Map<string, ReviewRecord>()
  /** 已结算的复核结论；同样有容量上限。 */
  const settlements = new Map<string, ReviewSettlement>()
  /** 每个会话的预算状态。 */
  const budgets = new Map<string, SessionBudget>()
  /** 最近一次资格未通过的原因。 */
  let lastSkip: { reason: string; at: string } | null = null

  const counters = {
    reviews: 0,
    approved: 0,
    denied: 0,
    human: 0,
    failures: 0,
    reused: 0,
  }
  let last: ReviewSettlement | null = null
  let lastBudget: { sessionId: string; exhausted: boolean } | null = null

  /** 丢弃过期记录。 */
  function prune(): void {
    const now = clock.now()
    for (const [key, record] of pending) {
      if (record.expiresAt <= now) pending.delete(key)
    }
  }

  /** 保持容量上限。 */
  function trim(map: Map<string, unknown>, max: number): void {
    while (map.size > max) {
      const oldest = map.keys().next()
      if (oldest.done) return
      map.delete(oldest.value)
    }
  }

  /** 取或建一个会话的预算状态；回合变化时重置。 */
  function budgetOf(sessionId: string, turn: number | null): SessionBudget {
    const existing = budgets.get(sessionId)
    if (existing !== undefined && existing.turn === turn) return existing
    const fresh: SessionBudget = {
      turn,
      consecutiveDenials: 0,
      window: [],
      denied: new Set<string>(),
    }
    budgets.set(sessionId, fresh)
    trim(budgets, limit)
    return fresh
  }

  function record(entry: ReviewRecord): void {
    prune()
    pending.delete(entry.key)
    pending.set(entry.key, entry)
    trim(pending, limit)
  }

  function take(identity: ReviewRequestIdentity): ReviewRecord | null {
    prune()
    if (identity.sessionId === '' || identity.callId === '') return null
    const key = reviewKeyOf(identity.sessionId, identity.callId)
    const found = pending.get(key)
    if (found === undefined) return null
    // 标识匹配是硬条件：工具或 agent 不一致说明不是同一次调用，按未关联处理，
    // 但也不消费原来那条记录。
    if (found.tool !== identity.toolName) return null
    if (found.agentId !== null && identity.agentId !== found.agentId) return null
    pending.delete(key)
    return found
  }

  function makeSettlement(input: ReviewSettlementInput): ReviewSettlement {
    return {
      outcome: input.outcome,
      decision: input.decision,
      reasonCode: input.reasonCode,
      reason: input.reason,
      model: input.model,
      promptVersion: input.promptVersion,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      at: new Date(clock.now()).toISOString(),
    }
  }

  function rememberSettlement(entry: ReviewRecord, settlement: ReviewSettlement): void {
    settlements.delete(entry.key)
    settlements.set(entry.key, settlement)
    trim(settlements, limit)
  }

  function preview(entry: ReviewRecord, input: ReviewSettlementInput): ReviewSettlement {
    const settlement = makeSettlement(input)
    rememberSettlement(entry, settlement)
    last = settlement
    return settlement
  }

  function settle(entry: ReviewRecord, input: ReviewSettlementInput): ReviewSettlement {
    const settlement = makeSettlement(input)
    rememberSettlement(entry, settlement)
    last = settlement

    const existing = budgets.get(entry.sessionId)
    // 迟到的旧回合结算不能重置当前回合的预算。只有新回合或同回合才更新。
    const oldTurn = existing !== undefined
      && existing.turn !== null
      && entry.turn !== null
      && entry.turn < existing.turn
    const budget = oldTurn ? null : budgetOf(entry.sessionId, entry.turn)
    lastBudget = { sessionId: entry.sessionId, exhausted: false }
    if (budget !== null) {
      switch (input.outcome) {
        case 'approved':
          counters.reviews += 1
          counters.approved += 1
          budget.consecutiveDenials = 0
          budget.window.push(false)
          break
        case 'denied':
          counters.reviews += 1
          counters.denied += 1
          if (input.countAsDenial === false) {
            // 人工允许一次覆盖了模型拒绝：预算应视为一次通过，而不是拒绝。
            budget.consecutiveDenials = 0
            budget.window.push(false)
          } else {
            budget.consecutiveDenials += 1
            budget.window.push(true)
            if (entry.fingerprint !== '' && input.recordDenial !== false) budget.denied.add(entry.fingerprint)
          }
          break
        case 'human':
          counters.reviews += 1
          counters.human += 1
          budget.consecutiveDenials = 0
          budget.window.push(false)
          break
        case 'duplicate-denial':
          counters.reused += 1
          break
        default:
          counters.reviews += 1
          counters.failures += 1
          budget.consecutiveDenials = 0
          budget.window.push(false)
          break
      }
      if (budget.window.length > REVIEW_BUDGET.windowSize) {
        budget.window.splice(0, budget.window.length - REVIEW_BUDGET.windowSize)
      }
      lastBudget = { sessionId: entry.sessionId, exhausted: budgetExhaustedOf(budget) }
    }
    return settlement
  }

  /** 预算是否耗尽。 */
  function budgetExhaustedOf(budget: SessionBudget): boolean {
    if (budget.consecutiveDenials >= REVIEW_BUDGET.consecutiveDenials) return true
    const denials = budget.window.reduce((total, denied) => total + (denied ? 1 : 0), 0)
    return denials >= REVIEW_BUDGET.windowDenials
  }

  function budgetExhausted(sessionId: string, turn: number | null): boolean {
    const budget = budgets.get(sessionId)
    if (budget === undefined || budget.turn !== turn) return false
    return budgetExhaustedOf(budget)
  }

  function hasDuplicateDenial(sessionId: string, turn: number | null, fingerprint: string): boolean {
    if (fingerprint === '') return false
    const budget = budgets.get(sessionId)
    if (budget === undefined || budget.turn !== turn) return false
    return budget.denied.has(fingerprint)
  }

  function stats(): ReviewStats {
    const budget = lastBudget === null ? undefined : budgets.get(lastBudget.sessionId)
    return {
      reviews: counters.reviews,
      approved: counters.approved,
      denied: counters.denied,
      human: counters.human,
      failures: counters.failures,
      reused: counters.reused,
      last,
      consecutiveDenials: budget?.consecutiveDenials ?? 0,
      budgetExhausted: lastBudget?.exhausted === true,
    }
  }

  return {
    record,
    take,
    settle,
    preview,
    settlementFor: (key: string) => settlements.get(key) ?? null,
    forget: (key: string) => { pending.delete(key) },
    invalidate: (reason: string) => {
      const count = pending.size
      pending.clear()
      settlements.clear()
      budgets.clear()
      lastSkip = { reason, at: new Date(clock.now()).toISOString() }
      return count
    },
    noteSkip: (reason: string) => {
      lastSkip = { reason, at: new Date(clock.now()).toISOString() }
    },
    lastSkip: () => lastSkip,
    budgetExhausted,
    hasDuplicateDenial,
    stats,
    pendingCount: () => pending.size,
  }
}

/** 只接受正整数。 */
function positive(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : fallback
}
