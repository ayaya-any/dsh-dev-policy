/**
 * 配置层合并与只允许收紧的项目层策略。
 *
 * dsh-dev-policy 由下面这些层组合出最终生效的配置：
 *
 *   1. `config/default.yaml`        随包默认值        （受信任）
 *   2. `config/<preset>.yaml`        当前启用的预设    （受信任）
 *   3. 插件行的 `config`             部署补丁          （受信任）
 *   4. `${DSH_HOME}/dev-policy/config.yaml`  全局层    （受信任，用户所有）
 *   5. `${WORKSPACE}/.dsh-dev-policy.yaml`   项目层    （不可信）
 *
 * 第 1-4 层由 `mergeConfigLayers` 合并。项目层永远不会被盲目合并：
 * `applyProjectRestrictions` 接收原始项目层，把将会合并出来的配置与受信任基线比较，
 * 只返回那些不会放宽信任、沙箱模式、超时、审计设置或决策的项目层改动。
 *
 * 两个函数都返回诊断而不抛异常，并且从不修改入参。
 */

import { createHash } from 'node:crypto'

import { DECISION_RANK, SANDBOX_MODE, isDecision, isOperation } from '../core/contracts.js'
import {
  AUDIT_KEYS,
  DEFAULTS_KEYS,
  LIMITS_KEYS,
  POLICY_KEYS,
  POLICY_SANDBOX_MODES,
  PROFILE_BEHAVIOR_KEYS,
  PROFILE_KEYS,
  PROFILE_PATH_KEYS,
  REVIEW_KEYS,
  SHELL_TOOLS_MODES,
  TOP_LEVEL_KEYS,
  TOOLS_KEYS,
  WORKSPACE_KEYS,
} from './schema.js'

/** 参与合并的一层配置。 */
export interface ConfigLayer {
  /** 层名，例如 `bundle-default`、`global`、`project`。 */
  name: string
  /** 该层的数据；`null` 与 `undefined` 会被跳过。 */
  data?: unknown
  /** 该层来自哪个文件，未知时省略。 */
  source?: string
}

/** 一条合并诊断。 */
export interface MergeDiagnostic {
  path: string
  message: string
  layer?: string
  source?: string | null
}

/** `mergeConfigLayers` 的结果。 */
export interface MergeResult {
  /** 合并出来的候选配置。 */
  value: Record<string, unknown>
  /** 阻塞性问题。 */
  errors: MergeDiagnostic[]
  /** 非阻塞性的观察项。 */
  warnings: MergeDiagnostic[]
}

/** 一条收紧检查诊断。 */
export interface RestrictionDiagnostic {
  path: string
  message: string
}

/** `applyProjectRestrictions` 的结果。 */
export interface RestrictionResult {
  /** 经过收紧的净项目层；只包含不会放宽任何东西的改动。 */
  value: Record<string, unknown>
  /** 被拒绝的项目层改动。 */
  violations: RestrictionDiagnostic[]
  /** 被接受的项目层改动，作为观察项。 */
  warnings: RestrictionDiagnostic[]
}

/** 一条规则来自哪一层。 */
interface RuleOrigin {
  layer: string
  source: string | null
}

/** 判断一个值是否是普通对象（映射），而不是数组、`null` 或类实例。 */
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

/** 为诊断文案渲染一个值，并且永不抛异常。 */
function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value)
  if (Array.isArray(value)) return 'array'
  if (value === undefined) return 'undefined'
  return typeName(value)
}

/** 判断一个值是否是大于等于 1 的整数。 */
function isPositiveIntegerValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

/**
 * 克隆普通配置数据，使返回的值不会与入参层共享可变容器。
 */
function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneValue)
  if (isPlainObject(value)) return mergeObjects({}, value)
  return value
}

/**
 * 深合并普通对象。数组整体替换，但 `rules` 例外：它会被拼接，好让每一层都能追加
 * 规则。永不修改 `base` / `override`。
 */
function mergeObjects(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const key of Object.keys(base)) result[key] = cloneValue(base[key])
  for (const key of Object.keys(override)) {
    const next = override[key]
    if (next === undefined) continue
    const current = result[key]
    if (key === 'rules' && Array.isArray(current) && Array.isArray(next)) {
      result[key] = [...current.map(cloneValue), ...next.map(cloneValue)]
      continue
    }
    if (isPlainObject(next)) {
      result[key] = isPlainObject(current) ? mergeObjects(current, next) : mergeObjects({}, next)
      continue
    }
    result[key] = cloneValue(next)
  }
  return result
}

/** 判断两个配置值是否深相等。 */
function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((entry: unknown, index: number) => deepEqual(entry, right[index]))
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every((key) => hasOwn(right, key) && deepEqual(left[key], right[key]))
  }
  return false
}

/**
 * 把若干配置层合并成一份候选配置。
 *
 * `layers` 按权威性从低到高排列（`bundle-default`、`bundle-preset`、`global`、
 * `project`）。普通对象做深合并，数组整体替换，`rules` 数组做拼接。跨层重复的规则
 * id 在这里报错；其余部分由 `validateConfig`（schema.ts）逐层校验，也校验合并后的
 * 生效值。
 */
export function mergeConfigLayers(layers: ConfigLayer[]): MergeResult {
  const errors: MergeDiagnostic[] = []
  const warnings: MergeDiagnostic[] = []
  if (!Array.isArray(layers)) {
    errors.push({
      path: '',
      message: `layers 必须是 { name, data, source } 对象组成的数组（实际为 ${typeName(layers)}）`,
      layer: 'merge',
      source: null,
    })
    return { value: {}, errors, warnings }
  }
  let merged: Record<string, unknown> = {}
  let ruleOrigins: RuleOrigin[] = []
  for (let index = 0; index < layers.length; index += 1) {
    const layer: unknown = layers[index]
    if (!isPlainObject(layer)) {
      errors.push({
        path: `layers[${index}]`,
        message: `必须是 { name, data, source } 形式的对象（实际为 ${typeName(layer)}）`,
        layer: `layer-${index}`,
        source: null,
      })
      continue
    }
    const name = typeof layer.name === 'string' && layer.name.trim() !== '' ? layer.name : `layer-${index}`
    const source = typeof layer.source === 'string' && layer.source !== '' ? layer.source : null
    const data = layer.data
    if (data === null || data === undefined) continue
    if (!isPlainObject(data)) {
      errors.push({
        path: `layers[${index}].data`,
        message: `必须是映射（实际为 ${typeName(data)}）`,
        layer: name,
        source,
      })
      continue
    }
    const rest: Record<string, unknown> = {}
    for (const key of Object.keys(data)) {
      if (key !== 'rules') rest[key] = data[key]
    }
    merged = mergeObjects(merged, rest)
    if (hasOwn(data, 'rules')) {
      const incoming = data.rules
      if (Array.isArray(incoming) && Array.isArray(merged.rules)) {
        merged.rules = [...merged.rules.map(cloneValue), ...incoming.map(cloneValue)]
        ruleOrigins = [...ruleOrigins, ...incoming.map(() => ({ layer: name, source }))]
      } else {
        merged.rules = cloneValue(incoming)
        ruleOrigins = Array.isArray(incoming) ? incoming.map(() => ({ layer: name, source })) : []
      }
    }
  }
  if (Array.isArray(merged.rules)) {
    const seen = new Map<string, RuleOrigin>()
    merged.rules.forEach((rule: unknown, index: number) => {
      if (!isPlainObject(rule) || typeof rule.id !== 'string' || rule.id.trim() === '') return
      const origin = ruleOrigins[index] ?? { layer: 'merge', source: null }
      const first = seen.get(rule.id)
      if (first) {
        const originText = first.source === null ? '' : `，来源 ${JSON.stringify(first.source)}`
        errors.push({
          path: `rules[${index}].id`,
          message: `重复的规则 id ${JSON.stringify(rule.id)}（首次定义于图层 ${JSON.stringify(first.layer)}${originText}）`,
          layer: origin.layer,
          source: origin.source,
        })
        return
      }
      seen.set(rule.id, origin)
    })
  }
  return { value: merged, errors, warnings }
}

/** 取出 `target[key]`，必要时先建好映射。 */
function ensureMapping(target: Record<string, unknown>, key: string): Record<string, unknown> {
  if (!isPlainObject(target[key])) target[key] = {}
  return target[key] as Record<string, unknown>
}

/** 取出受信任配置里的一个小节，缺失时返回空映射。 */
function trustedSection(trustedData: Record<string, unknown>, key: string): Record<string, unknown> {
  return isPlainObject(trustedData[key]) ? (trustedData[key] as Record<string, unknown>) : {}
}

/** 只用于比较信任根目录的 Windows 路径规范化。 */
function comparePathKey(entry: string): string {
  return entry.trim().toLowerCase().replace(/[\\/]+/g, '\\').replace(/\\+$/u, '')
}

/** 判断列表中是否已经包含某个路径（按信任根目录的比较规则）。 */
function listContainsPath(list: unknown[], entry: string): boolean {
  const key = comparePathKey(entry)
  return list.some((candidate) => typeof candidate === 'string' && comparePathKey(candidate) === key)
}

/**
 * 判断项目层给出的目录是否仍在工作区内部。以 `${WORKSPACE}` 开头以及普通相对路径
 * 都接受；盘符绝对路径、UNC 路径、以 `~` 开头的路径、跳出父目录的路径以及别的占位符
 * 都不接受。
 */
function isWorkspaceContainedPath(candidate: string): boolean {
  const text = candidate.trim()
  if (text === '') return false

  const markerMatch = /\$\{WORKSPACE\}/i.exec(text)
  if (markerMatch !== null) {
    // `${WORKSPACE}` 必须位于开头，后面只能是相对路径；不允许 `C:/evil${WORKSPACE}`
    // 这类把占位符嵌进绝对路径的写法。
    if (markerMatch.index !== 0) return false
    const rest = text.slice(markerMatch[0].length)
    if (rest !== '' && !/^[\\/]/.test(rest)) return false
    if (/\$\{[^}]+\}/.test(rest)) return false
    const segments = rest.split(/[\\/]+/).filter((segment) => segment !== '')
    return !segments.includes('..')
  }

  if (/^[a-zA-Z]:/.test(text)) return false
  if (/^[\\/]/.test(text)) return false
  if (/^~/.test(text)) return false
  if (/\$\{[^}]+\}/.test(text)) return false
  const segments = text.split(/[\\/]+/).filter((segment) => segment !== '')
  return !segments.includes('..')
}

/** 收紧 `workspace.trustedRoots` 或 `tools.trustedRoots`。 */
function restrictTrustedRoots(
  next: unknown,
  current: unknown,
  path: string,
  delta: Record<string, unknown>,
  containerKey: string,
  violations: RestrictionDiagnostic[],
  warnings: RestrictionDiagnostic[],
): void {
  if (!Array.isArray(next) || next.some((entry: unknown) => typeof entry !== 'string' || entry.trim() === '')) {
    violations.push({ path, message: '必须是非空字符串数组' })
    return
  }
  const trustedList: unknown[] = Array.isArray(current) ? current : []
  const additions: string[] = next.filter((entry: string) => !listContainsPath(trustedList, entry))
  if (additions.length > 0) {
    for (const entry of additions) {
      violations.push({
        path,
        message: `项目层不得新增受信任根目录 ${JSON.stringify(entry)}`,
      })
    }
    return
  }
  const removals = trustedList.filter((entry: unknown) => typeof entry === 'string' && !listContainsPath(next, entry))
  if (removals.length === 0) return
  ensureMapping(delta, containerKey).trustedRoots = [...next]
  warnings.push({
    path,
    message: `项目层移除了 ${removals.length} 个受信任根目录，因而收紧了信任范围`,
  })
}

/** 收紧 `workspace.protectedPaths`：只能新增，不能移除。 */
function restrictProtectedPaths(
  next: unknown,
  current: unknown,
  delta: Record<string, unknown>,
  violations: RestrictionDiagnostic[],
  warnings: RestrictionDiagnostic[],
): void {
  const path = 'workspace.protectedPaths'
  if (!Array.isArray(next) || next.some((entry: unknown) => typeof entry !== 'string' || entry.trim() === '')) {
    violations.push({ path, message: '必须是非空字符串数组' })
    return
  }
  const trustedList: unknown[] = Array.isArray(current) ? current : []
  const missing = trustedList.filter((entry: unknown) => typeof entry === 'string' && !listContainsPath(next, entry))
  for (const entry of missing) {
    violations.push({
      path,
      message: `项目层不得移除受保护路径 ${JSON.stringify(entry)}`,
    })
  }
  const mergedList: unknown[] = [...trustedList]
  let added = 0
  for (const entry of next as string[]) {
    if (listContainsPath(mergedList, entry)) continue
    mergedList.push(entry)
    added += 1
    warnings.push({ path, message: `项目层新增受保护路径 ${JSON.stringify(entry)}` })
  }
  if (added === 0) return
  ensureMapping(delta, 'workspace').protectedPaths = mergedList
}

/** 收紧一个超时值：只能等于或小于受信任基线，并且不能超过上限。 */
function restrictTimeoutMs(
  next: unknown,
  current: unknown,
  path: string,
  targetFactory: () => Record<string, unknown>,
  key: string,
  ceiling: number | undefined,
  violations: RestrictionDiagnostic[],
  warnings: RestrictionDiagnostic[],
): void {
  if (!isPositiveIntegerValue(next)) {
    violations.push({ path, message: `必须是正整数（实际为 ${describe(next)}）` })
    return
  }
  if (!isPositiveIntegerValue(current)) {
    violations.push({ path, message: `没有受信任基线时项目层不得设置 ${path}` })
    return
  }
  if (next > current) {
    violations.push({
      path,
      message: `项目层不得把 ${path} 提高到受信任值 ${current} 之上（实际为 ${next}）`,
    })
    return
  }
  if (ceiling !== undefined && next > ceiling) {
    violations.push({ path, message: `不得超过生效的 maxTimeoutMs（${ceiling}）` })
    return
  }
  if (next === current) return
  targetFactory()[key] = next
  warnings.push({ path, message: `项目层把 ${path} 从 ${current} 收紧到 ${next}` })
}

/** 收紧 `maxTimeoutMs`，并且不允许它掉到已生效的 `timeoutMs` 之下。 */
function restrictMaxTimeoutMs(
  next: unknown,
  current: unknown,
  path: string,
  targetFactory: () => Record<string, unknown>,
  effectiveTimeoutMs: unknown,
  violations: RestrictionDiagnostic[],
  warnings: RestrictionDiagnostic[],
): void {
  if (!isPositiveIntegerValue(next)) {
    violations.push({ path, message: `必须是正整数（实际为 ${describe(next)}）` })
    return
  }
  if (!isPositiveIntegerValue(current)) {
    violations.push({ path, message: `没有受信任基线时项目层不得设置 ${path}` })
    return
  }
  if (next > current) {
    violations.push({
      path,
      message: `项目层不得把 ${path} 提高到受信任值 ${current} 之上（实际为 ${next}）`,
    })
    return
  }
  if (next === current) return
  if (isPositiveIntegerValue(effectiveTimeoutMs) && next < effectiveTimeoutMs) {
    violations.push({
      path,
      message: `maxTimeoutMs ${next} 会低于已配置的 timeoutMs ${effectiveTimeoutMs}`,
    })
    return
  }
  targetFactory().maxTimeoutMs = next
  warnings.push({ path, message: `项目层把 ${path} 从 ${current} 收紧到 ${next}` })
}

/** 收紧 `shellTools`：只允许从 `ask` 收紧到 `restrict`。 */
function restrictShellTools(
  next: unknown,
  current: unknown,
  path: string,
  targetFactory: () => Record<string, unknown>,
  key: string,
  violations: RestrictionDiagnostic[],
  warnings: RestrictionDiagnostic[],
): void {
  if (typeof next !== 'string' || !SHELL_TOOLS_MODES.includes(next)) {
    violations.push({ path, message: `必须是以下之一：${SHELL_TOOLS_MODES.join('、')}（实际为 ${describe(next)}）` })
    return
  }
  if (typeof current === 'string' && SHELL_TOOLS_MODES.includes(current)) {
    if (current === 'restrict' && next === 'ask') {
      violations.push({
        path,
        message: '项目层不得把 shellTools 从 restrict 放宽为 ask',
      })
      return
    }
    if (current === next) return
    targetFactory()[key] = next
    warnings.push({ path, message: `项目层把 ${path} 从 ${JSON.stringify(current)} 收紧到 ${JSON.stringify(next)}` })
    return
  }
  if (next === 'restrict') {
    targetFactory()[key] = next
    warnings.push({ path, message: '项目层收紧了 shellTools' })
  }
}

/** 沙箱模式只能保持不变：任何增删都视为放宽。 */
function restrictSandboxModes(modes: unknown, current: unknown, violations: RestrictionDiagnostic[]): void {
  const path = 'policy.sandboxModes'
  if (!Array.isArray(modes) || modes.length === 0) {
    violations.push({ path, message: '必须是非空的沙箱模式数组' })
    return
  }
  const invalid: unknown[] = modes.filter((mode: unknown) => typeof mode !== 'string' || !POLICY_SANDBOX_MODES.includes(mode))
  for (const mode of invalid) {
    violations.push({ path, message: `必须是以下之一：${POLICY_SANDBOX_MODES.join('、')}（实际为 ${describe(mode)}）` })
  }
  const trustedModes: unknown[] = Array.isArray(current) ? current.filter((mode: unknown) => typeof mode === 'string') : []
  const added: unknown[] = modes.filter((mode: unknown) => typeof mode === 'string' && !trustedModes.includes(mode))
  const removed = trustedModes.filter((mode: unknown) => !modes.includes(mode))
  for (const mode of added) {
    if (mode === SANDBOX_MODE.DANGER_FULL_ACCESS) {
      violations.push({
        path,
        message: '项目层不得启用 `danger-full-access`：dev_exec 永远不会脱离沙箱运行',
      })
      continue
    }
    violations.push({
      path,
      message: `项目层不得改动 policy.sandboxModes（新增了 ${JSON.stringify(mode)}）`,
    })
  }
  for (const mode of removed) {
    violations.push({
      path,
      message: `项目层不得改动 policy.sandboxModes（移除了 ${JSON.stringify(mode)}）`,
    })
  }
}

/** 收紧 `defaults` 的兜底决策。 */
function restrictDefaults(
  trustedData: Record<string, unknown>,
  mergedData: Record<string, unknown>,
  delta: Record<string, unknown>,
  violations: RestrictionDiagnostic[],
  warnings: RestrictionDiagnostic[],
): void {
  const merged = mergedData.defaults
  if (!isPlainObject(merged)) {
    violations.push({ path: 'defaults', message: `必须是映射（实际为 ${typeName(merged)}）` })
    return
  }
  const trusted = trustedSection(trustedData, 'defaults')
  for (const key of Object.keys(merged)) {
    const path = `defaults.${key}`
    if (!DEFAULTS_KEYS.includes(key)) {
      violations.push({ path, message: `项目层不得在 defaults 中设置未知键 ${JSON.stringify(key)}` })
      continue
    }
    const next = merged[key]
    if (!isDecision(next)) {
      violations.push({ path, message: `必须是以下之一：allow、ask、deny（实际为 ${describe(next)}）` })
      continue
    }
    const current = trusted[key]
    if (isDecision(current)) {
      if (DECISION_RANK[next] < DECISION_RANK[current]) {
        violations.push({
          path,
          message: `项目层不得把 defaults.${key} 从 ${JSON.stringify(current)} 放宽到 ${JSON.stringify(next)}`,
        })
        continue
      }
      if (next === current) continue
      ensureMapping(delta, 'defaults')[key] = next
      warnings.push({
        path,
        message: `项目层把 defaults.${key} 从 ${JSON.stringify(current)} 收紧到 ${JSON.stringify(next)}`,
      })
      continue
    }
    if (next === 'allow') {
      violations.push({ path, message: '项目层不得引入 allow 兜底决策' })
      continue
    }
    ensureMapping(delta, 'defaults')[key] = next
    warnings.push({ path, message: `项目层把 defaults.${key} 设为 ${JSON.stringify(next)}` })
  }
}

/** 收紧 `workspace` 小节。 */
function restrictWorkspace(
  trustedData: Record<string, unknown>,
  mergedData: Record<string, unknown>,
  delta: Record<string, unknown>,
  violations: RestrictionDiagnostic[],
  warnings: RestrictionDiagnostic[],
): void {
  const merged = mergedData.workspace
  if (!isPlainObject(merged)) {
    violations.push({ path: 'workspace', message: `必须是映射（实际为 ${typeName(merged)}）` })
    return
  }
  const trusted = trustedSection(trustedData, 'workspace')
  for (const key of Object.keys(merged)) {
    if (!WORKSPACE_KEYS.includes(key)) {
      violations.push({ path: `workspace.${key}`, message: `未知的 workspace 键 ${JSON.stringify(key)}` })
      continue
    }
    if (key === 'trustedRoots') {
      restrictTrustedRoots(merged.trustedRoots, trusted.trustedRoots, 'workspace.trustedRoots', delta, 'workspace', violations, warnings)
      continue
    }
    if (key === 'trustCurrentWorkspace') {
      const next = merged.trustCurrentWorkspace
      if (typeof next !== 'boolean') {
        violations.push({ path: 'workspace.trustCurrentWorkspace', message: '必须是布尔值' })
        continue
      }
      if (next === true && trusted.trustCurrentWorkspace !== true) {
        violations.push({ path: 'workspace.trustCurrentWorkspace', message: '项目层不得把当前工作区改为隐式受信任' })
        continue
      }
      if (next === false) {
        ensureMapping(delta, 'workspace').trustCurrentWorkspace = false
        warnings.push({ path: 'workspace.trustCurrentWorkspace', message: '项目层收紧了工作区信任' })
      }
      continue
    }
    restrictProtectedPaths(merged.protectedPaths, trusted.protectedPaths, delta, violations, warnings)
  }
}

/** 收紧 `tools` 小节。 */
function restrictTools(
  trustedData: Record<string, unknown>,
  mergedData: Record<string, unknown>,
  delta: Record<string, unknown>,
  violations: RestrictionDiagnostic[],
  warnings: RestrictionDiagnostic[],
): void {
  const merged = mergedData.tools
  if (!isPlainObject(merged)) {
    violations.push({ path: 'tools', message: `必须是映射（实际为 ${typeName(merged)}）` })
    return
  }
  const trusted = trustedSection(trustedData, 'tools')
  for (const key of Object.keys(merged)) {
    if (!TOOLS_KEYS.includes(key)) {
      violations.push({ path: `tools.${key}`, message: `未知的 tools 键 ${JSON.stringify(key)}` })
      continue
    }
    restrictTrustedRoots(merged.trustedRoots, trusted.trustedRoots, 'tools.trustedRoots', delta, 'tools', violations, warnings)
  }
}

/** 收紧 `policy` 小节。 */
function restrictPolicy(
  trustedData: Record<string, unknown>,
  mergedData: Record<string, unknown>,
  delta: Record<string, unknown>,
  violations: RestrictionDiagnostic[],
  warnings: RestrictionDiagnostic[],
): void {
  const merged = mergedData.policy
  if (!isPlainObject(merged)) {
    violations.push({ path: 'policy', message: `必须是映射（实际为 ${typeName(merged)}）` })
    return
  }
  const trusted = trustedSection(trustedData, 'policy')
  const targetFactory = () => ensureMapping(delta, 'policy')
  const effectiveTimeout = isPositiveIntegerValue(merged.timeoutMs) ? merged.timeoutMs : trusted.timeoutMs
  for (const key of Object.keys(merged)) {
    if (!POLICY_KEYS.includes(key)) {
      violations.push({ path: `policy.${key}`, message: `未知的 policy 键 ${JSON.stringify(key)}` })
      continue
    }
    if (key === 'sandboxModes') {
      restrictSandboxModes(merged.sandboxModes, trusted.sandboxModes, violations)
      continue
    }
    if (key === 'timeoutMs') {
      const trustedMax = isPositiveIntegerValue(trusted.maxTimeoutMs) ? trusted.maxTimeoutMs : undefined
      const mergedMax = isPositiveIntegerValue(merged.maxTimeoutMs) ? merged.maxTimeoutMs : trustedMax
      const ceiling = trustedMax === undefined || mergedMax === undefined ? trustedMax : Math.min(trustedMax, mergedMax)
      restrictTimeoutMs(merged.timeoutMs, trusted.timeoutMs, 'policy.timeoutMs', targetFactory, 'timeoutMs', ceiling, violations, warnings)
      continue
    }
    if (key === 'maxTimeoutMs') {
      restrictMaxTimeoutMs(merged.maxTimeoutMs, trusted.maxTimeoutMs, 'policy.maxTimeoutMs', targetFactory, effectiveTimeout, violations, warnings)
      continue
    }
    restrictShellTools(merged.shellTools, trusted.shellTools, 'policy.shellTools', targetFactory, 'shellTools', violations, warnings)
  }
}

/**
 * 收紧 `review` 小节（AI 复核）。
 *
 * 复核资格属于可信配置：项目层只能让它更保守，不能让它更宽。
 *   - `enabled`：只能从 `true` 关到 `false`；
 *   - `mode`：只能从 `approve-for-me` 回到 `ask-user`；
 *   - `provider` / `model`：项目层不得改动（复核由哪一模型做，属于部署决定）；
 *   - `timeoutMs`：只能缩短；
 *   - `operations`：只能移除条目（收窄可复核动作），不能新增。
 */
function restrictReview(
  trustedData: Record<string, unknown>,
  mergedData: Record<string, unknown>,
  delta: Record<string, unknown>,
  violations: RestrictionDiagnostic[],
  warnings: RestrictionDiagnostic[],
): void {
  const merged = mergedData.review
  if (!isPlainObject(merged)) {
    violations.push({ path: 'review', message: `必须是映射（实际为 ${typeName(merged)}）` })
    return
  }
  const trusted = trustedSection(trustedData, 'review')
  const targetFactory = () => ensureMapping(delta, 'review')
  for (const key of Object.keys(merged)) {
    const path = `review.${key}`
    if (!REVIEW_KEYS.includes(key)) {
      violations.push({ path, message: `未知的 review 键 ${JSON.stringify(key)}` })
      continue
    }
    const next = merged[key]
    const current = trusted[key]
    switch (key) {
      case 'enabled': {
        if (typeof next !== 'boolean') {
          violations.push({ path, message: `必须是布尔值（实际为 ${describe(next)}）` })
          break
        }
        if (next === current) break
        if (next === true) {
          violations.push({ path, message: '项目层不得启用 AI 复核；复核资格由受信任配置决定' })
          break
        }
        targetFactory().enabled = false
        warnings.push({ path, message: '项目层关闭了 AI 复核' })
        break
      }
      case 'mode': {
        if (next !== 'ask-user' && next !== 'approve-for-me') {
          violations.push({ path, message: `必须是 ask-user 或 approve-for-me（实际为 ${describe(next)}）` })
          break
        }
        if (next === current) break
        if (next === 'approve-for-me') {
          violations.push({ path, message: '项目层不得把复核模式改为 approve-for-me；这属于受信任配置' })
          break
        }
        targetFactory().mode = 'ask-user'
        warnings.push({ path, message: '项目层把复核模式改回 ask-user' })
        break
      }
      case 'timeoutMs': {
        if (!isPositiveIntegerValue(next)) {
          violations.push({ path, message: `必须是正整数（实际为 ${describe(next)}）` })
          break
        }
        if (!isPositiveIntegerValue(current)) {
          violations.push({ path, message: '没有受信任基线时项目层不得设置 review.timeoutMs' })
          break
        }
        if (next > current) {
          violations.push({ path, message: `项目层不得把 review.timeoutMs 提高到受信任值 ${current} 之上（实际为 ${next}）` })
          break
        }
        if (next === current) break
        targetFactory().timeoutMs = next
        warnings.push({ path, message: `项目层把 review.timeoutMs 从 ${current} 收紧到 ${next}` })
        break
      }
      case 'operations': {
        if (!Array.isArray(next) || next.some((entry: unknown) => typeof entry !== 'string' || entry.trim() === '')) {
          violations.push({ path, message: '必须是非空字符串数组' })
          break
        }
        const baseline: unknown[] = Array.isArray(current) ? current : []
        const widened = next.filter((entry: unknown) => !baseline.includes(entry))
        for (const entry of widened) {
          violations.push({ path, message: `项目层不得把操作 ${JSON.stringify(entry)} 加入自动复核清单` })
        }
        if (widened.length > 0) break
        if (deepEqual(next, baseline)) break
        targetFactory().operations = [...next]
        warnings.push({ path, message: '项目层收窄了可复核操作清单' })
        break
      }
      case 'onDeny': {
        if (next !== 'reject' && next !== 'ask-user') {
          violations.push({ path, message: `必须是 reject 或 ask-user（实际为 ${describe(next)}）` })
          break
        }
        if (next === current) break
        if (next === 'ask-user') {
          violations.push({ path, message: '项目层不得把 onDeny 放宽为 ask-user；这会让模型拒绝重新变成人工可批准' })
          break
        }
        targetFactory().onDeny = 'reject'
        warnings.push({ path, message: '项目层把 onDeny 收紧为 reject' })
        break
      }
      default: {
        // provider / model 属于部署决定，项目层不得改动。
        if (deepEqual(next, current)) break
        violations.push({ path, message: `项目层不得改动 review.${key}；复核使用哪个模型由受信任配置决定` })
        break
      }
    }
  }
}

/** 审计设置完全由受信任配置决定，项目层一律不得改动。 */
function restrictAudit(
  trustedData: Record<string, unknown>,
  mergedData: Record<string, unknown>,
  violations: RestrictionDiagnostic[],
): void {
  const merged = mergedData.audit
  if (!isPlainObject(merged)) {
    violations.push({ path: 'audit', message: `必须是映射（实际为 ${typeName(merged)}）` })
    return
  }
  const trusted = trustedSection(trustedData, 'audit')
  for (const key of Object.keys(merged)) {
    const path = `audit.${key}`
    if (!AUDIT_KEYS.includes(key)) {
      violations.push({ path, message: `未知的 audit 键 ${JSON.stringify(key)}` })
      continue
    }
    if (deepEqual(merged[key], trusted[key])) continue
    if (key === 'dir') {
      violations.push({ path, message: '项目层不得改动 audit.dir；审计位置由受信任配置决定' })
      continue
    }
    violations.push({ path, message: `项目层不得改动 audit.${key}；审计设置由受信任配置决定` })
  }
}

/** 收紧 `limits.maxOutputBytes`。 */
function restrictLimits(
  trustedData: Record<string, unknown>,
  mergedData: Record<string, unknown>,
  delta: Record<string, unknown>,
  violations: RestrictionDiagnostic[],
  warnings: RestrictionDiagnostic[],
): void {
  const merged = mergedData.limits
  if (!isPlainObject(merged)) {
    violations.push({ path: 'limits', message: `必须是映射（实际为 ${typeName(merged)}）` })
    return
  }
  const trusted = trustedSection(trustedData, 'limits')
  for (const key of Object.keys(merged)) {
    const path = 'limits.maxOutputBytes'
    if (!LIMITS_KEYS.includes(key)) {
      violations.push({ path: `limits.${key}`, message: `未知的 limits 键 ${JSON.stringify(key)}` })
      continue
    }
    const next = merged.maxOutputBytes
    const current = trusted.maxOutputBytes
    if (!isPositiveIntegerValue(next)) {
      violations.push({ path, message: `必须是正整数（实际为 ${describe(next)}）` })
      continue
    }
    if (!isPositiveIntegerValue(current)) {
      violations.push({ path, message: '没有受信任基线时项目层不得设置 limits.maxOutputBytes' })
      continue
    }
    if (next > current) {
      violations.push({
        path,
        message: `项目层不得把 limits.maxOutputBytes 提高到受信任值 ${current} 之上（实际为 ${next}）`,
      })
      continue
    }
    if (next === current) continue
    ensureMapping(delta, 'limits').maxOutputBytes = next
    warnings.push({ path, message: `项目层把 limits.maxOutputBytes 从 ${current} 收紧到 ${next}` })
  }
}

/** 收紧 `profiles.<preset>.paths`：只能重定向到工作区内部的目录。 */
function restrictProfilePaths(
  trustedProfile: Record<string, unknown>,
  mergedProfile: Record<string, unknown>,
  profilePath: string,
  targetFactory: () => Record<string, unknown>,
  violations: RestrictionDiagnostic[],
  warnings: RestrictionDiagnostic[],
): void {
  const merged = mergedProfile.paths
  const path = `${profilePath}.paths`
  if (!isPlainObject(merged)) {
    violations.push({ path, message: `必须是映射（实际为 ${typeName(merged)}）` })
    return
  }
  const trustedPaths: Record<string, unknown> = isPlainObject(trustedProfile.paths) ? trustedProfile.paths : {}
  for (const key of Object.keys(merged)) {
    const itemPath = `${path}.${key}`
    if (!PROFILE_PATH_KEYS.includes(key)) {
      violations.push({
        path: itemPath,
        message: `项目层不得设置未知的预设路径 ${JSON.stringify(key)}`,
      })
      continue
    }
    const next = merged[key]
    if (typeof next !== 'string' || next.trim() === '') {
      violations.push({ path: itemPath, message: `必须是非空字符串（实际为 ${describe(next)}）` })
      continue
    }
    if (next === trustedPaths[key]) continue
    if (!isWorkspaceContainedPath(next)) {
      violations.push({
        path: itemPath,
        message: '项目层只能把目录重定向到工作区内部（请使用相对路径或 ${WORKSPACE}）',
      })
      continue
    }
    ensureMapping(targetFactory(), 'paths')[key] = next
    warnings.push({ path: itemPath, message: `项目层在工作区内覆盖了 ${key} 目录` })
  }
}

/** 收紧 `profiles.<preset>.behavior`：只能把开关打开，不能关掉。 */
function restrictProfileBehavior(
  trustedProfile: Record<string, unknown>,
  mergedProfile: Record<string, unknown>,
  profilePath: string,
  targetFactory: () => Record<string, unknown>,
  violations: RestrictionDiagnostic[],
  warnings: RestrictionDiagnostic[],
): void {
  const merged = mergedProfile.behavior
  const path = `${profilePath}.behavior`
  if (!isPlainObject(merged)) {
    violations.push({ path, message: `必须是映射（实际为 ${typeName(merged)}）` })
    return
  }
  const trustedBehavior: Record<string, unknown> = isPlainObject(trustedProfile.behavior) ? trustedProfile.behavior : {}
  for (const key of Object.keys(merged)) {
    const itemPath = `${path}.${key}`
    if (!PROFILE_BEHAVIOR_KEYS.includes(key)) {
      violations.push({
        path: itemPath,
        message: `项目层不得设置未知的行为开关 ${JSON.stringify(key)}`,
      })
      continue
    }
    const next = merged[key]
    if (typeof next !== 'boolean') {
      violations.push({ path: itemPath, message: `必须是布尔值（实际为 ${describe(next)}）` })
      continue
    }
    const current = trustedBehavior[key]
    // 安全复合命令是放宽开关：项目层只能关闭，不能打开。
    if (key === 'allowSafeCompound') {
      if (next === true && current !== true) {
        violations.push({
          path: itemPath,
          message: '项目层不得开启安全复合命令自动放行',
        })
        continue
      }
      if (next === false) {
        ensureMapping(targetFactory(), 'behavior')[key] = false
        warnings.push({ path: itemPath, message: '项目层关闭了安全复合命令自动放行' })
      }
      continue
    }
    if (typeof current === 'boolean') {
      if (current === next) continue
      if (current && !next) {
        violations.push({
          path: itemPath,
          message: `项目层不得关闭保守行为开关 ${JSON.stringify(key)}`,
        })
        continue
      }
      ensureMapping(targetFactory(), 'behavior')[key] = next
      warnings.push({ path: itemPath, message: `项目层开启了保守行为开关 ${JSON.stringify(key)}` })
      continue
    }
    if (next) {
      ensureMapping(targetFactory(), 'behavior')[key] = next
      warnings.push({ path: itemPath, message: `项目层开启了保守行为开关 ${JSON.stringify(key)}` })
    }
  }
}

/** 收紧 `profiles.<preset>.operationPolicy` 的决策。 */
function restrictOperationPolicy(
  trustedProfile: Record<string, unknown>,
  mergedProfile: Record<string, unknown>,
  profilePath: string,
  targetFactory: () => Record<string, unknown>,
  violations: RestrictionDiagnostic[],
  warnings: RestrictionDiagnostic[],
): void {
  const merged = mergedProfile.operationPolicy
  const path = `${profilePath}.operationPolicy`
  if (!isPlainObject(merged)) {
    violations.push({ path, message: '必须是从操作 id 到决策的映射' })
    return
  }
  const trustedPolicy: Record<string, unknown> = isPlainObject(trustedProfile.operationPolicy) ? trustedProfile.operationPolicy : {}
  for (const key of Object.keys(merged)) {
    const itemPath = `${path}.${key}`
    if (!isOperation(key)) {
      violations.push({ path: itemPath, message: `未知操作 ${JSON.stringify(key)}` })
      continue
    }
    const next = merged[key]
    if (!isDecision(next)) {
      violations.push({ path: itemPath, message: `必须是以下之一：allow、ask、deny（实际为 ${describe(next)}）` })
      continue
    }
    const current = trustedPolicy[key]
    if (isDecision(current)) {
      if (next === current) continue
      if (DECISION_RANK[next] < DECISION_RANK[current]) {
        violations.push({
          path: itemPath,
          message: `项目层不得把 ${path}.${key} 从 ${JSON.stringify(current)} 放宽到 ${JSON.stringify(next)}`,
        })
        continue
      }
      ensureMapping(targetFactory(), 'operationPolicy')[key] = next
      warnings.push({
        path: itemPath,
        message: `项目层把 ${path}.${key} 从 ${JSON.stringify(current)} 收紧到 ${JSON.stringify(next)}`,
      })
      continue
    }
    if (next === 'allow') {
      violations.push({ path: itemPath, message: '项目层不得引入 allow 决策' })
      continue
    }
    ensureMapping(targetFactory(), 'operationPolicy')[key] = next
    warnings.push({ path: itemPath, message: `项目层把 ${path}.${key} 设为 ${JSON.stringify(next)}` })
  }
}

/** 收紧 `profiles` 小节：不能新增预设，只能收紧已有预设。 */
function restrictProfiles(
  trustedData: Record<string, unknown>,
  mergedData: Record<string, unknown>,
  delta: Record<string, unknown>,
  violations: RestrictionDiagnostic[],
  warnings: RestrictionDiagnostic[],
): void {
  const merged = mergedData.profiles
  if (!isPlainObject(merged)) {
    violations.push({ path: 'profiles', message: `必须是映射（实际为 ${typeName(merged)}）` })
    return
  }
  const trustedProfiles = trustedSection(trustedData, 'profiles')
  for (const id of Object.keys(merged)) {
    const path = `profiles.${id}`
    const trustedEntry = trustedProfiles[id]
    const trustedProfile: Record<string, unknown> | null = isPlainObject(trustedEntry) ? trustedEntry : null
    if (trustedProfile === null) {
      violations.push({ path, message: `项目层不得新增预设 ${JSON.stringify(id)}` })
      continue
    }
    const profile = merged[id]
    if (!isPlainObject(profile)) {
      violations.push({ path, message: `必须是映射（实际为 ${typeName(profile)}）` })
      continue
    }
    const targetFactory = () => ensureMapping(ensureMapping(delta, 'profiles'), id)
    const mergedMax = isPositiveIntegerValue(profile.maxTimeoutMs) ? profile.maxTimeoutMs : undefined
    const trustedMax = isPositiveIntegerValue(trustedProfile.maxTimeoutMs) ? trustedProfile.maxTimeoutMs : undefined
    const ceiling = mergedMax === undefined || trustedMax === undefined ? trustedMax : Math.min(mergedMax, trustedMax)
    const effectiveTimeout = isPositiveIntegerValue(profile.timeoutMs) ? profile.timeoutMs : trustedProfile.timeoutMs
    for (const key of Object.keys(profile)) {
      if (!PROFILE_KEYS.includes(key)) {
        violations.push({ path: `${path}.${key}`, message: `项目层不得设置未知的预设键 ${JSON.stringify(key)}` })
        continue
      }
      switch (key) {
        case 'paths':
          restrictProfilePaths(trustedProfile, profile, path, targetFactory, violations, warnings)
          break
        case 'behavior':
          restrictProfileBehavior(trustedProfile, profile, path, targetFactory, violations, warnings)
          break
        case 'timeoutMs':
          restrictTimeoutMs(profile.timeoutMs, trustedProfile.timeoutMs, `${path}.timeoutMs`, targetFactory, 'timeoutMs', ceiling, violations, warnings)
          break
        case 'maxTimeoutMs':
          restrictMaxTimeoutMs(profile.maxTimeoutMs, trustedProfile.maxTimeoutMs, `${path}.maxTimeoutMs`, targetFactory, effectiveTimeout, violations, warnings)
          break
        case 'shellTools':
          restrictShellTools(profile.shellTools, trustedProfile.shellTools, `${path}.shellTools`, targetFactory, 'shellTools', violations, warnings)
          break
        default:
          restrictOperationPolicy(trustedProfile, profile, path, targetFactory, violations, warnings)
          break
      }
    }
  }
}

/** 收紧 `rules`：不能移除或重定义受信任规则，只能追加更严格的规则。 */
function restrictRules(
  trustedData: Record<string, unknown>,
  mergedData: Record<string, unknown>,
  delta: Record<string, unknown>,
  violations: RestrictionDiagnostic[],
  warnings: RestrictionDiagnostic[],
): void {
  const mergedRules = mergedData.rules
  if (!Array.isArray(mergedRules)) {
    violations.push({ path: 'rules', message: `必须是规则数组（实际为 ${typeName(mergedRules)}）` })
    return
  }
  const trustedRules: unknown[] = Array.isArray(trustedData.rules) ? trustedData.rules : []
  let added: unknown[] = []
  const prefixMatches = mergedRules.length >= trustedRules.length
    && trustedRules.every((rule: unknown, index: number) => deepEqual(rule, mergedRules[index]))
  if (prefixMatches) {
    added = mergedRules.slice(trustedRules.length)
  } else {
    // 纵深防御：调用方传入的 rules 数组若没有带上受信任前缀，就拒绝移除、保留新增。
    const used: boolean[] = new Array(trustedRules.length).fill(false)
    for (const rule of mergedRules as unknown[]) {
      let matched = -1
      for (let index = 0; index < trustedRules.length; index += 1) {
        if (!used[index] && deepEqual(trustedRules[index], rule)) {
          matched = index
          break
        }
      }
      if (matched >= 0) used[matched] = true
      else added.push(rule)
    }
    for (let index = 0; index < trustedRules.length; index += 1) {
      if (used[index]) continue
      const trustedRule = trustedRules[index]
      const id = isPlainObject(trustedRule) && typeof trustedRule.id === 'string' ? trustedRule.id : `rules[${index}]`
      violations.push({
        path: `rules[${index}]`,
        message: `项目层不得移除受信任规则 ${JSON.stringify(id)}`,
      })
    }
  }
  const knownIds = new Set<string>()
  for (const rule of trustedRules) {
    if (isPlainObject(rule) && typeof rule.id === 'string' && rule.id.trim() !== '') knownIds.add(rule.id)
  }
  const accepted: unknown[] = []
  for (const rule of added) {
    if (!isPlainObject(rule)) {
      violations.push({ path: 'rules', message: '项目层只能新增规则映射' })
      continue
    }
    const id = typeof rule.id === 'string' && rule.id.trim() !== '' ? rule.id : '（未命名规则）'
    if (typeof rule.id === 'string' && rule.id.trim() !== '') {
      if (knownIds.has(rule.id)) {
        violations.push({ path: 'rules', message: `项目层不得重新定义受信任规则 ${JSON.stringify(rule.id)}` })
        continue
      }
      knownIds.add(rule.id)
    }
    if (rule.action === 'allow') {
      violations.push({ path: 'rules', message: `项目层不得新增 allow 规则（${JSON.stringify(id)}）` })
      continue
    }
    if (rule.action !== 'ask' && rule.action !== 'deny') {
      violations.push({
        path: 'rules',
        message: `项目层只能新增动作为 ask 或 deny 的规则（规则 ${JSON.stringify(id)}）`,
      })
      continue
    }
    accepted.push(rule)
    warnings.push({ path: 'rules', message: `项目层新增更严格的规则 ${JSON.stringify(id)}（${rule.action}）` })
  }
  if (accepted.length === 0) return
  const targetRules: unknown[] = Array.isArray(delta.rules) ? delta.rules : []
  delta.rules = targetRules
  for (const rule of accepted) targetRules.push(cloneValue(rule))
}

/**
 * 把不可信的项目层应用到受信任配置上。
 *
 * `projectData` 是 `${WORKSPACE}/.dsh-dev-policy.yaml` 的原始内容。内部会把它合并到
 * `trustedData` 之上，但那只是为了比较；返回的 `value` 是一份经过净化的项目层，只包含
 * 不会放宽任何东西的改动：
 *
 *   - 更严格的规则（`ask`/`deny`）、额外的 `workspace.protectedPaths`；
 *   - 更小的 `policy.timeoutMs` / `maxTimeoutMs` 与 `limits.maxOutputBytes`；
 *   - `shellTools: 'restrict'`、更保守的 `behavior.*` 开关；
 *   - 工作区内的 `profiles.<preset>.paths.*` 覆盖；
 *   - 收紧后的 `profiles.<preset>.operationPolicy` / `defaults.*` 决策。
 *
 * 当 `violations` 为空时，把返回的 `value` 合并到受信任配置之上（例如
 * `mergeConfigLayers([...trustedLayers, { name: 'project', data: value }])`）。每个被
 * 拒绝的改动都会产生一条 violation，并且不会出现在 `value` 里，因此受影响的能力会被
 * 关闭而不是被悄悄放宽。一旦发现 violation，调用方应当丢弃整个项目层。
 */
export function applyProjectRestrictions(projectData: unknown, trustedData: unknown): RestrictionResult {
  const violations: RestrictionDiagnostic[] = []
  const warnings: RestrictionDiagnostic[] = []
  const delta: Record<string, unknown> = {}
  if (!isPlainObject(trustedData)) {
    violations.push({ path: '', message: '受信任配置必须是映射，才能应用项目层收紧检查' })
    return { value: delta, violations, warnings }
  }
  if (!isPlainObject(projectData)) {
    violations.push({ path: '', message: '项目配置必须是映射' })
    return { value: delta, violations, warnings }
  }
  let mergedData: Record<string, unknown>
  try {
    mergedData = mergeObjects(trustedData, projectData)
  } catch (error) {
    violations.push({
      path: '',
      message: `项目层收紧检查失败：${error instanceof Error ? error.message : String(error)}`,
    })
    return { value: delta, violations, warnings }
  }
  try {
    for (const key of Object.keys(mergedData)) {
      if (!TOP_LEVEL_KEYS.includes(key)) {
        violations.push({ path: key, message: `项目层不得新增顶层键 ${JSON.stringify(key)}` })
        continue
      }
      if (!hasOwn(trustedData, key) && key !== 'rules') {
        violations.push({
          path: key,
          message: `没有受信任基线时项目层不得引入 ${JSON.stringify(key)}`,
        })
        continue
      }
      if (!hasOwn(projectData, key) && key !== 'rules' && key !== 'profiles') {
        // 项目层没有改动这个键，因此不可能放宽任何东西。
        continue
      }
      switch (key) {
        case 'schemaVersion':
          if (mergedData.schemaVersion !== trustedData.schemaVersion) {
            violations.push({
              path: 'schemaVersion',
              message: `项目层不得改动 schemaVersion（受信任值 ${describe(trustedData.schemaVersion)}，项目值 ${describe(mergedData.schemaVersion)}）`,
            })
          }
          break
        case 'profile':
          if (mergedData.profile !== trustedData.profile) {
            violations.push({
              path: 'profile',
              message: `项目层不得把当前启用的预设从 ${describe(trustedData.profile)} 改为 ${describe(mergedData.profile)}`,
            })
          }
          break
        case 'defaults':
          restrictDefaults(trustedData, mergedData, delta, violations, warnings)
          break
        case 'workspace':
          restrictWorkspace(trustedData, mergedData, delta, violations, warnings)
          break
        case 'tools':
          restrictTools(trustedData, mergedData, delta, violations, warnings)
          break
        case 'policy':
          restrictPolicy(trustedData, mergedData, delta, violations, warnings)
          break
        case 'review':
          restrictReview(trustedData, mergedData, delta, violations, warnings)
          break
        case 'audit':
          restrictAudit(trustedData, mergedData, violations)
          break
        case 'limits':
          restrictLimits(trustedData, mergedData, delta, violations, warnings)
          break
        case 'profiles':
          restrictProfiles(trustedData, mergedData, delta, violations, warnings)
          break
        default:
          restrictRules(trustedData, mergedData, delta, violations, warnings)
          break
      }
    }
  } catch (error) {
    violations.push({
      path: '',
      message: `项目层收紧检查失败：${error instanceof Error ? error.message : String(error)}`,
    })
  }
  return { value: delta, violations, warnings }
}

/**
 * 返回当前启用预设的操作决策。
 *
 * 返回该预设的 `operationPolicy` 映射；预设或映射不存在时返回空对象。
 */
export function effectiveOperationPolicy(merged: unknown): Record<string, unknown> {
  if (!isPlainObject(merged)) return {}
  const profile = typeof merged.profile === 'string' ? merged.profile : null
  if (profile === null) return {}
  const profiles = isPlainObject(merged.profiles) ? merged.profiles : null
  if (profiles === null) return {}
  const entry = profiles[profile]
  if (!isPlainObject(entry) || !isPlainObject(entry.operationPolicy)) return {}
  return entry.operationPolicy
}

/**
 * 用于配置哈希的稳定规范 JSON。对象键会递归排序，数组保持原有顺序，因此相等的配置
 * 无论键的插入顺序如何都会产生相同的文本。
 */
function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'number' || type === 'boolean') return JSON.stringify(value)
  if (type === 'string') return JSON.stringify(value)
  if (type === 'bigint') return JSON.stringify(String(value))
  if (type === 'undefined') return 'null'
  if (Array.isArray(value)) {
    return `[${value.map((entry: unknown) => (entry === undefined ? 'null' : canonicalJson(entry))).join(',')}]`
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(String(value))
}

/**
 * 生效配置的稳定短版本号。决策快照会绑定到这个字符串，因此在一份配置下做出的决策
 * 永远不会在配置改变之后被重放。
 *
 * 返回规范形式的 SHA-256 前 12 个十六进制字符。
 */
export function configRevisionOf(merged: unknown): string {
  let canonical: string
  try {
    canonical = canonicalJson(merged)
  } catch {
    canonical = JSON.stringify(String(merged)) ?? '"[unserialisable]"'
  }
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 12)
}
