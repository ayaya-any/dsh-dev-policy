/**
 * dsh-dev-policy 的配置结构定义。
 *
 * `config/` 下的四个文件是这一结构的权威骨架。本模块按该骨架校验一份配置，并给出
 * 字段级诊断；它从不抛异常、从不做规范化，也从不修改入参。
 *
 * 支持两种校验模式：
 *
 *   - 生效配置（`partial: false`，默认）：值必须是一份完整配置，即随包默认值、当前
 *     启用的预设与受信任全局层合并出来的结果。此时会检查必填的顶层小节、当前启用
 *     的预设条目及其操作决策。
 *   - 单层（`partial: true`）：值是一份配置层或项目片段。只检查实际出现的键，不要求
 *     任何键存在，因此像项目路径覆盖这样的片段也是合法的。
 *
 * 诊断会带上点分隔的键路径、层名与来源文件，方便 `dev_policy_validate` 把用户直接
 * 指向出错的字段。
 */

import {
  DECISION,
  OPERATIONS,
  PRESETS,
  SANDBOX_MODE,
  isDecision,
  isOperation,
  isSandboxMode,
} from '../core/contracts.js'
import { REVIEWABLE_OPERATIONS, REVIEW_MODES, REVIEW_ON_DENY_MODES, REVIEW_TIMEOUT_MAX_MS, REVIEW_TIMEOUT_MIN_MS } from '../review/contracts.js'

/** 一条配置诊断。 */
export interface ConfigDiagnostic {
  /** 点分隔的键路径，例如 `profiles.windows-dev.paths.build`。 */
  path: string
  /** 面向用户的问题描述。 */
  message: string
  /** 层名（`bundle-default`、`bundle-preset`、`global`、`project` 等）。 */
  layer: string
  /** 值来自的源文件，未知时为 `null`。 */
  source: string | null
}

/** `validateConfig` 的返回结果。 */
export interface ValidationResult {
  /** 入参值本身，原样返回。 */
  value: unknown
  /** 阻塞性问题。 */
  errors: ConfigDiagnostic[]
  /** 非阻塞性的观察项。 */
  warnings: ConfigDiagnostic[]
}

/** 校验过程使用的内部上下文。 */
interface ValidationContext {
  layer: string
  source: string | null
  partial: boolean
  errors: ConfigDiagnostic[]
  warnings: ConfigDiagnostic[]
}

/** `validateConfig` 的选项。 */
interface ValidateOptions {
  layer?: string
  source?: string
  partial?: boolean
}

/** `describeConfigShape` 返回的一条结构说明。 */
export interface ConfigShapeEntry {
  /** 配置路径，例如 `profiles.<preset>.paths.<name>`。 */
  path: string
  /** 该路径接受的类型表达式。 */
  type: string
  /** 一句话说明。 */
  description: string
}

/** `checkString` 的选项。 */
interface StringCheckOptions {
  /** 默认 `true`：空字符串与纯空白都算错误。 */
  nonEmpty?: boolean
}

/** 本构建接受的配置 schema 版本。 */
export const SCHEMA_VERSION = 1

/**
 * 配置层，按权威性从低到高排列。项目层是不可信数据，只能收紧受信任层；
 * 见 `merge.ts`。
 */
export const DEFAULT_LAYER_NAMES: readonly string[] = Object.freeze([
  'bundle-default',
  'bundle-preset',
  'global',
  'project',
])

/** 配置文档接受的全部键。 */
export const TOP_LEVEL_KEYS: readonly string[] = Object.freeze([
  'schemaVersion',
  'profile',
  'defaults',
  'workspace',
  'tools',
  'policy',
  'review',
  'audit',
  'limits',
  'profiles',
  'rules',
])

/** 兜底决策的键。 */
export const DEFAULTS_KEYS: readonly string[] = Object.freeze([
  'unknownTool',
  'unknownCommand',
  'parseError',
  'unmatched',
])

export const WORKSPACE_KEYS: readonly string[] = Object.freeze([
  'trustedRoots',
  'trustCurrentWorkspace',
  'protectedPaths',
])
export const TOOLS_KEYS: readonly string[] = Object.freeze(['trustedRoots'])
export const POLICY_KEYS: readonly string[] = Object.freeze([
  'sandboxModes',
  'timeoutMs',
  'maxTimeoutMs',
  'shellTools',
])
export const REVIEW_KEYS: readonly string[] = Object.freeze([
  'enabled',
  'mode',
  'provider',
  'model',
  'timeoutMs',
  'operations',
  'onDeny',
])
export const AUDIT_KEYS: readonly string[] = Object.freeze([
  'enabled',
  'dir',
  'maxFileBytes',
  'retentionDays',
  'includeArguments',
])
export const LIMITS_KEYS: readonly string[] = Object.freeze(['maxOutputBytes'])

/** `profiles.<preset>` 一个条目的键。 */
export const PROFILE_KEYS: readonly string[] = Object.freeze([
  'timeoutMs',
  'maxTimeoutMs',
  'paths',
  'behavior',
  'shellTools',
  'operationPolicy',
])

/**
 * `profiles.<preset>.paths` 下的目录键。
 *
 * 随包预设使用 `venv`；设计文档的全局示例把同一个目录写成 `pythonVenv`。这里以随包
 * 文件为准，因此 `pythonVenv` 会被当作未知键报错，而不是被静默忽略。
 */
export const PROFILE_PATH_KEYS: readonly string[] = Object.freeze([
  'build',
  'cache',
  'temp',
  'config',
  'venv',
])

/** `profiles.<preset>.behavior` 下的行为开关；除 `allowSafeCompound` 外，`true` 表示保守选项。 */
export const PROFILE_BEHAVIOR_KEYS: readonly string[] = Object.freeze([
  'preferExistingLockfiles',
  'preferOfflineDependencies',
  'useExistingCmakePresets',
  'allowSafeCompound',
])

export const RULE_KEYS: readonly string[] = Object.freeze(['id', 'priority', 'action', 'match'])

/** 规则可用的匹配键；每个键都是可选的，未知键会报错。 */
export const RULE_MATCH_KEYS: readonly string[] = Object.freeze([
  'tool',
  'executable',
  'subcommand',
  'operation',
  'trustedWorkspace',
  'pathsWithinWorkspace',
  'sandboxMode',
  'requiresNetwork',
])

/** `policy.sandboxModes` 允许包含的沙箱模式。 */
export const POLICY_SANDBOX_MODES: readonly string[] = Object.freeze([
  SANDBOX_MODE.WORKSPACE_WRITE,
  SANDBOX_MODE.READ_ONLY,
])

/** `shellTools` 接受的值。 */
export const SHELL_TOOLS_MODES: readonly string[] = Object.freeze(['ask', 'restrict'])

/** 决策值，按严格程度排列。 */
export const DECISIONS: readonly string[] = Object.freeze([DECISION.ALLOW, DECISION.ASK, DECISION.DENY])

/** 规则可以匹配的沙箱模式，包含宿主会话的模式。 */
const RULE_SANDBOX_MODES: readonly string[] = Object.freeze(Object.values(SANDBOX_MODE))

/** 供任意字符串查询的预设 id 列表（`PRESETS` 的宽松视图）。 */
const PRESET_IDS: readonly string[] = PRESETS

/**
 * 判断一个值是否是普通对象（映射），而不是数组、`null` 或类实例。
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** 判断映射自身是否有这个键（不看原型链）。 */
function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

/** 把值归类成诊断文案里显示的类型名。 */
function typeName(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * 为诊断文案渲染一个值，并且永不抛异常。
 */
function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value)
  if (Array.isArray(value)) return 'array'
  if (value === undefined) return 'undefined'
  return typeName(value)
}

/** 拼接点分隔的键路径。 */
function joinPath(base: string, key: string): string {
  return base === '' ? key : `${base}.${key}`
}

/** 拼接数组下标形式的路径。 */
function indexPath(base: string, index: number): string {
  return `${base}[${index}]`
}

/** 依据调用方传入的选项创建校验上下文。 */
function createContext(options: unknown): ValidationContext {
  const input: Record<string, unknown> = isPlainObject(options) ? options : {}
  return {
    layer: typeof input.layer === 'string' && input.layer !== '' ? input.layer : 'unknown',
    source: typeof input.source === 'string' && input.source !== '' ? input.source : null,
    partial: input.partial === true,
    errors: [],
    warnings: [],
  }
}

/** 用当前上下文构造一条诊断。 */
function diagnostic(context: ValidationContext, path: string, message: string): ConfigDiagnostic {
  return { path, message, layer: context.layer, source: context.source }
}

/** 记录一条阻塞性错误。 */
function fail(context: ValidationContext, path: string, message: string): void {
  context.errors.push(diagnostic(context, path, message))
}

/** 记录一条非阻塞性告警。 */
function warn(context: ValidationContext, path: string, message: string): void {
  context.warnings.push(diagnostic(context, path, message))
}

/** 检查小节里没有未知键。 */
function checkUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  context: ValidationContext,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      fail(context, joinPath(path, key), `未知键 ${JSON.stringify(key)}；允许的键：${allowed.join('、')}`)
    }
  }
}

/** 检查必填键都存在。 */
function requireKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  path: string,
  context: ValidationContext,
): void {
  for (const key of required) {
    if (!hasOwn(value, key)) fail(context, joinPath(path, key), '为必填项')
  }
}

/**
 * 检查一个字符串。
 *
 * 返回 `true` 表示通过，便于调用方在通过后直接当成字符串使用。
 */
function checkString(
  value: unknown,
  path: string,
  context: ValidationContext,
  options: StringCheckOptions = {},
): value is string {
  const nonEmpty = options.nonEmpty !== false
  if (typeof value !== 'string') {
    fail(context, path, `必须是字符串（实际为 ${typeName(value)}）`)
    return false
  }
  if (nonEmpty && value.trim() === '') {
    fail(context, path, '必须是非空字符串')
    return false
  }
  return true
}

/** 检查一个非空字符串数组。 */
function checkStringArray(value: unknown, path: string, context: ValidationContext): boolean {
  if (!Array.isArray(value)) {
    fail(context, path, `必须是非空字符串数组（实际为 ${typeName(value)}）`)
    return false
  }
  let ok = true
  value.forEach((entry: unknown, index: number) => {
    if (typeof entry !== 'string' || entry.trim() === '') {
      fail(context, indexPath(path, index), '必须是非空字符串')
      ok = false
    }
  })
  return ok
}

/** 检查一个布尔值。 */
function checkBoolean(value: unknown, path: string, context: ValidationContext): boolean {
  if (typeof value !== 'boolean') {
    fail(context, path, `必须是布尔值（实际为 ${typeName(value)}）`)
    return false
  }
  return true
}

/** 检查一个正整数。 */
function checkPositiveInteger(value: unknown, path: string, context: ValidationContext): boolean {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    fail(context, path, `必须是正整数（实际为 ${describe(value)}）`)
    return false
  }
  if (value < 1) {
    fail(context, path, `必须是正整数（实际为 ${value}）`)
    return false
  }
  return true
}

/** 检查一个枚举值。 */
function checkEnum(
  value: unknown,
  allowed: readonly string[],
  path: string,
  context: ValidationContext,
  label = '以下之一：',
): boolean {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    fail(context, path, `必须是${label}${allowed.join('、')}（实际为 ${describe(value)}）`)
    return false
  }
  return true
}

/** 检查一个决策值。 */
function checkDecision(value: unknown, path: string, context: ValidationContext): boolean {
  if (!isDecision(value)) {
    fail(context, path, `必须是以下之一：${DECISIONS.join('、')}（实际为 ${describe(value)}）`)
    return false
  }
  return true
}

/**
 * 取出生效模式下必须存在的小节。
 *
 * 返回该小节；缺失或类型不对时返回 `null`（缺失时在生效模式下会报错）。
 */
function sectionOf(top: Record<string, unknown>, key: string, context: ValidationContext): Record<string, unknown> | null {
  if (!hasOwn(top, key)) {
    if (!context.partial) fail(context, key, '为必填项')
    return null
  }
  const value = top[key]
  if (!isPlainObject(value)) {
    fail(context, key, `必须是映射（实际为 ${typeName(value)}）`)
    return null
  }
  return value
}

/** 校验 `defaults` 小节。 */
function validateDefaults(top: Record<string, unknown>, context: ValidationContext): void {
  const value = sectionOf(top, 'defaults', context)
  if (value === null) return
  checkUnknownKeys(value, DEFAULTS_KEYS, 'defaults', context)
  if (!context.partial) requireKeys(value, DEFAULTS_KEYS, 'defaults', context)
  for (const key of DEFAULTS_KEYS) {
    if (hasOwn(value, key)) checkDecision(value[key], joinPath('defaults', key), context)
  }
}

/** 校验 `workspace` 小节。 */
function validateWorkspace(top: Record<string, unknown>, context: ValidationContext): void {
  const value = sectionOf(top, 'workspace', context)
  if (value === null) return
  checkUnknownKeys(value, WORKSPACE_KEYS, 'workspace', context)
  if (!context.partial) requireKeys(value, WORKSPACE_KEYS, 'workspace', context)
  if (hasOwn(value, 'trustedRoots')) checkStringArray(value.trustedRoots, 'workspace.trustedRoots', context)
  if (hasOwn(value, 'trustCurrentWorkspace')) {
    checkBoolean(value.trustCurrentWorkspace, 'workspace.trustCurrentWorkspace', context)
  }
  if (hasOwn(value, 'protectedPaths')) checkStringArray(value.protectedPaths, 'workspace.protectedPaths', context)
}

/** 校验 `tools` 小节。 */
function validateTools(top: Record<string, unknown>, context: ValidationContext): void {
  const value = sectionOf(top, 'tools', context)
  if (value === null) return
  checkUnknownKeys(value, TOOLS_KEYS, 'tools', context)
  if (!context.partial) requireKeys(value, TOOLS_KEYS, 'tools', context)
  if (hasOwn(value, 'trustedRoots')) checkStringArray(value.trustedRoots, 'tools.trustedRoots', context)
}

/** 校验 `policy.sandboxModes`。 */
function validateSandboxModes(modes: unknown, context: ValidationContext): void {
  const path = 'policy.sandboxModes'
  if (!Array.isArray(modes)) {
    fail(context, path, `必须是沙箱模式数组（实际为 ${typeName(modes)}）`)
    return
  }
  if (modes.length === 0) {
    fail(context, path, '至少要包含一个沙箱模式')
    return
  }
  const seen = new Set<string>()
  modes.forEach((mode: unknown, index: number) => {
    const itemPath = indexPath(path, index)
    if (mode === SANDBOX_MODE.DANGER_FULL_ACCESS) {
      fail(context, itemPath, '不得包含 `danger-full-access`：dev_exec 永远不会脱离沙箱运行')
      return
    }
    if (typeof mode !== 'string' || !POLICY_SANDBOX_MODES.includes(mode)) {
      fail(context, itemPath, `必须是以下之一：${POLICY_SANDBOX_MODES.join('、')}（实际为 ${describe(mode)}）`)
      return
    }
    if (seen.has(mode)) warn(context, itemPath, `重复的沙箱模式 ${JSON.stringify(mode)}`)
    seen.add(mode)
  })
}

/** 校验 `policy` 小节。 */
function validatePolicy(top: Record<string, unknown>, context: ValidationContext): void {
  const value = sectionOf(top, 'policy', context)
  if (value === null) return
  checkUnknownKeys(value, POLICY_KEYS, 'policy', context)
  if (!context.partial) requireKeys(value, POLICY_KEYS, 'policy', context)
  if (hasOwn(value, 'sandboxModes')) validateSandboxModes(value.sandboxModes, context)
  let timeoutOk = false
  let maxTimeoutOk = false
  if (hasOwn(value, 'timeoutMs')) timeoutOk = checkPositiveInteger(value.timeoutMs, 'policy.timeoutMs', context)
  if (hasOwn(value, 'maxTimeoutMs')) {
    maxTimeoutOk = checkPositiveInteger(value.maxTimeoutMs, 'policy.maxTimeoutMs', context)
  }
  if (timeoutOk && maxTimeoutOk && Number(value.timeoutMs) > Number(value.maxTimeoutMs)) {
    fail(context, 'policy.timeoutMs', `不得超过 policy.maxTimeoutMs（${Number(value.maxTimeoutMs)}）`)
  }
  if (hasOwn(value, 'shellTools')) checkEnum(value.shellTools, SHELL_TOOLS_MODES, 'policy.shellTools', context)
}

/**
 * 校验 `review.operations`。
 *
 * 只允许首批可复核操作的子集：配置**不能**扩大复核范围，只能进一步收窄。这条规则与
 * `merge.ts` 的项目层收紧检查一起，保证不可信的配置层永远无法让更多动作被自动批准。
 */
function validateReviewOperations(value: unknown, context: ValidationContext): void {
  const path = 'review.operations'
  if (!Array.isArray(value)) {
    fail(context, path, `必须是操作 id 数组（实际为 ${typeName(value)}）`)
    return
  }
  const seen = new Set<string>()
  value.forEach((entry: unknown, index: number) => {
    const itemPath = indexPath(path, index)
    if (typeof entry !== 'string' || entry.trim() === '') {
      fail(context, itemPath, '必须是非空字符串')
      return
    }
    if (!REVIEWABLE_OPERATIONS.includes(entry)) {
      fail(context, itemPath, `不在首批可复核操作内（允许：${REVIEWABLE_OPERATIONS.join('、')}）`)
      return
    }
    if (seen.has(entry)) warn(context, itemPath, `重复的操作 ${JSON.stringify(entry)}`)
    seen.add(entry)
  })
}

/**
 * 校验 `review` 小节（AI 复核）。
 *
 * 默认关闭；只有 `enabled: true`、`mode: approve-for-me` 且同时配置了 Provider 与模型时
 * 才会参与审批。缺失的配置不会让调用变松，只会回落到原生人工应答。
 */
function validateReview(top: Record<string, unknown>, context: ValidationContext): void {
  const value = sectionOf(top, 'review', context)
  if (value === null) return
  checkUnknownKeys(value, REVIEW_KEYS, 'review', context)
  if (!context.partial) requireKeys(value, REVIEW_KEYS, 'review', context)
  if (hasOwn(value, 'enabled')) checkBoolean(value.enabled, 'review.enabled', context)
  if (hasOwn(value, 'mode')) checkEnum(value.mode, REVIEW_MODES, 'review.mode', context)
  if (hasOwn(value, 'provider')) checkString(value.provider, 'review.provider', context, { nonEmpty: false })
  if (hasOwn(value, 'model')) checkString(value.model, 'review.model', context, { nonEmpty: false })
  if (hasOwn(value, 'timeoutMs')) checkPositiveInteger(value.timeoutMs, 'review.timeoutMs', context)
  if (hasOwn(value, 'operations')) validateReviewOperations(value.operations, context)
  if (hasOwn(value, 'onDeny')) checkEnum(value.onDeny, REVIEW_ON_DENY_MODES, 'review.onDeny', context)
  if (typeof value.timeoutMs === 'number' && Number.isInteger(value.timeoutMs)) {
    if (value.timeoutMs < REVIEW_TIMEOUT_MIN_MS || value.timeoutMs > REVIEW_TIMEOUT_MAX_MS) {
      warn(context, 'review.timeoutMs', `超出 ${REVIEW_TIMEOUT_MIN_MS}–${REVIEW_TIMEOUT_MAX_MS} 毫秒的范围，运行时会夹紧到该区间`)
    }
  }

  const enabled = value.enabled === true
  const automatic = value.mode === 'approve-for-me'
  if (automatic && !enabled) {
    warn(context, 'review.mode', '`approve-for-me` 需要同时设置 `review.enabled: true`；否则复核不会生效')
  }
  if (enabled && automatic) {
    const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
    const model = typeof value.model === 'string' ? value.model.trim() : ''
    if (provider === '' || model === '') {
      warn(context, 'review.provider', '启用自动复核时必须同时配置 `review.provider` 与 `review.model`；否则复核不会生效')
    }
    if (Array.isArray(value.operations) && value.operations.length === 0) {
      warn(context, 'review.operations', '启用自动复核但未列出任何操作；复核不会生效')
    }
  }
}

/** 校验 `audit` 小节。 */
function validateAudit(top: Record<string, unknown>, context: ValidationContext): void {
  const value = sectionOf(top, 'audit', context)
  if (value === null) return
  checkUnknownKeys(value, AUDIT_KEYS, 'audit', context)
  if (!context.partial) requireKeys(value, AUDIT_KEYS, 'audit', context)
  if (hasOwn(value, 'enabled')) checkBoolean(value.enabled, 'audit.enabled', context)
  if (hasOwn(value, 'dir')) checkString(value.dir, 'audit.dir', context, { nonEmpty: false })
  if (hasOwn(value, 'maxFileBytes')) checkPositiveInteger(value.maxFileBytes, 'audit.maxFileBytes', context)
  if (hasOwn(value, 'retentionDays')) checkPositiveInteger(value.retentionDays, 'audit.retentionDays', context)
  if (hasOwn(value, 'includeArguments')) checkBoolean(value.includeArguments, 'audit.includeArguments', context)
}

/** 校验 `limits` 小节。 */
function validateLimits(top: Record<string, unknown>, context: ValidationContext): void {
  const value = sectionOf(top, 'limits', context)
  if (value === null) return
  checkUnknownKeys(value, LIMITS_KEYS, 'limits', context)
  if (!context.partial) requireKeys(value, LIMITS_KEYS, 'limits', context)
  if (hasOwn(value, 'maxOutputBytes')) checkPositiveInteger(value.maxOutputBytes, 'limits.maxOutputBytes', context)
}

/** 校验 `profiles.<preset>.paths`。 */
function validateProfilePaths(
  paths: unknown,
  path: string,
  context: ValidationContext,
  complete: boolean,
): void {
  if (!isPlainObject(paths)) {
    fail(context, path, `必须是映射（实际为 ${typeName(paths)}）`)
    return
  }
  checkUnknownKeys(paths, PROFILE_PATH_KEYS, path, context)
  if (complete) requireKeys(paths, PROFILE_PATH_KEYS, path, context)
  for (const key of PROFILE_PATH_KEYS) {
    if (hasOwn(paths, key)) checkString(paths[key], joinPath(path, key), context)
  }
}

/** 校验 `profiles.<preset>.behavior`。 */
function validateProfileBehavior(
  behavior: unknown,
  path: string,
  context: ValidationContext,
  complete: boolean,
): void {
  if (!isPlainObject(behavior)) {
    fail(context, path, `必须是映射（实际为 ${typeName(behavior)}）`)
    return
  }
  checkUnknownKeys(behavior, PROFILE_BEHAVIOR_KEYS, path, context)
  if (complete) requireKeys(behavior, PROFILE_BEHAVIOR_KEYS, path, context)
  for (const key of PROFILE_BEHAVIOR_KEYS) {
    if (hasOwn(behavior, key)) checkBoolean(behavior[key], joinPath(path, key), context)
  }
}

/** 校验 `profiles.<preset>.operationPolicy`。 */
function validateOperationPolicy(
  operationPolicy: unknown,
  path: string,
  context: ValidationContext,
): void {
  if (!isPlainObject(operationPolicy)) {
    fail(context, path, `必须是从操作 id 到决策的映射（实际为 ${typeName(operationPolicy)}）`)
    return
  }
  for (const key of Object.keys(operationPolicy)) {
    const itemPath = joinPath(path, key)
    if (!isOperation(key)) {
      fail(context, itemPath, `未知操作 ${JSON.stringify(key)}`)
      continue
    }
    checkDecision(operationPolicy[key], itemPath, context)
  }
}

/**
 * 校验 `profiles.<preset>` 的一个条目。
 *
 * `complete` 为 `true` 表示这是生效模式下当前启用的预设，所有键都必填。
 */
function validateProfile(profile: unknown, path: string, context: ValidationContext, complete: boolean): void {
  if (!isPlainObject(profile)) {
    fail(context, path, `必须是映射（实际为 ${typeName(profile)}）`)
    return
  }
  checkUnknownKeys(profile, PROFILE_KEYS, path, context)
  if (complete) requireKeys(profile, PROFILE_KEYS, path, context)
  let timeoutOk = false
  let maxTimeoutOk = false
  if (hasOwn(profile, 'timeoutMs')) timeoutOk = checkPositiveInteger(profile.timeoutMs, joinPath(path, 'timeoutMs'), context)
  if (hasOwn(profile, 'maxTimeoutMs')) {
    maxTimeoutOk = checkPositiveInteger(profile.maxTimeoutMs, joinPath(path, 'maxTimeoutMs'), context)
  }
  if (timeoutOk && maxTimeoutOk && Number(profile.timeoutMs) > Number(profile.maxTimeoutMs)) {
    fail(context, joinPath(path, 'timeoutMs'), `不得超过 ${joinPath(path, 'maxTimeoutMs')}（${Number(profile.maxTimeoutMs)}）`)
  }
  if (hasOwn(profile, 'paths')) {
    validateProfilePaths(profile.paths, joinPath(path, 'paths'), context, complete)
  }
  if (hasOwn(profile, 'behavior')) {
    validateProfileBehavior(profile.behavior, joinPath(path, 'behavior'), context, complete)
  }
  if (hasOwn(profile, 'shellTools')) {
    checkEnum(profile.shellTools, SHELL_TOOLS_MODES, joinPath(path, 'shellTools'), context)
  }
  if (hasOwn(profile, 'operationPolicy')) {
    validateOperationPolicy(profile.operationPolicy, joinPath(path, 'operationPolicy'), context)
  }
}

/** 校验 `profiles` 小节。 */
function validateProfiles(top: Record<string, unknown>, context: ValidationContext, activeProfile: string | null): void {
  const profiles = sectionOf(top, 'profiles', context)
  if (profiles === null) return
  for (const id of Object.keys(profiles)) {
    const path = joinPath('profiles', id)
    if (!PRESET_IDS.includes(id)) {
      fail(context, path, `未知的预设 ${JSON.stringify(id)}；期望为以下之一：${PRESETS.join('、')}`)
      continue
    }
    const complete = !context.partial && id === activeProfile
    validateProfile(profiles[id], path, context, complete)
  }
  if (!context.partial && activeProfile !== null && !hasOwn(profiles, activeProfile)) {
    fail(context, joinPath('profiles', activeProfile), `为当前启用预设 ${JSON.stringify(activeProfile)} 的必填项`)
  }
}

/** 检查一个值既可以是字符串，也可以是字符串数组。 */
function checkStringOrStringArray(value: unknown, path: string, context: ValidationContext): void {
  if (typeof value === 'string') {
    checkString(value, path, context)
    return
  }
  if (!Array.isArray(value)) {
    fail(context, path, `必须是字符串或字符串数组（实际为 ${typeName(value)}）`)
    return
  }
  value.forEach((entry: unknown, index: number) => {
    if (typeof entry !== 'string' || entry.trim() === '') {
      fail(context, indexPath(path, index), '必须是非空字符串')
    }
  })
}

/** 检查 `operation` 匹配条件：操作 id 或操作 id 数组。 */
function checkOperationMatch(value: unknown, path: string, context: ValidationContext): void {
  if (typeof value === 'string') {
    if (!isOperation(value)) fail(context, path, `未知操作 ${JSON.stringify(value)}`)
    return
  }
  if (!Array.isArray(value)) {
    fail(context, path, `必须是操作 id 或操作 id 数组（实际为 ${typeName(value)}）`)
    return
  }
  value.forEach((entry: unknown, index: number) => {
    if (typeof entry !== 'string' || !isOperation(entry)) {
      fail(context, indexPath(path, index), `未知操作 ${JSON.stringify(entry)}`)
    }
  })
}

/** 校验规则的 `match` 条件。 */
function validateRuleMatch(match: unknown, path: string, context: ValidationContext): void {
  if (!isPlainObject(match)) {
    fail(context, path, `必须是映射（实际为 ${typeName(match)}）`)
    return
  }
  checkUnknownKeys(match, RULE_MATCH_KEYS, path, context)
  if (hasOwn(match, 'tool')) checkString(match.tool, joinPath(path, 'tool'), context)
  if (hasOwn(match, 'executable')) {
    const executablePath = joinPath(path, 'executable')
    const executable = match.executable
    if (checkString(executable, executablePath, context)) {
      if (/[\\/]/.test(executable) || /\.(exe|cmd|bat|ps1|com)$/i.test(executable)) {
        warn(context, executablePath, '匹配前会被规范化；请使用程序名本身（例如 `git`）')
      }
    }
  }
  if (hasOwn(match, 'subcommand')) checkStringOrStringArray(match.subcommand, joinPath(path, 'subcommand'), context)
  if (hasOwn(match, 'operation')) checkOperationMatch(match.operation, joinPath(path, 'operation'), context)
  for (const key of ['trustedWorkspace', 'pathsWithinWorkspace', 'requiresNetwork']) {
    if (hasOwn(match, key)) checkBoolean(match[key], joinPath(path, key), context)
  }
  if (hasOwn(match, 'sandboxMode')) {
    const sandboxPath = joinPath(path, 'sandboxMode')
    if (!isSandboxMode(match.sandboxMode)) {
      fail(context, sandboxPath, `必须是以下之一：${RULE_SANDBOX_MODES.join('、')}（实际为 ${describe(match.sandboxMode)}）`)
    }
  }
}

/** 校验 `rules` 数组里的一条规则。 */
function validateRule(rule: unknown, index: number, context: ValidationContext, seenIds: Map<string, string>): void {
  const path = indexPath('rules', index)
  if (!isPlainObject(rule)) {
    fail(context, path, `必须是映射（实际为 ${typeName(rule)}）`)
    return
  }
  checkUnknownKeys(rule, RULE_KEYS, path, context)
  if (!hasOwn(rule, 'id')) {
    fail(context, joinPath(path, 'id'), '为必填项')
  } else if (typeof rule.id !== 'string' || rule.id.trim() === '') {
    fail(context, joinPath(path, 'id'), '必须是非空字符串')
  } else if (seenIds.has(rule.id)) {
    fail(context, joinPath(path, 'id'), `重复的规则 id ${JSON.stringify(rule.id)}（首次定义于 ${seenIds.get(rule.id)}）`)
  } else {
    seenIds.set(rule.id, path)
  }
  if (!hasOwn(rule, 'priority')) {
    fail(context, joinPath(path, 'priority'), '为必填项')
  } else if (!Number.isInteger(rule.priority)) {
    fail(context, joinPath(path, 'priority'), `必须是整数（实际为 ${describe(rule.priority)}）`)
  }
  if (!hasOwn(rule, 'action')) {
    fail(context, joinPath(path, 'action'), '为必填项')
  } else {
    checkDecision(rule.action, joinPath(path, 'action'), context)
  }
  if (!hasOwn(rule, 'match')) {
    fail(context, joinPath(path, 'match'), '为必填项')
  } else {
    validateRuleMatch(rule.match, joinPath(path, 'match'), context)
  }
}

/** 校验 `rules` 小节。 */
function validateRules(top: Record<string, unknown>, context: ValidationContext): void {
  if (!hasOwn(top, 'rules')) return
  const rules = top.rules
  if (!Array.isArray(rules)) {
    fail(context, 'rules', `必须是规则数组（实际为 ${typeName(rules)}）`)
    return
  }
  const seenIds = new Map<string, string>()
  rules.forEach((rule: unknown, index: number) => validateRule(rule, index, context, seenIds))
}

/** 校验整份配置文档。 */
function validateDocument(value: unknown, context: ValidationContext): void {
  if (!isPlainObject(value)) {
    fail(context, '', `配置必须是映射（实际为 ${typeName(value)}）`)
    return
  }
  checkUnknownKeys(value, TOP_LEVEL_KEYS, '', context)
  if (!hasOwn(value, 'schemaVersion')) {
    if (!context.partial) fail(context, 'schemaVersion', '为必填项')
  } else if (value.schemaVersion !== SCHEMA_VERSION) {
    fail(context, 'schemaVersion', `必须是 ${SCHEMA_VERSION}（实际为 ${describe(value.schemaVersion)}）`)
  }
  let activeProfile: string | null = null
  if (!hasOwn(value, 'profile')) {
    if (!context.partial) fail(context, 'profile', '为必填项')
  } else if (typeof value.profile !== 'string' || !PRESET_IDS.includes(value.profile)) {
    fail(context, 'profile', `必须是以下之一：${PRESETS.join('、')}（实际为 ${describe(value.profile)}）`)
  } else {
    activeProfile = value.profile
  }
  validateDefaults(value, context)
  validateWorkspace(value, context)
  validateTools(value, context)
  validatePolicy(value, context)
  validateReview(value, context)
  validateAudit(value, context)
  validateLimits(value, context)
  validateProfiles(value, context, activeProfile)
  validateRules(value, context)
}

/**
 * 按 dsh-dev-policy 的配置结构校验一个配置值。
 *
 * 入参永远不会被修改，也不会被规范化：调用方传入什么，`value` 里就是什么。当
 * `errors` 非空时，`value` 仍是调用方的原始输入，因此加载器应当忽略它，而不是去
 * 修补它。
 *
 * `partial` 默认为 `false`（完整的生效配置）。传入 `partial: true` 表示这是一份
 * 配置层或项目片段：此时每个小节都是可选的，只校验实际出现的键。
 */
export function validateConfig(value: unknown, options: ValidateOptions = {}): ValidationResult {
  const context = createContext(options)
  try {
    validateDocument(value, context)
  } catch (error) {
    fail(context, '', `配置校验失败：${error instanceof Error ? error.message : String(error)}`)
  }
  return { value, errors: context.errors, warnings: context.warnings }
}

/**
 * 描述配置结构，供 `dev_policy_validate` 与 README 使用。
 *
 * 这个数组与上面的常量一一对应，从而校验逻辑与已发布文档不会悄悄脱节。每个条目给出
 * 一条路径、可接受的类型和一行说明；`<preset>` 代表 `windows-dev`、`windows-strict`、
 * `windows-build` 之一，`<name>` 代表具体的路径键或行为键。
 */
export function describeConfigShape(): ConfigShapeEntry[] {
  return [
    {
      path: 'schemaVersion',
      type: String(SCHEMA_VERSION),
      description: '配置 schema 版本；必须为 1。',
    },
    {
      path: 'profile',
      type: PRESETS.join(' | '),
      description: '当前生效的策略预设；必须是随包提供的三个预设之一。',
    },
    ...DEFAULTS_KEYS.map((key) => ({
      path: `defaults.${key}`,
      type: DECISIONS.join(' | '),
      description: `${key} 场景下没有规则命中时的兜底决策。`,
    })),
    {
      path: 'workspace.trustedRoots',
      type: 'string[]',
      description: '允许自动构建与测试的绝对工作区根目录；为空表示每个工作区都不受信任。',
    },
    {
      path: 'workspace.protectedPaths',
      type: 'string[]',
      description: '额外的受保护路径模式（支持 * 与 ** 通配），在任何放行决策之前检查。',
    },
    {
      path: 'tools.trustedRoots',
      type: 'string[]',
      description: '受信任的程序安装根目录；位于其外且不在系统目录中的程序会被视为身份未知。',
    },
    {
      path: 'policy.sandboxModes',
      type: `${POLICY_SANDBOX_MODES.map((mode) => JSON.stringify(mode)).join(' | ')}[]`,
      description: 'dev_exec 可以使用的沙箱模式；出现 danger-full-access 一律视为配置错误。',
    },
    {
      path: 'policy.timeoutMs',
      type: 'positive integer (ms)',
      description: 'dev_exec 每次调用的默认超时；不得超过 policy.maxTimeoutMs。',
    },
    {
      path: 'policy.maxTimeoutMs',
      type: 'positive integer (ms)',
      description: '单次 dev_exec 调用的硬性上限。',
    },
    {
      path: 'policy.shellTools',
      type: SHELL_TOOLS_MODES.join(' | '),
      description: '裸 shell 工具是转交宿主审批（ask），还是对智能体隐藏（restrict）。',
    },
    {
      path: 'review.enabled',
      type: 'boolean',
      description: '是否允许 AI Reviewer 参与审批；默认关闭，关闭时行为与 0.4.0 一致。',
    },
    {
      path: 'review.mode',
      type: REVIEW_MODES.join(' | '),
      description: '待审请求由谁处理：ask-user 交给人工，approve-for-me 先交给复核。',
    },
    {
      path: 'review.provider',
      type: 'string',
      description: '复核使用的 Provider 路由键；与 review.model 同时非空才生效。',
    },
    {
      path: 'review.model',
      type: 'string',
      description: '复核使用的模型标识；由可信配置选定。',
    },
    {
      path: 'review.timeoutMs',
      type: 'positive integer (ms)',
      description: '单次复核推理的超时；超时后回落原生人工应答。',
    },
    {
      path: 'review.operations',
      type: `${REVIEWABLE_OPERATIONS.map((operation) => JSON.stringify(operation)).join(' | ')}[]`,
      description: '允许委托复核的操作清单；只能收窄首批可复核动作（git commit），不能扩大。',
    },
    {
      path: 'audit.enabled',
      type: 'boolean',
      description: '是否把策略决策追加写入审计日志。',
    },
    {
      path: 'audit.dir',
      type: 'string',
      description: '审计目录；为空表示 ${DSH_HOME}/dev-policy/audit。',
    },
    {
      path: 'audit.maxFileBytes',
      type: 'positive integer',
      description: '单个审计文件在轮转前的最大字节数。',
    },
    {
      path: 'audit.retentionDays',
      type: 'positive integer',
      description: '审计文件的保留天数。',
    },
    {
      path: 'audit.includeArguments',
      type: 'boolean',
      description: '预留用于诊断；永远不会记录原始参数与输出。',
    },
    {
      path: 'limits.maxOutputBytes',
      type: 'positive integer',
      description: '模型可见的单路 dev_exec 输出上限。',
    },
    {
      path: 'profiles.<preset>.timeoutMs',
      type: 'positive integer (ms)',
      description: '预设的 dev_exec 默认超时；不得超过 profiles.<preset>.maxTimeoutMs。',
    },
    {
      path: 'profiles.<preset>.maxTimeoutMs',
      type: 'positive integer (ms)',
      description: '预设对单次 dev_exec 调用的上限。',
    },
    {
      path: 'profiles.<preset>.paths.<name>',
      type: 'string',
      description: `工具输出使用的工作区目录（${PROFILE_PATH_KEYS.join('、')}）；每个路径都必须位于会话工作区之内。`,
    },
    {
      path: 'profiles.<preset>.behavior.<name>',
      type: 'boolean',
      description: `保守的工具偏好（${PROFILE_BEHAVIOR_KEYS.join('、')}）；为 true 时优先选择风险更低的选项。`,
    },
    {
      path: 'profiles.<preset>.shellTools',
      type: SHELL_TOOLS_MODES.join(' | '),
      description: '对裸 shell 工具处理方式的预设覆盖。',
    },
    {
      path: 'profiles.<preset>.operationPolicy.<operation>',
      type: `(${OPERATIONS.join(' | ')}) => ${DECISIONS.join(' | ')}`,
      description: '当前启用预设对每种操作的决策。',
    },
    {
      path: 'rules',
      type: 'Rule[]',
      description: '按顺序排列的额外规则；命中多条时按 deny > ask > allow 合并。',
    },
    {
      path: 'rules[].id',
      type: 'non-empty string',
      description: '稳定的规则 id；在全部配置层中必须唯一。',
    },
    {
      path: 'rules[].priority',
      type: 'integer',
      description: '优先级高的规则先解释决策；它不会改变合并后的动作。',
    },
    {
      path: 'rules[].action',
      type: DECISIONS.join(' | '),
      description: '当全部匹配条件都成立时采用的决策。',
    },
    {
      path: 'rules[].match',
      type: 'RuleMatch',
      description: '所有已给出的匹配条件都必须成立，规则才会生效。',
    },
    {
      path: 'rules[].match.tool',
      type: 'string',
      description: '宿主工具名，例如 dev_exec。',
    },
    {
      path: 'rules[].match.executable',
      type: 'string',
      description: '规范化后的程序名，不含目录与扩展名，例如 git。',
    },
    {
      path: 'rules[].match.subcommand',
      type: 'string | string[]',
      description: '经适配器识别的子命令，或一组可接受的子命令。',
    },
    {
      path: 'rules[].match.operation',
      type: 'Operation | Operation[]',
      description: `来自 contracts 操作列表的已分类操作（共 ${OPERATIONS.length} 个值）。`,
    },
    {
      path: 'rules[].match.trustedWorkspace',
      type: 'boolean',
      description: '按工作区根目录是否受信任进行匹配。',
    },
    {
      path: 'rules[].match.pathsWithinWorkspace',
      type: 'boolean',
      description: '按所有目标路径是否都位于工作区内进行匹配。',
    },
    {
      path: 'rules[].match.sandboxMode',
      type: RULE_SANDBOX_MODES.join(' | '),
      description: '按会话生效的沙箱模式进行匹配。',
    },
    {
      path: 'rules[].match.requiresNetwork',
      type: 'boolean',
      description: '按该调用是否被归类为网络访问进行匹配。',
    },
  ]
}
