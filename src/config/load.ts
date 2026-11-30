/**
 * 配置加载与分层解析（设计 §6.1）。
 *
 * 分层顺序，从最早到最晚：
 *   1. config/default.yaml                Bundle 默认值（受信任）
 *   2. config/<preset>.yaml               Bundle 预设（受信任）
 *   3. 插件行里的 `config`                部署补丁（受信任）
 *   4. ${DSH_HOME}/dev-policy/config.yaml 用户全局配置（受信任）
 *   5. ${WORKSPACE}/.dsh-dev-policy.yaml  项目配置（不受信任，只允许收紧）
 *
 * 除最后一层外，每一层都是部分文档，因此按 `partial: true` 逐层校验；合并后的结果按
 * 完整文档校验。校验失败的层会被丢弃，其影响的能力被禁用，并报告字段级诊断。加载过程
 * 是同步的，按工作区缓存并检查 mtime。
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'

import { applyProjectRestrictions, configRevisionOf, mergeConfigLayers } from './merge.js'
import { validateConfig } from './schema.js'
import { parseYaml } from './yaml.js'

const HERE = dirname(fileURLToPath(import.meta.url))

/**
 * 向上寻找随包的 `config/default.yaml`，返回包根目录。
 *
 * 编译后的文件位于 `dist/src/config/`，而随包配置在包根的 `config/`，两者相差
 * 三级；但同一个模块也可能从 `src/` 或测试目录被加载，因此按目录内容判断，
 * 而不是写死层数。
 */
function findBundleRoot(start: string): string {
  let current = start
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(join(current, 'config', 'default.yaml'))) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return resolvePath(start, '..', '..')
}

export const BUNDLE_ROOT = findBundleRoot(HERE)
export const BUNDLE_CONFIG_DIR = join(BUNDLE_ROOT, 'config')

/** 一条配置诊断。 */
export interface ConfigDiagnostic {
  path: string
  message: string
  layer: string
  source?: string | null
}

/** 一次分层加载的完整结果。 */
export interface LoadedPolicy {
  config: Record<string, any>
  layers: string[]
  errors: ConfigDiagnostic[]
  warnings: ConfigDiagnostic[]
  violations: Array<{ path: string; message: string }>
  preset: Record<string, any>
  revision: string
  degraded: boolean
}

/** `loadPolicyConfig` 的选项。 */
interface LoadPolicyOptions {
  workspaceRoot: string
  dshHome?: string
  userProfile?: string
  rowConfig?: Record<string, unknown>
  useCache?: boolean
}

/** 已完成路径解析、准备逐层读取的选项。 */
interface ResolveOptions {
  workspaceRoot: string
  dshHome: string
  userProfile: string
  rowConfig: Record<string, unknown>
  globalPath: string
  projectPath: string
}

/** 一层配置的读取结果。 */
interface LayerReadResult {
  data: Record<string, any> | null
  source: string
}

/** 一个受信任的配置层。 */
interface TrustedLayer {
  name: string
  data: Record<string, any>
  source: string
}

/** 分层加载缓存：工作区根 → 最近一次结果。 */
interface CacheEntry {
  stamp: string
  value: LoadedPolicy
}

/**
 * 合并层与 schema 校验返回的诊断形状。
 *
 * 字段与 `ConfigDiagnostic` 一致，只是把 `layer` / `source` 声明为可选；诊断在层与
 * 消费者之间传递时只做类型收窄，运行时对象原样保留。
 */
interface DiagnosticLike {
  path: string
  message: string
  layer?: string
  source?: string | null
}

const cache = new Map<string, CacheEntry>()
const CACHE_LIMIT = 32

/**
 * 为一个工作区加载当前生效的策略。
 */
export function loadPolicyConfig(options: LoadPolicyOptions): LoadedPolicy {
  const workspaceRoot = options.workspaceRoot ?? ''
  const dshHome = options.dshHome ?? ''
  const userProfile = options.userProfile ?? ''
  const rowConfig = (options.rowConfig ?? {}) as Record<string, unknown>

  const globalPath = dshHome ? join(dshHome, 'dev-policy', 'config.yaml') : ''
  const projectPath = workspaceRoot ? join(workspaceRoot, '.dsh-dev-policy.yaml') : ''

  const cacheKey = `${workspaceRoot}|${dshHome}|${userProfile}`
  const stamp = `${mtimeOf(globalPath)}|${mtimeOf(projectPath)}|${stableStringify(rowConfig)}`
  const cached = cache.get(cacheKey)
  if (options.useCache !== false && cached && cached.stamp === stamp) return cached.value

  const result = resolveLayers({ workspaceRoot, dshHome, userProfile, rowConfig, globalPath, projectPath })

  if (cache.size >= CACHE_LIMIT) cache.clear()
  cache.set(cacheKey, { stamp, value: result })
  return result
}

/**
 * 按分层顺序读取、校验并合并配置，返回完整结果。
 */
function resolveLayers(options: ResolveOptions): LoadedPolicy {
  const errors: ConfigDiagnostic[] = []
  const warnings: ConfigDiagnostic[] = []

  /**
   * 读取一层部分配置。
   */
  function readLayer(path: string, layer: string): LayerReadResult {
    if (!path || !existsSync(path)) return { data: null, source: path }
    try {
      const text = readFileSync(path, 'utf8')
      const parsed = parseYaml(text, { source: path })
      if (parsed === null) return { data: null, source: path }
      if (typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.push({ path: '(root)', message: '配置必须是映射', layer, source: path })
        return { data: null, source: path }
      }
      const validated = validateConfig(parsed, { layer, source: path, partial: true })
      const found = validated.errors ?? []
      if (found.length > 0) {
        pushDiagnostics(errors, found)
        return { data: null, source: path }
      }
      pushDiagnostics(warnings, validated.warnings)
      return { data: (validated.value ?? parsed) as Record<string, any>, source: path }
    } catch (error) {
      errors.push({ path: '(root)', message: messageOf(error), layer, source: path })
      return { data: null, source: path }
    }
  }

  const defaultPath = join(BUNDLE_CONFIG_DIR, 'default.yaml')
  const defaultLayer = readLayer(defaultPath, 'bundle-default')
  const globalLayer = readLayer(options.globalPath, 'global')
  const projectLayer = readLayer(options.projectPath, 'project')

  const defaultData = (defaultLayer.data ?? {}) as Record<string, any>
  const rowProfile = typeof options.rowConfig.profile === 'string' ? options.rowConfig.profile : undefined

  // 当前预设由命名它的最高受信任层决定，因此全局切换无需改动 Bundle 即可生效。
  const initialPreset = String(globalLayer.data?.profile ?? rowProfile ?? defaultData.profile ?? 'windows-dev')
  let presetPath = join(BUNDLE_CONFIG_DIR, `${initialPreset}.yaml`)
  let presetLayer = readLayer(presetPath, 'bundle-preset')

  const trustedLayers: TrustedLayer[] = []
  if (defaultLayer.data) trustedLayers.push({ name: 'bundle-default', data: defaultLayer.data, source: defaultPath })
  if (presetLayer.data) trustedLayers.push({ name: 'bundle-preset', data: presetLayer.data, source: presetPath })
  if (options.rowConfig && Object.keys(options.rowConfig).length > 0) {
    const rowValidated = validateConfig(options.rowConfig, { layer: 'bundle-row', source: 'cordis.patch.yml', partial: true })
    const rowErrors = rowValidated.errors ?? []
    if (rowErrors.length > 0) pushDiagnostics(errors, rowErrors)
    else trustedLayers.push({ name: 'bundle-row', data: options.rowConfig, source: 'cordis.patch.yml' })
  }
  if (globalLayer.data) trustedLayers.push({ name: 'global', data: globalLayer.data, source: options.globalPath })

  let merged = mergeConfigLayers(trustedLayers)
  pushDiagnostics(errors, merged.errors)
  pushDiagnostics(warnings, merged.warnings)
  let value: Record<string, any> = (merged.value ?? {}) as Record<string, any>

  // 全局切换可能选中一个尚未加载的预设文件。
  if (value.profile && value.profile !== initialPreset) {
    presetPath = join(BUNDLE_CONFIG_DIR, `${value.profile}.yaml`)
    presetLayer = readLayer(presetPath, 'bundle-preset')
    const reload = trustedLayers.filter((layer) => layer.name !== 'bundle-preset')
    if (presetLayer.data) reload.splice(1, 0, { name: 'bundle-preset', data: presetLayer.data, source: presetPath })
    const reloaded = mergeConfigLayers(reload)
    pushDiagnostics(errors, reloaded.errors)
    value = reloaded.value ?? value
  }

  // 保存可信层的完整语义。项目 ask 规则本身不代表收紧（它可能遮住预设 deny），
  // 决策时还必须与这一基线取更严格的结果。
  const trustedPolicy = value
  // 项目层不受信任：只允许收紧。
  let violations: Array<{ path: string; message: string }> = []
  let projectAccepted = false
  if (projectLayer.data) {
    const restricted = applyProjectRestrictions(projectLayer.data, value)
    violations = restricted.violations ?? []
    pushDiagnostics(warnings, restricted.warnings)
    for (const violation of violations) {
      errors.push({
        path: violation.path,
        message: `项目配置不得放宽部署策略：${violation.message}`,
        layer: 'project',
        source: options.projectPath,
      })
    }
    if (violations.length === 0 && restricted.value) {
      const withProject = mergeConfigLayers([
        ...trustedLayers,
        { name: 'project', data: restricted.value, source: options.projectPath },
      ])
      pushDiagnostics(errors, withProject.errors)
      value = withProject.value ?? value
      projectAccepted = true
    }
  }

  // 合并结果现在必须是一份完整、合法的文档。
  const complete = validateConfig(value, { layer: 'merged', source: '合并后的配置' })
  const completeErrors = complete.errors ?? []
  if (completeErrors.length > 0) {
    pushDiagnostics(errors, completeErrors)
  }
  pushDiagnostics(warnings, complete.warnings)

  const preset = value.profile ?? initialPreset
  const revision = configRevisionOf(projectAccepted ? { value, trustedPolicy } : value)
  const degraded = errors.length > 0

  const layers: string[] = trustedLayers.map((layer) => layer.name)
  if (projectAccepted) layers.push('project')

  const config: Record<string, any> = {
    ...value,
    ...(projectAccepted ? { trustedPolicy } : {}),
    profile: preset,
    revision,
    dshHome: options.dshHome,
    userProfile: options.userProfile,
    workspaceRoot: options.workspaceRoot,
    degraded,
    errors,
    warnings,
    layers,
    sourcePaths: {
      global: options.globalPath,
      project: options.projectPath,
      preset: presetPath,
    },
  }

  return {
    config,
    layers,
    errors,
    warnings,
    violations,
    preset: value.profiles?.[preset] ?? {},
    revision,
    degraded,
  }
}

/**
 * 把一组诊断追加到目标数组。
 *
 * 合并层与 schema 校验返回的诊断字段与 `ConfigDiagnostic` 一致，这里只做类型层面的
 * 收窄，运行时对象不变。
 */
function pushDiagnostics(target: ConfigDiagnostic[], entries: readonly DiagnosticLike[] | undefined): void {
  if (!entries) return
  for (const entry of entries) target.push(entry as ConfigDiagnostic)
}

/**
 * 文件的 mtime（毫秒）；文件不存在时返回 0。
 */
function mtimeOf(path: string): number {
  if (!path) return 0
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}

/**
 * 序列化用于缓存戳记的值；不可序列化时退回空字符串。
 */
function stableStringify(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}) as string
  } catch {
    return ''
  }
}

/**
 * 取出错误消息文本。
 */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * 清空所有工作区的缓存。
 */
export function clearConfigCache(): void {
  cache.clear()
}
