/**
 * 设置页面的 Host 半侧 HTTP 接口（契约见 `docs/settings-contract.md`）。
 *
 * 浏览器半侧只通过一条前缀路由与本模块通信：
 *
 *   `GET  {ROUTE}/state`     读出生效配置、是否接管、可写性与诊断
 *   `POST {ROUTE}/settings`  把设置页上的改动写回本插件行的 `config`
 *
 * 设计约束：
 *
 *   - 路由注册在本插件 fiber 的 `ctx.effect` 里，随插件卸载自动摘除；没有组合出
 *     `webServer` 的部署只是没有设置界面，不影响策略本身的可用性
 *   - 读状态与会话无关：设置页描述的是「这个部署」，默认工作区取 `process.cwd()`
 *   - 写入走宿主自己的 `configEditor.edit`，校验、文件锁与失败回滚都由宿主负责；
 *     没有 `configEditor`（或不是由 Profile 行启动）时如实报告「不可写」
 *   - 所有面向用户的字符串都是中文；任何失败都返回 `{ ok: false, error }`，处理器
 *     本身绝不把异常抛给宿主
 *
 * 本模块只使用 Node 内置模块与插件内部模块，不引入新的第三方依赖。
 *
 * @module api/settings-routes
 */

import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'

import { parseYaml } from '../config/yaml.js'
import { DEFAULT_PRESET, POLICY_PRESET_KEY, PRESETS } from '../core/contracts.js'
import { resolveWorkspaceDirs } from '../environment/dirs.js'
import {
  REVIEWABLE_OPERATIONS,
  REVIEW_MODES,
  REVIEW_TIMEOUT_MAX_MS,
  REVIEW_TIMEOUT_MIN_MS,
} from '../review/contracts.js'
import { isReviewConfigured, readReviewConfig } from '../review/eligibility.js'

/** 设置页面的路由前缀；Host 与浏览器半侧必须使用同一个值。 */
export const SETTINGS_ROUTE_PREFIX = '/dsh-dev-policy-7342'

/** `POST /settings` 读取请求体时的上限：64 KiB。 */
const MAX_REQUEST_BYTES = 64 * 1024

/* ------------------------------------------------------------------ */
/* 对外形状                                                            */
/* ------------------------------------------------------------------ */

/**
 * 注册设置接口所需的依赖。
 *
 * 每一项都来自插件入口 `apply()` 的装配现场；`ctx` 与 `runtime` 是宿主与动态边界，
 * 因此保持 `any`，不在这里复刻一份会与宿主一起漂移的类型。
 */
export interface SettingsRouteDeps {
  /** Cordis 上下文（取 `webServer` / `configEditor` / `agents` / `permissionPresets`）。 */
  ctx: any
  /** `core/runtime.ts` 里 `createRuntime` 的返回值。 */
  runtime: any
  /** 插件版本号，直接回显给设置页。 */
  version: string
  /** 插件日志器：`warn` 必有，`info` 可选。 */
  logger: {
    warn: (...args: any[]) => void
    info?: (...args: any[]) => void
  }
}

/** 日志器的局部别名，避免在内部函数签名里重复书写。 */
type SettingsLogger = SettingsRouteDeps['logger']

/** 设置页 `directories` 字段的形状（契约里固定的五个目录）。 */
interface SettingsDirectories {
  build: string
  cache: string
  temp: string
  config: string
  venv: string
}

/** 一条配置诊断；只保留设置页会展示的两个字段。 */
interface SettingsConfigError {
  /** 点分隔的配置键路径。 */
  path: string
  /** 面向用户的问题描述。 */
  message: string
}

/** `policy.shellTools` 的取值。 */
type ShellToolsMode = 'ask' | 'restrict'

/** `GET /state` 的响应体；键序与契约表一致。 */
interface SettingsState {
  ok: true
  version: string
  /** 设置页用于目录解析与诊断的工作区（优先取活跃会话）。 */
  workspaceRoot: string
  policyActive: boolean
  profile: string
  profiles: string[]
  shellTools: ShellToolsMode
  trustedRoots: string[]
  /** 当前会话工作区是否隐式受信任。 */
  trustCurrentWorkspace: boolean
  /** 额外的受保护路径（只增加保护）。 */
  protectedPaths: string[]
  auditEnabled: boolean
  /** 审计保留天数。 */
  auditRetentionDays: number
  /** 单个审计文件在轮转前的最大字节数。 */
  auditMaxFileBytes: number
  /** 当前预设的 dev_exec 默认超时（毫秒）。 */
  profileTimeoutMs: number
  /** 实际生效的单次命令硬上限（预设上限与部署上限中较小者）。 */
  maxTimeoutMs: number
  /** 当前预设是否优先离线处理依赖。 */
  preferOfflineDependencies: boolean
  auditDirectory: string
  writable: boolean
  overridden: string[]
  errors: SettingsConfigError[]
  directories: SettingsDirectories
  /** 五个目录的原始配置文本（可能包含 `${WORKSPACE}` 等变量）。 */
  pathTemplates: SettingsDirectories
  rules: number
  layers: string[]
  configPath: string
  /** AI 复核的只读状态与统计。 */
  review: SettingsReviewState
}

/** `buildSettingsState` 的选项。 */
export interface SettingsStateOptions {
  /**
   * 刚写入本插件行的配置。
   *
   * 保存会触发宿主重新挂载插件；旧运行时的 `rowConfig` 不会随写入更新，因此按
   * 默认可写路径重算状态会得到保存前的值。传入这份新配置后，状态改用
   * `runtime.configForRow()` 重新加载，保存响应才能如实展示写入后的生效值。
   */
  rowConfig?: Record<string, any>
}

/** 设置页展示的 AI 复核状态。 */
interface SettingsReviewState {
  /** 是否在配置里启用。 */
  enabled: boolean
  /** 待审请求的处理方式。 */
  mode: string
  /** 是否具备生效条件（启用 + approve-for-me + provider/model + Provider 可用）。 */
  configured: boolean
  /** 复核 Provider。 */
  provider: string
  /** 复核模型。 */
  model: string
  /** 单次推理超时（毫秒）。 */
  timeoutMs: number
  /** 允许委托复核的操作。 */
  operations: string[]
  /** 模型拒绝后的处置。 */
  onDeny: string
  /** 首批可复核动作的展示名。 */
  reviewableActions: string[]
  /** 固定提示词版本。 */
  promptVersion: string
  /** 在册的待审请求数。 */
  pending: number
  /** 最近一次资格未通过的原因。 */
  lastSkip: { reason: string; at: string } | null
  /** 复核计数。 */
  stats: {
    reviews: number
    approved: number
    denied: number
    human: number
    failures: number
    reused: number
    consecutiveDenials: number
    budgetExhausted: boolean
  }
}

/* ------------------------------------------------------------------ */
/* 内部形状                                                            */
/* ------------------------------------------------------------------ */

/** 读取请求体的结果。 */
interface BodyReadResult {
  /** 是否读到了完整请求体。 */
  ok: boolean
  /** 是否因为超过上限而提前放弃读取。 */
  tooLarge: boolean
  /** 按 UTF-8 解码后的请求体文本。 */
  text: string
}

/** 一条「可能被 `${DSH_HOME}/dev-policy/config.yaml` 覆盖」的设置页字段。 */
interface OverrideProbe {
  /** 设置页使用的字段名。 */
  field: string
  /** 在全局配置文件里的键路径。 */
  path: readonly string[]
}

/** 一次分层加载结果的局部视图。 */
interface EffectiveConfigView {
  /** 合并后的生效配置；加载失败时为空映射。 */
  config: Record<string, any>
  /** 实际参与合并的层名。 */
  layers: string[]
  /** 配置加载器报告的字段级诊断。 */
  errors: SettingsConfigError[]
}

/**
 * 全局配置文件可能覆盖的设置页字段，以及它们在配置文件里的键路径。
 *
 * `shellTools` 不在这里：设置页按预设保存到 `profiles.<preset>.shellTools`，而运行时
 * 也优先读取预设级字段；全局层的 `policy.shellTools` 只是预设缺失时的兜底，不会覆盖
 * 页面写入的预设级值。它的覆盖检查在 {@link readOverriddenFields} 里按当前预设做。
 */
const OVERRIDE_PROBES: readonly OverrideProbe[] = [
  { field: 'profile', path: ['profile'] },
  { field: 'trustedRoots', path: ['workspace', 'trustedRoots'] },
  { field: 'trustCurrentWorkspace', path: ['workspace', 'trustCurrentWorkspace'] },
  { field: 'protectedPaths', path: ['workspace', 'protectedPaths'] },
  { field: 'auditEnabled', path: ['audit', 'enabled'] },
  { field: 'auditRetentionDays', path: ['audit', 'retentionDays'] },
  { field: 'auditMaxFileBytes', path: ['audit', 'maxFileBytes'] },
  { field: 'reviewEnabled', path: ['review', 'enabled'] },
  { field: 'reviewMode', path: ['review', 'mode'] },
  { field: 'reviewProvider', path: ['review', 'provider'] },
  { field: 'reviewModel', path: ['review', 'model'] },
  { field: 'reviewTimeoutMs', path: ['review', 'timeoutMs'] },
  { field: 'reviewOperations', path: ['review', 'operations'] },
  { field: 'reviewOnDeny', path: ['review', 'onDeny'] },
]

/** 设置页数值字段的边界；与 config/default.yaml 的默认值保持一致。 */
const AUDIT_RETENTION_MIN_DAYS = 1
const AUDIT_RETENTION_MAX_DAYS = 3650
const AUDIT_MAX_FILE_MIN_BYTES = 64 * 1024
const AUDIT_MAX_FILE_MAX_BYTES = 1024 * 1024 * 1024
const TIMEOUT_MIN_MS = 1_000
const TIMEOUT_MAX_MS = 86_400_000
const DEFAULT_AUDIT_RETENTION_DAYS = 30
const DEFAULT_AUDIT_MAX_FILE_BYTES = 4 * 1024 * 1024
const DEFAULT_PROFILE_TIMEOUT_MS = 120_000
const DEFAULT_MAX_TIMEOUT_MS = 600_000
/** 设置页一次提交的受保护路径上限。 */
const MAX_PROTECTED_PATHS = 200

/** 五个工作区目录在 `profiles.<preset>.paths` 下的键，以及设置页字段名。 */
const PATH_PROBES: ReadonlyArray<[string, string]> = Object.freeze([
  ['build', 'pathBuild'],
  ['cache', 'pathCache'],
  ['temp', 'pathTemp'],
  ['config', 'pathConfig'],
  ['venv', 'pathVenv'],
] as Array<[string, string]>)

/* ------------------------------------------------------------------ */
/* 路由注册                                                            */
/* ------------------------------------------------------------------ */

/**
 * 注册设置页面的前缀路由。
 *
 * 前缀与浏览器半侧共用 {@link SETTINGS_ROUTE_PREFIX}。注册动作包在 `ctx.effect` 里，
 * 因此插件卸载（或宿主重新挂载本插件）时路由会被自动摘除，不会在同一个 Host 进程里
 * 留下第二份注册。
 *
 * 没有组合出 `webServer`、或注册本身抛错（例如该前缀已被占用）时，只记一条警告并
 * 返回 `null`：设置界面消失，但插件的策略能力完全保留；调用方据此把状态如实报告为
 * “未注册”，而不是误报成功。
 *
 * @param deps 注册所需的宿主依赖
 * @returns 幂等的 disposer；注册失败时为 `null`
 */
export function registerSettingsRoutes(deps: SettingsRouteDeps): (() => void) | null {
  const webServer = getService(deps.ctx, 'webServer')
  if (webServer === undefined || typeof webServer.register !== 'function') {
    warnSafely(deps.logger, 'dsh-dev-policy: 未组合出 webServer，设置页面的 HTTP 接口保持不可用')
    return null
  }

  const handler = createSettingsHandler(deps)

  /** 真正把路由挂到宿主上；返回值是宿主的 disposer。 */
  const register = (): any => webServer.register({
    kind: 'prefix',
    path: SETTINGS_ROUTE_PREFIX,
    handler,
  })

  let dispose: any
  try {
    // 用 effect 把路由生命周期绑定到本插件 fiber 上：这里传的函数体返回宿主的 disposer。
    dispose = typeof deps.ctx?.effect === 'function'
      ? deps.ctx.effect(register, 'dsh-dev-policy: 设置接口')
      : register()
  } catch (error) {
    warnSafely(deps.logger, 'dsh-dev-policy: 设置接口注册失败：' + messageOf(error))
    return null
  }
  if (typeof dispose !== 'function') return null
  // `dispose` 来自宿主边界（`any`）：收窄成明确的函数类型，卸载时只调用一次。
  const release: () => void = dispose as () => void

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    try {
      release()
    } catch {
      // 卸载阶段重复释放或宿主已关闭都不应影响插件卸载，忽略即可。
    }
  }
}

/* ------------------------------------------------------------------ */
/* 状态快照                                                            */
/* ------------------------------------------------------------------ */

/**
 * 计算 `GET /state` 的响应体。
 *
 * 纯函数：只读宿主与磁盘，不修改任何状态，也不抛异常。设置页描述的是「这个部署」，
 * 但目录解析需要一个真实工作区：优先取当前已 materialize 会话的会话工作区，
 * 取不到时才退回 `process.cwd()`。
 *
 * `options.rowConfig` 只由保存路径使用：保存会触发插件重新挂载，当前运行时仍持有旧
 * 的行配置；传入刚写入的那一份后，状态改用 `runtime.configForRow()` 重新计算，避免
 * 「保存成功但页面显示旧值」。
 *
 * @param deps 注册所需的宿主依赖
 * @param options 保存响应专用的行配置覆盖
 * @returns 契约固定的响应体
 */
export function buildSettingsState(
  deps: SettingsRouteDeps,
  options: SettingsStateOptions = {},
): Record<string, any> {
  const workspaceRoot = resolveSettingsWorkspace(deps.ctx)
  const effective = readEffectiveConfig(deps.runtime, workspaceRoot, deps.logger, options.rowConfig)
  const config = effective.config
  const profile = typeof config.profile === 'string' && config.profile !== ''
    ? config.profile
    : DEFAULT_PRESET
  const profileConfig = readProfileConfig(config, profile)
  const dshHome = typeof config.dshHome === 'string' ? config.dshHome : ''
  const userProfile = typeof config.userProfile === 'string' ? config.userProfile : ''
  const directories = readDirectories(profileConfig, workspaceRoot, dshHome, userProfile, deps.logger)
  const configPath = resolveConfigPath(config, dshHome)
  const profileTimeoutMs = positiveIntegerOr(profileConfig.timeoutMs, DEFAULT_PROFILE_TIMEOUT_MS)
  const maxTimeoutMs = Math.min(
    positiveIntegerOr(profileConfig.maxTimeoutMs, DEFAULT_MAX_TIMEOUT_MS),
    positiveIntegerOr(isPlainObject(config.policy) ? config.policy.maxTimeoutMs : undefined, DEFAULT_MAX_TIMEOUT_MS),
  )
  const review = options.rowConfig === undefined
    ? readReviewState(deps.runtime, workspaceRoot)
    : readReviewState(deps.runtime, workspaceRoot, {
      config,
      providerAvailable: llmStreamAvailable(deps.ctx),
    })

  const state: Record<string, any> = {
    ok: true,
    version: typeof deps.version === 'string' ? deps.version : '',
    workspaceRoot,
    policyActive: detectPolicyActive(deps.ctx),
    profile,
    profiles: [...PRESETS],
    shellTools: readShellTools(profileConfig, config),
    trustedRoots: readTrustedRoots(config),
    trustCurrentWorkspace: !isPlainObject(config.workspace) || config.workspace.trustCurrentWorkspace !== false,
    protectedPaths: readProtectedPaths(config),
    auditEnabled: readAuditEnabled(config),
    auditRetentionDays: positiveIntegerOr(
      isPlainObject(config.audit) ? config.audit.retentionDays : undefined,
      DEFAULT_AUDIT_RETENTION_DAYS,
    ),
    auditMaxFileBytes: positiveIntegerOr(
      isPlainObject(config.audit) ? config.audit.maxFileBytes : undefined,
      DEFAULT_AUDIT_MAX_FILE_BYTES,
    ),
    profileTimeoutMs,
    maxTimeoutMs,
    preferOfflineDependencies: isPlainObject(profileConfig.behavior)
      && profileConfig.behavior.preferOfflineDependencies === true,
    auditDirectory: typeof deps.runtime?.auditDirectory === 'string' ? deps.runtime.auditDirectory : '',
    writable: detectWritable(deps.ctx),
    overridden: readOverriddenFields(configPath, deps.logger, profile),
    errors: options.rowConfig === undefined ? readConfigErrors(deps.runtime, workspaceRoot) : effective.errors,
    directories,
    pathTemplates: readPathTemplates(profileConfig, directories),
    rules: Array.isArray(config.rules) ? config.rules.length : 0,
    layers: effective.layers,
    configPath,
    review,
  } satisfies SettingsState
  return state
}

/* ------------------------------------------------------------------ */
/* 写请求                                                              */
/* ------------------------------------------------------------------ */

/**
 * 校验 `POST /settings` 的请求体。
 *
 * 纯函数：只识别契约里的键（`profile`、`shellTools`、`trustedRoots`、`protectedPaths`、
 * `auditEnabled`、`auditRetentionDays`、`auditMaxFileBytes`、`profileTimeoutMs`、
 * `preferOfflineDependencies`），允许部分提供，出现即校验，未出现的键不会被写进 patch；
 * 其它键一律忽略，因此不可能借助这个接口往配置里塞入任意字段。
 *
 * @param body `JSON.parse` 之后的请求体
 * @param options 跨字段比较所需的当前生效值（目前是单次命令硬上限）
 * @returns 合法时给出可直接合并的 patch，否则给出一句中文说明
 */
export function validateSettingsPatch(
  body: unknown,
  options: ValidateSettingsOptions = {},
): { ok: true; patch: Record<string, any> } | { ok: false; error: string } {
  if (!isPlainObject(body)) return { ok: false, error: '请求体必须是 JSON 对象' }
  const patch: Record<string, any> = {}

  if (body.profile !== undefined) {
    if (typeof body.profile !== 'string' || !PRESETS.includes(body.profile)) {
      return { ok: false, error: '预设必须是以下之一：' + PRESETS.join('、') }
    }
    patch.profile = body.profile
  }

  if (body.shellTools !== undefined) {
    if (body.shellTools !== 'ask' && body.shellTools !== 'restrict') {
      return { ok: false, error: '原始 shell 工具的处理方式必须是 ask 或 restrict' }
    }
    patch.shellTools = body.shellTools
  }

  if (body.trustedRoots !== undefined) {
    const roots = body.trustedRoots
    if (!Array.isArray(roots)) {
      return { ok: false, error: '受信任工作区必须是字符串数组' }
    }
    const cleaned: string[] = []
    for (const root of roots) {
      if (typeof root !== 'string' || root.trim() === '') {
        return { ok: false, error: '受信任工作区的每一项都必须是非空字符串' }
      }
      // 保存去掉首尾空白后的值：路径两端的空格几乎总是输入失误。
      cleaned.push(root.trim())
    }
    patch.trustedRoots = cleaned
  }

  if (body.trustCurrentWorkspace !== undefined) {
    if (typeof body.trustCurrentWorkspace !== 'boolean') {
      return { ok: false, error: '“信任当前工作区”必须是布尔值' }
    }
    patch.trustCurrentWorkspace = body.trustCurrentWorkspace
  }

  if (body.auditEnabled !== undefined) {
    if (typeof body.auditEnabled !== 'boolean') {
      return { ok: false, error: '审计开关必须是布尔值' }
    }
    patch.auditEnabled = body.auditEnabled
  }

  if (body.protectedPaths !== undefined) {
    const paths = readStringList(body.protectedPaths, '受保护路径', MAX_PROTECTED_PATHS)
    if (!paths.ok) return { ok: false, error: paths.error }
    patch.protectedPaths = paths.values
  }

  if (body.auditRetentionDays !== undefined) {
    const checked = checkIntegerRange(body.auditRetentionDays, '审计保留天数', AUDIT_RETENTION_MIN_DAYS, AUDIT_RETENTION_MAX_DAYS)
    if (!checked.ok) return { ok: false, error: checked.error }
    patch.auditRetentionDays = checked.value
  }

  if (body.auditMaxFileBytes !== undefined) {
    const checked = checkIntegerRange(body.auditMaxFileBytes, '审计文件上限', AUDIT_MAX_FILE_MIN_BYTES, AUDIT_MAX_FILE_MAX_BYTES)
    if (!checked.ok) return { ok: false, error: checked.error }
    patch.auditMaxFileBytes = checked.value
  }

  if (body.profileTimeoutMs !== undefined) {
    const checked = checkIntegerRange(body.profileTimeoutMs, 'dev_exec 默认超时', TIMEOUT_MIN_MS, TIMEOUT_MAX_MS)
    if (!checked.ok) return { ok: false, error: checked.error }
    const ceiling = typeof options.maxTimeoutMs === 'number' && Number.isInteger(options.maxTimeoutMs) && options.maxTimeoutMs > 0
      ? options.maxTimeoutMs
      : undefined
    if (ceiling !== undefined && checked.value > ceiling) {
      return { ok: false, error: `dev_exec 默认超时不得超过当前生效的硬上限 ${ceiling} 毫秒` }
    }
    patch.profileTimeoutMs = checked.value
  }

  if (body.preferOfflineDependencies !== undefined) {
    if (typeof body.preferOfflineDependencies !== 'boolean') {
      return { ok: false, error: '“依赖安装优先离线”必须是布尔值' }
    }
    patch.preferOfflineDependencies = body.preferOfflineDependencies
  }

  if (body.paths !== undefined) {
    const paths = validatePathTemplates(body.paths, options.pathContext)
    if (!paths.ok) return { ok: false, error: paths.error }
    patch.paths = paths.values
  }

  if (body.reviewEnabled !== undefined) {
    if (typeof body.reviewEnabled !== 'boolean') return { ok: false, error: 'AI 复核开关必须是布尔值' }
    patch.reviewEnabled = body.reviewEnabled
  }
  if (body.reviewMode !== undefined) {
    if (typeof body.reviewMode !== 'string' || !(REVIEW_MODES as readonly string[]).includes(body.reviewMode)) {
      return { ok: false, error: 'AI 复核模式必须是 ' + REVIEW_MODES.join(' 或 ') }
    }
    patch.reviewMode = body.reviewMode
  }
  if (body.reviewProvider !== undefined || body.reviewModel !== undefined) {
    for (const [key, label] of [['reviewProvider', '复核 Provider'], ['reviewModel', '复核模型']] as const) {
      if (body[key] === undefined) continue
      const value = body[key]
      if (typeof value !== 'string' || value.length > 120) {
        return { ok: false, error: `${label}必须是不超过 120 个字符的字符串` }
      }
      patch[key] = value.trim()
    }
  }
  if (body.reviewTimeoutMs !== undefined) {
    const checked = checkIntegerRange(body.reviewTimeoutMs, 'AI 复核超时', REVIEW_TIMEOUT_MIN_MS, REVIEW_TIMEOUT_MAX_MS)
    if (!checked.ok) return { ok: false, error: checked.error }
    patch.reviewTimeoutMs = checked.value
  }
  if (body.reviewOperations !== undefined) {
    const operations = readReviewOperations(body.reviewOperations)
    if (!operations.ok) return { ok: false, error: operations.error }
    patch.reviewOperations = operations.values
  }
  if (body.reviewOnDeny !== undefined) {
    if (body.reviewOnDeny !== 'reject' && body.reviewOnDeny !== 'ask-user') {
      return { ok: false, error: 'AI 拒绝处置必须是 reject 或 ask-user' }
    }
    patch.reviewOnDeny = body.reviewOnDeny
  }

  // 跨字段：启用自动复核必须有 Provider、模型和至少一个可复核操作。
  const effective = effectiveReview(body, options)
  if (effective.enabled === true && effective.mode === 'approve-for-me') {
    if (effective.provider === '' || effective.model === '') {
      return { ok: false, error: '启用 AI 复核前必须填写 Provider 与模型' }
    }
    if (effective.operations.length === 0) {
      return { ok: false, error: '启用 AI 复核前必须至少选择一个可复核操作' }
    }
  }

  return { ok: true, patch }
}

/** 校验 `paths`：五个目录都必须给出、非空，且解析后位于工作区内。 */
function validatePathTemplates(
  value: unknown,
  context: PathValidationContext | undefined,
): { ok: true; values: Record<string, string> } | { ok: false; error: string } {
  if (!isPlainObject(value)) return { ok: false, error: '工作区目录必须是映射' }
  const values: Record<string, string> = {}
  for (const [key] of PATH_PROBES) {
    const entry = value[key]
    if (typeof entry !== 'string' || entry.trim() === '') {
      return { ok: false, error: `工作区目录 ${key} 必须是非空字符串` }
    }
    values[key] = entry.trim()
  }
  if (context !== undefined) {
    try {
      const dirs = resolveWorkspaceDirs({ paths: values }, {
        workspaceRoot: context.workspaceRoot,
        variables: {
          WORKSPACE: context.workspaceRoot,
          DSH_HOME: context.dshHome,
          USERPROFILE: context.userProfile,
        },
      })
      if (dirs.outsideWorkspace.length > 0) {
        return { ok: false, error: `工作区目录必须位于会话工作区之内（${context.workspaceRoot}）：` + dirs.outsideWorkspace.join(', ') }
      }
    } catch (error) {
      return { ok: false, error: '工作区目录无法解析：' + messageOf(error) }
    }
  }
  return { ok: true, values }
}

/** 校验 `reviewOperations`：只能是固定可复核动作的子集。 */
function readReviewOperations(
  value: unknown,
): { ok: true; values: string[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) return { ok: false, error: '可复核操作必须是字符串数组' }
  const values: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || !(REVIEWABLE_OPERATIONS as readonly string[]).includes(entry)) {
      return { ok: false, error: `可复核操作只能是：${REVIEWABLE_OPERATIONS.join('、')}` }
    }
    if (!values.includes(entry)) values.push(entry)
  }
  return { ok: true, values }
}

/** 合并 patch 与当前生效值之后的复核配置，用于跨字段校验。 */
function effectiveReview(
  body: Record<string, any>,
  options: ValidateSettingsOptions,
): { enabled: boolean; mode: string; provider: string; model: string; operations: string[] } {
  const current = options.review ?? { enabled: false, mode: 'ask-user', provider: '', model: '', operations: [] }
  const operations = body.reviewOperations === undefined
    ? current.operations
    : (Array.isArray(body.reviewOperations) ? body.reviewOperations : [])
  return {
    enabled: typeof body.reviewEnabled === 'boolean' ? body.reviewEnabled : current.enabled,
    mode: typeof body.reviewMode === 'string' ? body.reviewMode : current.mode,
    provider: typeof body.reviewProvider === 'string' ? body.reviewProvider.trim() : current.provider,
    model: typeof body.reviewModel === 'string' ? body.reviewModel.trim() : current.model,
    operations,
  }
}

/** `validateSettingsPatch` 的上下文：用于跨字段比较的当前生效值。 */
interface ValidateSettingsOptions {
  /** 当前生效的单次命令硬上限（毫秒）。 */
  maxTimeoutMs?: number
  /** 解析工作区目录所需的环境事实；缺省时跳过「必须在工作区内」校验。 */
  pathContext?: PathValidationContext
  /** 当前生效的复核配置。 */
  review?: {
    enabled: boolean
    mode: string
    provider: string
    model: string
    operations: string[]
  }
}

/** 解析工作区目录所需的环境事实。 */
interface PathValidationContext {
  workspaceRoot: string
  dshHome: string
  userProfile: string
}

/** 读取一个字符串数组；允许空数组，但每一项都必须是非空字符串。 */
function readStringList(
  value: unknown,
  label: string,
  maxEntries: number,
): { ok: true; values: string[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) return { ok: false, error: `${label}必须是字符串数组` }
  if (value.length > maxEntries) return { ok: false, error: `${label}最多 ${maxEntries} 项` }
  const values: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      return { ok: false, error: `${label}的每一项都必须是非空字符串` }
    }
    // 保存去掉首尾空白后的值：路径两端的空格几乎总是输入失误。
    values.push(entry.trim())
  }
  return { ok: true, values }
}

/** 检查一个整数是否落在闭区间内。 */
function checkIntegerRange(
  value: unknown,
  label: string,
  min: number,
  max: number,
): { ok: true; value: number } | { ok: false; error: string } {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return { ok: false, error: `${label}必须是整数` }
  }
  if (value < min || value > max) {
    return { ok: false, error: `${label}必须在 ${min} 到 ${max} 之间` }
  }
  return { ok: true, value }
}

/**
 * 把 patch 合并进插件行的 `config`。
 *
 * 只覆盖 patch 里出现的键，其余小节与键原样保留；嵌套小节先浅拷贝再写入叶子，因此
 * 不会修改入参，也不会丢掉同一小节里的其它字段。`shellTools`、`profileTimeoutMs`、
 * `preferOfflineDependencies` 与 `paths` 按预设写到 `profiles.<activeProfile>`：同一次
 * 保存里改了预设时，调用方必须把**新预设**传进来。
 *
 * @param rowConfig 当前插件行的 `config`
 * @param patch 已经通过 {@link validateSettingsPatch} 的改动
 * @param activeProfile 当前（或本次保存后）生效的预设 id
 * @returns 合并后的新配置
 */
export function applySettingsPatch(
  rowConfig: Record<string, any>,
  patch: Record<string, any>,
  activeProfile = '',
): Record<string, any> {
  let next: Record<string, any> = isPlainObject(rowConfig) ? { ...rowConfig } : {}
  if (!isPlainObject(patch)) return next
  const profile = typeof patch.profile === 'string' && patch.profile !== '' ? patch.profile : activeProfile

  if (patch.profile !== undefined) {
    next.profile = patch.profile
  }
  if (patch.shellTools !== undefined) {
    // 运行时的读取顺序是 `profiles.<preset>.shellTools` 优先、`policy.shellTools` 兜底；
    // 设置页写入预设级字段，否则内置预设里的同名字段会一直遮住页面上的改动。
    next = profile !== ''
      ? withNestedValue(next, ['profiles', profile, 'shellTools'], patch.shellTools)
      : withNestedValue(next, ['policy', 'shellTools'], patch.shellTools)
  }
  if (patch.trustedRoots !== undefined) {
    const roots = Array.isArray(patch.trustedRoots) ? [...patch.trustedRoots] : patch.trustedRoots
    next = withNestedValue(next, ['workspace', 'trustedRoots'], roots)
  }
  if (patch.trustCurrentWorkspace !== undefined) {
    next = withNestedValue(next, ['workspace', 'trustCurrentWorkspace'], patch.trustCurrentWorkspace)
  }
  if (patch.protectedPaths !== undefined) {
    const paths = Array.isArray(patch.protectedPaths) ? [...patch.protectedPaths] : patch.protectedPaths
    next = withNestedValue(next, ['workspace', 'protectedPaths'], paths)
  }
  if (patch.auditEnabled !== undefined) {
    next = withNestedValue(next, ['audit', 'enabled'], patch.auditEnabled)
  }
  if (patch.auditRetentionDays !== undefined) {
    next = withNestedValue(next, ['audit', 'retentionDays'], patch.auditRetentionDays)
  }
  if (patch.auditMaxFileBytes !== undefined) {
    next = withNestedValue(next, ['audit', 'maxFileBytes'], patch.auditMaxFileBytes)
  }
  if (patch.profileTimeoutMs !== undefined && profile !== '') {
    next = withNestedValue(next, ['profiles', profile, 'timeoutMs'], patch.profileTimeoutMs)
  }
  if (patch.preferOfflineDependencies !== undefined && profile !== '') {
    next = withNestedValue(next, ['profiles', profile, 'behavior', 'preferOfflineDependencies'], patch.preferOfflineDependencies)
  }
  if (patch.paths !== undefined && profile !== '' && isPlainObject(patch.paths)) {
    for (const [key] of PATH_PROBES) {
      if (typeof patch.paths[key] === 'string') {
        next = withNestedValue(next, ['profiles', profile, 'paths', key], patch.paths[key])
      }
    }
  }
  if (patch.reviewEnabled !== undefined) next = withNestedValue(next, ['review', 'enabled'], patch.reviewEnabled)
  if (patch.reviewMode !== undefined) next = withNestedValue(next, ['review', 'mode'], patch.reviewMode)
  if (patch.reviewProvider !== undefined) next = withNestedValue(next, ['review', 'provider'], patch.reviewProvider)
  if (patch.reviewModel !== undefined) next = withNestedValue(next, ['review', 'model'], patch.reviewModel)
  if (patch.reviewTimeoutMs !== undefined) next = withNestedValue(next, ['review', 'timeoutMs'], patch.reviewTimeoutMs)
  if (patch.reviewOperations !== undefined) {
    const operations = Array.isArray(patch.reviewOperations) ? [...patch.reviewOperations] : []
    next = withNestedValue(next, ['review', 'operations'], operations)
  }
  if (patch.reviewOnDeny !== undefined) {
    next = withNestedValue(next, ['review', 'onDeny'], patch.reviewOnDeny)
  }
  return next
}

/**
 * 沿键路径深写一个值，返回新对象；每一层都会浅拷贝，入参不会被修改。
 */
function withNestedValue(root: Record<string, any>, path: readonly string[], value: unknown): Record<string, any> {
  const next: Record<string, any> = { ...root }
  let cursor = next
  for (let index = 0; index < path.length - 1; index += 1) {
    const key = path[index]
    const existing = cursor[key]
    const copy: Record<string, any> = isPlainObject(existing) ? { ...existing } : {}
    cursor[key] = copy
    cursor = copy
  }
  cursor[path[path.length - 1]] = Array.isArray(value) ? [...value] : value
  return next
}

/* ------------------------------------------------------------------ */
/* 模型目录（AI 复核的 Provider / 模型下拉）                            */
/* ------------------------------------------------------------------ */

/** 模型目录里一个 Provider 的条目。 */
interface ModelCatalogProvider {
  id: string
  name: string
  models: Array<{ id: string; name: string }>
  error: string | null
}

/** `buildModelCatalog` 的选项；`timeoutMs` 用于保护可能访问网络的适配器。 */
export interface ModelCatalogOptions {
  timeoutMs?: number
}

/**
 * 读当前 DSH 配置的模型列表。
 *
 * 数据源是宿主的 `ctx.llm`：只列出已注册的 Provider（`listProviders()`），逐个调用
 * `listModels(provider)` 取适配器声明的模型目录。任何 Provider 失败只记录在它自己的
 * `error` 上，不影响其它 Provider；没有 `ctx.llm` 时返回 `available: false`，设置页退回
 * 手填 Provider / 模型。
 */
export async function buildModelCatalog(
  deps: SettingsRouteDeps,
  options: ModelCatalogOptions = {},
): Promise<Record<string, any>> {
  const llm = getService(deps.ctx, 'llm')
  if (llm === undefined || typeof llm.listProviders !== 'function') {
    return { ok: true, available: false, providers: [], error: '当前部署没有组合模型服务（ctx.llm）。' }
  }
  let providers: unknown[]
  try {
    const listed = llm.listProviders()
    providers = Array.isArray(listed) ? listed : []
  } catch (error) {
    warnSafely(deps.logger, 'dsh-dev-policy: 读取模型服务失败：' + messageOf(error))
    return { ok: true, available: false, providers: [], error: '读取模型服务失败：' + messageOf(error) }
  }

  const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : 5000
  const catalog: ModelCatalogProvider[] = []
  for (const provider of providers) {
    if (provider === null || typeof provider !== 'object') continue
    const record = provider as Record<string, unknown>
    const id = typeof record.id === 'string' ? record.id : ''
    if (id === '') continue
    const entry: ModelCatalogProvider = {
      id,
      name: typeof record.name === 'string' && record.name !== '' ? record.name : id,
      models: [],
      error: null,
    }
    try {
      const listed = typeof llm.listModels === 'function'
        ? await withTimeout(Promise.resolve(llm.listModels(id)), timeoutMs)
        : []
      if (Array.isArray(listed)) {
        const seen = new Set<string>()
        for (const model of listed) {
          if (model === null || typeof model !== 'object') continue
          const item = model as Record<string, unknown>
          const modelId = typeof item.id === 'string' ? item.id : ''
          if (modelId === '' || seen.has(modelId)) continue
          seen.add(modelId)
          entry.models.push({
            id: modelId,
            name: typeof item.name === 'string' && item.name !== '' ? item.name : modelId,
          })
        }
      }
    } catch (error) {
      entry.error = messageOf(error)
    }
    catalog.push(entry)
  }
  return { ok: true, available: true, providers: catalog, error: null }
}

/** 给可能访问网络的模型列表读取加一个上限。 */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(`读取模型列表超时（${timeoutMs}ms）`)), timeoutMs)
    const unref = (timer as any).unref
    if (typeof unref === 'function') unref.call(timer)
    promise.then(
      function (value) {
        clearTimeout(timer)
        resolvePromise(value)
      },
      function (error) {
        clearTimeout(timer)
        rejectPromise(error)
      },
    )
  })
}

/* ------------------------------------------------------------------ */
/* HTTP 处理器                                                         */
/* ------------------------------------------------------------------ */

/**
 * 创建一个 `(req, res)` 处理器。
 *
 * 只转发两条子路径，其余一律 404；处理器内部的所有异常（包括异步取数）都会转成
 * JSON 错误响应，绝不向宿主抛出未处理的拒绝。
 */
function createSettingsHandler(
  deps: SettingsRouteDeps,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    try {
      const pathname = new URL(req.url ?? '/', 'http://x').pathname
      const tail = pathname.slice(SETTINGS_ROUTE_PREFIX.length)
      const method = String(req.method ?? '').toUpperCase()

      if (method === 'GET' && tail === '/state') {
        writeJson(res, 200, buildSettingsState(deps))
        return
      }
      if (method === 'GET' && tail === '/approval') {
        const params = new URL(req.url ?? '/', 'http://x').searchParams
        writeJson(res, 200, buildApprovalContext(deps, params.get('callId') ?? '', params.get('sessionId') ?? ''))
        return
      }
      if (method === 'GET' && tail === '/models') {
        writeJson(res, 200, await buildModelCatalog(deps))
        return
      }
      if (method === 'POST' && tail === '/settings') {
        await saveSettings(deps, req, res)
        return
      }

      writeJson(res, 404, { ok: false, error: '未知的设置接口' })
    } catch (error) {
      writeJson(res, 500, { ok: false, error: '设置接口内部错误：' + messageOf(error) })
    }
  }
}

/**
 * 构建一次调用的审批上下文。
 *
 * 这里的每个字段都来自 `tools/pre-execute` 已经算出的决策（`runtime.approvalContextFor`），
 * 本函数只做读取与裁剪，**不重新判断**，也不补任何推测出来的结论。取不到上下文时返回
 * `found: false`，调用方据此继续使用原生审批 UI，而不是凭空渲染一张卡片。
 *
 * 查询必须同时给出 `callId` 与发起审批的 `sessionId`：缓存里的上下文记录了它所属的会话，
 * 两者不一致、或任一项缺失时一律返回 `found: false`，因此一个会话无法通过该接口读到另一个
 * 会话的审批详情（设计 §2「审批详情的会话归属」）。这只做进程内的归属核对，不是身份认证；
 * 真正的请求方鉴权仍由宿主的 Web 服务负责。
 *
 * 另外说明两处「没有就是没有」：
 *   - `aiReview`：只有真的发生过一次 AI 复核时才有内容，否则为 `null`，界面据此隐藏该
 *     分区；内容只包含脱敏后的状态、原因码与耗时，不含模型输入或命令原文；
 *   - 环境变量只给 `modifiesEnvironment` 布尔值，从不返回变量名以外的内容，更没有值。
 *
 * @param deps 路由依赖
 * @param callId 宿主给这次工具调用的稳定标识
 * @param sessionId 发起这次调用的会话标识；必须与缓存中记录的会话一致
 * @returns 审批上下文响应体
 */
export function buildApprovalContext(
  deps: SettingsRouteDeps,
  callId: string,
  sessionId?: string,
): Record<string, any> {
  const empty = { ok: true, found: false, callId, aiReview: null }
  if (typeof callId !== 'string' || callId === '') return empty
  if (typeof sessionId !== 'string' || sessionId === '') return empty
  const context = typeof deps.runtime?.approvalContextFor === 'function'
    ? deps.runtime.approvalContextFor(callId)
    : null
  if (context === null || typeof context !== 'object') return empty
  // 会话归属：缓存里的上下文必须能证明它属于查询方，否则按「找不到」处理，
  // 既不返回字段，也不透露这次调用是否存在。
  const owner = typeof context.sessionId === 'string' ? context.sessionId : ''
  if (owner === '' || owner !== sessionId) return empty
  return {
    ok: true,
    found: true,
    callId,
    // —— 决策（Host 已经算过，直接复用）——
    decision: context.decision ?? null,
    reason: context.reason ?? null,
    ruleIds: Array.isArray(context.ruleIds) ? context.ruleIds.slice(0, 16) : [],
    escalation: context.escalation ?? null,
    message: typeof context.message === 'string' ? context.message.slice(0, 400) : '',
    // —— 调用事实 ——
    tool: context.tool ?? null,
    executable: context.executable ?? null,
    subcommand: context.subcommand ?? null,
    operations: Array.isArray(context.operations) ? context.operations.slice(0, 16) : [],
    targets: Array.isArray(context.targets) ? context.targets.slice(0, 50) : [],
    requiresNetwork: context.requiresNetwork === true,
    modifiesEnvironment: context.modifiesEnvironment === true,
    compound: context.compound === true,
    parseOk: context.parseOk !== false,
    // —— 环境（不泄露任何变量值）——
    profile: context.profile ?? null,
    sandbox: {
      mode: context.sandboxMode ?? 'unknown',
      enforcement: context.sandboxEnforcement ?? null,
    },
    aiReview: projectAiReview(context.aiReview),
    recordedAt: context.recordedAt ?? null,
  }
}

/**
 * 把 Host 侧已经脱敏的复核结论投影成响应字段。
 *
 * 只认这八个键，并且逐个做类型与长度收窄：复核结论只用于展示「为什么被自动处理 / 为什么
 * 转人工」，不参与任何决策。没有结论时返回 `null`。
 */
function projectAiReview(value: unknown): Record<string, any> | null {
  if (!isPlainObject(value)) return null
  const status = typeof value.status === 'string' ? value.status : ''
  if (status === '') return null
  const durationMs = typeof value.durationMs === 'number' && Number.isFinite(value.durationMs)
    ? Math.max(0, Math.round(value.durationMs))
    : 0
  return {
    status: status.slice(0, 40),
    decision: typeof value.decision === 'string' ? value.decision.slice(0, 20) : null,
    reasonCode: typeof value.reasonCode === 'string' ? value.reasonCode.slice(0, 60) : null,
    reason: typeof value.reason === 'string' ? value.reason.slice(0, 200) : '',
    model: typeof value.model === 'string' ? value.model.slice(0, 120) : null,
    promptVersion: typeof value.promptVersion === 'string' ? value.promptVersion.slice(0, 60) : '',
    durationMs,
    at: typeof value.at === 'string' ? value.at.slice(0, 40) : null,
  }
}

/** AI 复核状态的稳定空形状。 */
function emptyReviewState(): SettingsReviewState {
  return {
    enabled: false,
    mode: 'ask-user',
    configured: false,
    provider: '',
    model: '',
    timeoutMs: 0,
    operations: [],
    onDeny: 'reject',
    reviewableActions: [],
    promptVersion: '',
    pending: 0,
    lastSkip: null,
    stats: {
      reviews: 0,
      approved: 0,
      denied: 0,
      human: 0,
      failures: 0,
      reused: 0,
      consecutiveDenials: 0,
      budgetExhausted: false,
    },
  }
}

/**
 * 读 AI 复核状态；宿主没有提供该能力时返回「未启用」的稳定形状。
 *
 * 保存响应会传入 `override`：可编辑的 `review.*` 字段改从刚写入的生效配置读取，
 * 而在册请求、最近未通过原因与计数仍取自当前运行时的注册表。否则保存后页面会继续
 * 显示旧的复核开关与 Provider/模型。
 */
function readReviewState(
  runtime: any,
  workspaceRoot: string,
  override?: { config: Record<string, any>; providerAvailable: boolean },
): SettingsReviewState {
  const base = readReviewStatus(runtime, workspaceRoot)
  if (override === undefined) return base
  const view = readReviewConfig(override.config)
  return {
    ...base,
    enabled: view.enabled,
    mode: view.mode,
    // 旧上下文可能已经随插件重挂载失效；此前已经配置成功时保持为真，
    // 避免只改 Provider/模型就把「已生效」误显示成「未生效」。
    configured: isReviewConfigured(view)
      && override.config.degraded !== true
      && (override.providerAvailable || base.configured),
    provider: view.provider,
    model: view.model,
    timeoutMs: view.timeoutMs,
    operations: [...view.operations],
    onDeny: view.onDeny,
  }
}

/** 从当前运行时的生效配置与复核注册表投影出状态。 */
function readReviewStatus(runtime: any, workspaceRoot: string): SettingsReviewState {
  const empty = emptyReviewState()
  let status: unknown
  try {
    status = typeof runtime?.review?.status === 'function' ? runtime.review.status(workspaceRoot) : undefined
  } catch {
    return empty
  }
  if (!isPlainObject(status)) return empty
  const stats = isPlainObject(status.stats) ? status.stats : {}
  const lastSkip = isPlainObject(status.lastSkip)
    && typeof status.lastSkip.reason === 'string'
    && typeof status.lastSkip.at === 'string'
    ? { reason: status.lastSkip.reason.slice(0, 80), at: status.lastSkip.at.slice(0, 40) }
    : null
  return {
    enabled: status.enabled === true,
    mode: typeof status.mode === 'string' ? status.mode : 'ask-user',
    configured: status.configured === true,
    provider: typeof status.provider === 'string' ? status.provider : '',
    model: typeof status.model === 'string' ? status.model : '',
    timeoutMs: typeof status.timeoutMs === 'number' && Number.isFinite(status.timeoutMs) ? status.timeoutMs : 0,
    operations: Array.isArray(status.operations)
      ? status.operations.filter((entry: unknown): entry is string => typeof entry === 'string').slice(0, 16)
      : [],
    onDeny: status.onDeny === 'ask-user' ? 'ask-user' : 'reject',
    reviewableActions: Array.isArray(status.reviewableActions)
      ? status.reviewableActions.filter((entry: unknown): entry is string => typeof entry === 'string').slice(0, 16)
      : [],
    promptVersion: typeof status.promptVersion === 'string' ? status.promptVersion : '',
    pending: typeof status.pending === 'number' && Number.isFinite(status.pending) ? status.pending : 0,
    lastSkip,
    stats: {
      reviews: numberOrZero(stats.reviews),
      approved: numberOrZero(stats.approved),
      denied: numberOrZero(stats.denied),
      human: numberOrZero(stats.human),
      failures: numberOrZero(stats.failures),
      reused: numberOrZero(stats.reused),
      consecutiveDenials: numberOrZero(stats.consecutiveDenials),
      budgetExhausted: stats.budgetExhausted === true,
    },
  }
}

/** 当前部署是否组合出可用于推理的模型服务（与运行时复核资格一致）。 */
function llmStreamAvailable(ctx: any): boolean {
  const llm = getService(ctx, 'llm')
  return llm !== undefined && llm !== null && typeof llm.stream === 'function'
}

/** 把任意值收窄成非负整数；非法值按 0 处理。 */
function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0
}

/**
 * 处理 `POST /settings`：读请求体、校验、写回插件行配置，最后回一份新的状态。
 */
async function saveSettings(
  deps: SettingsRouteDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readRequestBody(req)
  if (!body.ok) {
    if (body.tooLarge) {
      writeJson(res, 413, { ok: false, error: '请求体超过 64 KiB 上限' })
      return
    }
    writeJson(res, 400, { ok: false, error: '请求体读取失败' })
    return
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(body.text)
  } catch {
    writeJson(res, 400, { ok: false, error: '请求体不是合法的 JSON' })
    return
  }

  // 先取一次当前生效值：时间上限、工作区目录与复核配置的跨字段校验都要和真实生效值比较。
  const current = buildSettingsState(deps)
  const workspaceRoot = resolveSettingsWorkspace(deps.ctx)
  const effective = readEffectiveConfig(deps.runtime, workspaceRoot, deps.logger)
  const validated = validateSettingsPatch(parsed, {
    maxTimeoutMs: typeof current.maxTimeoutMs === 'number' ? current.maxTimeoutMs : undefined,
    pathContext: {
      workspaceRoot,
      dshHome: typeof effective.config.dshHome === 'string' ? effective.config.dshHome : '',
      userProfile: typeof effective.config.userProfile === 'string' ? effective.config.userProfile : '',
    },
    review: current.review === null || current.review === undefined
      ? undefined
      : {
        enabled: current.review.enabled === true,
        mode: typeof current.review.mode === 'string' ? current.review.mode : 'ask-user',
        provider: typeof current.review.provider === 'string' ? current.review.provider : '',
        model: typeof current.review.model === 'string' ? current.review.model : '',
        operations: Array.isArray(current.review.operations) ? current.review.operations : [],
      },
  })
  if (!validated.ok) {
    writeJson(res, 400, { ok: false, error: validated.error })
    return
  }

  if (!detectWritable(deps.ctx)) {
    writeJson(res, 409, {
      ok: false,
      error: '当前部署无法保存设置：没有组合 configEditor，或插件不是由 Profile 行启动的。',
    })
    return
  }

  const entry = deps.ctx?.fiber?.entry
  const editor = getService(deps.ctx, 'configEditor')
  // 同一次保存里既改预设又改按预设字段时，按“保存后的预设”写入。
  const activeProfile = typeof validated.patch.profile === 'string' && validated.patch.profile !== ''
    ? validated.patch.profile
    : current.profile
  let savedRowConfig: Record<string, any> | undefined
  try {
    await editor.edit(entry, (row: any) => {
      const next = applySettingsPatch(row ?? {}, validated.patch, activeProfile)
      savedRowConfig = next
      return next
    })
  } catch (error) {
    writeJson(res, 500, { ok: false, error: '保存失败：' + messageOf(error) })
    return
  }

  // 保存会触发宿主重新挂载插件，当前运行时仍持有旧的行配置。响应必须按刚写入的
  // 配置重新计算：保存回调返回的下一份配置就是编辑器写入的契约值，优先用它；
  // 只有回调没有给出配置时才去读编辑器完成 reconcile 后的 entry。
  const committed = savedRowConfig ?? readCommittedRowConfig(editor, entry)
  if (committed === undefined) {
    // 理论上不可能走到这里（save 回调一定会给出下一份配置）。万一编辑器没有返回任何
    // 可读配置，就不要用旧运行时重算状态——那会把刚保存的值覆盖回旧值。省略 state，
    // 浏览器半侧会保留用户输入并仍然显示「已保存」。
    writeJson(res, 200, { ok: true })
    return
  }
  writeJson(res, 200, { ok: true, state: buildSettingsState(deps, { rowConfig: committed }) })
}

/**
 * 读取配置编辑器在 reconcile 之后为本插件行保存的完整配置。
 *
 * 只在能证明是同一行（id 相同，name 在两边都有值时也必须相同）时返回；任何读取
 * 失败都退回保存流程自己算出的配置，绝不因为诊断路径影响响应。
 */
function readCommittedRowConfig(editor: any, entry: any): Record<string, any> | undefined {
  try {
    if (typeof editor?.entries !== 'function') return undefined
    const entries = editor.entries()
    if (!Array.isArray(entries)) return undefined
    const entryId = typeof entry?.options?.id === 'string' ? entry.options.id : ''
    if (entryId === '') return undefined
    const entryName = typeof entry?.options?.name === 'string' ? entry.options.name : ''
    const match = entries.find((candidate: any) =>
      candidate?.options?.id === entryId
      && (entryName === '' || candidate?.options?.name === entryName))
    return isPlainObject(match?.options?.config) ? match.options.config : undefined
  } catch {
    return undefined
  }
}

/**
 * 读取请求体，默认最多 64 KiB；配置文件保存允许更大的上限。
 *
 * `req` 是 Node 的 `IncomingMessage`：按块收集，最后一次性按 UTF-8 解码，避免在多字节
 * 字符正好被 TCP 分块切开时产生替换字符。
 */
async function readRequestBody(req: IncomingMessage, maxBytes: number = MAX_REQUEST_BYTES): Promise<BodyReadResult> {
  const chunks: Buffer[] = []
  let total = 0
  try {
    for await (const chunk of req) {
      const buffer = toBuffer(chunk)
      total += buffer.byteLength
      if (total > maxBytes) return { ok: false, tooLarge: true, text: '' }
      chunks.push(buffer)
    }
  } catch {
    return { ok: false, tooLarge: false, text: '' }
  }
  return { ok: true, tooLarge: false, text: Buffer.concat(chunks).toString('utf8') }
}

/**
 * 把读到的任意块统一成 `Buffer`；模拟宿主传入字符串块时也能正常工作。
 */
function toBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8')
  if (chunk instanceof Uint8Array) return Buffer.from(chunk)
  if (chunk === undefined || chunk === null) return Buffer.alloc(0)
  return Buffer.from(String(chunk), 'utf8')
}

/**
 * 写出一个 JSON 响应；响应已结束或已发送响应头时静默放弃，绝不抛错。
 */
function writeJson(res: ServerResponse, status: number, body: unknown): void {
  try {
    if (res.headersSent || res.writableEnded) return
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  } catch {
    // 连接已断开时宿主会自行收尾；这里再抛只会制造未处理的拒绝。
  }
}

/* ------------------------------------------------------------------ */
/* 状态读取                                                            */
/* ------------------------------------------------------------------ */

/**
 * 读取生效配置、层名与诊断；失败时退回空配置，绝不抛错。
 *
 * 提供 `rowConfig` 时优先用运行时的 `configForRow()` 重新加载：保存触发的重新挂载
 * 尚未完成时，旧运行时的 `configFor()` 仍指向保存前的行配置。
 */
function readEffectiveConfig(
  runtime: any,
  workspaceRoot: string,
  logger: SettingsLogger,
  rowConfig?: Record<string, any>,
): EffectiveConfigView {
  try {
    let loaded: any
    if (rowConfig !== undefined && typeof runtime?.configForRow === 'function') {
      loaded = runtime.configForRow(rowConfig, workspaceRoot)
    } else {
      loaded = typeof runtime?.configFor === 'function' ? runtime.configFor(workspaceRoot) : undefined
    }
    const config: Record<string, any> = isPlainObject(loaded?.config) ? loaded.config : {}
    return {
      config,
      layers: readLayerNames(loaded?.layers, config.layers),
      errors: projectConfigErrors(loaded?.errors),
    }
  } catch (error) {
    warnOnce(logger, 'dsh-dev-policy: 读取生效配置失败，设置页改用默认值：' + messageOf(error))
    return { config: {}, layers: [], errors: [] }
  }
}

/**
 * 从若干候选值里取第一个非空的层名数组。
 */
function readLayerNames(...candidates: unknown[]): string[] {
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue
    const names = candidate.filter((name: unknown): name is string => typeof name === 'string' && name !== '')
    if (names.length > 0) return names
  }
  return []
}

/**
 * 取出当前预设的条目；缺失或类型不对时返回空映射。
 */
function readProfileConfig(config: Record<string, any>, profile: string): Record<string, any> {
  const profiles = isPlainObject(config.profiles) ? config.profiles : undefined
  const entry = profiles?.[profile]
  return isPlainObject(entry) ? entry : {}
}

/**
 * 解析 `.dsh-work` 下的各目录；失败时全部退回空字符串。
 */
function readDirectories(
  profileConfig: Record<string, any>,
  workspaceRoot: string,
  dshHome: string,
  userProfile: string,
  logger: SettingsLogger,
): SettingsDirectories {
  try {
    const paths = isPlainObject(profileConfig.paths)
      ? profileConfig.paths as Record<string, string>
      : undefined
    const dirs = resolveWorkspaceDirs({ paths }, {
      workspaceRoot,
      variables: { WORKSPACE: workspaceRoot, DSH_HOME: dshHome, USERPROFILE: userProfile },
    })
    return {
      build: dirs.build,
      cache: dirs.cache,
      temp: dirs.temp,
      config: dirs.config,
      venv: dirs.venv,
    }
  } catch (error) {
    warnOnce(logger, 'dsh-dev-policy: 解析工作区目录失败：' + messageOf(error))
    return { build: '', cache: '', temp: '', config: '', venv: '' }
  }
}

/**
 * 取五个目录的原始配置文本；缺失时回退到解析后的绝对路径。
 *
 * 编辑框里保留原始文本（例如 `${WORKSPACE}/.dsh-work/build`），用户改动能继续使用变量。
 */
function readPathTemplates(
  profileConfig: Record<string, any>,
  resolved: SettingsDirectories,
): SettingsDirectories {
  const paths = isPlainObject(profileConfig.paths) ? profileConfig.paths as Record<string, unknown> : {}
  const read = function (key: keyof SettingsDirectories): string {
    const value = paths[key]
    return typeof value === 'string' && value.trim() !== '' ? value : resolved[key]
  }
  return {
    build: read('build'),
    cache: read('cache'),
    temp: read('temp'),
    config: read('config'),
    venv: read('venv'),
  }
}

/**
 * 原始 shell 工具的处理方式：预设覆盖优先，其次全局策略，最后是 `ask`。
 */
function readShellTools(profileConfig: Record<string, any>, config: Record<string, any>): ShellToolsMode {
  const policy = isPlainObject(config.policy) ? config.policy : undefined
  const raw = profileConfig.shellTools ?? policy?.shellTools
  return raw === 'restrict' ? 'restrict' : 'ask'
}

/**
 * 受信任工作区根目录：只保留非空字符串，其余输入按未配置处理。
 */
function readTrustedRoots(config: Record<string, any>): string[] {
  const workspace = isPlainObject(config.workspace) ? config.workspace : undefined
  const roots = workspace?.trustedRoots
  if (!Array.isArray(roots)) return []
  return roots.filter((root: unknown): root is string => typeof root === 'string' && root.trim() !== '')
}

/**
 * 额外的受保护路径：只保留非空字符串。
 */
function readProtectedPaths(config: Record<string, any>): string[] {
  const workspace = isPlainObject(config.workspace) ? config.workspace : undefined
  const paths = workspace?.protectedPaths
  if (!Array.isArray(paths)) return []
  return paths.filter((entry: unknown): entry is string => typeof entry === 'string' && entry.trim() !== '')
}

/** 取一个正整数；不是正整数时返回回退值。 */
function positiveIntegerOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback
}

/**
 * 审计开关：与运行时一致，只有显式 `false` 才算关闭。
 */
function readAuditEnabled(config: Record<string, any>): boolean {
  const audit = isPlainObject(config.audit) ? config.audit : undefined
  return audit?.enabled !== false
}

/**
 * 逐层校验的诊断；只保留 `{ path, message }`，失败时返回空数组。
 */
function readConfigErrors(runtime: any, workspaceRoot: string): SettingsConfigError[] {
  try {
    const validation = runtime?.validateConfiguration?.(undefined, workspaceRoot)
    return projectConfigErrors(validation?.errors)
  } catch {
    return []
  }
}

/**
 * 把配置加载器或校验器的诊断投影成设置页使用的两项。
 */
function projectConfigErrors(entries: unknown): SettingsConfigError[] {
  if (!Array.isArray(entries)) return []
  return entries.map((entry: any) => ({
    path: typeof entry?.path === 'string' ? entry.path : '',
    message: typeof entry?.message === 'string' ? entry.message : '',
  }))
}

/**
 * 全局配置文件的路径：优先用配置加载器记录的源路径，其次由 `DSH_HOME` 推出。
 */
function resolveConfigPath(config: Record<string, any>, dshHome: string): string {
  const sourcePaths = isPlainObject(config.sourcePaths) ? config.sourcePaths : undefined
  const globalPath = sourcePaths?.global
  if (typeof globalPath === 'string' && globalPath !== '') return globalPath
  if (dshHome !== '') return join(dshHome, 'dev-policy', 'config.yaml')
  return ''
}

/**
 * 读出被全局配置文件覆盖的设置页字段名。
 *
 * 除固定的顶层键外，还要按当前预设检查按预设保存的字段（`shellTools`、超时、离线
 * 偏好与五个目录）。只检查这些键是否在该文件里**出现**（值是否合法由配置加载器
 * 负责）：一旦出现，部署补丁层的同名字段就不会生效，设置页据此提示用户。
 * 文件不存在、读取失败或解析失败时返回空数组，并且只记一条警告。
 */
function readOverriddenFields(configPath: string, logger: SettingsLogger, profile: string): string[] {
  if (configPath === '') return []

  let text: string
  try {
    text = readFileSync(configPath, 'utf8')
  } catch (error) {
    warnOnce(logger, 'dsh-dev-policy: 读取全局配置失败，设置页按「未被覆盖」处理：' + messageOf(error))
    return []
  }

  let parsed: unknown
  try {
    parsed = parseYaml(text, { source: configPath })
  } catch (error) {
    warnOnce(logger, 'dsh-dev-policy: 解析全局配置失败，设置页按「未被覆盖」处理：' + messageOf(error))
    return []
  }

  if (parsed === null || parsed === undefined) return []
  if (!isPlainObject(parsed)) {
    warnOnce(logger, 'dsh-dev-policy: 全局配置不是映射，设置页按「未被覆盖」处理')
    return []
  }

  const overridden: string[] = []
  for (const probe of OVERRIDE_PROBES) {
    if (hasPath(parsed, probe.path)) overridden.push(probe.field)
  }
  // 按预设保存的字段：只有当前预设那一份才算覆盖。
  if (profile !== '') {
    if (hasPath(parsed, ['profiles', profile, 'shellTools'])) overridden.push('shellTools')
    if (hasPath(parsed, ['profiles', profile, 'timeoutMs'])) overridden.push('profileTimeoutMs')
    if (hasPath(parsed, ['profiles', profile, 'behavior', 'preferOfflineDependencies'])) {
      overridden.push('preferOfflineDependencies')
    }
    for (const [key, field] of PATH_PROBES) {
      if (hasPath(parsed, ['profiles', profile, 'paths', key])) overridden.push(field)
    }
  }
  return overridden
}

/**
 * 判断一个键路径在文档里是否被设置过（只看自身属性，不看原型链）。
 */
function hasPath(value: Record<string, any>, path: readonly string[]): boolean {
  let current: any = value
  for (const key of path) {
    if (!isPlainObject(current) || !hasOwn(current, key)) return false
    current = current[key]
  }
  return true
}

/**
 * 解析设置页用于目录校验的会话工作区。
 *
 * Host 进程可以同时服务多个会话，`process.cwd()` 不是任何一个会话的工作区。这里优先
 * 取第一个已 materialize 会话的工作区；服务不可用或没有会话时才退回进程 cwd。
 */
function resolveSettingsWorkspace(ctx: any): string {
  try {
    const workingDirectory = getService(ctx, 'workingDirectory')
    const agents = getService(ctx, 'agents')
    const list = typeof agents?.list === 'function' ? agents.list() : []
    if (workingDirectory !== undefined && typeof workingDirectory.get === 'function' && Array.isArray(list)) {
      for (const agent of list) {
        try {
          const root = workingDirectory.get(agent?.session)
          if (typeof root === 'string' && root.trim() !== '') return root
        } catch {
          // 单个会话读取失败时继续尝试下一个。
        }
      }
    }
  } catch {
    // 服务不可用时退回 cwd。
  }
  return process.cwd()
}

/**
 * 当前进程里是否有任意会话选中了本插件发布的权限项。
 *
 * 设置页只是提示，因此任何一步缺失或抛错都按「未接管」处理，绝不向上抛。
 */
function detectPolicyActive(ctx: any): boolean {
  try {
    const presets = getService(ctx, 'permissionPresets')
    if (presets === undefined || typeof presets.current !== 'function') return false
    const agents = getService(ctx, 'agents')
    const list = typeof agents?.list === 'function' ? agents.list() : []
    if (!Array.isArray(list)) return false
    for (const agent of list) {
      try {
        if (presets.current(agent?.session) === POLICY_PRESET_KEY) return true
      } catch {
        // 单个会话读取失败按「未选中」处理，不影响其它会话的判断。
      }
    }
  } catch {
    // 服务不可用时按「未接管」处理。
  }
  return false
}

/**
 * 是否可以保存设置：需要宿主的 `configEditor` 与当前插件 fiber 的 entry。
 */
function detectWritable(ctx: any): boolean {
  if (ctx === null || ctx === undefined) return false
  const editor = getService(ctx, 'configEditor')
  const entry = ctx.fiber?.entry
  return editor !== undefined && entry !== undefined
}

/* ------------------------------------------------------------------ */
/* 通用辅助                                                            */
/* ------------------------------------------------------------------ */

/**
 * 从上下文里取一个服务：先走 `ctx.get(name)`，取不到再退回同名属性；任何失败都返回
 * `undefined`。
 */
function getService(ctx: any, name: string): any {
  if (ctx === null || ctx === undefined) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const service = ctx.get(name)
      if (service !== undefined) return service
    }
  } catch {
    // 取服务失败时退回到属性访问，真实的缺失由调用方按「不可用」处理。
  }
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

/** 判断一个值是否是普通对象（映射），而不是数组、`null` 或类实例。 */
function isPlainObject(value: unknown): value is Record<string, any> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** 判断映射自身是否有这个键（不看原型链）。 */
function hasOwn(value: Record<string, any>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

/** 记一条警告；日志器抛错不影响响应。 */
function warnSafely(logger: SettingsLogger, message: string): void {
  try {
    logger.warn(message)
  } catch {
    // 日志失败不能影响设置页。
  }
}

/** 每个日志器只记一次警告：状态快照会随每次 `GET /state` 重算，不能刷屏。 */
const warnedLoggers = new WeakSet<object>()

/** 对同一个日志器只记一条警告。 */
function warnOnce(logger: SettingsLogger, message: string): void {
  try {
    if (typeof logger === 'object' && logger !== null) {
      if (warnedLoggers.has(logger)) return
      warnedLoggers.add(logger)
    }
    logger.warn(message)
  } catch {
    // 日志失败不能影响状态快照。
  }
}

/** 取出错误信息文本。 */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}
