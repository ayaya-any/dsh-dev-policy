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
  policyActive: boolean
  profile: string
  profiles: string[]
  shellTools: ShellToolsMode
  trustedRoots: string[]
  auditEnabled: boolean
  auditDirectory: string
  writable: boolean
  overridden: string[]
  errors: SettingsConfigError[]
  directories: SettingsDirectories
  rules: number
  layers: string[]
  configPath: string
  /** AI 复核的只读状态与统计。 */
  review: SettingsReviewState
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
}

/** 全局配置文件可能覆盖的设置页字段，以及它们在配置文件里的键路径。 */
const OVERRIDE_PROBES: readonly OverrideProbe[] = [
  { field: 'profile', path: ['profile'] },
  { field: 'shellTools', path: ['policy', 'shellTools'] },
  { field: 'trustedRoots', path: ['workspace', 'trustedRoots'] },
  { field: 'auditEnabled', path: ['audit', 'enabled'] },
]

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
 * 返回空 disposer：设置界面消失，但插件的策略能力完全保留。
 *
 * @param deps 注册所需的宿主依赖
 * @returns 幂等的 disposer
 */
export function registerSettingsRoutes(deps: SettingsRouteDeps): () => void {
  const webServer = getService(deps.ctx, 'webServer')
  if (webServer === undefined || typeof webServer.register !== 'function') {
    warnSafely(deps.logger, 'dsh-dev-policy: 未组合出 webServer，设置页面的 HTTP 接口保持不可用')
    return () => {}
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
    return () => {}
  }
  if (typeof dispose !== 'function') return () => {}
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
 * 与会话无关，因此默认工作区固定取 `process.cwd()`，再用它去加载生效配置、校验结果
 * 与工作区目录。
 *
 * @param deps 注册所需的宿主依赖
 * @returns 契约固定的响应体
 */
export function buildSettingsState(deps: SettingsRouteDeps): Record<string, any> {
  const workspaceRoot = process.cwd()
  const effective = readEffectiveConfig(deps.runtime, workspaceRoot, deps.logger)
  const config = effective.config
  const profile = typeof config.profile === 'string' && config.profile !== ''
    ? config.profile
    : DEFAULT_PRESET
  const profileConfig = readProfileConfig(config, profile)
  const dshHome = typeof config.dshHome === 'string' ? config.dshHome : ''
  const userProfile = typeof config.userProfile === 'string' ? config.userProfile : ''
  const directories = readDirectories(profileConfig, workspaceRoot, dshHome, userProfile, deps.logger)
  const configPath = resolveConfigPath(config, dshHome)

  const state: Record<string, any> = {
    ok: true,
    version: typeof deps.version === 'string' ? deps.version : '',
    policyActive: detectPolicyActive(deps.ctx),
    profile,
    profiles: [...PRESETS],
    shellTools: readShellTools(profileConfig, config),
    trustedRoots: readTrustedRoots(config),
    auditEnabled: readAuditEnabled(config),
    auditDirectory: typeof deps.runtime?.auditDirectory === 'string' ? deps.runtime.auditDirectory : '',
    writable: detectWritable(deps.ctx),
    overridden: readOverriddenFields(configPath, deps.logger),
    errors: readConfigErrors(deps.runtime),
    directories,
    rules: Array.isArray(config.rules) ? config.rules.length : 0,
    layers: effective.layers,
    configPath,
    review: readReviewState(deps.runtime, workspaceRoot),
  } satisfies SettingsState
  return state
}

/* ------------------------------------------------------------------ */
/* 写请求                                                              */
/* ------------------------------------------------------------------ */

/**
 * 校验 `POST /settings` 的请求体。
 *
 * 纯函数：只识别契约里的四个键（`profile`、`shellTools`、`trustedRoots`、
 * `auditEnabled`），允许部分提供，出现即校验，未出现的键不会被写进 patch；其它键
 * 一律忽略，因此不可能借助这个接口往配置里塞入任意字段。
 *
 * @param body `JSON.parse` 之后的请求体
 * @returns 合法时给出可直接合并的 patch，否则给出一句中文说明
 */
export function validateSettingsPatch(
  body: unknown,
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

  if (body.auditEnabled !== undefined) {
    if (typeof body.auditEnabled !== 'boolean') {
      return { ok: false, error: '审计开关必须是布尔值' }
    }
    patch.auditEnabled = body.auditEnabled
  }

  return { ok: true, patch }
}

/**
 * 把 patch 合并进插件行的 `config`。
 *
 * 只覆盖 patch 里出现的键，其余小节与键原样保留；`policy`、`workspace`、`audit`
 * 会先浅拷贝再写入叶子，因此不会修改入参，也不会丢掉同一小节里的其它字段。
 *
 * @param rowConfig 当前插件行的 `config`
 * @param patch 已经通过 {@link validateSettingsPatch} 的改动
 * @returns 合并后的新配置
 */
export function applySettingsPatch(
  rowConfig: Record<string, any>,
  patch: Record<string, any>,
): Record<string, any> {
  const next: Record<string, any> = isPlainObject(rowConfig) ? { ...rowConfig } : {}
  if (!isPlainObject(patch)) return next

  if (patch.profile !== undefined) {
    next.profile = patch.profile
  }
  if (patch.shellTools !== undefined) {
    next.policy = withConfigValue(next.policy, 'shellTools', patch.shellTools)
  }
  if (patch.trustedRoots !== undefined) {
    const roots = Array.isArray(patch.trustedRoots) ? [...patch.trustedRoots] : patch.trustedRoots
    next.workspace = withConfigValue(next.workspace, 'trustedRoots', roots)
  }
  if (patch.auditEnabled !== undefined) {
    next.audit = withConfigValue(next.audit, 'enabled', patch.auditEnabled)
  }
  return next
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

/**
 * 读 AI 复核状态；宿主没有提供该能力时返回「未启用」的稳定形状。
 */
function readReviewState(runtime: any, workspaceRoot: string): SettingsReviewState {
  const empty: SettingsReviewState = {
    enabled: false,
    mode: 'ask-user',
    configured: false,
    provider: '',
    model: '',
    timeoutMs: 0,
    operations: [],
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

  const validated = validateSettingsPatch(parsed)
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
  try {
    await editor.edit(entry, (current: any) => applySettingsPatch(current ?? {}, validated.patch))
  } catch (error) {
    writeJson(res, 500, { ok: false, error: '保存失败：' + messageOf(error) })
    return
  }

  writeJson(res, 200, { ok: true, state: buildSettingsState(deps) })
}

/**
 * 读取请求体，最多 64 KiB。
 *
 * `req` 是 Node 的 `IncomingMessage`：按块收集，最后一次性按 UTF-8 解码，避免在多字节
 * 字符正好被 TCP 分块切开时产生替换字符。
 */
async function readRequestBody(req: IncomingMessage): Promise<BodyReadResult> {
  const chunks: Buffer[] = []
  let total = 0
  try {
    for await (const chunk of req) {
      const buffer = toBuffer(chunk)
      total += buffer.byteLength
      if (total > MAX_REQUEST_BYTES) return { ok: false, tooLarge: true, text: '' }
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
 * 读取生效配置与层名；失败时退回空配置，绝不抛错。
 */
function readEffectiveConfig(
  runtime: any,
  workspaceRoot: string,
  logger: SettingsLogger,
): EffectiveConfigView {
  try {
    const loaded = typeof runtime?.configFor === 'function' ? runtime.configFor(workspaceRoot) : undefined
    const config: Record<string, any> = isPlainObject(loaded?.config) ? loaded.config : {}
    return { config, layers: readLayerNames(loaded?.layers, config.layers) }
  } catch (error) {
    warnOnce(logger, 'dsh-dev-policy: 读取生效配置失败，设置页改用默认值：' + messageOf(error))
    return { config: {}, layers: [] }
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
 * 审计开关：与运行时一致，只有显式 `false` 才算关闭。
 */
function readAuditEnabled(config: Record<string, any>): boolean {
  const audit = isPlainObject(config.audit) ? config.audit : undefined
  return audit?.enabled !== false
}

/**
 * 逐层校验的诊断；只保留 `{ path, message }`，失败时返回空数组。
 */
function readConfigErrors(runtime: any): SettingsConfigError[] {
  try {
    const validation = runtime?.validateConfiguration?.(undefined)
    const entries = Array.isArray(validation?.errors) ? validation.errors : []
    return entries.map((entry: any) => ({
      path: typeof entry?.path === 'string' ? entry.path : '',
      message: typeof entry?.message === 'string' ? entry.message : '',
    }))
  } catch {
    return []
  }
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
 * 只检查这四个键是否在该文件里**出现**（值是否合法由配置加载器负责）：一旦出现，
 * 部署补丁层的同名字段就不会生效，设置页据此提示用户。
 * 文件不存在、读取失败或解析失败时返回空数组，并且只记一条警告。
 */
function readOverriddenFields(configPath: string, logger: SettingsLogger): string[] {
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

/**
 * 往一个小节里写一个键，返回新的小节对象；小节缺失或类型不对时从空映射开始。
 */
function withConfigValue(section: unknown, key: string, value: unknown): Record<string, any> {
  const base: Record<string, any> = isPlainObject(section) ? { ...section } : {}
  base[key] = value
  return base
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
