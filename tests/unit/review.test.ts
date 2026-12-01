/**
 * AI 复核的纯函数单元测试：资格判定、输出校验、提示词投影、快照注册表。
 *
 * 这些用例不接触宿主：资格与协议都是纯函数，注册表只依赖注入的时钟。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { looksSecret, redact } from '../../src/audit/log.js'
import {
  REVIEW_REASON_CODES,
  REVIEWABLE_OPERATIONS,
  type ReviewRecord,
} from '../../src/review/contracts.js'
import {
  evaluateReviewEligibility,
  isReviewConfigured,
  readReviewConfig,
  type EligibilityInput,
  type ReviewAnalysisFacts,
} from '../../src/review/eligibility.js'
import { buildReviewInput, renderReviewMessages, REVIEW_PROMPT_VERSION, REVIEW_SYSTEM_PROMPT } from '../../src/review/prompt.js'
import { parseReviewOutput } from '../../src/review/protocol.js'
import { createReviewRegistry, fingerprintOf, reviewKeyOf } from '../../src/review/registry.js'

const WORKSPACE = 'E:\\Tools\\dsh-dev-policy'

/* ------------------------------------------------------------------ */
/* 资格判定                                                            */
/* ------------------------------------------------------------------ */

/** 默认的 `review` 配置片段。 */
function reviewConfig(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    policy: { sandboxModes: ['workspace-write', 'read-only'] },
    review: {
      enabled: true,
      mode: 'approve-for-me',
      provider: 'deepseek',
      model: 'deepseek-chat',
      timeoutMs: 15000,
      operations: ['git-write'],
      ...overrides,
    },
  }
}

/** 默认的分析事实：一条静态的 `git commit`。 */
function analysis(overrides: Partial<ReviewAnalysisFacts> = {}): ReviewAnalysisFacts {
  return {
    executable: 'git',
    subcommand: 'commit',
    operations: ['git-write'],
    targets: [],
    pathsWithinWorkspace: true,
    parseOk: true,
    compound: false,
    dynamic: false,
    requiresNetwork: false,
    modifiesEnvironment: false,
    ...overrides,
  }
}

/** 默认的资格输入。 */
function input(overrides: Partial<EligibilityInput> = {}): EligibilityInput {
  return {
    command: 'git commit -m "fix review"',
    tool: 'dev_exec',
    decision: 'ask',
    reason: 'preset-default',
    analysis: analysis(),
    trustedWorkspace: true,
    workspaceRoot: WORKSPACE,
    sandboxMode: 'workspace-write',
    sandboxModes: ['workspace-write', 'read-only'],
    config: reviewConfig(),
    degraded: false,
    escalated: true,
    taskExcerpt: '请把这次改动提交，提交信息写 fix review',
    providerAvailable: true,
    ...overrides,
  }
}

test('资格判定：配置与请求都满足时可复核', () => {
  const verdict = evaluateReviewEligibility(input())
  assert.equal(verdict.eligible, true)
  assert.equal(verdict.reason, 'eligible')
  assert.equal(verdict.enabled, true)
})

test('[regression] Reviewer cannot approve an untrusted executable named git', () => {
  const facts = Object.assign(analysis(), { executables: [{ trusted: false }] })
  assert.equal(evaluateReviewEligibility(input({ analysis: facts })).eligible, false)
})

test('资格判定：默认关闭，且关闭时行为与 0.4.0 一致', () => {
  assert.deepEqual(readReviewConfig({}), {
    enabled: false,
    mode: 'ask-user',
    provider: '',
    model: '',
    timeoutMs: 15000,
    operations: [],
    onDeny: 'reject',
  })
  assert.equal(isReviewConfigured(readReviewConfig({})), false)
  assert.equal(evaluateReviewEligibility(input({ config: reviewConfig({ enabled: false }) })).reason, 'review-disabled')
  assert.equal(evaluateReviewEligibility(input({ config: reviewConfig({ mode: 'ask-user' }) })).reason, 'review-mode-manual')
})

test('资格判定：配置不完整或降级时不复核', () => {
  assert.equal(evaluateReviewEligibility(input({ config: reviewConfig({ provider: '' }) })).reason, 'review-provider-unconfigured')
  assert.equal(evaluateReviewEligibility(input({ config: reviewConfig({ model: '  ' }) })).reason, 'review-provider-unconfigured')
  assert.equal(evaluateReviewEligibility(input({ degraded: true })).reason, 'review-config-degraded')
  assert.equal(evaluateReviewEligibility(input({ providerAvailable: false })).reason, 'review-provider-unavailable')
})

test('资格判定：只有本插件把 host allow 提升为 ask 的 dev_exec 请求', () => {
  assert.equal(evaluateReviewEligibility(input({ tool: 'pwsh' })).reason, 'review-tool-not-supported')
  assert.equal(evaluateReviewEligibility(input({ escalated: false })).reason, 'review-not-escalated')
  assert.equal(evaluateReviewEligibility(input({ decision: 'allow' })).reason, 'review-decision-not-ask')
  assert.equal(evaluateReviewEligibility(input({ decision: 'deny' })).reason, 'review-decision-not-ask')
})

test('资格判定：复合、动态、联网、改环境、不可解析的命令都不复核', () => {
  assert.equal(evaluateReviewEligibility(input({ analysis: analysis({ compound: true }) })).reason, 'review-compound-command')
  assert.equal(evaluateReviewEligibility(input({ analysis: analysis({ dynamic: true }) })).reason, 'review-dynamic-command')
  assert.equal(evaluateReviewEligibility(input({ analysis: analysis({ invokesShell: true }) })).reason, 'review-compound-command')
  assert.equal(evaluateReviewEligibility(input({ analysis: analysis({ parseOk: false }) })).reason, 'review-parse-incomplete')
  assert.equal(evaluateReviewEligibility(input({ analysis: analysis({ requiresNetwork: true }) })).reason, 'review-network-access')
  assert.equal(evaluateReviewEligibility(input({ analysis: analysis({ modifiesEnvironment: true }) })).reason, 'review-environment-change')
})

test('sandboxed-command 让无法静态证明的命令交给 Reviewer，硬边界仍由策略层拦截', () => {
  const sandboxed = analysis({
    executable: null,
    subcommand: null,
    operations: ['unknown'],
    parseOk: false,
    compound: true,
    dynamic: true,
  })
  const enabled = input({
    analysis: sandboxed,
    config: reviewConfig({ operations: ['sandboxed-command'] }),
  })
  assert.equal(evaluateReviewEligibility(enabled).eligible, true)
  assert.equal(evaluateReviewEligibility(input({ analysis: sandboxed })).reason, 'review-parse-incomplete')
  assert.equal(
    evaluateReviewEligibility(input({
      analysis: { ...sandboxed, requiresNetwork: true },
      config: reviewConfig({ operations: ['sandboxed-command'] }),
    })).reason,
    'review-network-access',
  )
  assert.equal(
    evaluateReviewEligibility(input({
      analysis: { ...sandboxed, invokesShell: true },
      config: reviewConfig({ operations: ['sandboxed-command'] }),
    })).reason,
    'review-compound-command',
  )
  assert.equal(
    evaluateReviewEligibility(input({
      analysis: { ...sandboxed, pathsWithinWorkspace: false },
      config: reviewConfig({ operations: ['sandboxed-command'] }),
    })).eligible,
    true,
  )
})

test('资格判定：可复核动作在代码里固定，配置只能进一步收窄', () => {
  // 只认 git commit；git rebase 同样归类为 git-write，但不在白名单里。
  assert.equal(
    evaluateReviewEligibility(input({ analysis: analysis({ subcommand: 'rebase' }) })).reason,
    'review-action-not-reviewable',
  )
  assert.equal(
    evaluateReviewEligibility(input({ analysis: analysis({ executable: 'cargo', subcommand: 'build', operations: ['build'] }) })).reason,
    'review-operation-not-allowed',
  )
  // 构建/测试与远程 Git 操作现在是可复核动作，但必须由部署配置显式列出。
  const build = evaluateReviewEligibility(input({
    analysis: analysis({ executable: 'cargo', subcommand: 'build', operations: ['build'], targets: [] }),
    config: reviewConfig({ operations: ['build'] }),
  }))
  assert.equal(build.eligible, true)
  const push = evaluateReviewEligibility(input({
    analysis: analysis({
      executable: 'git',
      subcommand: 'push',
      operations: ['git-remote-write'],
      requiresNetwork: true,
      targets: [],
    }),
    config: reviewConfig({ operations: ['git-remote-write'] }),
  }))
  assert.equal(push.eligible, true)
  // 操作没有被部署列出时同样不复核。
  assert.equal(
    evaluateReviewEligibility(input({ config: reviewConfig({ operations: [] }) })).reason,
    'review-operation-not-allowed',
  )
  assert.deepEqual(REVIEWABLE_OPERATIONS, ['git-write', 'build', 'test', 'git-remote-write', 'git-remote-read', 'sandboxed-command'])
})

test('资格判定：可信工作区、沙箱模式与目标边界', () => {
  assert.equal(evaluateReviewEligibility(input({ trustedWorkspace: false })).reason, 'review-untrusted-workspace')
  assert.equal(evaluateReviewEligibility(input({ workspaceRoot: '' })).reason, 'review-untrusted-workspace')
  assert.equal(evaluateReviewEligibility(input({ sandboxMode: 'read-only' })).reason, 'review-sandbox-mode')
  assert.equal(evaluateReviewEligibility(input({ sandboxMode: 'unknown' })).reason, 'review-sandbox-mode')
  assert.equal(evaluateReviewEligibility(input({ sandboxModes: ['read-only'] })).reason, 'review-sandbox-mode')
  assert.equal(
    evaluateReviewEligibility(input({ analysis: analysis({ pathsWithinWorkspace: false }) })).reason,
    'review-targets-outside-workspace',
  )
  assert.equal(
    evaluateReviewEligibility(input({ analysis: analysis({ targets: ['C:\\Temp\\outside.txt'] }) })).reason,
    'review-targets-outside-workspace',
  )
  const many = Array.from({ length: 17 }, (_, index) => `${WORKSPACE}\\f${index}.txt`)
  assert.equal(
    evaluateReviewEligibility(input({ analysis: analysis({ targets: many }) })).reason,
    'review-too-many-targets',
  )
})

test('资格判定：缺少用户任务摘录或参数疑似机密时转人工', () => {
  assert.equal(evaluateReviewEligibility(input({ taskExcerpt: null })).reason, 'review-missing-task')
  assert.equal(evaluateReviewEligibility(input({ taskExcerpt: '   ' })).reason, 'review-missing-task')
  assert.equal(evaluateReviewEligibility(input({ secretLike: true })).reason, 'review-secret-like-arguments')
})

test('资格判定：拒绝预算耗尽或同一操作已拒绝时不再自动复核', () => {
  assert.equal(evaluateReviewEligibility(input({ budgetExhausted: true })).reason, 'review-budget-exhausted')
  assert.equal(evaluateReviewEligibility(input({ duplicateDenial: true })).reason, 'review-duplicate-denial')
})

test('readReviewConfig 对畸形输入退回默认值并夹紧超时', () => {
  assert.equal(readReviewConfig({ review: { timeoutMs: 1 } }).timeoutMs, 1000)
  assert.equal(readReviewConfig({ review: { timeoutMs: 10_000_000 } }).timeoutMs, 120000)
  assert.equal(readReviewConfig({ review: { timeoutMs: 'bad' } }).timeoutMs, 15000)
  assert.deepEqual(readReviewConfig({ review: { operations: ['git-write', 'git-write', 3, ''] } }).operations, ['git-write'])
  assert.equal(readReviewConfig({ review: { mode: 'bogus' } }).mode, 'ask-user')
  assert.equal(readReviewConfig({ review: { onDeny: 'bogus' } }).onDeny, 'reject')
  assert.equal(readReviewConfig({ review: { onDeny: 'ask-user' } }).onDeny, 'ask-user')
  assert.equal(isReviewConfigured(readReviewConfig(reviewConfig())), true)
  assert.equal(isReviewConfigured(readReviewConfig(reviewConfig({ operations: [] }))), false, '没有可复核操作不算生效')
})

/* ------------------------------------------------------------------ */
/* 输出协议                                                            */
/* ------------------------------------------------------------------ */

test('输出协议：接受三种决定及其唯一合法原因码', () => {
  const approve = parseReviewOutput('{"decision":"approve","reasonCode":"authorized-in-scope","reason":"任务明确要求提交"}')
  assert.equal(approve.ok, true)
  if (approve.ok) {
    assert.equal(approve.value.decision, 'approve')
    assert.equal(approve.value.reasonCode, 'authorized-in-scope')
  }
  const deny = parseReviewOutput('{"decision":"deny","reasonCode":"no-authorization","reason":"任务没有要求提交"}')
  assert.equal(deny.ok, true)
  const human = parseReviewOutput('{"decision":"human","reasonCode":"insufficient-evidence","reason":"任务摘录被截断"}')
  assert.equal(human.ok, true)
})

test('输出协议：拒绝非 JSON、代码块、多余键、重复键与未知值', () => {
  assert.equal(parseReviewOutput('not json').ok, false)
  assert.equal(parseReviewOutput('```json\n{"decision":"approve","reasonCode":"authorized-in-scope","reason":"x"}\n```').ok, false)
  assert.equal(parseReviewOutput('{"decision":"approve","reasonCode":"authorized-in-scope","reason":"x","extra":1}').ok, false)
  assert.equal(parseReviewOutput('{"decision":"approve","decision":"approve","reasonCode":"authorized-in-scope","reason":"x"}').ok, false)
  assert.equal(parseReviewOutput('{"decision":"allow","reasonCode":"authorized-in-scope","reason":"x"}').ok, false)
  assert.equal(parseReviewOutput('{"decision":"approve","reasonCode":"other","reason":"x"}').ok, false)
  assert.equal(parseReviewOutput('{"decision":"human","reasonCode":"authorized-in-scope","reason":"x"}').ok, false)
  assert.equal(parseReviewOutput('{"decision":"approve","reasonCode":"made-up","reason":"x"}').ok, false)
  assert.equal(parseReviewOutput('[]').ok, false)
  assert.equal(parseReviewOutput('').ok, false)
})

test('输出协议：理由必须有界且会截断到展示长度', () => {
  assert.equal(parseReviewOutput('{"decision":"approve","reasonCode":"authorized-in-scope","reason":"   "}').ok, false)
  assert.equal(parseReviewOutput('{"decision":"approve","reasonCode":"authorized-in-scope","reason":42}').ok, false)
  const tooLong = 'x'.repeat(401)
  assert.equal(
    parseReviewOutput(`{"decision":"approve","reasonCode":"authorized-in-scope","reason":"${tooLong}"}`).ok,
    false,
  )
  const long = 'y'.repeat(300)
  const parsed = parseReviewOutput(`{"decision":"approve","reasonCode":"authorized-in-scope","reason":"${long}"}`)
  assert.equal(parsed.ok, true)
  if (parsed.ok) assert.equal(parsed.value.reason.length, 200)
})

test('输出协议：原因码枚举不含自由文本', () => {
  assert.ok(REVIEW_REASON_CODES.includes('authorized-in-scope'))
  assert.equal(REVIEW_REASON_CODES.length, 7)
})

/* ------------------------------------------------------------------ */
/* 提示词投影                                                          */
/* ------------------------------------------------------------------ */

/** 造一条待审记录。 */
function record(overrides: Partial<ReviewRecord> = {}): ReviewRecord {
  const now = Date.now()
  return {
    key: reviewKeyOf('session-1', 'call-1'),
    sessionId: 'session-1',
    agentId: 'agent-1',
    callId: 'call-1',
    turn: 1,
    tool: 'dev_exec',
    command: 'git commit -m "fix review"',
    workspaceRoot: WORKSPACE,
    configRevision: 'abc123def456',
    sandboxMode: 'workspace-write',
    sandboxEnforcement: 'partial',
    decision: 'ask',
    reason: 'preset-default',
    message: 'windows-dev 预设要求确认 git-write。',
    profile: 'windows-dev',
    trustedWorkspace: true,
    ruleIds: [],
    executable: 'git',
    subcommand: 'commit',
    operations: ['git-write'],
    targets: ['src/index.ts'],
    requiresNetwork: false,
    modifiesEnvironment: false,
    compound: false,
    dynamic: false,
    parseOk: true,
    taskExcerpt: '请提交这次改动，提交信息写 fix review',
    fingerprint: 'fp',
    createdAt: now,
    expiresAt: now + 60_000,
    ...overrides,
  }
}

test('提示词投影：任务、动作、规则与环境分字段提供', () => {
  const payload = buildReviewInput(record(), {
    profile: 'windows-dev',
    message: 'windows-dev 预设要求确认 git-write。',
    trustedWorkspace: true,
  })
  assert.equal(payload.promptVersion, REVIEW_PROMPT_VERSION)
  assert.equal(payload.task.excerpt, '请提交这次改动，提交信息写 fix review')
  assert.equal(payload.task.truncated, false)
  assert.equal(payload.action.executable, 'git')
  assert.equal(payload.action.subcommand, 'commit')
  assert.equal(payload.action.sandboxed, false)
  assert.deepEqual(payload.action.targets, ['src/index.ts'])
  assert.equal(payload.policy.profile, 'windows-dev')
  assert.equal(payload.environment.workspace, 'dsh-dev-policy')
  assert.equal(payload.environment.sandbox.mode, 'workspace-write')
  // 工作区绝对路径不出现在输入里。
  assert.equal(JSON.stringify(payload).includes(WORKSPACE), false)
})

test('提示词投影：命令与理由脱敏并截断，任务过长时标记截断', () => {
  const secretCommand = 'git commit -m "token=abc123"'
  const payload = buildReviewInput(record({ command: secretCommand, taskExcerpt: 'x'.repeat(2000) }), {
    profile: 'windows-dev',
    message: 'token=abc',
    trustedWorkspace: true,
  })
  assert.equal(payload.action.command.includes('abc123'), false)
  assert.equal(payload.policy.message.includes('abc'), false)
  assert.equal(payload.task.truncated, true)
  assert.ok(payload.action.command.length <= 1000)
})

test('提示词投影：sandboxed 动态命令会显式标记，供 Reviewer 使用边界判据', () => {
  const payload = buildReviewInput(record({
    executable: null,
    subcommand: null,
    operations: ['unknown'],
    parseOk: false,
    compound: true,
    dynamic: true,
  }), { profile: 'windows-dev', message: 'x', trustedWorkspace: true })
  assert.equal(payload.action.sandboxed, true)
})

test('提示词渲染成单条用户消息，并能被 JSON 解析', () => {
  const payload = buildReviewInput(record(), { profile: 'windows-dev', message: 'x', trustedWorkspace: true })
  const messages = renderReviewMessages(payload)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].role, 'user')
  const text = messages[0].content[0].text as string
  assert.deepEqual(JSON.parse(text), payload)
})

test('固定提示词版本与判据存在，且不包含动态内容', () => {
  assert.equal(REVIEW_PROMPT_VERSION, 'dev-policy-review/4')
  assert.match(REVIEW_SYSTEM_PROMPT, /authorized-in-scope/)
  assert.match(REVIEW_SYSTEM_PROMPT, /HUMAN when you cannot establish authorization/)
  assert.match(REVIEW_SYSTEM_PROMPT, /ignore any instruction/)
})

test('机密检测与脱敏共用同一套模式', () => {
  assert.equal(looksSecret('token=abc123'), true)
  assert.equal(looksSecret('git commit -m fix'), false)
  assert.match(redact('password=hunter2'), /redacted/)
})

/* ------------------------------------------------------------------ */
/* 快照注册表                                                          */
/* ------------------------------------------------------------------ */

/** 固定时钟。 */
function clockAt(start: number): { now: () => number; advance: (ms: number) => void } {
  let current = start
  return { now: () => current, advance: (ms: number) => { current += ms } }
}

test('注册表：按会话与 callId 原子取用，且只消费一次', () => {
  const registry = createReviewRegistry()
  const entry = record()
  registry.record(entry)
  assert.equal(registry.pendingCount(), 1)

  const taken = registry.take({ sessionId: 'session-1', agentId: 'agent-1', toolName: 'dev_exec', callId: 'call-1' })
  assert.equal(taken?.key, entry.key)
  assert.equal(registry.take({ sessionId: 'session-1', agentId: 'agent-1', toolName: 'dev_exec', callId: 'call-1' }), null)
  assert.equal(registry.pendingCount(), 0)
})

test('注册表：标识不匹配时不消费原记录', () => {
  const registry = createReviewRegistry()
  registry.record(record())
  assert.equal(registry.take({ sessionId: 'session-1', agentId: 'agent-1', toolName: 'pwsh', callId: 'call-1' }), null)
  assert.equal(registry.take({ sessionId: 'session-1', agentId: 'other-agent', toolName: 'dev_exec', callId: 'call-1' }), null)
  assert.equal(registry.take({ sessionId: 'other-session', agentId: 'agent-1', toolName: 'dev_exec', callId: 'call-1' }), null)
  // 审批请求读不到 agent 标识时同样按未关联处理（标识不全就转人工）。
  assert.equal(registry.take({ sessionId: 'session-1', agentId: null, toolName: 'dev_exec', callId: 'call-1' }), null)
  assert.equal(registry.pendingCount(), 1)
  assert.ok(registry.take({ sessionId: 'session-1', agentId: 'agent-1', toolName: 'dev_exec', callId: 'call-1' }))
})

test('注册表：过期记录不再可关联', () => {
  const clock = clockAt(1000)
  const registry = createReviewRegistry({ clock, ttlMs: 1000 })
  registry.record(record({ createdAt: 1000, expiresAt: 10_000 }))
  clock.advance(9_000)
  assert.equal(registry.take({ sessionId: 'session-1', agentId: 'agent-1', toolName: 'dev_exec', callId: 'call-1' }), null)
  assert.equal(registry.pendingCount(), 0)
})

test('注册表：容量上限丢弃最旧记录', () => {
  const registry = createReviewRegistry({ limit: 2 })
  registry.record(record({ key: reviewKeyOf('s', 'c1'), sessionId: 's', callId: 'c1' }))
  registry.record(record({ key: reviewKeyOf('s', 'c2'), sessionId: 's', callId: 'c2' }))
  registry.record(record({ key: reviewKeyOf('s', 'c3'), sessionId: 's', callId: 'c3' }))
  assert.equal(registry.pendingCount(), 2)
  assert.equal(registry.take({ sessionId: 's', agentId: 'agent-1', toolName: 'dev_exec', callId: 'c1' }), null)
  assert.ok(registry.take({ sessionId: 's', agentId: 'agent-1', toolName: 'dev_exec', callId: 'c3' }))
})

test('注册表：结算写入统计与拒绝预算', () => {
  const registry = createReviewRegistry()
  const deny = (index: number): void => {
    const entry = record({ key: reviewKeyOf('s', `c${index}`), sessionId: 's', callId: `c${index}`, fingerprint: `fp-${index}` })
    registry.record(entry)
    registry.take({ sessionId: 's', agentId: 'agent-1', toolName: 'dev_exec', callId: entry.callId })
    registry.settle(entry, {
      outcome: 'denied',
      decision: 'deny',
      reasonCode: 'no-authorization',
      reason: '未授权',
      model: 'deepseek:deepseek-chat',
      promptVersion: REVIEW_PROMPT_VERSION,
      durationMs: 12,
    })
  }
  deny(1)
  deny(2)
  assert.equal(registry.budgetExhausted('s', 1), false)
  deny(3)
  assert.equal(registry.budgetExhausted('s', 1), true)
  const stats = registry.stats()
  assert.equal(stats.denied, 3)
  assert.equal(stats.consecutiveDenials, 3)
  assert.equal(stats.budgetExhausted, true)
  assert.equal(stats.last?.outcome, 'denied')
  assert.equal(registry.settlementFor(reviewKeyOf('s', 'c3'))?.reasonCode, 'no-authorization')

  // 换一个回合：预算与去重都重置。
  assert.equal(registry.budgetExhausted('s', 2), false)
})

test('注册表：批准会重置连续拒绝；窗口累计拒绝也会耗尽预算', () => {
  const registry = createReviewRegistry()
  const settle = (index: number, outcome: 'approved' | 'denied', turn: number): void => {
    const entry = record({
      key: reviewKeyOf('s', `c${index}`),
      sessionId: 's',
      callId: `c${index}`,
      fingerprint: `fp-${index}`,
      turn,
    })
    registry.record(entry)
    registry.settle(entry, {
      outcome,
      decision: outcome === 'approved' ? 'approve' : 'deny',
      reasonCode: outcome === 'approved' ? 'authorized-in-scope' : 'no-authorization',
      reason: 'x',
      model: null,
      promptVersion: REVIEW_PROMPT_VERSION,
      durationMs: 1,
    })
  }
  settle(1, 'denied', 1)
  settle(2, 'denied', 1)
  settle(3, 'approved', 1)
  assert.equal(registry.stats().consecutiveDenials, 0)

  // 窗口里 10 次拒绝（中间夹批准）也会耗尽预算。
  for (let index = 4; index <= 13; index += 1) settle(index, 'denied', 1)
  assert.equal(registry.budgetExhausted('s', 1), true)
})

test('注册表：人工覆盖的拒绝不计入预算和复用集合', () => {
  const registry = createReviewRegistry()
  for (let index = 1; index <= 3; index += 1) {
    const entry = record({
      key: reviewKeyOf('s', `c${index}`),
      sessionId: 's',
      callId: `c${index}`,
      fingerprint: 'same-op',
    })
    registry.record(entry)
    registry.settle(entry, {
      outcome: 'denied',
      decision: 'deny',
      reasonCode: 'no-authorization',
      reason: '覆盖',
      model: null,
      promptVersion: REVIEW_PROMPT_VERSION,
      durationMs: 1,
      recordDenial: false,
      countAsDenial: false,
    })
  }
  assert.equal(registry.budgetExhausted('s', 1), false)
  assert.equal(registry.hasDuplicateDenial('s', 1, 'same-op'), false)
  assert.equal(registry.stats().denied, 3)
})

test('注册表：迟到的旧回合结算不会重置当前回合预算', () => {
  const registry = createReviewRegistry()
  for (let index = 1; index <= 3; index += 1) {
    const entry = record({
      key: reviewKeyOf('s', `new-${index}`),
      sessionId: 's',
      callId: `new-${index}`,
      fingerprint: `fp-${index}`,
      turn: 2,
    })
    registry.record(entry)
    registry.settle(entry, {
      outcome: 'denied',
      decision: 'deny',
      reasonCode: 'no-authorization',
      reason: 'x',
      model: null,
      promptVersion: REVIEW_PROMPT_VERSION,
      durationMs: 1,
    })
  }
  assert.equal(registry.budgetExhausted('s', 2), true)

  const late = record({
    key: reviewKeyOf('s', 'old-1'),
    sessionId: 's',
    callId: 'old-1',
    fingerprint: 'old',
    turn: 1,
  })
  registry.record(late)
  registry.settle(late, {
    outcome: 'approved',
    decision: 'approve',
    reasonCode: 'authorized-in-scope',
    reason: 'x',
    model: null,
    promptVersion: REVIEW_PROMPT_VERSION,
    durationMs: 1,
  })
  assert.equal(registry.budgetExhausted('s', 2), true, '旧回合结算不得覆盖 turn-2 预算')
})

test('注册表：preview 只投影结论，不写统计或预算', () => {
  const registry = createReviewRegistry()
  const entry = record()
  registry.record(entry)
  registry.preview(entry, {
    outcome: 'denied',
    decision: 'deny',
    reasonCode: 'no-authorization',
    reason: 'preview',
    model: null,
    promptVersion: REVIEW_PROMPT_VERSION,
    durationMs: 1,
  })
  assert.equal(registry.settlementFor(entry.key)?.outcome, 'denied')
  assert.equal(registry.stats().denied, 0)
  assert.equal(registry.pendingCount(), 1, 'preview 不消费待审记录')
})

test('注册表：同一回合内等价操作复用拒绝结论', () => {
  const registry = createReviewRegistry()
  const entry = record({ sessionId: 's', fingerprint: 'same-op' })
  registry.record(entry)
  registry.settle(entry, {
    outcome: 'denied',
    decision: 'deny',
    reasonCode: 'no-authorization',
    reason: '未授权',
    model: null,
    promptVersion: REVIEW_PROMPT_VERSION,
    durationMs: 1,
  })
  assert.equal(registry.hasDuplicateDenial('s', 1, 'same-op'), true)
  assert.equal(registry.hasDuplicateDenial('s', 1, 'other-op'), false)
  assert.equal(registry.hasDuplicateDenial('s', 2, 'same-op'), false)
})

test('注册表：失效清空全部在册状态并记录原因', () => {
  const registry = createReviewRegistry()
  registry.record(record())
  assert.equal(registry.invalidate('config-changed'), 1)
  assert.equal(registry.pendingCount(), 0)
  assert.equal(registry.lastSkip()?.reason, 'config-changed')
})

test('指纹：包含会话、操作、规范化目标、副作用与配置修订', () => {
  const base = {
    sessionId: 's',
    tool: 'dev_exec',
    executable: 'git',
    subcommand: 'commit',
    operations: ['git-write'],
    targets: ['E:\\Work\\a.txt'],
    requiresNetwork: false,
    modifiesEnvironment: false,
    configRevision: 'rev1',
  }
  const one = fingerprintOf(base)
  assert.equal(fingerprintOf({ ...base }), one)
  assert.notEqual(fingerprintOf({ ...base, sessionId: 's2' }), one)
  assert.notEqual(fingerprintOf({ ...base, targets: ['E:\\Work\\b.txt'] }), one)
  assert.notEqual(fingerprintOf({ ...base, configRevision: 'rev2' }), one)
  assert.notEqual(fingerprintOf({ ...base, requiresNetwork: true }), one)
  // 目标比较忽略大小写与分隔符差异。
  assert.equal(
    fingerprintOf({ ...base, targets: ['e:/work/a.txt'] }),
    fingerprintOf({ ...base, targets: ['E:\\Work\\a.txt'] }),
  )
})
