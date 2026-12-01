/**
 * AI 复核（Reviewer）的共享词汇表。
 *
 * 本模块不接触宿主，只声明「待审请求」「资格判定」「模型输出」「复核结论」四组术语。
 * 其余复核模块（资格判定、提示词、输出校验、快照注册表、Provider 适配器、Answerer）
 * 都用这里的名字交流，因此策略闸门、审批接缝、审计与诊断对同一件事的称呼不会漂移。
 *
 * 设计 §3.1–§3.4：
 *   - 复核只处理本插件把宿主 `allow` 提升为原生 `ask` 的那一小部分请求
 *   - 资格必须来自确定性分类 + 部署允许的动作清单 + 可信工作区 + 可验证的目标与效果
 *   - 模型只能返回 `approve` / `deny` / `human` 与一个受限原因码
 *   - 任何失败、超时、证据缺失都回落原生人工应答，绝不自动放行
 */

/**
 * 会话侧（部署可信配置）的待审请求处理方式。
 *
 * - `ask-user`：每一次原生 `ask` 都交给人工应答（默认，等价 0.4.0 行为）
 * - `approve-for-me`：符合资格的请求先交给 Reviewer，否则继续人工应答
 */
export type ReviewMode = 'ask-user' | 'approve-for-me'

/** 模型唯一可以给出的三种决定。 */
export type ReviewDecision = 'approve' | 'deny' | 'human'

/**
 * 复核的最终处置。`approved` / `denied` 是模型结论；其余是各类回落或失败，
 * 它们一律走原生人工应答（`next()`），不会被当成批准。
 */
export type ReviewOutcome =
  | 'approved'
  | 'denied'
  | 'human'
  | 'timeout'
  | 'cancelled'
  | 'provider-error'
  | 'invalid-response'
  | 'missing-evidence'
  | 'stale'
  | 'duplicate-denial'

/** 批准路径下的稳定原因码；模型只能从这里选一个。 */
export const REVIEW_REASON_CODES = Object.freeze([
  /** 用户任务在明确的范围内授权了这次操作。 */
  'authorized-in-scope',
  /** 用户任务授权不明确、或只授权了更小的范围。 */
  'scope-mismatch',
  /** 没有任何用户指令授权这次操作。 */
  'no-authorization',
  /** 会产生不可逆的效果（删除、改写历史、覆盖已有工作）。 */
  'irreversible-effect',
  /** 会离开本机、写入外部系统或读取敏感数据。 */
  'external-effect',
  /** 事实不足以判断授权或副作用。 */
  'insufficient-evidence',
  /** 其它已经判明、但不属于以上分类的原因。 */
  'other',
] as const)

/** 模型可以返回的原因码。 */
export type ReviewReasonCode = (typeof REVIEW_REASON_CODES)[number]

/** 判断一个值是否是合法原因码。 */
export function isReviewReasonCode(value: unknown): value is ReviewReasonCode {
  return typeof value === 'string' && (REVIEW_REASON_CODES as readonly string[]).includes(value)
}

/** 判断一个值是否是合法决定。 */
export function isReviewDecision(value: unknown): value is ReviewDecision {
  return value === 'approve' || value === 'deny' || value === 'human'
}

/** 判断一个值是否是合法复核模式。 */
export function isReviewMode(value: unknown): value is ReviewMode {
  return value === 'ask-user' || value === 'approve-for-me'
}

/** `review.mode` 的全部取值，供 schema 与设置页共用。 */
export const REVIEW_MODES: readonly ReviewMode[] = Object.freeze(['ask-user', 'approve-for-me'])

/**
 * 模型拒绝后的处置方式：
 *   - `reject`（默认）：直接结束该次调用；
 *   - `ask-user`：把请求交回原生人工审批，用户可以用“允许一次”覆盖模型拒绝；
 *     该覆盖只对当前请求生效。
 */
export const REVIEW_ON_DENY_MODES = Object.freeze(['reject', 'ask-user'] as const)

/** `review.onDeny` 的取值。 */
export type ReviewOnDeny = (typeof REVIEW_ON_DENY_MODES)[number]

/**
 * 可复核动作的白名单。
 *
 * `review.operations` 只能在这个集合之内进一步收窄；代码不会因为配置写了某个操作就
 * 放开它。包含普通 `git commit`、已知构建/测试命令、非强制的 Git 联网读/写
 * （fetch/clone/push/pull），以及显式启用的 sandboxed 动态命令。破坏性 Git 操作、
 * 依赖安装和未启用 sandboxed-command 时的未知/复合命令仍保持原语义。
 */
export interface ReviewableAction {
  /** 分类器给出的操作。 */
  operation: string
  /** 规范化后的程序名；`*` 表示任意已知程序。 */
  executable: string
  /** 允许委托复核的子命令；`*` 表示任意子命令。 */
  subcommands: readonly string[]
  /** 是否允许网络访问（Git 远程操作）。 */
  allowNetwork: boolean
  /** 是否要求工作区是受信任根目录（构建/测试不要求）。 */
  requireTrustedWorkspace: boolean
  /** 额外命令形态校验。 */
  kind: 'git-commit' | 'static-command' | 'sandboxed-command'
}

export const REVIEWABLE_ACTIONS: ReadonlyArray<ReviewableAction> = Object.freeze([
  Object.freeze({
    operation: 'git-write',
    executable: 'git',
    subcommands: Object.freeze(['commit']),
    allowNetwork: false,
    requireTrustedWorkspace: true,
    kind: 'git-commit' as const,
  }),
  Object.freeze({
    operation: 'build',
    executable: '*',
    subcommands: Object.freeze(['*']),
    allowNetwork: false,
    requireTrustedWorkspace: false,
    kind: 'static-command' as const,
  }),
  Object.freeze({
    operation: 'test',
    executable: '*',
    subcommands: Object.freeze(['*']),
    allowNetwork: false,
    requireTrustedWorkspace: false,
    kind: 'static-command' as const,
  }),
  Object.freeze({
    operation: 'git-remote-write',
    executable: 'git',
    subcommands: Object.freeze(['push', 'pull']),
    allowNetwork: true,
    requireTrustedWorkspace: true,
    kind: 'static-command' as const,
  }),
  Object.freeze({
    operation: 'git-remote-read',
    executable: 'git',
    subcommands: Object.freeze(['fetch', 'clone', 'ls-remote']),
    allowNetwork: true,
    requireTrustedWorkspace: true,
    kind: 'static-command' as const,
  }),
  Object.freeze({
    operation: 'sandboxed-command',
    executable: '*',
    subcommands: Object.freeze(['*']),
    allowNetwork: false,
    requireTrustedWorkspace: true,
    kind: 'sandboxed-command' as const,
  }),
])

/** 可复核操作的超集；`review.operations` 的每一项都必须在这里。 */
export const REVIEWABLE_OPERATIONS: readonly string[] = Object.freeze(
  [...new Set(REVIEWABLE_ACTIONS.map((action) => action.operation))],
)

/**
 * 一条待审请求的确定性事实。
 *
 * 由 `tools/pre-execute` 在本插件把宿主 `allow` 提升为 `ask` 时记录，只在进程内保存，
 * **不落盘**：`taskExcerpt` 是用户原话的截断，`command` 是待执行命令（送去模型前还会
 * 再脱敏一次）。
 */
export interface ReviewRecord {
  /** 关联键：`sessionId\0callId`。 */
  key: string
  /** 会话标识。 */
  sessionId: string
  /** agent 标识；宿主未暴露时为 `null`。 */
  agentId: string | null
  /** 工具调用标识。 */
  callId: string
  /** 回合号；从会话日志读不到时为 `null`。 */
  turn: number | null
  /** 宿主工具名（首批只可能是 `dev_exec`）。 */
  tool: string
  /** 影响执行的精确参数：命令原文。 */
  command: string
  /** 会话工作区根目录，不进入模型输入。 */
  workspaceRoot: string
  /** 决策时生效的配置修订号。 */
  configRevision: string
  /** 决策时的沙箱事实。 */
  sandboxMode: string
  /** 后端报告的沙箱约束强度。 */
  sandboxEnforcement: string | null
  /** 策略结论与原因码。 */
  decision: string
  reason: string
  /** 策略给用户看的说明；送进模型前会再脱敏一次。 */
  message: string
  /** 生效预设 id。 */
  profile: string
  /** 工作区是否为受信任根目录；资格要求它为 `true`。 */
  trustedWorkspace: boolean
  /** 命中的规则 ID。 */
  ruleIds: string[]
  /** 归类事实。 */
  executable: string | null
  subcommand: string | null
  operations: string[]
  /** 相对工作区的目标路径。 */
  targets: string[]
  /** 是否可能访问网络。 */
  requiresNetwork: boolean
  /** 是否改动受管环境变量。 */
  modifiesEnvironment: boolean
  /** 是否为复合命令。 */
  compound: boolean
  /** 是否为动态命令。 */
  dynamic: boolean
  /** 解析是否成功。 */
  parseOk: boolean
  /** 用户任务的截断摘录；模型输入使用，绝不写审计。 */
  taskExcerpt: string
  /** 语义等价判定用的操作指纹。 */
  fingerprint: string
  /** 同一回合内已拒绝过等价操作：Answerer 直接复用拒绝，不再推理。 */
  reuseDenial?: boolean
  /** 记录时间（毫秒时间戳）。 */
  createdAt: number
  /** 过期时间（毫秒时间戳）；过期后不再参与关联。 */
  expiresAt: number
}

/** 资格判定的结论。 */
export interface EligibilityVerdict {
  /** 是否可以把这次请求委托给 Reviewer。 */
  eligible: boolean
  /** 稳定原因码；`eligible` 为 `true` 时是 `eligible`。 */
  reason: string
  /** 部署层面是否已经启用复核（用于诊断，与本次调用是否合格无关）。 */
  enabled: boolean
}

/** 一次模型复核的结论（已经过严格校验）。 */
export interface ReviewDecisionOutput {
  /** 模型决定。 */
  decision: ReviewDecision
  /** 受限原因码。 */
  reasonCode: ReviewReasonCode
  /** 一段有长度上限的简短理由。 */
  reason: string
}

/** Provider 失败的分类；全部映射到原生人工应答，绝不会被当成批准。 */
export type ReviewProviderFailure = 'timeout' | 'cancelled' | 'provider-error' | 'invalid-response'

/** 一次推理请求。 */
export interface ReviewProviderRequest {
  /** Provider 路由键。 */
  provider: string
  /** 模型标识。 */
  model: string
  /** 会话标识；宿主用它做路由与请求归属。 */
  sessionId: string
  /** 固定提示词版本。 */
  promptVersion: string
  /** 系统提示词。 */
  system: string
  /** 单条用户消息。 */
  messages: Array<Record<string, any>>
  /** 本次推理的超时（毫秒）。 */
  timeoutMs: number
  /** 合并了调用方取消、插件卸载与超时的信号。 */
  signal: AbortSignal
}

/** 一次推理的结果。 */
export type ReviewProviderResult =
  | { ok: true; text: string }
  | { ok: false; failure: ReviewProviderFailure; message: string }

/** 已结算的复核记录，供审批上下文与诊断读取。 */
export interface ReviewSettlement {
  /** 复核结论。 */
  outcome: ReviewOutcome
  /** 模型给出的决定；失败路径上为 `null`。 */
  decision: ReviewDecision | null
  /** 原因码；失败路径上为 `null`。 */
  reasonCode: ReviewReasonCode | null
  /** 简短理由（已截断、已脱敏）。 */
  reason: string
  /** 使用的模型标识。 */
  model: string | null
  /** 固定提示词版本。 */
  promptVersion: string
  /** 推理耗时（毫秒）。 */
  durationMs: number
  /** 结算时间（ISO 字符串）。 */
  at: string
}

/** 复核统计，供 `dev_policy_status` 与设置页展示。 */
export interface ReviewStats {
  /** 已发起的推理次数。 */
  reviews: number
  /** 模型批准次数。 */
  approved: number
  /** 模型拒绝次数。 */
  denied: number
  /** 模型要求人工的次数。 */
  human: number
  /** 超时、Provider 错误、非法响应等失败次数。 */
  failures: number
  /** 复用既有拒绝、未再次推理的次数。 */
  reused: number
  /** 最近一次复核结论；没有时为 `null`。 */
  last: ReviewSettlement | null
  /** 当前会话的连续拒绝计数（只对最近一次结算的会话有意义）。 */
  consecutiveDenials: number
  /** 当前会话的拒绝预算是否已经耗尽。 */
  budgetExhausted: boolean
}

/** 复核预算：设计 §3.4 的建议起点。 */
export const REVIEW_BUDGET = Object.freeze({
  /** 连续拒绝达到该次数后暂停本回合的自动复核。 */
  consecutiveDenials: 3,
  /** 最近 `windowSize` 次复核里累计拒绝达到该次数后暂停。 */
  windowDenials: 10,
  /** 拒绝窗口大小。 */
  windowSize: 50,
})

/** 一条待审记录的存活时间：10 分钟。 */
export const REVIEW_RECORD_TTL_MS = 10 * 60 * 1000

/** 同时在册的待审记录上限；超出时丢弃最旧的一条。 */
export const REVIEW_RECORD_LIMIT = 64

/** 送进模型的命令原文上限（字符）。 */
export const REVIEW_COMMAND_MAX_CHARS = 1000

/** 送进模型的用户任务摘录上限（字符）。 */
export const REVIEW_TASK_MAX_CHARS = 2000

/** 模型理由的长度上限（字符）；超出视为非法响应。 */
export const REVIEW_REASON_MAX_CHARS = 400

/** 记录到界面与审计的理由长度上限（字符）。 */
export const REVIEW_REASON_DISPLAY_MAX_CHARS = 200

/** 单次推理的默认超时（毫秒）；设计建议 15 秒。 */
export const REVIEW_DEFAULT_TIMEOUT_MS = 15000

/** 单次推理允许的最短与最长超时（毫秒）。 */
export const REVIEW_TIMEOUT_MIN_MS = 1000
export const REVIEW_TIMEOUT_MAX_MS = 120000

/** 允许的目标数量上限；超过时不做自动复核。 */
export const REVIEW_MAX_TARGETS = 16

/**
 * 各资格判定原因码的中文说明。诊断输出使用它们，因此属于插件的公开文案。
 */
export const REVIEW_SKIP_LABELS: Readonly<Record<string, string>> = Object.freeze({
  eligible: '符合复核条件',
  'review-disabled': '部署未启用 AI 复核',
  'review-mode-manual': '会话按人工审批处理（review.mode = ask-user）',
  'review-provider-unavailable': '未组合出可用的模型 Provider（ctx.llm）',
  'review-provider-unconfigured': '未配置 review.provider / review.model',
  'review-config-degraded': '配置未通过校验，复核已停用',
  'review-tool-not-supported': '首批只复核 dev_exec',
  'review-not-escalated': '不是本插件把宿主 allow 提升为 ask 的请求',
  'review-decision-not-ask': '策略结论不是 ask',
  'review-action-not-reviewable': '该动作不在可复核白名单内',
  'review-unsupported-commit-form': '仅支持带一条明确消息的普通 git commit -m',
  'review-operation-not-allowed': '该操作未被部署的 review.operations 允许',
  'review-compound-command': '复合命令不做自动复核',
  'review-dynamic-command': '含变量或生成文本的命令不做自动复核',
  'review-parse-incomplete': '命令无法被安全解析',
  'review-network-access': '可能访问网络的调用不做自动复核',
  'review-environment-change': '会修改受管环境的调用不做自动复核',
  'review-untrusted-executable': '程序身份无法确认',
  'review-untrusted-workspace': '工作区不是受信任根目录',
  'review-skip': '未通过复核资格判定',
  'review-missing-identity': '宿主未暴露会话或调用标识，无法关联到一次具体调用',
  'review-sandbox-mode': '沙箱模式无法确认或不受支持',
  'review-targets-outside-workspace': '目标不在工作区内',
  'review-too-many-targets': '目标数量超过自动复核上限',
  'review-missing-task': '读不到用户任务摘录',
  'review-secret-like-arguments': '参数疑似包含机密，转人工',
  'review-budget-exhausted': '本回合的自动复核预算已耗尽',
  'review-duplicate-denial': '同一操作已被复核拒绝，复用该结论',
})
