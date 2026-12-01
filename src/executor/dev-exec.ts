/**
 * `dev_exec` 工具：本插件唯一的受控执行入口。
 *
 * 契约（设计 §4.2）：
 *   - 参数严格为 `{ description, command, timeoutMs? }`
 *   - `tools/pre-execute` 阶段取得的决策快照会在这里重新校验；调用、配置或工作区
 *     任何一处发生变化都会中止本次调用
 *   - 进程通过宿主 shell 执行器、在会话沙箱策略下运行，环境变量中带有该预设的
 *     cache/build/temp 目录
 *   - 原生结果（非零退出、超时、取消、沙箱拒绝）原样返回，绝不抹平
 */

import { mkdir } from 'node:fs/promises'

import { type WorkspaceDirs, resolveWorkspaceDirs, toolEnvironment } from '../environment/dirs.js'
import { analyseExecCommand } from '../policy/classify.js'
import { analyseShellCommand } from '../parser/powershell.js'
import {
  DECISION,
  SANDBOX_MODE,
  normaliseExecutable,
  type Analysis,
  type PolicyResult,
  type SandboxMode,
} from '../core/contracts.js'

export const DEV_EXEC_TOOL_NAME = 'dev_exec'

/** 默认超时与上限超时，镜像自预设配置。 */
const FALLBACK_TIMEOUT_MS = 120_000
const FALLBACK_MAX_TIMEOUT_MS = 600_000

/** 面向模型的参数 schema。只接受这三个字段。 */
const PARAMETERS = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    description: {
      type: 'string',
      description: '命令的简短可读标签，用于展示与审计。',
    },
    command: {
      type: 'string',
      description: '在会话工作区中运行的一条静态 PowerShell 命令，例如 "cargo check --all-targets"。管道、重定向、变量与命令串联不会被自动批准。',
    },
    timeoutMs: {
      type: 'integer',
      description: '可选的超时，单位为毫秒。受部署上限约束。',
    },
  },
  required: ['description', 'command'],
})

/** 规范结果 schema。每个成功值都必须与它完全吻合。 */
const OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    cwd: { type: 'string' },
    profile: { type: 'string' },
    exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    timedOut: { type: 'boolean' },
    aborted: { type: 'boolean' },
    timeoutMs: { type: 'integer' },
    stdout: { type: 'string' },
    stderr: { type: 'string' },
    stdoutTruncated: { type: 'boolean' },
    stderrTruncated: { type: 'boolean' },
    sandboxMode: { type: 'string' },
    sandboxEnforcement: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    sandboxDenied: { type: 'boolean' },
    durationMs: { type: 'integer' },
    policyDecision: { type: 'string' },
  },
  required: [
    'cwd',
    'profile',
    'exitCode',
    'timedOut',
    'aborted',
    'timeoutMs',
    'stdout',
    'stderr',
    'stdoutTruncated',
    'stderrTruncated',
    'sandboxMode',
    'durationMs',
    'policyDecision',
  ],
})

const DESCRIPTION = [
  '在会话工作区中运行一条开发命令（构建、测试、VCS 读取、格式化、包管理工具）。',
  '命令经由部署沙箱策略运行，并已配置项目的构建、缓存与临时目录，因此不能用它逃出工作区。',
  '只有会话在权限菜单里选中「开发策略审查」时可用；未选中时请改用宿主自带的 shell。',
].join(' ')

/** 一次调用对应的工作区身份，由运行时的 `workspaceFor` 提供。 */
interface WorkspaceIdentity {
  sessionId: string | null
  agentId: string | null
  callId: string | null
  profile: string
  workspaceRoot: string
  trusted: boolean
  sandboxMode: SandboxMode
  sandboxEnforcement: string | null
}

/** 预设配置中本文件用到的字段。 */
interface ProfileConfig {
  timeoutMs?: number
  maxTimeoutMs?: number
  paths?: Record<string, string>
  behavior?: Record<string, boolean>
}

/**
 * 生效配置：配置加载器动态合并出的文档，字段形状由各层共同决定，所以这里沿用
 * 加载器自己的类型（`LoadedPolicy.config` 就是 `Record<string, any>`）。
 */
type RuntimeConfig = Record<string, any>

/** 沙箱完整性故障记录；一旦存在就禁用 `dev_exec`。 */
interface GuardFailure {
  reason: string
  at?: string
}

/** `tools/pre-execute` 阶段写入的决策快照。 */
interface DecisionSnapshot {
  analysis?: { executables?: Analysis['executables'] }
  command?: string
  configRevision?: string
  workspaceRoot?: string
  decision?: string
  reason?: string
  at?: number
}

/** 递给宿主 shell 执行器的执行请求；宿主字段没有可导入的类型。 */
interface ExecutionRequest {
  command: string
  workdir: string
  timeoutMs: number
  env: Record<string, string>
  sandboxPolicy: any
  dshEnv?: any
  signal?: any
}

/** `dev_exec` 的参数，与 `PARAMETERS` 声明的三个字段一一对应。 */
interface DevExecArgs {
  description: string
  command: string
  timeoutMs?: number
}

/** `dev_exec` 的规范返回值。 */
export interface DevExecValue {
  cwd: string
  profile: string
  exitCode: number | null
  timedOut: boolean
  aborted: boolean
  timeoutMs: number
  stdout: string
  stderr: string
  stdoutTruncated: boolean
  stderrTruncated: boolean
  sandboxMode: string
  sandboxEnforcement: string | null
  sandboxDenied: boolean
  durationMs: number
  policyDecision: string
}

/**
 * 由 `core/runtime.js` 注入的执行器运行时。
 *
 * 宿主边界：`exec`、shell 服务对象和沙箱策略都没有可导入的类型声明，所以这里保留
 * `any`，不编造 DSH 的类型。
 */
export interface DevExecRuntime {
  config(): RuntimeConfig | undefined
  configFor(workspaceRoot: string): RuntimeConfig
  workspaceFor(exec: any): WorkspaceIdentity
  /** 该会话的权限菜单是否选中了本插件的选项。 */
  isPolicyActive(exec: any): boolean
  decide(exec: any, analysis: Analysis): PolicyResult
  snapshot: {
    get(exec: any): DecisionSnapshot | undefined
    clear(exec: any): void
  }
  audit: { record(entry: Record<string, unknown>): void }
  logger: { warn(...args: any[]): void }
  services: { get(name: string): any }
  guardFailure: {
    get(): GuardFailure | null | undefined
    set(value: GuardFailure): void
  }
}

/** 工具定义；字段形态与宿主 `tools.register` 的约定一致。 */
interface DevExecToolDefinition {
  name: string
  description: string
  parameters: typeof PARAMETERS
  timeoutMs: number
  output: {
    schema: typeof OUTPUT_SCHEMA
    render: (args: DevExecArgs, value: DevExecValue) => Array<{ type: 'text'; text: string }>
    presentationMeta: (args: DevExecArgs, value: DevExecValue) => Record<string, unknown>
  }
  execute: (args: DevExecArgs, exec: any) => Promise<DevExecValue>
}

/**
 * 构建 `dev_exec` 工具定义。
 */
export function createDevExecTool(runtime: DevExecRuntime): DevExecToolDefinition {
  return {
    name: DEV_EXEC_TOOL_NAME,
    description: DESCRIPTION,
    parameters: PARAMETERS,
    timeoutMs: maxTimeout(runtime.config()),
    output: {
      schema: OUTPUT_SCHEMA,
      render: renderResult,
      presentationMeta: (args, value) => ({
        cwd: value.cwd,
        profile: value.profile,
        decision: value.policyDecision,
        exitCode: value.exitCode,
        description: typeof args?.description === 'string' ? args.description.slice(0, 200) : '',
      }),
    },
    async execute(args, exec) {
      return runDevExec(runtime, args, exec)
    },
  }
}

async function runDevExec(runtime: DevExecRuntime, args: DevExecArgs, exec: any): Promise<DevExecValue> {
  const started = Date.now()
  validateArgs(args)

  const services = runtime.services
  const shell = services.get('shell')
  const shellEnv = services.get('shellEnv')
  const sandboxPolicyService = services.get('sandboxPolicy')
  const identity = runtime.workspaceFor(exec)
  const config = runtime.configFor(identity.workspaceRoot)
  const profile = identity.profile ?? config.profile
  const profileConfig: ProfileConfig = config?.profiles?.[profile] ?? {}

  const fail = (message: string, code: string): Error => {
    const error = new Error(message) as Error & { code?: string }
    error.code = code
    return error
  }

  const guardFailure = runtime.guardFailure.get()
  if (guardFailure) {
    throw fail(`dev_exec 已停用：此前出现过沙箱完整性故障（${guardFailure.reason}）。请用 dev_policy_status 检查。`, 'DEV_EXEC_GUARD_FAILURE')
  }

  if (!shell || typeof shell.resolve !== 'function' || typeof shell.execute !== 'function') {
    throw fail('dev_exec 不可用：本部署没有装配 shell 执行器。', 'DEV_EXEC_NO_EXECUTOR')
  }
  const executorMode = shell.sandboxMode
  if (executorMode === undefined) {
    throw fail('dev_exec 拒绝执行：已装配的 shell 执行器不限制进程。', 'DEV_EXEC_UNCONFINED_EXECUTOR')
  }

  const timeoutLimit = maxTimeout(config)
  const timeoutMs = clampTimeout(args.timeoutMs, profileConfig, timeoutLimit)

  // 重新分析真正将要运行的参数。
  const analysisOptions = { workspaceRoot: identity.workspaceRoot, trustedToolRoots: config?.tools?.trustedRoots }
  const analysis: Analysis = analyseExecCommand(args.command, analysisOptions)

  // 只有会话选中了本插件的权限选项时才执行。未选中时宿主的默认审批链决定原始
  // shell，但 `dev_exec` 是本插件新增的工具；若在这里继续执行，就等于给了一个
  // 绕过宿主审批策略的入口。因此未选中时直接拒绝，而不是退化成“普通执行器”。
  let decision: PolicyResult | null = null
  const policyActive = runtime.isPolicyActive(exec)
  if (!policyActive) {
    throw fail('dev_exec 只在会话选中「开发策略审查」时可用；请先在权限菜单选择该项。', 'DEV_EXEC_POLICY_REQUIRED')
  }

  // 把本次执行绑定到派发之前做出的决策。
  const snapshot = runtime.snapshot.get(exec)
  if (!snapshot) {
    throw fail('dev_exec 拒绝执行：缺少执行前的决策；请通过 agent 循环调用该工具。', 'DEV_EXEC_STALE_SNAPSHOT')
  }
  if (snapshot.command !== args.command || snapshot.configRevision !== config.revision) {
    throw fail('dev_exec 已拒绝：批准之后调用或策略配置发生了变化。', 'DEV_EXEC_STALE_SNAPSHOT')
  }
  if (snapshot.workspaceRoot !== identity.workspaceRoot) {
    throw fail('dev_exec 已拒绝：批准之后会话工作区发生了变化。', 'DEV_EXEC_STALE_SNAPSHOT')
  }
  if (JSON.stringify(snapshot.analysis?.executables ?? []) !== JSON.stringify(analysis.executables ?? [])) {
    throw fail('dev_exec 已拒绝：审批之后程序身份发生了变化。', 'DEV_EXEC_STALE_EXECUTABLE')
  }

  decision = runtime.decide(exec, analysis)
  // 快照记录的是审批时的决策。执行前重新分析后如果从 allow 变成 ask/deny
  // （例如 `git add` 的目标从文件变成目录），必须中止而不是未经批准继续执行。
  if (snapshot.decision === DECISION.ALLOW && decision.decision !== DECISION.ALLOW) {
    throw fail('dev_exec 已拒绝：执行前重新评估后，该调用不再满足自动允许条件。', 'DEV_EXEC_STALE_DECISION')
  }
  if (decision.decision === DECISION.DENY) {
    runtime.audit.record({
      ...auditIdentity(identity, profile),
      tool: DEV_EXEC_TOOL_NAME,
      executable: analysis.executable,
      subcommand: analysis.subcommand,
      policyDecision: decision.decision,
      reason: decision.reason,
      ruleIds: decision.ruleIds,
      outcome: 'blocked-before-exec',
      message: decision.message,
      durationMs: Date.now() - started,
    })
    throw fail(`dev_exec 已拒绝：${decision.message}`, 'DEV_EXEC_REFUSED')
  }

  // ---- 沙箱策略 -------------------------------------------------------
  let sandboxPolicy: any
  try {
    sandboxPolicy = sandboxPolicyService?.resolve(exec?.agent === undefined ? {} : { session: exec.agent.session })
  } catch (error) {
    throw fail(`dev_exec 已拒绝：无法解析沙箱策略（${messageOf(error)}）。`, 'DEV_EXEC_NO_POLICY')
  }
  if (!sandboxPolicy) {
    throw fail('dev_exec 拒绝执行：未能解析出沙箱策略。', 'DEV_EXEC_NO_POLICY')
  }
  const allowedModes: string[] = Array.isArray(config?.policy?.sandboxModes) ? config.policy.sandboxModes : [SANDBOX_MODE.WORKSPACE_WRITE]
  if (!allowedModes.includes(sandboxPolicy.mode)) {
    throw fail(`dev_exec 拒绝执行：不接受沙箱模式 "${sandboxPolicy.mode}"。`, 'DEV_EXEC_BAD_MODE')
  }
  if (sandboxPolicy.workspaceRoot !== identity.workspaceRoot) {
    throw fail('dev_exec 已拒绝：沙箱工作区根目录与会话工作区不一致。', 'DEV_EXEC_WORKSPACE_MISMATCH')
  }

  // ---- 工作区目录与环境 -----------------------------------------------
  const variables = variablesOf(config, identity)
  const dirs = resolveWorkspaceDirs(profileConfig, { workspaceRoot: identity.workspaceRoot, variables })
  if (dirs.outsideWorkspace.length > 0) {
    throw fail(`dev_exec 已拒绝：配置的目录位于工作区之外（${dirs.outsideWorkspace.join(', ')}）。`, 'DEV_EXEC_BAD_DIRECTORY')
  }
  try {
    // 只读会话无法创建目录，也不需要创建：在该模式下只有只读命令会走到这里。
    if (sandboxPolicy.mode !== SANDBOX_MODE.READ_ONLY) await ensureDirectories(dirs)
  } catch (error) {
    throw fail(`dev_exec 无法准备工作区目录：${messageOf(error)}`, 'DEV_EXEC_NO_DIRECTORY')
  }

  const env: Record<string, string> = toolEnvironment(dirs, { behavior: profileConfig.behavior ?? {} })
  env.DSH_DEV_POLICY_PROFILE = profile
  env.DSH_DEV_POLICY_BUILD_DIR = dirs.build
  env.DSH_DEV_POLICY_CACHE_DIR = dirs.cache

  const request: ExecutionRequest = {
    command: bindExecutable(args.command, analysis),
    workdir: identity.workspaceRoot,
    timeoutMs,
    env,
    sandboxPolicy,
  }
  if (shellEnv && typeof shellEnv.collect === 'function') {
    request.dshEnv = shellEnv.collect(exec)
  }
  if (exec?.signal !== undefined) request.signal = exec.signal

  // ---- 解析并执行 -----------------------------------------------------
  let spec: any
  try {
    spec = shell.resolve(request)
  } catch (error) {
    throw fail(`dev_exec 无法解析执行请求：${messageOf(error)}`, 'DEV_EXEC_RESOLVE_FAILED')
  }
  verifySpec(spec, identity, timeoutLimit, fail)
  if (spec.command !== request.command) {
    throw fail('dev_exec 已拒绝：执行规格改变了已校验的命令。', 'DEV_EXEC_STALE_EXECUTABLE')
  }
  if (spec.sandboxPolicy?.mode !== sandboxPolicy.mode) {
    throw fail('dev_exec 已拒绝：解析出的沙箱模式与已校验的策略不一致。', 'DEV_EXEC_BAD_MODE')
  }

  let result: any
  // 准备目录/执行规格可能等待异步 IO，启动前最后核对一次程序身份。
  if (JSON.stringify(analyseExecCommand(args.command, analysisOptions).executables ?? [])
      !== JSON.stringify(analysis.executables ?? [])) {
    throw fail('dev_exec 已拒绝：启动前程序身份发生了变化。', 'DEV_EXEC_STALE_EXECUTABLE')
  }
  try {
    const handle = await shell.execute(spec)
    result = await handle.result()
  } catch (error: any) {
    runtime.audit.record({
      ...auditIdentity(identity, profile),
      tool: DEV_EXEC_TOOL_NAME,
      executable: analysis.executable,
      subcommand: analysis.subcommand,
      policyDecision: decisionOf(decision),
      reason: decision === null ? null : decision.reason,
      ruleIds: decision === null ? [] : decision.ruleIds,
      outcome: 'launch-failed',
      errorCode: error?.code ? String(error.code) : 'SPAWN_FAILED',
      message: messageOf(error),
      durationMs: Date.now() - started,
    })
    throw fail(`dev_exec 无法启动该命令：${messageOf(error)}`, 'DEV_EXEC_SPAWN_FAILED')
  }

  const sandbox = result?.sandbox
  if (!sandbox || typeof sandbox.mode !== 'string') {
    runtime.guardFailure.set({ reason: 'sandbox-facts-missing', at: new Date().toISOString() })
    throw fail('dev_exec 已停止：本次执行没有报告沙箱事实，因此无法确认限制是否生效。', 'DEV_EXEC_SANDBOX_FACTS_MISSING')
  }
  if (sandbox.mode !== sandboxPolicy.mode) {
    runtime.guardFailure.set({ reason: 'sandbox-mode-mismatch', at: new Date().toISOString() })
    throw fail(`dev_exec 已停止：命令实际运行在 "${sandbox.mode}" 下，而不是已校验的 "${sandboxPolicy.mode}"。`, 'DEV_EXEC_SANDBOX_MODE_MISMATCH')
  }

  const durationMs = Date.now() - started
  const value: DevExecValue = {
    cwd: spec.workdir ?? identity.workspaceRoot,
    profile,
    exitCode: typeof result?.exitCode === 'number' ? result.exitCode : null,
    timedOut: result?.timedOut === true,
    aborted: result?.aborted === true,
    timeoutMs: typeof result?.timeoutMs === 'number' ? result.timeoutMs : timeoutMs,
    stdout: typeof result?.stdout?.text === 'string' ? result.stdout.text : '',
    stderr: typeof result?.stderr?.text === 'string' ? result.stderr.text : '',
    stdoutTruncated: result?.stdout?.truncated === true,
    stderrTruncated: result?.stderr?.truncated === true,
    sandboxMode: sandbox.mode,
    sandboxEnforcement: typeof sandbox.enforcement === 'string' ? sandbox.enforcement : null,
    sandboxDenied: sandbox.denied === true,
    durationMs,
    policyDecision: decisionOf(decision),
  }

  runtime.audit.record({
    ...auditIdentity(identity, profile),
    tool: DEV_EXEC_TOOL_NAME,
    executable: analysis.executable,
    subcommand: analysis.subcommand,
    policyDecision: decisionOf(decision),
    reason: decision === null ? null : decision.reason,
    ruleIds: decision === null ? [] : decision.ruleIds,
    outcome: sandbox.denied === true ? 'sandbox-denied'
      : value.timedOut ? 'timed-out'
        : value.aborted ? 'aborted'
          : value.exitCode === 0 ? 'succeeded' : 'failed',
    exitCode: value.exitCode,
    truncated: value.stdoutTruncated || value.stderrTruncated,
    sandbox: { mode: sandbox.mode, enforcement: value.sandboxEnforcement, denied: sandbox.denied === true },
    durationMs,
  })

  return value
}

/**
 * 把结果值渲染成模型可见的文本块。
 */
function renderResult(args: DevExecArgs, value: DevExecValue): Array<{ type: 'text'; text: string }> {
  const blocks: string[] = []
  const stdout = typeof value.stdout === 'string' ? value.stdout.trimEnd() : ''
  const stderr = typeof value.stderr === 'string' ? value.stderr.trimEnd() : ''

  if (stdout !== '') blocks.push(stdout)
  else if (stderr === '') blocks.push('（无输出）')

  if (value.stdoutTruncated) blocks.push('[stdout 已截断；捕获到的是流的末尾]')

  if (stderr !== '') {
    blocks.push(`[stderr]\n${stderr}`)
    if (value.stderrTruncated) blocks.push('[stderr 已截断；捕获到的是流的末尾]')
  }

  const markers: string[] = []
  if (value.sandboxDenied) markers.push(`[沙箱：在 ${value.sandboxMode} 模式下文件访问被拒绝]`)
  if (value.sandboxEnforcement === 'partial') markers.push('[沙箱：此后端的强制仅部分生效]')
  if (value.timedOut) markers.push(`[超时：${value.timeoutMs}ms]`)
  if (value.aborted) markers.push('[已中止]')
  if (typeof value.exitCode === 'number' && value.exitCode !== 0) markers.push(`[退出码：${value.exitCode}]`)
  if (markers.length > 0) blocks.push(markers.join('\n'))

  // 设计要求的执行事实必须让模型看到：预设、工作目录、沙箱模式及其强制力度、
  // 退出状态与耗时。
  const enforcement = value.sandboxEnforcement ? ` (${value.sandboxEnforcement})` : ''
  const exit = value.exitCode == null ? '无退出码' : `退出码 ${value.exitCode}`
  const review = value.policyDecision === 'off' ? ' · 审查 关闭' : ''
  blocks.push(`[dev_exec: 预设 ${value.profile} · 沙箱 ${value.sandboxMode}${enforcement}${review} · ${exit} · ${value.durationMs}ms · ${value.cwd}]`)

  return blocks.map((text): { type: 'text'; text: string } => ({ type: 'text', text }))
}

function validateArgs(args: unknown): void {
  if (!args || typeof args !== 'object') throw argsError('参数必须是一个对象')
  const value = args as Record<string, unknown>
  if (typeof value.command !== 'string' || value.command.trim() === '') {
    throw argsError('`command` 必须是非空字符串')
  }
  if (typeof value.description !== 'string' || value.description.trim() === '') {
    throw argsError('`description` 必须是非空字符串')
  }
  if (value.timeoutMs !== undefined && (typeof value.timeoutMs !== 'number' || !Number.isFinite(value.timeoutMs) || value.timeoutMs <= 0)) {
    throw argsError('`timeoutMs` 如果提供，必须是正数')
  }
}

function argsError(message: string): Error {
  const error = new Error(`参数无效：${message}`) as Error & { code?: string }
  error.code = 'INVALID_ARGS'
  return error
}

function maxTimeout(config: RuntimeConfig | undefined): number {
  const value = config?.policy?.maxTimeoutMs
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : FALLBACK_MAX_TIMEOUT_MS
}

function clampTimeout(requested: unknown, profileConfig: ProfileConfig, limit: number): number {
  const presetTimeoutMs = profileConfig?.timeoutMs
  const presetDefault = typeof presetTimeoutMs === 'number' && presetTimeoutMs > 0
    ? presetTimeoutMs
    : FALLBACK_TIMEOUT_MS
  const presetMaxTimeoutMs = profileConfig?.maxTimeoutMs
  const presetMax = typeof presetMaxTimeoutMs === 'number' && presetMaxTimeoutMs > 0
    ? presetMaxTimeoutMs
    : FALLBACK_MAX_TIMEOUT_MS
  const wanted = typeof requested === 'number' && Number.isFinite(requested) && requested > 0 ? requested : presetDefault
  return Math.max(1, Math.min(wanted, presetMax, limit))
}

/** 可信单命令绑定真实绝对路径，避免执行时再次按 PATH、别名或函数查找程序。 */
export function bindExecutable(command: string, analysis: Analysis): string {
  const executable = analysis.executables?.[0]
  if (!analysis.parseOk || analysis.compound || analysis.dynamic || !executable?.trusted || !executable.path) return command
  // 调用运算符已经显式写出程序路径；解析器把程序名藏在第一个参数里，不能再把
  // 绝对路径追加一次。
  if (/^\s*&/.test(command)) return command
  // PowerShell 包管理器垫片（npm.ps1/npm.cmd）保持原命令，让 shell 按自己的
  // 执行策略和 PATHEXT 解析；绑定脚本路径可能触发执行策略差异。
  if (!/\.(exe|com)$/i.test(executable.path)) return command
  // rustup 代理（cargo.exe -> rustup.exe）依赖 argv[0] 判断要调用哪个工具，
  // 不能把真实文件名绑回命令，否则会变成 `rustup.exe build`。
  if (normaliseExecutable(executable.command) !== normaliseExecutable(executable.path)) return command
  const parsed = analyseShellCommand(command)
  if (parsed.statements.length !== 1) return command
  const quote = (value: string): string => `'${value.replace(/'/g, "''")}'`
  return `& ${[executable.path, ...parsed.statements[0].args].map(quote).join(' ')}`
}

function verifySpec(
  spec: any,
  identity: { workspaceRoot: string },
  limit: number,
  fail: (message: string, code: string) => Error,
): void {
  if (!spec || typeof spec !== 'object') throw fail('dev_exec 已拒绝：执行器没有给出执行规格。', 'DEV_EXEC_RESOLVE_FAILED')
  if (spec.workdir !== identity.workspaceRoot) {
    throw fail('dev_exec 已拒绝：执行器会把命令启动在会话工作区之外。', 'DEV_EXEC_WORKSPACE_MISMATCH')
  }
  if (typeof spec.timeoutMs !== 'number' || !Number.isFinite(spec.timeoutMs) || spec.timeoutMs <= 0) {
    throw fail('dev_exec 已拒绝：执行器没有给出可用的超时。', 'DEV_EXEC_BAD_TIMEOUT')
  }
  if (spec.timeoutMs > limit) {
    throw fail(`dev_exec 已拒绝：解析出的超时超过了部署上限 ${limit}ms。`, 'DEV_EXEC_BAD_TIMEOUT')
  }
  if (spec.onExpiry !== 'kill') {
    throw fail('dev_exec 拒绝执行：该执行策略不会在超时后杀死命令。', 'DEV_EXEC_BAD_EXPIRY')
  }
}

/**
 * 创建把构建与缓存状态留在工作区里的预设目录。只有沙箱模式与路径检查都通过后
 * 才会调用。
 */
async function ensureDirectories(dirs: WorkspaceDirs): Promise<void> {
  const targets = [dirs.build, dirs.cache, dirs.temp, dirs.config]
  for (const target of targets) {
    await mkdir(target, { recursive: true })
  }
}

function variablesOf(config: RuntimeConfig | undefined, identity: { workspaceRoot: string }): Record<string, string> {
  const dshHome = config?.dshHome
  const userProfile = config?.userProfile
  return {
    WORKSPACE: identity.workspaceRoot,
    DSH_HOME: typeof dshHome === 'string' ? dshHome : '',
    USERPROFILE: typeof userProfile === 'string' ? userProfile : '',
  }
}

function auditIdentity(
  identity: { sessionId: string | null, agentId: string | null, callId: string | null },
  profile: string,
): Record<string, unknown> {
  return {
    sessionId: identity.sessionId,
    agentId: identity.agentId,
    callId: identity.callId,
    profile,
  }
}

/**
 * 决策标签：未接管审查时记为 `off`，否则记录实际决策。
 */
function decisionOf(decision: PolicyResult | null): string {
  return decision === null ? 'off' : decision.decision
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}
