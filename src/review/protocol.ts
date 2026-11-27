/**
 * Reviewer 输出的严格校验。
 *
 * 设计 §3.3：「输出由 Host 做严格校验。模型只返回 `decision`（`approve`、`deny` 或
 * `human`）、受限枚举 `reasonCode` 和一段有长度上限的简短理由。」
 *
 * 因此这里刻意不接受任何含糊形式：Markdown 代码块、前后说明文字、多余的键、重复的键、
 * 未知原因码、决定与原因码不匹配、超长理由都算非法响应。非法响应一律回落原生人工应答，
 * 绝不会被当成批准。
 */

import {
  REVIEW_REASON_DISPLAY_MAX_CHARS,
  REVIEW_REASON_MAX_CHARS,
  isReviewDecision,
  isReviewReasonCode,
  type ReviewDecisionOutput,
  type ReviewReasonCode,
} from './contracts.js'

/** `parseReviewOutput` 的结果。 */
export type ReviewOutputParse =
  | { ok: true; value: ReviewDecisionOutput }
  | { ok: false; error: string }

/**
 * 决定与原因码的合法组合。
 *
 * `approve` 只能来自「授权在范围内」；`human` 不能声称已经判明副作用；拒绝可以来自任何
 * 具体原因。表外的组合一律视为非法响应。
 */
const ALLOWED_CODES: Readonly<Record<string, readonly ReviewReasonCode[]>> = Object.freeze({
  approve: Object.freeze(['authorized-in-scope'] as ReviewReasonCode[]),
  deny: Object.freeze([
    'no-authorization',
    'scope-mismatch',
    'irreversible-effect',
    'external-effect',
    'insufficient-evidence',
    'other',
  ] as ReviewReasonCode[]),
  human: Object.freeze(['insufficient-evidence', 'other'] as ReviewReasonCode[]),
})

/** 输出里允许出现的键，顺序无关。 */
const OUTPUT_KEYS: readonly string[] = Object.freeze(['decision', 'reasonCode', 'reason'])

/**
 * 解析并校验模型输出。
 *
 * 入参是模型返回的文本；任何一步不满足契约都返回 `{ ok: false, error }`，调用方据此走
 * 原生人工应答。
 */
export function parseReviewOutput(text: unknown): ReviewOutputParse {
  if (typeof text !== 'string') return fail('模型输出不是文本')
  const trimmed = text.trim()
  if (trimmed === '') return fail('模型输出为空')

  let value: unknown
  try {
    value = JSON.parse(trimmed)
  } catch {
    return fail('模型输出不是合法 JSON')
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return fail('模型输出必须是一个 JSON 对象')
  }

  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length !== OUTPUT_KEYS.length) return fail(`模型输出必须恰好包含 ${OUTPUT_KEYS.join('、')} 三个键`)
  for (const key of keys) {
    if (!OUTPUT_KEYS.includes(key)) return fail(`模型输出包含未知键 ${JSON.stringify(key)}`)
  }
  // 重复的顶层成员会被 `JSON.parse` 静默保留最后一个；这里按语法再数一次。
  if (countTopLevelMembers(trimmed) !== keys.length) return fail('模型输出重复了顶层成员')

  const decision = record.decision
  if (!isReviewDecision(decision)) return fail('模型输出的 decision 不是 approve / deny / human')
  const reasonCode = record.reasonCode
  if (!isReviewReasonCode(reasonCode)) return fail('模型输出的 reasonCode 不在受限枚举内')
  if (!ALLOWED_CODES[decision].includes(reasonCode)) {
    return fail(`模型输出把决定 ${decision} 与原因码 ${reasonCode} 组合在一起`)
  }

  const reason = record.reason
  if (typeof reason !== 'string') return fail('模型输出的 reason 必须是字符串')
  const cleaned = reason.trim()
  if (cleaned === '') return fail('模型输出的 reason 不能为空')
  if (cleaned.length > REVIEW_REASON_MAX_CHARS) return fail('模型输出的 reason 超过长度上限')

  return {
    ok: true,
    value: {
      decision,
      reasonCode,
      reason: cleaned.length > REVIEW_REASON_DISPLAY_MAX_CHARS
        ? cleaned.slice(0, REVIEW_REASON_DISPLAY_MAX_CHARS)
        : cleaned,
    },
  }
}

/** 生成一个失败结果。 */
function fail(error: string): ReviewOutputParse {
  return { ok: false, error }
}

/**
 * 只统计 JSON 语法层面的顶层成员个数。
 *
 * 先把字符串字面量抹掉，避免把字符串里的 `:` 数成成员分隔符；再按括号深度统计顶层的
 * 冒号。这样 `{"a":1,"a":2}` 会得到 2，而 `Object.keys` 只看到 1。
 */
function countTopLevelMembers(text: string): number {
  const syntax = text.replace(/"(?:\\.|[^"\\])*"/gs, '')
  let depth = 0
  let count = 0
  for (const char of syntax) {
    switch (char) {
      case '{':
      case '[':
        depth += 1
        break
      case '}':
      case ']':
        depth -= 1
        break
      case ':':
        if (depth === 1) count += 1
        break
      default:
        break
    }
  }
  return count
}
