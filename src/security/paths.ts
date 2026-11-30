/**
 * dsh-dev-policy 的 Windows 路径包含关系与受保护路径检查。
 *
 * 策略引擎绝不能基于误读的路径执行动作。本模块是唯一把用户或工具提供的路径文本
 * 转换成引擎推理所需事实的地方，并且刻意采用防御式写法：
 *
 *   - 任何函数都不会因恶意输入而抛异常；无法使用的输入会给出 `reason`
 *     （只有 `physicalPath` 与 `physicalPathSync` 会触碰磁盘，且它们永不拒绝）
 *   - 路径按组件逐段、忽略大小写比较，因此 `C:\a\b` 位于 `C:\a` 之内，
 *     `C:\ab` 不在其中，而 `C:\a` 位于自身之内
 *   - 作为输入时 `/` 与 `\` 可以互换，但所有返回的路径一律使用 `\`
 *   - 盘符大小写在规范化后保留：盘符属于用户的路径，而不属于本模块的格式化
 *   - 设备命名空间（`\\?\`、`\\.\`）、备用数据流以及末尾点/空格的欺骗写法
 *     都作为被拒绝的事实上报，绝不会被“清洗”成看似无害的路径
 *
 * 目标平台是 Windows。诸如 `/tmp/x` 的 POSIX 风格输入会被解读为根相对的
 * Windows 输入（`\tmp\x`），绝不会让模块崩溃。
 *
 * 本模块输出的原因码是稳定字符串；策略引擎会把它们映射为宿主决策：
 *
 *   `not-a-string`                输入值不是字符串
 *   `device-path`                 `\\?\` / `\\.\` / `\\??\` 设备命名空间
 *   `incomplete-unc-prefix`       `\\` 或 `\\server` 缺少共享名
 *   `alternate-data-stream`       `file.txt:stream` 形式的流引用
 *   `illegal-character`           `<`、`>`、`"`、`|`、`?`、`*` 或控制字符
 *   `trailing-dot-or-space`       Win32 会静默裁掉组件末尾的这类字符
 *   `empty-path`                  目标为空
 *   `outside-workspace`           解析出的目标不在根目录之内
 *   `drive-relative-path`         `C:foo` 依赖每个盘符各自的当前目录
 *   `workspace-root-not-absolute` 根目录自身不是完全限定路径
 *   `missing-workspace-root`      未提供工作区根目录
 *
 * @module security/paths
 */

import { lstatSync, realpathSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { win32 as windowsPath } from 'node:path'
import type { Stats } from 'node:fs'

/** 本模块使用的 Windows 路径分隔符。 */
const SEPARATOR = '\\'

/** 扩展长度路径与设备命名空间前缀，按从长到短排列，便于阅读。 */
const DEVICE_PREFIXES = Object.freeze(['\\\\??\\', '\\\\?\\', '\\\\.\\'])

/** Win32 在路径组件中拒绝的字符（盘符的冒号除外）。 */
const ILLEGAL_CHARACTERS = /[<>"|?*\u0000-\u001f]/

/** glob 段转换成正则表达式时必须转义的字符。 */
const REGEXP_SPECIALS = /[.*+?^${}()|[\]\\]/g

/** 路径的形态分类。 */
type PathForm = 'empty' | 'device' | 'unc' | 'drive' | 'root-relative' | 'relative'

/**
 * 一个路径值的规范化形态。
 */
interface PathShape {
  /** 路径形态。 */
  form: PathForm
  /** 已经收窄的前缀，例如 `C:`、`\\server\share`、`\\?\`、`\`。 */
  prefix: string
  /** 前缀之后的原始组件；尚未折叠。 */
  segments: string[]
  /** 形态为完全限定路径时为真。 */
  absolute: boolean
  /** 对格式错误的 UNC 前缀（`\\`、`\\server`）为真。 */
  incomplete: boolean
}

/**
 * 一个路径值的分类。
 */
export type PathKind =
  | 'absolute'
  | 'drive-relative'
  | 'unc'
  | 'device'
  | 'ads'
  | 'relative'
  | 'empty'
  | 'invalid'

/**
 * 一个路径值的分类结果。
 */
export interface DescribePathResult {
  /** 原始值；不是字符串时为 `''`。 */
  input: string
  /** 是否为完全限定路径。 */
  absolute: boolean
  /** 形态分类。 */
  kind: PathKind
  /** 是否必须拒绝。 */
  rejected: boolean
  /** 拒绝原因码；未被拒绝时为 `null`。 */
  reason: string | null
}

/**
 * 把候选路径解析到工作区根目录之后的结果。
 */
export interface ResolveTargetResult {
  /** 解析得到的绝对路径。 */
  absolute: string
  /** 解析结果是否位于工作区之内。 */
  withinWorkspace: boolean
  /** 拒绝原因码；通过时为 `null`。 */
  reason: string | null
}

/** 链接的种类。 */
export type LinkKind = 'none' | 'symlink' | 'junction' | 'unknown'

/**
 * 目标的物理路径结果：真实、无链接的路径，以及它本身是什么链接。
 */
export interface PhysicalPathResult {
  /** 解析链接后的路径，不存在的尾部会被重新接回。 */
  physical: string
  /** 目标条目自身是否存在（`lstat` 成功）。 */
  exists: boolean
  /** 目标条目属于哪种链接。 */
  linkKind: LinkKind
  /** 解析失败时的稳定错误码；否则为 `null`。 */
  error: string | null
}

/**
 * {@link isProtectedPath} 接受的选项。
 */
export interface ProtectedPathOptions {
  /** 绝对路径的会话工作区，用于锚定相对模式。 */
  workspaceRoot?: string
  /** 额外的受保护 glob 或字面量（`workspace.protectedPaths`）。 */
  extraPatterns?: string[]
  /** 额外的占位符取值。 */
  variables?: Record<string, string | number | boolean>
  /** `%USERPROFILE%` 的覆盖值。 */
  userProfile?: string
  /** `%DSH_HOME%` 的覆盖值。 */
  dshHome?: string
}

/** 受保护路径的分类。 */
export type ProtectedPathCategory =
  | 'credentials'
  | 'dsh-home'
  | 'system'
  | 'repository-config'
  | 'custom'

/**
 * {@link isProtectedPath} 的结果。
 */
export interface ProtectedPathResult {
  /** 目标是否受保护。 */
  protected: boolean
  /** 命中的规则标签；未命中时为 `null`。 */
  matchedBy: string | null
  /** 命中的分类；未命中时为 `null`。 */
  category: ProtectedPathCategory | null
}

/**
 * 一条受保护路径规则：按组件与候选路径匹配的 glob。
 */
interface ProtectionRule {
  /** 规则所属分类。 */
  category: ProtectedPathCategory
  /** 展开后的 glob。 */
  pattern: string
  /** 作为 `matchedBy` 上报的稳定标签。 */
  display: string
}

/**
 * 内置保护规则每次调用解析一次所需的全部信息。
 */
interface ProtectionContext {
  environment: Record<string, string>
  userProfile: string
  dshHome: string
  /** 所有可信的 DSH 主目录（显式指定、环境变量、由用户目录推导）。 */
  dshHomes: string[]
  workspaceRoot: string
  variables: Record<string, string>
  systemRoot: string
  programFiles: string
  programFilesX86: string
  programData: string
}

/**
 * 由 `extraPatterns` 生成的自定义规则。
 */
interface CustomProtectionRule {
  /** 作为 `matchedBy` 上报的标签，即用户配置的原始模式。 */
  display: string
  /** 展开后的 glob。 */
  pattern: string
  /** 不含通配符时的字面路径；否则为 `null`。 */
  literal: string | null
}

/**
 * 把未知值收窄为字符串；不是字符串时返回 `''`。
 */
function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * 判断值是否是普通对象（而不是数组或 `null`）。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 统一 `/` 与 `\` 分隔符。输出路径一律使用 `\`。
 */
function toBackslashes(text: string): string {
  return text.replace(/\//g, SEPARATOR)
}

/**
 * 按分隔符拆分路径文本。
 */
function splitOnSeparators(text: string): string[] {
  return toBackslashes(text).split(SEPARATOR)
}

/**
 * 用 `\` 连接各部分，丢弃空部分。绝不规范化 `..`。
 */
function joinSegments(...parts: Array<string | null | undefined>): string {
  return parts.filter((part) => typeof part === 'string' && part !== '').join(SEPARATOR)
}

/**
 * 找出已统一反斜杠的路径中的设备命名空间前缀。
 */
function findDevicePrefix(text: string): string | null {
  for (const prefix of DEVICE_PREFIXES) {
    if (text.startsWith(prefix)) return prefix
  }
  return null
}

/**
 * 折叠 `.`、`..` 与空组件。
 *
 * `dropParentSegments` 为真表示根路径，`..` 无法越过根；`keepLeading` 指定
 * 前导组件数量，`..` 绝不能弹出这些组件（例如设备路径的盘符）。
 */
function collapseSegments(segments: string[], dropParentSegments: boolean, keepLeading = 0): string[] {
  const collapsed: string[] = []
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      const canPop = collapsed.length > keepLeading && collapsed[collapsed.length - 1] !== '..'
      if (canPop) collapsed.pop()
      else if (!dropParentSegments) collapsed.push('..')
      continue
    }
    collapsed.push(segment)
  }
  return collapsed
}

/**
 * 把一个路径值拆成前缀与原始组件。
 */
function parsePathShape(input: unknown): PathShape {
  const text = asString(input)
  if (text === '') {
    return { form: 'empty', prefix: '', segments: [], absolute: false, incomplete: false }
  }

  const slashed = toBackslashes(text)
  const device = findDevicePrefix(slashed)
  if (device !== null) {
    return {
      form: 'device',
      prefix: device,
      segments: splitOnSeparators(slashed.slice(device.length)),
      absolute: true,
      incomplete: false,
    }
  }

  if (slashed.startsWith('\\\\')) {
    const parts = splitOnSeparators(slashed.slice(2)).filter((part) => part !== '')
    const server = parts[0] ?? ''
    const share = parts[1] ?? ''
    let prefix = '\\\\'
    if (server !== '') prefix += server + (share === '' ? '' : SEPARATOR + share)
    return {
      form: 'unc',
      prefix,
      segments: parts.slice(2),
      absolute: true,
      incomplete: server === '' || share === '',
    }
  }

  const driveMatch = /^([A-Za-z]):/.exec(slashed)
  if (driveMatch !== null) {
    const drive = driveMatch[1]
    const rest = slashed.slice(2)
    const absolute = rest.startsWith(SEPARATOR)
    return {
      form: 'drive',
      prefix: `${drive}:`,
      segments: absolute ? splitOnSeparators(rest.slice(1)) : splitOnSeparators(rest),
      absolute,
      incomplete: false,
    }
  }

  if (slashed.startsWith(SEPARATOR)) {
    return {
      form: 'root-relative',
      prefix: SEPARATOR,
      segments: splitOnSeparators(slashed.slice(1)),
      absolute: false,
      incomplete: false,
    }
  }

  return {
    form: 'relative',
    prefix: '',
    segments: splitOnSeparators(slashed),
    absolute: false,
    incomplete: false,
  }
}

/**
 * 规范化一个 Windows 路径。
 *
 * 分隔符统一为 `\`，多余的分隔符与 `.`/`..` 组件会被折叠，带盘符的路径以绝对
 * 形式返回（`C:foo` 变成 `C:\foo`）。盘符大小写保留。相对路径按相对形式返回
 * （折叠后为空时返回 `.`），根相对形式（`\x`）保持不变。
 *
 * 本函数永不抛异常；非字符串输入返回 `''`。
 */
export function normalisePath(input: unknown): string {
  const shape = parsePathShape(input)

  if (shape.form === 'empty') return ''

  if (shape.form === 'device') {
    const keepLeading = shape.segments.length > 0 && /^[A-Za-z]:$/.test(shape.segments[0]) ? 1 : 0
    const body = collapseSegments(shape.segments, true, keepLeading).join(SEPARATOR)
    // 设备路径会在别处被拒绝；这里的规范化只是尽力而为。
    return body === '' ? shape.prefix : shape.prefix + body
  }

  if (shape.form === 'unc') {
    if (shape.prefix === '\\\\') return '\\\\'
    const body = collapseSegments(shape.segments, true).join(SEPARATOR)
    return body === '' ? shape.prefix : shape.prefix + SEPARATOR + body
  }

  if (shape.form === 'drive') {
    const body = collapseSegments(shape.segments, true).join(SEPARATOR)
    return shape.prefix + SEPARATOR + body
  }

  if (shape.form === 'root-relative') {
    const body = collapseSegments(shape.segments, true).join(SEPARATOR)
    return SEPARATOR + body
  }

  const body = collapseSegments(shape.segments, false).join(SEPARATOR)
  return body === '' ? '.' : body
}

/**
 * 该值是否是完全限定的 Windows 路径？
 *
 * 带盘符（`C:\x`、`C:/x`）、UNC（`\\server\share`）与设备命名空间路径都算绝对
 * 路径。盘符相对（`C:foo`）与根相对（`\x`）不算绝对路径。永不抛异常。
 */
export function isAbsolutePath(input: unknown): boolean {
  const text = asString(input)
  if (text === '') return false
  const slashed = toBackslashes(text)
  if (findDevicePrefix(slashed) !== null) return true
  if (/^[A-Za-z]:\\/.test(slashed)) return true
  if (slashed.startsWith('\\\\') && slashed.length > 2 && slashed[2] !== SEPARATOR) return true
  return false
}

/**
 * 按组件、忽略大小写的包含关系判断。
 *
 * 父路径包含在自身之内。`C:\a\b` 位于 `C:\a` 之内；`C:\ab` 不在其中。盘符以及
 * UNC 的 server/share 名称按忽略大小写比较。缺失或不可用的输入返回 `false`；
 * 永不抛异常。
 */
export function isWithin(parent: unknown, child: unknown): boolean {
  const parentPath = normalisePath(parent)
  const childPath = normalisePath(child)
  if (parentPath === '' || childPath === '') return false

  const parentKey = parentPath.toLowerCase()
  const childKey = childPath.toLowerCase()
  if (parentKey === childKey) return true

  // 根路径（`C:\`、`\`）没有可去掉的尾部组件；其余路径按 父路径 + `\` + 余下
  // 部分 比较，从而尊重组件边界。
  if (parentKey.endsWith(SEPARATOR)) return childKey.startsWith(parentKey)
  return childKey.startsWith(parentKey + SEPARATOR)
}

/**
 * 在路径主体中查找 ADS 流分隔符，忽略盘符的冒号。
 */
function findStreamName(input: string): string | null {
  const slashed = toBackslashes(input)
  if (findDevicePrefix(slashed) !== null) return null
  let body = slashed
  if (/^[A-Za-z]:/.test(body)) body = body.slice(2)
  for (const segment of body.split(SEPARATOR)) {
    if (segment.includes(':')) return segment
  }
  return null
}

/**
 * 查找 Win32 会静默裁剪的第一个路径组件（末尾的 `.` 或空格），也就是经典的
 * “伪装受保护文件”手法。
 */
function findTrailingTrimComponent(input: string): string | null {
  for (const segment of toBackslashes(input).split(SEPARATOR)) {
    if (segment === '' || segment === '.' || segment === '..') continue
    if (segment.endsWith('.') || segment.endsWith(' ')) return segment
  }
  return null
}

/**
 * 描述一个路径值的形态，以及它是否必须被拒绝。
 *
 * `kind` 给出形态分类。设备命名空间路径、备用数据流、非法字符、末尾点/空格
 * 组件以及格式错误的 UNC 前缀会让 `rejected` 为真，并带上稳定的 `reason`。
 * 普通的相对路径与盘符相对路径只做分类、不被拒绝；如何处理它们是调用方的事
 * （`resolveTarget` 会拒绝盘符相对路径）。
 *
 * `options` 预留给将来的严格度开关，目前未使用。
 */
export function describePath(input: unknown, options: Record<string, unknown> = {}): DescribePathResult {
  if (typeof input !== 'string') {
    return { input: '', absolute: false, kind: 'invalid', rejected: true, reason: 'not-a-string' }
  }
  if (input === '') {
    return { input: '', absolute: false, kind: 'empty', rejected: false, reason: null }
  }

  const slashed = toBackslashes(input)
  if (findDevicePrefix(slashed) !== null) {
    return { input, absolute: true, kind: 'device', rejected: true, reason: 'device-path' }
  }

  const shape = parsePathShape(input)
  const absolute = isAbsolutePath(input)
  if (shape.form === 'unc' && shape.incomplete) {
    return { input, absolute, kind: 'invalid', rejected: true, reason: 'incomplete-unc-prefix' }
  }

  const streamName = findStreamName(input)
  if (streamName !== null) {
    return { input, absolute, kind: 'ads', rejected: true, reason: 'alternate-data-stream' }
  }

  if (ILLEGAL_CHARACTERS.test(slashed)) {
    return { input, absolute, kind: 'invalid', rejected: true, reason: 'illegal-character' }
  }

  let kind: PathKind = 'relative'
  if (shape.form === 'unc') kind = 'unc'
  else if (shape.form === 'drive') kind = shape.absolute ? 'absolute' : 'drive-relative'

  if (findTrailingTrimComponent(input) !== null) {
    return { input, absolute, kind, rejected: true, reason: 'trailing-dot-or-space' }
  }

  return { input, absolute, kind, rejected: false, reason: null }
}

/**
 * 把工具提供的候选路径解析到会话工作区根目录之下。
 *
 * 相对候选路径会先相对根目录解析，再检查包含关系，因此越出工作区的 `..` 会被
 * 报告为 `outside-workspace`。盘符相对（`C:foo`）的候选路径会被拒绝，而不是靠
 * 猜测处理，因为它的含义取决于每个盘符各自的当前目录。{@link describePath}
 * 给出的拒绝原因会原样传递。永不抛异常。
 */
export function resolveTarget(workspaceRoot: unknown, candidate: unknown): ResolveTargetResult {
  const root = normalisePath(workspaceRoot)
  const description = describePath(candidate)
  const normalisedCandidate = normalisePath(candidate)

  if (description.kind === 'empty') {
    return { absolute: root, withinWorkspace: false, reason: 'empty-path' }
  }
  if (description.rejected) {
    return { absolute: normalisedCandidate, withinWorkspace: false, reason: description.reason }
  }
  if (root === '') {
    return { absolute: normalisedCandidate, withinWorkspace: false, reason: 'missing-workspace-root' }
  }
  if (!isAbsolutePath(root)) {
    return {
      absolute: normalisedCandidate,
      withinWorkspace: false,
      reason: 'workspace-root-not-absolute',
    }
  }
  if (description.kind === 'drive-relative') {
    return {
      absolute: normalisedCandidate,
      withinWorkspace: false,
      reason: 'drive-relative-path',
    }
  }

  let absolute = normalisedCandidate
  if (!description.absolute) {
    if (normalisedCandidate.startsWith(SEPARATOR)) {
      // 根相对路径：Win32 会按当前盘符的根目录解析它。
      const driveRoot = /^[A-Za-z]:\\/.exec(root)?.[0] ?? SEPARATOR
      absolute = normalisePath(driveRoot + normalisedCandidate.slice(1))
    } else {
      absolute = normalisePath(joinSegments(root, normalisedCandidate))
    }
  }

  const withinWorkspace = isWithin(root, absolute)
  return {
    absolute,
    withinWorkspace,
    reason: withinWorkspace ? null : 'outside-workspace',
  }
}

/**
 * 把 `variables` 中存在的名字对应的 `${NAME}` 占位符替换掉。
 *
 * 只替换严格的 `${NAME}` 形式；未知名字保持原样，取值不是字符串、数字或布尔值
 * 的也按未知处理。永不抛异常；非字符串文本返回 `''`。
 */
export function expandPlaceholders(text: unknown, variables: unknown): string {
  if (typeof text !== 'string') return ''
  if (text === '') return ''
  const values: Record<string, unknown> = isRecord(variables) ? variables : {}
  return text.replace(/\$\{([^}]*)\}/g, (match: string, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(values, name)) return match
    const value = values[name]
    if (typeof value === 'string') return value
    if (typeof value === 'number' || typeof value === 'boolean') return String(value)
    return match
  })
}

/**
 * 把一个 glob 段（`*`、`?`、字面字符）编译成判定函数。
 */
function compileGlobSegment(pattern: string): (segment: string) => boolean {
  if (!pattern.includes('*') && !pattern.includes('?')) {
    const literal = pattern.toLowerCase()
    return (segment: string) => segment.toLowerCase() === literal
  }
  let source = '^'
  for (const character of pattern) {
    if (character === '*') source += '.*'
    else if (character === '?') source += '.'
    else source += character.replace(REGEXP_SPECIALS, '\\$&')
  }
  source += '$'
  const expression = new RegExp(source, 'i')
  return (segment: string) => expression.test(segment)
}

/**
 * 把组件列表与支持 `**` 的 glob 组件列表进行匹配。
 */
function matchSegments(targetSegments: string[], patternSegments: string[]): boolean {
  const columns = patternSegments.length + 1
  const matchers = patternSegments.map(compileGlobSegment)

  // previous[j] 表示 target[0..i) 与 pattern[0..j) 是否匹配
  let previous: boolean[] = new Array<boolean>(columns).fill(false)
  previous[0] = true
  for (let j = 1; j < columns; j += 1) {
    previous[j] = patternSegments[j - 1] === '**' && previous[j - 1]
  }

  for (let i = 1; i <= targetSegments.length; i += 1) {
    const current: boolean[] = new Array<boolean>(columns).fill(false)
    for (let j = 1; j < columns; j += 1) {
      if (patternSegments[j - 1] === '**') {
        current[j] = current[j - 1] || previous[j]
      } else {
        current[j] = previous[j - 1] && matchers[j - 1](targetSegments[i - 1])
      }
    }
    previous = current
  }
  return previous[columns - 1]
}

/**
 * 用模式对路径做 glob 匹配。
 *
 * `*` 在单个组件内匹配，`**` 匹配任意数量（包括零个）的组件，`?` 在单个组件内
 * 只匹配一个字符。匹配忽略大小写且针对整串：相对模式只匹配相对目标，想匹配
 * 任意位置需要在前面加上 `**`。`/` 与 `\` 都可作为分隔符。永不抛异常。
 */
export function matchPattern(target: unknown, pattern: unknown): boolean {
  if (typeof target !== 'string' || typeof pattern !== 'string') return false
  const targetSegments = splitOnSeparators(target).filter((segment) => segment !== '')
  const patternSegments = splitOnSeparators(pattern).filter((segment) => segment !== '')
  if (targetSegments.length === 0 || patternSegments.length === 0) return false
  if (patternSegments.every((segment) => segment === '**')) return true
  return matchSegments(targetSegments, patternSegments)
}

/**
 * 取第一个非空白字符串；没有则返回兜底值。
 */
function firstNonBlank(candidates: Array<string | undefined | null>, fallback: string): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return fallback
}

/**
 * 读取一个对大小写宽容的环境变量值。
 */
function environmentValue(environment: Record<string, string>, names: string[]): string {
  return firstNonBlank(names.map((name) => environment[name]), '')
}

/**
 * 把 `process.env` 快照成纯字符串记录。
 */
function readEnvironment(): Record<string, string> {
  const environment: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (typeof value === 'string') environment[name] = value
  }
  return environment
}

/**
 * 规范化一组候选路径，丢弃空值与重复项。
 */
function uniquePaths(candidates: Array<string | undefined | null>): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const normalised = normalisePath(candidate)
    if (normalised === '') continue
    const key = normalised.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    paths.push(normalised)
  }
  return paths
}

/**
 * 根据选项解析出一次内置保护规则所需的上下文。
 */
function buildProtectionContext(options: ProtectedPathOptions): ProtectionContext {
  const environment = readEnvironment()
  const userProfile = firstNonBlank(
    [options.userProfile, environmentValue(environment, ['USERPROFILE', 'HOME']), homedir()],
    '',
  )
  // 保护每一个可能的 DSH 主目录：显式覆盖值、宿主运行时的环境变量，以及惯例上
  // 的 `${USERPROFILE}\.dsh`。把其中某一个当作“唯一”的主目录，可能让另一个
  // 失去保护。
  const dshHomes = uniquePaths([
    options.dshHome,
    environmentValue(environment, ['DSH_HOME']),
    joinSegments(userProfile, '.dsh'),
    joinSegments(homedir(), '.dsh'),
  ])
  const dshHome = dshHomes[0] ?? ''

  const variables: Record<string, string> = { ...environment }
  if (userProfile !== '') variables.USERPROFILE = userProfile
  if (dshHome !== '') variables.DSH_HOME = dshHome
  const workspaceRoot = normalisePath(options.workspaceRoot)
  if (workspaceRoot !== '') variables.WORKSPACE = workspaceRoot
  if (isRecord(options.variables)) {
    for (const [name, value] of Object.entries(options.variables)) {
      if (typeof value === 'string') variables[name] = value
      else if (typeof value === 'number' || typeof value === 'boolean') variables[name] = String(value)
    }
  }

  return {
    environment,
    userProfile,
    dshHome,
    dshHomes,
    workspaceRoot,
    variables,
    systemRoot: firstNonBlank(
      [environmentValue(environment, ['SystemRoot', 'SYSTEMROOT']), 'C:\\Windows'],
      'C:\\Windows',
    ),
    programFiles: firstNonBlank(
      [environmentValue(environment, ['ProgramFiles', 'PROGRAMFILES']), 'C:\\Program Files'],
      'C:\\Program Files',
    ),
    programFilesX86: firstNonBlank(
      [
        environmentValue(environment, ['ProgramFiles(x86)', 'PROGRAMFILES(X86)']),
        'C:\\Program Files (x86)',
      ],
      'C:\\Program Files (x86)',
    ),
    programData: firstNonBlank(
      [environmentValue(environment, ['ProgramData', 'PROGRAMDATA']), 'C:\\ProgramData'],
      'C:\\ProgramData',
    ),
  }
}

/**
 * 在相同 分类/模式 组合不存在时添加一条规则。
 */
function addRule(
  rules: ProtectionRule[],
  category: ProtectedPathCategory,
  pattern: string,
  display: string,
): void {
  const patternKey = pattern.toLowerCase()
  for (const existing of rules) {
    if (existing.category === category && existing.pattern.toLowerCase() === patternKey) return
  }
  rules.push({ category, pattern, display })
}

/**
 * 内置的受保护路径。
 *
 * 各分类及其意图：
 *
 *   `credentials`        `%USERPROFILE%` 下的用户机密材料，并且按组件在磁盘任意
 *                        位置匹配：`.ssh`、`.aws`、`.azure`、`.config\gcloud`、
 *                        `.gnupg`、`.git-credentials`、`.npmrc`、`.pypirc`、
 *                        `.netrc`、`.docker\config.json`、`.kube\config`
 *   `dsh-home`           DSH 主目录（配置、会话与凭据状态）
 *   `system`             `%SystemRoot%`、`%ProgramFiles%`、`%ProgramFiles(x86)%`、
 *                        `%ProgramData%`，以及环境变量与之不一致时使用的规范兜底值
 *                        `C:\Windows`、`C:\Program Files`、
 *                        `C:\Program Files (x86)`、`C:\ProgramData`
 *   `repository-config`  `.git/config` 与 `.git/hooks/**`
 *   `custom`             工作区配置里的 `extraPatterns`
 */
function builtInProtectionRules(context: ProtectionContext): ProtectionRule[] {
  const rules: ProtectionRule[] = []
  const profile = context.userProfile

  // 凭据目录：既匹配用户目录下的绝对路径，也按组件匹配，这样无论 `x` 是什么，
  // `x\.ssh\id_rsa` 都能被捕获。
  const credentialDirectories = ['.ssh', '.aws', '.azure', '.gnupg', joinSegments('.config', 'gcloud')]
  for (const relative of credentialDirectories) {
    const directory = joinSegments(profile, relative)
    addRule(rules, 'credentials', directory, '${USERPROFILE}' + SEPARATOR + relative)
    addRule(rules, 'credentials', directory + SEPARATOR + '**', '${USERPROFILE}' + SEPARATOR + relative + SEPARATOR + '**')
    addRule(rules, 'credentials', joinSegments('**', relative), joinSegments('**', relative))
    addRule(rules, 'credentials', joinSegments('**', relative, '**'), joinSegments('**', relative, '**'))
  }

  // 凭据文件：同样的两种形态。
  const credentialFiles = [
    '.git-credentials',
    '.npmrc',
    '.pypirc',
    '.netrc',
    joinSegments('.docker', 'config.json'),
    joinSegments('.kube', 'config'),
  ]
  for (const relative of credentialFiles) {
    const file = joinSegments(profile, relative)
    addRule(rules, 'credentials', file, '${USERPROFILE}' + SEPARATOR + relative)
    addRule(rules, 'credentials', joinSegments('**', relative), joinSegments('**', relative))
  }

  // DSH 主目录内部：配置、会话和凭据状态都存放在这里。
  // 每一个可能的主目录都被保护，而不只是占位符解析到的那一个。
  for (const home of context.dshHomes) {
    addRule(rules, 'dsh-home', home, '${DSH_HOME}')
    addRule(rules, 'dsh-home', home + SEPARATOR + '**', '${DSH_HOME}' + SEPARATOR + '**')
  }

  // 仓库配置与钩子可以执行任意代码。
  addRule(rules, 'repository-config', joinSegments('**', '.git', 'config'), '.git/config')
  addRule(rules, 'repository-config', joinSegments('**', '.git', 'hooks', '**'), '.git/hooks/**')

  // Windows 系统根目录：从环境变量解析并提供规范的兜底值，这样小写的
  // `%SystemRoot%` 取值也无法掩盖 `C:\Windows`。
  const systemRoots: Array<{ path: string; display: string }> = [
    { path: context.systemRoot, display: '%SystemRoot%' },
    { path: context.programFiles, display: '%ProgramFiles%' },
    { path: context.programFilesX86, display: '%ProgramFiles(x86)%' },
    { path: context.programData, display: '%ProgramData%' },
    { path: 'C:\\Windows', display: 'C:\\Windows' },
    { path: 'C:\\Program Files', display: 'C:\\Program Files' },
    { path: 'C:\\Program Files (x86)', display: 'C:\\Program Files (x86)' },
    { path: 'C:\\ProgramData', display: 'C:\\ProgramData' },
  ]
  for (const root of systemRoots) {
    const path = normalisePath(root.path)
    if (path === '') continue
    addRule(rules, 'system', path, root.display)
    addRule(rules, 'system', path + SEPARATOR + '**', root.display + SEPARATOR + '**')
  }

  return rules
}

/**
 * 把目标规范化成保护规则要匹配的几种形态。
 */
function protectionCandidates(target: string, context: ProtectionContext): string[] {
  const candidates: string[] = []
  const normalised = normalisePath(target)
  if (normalised === '') return candidates
  candidates.push(normalised)
  addPhysicalCandidate(candidates, normalised)
  if (isAbsolutePath(normalised)) return candidates

  // 如果知道工作区，相对目标还同时有一种绝对路径解读。
  if (context.workspaceRoot !== '' && isAbsolutePath(context.workspaceRoot)) {
    const absolute = normalisePath(joinSegments(context.workspaceRoot, normalised))
    if (absolute.toLowerCase() !== normalised.toLowerCase()) {
      candidates.push(absolute)
      addPhysicalCandidate(candidates, absolute)
    }
  }
  return candidates
}

/** 为一个绝对候选追加解析链接后的物理候选；失败时静默跳过。 */
function addPhysicalCandidate(candidates: string[], candidate: string): void {
  try {
    if (!isAbsolutePath(candidate)) return
    const physical = physicalPathSync(candidate).physical
    if (physical === '') return
    const key = physical.toLowerCase()
    if (candidates.some((entry) => entry.toLowerCase() === key)) return
    candidates.push(physical)
  } catch {
    // 物理路径只是额外的拒绝依据；解析失败时继续用词法候选。
  }
}

/**
 * 由 `extraPatterns` 生成自定义规则。
 *
 * 模式会先展开占位符。相对模式还会锚定到工作区根目录，因此无论调用方传入的是
 * 绝对目标还是相对目标，`secrets/**` 的含义都相同。不含通配符的模式还会保护其
 * 下的所有内容（即字面的目录路径）。
 */
function customProtectionRules(
  options: ProtectedPathOptions,
  context: ProtectionContext,
): CustomProtectionRule[] {
  const rules: CustomProtectionRule[] = []
  if (!Array.isArray(options.extraPatterns)) return rules

  for (const entry of options.extraPatterns) {
    if (typeof entry !== 'string' || entry.trim() === '') continue
    const expanded = expandPlaceholders(entry.trim(), context.variables)
    if (expanded === '') continue

    const patterns: string[] = [expanded]
    if (!isAbsolutePath(expanded) && context.workspaceRoot !== '' && isAbsolutePath(context.workspaceRoot)) {
      patterns.push(joinSegments(context.workspaceRoot, expanded))
    }
    for (const pattern of patterns) {
      const hasWildcard = pattern.includes('*') || pattern.includes('?')
      rules.push({
        display: entry,
        pattern,
        literal: hasWildcard ? null : normalisePath(pattern),
      })
    }
  }
  return rules
}

/**
 * 用一条自定义规则测试候选路径。
 */
function customRuleMatches(rule: CustomProtectionRule, candidates: string[]): boolean {
  for (const candidate of candidates) {
    if (matchPattern(candidate, rule.pattern)) return true
    if (rule.literal !== null && rule.literal !== '' && isWithin(rule.literal, candidate)) return true
  }
  return false
}

/**
 * 目标是受保护路径吗？
 *
 * 受保护分类见 {@link builtInProtectionRules}：用户凭据、DSH 主目录、Windows
 * 系统根目录与仓库配置，外加配置提供的 `extraPatterns`。受保护的目录按组件
 * 匹配，因此 `x\.ssh\id_rsa` 受保护，而仅仅名为 `notes.ssh.txt` 的文件不受保护。
 * 永不抛异常。
 */
export function isProtectedPath(
  target: unknown,
  options: ProtectedPathOptions | null = {},
): ProtectedPathResult {
  const noMatch: ProtectedPathResult = { protected: false, matchedBy: null, category: null }
  if (typeof target !== 'string' || target === '') return noMatch

  const settings: ProtectedPathOptions = isRecord(options) ? options : {}
  const context = buildProtectionContext(settings)
  const candidates = protectionCandidates(target, context)
  if (candidates.length === 0) return noMatch

  for (const rule of builtInProtectionRules(context)) {
    for (const candidate of candidates) {
      if (matchPattern(candidate, rule.pattern)) {
        return { protected: true, matchedBy: rule.display, category: rule.category }
      }
    }
  }

  for (const rule of customProtectionRules(settings, context)) {
    if (customRuleMatches(rule, candidates)) {
      return { protected: true, matchedBy: rule.display, category: 'custom' }
    }
  }

  return noMatch
}

/**
 * 把 fs 错误视为“不存在”。
 */
function isMissingError(error: unknown): boolean {
  if (!isRecord(error)) return false
  return error.code === 'ENOENT' || error.code === 'ENOTDIR'
}

/**
 * 失败的 fs 调用对应的稳定错误码。
 */
function errorCode(error: unknown): string {
  if (isRecord(error) && typeof error.code === 'string' && error.code !== '') return error.code
  return 'unknown-error'
}

/**
 * 用 realpath 解析最长的已存在前缀，再把剩余尾部接回去。
 *
 * 这里特意使用 realpath：在 Windows 上它会解析 junction，而 `lstat` 会把
 * junction 报告为普通目录。
 */
async function resolveExistingPrefix(absolutePath: string): Promise<string> {
  let probe = absolutePath
  const tail: string[] = []
  for (;;) {
    try {
      const resolved = await realpath(probe)
      return tail.length === 0 ? resolved : normalisePath(joinSegments(resolved, ...tail))
    } catch (error) {
      if (!isMissingError(error)) throw error
      const parent = windowsPath.dirname(probe)
      if (parent === probe) throw error
      tail.unshift(windowsPath.basename(probe))
      probe = parent
    }
  }
}

/**
 * 判断目标条目属于哪种链接。
 *
 * Windows 的 junction 是一种重解析点，`lstat` 会把它报告为普通目录，因此通过
 * 比较“条目自身的 realpath”与“父目录 realpath 加上条目自身名字”来识别：普通
 * 目录两者一致，junction 则指向别处。卷挂载点一律按 junction 上报。
 */
async function classifyLinkKind(absolutePath: string, stats: Stats): Promise<LinkKind> {
  if (stats.isSymbolicLink()) return 'symlink'
  if (process.platform !== 'win32') return 'none'
  if (!stats.isDirectory()) return 'none'

  const parent = windowsPath.dirname(absolutePath)
  if (parent === absolutePath) return 'none'
  try {
    const resolved = await realpath(absolutePath)
    const parentResolved = await realpath(parent)
    const throughParent = normalisePath(joinSegments(parentResolved, windowsPath.basename(absolutePath)))
    return normalisePath(resolved).toLowerCase() === throughParent.toLowerCase() ? 'none' : 'junction'
  } catch {
    return 'unknown'
  }
}

/**
 * 把目标解析为物理（无链接）路径。
 *
 * 符号链接与 junction 通过最长已存在前缀的 `realpath` 解析，不存在的尾部会重新
 * 接回。返回 `{ physical, exists, linkKind, error }`，且永不拒绝：无法解析的路径
 * 会得到 `exists: false`、`linkKind: 'unknown'` 和一个错误码。
 *
 * `exists` 表示目标条目自身是否存在（悬空符号链接也算存在）；`physical` 表示它
 * 真正指向哪里。
 */
export async function physicalPath(target: unknown): Promise<PhysicalPathResult> {
  const original = asString(target)
  const normalised = normalisePath(target)
  if (normalised === '') {
    return { physical: '', exists: false, linkKind: 'unknown', error: 'empty-path' }
  }

  let stats: Stats | null = null
  try {
    stats = await lstat(normalised)
  } catch (error) {
    if (!isMissingError(error)) {
      return { physical: original, exists: false, linkKind: 'unknown', error: errorCode(error) }
    }
    stats = null
  }

  const linkKind: LinkKind = stats === null ? 'unknown' : await classifyLinkKind(normalised, stats)
  try {
    const physical = await resolveExistingPrefix(normalised)
    return { physical, exists: stats !== null, linkKind, error: null }
  } catch (error) {
    return { physical: original, exists: stats !== null, linkKind, error: errorCode(error) }
  }
}

/**
 * `physicalPath` 的同步版本。
 *
 * 决策链（规则引擎、路径安全检查）是同步的，无法等待 `realpath`；这里用
 * `realpathSync.native` 解析最长已存在前缀，从而把 junction / 符号链接纳入包含关系
 * 与受保护路径判断。它同样永不抛异常，未知输入只是得到错误码。
 */
export function physicalPathSync(target: unknown): PhysicalPathResult {
  const original = asString(target)
  const normalised = normalisePath(target)
  if (normalised === '') {
    return { physical: '', exists: false, linkKind: 'unknown', error: 'empty-path' }
  }

  let stats: Stats | null = null
  try {
    stats = lstatSync(normalised)
  } catch (error) {
    if (!isMissingError(error)) {
      return { physical: original, exists: false, linkKind: 'unknown', error: errorCode(error) }
    }
    stats = null
  }

  const linkKind: LinkKind = stats === null ? 'unknown' : classifyLinkKindSync(normalised, stats)
  try {
    return { physical: resolveExistingPrefixSync(normalised), exists: stats !== null, linkKind, error: null }
  } catch (error) {
    return { physical: original, exists: stats !== null, linkKind, error: errorCode(error) }
  }
}

/** `resolveExistingPrefix` 的同步版本。 */
function resolveExistingPrefixSync(absolutePath: string): string {
  let probe = absolutePath
  const tail: string[] = []
  for (;;) {
    try {
      const resolved = realpathSync.native(probe)
      return tail.length === 0 ? resolved : normalisePath(joinSegments(resolved, ...tail))
    } catch (error) {
      if (!isMissingError(error)) throw error
      const parent = windowsPath.dirname(probe)
      if (parent === probe) throw error
      tail.unshift(windowsPath.basename(probe))
      probe = parent
    }
  }
}

/** `classifyLinkKind` 的同步版本。 */
function classifyLinkKindSync(absolutePath: string, stats: Stats): LinkKind {
  if (stats.isSymbolicLink()) return 'symlink'
  if (process.platform !== 'win32') return 'none'
  if (!stats.isDirectory()) return 'none'

  const parent = windowsPath.dirname(absolutePath)
  if (parent === absolutePath) return 'none'
  try {
    const resolved = realpathSync.native(absolutePath)
    const parentResolved = realpathSync.native(parent)
    const throughParent = normalisePath(joinSegments(parentResolved, windowsPath.basename(absolutePath)))
    return normalisePath(resolved).toLowerCase() === throughParent.toLowerCase() ? 'none' : 'junction'
  } catch {
    return 'unknown'
  }
}
