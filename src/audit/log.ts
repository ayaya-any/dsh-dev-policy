/**
 * 审计日志：按 UTC 日期每天一个 JSON Lines 文件，位于 `${DSH_HOME}/dev-policy/audit`。
 *
 * 保证（设计 §7）：
 *   - 一次决策与其最终结果通过会话、agent 与调用标识关联
 *   - 原始命令参数、环境变量取值与工具输出永不写入磁盘
 *   - token、密码与带认证信息的 URL 即使在消息内部也会被脱敏
 *   - 审计写入失败永不改变策略决策，只会告警
 */

import { createHash } from 'node:crypto'
import { appendFile, mkdir, readdir, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'

const MAX_MESSAGE_CHARS = 400

/** 绝不能落盘的敏感模式。 */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // Authorization 头、bearer token、常见的 key 形态。
  [/\b(bearer|token|apikey|api[-_]key)\s*[:=]\s*\S+/gi, '$1: [redacted]'],
  [/\b(gh[pousr]_[A-Za-z0-9]{16,})/g, '[redacted-github-token]'],
  [/\b(AKIA[0-9A-Z]{16})\b/g, '[redacted-aws-key]'],
  [/\b(sk-[A-Za-z0-9]{16,})/g, '[redacted-api-key]'],
  // URL 中内嵌的凭据：scheme://user:pass@host
  [/\/\/[^/\s:@]+:[^/\s@]+@/g, '//[redacted]@'],
  // 形似密码的赋值。
  [/\b(password|passwd|pwd|secret)\s*[:=]\s*\S+/gi, '$1: [redacted]'],
]

/** 写入磁盘的一条审计记录；字段名是审计 schema 的稳定契约。 */
export interface AuditEntry {
  [key: string]: unknown
  timestamp?: string
  day?: string
  sessionId?: string | null
  agentId?: string | null
  callId?: string | null
  tool?: string | null
  executable?: string | null
  subcommand?: string | null
  profile?: string | null
  ruleIds?: Array<string | null>
  policyDecision?: string | null
  reason?: string | null
  escalation?: string | null
  outcome?: string | null
  errorCode?: string | null
  /** AI 复核的结论（`approved` / `denied` / `human` / 各类失败）。 */
  reviewOutcome?: string | null
  /** 模型给出的决定。 */
  reviewDecision?: string | null
  /** 模型给出的受限原因码。 */
  reviewReasonCode?: string | null
  /** 模型给出的一句理由（已脱敏、已截断）。 */
  reviewReason?: string | null
  /** 本次推理使用的模型标识。 */
  reviewModel?: string | null
  /** 固定的提示词版本。 */
  reviewPromptVersion?: string | null
  /** 推理耗时（毫秒）。 */
  reviewDurationMs?: number
  /** 宿主审批的最终结论（`allowed-once` / `rejected` / `cancelled` / `unavailable`）。 */
  approvalOutcome?: string | null
  sandbox?: { mode: string | null, enforcement: string | null, denied: boolean }
  exitCode?: number | null
  durationMs?: number
  truncated?: boolean
  message?: string
  pathNames?: unknown[]
}

/** 审计日志对象。 */
export interface AuditLog {
  record: (entry: Record<string, unknown>) => void
  flush: () => Promise<void>
  directory: string
}

/** `createAuditLog` 的选项。 */
export interface AuditLogOptions {
  directory: string
  maxFileBytes?: number
  retentionDays?: number
  enabled?: boolean
  logger?: { warn: (message: string) => void }
  clock?: AuditClock
}

/** 时间来源；默认取系统时钟，测试可以注入固定时间。 */
interface AuditClock {
  now: () => Date
}

/** 不带 `g` 标志的检测副本：`test()` 不会因为 `lastIndex` 而在多次调用间漂移。 */
const SECRET_PROBES: readonly RegExp[] = SECRET_PATTERNS.map(
  ([pattern]) => new RegExp(pattern.source, pattern.flags.replace('g', '')),
)

/**
 * 判断一个值是否「疑似包含机密」。
 *
 * 用于在把参数送往外部 Provider 之前做一次确定性检查：命中的请求转人工，而不是
 * 脱敏后送去推理。只做模式匹配，不做任何推断。
 */
export function looksSecret(value: unknown): boolean {
  if (typeof value !== 'string' || value === '') return false
  for (const probe of SECRET_PROBES) {
    if (probe.test(value)) return true
  }
  return false
}

/**
 * 去除秘密信息，并限制自由文本的长度。
 */
export function redact(value: unknown, limit: number = MAX_MESSAGE_CHARS): string {
  let text = typeof value === 'string' ? value : String(value ?? '')
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement)
  }
  if (text.length > limit) text = `${text.slice(0, limit)}…`
  return text
}

export function createAuditLog(options: AuditLogOptions): AuditLog {
  const enabled = options.enabled !== false
  const directory = options.directory
  const maxFileBytes = positive(options.maxFileBytes, 4 * 1024 * 1024)
  const retentionDays = positive(options.retentionDays, 30)
  const clock: AuditClock = options.clock ?? { now: () => new Date() }
  const logger = options.logger

  let queue: Promise<void> = Promise.resolve()
  let warned = false
  let trimmedDay = ''

  function record(entry: Record<string, unknown>): void {
    if (!enabled) return
    const day = clock.now().toISOString().slice(0, 10)
    const line = `${JSON.stringify(sanitise(entry, day))}\n`
    queue = queue
      .then(() => writeLine(day, line))
      .catch((error) => warn(`审计写入失败：${redact(error?.message ?? error)}`))
  }

  async function writeLine(day: string, line: string): Promise<void> {
    await mkdir(directory, { recursive: true })
    const file = join(directory, `audit-${day}.jsonl`)
    await rotateIfNeeded(file, line.length)
    await appendFile(file, line, 'utf8')
    if (trimmedDay !== day) {
      trimmedDay = day
      await pruneOldFiles(day)
    }
  }

  async function rotateIfNeeded(file: string, incoming: number): Promise<void> {
    try {
      const info = await stat(file)
      if (info.size + incoming <= maxFileBytes) return
      const suffix = clock.now().toISOString().replace(/[:.]/g, '-')
      const rotated = file.replace(/\.jsonl$/, `.${suffix}.jsonl`)
      await renameFile(file, rotated)
    } catch {
      // 文件不存在正是首次写入的正常路径。
    }
  }

  async function renameFile(file: string, target: string): Promise<void> {
    const { rename } = await import('node:fs/promises')
    await rename(file, target)
  }

  async function pruneOldFiles(today: string): Promise<void> {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) return
    const cutoff = Date.parse(`${today}T00:00:00.000Z`) - retentionDays * 86_400_000
    let names: string[] = []
    try {
      names = await readdir(directory)
    } catch {
      return
    }
    for (const name of names) {
      const match = /^audit-(\d{4}-\d{2}-\d{2})/.exec(name)
      if (!match) continue
      const day = Date.parse(`${match[1]}T00:00:00.000Z`)
      if (!Number.isFinite(day) || day >= cutoff) continue
      try {
        await unlink(join(directory, name))
      } catch {
        // 可能已被另一个进程先删除。
      }
    }
  }

  function warn(message: string): void {
    if (warned) return
    warned = true
    logger?.warn?.(`dsh-dev-policy: ${message}`)
  }

  return {
    directory,
    record,
    flush: () => queue,
  }
}

/**
 * 只保留审计 schema 允许的字段，并限制每个字符串的长度。
 */
function sanitise(entry: Record<string, unknown>, day: string): AuditEntry {
  const out: AuditEntry = {
    timestamp: new Date().toISOString(),
    day,
    sessionId: text(entry.sessionId),
    agentId: text(entry.agentId),
    callId: text(entry.callId),
    tool: text(entry.tool),
    executable: text(entry.executable),
    subcommand: text(entry.subcommand),
    profile: text(entry.profile),
    ruleIds: Array.isArray(entry.ruleIds) ? entry.ruleIds.slice(0, 16).map((id) => text(id)) : [],
    policyDecision: text(entry.policyDecision),
    reason: text(entry.reason),
    escalation: text(entry.escalation),
    outcome: text(entry.outcome),
    errorCode: text(entry.errorCode),
    reviewOutcome: text(entry.reviewOutcome),
    reviewDecision: text(entry.reviewDecision),
    reviewReasonCode: text(entry.reviewReasonCode),
    reviewReason: text(entry.reviewReason),
    reviewModel: text(entry.reviewModel),
    reviewPromptVersion: text(entry.reviewPromptVersion),
    approvalOutcome: text(entry.approvalOutcome),
  }
  if (typeof entry.reviewDurationMs === 'number') {
    out.reviewDurationMs = Math.max(0, Math.round(entry.reviewDurationMs))
  }
  if (entry.sandbox && typeof entry.sandbox === 'object') {
    const sandbox = entry.sandbox as Record<string, unknown>
    out.sandbox = {
      mode: text(sandbox.mode),
      enforcement: text(sandbox.enforcement),
      denied: sandbox.denied === true,
    }
  }
  if (typeof entry.exitCode === 'number' || entry.exitCode === null) out.exitCode = entry.exitCode
  if (typeof entry.durationMs === 'number') out.durationMs = Math.max(0, Math.round(entry.durationMs))
  if (typeof entry.truncated === 'boolean') out.truncated = entry.truncated
  if (typeof entry.message === 'string') out.message = redact(entry.message)
  if (Array.isArray(entry.pathNames)) out.pathNames = entry.pathNames.slice(0, 8).map((name) => text(name))
  return out
}

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return redact(value, 200)
}

function positive(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

/**
 * 用于把决策与其结果关联起来的稳定短标识。
 */
export function shortHash(value: string): string {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 12)
}
