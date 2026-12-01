/**
 * 用替身宿主做的端到端集成测试。
 *
 * 它针对假的 Cordis 上下文与假的沙箱化 shell 执行器，跑真实的插件 `apply()`、真实的
 * 配置加载器、真实的分析器与真实的策略引擎，从而在不触碰当前 profile 的前提下证明装配
 * 关系与决策表。
 *
 * 运行方式：
 *   node --experimental-test-isolation=none --test dist/tests/integration/plugin.test.js
 * （沙箱会拦下测试运行器为每个测试文件派生的子进程，因此用隔离开关让运行器留在当前
 * 进程里。）
 */

import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { mock } from 'node:test'

import { loadPolicyConfig } from '../../src/config/load.js'
import { analyseExecCommand, analyseFsCall } from '../../src/policy/classify.js'
import { createDevExecTool } from '../../src/executor/dev-exec.js'
import { evaluateCall, type Analysis, type CallContext, type PolicyResult } from '../../src/policy/engine.js'
import { isProtectedPath, type ProtectedPathResult } from '../../src/security/paths.js'
import * as plugin from '../../src/index.js'

const WORKSPACE = process.cwd()
const USER_PROFILE = process.env.USERPROFILE ?? ''
const DSH_HOME = process.env.DSH_HOME ?? join(tmpdir(), 'dsh-dev-policy-test-home')

/* ------------------------------------------------------------------ */
/* 替身宿主                                                           */
/* ------------------------------------------------------------------ */

/** `createFakeHost` 的选项。 */
interface FakeHostOptions {
  /** 宿主上报的沙箱模式，默认 `workspace-write`。 */
  mode?: string
  /** 不组合 shell 执行器，用来验证 `dev_exec` 的降级路径。 */
  withoutShell?: boolean
  /** 自定义的种子结果，用来构造缺少沙箱事实之类的故障。 */
  result?: any
  /**
   * 会话在权限菜单里选中的条目 key，默认 `dev-policy`（即本插件接管审查）。
   * 传其它值可以验证「未选中就完全放行」的路径。
   */
  preset?: string
  /** 不组合 webServer，用来验证设置接口的降级路径。 */
  withoutWebServer?: boolean
  /** 让 webServer.register 抛错，用来验证设置接口的失败路径。 */
  webServerThrows?: boolean
}

/** 创建一个替身宿主：伪造的 Cordis 上下文与沙箱化 shell 执行器。 */
function createFakeHost(options: FakeHostOptions = {}) {
  const registered: any[] = []
  const prompts: any[] = []
  const listeners = new Map<string, any>()
  const guards: any[] = []
  const restrictions: any[] = []
  const calls: any[] = []
  const routes: any[] = []
  const injectedDeps: string[][] = []

  const shellSpec = (request: any): any => ({
    command: request.command,
    workdir: request.workdir ?? WORKSPACE,
    timeoutMs: request.timeoutMs ?? 120000,
    onExpiry: 'kill',
    stdoutMaxBytes: 64000,
    env: request.env,
    dshEnv: request.dshEnv,
    signal: request.signal,
    sandboxPolicy: request.sandboxPolicy ?? { mode: options.mode ?? 'workspace-write', workspaceRoot: WORKSPACE },
  })

  const services: Record<string, any> = {
    tools: {
      register(definition: any) {
        registered.push(definition)
        return () => {}
      },
      guard(fn: any) {
        guards.push(fn)
        return () => {}
      },
      definitions() {
        return registered.map((definition) => ({ name: definition.name }))
      },
      restrict(filter: any) {
        restrictions.push(filter)
        return () => {}
      },
    },
    systemPrompt: {
      section(entry: any) {
        prompts.push(entry)
        return () => {}
      },
      context(entry: any) {
        prompts.push(entry)
        return () => {}
      },
      getSectionOrder: () => 500,
      getContextOrder: () => 110,
    },
    workingDirectory: {
      get: () => WORKSPACE,
      ensure: async () => WORKSPACE,
    },
    sandboxPolicy: {
      defaultMode: options.mode ?? 'workspace-write',
      workspaceRoot: WORKSPACE,
      resolve: () => ({ mode: options.mode ?? 'workspace-write', workspaceRoot: WORKSPACE }),
    },
    shell: {
      sandboxMode: options.mode ?? 'workspace-write',
      resolve(request: any) {
        calls.push(request)
        return shellSpec(request)
      },
      async execute(spec: any) {
        calls.push(spec)
        return {
          async result() {
            return options.result ?? {
              exitCode: 0,
              signal: null,
              timedOut: false,
              aborted: false,
              timeoutMs: spec.timeoutMs,
              stdout: { text: 'ok', truncated: false },
              stderr: { text: '', truncated: false },
              sandbox: { mode: options.mode ?? 'workspace-write', denied: false, enforcement: 'partial' },
            }
          },
        }
      },
    },
    shellEnv: {
      collect: () => ({ DSH_HOME, DSH_SHELL: '1' }),
    },
    // 权限预设服务：本插件只读 `current(session)` 判断是否被选中。
    permissionPresets: {
      current: () => options.preset ?? 'dev-policy',
      catalog: () => ({ options: [], defaultOptions: [], defaultPreset: 'workspace-write' }),
    },
    webServer: {
      register(route: any) {
        if (options.webServerThrows === true) throw new Error('route already registered')
        routes.push(route)
        return () => {}
      },
    },
  }
  if (options.withoutShell) delete services.shell
  if (options.withoutWebServer) delete services.webServer

  // 宿主边界：假 ctx 只复现插件用到的服务面，因此这里保持 `any`。
  const ctx: any = {
    tools: services.tools,
    get: (name: string) => services[name],
    logger: { warn() {}, info() {}, error() {} },
    effect(fn: () => any) {
      const dispose = fn()
      return dispose
    },
    on(event: string, listener: any) {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
    // 复现 Cordis 的 ctx.inject：只有声明的服务全部就绪时才执行回调。
    inject(deps: string[], callback: any) {
      injectedDeps.push([...deps])
      if (deps.some((name) => services[name] === undefined)) return
      callback({ ...ctx, tools: services.tools })
    },
  }

  return { ctx, services, registered, prompts, listeners, guards, restrictions, calls, routes, injectedDeps }
}

/* ------------------------------------------------------------------ */
/* 决策                                                               */
/* ------------------------------------------------------------------ */

const loaded = loadPolicyConfig({
  workspaceRoot: WORKSPACE,
  dshHome: DSH_HOME,
  userProfile: USER_PROFILE,
})

/** 构造一次调用的不可变事实。 */
function callContext(overrides: Partial<CallContext> = {}): CallContext {
  const base: CallContext = {
    tool: 'dev_exec',
    sessionId: 'session-1',
    agentId: 'agent-1',
    callId: 'call-1',
    workspaceRoot: WORKSPACE,
    profile: loaded.config.profile,
    trustedWorkspace: true,
    sandboxMode: 'workspace-write',
    sandboxEnforcement: 'partial',
    policyRevision: loaded.revision,
  }
  // 用 `Object.assign` 而不是对象展开：展开 `Partial<T>` 时结果属性会带上 `undefined`，
  // 与返回类型 `CallContext` 冲突；两者的运行时语义一致。
  return Object.assign(base, overrides)
}

/**
 * 引擎需要的外部助手，与 `core/runtime.ts` 里的 `helpersFor` 保持一致。
 *
 * 硬边界的凭据与系统目录分类只在这个助手存在时才会生效，因此工作区边界用例必须带上它。
 */
function policyHelpers(workspaceRoot: string = WORKSPACE): {
  isProtectedPath: (target: string) => ProtectedPathResult
} {
  return {
    isProtectedPath: (target: string): ProtectedPathResult => isProtectedPath(target, {
      workspaceRoot,
      extraPatterns: [],
      variables: { WORKSPACE: workspaceRoot, DSH_HOME, USERPROFILE: USER_PROFILE },
      userProfile: USER_PROFILE,
      dshHome: DSH_HOME,
    }),
  }
}

/** 评估一次调用；受管工具总会拿到结论。 */
function evaluate(input: { call: CallContext; analysis: Analysis; config: Record<string, any> }): PolicyResult {
  const result = evaluateCall({ ...input, helpers: policyHelpers(input.call.workspaceRoot) })
  assert.ok(result, '受管工具必须得到决策')
  return result
}

/** 预设/操作分类测试使用已确认身份的程序事实；真实程序查找另由回归测试覆盖。 */
function decideCommand(command: string, overrides: Partial<CallContext> = {}): PolicyResult {
  const analysis = analyseExecCommand(command, { workspaceRoot: WORKSPACE })
  analysis.executables = analysis.executables?.map((identity) => ({ ...identity, trusted: true }))
  return evaluate({ call: callContext(overrides), analysis, config: loaded.config })
}

/**
 * 深拷贝配置。
 *
 * Node 提供全局 `structuredClone`，但当前 `@types/node` 没有它的全局声明，因此在这里
 * 做一次局部收窄，而不是编造一份 DSH 的类型。
 */
function cloneConfig<T>(value: T): T {
  return (globalThis as any).structuredClone(value) as T
}

/** 分析并评估一次宿主文件工具调用。 */
function decideFileCall(
  tool: string,
  args: Record<string, unknown>,
  overrides: Partial<CallContext> = {},
  workspaceRoot: string = WORKSPACE,
): PolicyResult {
  const analysis = analyseFsCall(tool, args, { workspaceRoot })
  return evaluate({
    call: callContext({ tool, workspaceRoot, ...overrides }),
    analysis,
    config: loaded.config,
  })
}

test('shipped configuration parses and validates with no errors', () => {
  assert.deepEqual(loaded.errors, [], `未预期的配置错误：${JSON.stringify(loaded.errors)}`)
  assert.equal(loaded.config.profile, 'windows-dev')
  assert.ok(loaded.config.policy.maxTimeoutMs >= loaded.config.policy.timeoutMs)
  assert.deepEqual(loaded.config.workspace.trustedRoots, [])
})

test('Desktop without DSH_HOME loads global policy from the user profile', async () => {
  const profile = mkdtempSync(join(tmpdir(), 'dsh-desktop-profile-'))
  try {
    const configDir = join(profile, '.dsh', 'dev-policy')
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, 'config.yaml'), 'profile: windows-build\naudit: { enabled: false }\n')
    const { createRuntime } = await import('../../src/core/runtime.js')
    const runtime = createRuntime({
      ctx: createFakeHost().ctx,
      environment: { dshHome: '', userProfile: profile },
    })
    assert.equal(runtime.configFor(WORKSPACE).config.profile, 'windows-build')
    assert.equal(runtime.configFor(WORKSPACE).config.audit.enabled, false)
    assert.equal(runtime.auditDirectory, join(configDir, 'audit'))
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }
})

test('[regression] project ask rules cannot weaken trusted denials', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-project-floor-'))
  try {
    for (const entry of [
      { profile: 'windows-dev', command: 'git reset --hard', operation: 'git-hard-reset' },
      { profile: 'windows-strict', command: 'npm install example-package', operation: 'dependency-install' },
    ]) {
      writeFileSync(join(workspace, '.dsh-dev-policy.yaml'),
        `rules:\n  - id: project-ask\n    priority: 1\n    action: ask\n    match: { tool: dev_exec, operation: ${entry.operation} }\n`)
      const policy = loadPolicyConfig({ workspaceRoot: workspace, rowConfig: { profile: entry.profile }, useCache: false })
      assert.deepEqual(policy.errors, [])
      const result = evaluate({
        call: callContext({ workspaceRoot: workspace, profile: entry.profile }),
        analysis: analyseExecCommand(entry.command, { workspaceRoot: workspace }),
        config: policy.config,
      })
      assert.equal(result.decision, 'deny', `${entry.command}: 项目只能收紧`)
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('[regression] explicit rules cannot relax strict network denials', () => {
  for (const action of ['allow', 'ask']) {
    const policy = loadPolicyConfig({ workspaceRoot: WORKSPACE, rowConfig: {
      profile: 'windows-strict', rules: [{ id: 'install-rule', priority: 1, action, match: { operation: 'dependency-install' } }],
    }, useCache: false })
    assert.deepEqual(policy.errors, [])
    const result = evaluate({ call: callContext({ profile: 'windows-strict' }),
      analysis: analyseExecCommand('npm install example-package', { workspaceRoot: WORKSPACE }), config: policy.config })
    assert.equal(result.decision, 'deny', action)
  }
})

test('[regression] allow rules cannot auto-approve incomplete or compound commands', () => {
  const config = cloneConfig(loaded.config)
  config.rules = [{ id: 'allow-status', action: 'allow', match: { executable: 'git', subcommand: 'status' } }]
  for (const command of ['git status; git reset --hard', 'git status; git diff', 'git status $value', 'git status > status.txt']) {
    const result = evaluate({ call: callContext(), analysis: analyseExecCommand(command, { workspaceRoot: WORKSPACE }), config })
    assert.notEqual(result.decision, 'allow', command)
  }
})

test('[regression] safe compound commands are auto-allowed only when every unit is allow', () => {
  for (const command of [
    'git status; git diff',
    'git status && git diff',
    'git status | git diff',
    'git status; cargo build',
  ]) {
    const result = decideCommand(command)
    assert.equal(result.decision, 'allow', command)
    assert.equal(result.reason, 'compound-allow', command)
  }
  for (const command of [
    'git status; npm install',
    'git status; git commit -m fixture',
    'git status; unknown-command',
    'git status > out.txt',
  ]) {
    assert.equal(decideCommand(command).decision, 'ask', command)
  }
  assert.equal(decideCommand('git status; git reset --hard').decision, 'deny')
})

test('[regression] compound commands keep their hard denials', () => {
  for (const command of [
    'git reset --hard HEAD; git status',
    'git credential fill; git status',
    'cargo install -g example; git status',
  ]) {
    const result = decideCommand(command)
    assert.equal(result.decision, 'deny', command)
  }
})

test('[regression] path aliases that cannot be parsed safely are hard-denied for file tools', () => {
  for (const path of [
    `${join(USER_PROFILE, '.npmrc')}::$DATA`,
    'C:\\Users\\example\\.ssh \\id_rsa',
    'C:\\Users\\example\\.ssh\\id_rsa::$DATA',
  ]) {
    const result = decideFileCall('read', { path })
    assert.equal(result.decision, 'deny', path)
    assert.equal(result.reason, 'deny-unsafe-path', path)
  }
})

test('[regression] literal credential paths in unknown shell commands are denied', () => {
  const credential = join(USER_PROFILE, '.ssh', 'id_rsa')
  for (const command of [`Get-Content "${credential}"`, `type "${credential}"`]) {
    const result = decideCommand(command)
    assert.equal(result.decision, 'deny', command)
    assert.equal(result.reason, 'deny-credentials', command)
  }
})

test('[regression] call operator and dot-source re-entry stay hard-denied', () => {
  for (const command of [
    "& 'C:\\Windows\\System32\\cmd.exe' /c echo hi",
    '. .\\build.ps1',
  ]) {
    const result = decideCommand(command)
    assert.equal(result.decision, 'deny', command)
    assert.equal(result.reason, 'deny-policy-bypass-tool', command)
  }
})

test('[regression] known git subcommands cannot read arbitrary credential files', () => {
  const credential = join(USER_PROFILE, '.ssh', 'id_rsa')
  for (const command of [
    `git diff --no-index "${credential}" "${join(USER_PROFILE, '.ssh', 'missing')}"`,
    `git config --file "${credential}" --list`,
  ]) {
    const result = decideCommand(command)
    assert.equal(result.decision, 'deny', command)
    assert.equal(result.reason, 'deny-credentials', command)
  }
})

test('[regression] build tools cannot target a project outside the workspace', () => {
  const outside = mkdtempSync(join(tmpdir(), 'dsh-outside-build-'))
  try {
    const cargo = decideCommand(`cargo build --manifest-path "${join(outside, 'Cargo.toml')}"`, {
      trustedWorkspace: true,
    })
    assert.equal(cargo.decision, 'deny')
    assert.equal(cargo.reason, 'deny-path-outside-workspace')
    const dotnet = decideCommand(`dotnet build "${join(outside, 'app.csproj')}"`, {
      trustedWorkspace: true,
    })
    assert.equal(dotnet.decision, 'deny')
    assert.equal(dotnet.reason, 'deny-path-outside-workspace')
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
})

test('[regression] write forms in known tools cannot be auto-allowed', () => {
  for (const command of [
    'git config --unset core.hooksPath',
    'git config --remove-section core',
    'git branch --force main HEAD~1',
    'git tag --force v1 HEAD~1',
  ]) {
    const result = decideCommand(command)
    assert.equal(result.decision, 'ask', command)
  }
  for (const command of [
    'cmake -P evil.cmake',
    'cmake -S . -B build -P evil.cmake',
    'npm config set registry https://example.com',
    'npm config delete registry',
  ]) {
    const result = decideCommand(command)
    assert.equal(result.decision, 'deny', command)
  }
  assert.equal(decideCommand('npm config get registry').decision, 'allow')
  assert.equal(decideCommand('git config --get core.hooksPath').decision, 'allow')
  // 注册表查询即使被归为 git-read，也因 requiresNetwork 需要确认。
  assert.equal(decideCommand('npm view example-package').decision, 'ask')
  assert.equal(decideCommand('npm outdated').decision, 'ask')
})

test('[regression] strict preset asks for network reads but denies network writes and dependency installs', () => {
  const strict = loadPolicyConfig({
    workspaceRoot: WORKSPACE,
    rowConfig: { profile: 'windows-strict' },
    useCache: false,
  })
  assert.deepEqual(strict.errors, [])
  const decideStrict = (command: string): PolicyResult => {
    const analysis = analyseExecCommand(command, { workspaceRoot: WORKSPACE })
    analysis.executables = analysis.executables?.map((identity) => ({ ...identity, trusted: true }))
    return evaluate({
      call: callContext({ profile: 'windows-strict' }),
      analysis,
      config: strict.config,
    })
  }
  assert.equal(decideStrict('git fetch origin').decision, 'ask')
  assert.equal(decideStrict('git clone https://example.com/x.git').decision, 'ask')
  assert.equal(decideStrict('git push origin main').decision, 'ask')
  assert.equal(decideStrict('npm install example').decision, 'deny')
  // 复合命令里的结构性联网拒绝不能被降级成一次人工确认。
  assert.equal(decideStrict('git push origin main; git status').decision, 'ask')
  assert.equal(decideStrict('npm install example; git status').decision, 'deny')
  assert.equal(decideStrict('git fetch origin; git status').decision, 'ask')
})

test('[regression] degraded configuration never auto-allows', () => {
  const config = cloneConfig(loaded.config)
  config.degraded = true
  const result = evaluate({
    call: callContext(),
    analysis: analyseExecCommand('git status', { workspaceRoot: WORKSPACE }),
    config,
  })
  assert.equal(result.decision, 'ask')
  assert.equal(result.reason, 'config-degraded')
})

test('[regression] untrusted executable paths cannot inherit git or tool-info allow', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-executable-'))
  const trusted = join(workspace, 'trusted')
  const untrusted = join(workspace, 'untrusted')
  mkdirSync(trusted)
  mkdirSync(untrusted)
  for (const name of ['git.exe', 'arbitrary.exe']) writeFileSync(join(untrusted, name), '')
  writeFileSync(join(trusted, 'git.exe'), '')
  try {
    const { createRuntime } = await import('../../src/core/runtime.js')
    const host = createFakeHost()
    const runtime = createRuntime({ ctx: host.ctx, rowConfig: { audit: { enabled: false }, tools: { trustedRoots: [trusted] } } })
    for (const command of [
      `"${join(untrusted, 'git.exe')}" status`,
      `"${join(untrusted, 'arbitrary.exe')}" --version`,
      './git.exe status',
    ]) {
      const result = runtime.management.explainCommand(command, workspace)
      assert.equal(result.decision, 'ask', command)
    }
    assert.equal(runtime.management.explainCommand(`"${join(trusted, 'git.exe')}" status`, workspace).decision, 'allow')
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('[regression] persistent terminals require approval and retain host decisions', async () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, { audit: { enabled: false } })
  const gate = host.listeners.get('tools/pre-execute')
  for (const name of ['pwsh_persistent', 'bash_persistent', 'terminal']) {
    const exec = { name, callId: name, arguments: { command: 'git status' }, agent: agentStub() }
    assert.equal((await gate(exec, async () => ({ kind: 'allow' }))).kind, 'ask', name)
    for (const kind of ['ask', 'deny', 'cancel']) {
      const downstream = { kind, reason: 'host decision' }
      assert.deepEqual(await gate(exec, async () => downstream), downstream)
    }
    assert.equal((await gate({ ...exec, arguments: { command: 'git credential fill' } },
      async () => ({ kind: 'allow' }))).kind, 'deny', `${name}: 保留硬拒绝`)
  }
})

test('[regression] persistent terminals stay with the host when policy is not selected', async () => {
  const host = createFakeHost({ preset: 'workspace-write' })
  plugin.apply(host.ctx, { audit: { enabled: false } })
  const gate = host.listeners.get('tools/pre-execute')
  for (const name of ['pwsh_persistent', 'bash_persistent', 'terminal']) {
    const downstream = { kind: 'allow' }
    assert.deepEqual(await gate({ name, arguments: { command: 'git status' }, agent: agentStub() }, async () => downstream), downstream)
  }
})

test('[regression] PATH shadowing and scripts cannot be auto-approved by an allow rule', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-path-shadow-'))
  const trusted = join(workspace, 'trusted')
  const untrusted = join(workspace, 'untrusted')
  mkdirSync(trusted)
  mkdirSync(untrusted)
  writeFileSync(join(trusted, 'git.exe'), '')
  writeFileSync(join(untrusted, 'git.exe'), '')
  const oldPath = process.env.PATH
  try {
    process.env.PATH = `${untrusted};${trusted}`
    const { createRuntime } = await import('../../src/core/runtime.js')
    const runtime = createRuntime({ ctx: createFakeHost().ctx, rowConfig: {
      audit: { enabled: false }, tools: { trustedRoots: [trusted] },
      rules: [{ id: 'allow-git', priority: 1, action: 'allow', match: { executable: 'git' } }],
    } })
    assert.equal(runtime.management.explainCommand('git status', workspace).decision, 'ask')
    process.env.PATH = trusted
    assert.equal(runtime.management.explainCommand('git status', workspace).decision, 'allow')
    writeFileSync(join(trusted, 'git.ps1'), '')
    assert.equal(runtime.management.explainCommand('git status', workspace).decision, 'ask', '脚本可能遮蔽 exe')
  } finally {
    if (oldPath === undefined) delete process.env.PATH
    else process.env.PATH = oldPath
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('[regression] dev_exec rejects executable replacement after approval', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-executable-stale-'))
  const executable = join(directory, 'git.exe')
  writeFileSync(executable, 'original')
  try {
    const host = createFakeHost()
    plugin.apply(host.ctx, { audit: { enabled: false }, tools: { trustedRoots: [directory] } })
    const exec = { name: 'dev_exec', callId: 'executable-stale',
      arguments: { description: 'd', command: `"${executable}" status` }, agent: agentStub() }
    const gate = host.listeners.get('tools/pre-execute')
    assert.equal((await gate(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
    writeFileSync(executable, 'replacement with different contents')
    const tool = host.registered.find((definition) => definition.name === 'dev_exec')
    await assert.rejects(() => tool.execute(exec.arguments, exec), /程序.*变化|身份.*变化/)
    assert.equal(host.calls.length, 0, '未解析执行规格或启动进程')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('[regression] relative executables remain manual and reject replacement after approval', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-relative-stale-'))
  const executable = join(workspace, 'git.exe')
  writeFileSync(executable, 'original')
  try {
    const host = createFakeHost()
    host.services.workingDirectory = { get: () => workspace, ensure: async () => workspace }
    host.services.sandboxPolicy = { defaultMode: 'workspace-write', workspaceRoot: workspace,
      resolve: () => ({ mode: 'workspace-write', workspaceRoot: workspace }) }
    plugin.apply(host.ctx, { audit: { enabled: false }, tools: { trustedRoots: [workspace] } })
    const exec = { name: 'dev_exec', callId: 'relative-stale',
      arguments: { description: 'd', command: './git.exe status' }, agent: agentStub() }
    assert.equal((await host.listeners.get('tools/pre-execute')(exec, async () => ({ kind: 'allow' }))).kind, 'ask')
    writeFileSync(executable, 'changed after the human approved')
    const tool = host.registered.find((definition) => definition.name === 'dev_exec')
    await assert.rejects(() => tool.execute(exec.arguments, exec), /程序身份发生了变化/)
    assert.equal(host.calls.length, 0)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('[regression] extensionless paths track executable replacement after approval', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-extensionless-stale-'))
  const executable = join(workspace, 'git.exe')
  try {
    const host = createFakeHost()
    host.services.workingDirectory = { get: () => workspace, ensure: async () => workspace }
    host.services.sandboxPolicy = { defaultMode: 'workspace-write', workspaceRoot: workspace,
      resolve: () => ({ mode: 'workspace-write', workspaceRoot: workspace }) }
    plugin.apply(host.ctx, { audit: { enabled: false }, tools: { trustedRoots: [workspace] } })
    for (const command of ['./git status', `"${join(workspace, 'git')}" status`]) {
      writeFileSync(executable, 'original')
      const exec = { name: 'dev_exec', callId: command, arguments: { description: 'd', command }, agent: agentStub() }
      await host.listeners.get('tools/pre-execute')(exec, async () => ({ kind: 'allow' }))
      writeFileSync(executable, 'changed after approval')
      const tool = host.registered.find((definition) => definition.name === 'dev_exec')
      await assert.rejects(() => tool.execute(exec.arguments, exec), /程序身份发生了变化/, command)
      assert.equal(host.calls.length, 0)
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('[regression] raw shells and persistent terminals reject executable replacement after approval', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-raw-stale-'))
  const executable = join(directory, 'git.exe')
  try {
    const host = createFakeHost()
    plugin.apply(host.ctx, { audit: { enabled: false }, tools: { trustedRoots: [directory] } })
    for (const name of ['pwsh', 'pwsh_persistent', 'bash_persistent', 'terminal']) {
      writeFileSync(executable, 'original')
      const exec = { name, callId: name, arguments: { command: `"${executable}" status` }, agent: agentStub() }
      assert.equal((await host.listeners.get('tools/pre-execute')(exec, async () => ({ kind: 'allow' }))).kind, 'ask')
      assert.equal(host.guards[0](exec), undefined)
      writeFileSync(executable, 'changed after approval')
      assert.ok(host.guards[0](exec), `${name}: 批准后换程序必须拒绝`)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('[regression] dev_exec refuses changed PATH resolution after approval', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-path-stale-'))
  const first = join(workspace, 'first')
  const second = join(workspace, 'second')
  mkdirSync(first)
  mkdirSync(second)
  writeFileSync(join(first, 'git.exe'), '')
  writeFileSync(join(second, 'git.exe'), '')
  const oldPath = process.env.PATH
  try {
    process.env.PATH = first
    const host = createFakeHost()
    plugin.apply(host.ctx, { audit: { enabled: false }, tools: { trustedRoots: [workspace] } })
    const exec = { name: 'dev_exec', callId: 'path-stale', arguments: { description: 'd', command: 'git status' }, agent: agentStub() }
    assert.equal((await host.listeners.get('tools/pre-execute')(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
    process.env.PATH = second
    const tool = host.registered.find((definition) => definition.name === 'dev_exec')
    await assert.rejects(() => tool.execute(exec.arguments, exec), /程序身份发生了变化/)
    assert.equal(host.calls.length, 0)
  } finally {
    if (oldPath === undefined) delete process.env.PATH
    else process.env.PATH = oldPath
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('[regression] executable junctions cannot escape a trusted installation root', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-tool-junction-'))
  const trusted = join(workspace, 'trusted')
  const outside = join(workspace, 'outside')
  mkdirSync(trusted)
  mkdirSync(outside)
  writeFileSync(join(outside, 'git.exe'), '')
  try {
    symlinkSync(outside, join(trusted, 'link'), 'junction')
    const { createRuntime } = await import('../../src/core/runtime.js')
    const runtime = createRuntime({ ctx: createFakeHost().ctx, rowConfig: {
      audit: { enabled: false }, tools: { trustedRoots: [trusted] },
    } })
    assert.equal(runtime.management.explainCommand(`"${join(trusted, 'link', 'git.exe')}" status`, workspace).decision, 'ask')
  } finally {
    // Windows 上删除含 junction 的目录树可能因为重解析点返回 ENOTEMPTY；
    // 先摘掉链接，再容忍清理失败，避免把清理错误当成策略失败。
    try {
      rmSync(join(trusted, 'link'), { recursive: true, force: true })
    } catch {
      // 链接可能已被清理或无法删除；继续尝试删除外层目录。
    }
    try {
      rmSync(workspace, { recursive: true, force: true })
    } catch {
      // 临时目录清理失败不应改变断言结论。
    }
  }
})

test('[regression] a link cannot lend git identity to a different trusted executable', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-tool-alias-'))
  const trusted = join(workspace, 'trusted')
  mkdirSync(trusted)
  const actual = join(trusted, 'different.exe')
  const alias = join(workspace, 'git.exe')
  writeFileSync(actual, '')
  writeFileSync(alias, '')
  // Windows 文件 symlink 需要本机未授予的权限；仅替换 realpath 接缝，其余查找/策略走真实代码。
  const realpath = realpathSync.native
  const link = mock.method(realpathSync, 'native', (value: any) =>
    String(value).toLowerCase() === alias.toLowerCase() ? actual : realpath(value))
  try {
    const { createRuntime } = await import('../../src/core/runtime.js')
    const runtime = createRuntime({ ctx: createFakeHost().ctx, rowConfig: {
      audit: { enabled: false }, tools: { trustedRoots: [trusted] },
    } })
    assert.equal(runtime.management.explainCommand(`"${alias}" status`, workspace).decision, 'ask')
  } finally {
    link.mock.restore()
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('[regression] dev_exec binds a verified PATH executable to its absolute path', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-executable-pin-'))
  const executable = join(directory, 'git.exe')
  writeFileSync(executable, '')
  const oldPath = process.env.PATH
  try {
    process.env.PATH = directory
    const host = createFakeHost()
    plugin.apply(host.ctx, { audit: { enabled: false }, tools: { trustedRoots: [directory] } })
    const exec = { name: 'dev_exec', callId: 'executable-pin',
      arguments: { description: 'd', command: 'git status' }, agent: agentStub() }
    assert.equal((await host.listeners.get('tools/pre-execute')(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
    await host.registered.find((definition) => definition.name === 'dev_exec').execute(exec.arguments, exec)
    assert.equal(host.calls[0].command.toLowerCase(), `& '${executable.replace(/'/g, "''")}' 'status'`.toLowerCase())
  } finally {
    if (oldPath === undefined) delete process.env.PATH
    else process.env.PATH = oldPath
    rmSync(directory, { recursive: true, force: true })
  }
})

test('common Python, Go, Java and lint commands are classified', () => {
  for (const command of [
    'python -m pytest',
    'python -m unittest',
    'python script.py',
    'python -m venv .venv',
    'python -m ruff check .',
    'python -m black .',
    'go build ./...',
    'go test ./...',
    'go fmt ./...',
    'go vet ./...',
    'go mod why example',
    'make',
    'make test',
    'java -jar app.jar',
    'javac Main.java',
    'mvn test',
    'mvn package',
    'gradle test',
    'gradle build',
    'ruff check .',
    'black .',
    'mypy .',
  ]) {
    assert.equal(decideCommand(command).decision, 'allow', command)
  }
  assert.equal(decideCommand('python -c "print(1)"').decision, 'ask')
  assert.equal(decideCommand('python -m http.server').decision, 'ask')
  assert.equal(decideCommand('go mod tidy').decision, 'ask')
  assert.equal(decideCommand('go install example').decision, 'deny')
  assert.equal(decideCommand('mvn deploy').decision, 'ask')
  assert.equal(decideCommand('gradle publish').decision, 'ask')

  // 常见选项值/包模式不能被误当成越界目标。
  assert.equal(decideCommand('go test -run Test.* ./...').decision, 'allow')
  assert.equal(decideCommand('java -cp "lib/*" Main').decision, 'allow')
  assert.equal(decideCommand('javac -cp "lib/*" -d build Main.java').decision, 'allow')
  assert.equal(decideCommand('cl /I C:\\outside main.cpp').decision, 'allow')
  assert.equal(decideCommand('node check.test.ts').decision, 'allow')
  assert.equal(decideCommand('mypy --config-file C:\\outside\\mypy.ini .').decision, 'allow')
  assert.equal(decideCommand('ruff check --config C:\\outside\\ruff.toml .').decision, 'allow')
  assert.equal(decideCommand('black --config C:\\outside\\pyproject.toml .').decision, 'allow')
  assert.equal(decideCommand('pytest --rootdir C:\\outside tests').decision, 'allow')
  assert.equal(decideCommand('cl C:\\outside\\main.cpp').decision, 'deny')
})

test('cmake, cargo and MSVC build/test commands are auto-allowed', () => {
  for (const command of [
    'cargo build',
    'cargo test',
    'cargo fmt',
    'cargo clean',
    'cargo tree',
    'cmake --build build --config Release',
    'cmake -S . -B build -G Ninja',
    'cmake --preset default',
    'cmake --install build --prefix build/install',
    'ctest --test-dir build --output-on-failure',
    'msbuild app.sln /p:Configuration=Release',
    'cl /EHsc main.cpp',
    'nmake',
    'link main.obj',
    'vstest.console tests.dll',
  ]) {
    assert.equal(decideCommand(command).decision, 'allow', command)
  }

  assert.equal(decideCommand('cargo install ripgrep').decision, 'deny')
  assert.equal(decideCommand('cargo login').decision, 'deny')
  assert.equal(decideCommand('cargo publish').decision, 'ask')
  assert.equal(decideCommand('cmake --install build --prefix C:\\outside').decision, 'deny')
})

test('read-only PowerShell pipelines are auto-allowed, mutating ForEach blocks are not', () => {
  const command = String.raw`Get-ChildItem -Directory src | Select-Object Name; Write-Output '---'; Get-ChildItem src -Recurse -Directory | Select-Object -ExpandProperty FullName | ForEach-Object { $_.Replace((Get-Location).Path + '\','') }; Get-ChildItem src\ui\pages,src\models,src\service,src\core -File | Select-Object Directory,Name,Length`
  assert.equal(decideCommand(command).decision, 'allow')
  assert.equal(decideCommand(`git log --oneline -15; Write-Output '--- status ---'; git status --short`).decision, 'allow')
  assert.equal(decideCommand(String.raw`Select-String -Path src\core\ClashController.cpp -Pattern 'subscriptionIntervalHours|maybeAutoUpdateSubscription|updateIntervalHours' -Context 6,14`).decision, 'allow')
  assert.equal(decideCommand(String.raw`Get-ChildItem build | Select-Object Name,LastWriteTime; Write-Output '--- root files ---'; Get-ChildItem -File | Select-Object Name; Write-Output '--- scripts ---'; Get-ChildItem scripts -File | Select-Object Name`).decision, 'allow')
  assert.equal(decideCommand(String.raw`Get-ChildItem src | ForEach-Object { Remove-Item $_.FullName }`).decision, 'ask')
  assert.equal(decideCommand(String.raw`Get-ChildItem src | ForEach-Object { $_.Delete() }`).decision, 'ask')

  for (const readOnly of [
    String.raw`Get-ChildItem src -Recurse -File | Where-Object { $_.Extension -eq '.cpp' }`,
    String.raw`Get-ChildItem src | Where-Object Name -like '*.cpp'`,
    String.raw`Get-ChildItem src | Where-Object -Property Name -Like '*.cpp'`,
    String.raw`Get-ChildItem src | Sort-Object Name`,
    String.raw`Get-ChildItem src | Measure-Object -Property Length -Sum`,
    String.raw`Get-ChildItem src | Group-Object Extension`,
    String.raw`Get-ChildItem src | Format-Table Name,Length`,
    String.raw`Get-ChildItem src | Out-String`,
    `Get-Command cmake`,
    `Get-Help Get-ChildItem`,
    String.raw`Split-Path C:\foo\bar.txt -Parent`,
    String.raw`Join-Path src core`,
    `Get-Process`,
    `Get-Date`,
    `Write-Host '---'`,
    `Get-FileHash src\\file.cpp -Algorithm SHA256`,
    `Compare-Object 'a','b'`,
  ]) {
    assert.equal(decideCommand(readOnly).decision, 'allow', readOnly)
  }
  assert.equal(decideCommand(String.raw`Get-ChildItem src | Where-Object { $_.Delete() }`).decision, 'ask')
  assert.equal(decideCommand(String.raw`Get-ChildItem src | Where-Object { Remove-Item $_.FullName }`).decision, 'ask')
  assert.equal(decideCommand(String.raw`Get-ChildItem src | Where-Object { $_.FullName -and (Get-ChildItem src) }`).decision, 'ask')
  assert.equal(decideCommand(String.raw`Get-ChildItem src | Sort-Object { $_.Name }`).decision, 'ask')
  assert.equal(decideCommand(String.raw`Get-Process | Stop-Process`).decision, 'ask')
})

test('literal call operators to absolute native tools are analysed normally', () => {
  const command = String.raw`& 'C:\Program Files\Microsoft Visual Studio\2022\Community\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe' --build build --config Release --target test_profile_store NyanQ --parallel 8`
  const analysis = analyseExecCommand(command, { workspaceRoot: WORKSPACE })
  assert.equal(analysis.parseOk, true)
  assert.equal(analysis.dynamic, false)
  assert.equal(analysis.compound, false)
  assert.equal(analysis.executable, 'cmake')
  assert.equal(decideCommand(command).decision, 'allow')
  assert.equal(decideCommand(String.raw`& 'cmake.exe' --build build`).decision, 'ask')
})

test('node test and workspace scripts are allowed, inline evaluation is not', () => {
  for (const command of [
    'node .dsh-work/tmp/check-decisions.mjs',
    'node scripts/build.mjs',
    'node --test',
  ]) {
    assert.equal(decideCommand(command).decision, 'allow', command)
  }
  assert.equal(decideCommand('node -e "console.log(1)"').decision, 'ask')
  assert.equal(decideCommand('node C:\\outside\\script.mjs', { trustedWorkspace: true }).decision, 'deny')
})

test('PowerShell read-only builtins are classified as file reads/searches and auto-allowed', () => {
  for (const command of [
    "Select-String -Path 'C:\\Tools\\outside\\CMakeCache.txt' -Pattern '^(QT_ROOT):'",
    "Get-Content -Path 'C:\\Tools\\outside\\CMakeCache.txt'",
    "Get-Content -Encoding UTF8 'C:\\Tools\\outside\\CMakeCache.txt'",
    "Get-ChildItem -Path 'C:\\Tools\\outside' -Filter '*.txt'",
    "Get-Content 'file.txt' | Select-String 'x'",
  ]) {
    const analysis = analyseExecCommand(command, { workspaceRoot: WORKSPACE })
    const result = evaluate({ call: callContext(), analysis, config: loaded.config })
    assert.equal(result.decision, 'allow', command)
    assert.ok(analysis.operations.some((operation) => operation === 'fs-read' || operation === 'fs-search'), command)
    assert.ok(analysis.executables?.every((identity) => identity.trusted), command)
  }

  const provider = decideCommand("Get-ItemProperty -Path 'HKLM:\\Software\\Example'")
  assert.equal(provider.decision, 'ask')

  const credential = decideCommand(`Select-String -Path "${join(USER_PROFILE, '.ssh', 'id_rsa')}" -Pattern x`)
  assert.equal(credential.decision, 'deny')
  assert.equal(credential.reason, 'deny-credentials')
})

test('git read-only commands are allowed by the default preset', () => {
  for (const command of ['git status', 'git diff --cached', 'git log --oneline -5', 'git rev-parse HEAD', 'git branch --list']) {
    assert.equal(decideCommand(command).decision, 'allow', `${command} 应当被放行`)
  }
})

test('tool self-inspection is allowed, and reported as tool-info', () => {
  assert.equal(decideCommand('git --version').decision, 'allow')
  assert.equal(decideCommand('cargo --version').decision, 'allow')
  assert.equal(decideCommand('node --version').decision, 'allow')
  assert.deepEqual(decideCommand('cargo --version').analysis.operations, ['tool-info'])
  assert.equal(decideCommand('git log -v').analysis.operations.includes('tool-info'), false, '真实命令不是 tool-info')
})

test('the preset reports an explicit reason code for allow and deny', () => {
  assert.equal(decideCommand('git status').reason, 'preset-allow')
  assert.equal(decideCommand('git push --force').reason, 'preset-deny')
  assert.equal(decideCommand('git commit -m x').reason, 'preset-default')
})

test('riskier git operations ask, history rewrites and force pushes are denied', () => {
  assert.equal(decideCommand('git commit -m "msg"').decision, 'ask')
  assert.equal(decideCommand('git push origin main').decision, 'ask')
  assert.equal(decideCommand('git reset --hard HEAD~1').decision, 'deny')
  assert.equal(decideCommand('git push --force origin main').decision, 'deny')
  assert.equal(decideCommand('git clean -fdx').decision, 'deny')
  assert.equal(decideCommand('git config --global user.name bob').decision, 'deny')
})

test('explicit single-file staging is allowed, bulk staging asks', () => {
  assert.equal(decideCommand('git add README.md').decision, 'allow')
  assert.equal(decideCommand('git add .').decision, 'ask')
  assert.equal(decideCommand('git add -A').decision, 'ask')
})

test('builds require a trusted workspace', () => {
  assert.equal(decideCommand('cargo check --all-targets').decision, 'allow')
  assert.equal(decideCommand('cargo check --all-targets', { trustedWorkspace: false }).decision, 'ask')
  assert.equal(decideCommand('cmake --build .dsh-work/build').decision, 'allow')
})

test('dependency work asks and global installs are refused', () => {
  assert.equal(decideCommand('npm install').decision, 'ask')
  assert.equal(decideCommand('npm install -g typescript').decision, 'deny')
  assert.equal(decideCommand('cargo install ripgrep').decision, 'deny')
  assert.equal(decideCommand('winget install Git.Git').decision, 'deny')
  assert.equal(decideCommand('nuget restore').decision, 'ask')
})

test('unanalysable and shell-re-entering commands never auto-approve', () => {
  assert.equal(decideCommand('cmd /c dir').decision, 'deny')
  assert.equal(decideCommand('Invoke-Expression $payload').decision, 'deny')
  assert.equal(decideCommand('git status | Out-File status.txt').decision, 'ask')
  assert.equal(decideCommand('Get-ChildItem $env:TEMP').decision, 'ask')
  assert.equal(decideCommand('some-unknown-tool --flag').decision, 'ask')
})

test('managed environment writes are refused', () => {
  assert.equal(decideCommand('$env:PATH = "C:\\evil"').decision, 'deny')
  assert.equal(decideCommand('setx CARGO_HOME C:\\somewhere').decision, 'deny')
})

test('read-only sessions refuse writes', () => {
  assert.equal(decideCommand('cargo check', { sandboxMode: 'read-only' }).decision, 'deny')
  const result = decideFileCall('write', { path: join(WORKSPACE, 'a.txt'), content: 'x' }, { sandboxMode: 'read-only' })
  assert.equal(result.decision, 'deny')
  assert.equal(result.reason, 'deny-unsupported-sandbox-mode')
})

test('[regression] a junction inside the workspace cannot launder an outside write', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-junction-write-'))
  let link = ''
  try {
    const outside = join(base, 'outside')
    const workspace = join(base, 'ws')
    mkdirSync(outside)
    mkdirSync(workspace)
    link = join(workspace, 'link')
    let created = false
    try {
      symlinkSync(outside, link, 'junction')
      created = true
    } catch {
      // 受限环境无法创建 junction 时跳过。
    }
    if (!created) {
      assert.ok(true, '无法创建 junction；跳过越界写入断言')
      return
    }
    const analysis = analyseFsCall('write', { path: join(link, 'out.txt') }, { workspaceRoot: workspace })
    assert.equal(analysis.pathsWithinWorkspace, false, 'junction 目标必须按物理路径判定为工作区外')
    const result = evaluate({
      call: callContext({ tool: 'write', workspaceRoot: workspace }),
      analysis,
      config: loaded.config,
    })
    assert.equal(result.decision, 'deny')
    assert.equal(result.reason, 'deny-path-outside-workspace')
  } finally {
    // junction 必须先移除，否则 sync 递归删除会把链接当成有内容的目录而报 ENOTEMPTY。
    try {
      rmSync(link, { recursive: true, force: true })
    } catch {
      // 链接可能尚未创建或已被删除。
    }
    rmSync(base, { recursive: true, force: true })
  }
})

test('file tools: workspace writes are allowed, escapes are refused', () => {
  const inside = decideFileCall('write', { file_path: join(WORKSPACE, 'notes.txt'), content: 'x' })
  assert.equal(inside.decision, 'allow')

  const outside = decideFileCall('write', { file_path: 'C:\\Windows\\System32\\evil.dll', content: 'x' })
  assert.equal(outside.decision, 'deny')
})

test('rules can tighten but never widen a structural preset limit', () => {
  const config = cloneConfig(loaded.config)
  config.rules = [
    { id: 'no-cargo-test', priority: 10, action: 'deny', match: { executable: 'cargo', subcommand: 'test' } },
    { id: 'allow-everything-build', priority: 5, action: 'allow', match: { operation: 'build' } },
  ]
  const analysis = analyseExecCommand('cargo test', { workspaceRoot: WORKSPACE })
  const denied = evaluate({ call: callContext(), analysis, config })
  assert.equal(denied.decision, 'deny')
  assert.deepEqual(denied.ruleIds, ['no-cargo-test'])

  const allowRule = evaluate({
    call: callContext({ trustedWorkspace: false }),
    analysis: analyseExecCommand('cargo build', { workspaceRoot: WORKSPACE }),
    config,
  })
  assert.equal(allowRule.decision, 'ask', '规则不能放行不受信任的构建')
})

/* ------------------------------------------------------------------ */
/* 工作区边界（本次行为变化）                                         */
/* ------------------------------------------------------------------ */

test('工作区边界：windows-dev 下读取工作区之外的文件被放行', () => {
  const result = decideFileCall('read', { path: 'C:\\Temp\\notes.txt' })
  assert.equal(result.decision, 'allow')
  assert.equal(result.reason, 'preset-allow')
  // 读取可以看向工作区之外，因此这里只要求「不在工作区内」这一事实被记录下来。
  assert.equal(result.analysis.pathsWithinWorkspace, false)
})

test('工作区边界：写入工作区之外的文件被拒绝（越界）', () => {
  const result = decideFileCall('write', { file_path: 'C:\\Temp\\evil.txt', content: 'x' })
  assert.equal(result.decision, 'deny')
  assert.equal(result.reason, 'deny-path-outside-workspace')
})

test('工作区边界：读取凭据路径被拒绝', () => {
  const credentials = join(USER_PROFILE !== '' ? USER_PROFILE : 'C:\\Users\\dev', '.ssh', 'id_rsa')
  const result = decideFileCall('read', { path: credentials })
  assert.equal(result.decision, 'deny')
  assert.equal(result.reason, 'deny-credentials')
})

test('工作区边界：写入系统目录被拒绝', () => {
  // 相对当前工作区，系统目录同时是越界路径，而越界边界先于受保护分类求值，因此这条
  // 得到的是越界原因码。
  const outside = decideFileCall('write', { file_path: 'C:\\Windows\\System32\\evil.dll', content: 'x' })
  assert.equal(outside.decision, 'deny')
  assert.equal(outside.reason, 'deny-path-outside-workspace')

  // 为了让 `deny-system-path` 这个原因码本身也被覆盖，把工作区根目录设为系统盘根：
  // 此时系统目录落在工作区内部，受保护分类才会生效。
  const inside = decideFileCall(
    'write',
    { file_path: 'C:\\Windows\\System32\\evil.dll', content: 'x' },
    {},
    'C:\\',
  )
  assert.equal(inside.decision, 'deny')
  assert.equal(inside.reason, 'deny-system-path')
})

test('工作区边界：读取系统目录被放行（系统目录只在写入时拦截）', () => {
  const result = decideFileCall('read', { path: 'C:\\Windows\\win.ini' })
  assert.equal(result.decision, 'allow')
  assert.equal(result.reason, 'preset-allow')
})

test('工作区边界：windows-strict 下读取工作区之外的文件需要确认', () => {
  // 只合并随包分层：把 dshHome 置空即可跳过用户全局层，使这条用例只验证
  // windows-strict 预设本身的边界行为（全局层有可能把 profile 设回默认值）。
  const strictLoaded = loadPolicyConfig({
    workspaceRoot: WORKSPACE,
    dshHome: '',
    userProfile: USER_PROFILE,
    rowConfig: { profile: 'windows-strict' },
    useCache: false,
  })
  assert.deepEqual(strictLoaded.errors, [], `构造 windows-strict 配置失败：${JSON.stringify(strictLoaded.errors)}`)
  assert.equal(strictLoaded.config.profile, 'windows-strict')

  const analysis = analyseFsCall('read', { path: 'C:\\Temp\\notes.txt' }, { workspaceRoot: WORKSPACE })
  const result = evaluate({
    call: callContext({ profile: strictLoaded.config.profile, policyRevision: strictLoaded.revision }),
    analysis,
    config: strictLoaded.config,
  })
  assert.equal(result.decision, 'ask')
  assert.equal(result.reason, 'outside-workspace-scope')
})

test('工作区边界：git credential 被当作凭据访问并直接拒绝', () => {
  const result = decideCommand('git credential fill')
  assert.deepEqual(result.analysis.operations, ['credential-access'])
  assert.equal(result.decision, 'deny')
  assert.equal(result.reason, 'deny-credentials')
})

test('工作区边界：git -C <workspace> 的取值不再被当成子命令', () => {
  const command = `git -C ${WORKSPACE} status`
  // 旧实现会在 `-C` 的处理上抛 TypeError；修复后既不能抛异常，也要正确识别子命令。
  assert.doesNotThrow(() => analyseExecCommand(command, { workspaceRoot: WORKSPACE }))
  const result = decideCommand(command)
  assert.equal(result.analysis.executable, 'git')
  assert.equal(result.analysis.subcommand, 'status')
  assert.equal(result.decision, 'allow')
  assert.equal(result.reason, 'preset-allow')
})

test('读取 $env:TEMP 不算写入受管环境变量', () => {
  // 回归：`Set-Content -Path $env:TEMP\x.txt` 曾被 provider 写入规则误判成
  // 「写入 TEMP」，导致任何带 $env: 的命令都被硬边界拒绝。
  const readOnly = analyseExecCommand('Set-Content -Path $env:TEMP\\note.txt -Value 1', { workspaceRoot: WORKSPACE })
  assert.equal(readOnly.modifiesEnvironment, false)

  // 真正的写入仍然要被识别。
  const writing = analyseExecCommand('$env:TEMP = "C:\\tmp"', { workspaceRoot: WORKSPACE })
  assert.equal(writing.modifiesEnvironment, true)

  const providerWrite = analyseExecCommand('Set-Item -Path Env:TEMP -Value "C:\\tmp"', { workspaceRoot: WORKSPACE })
  assert.equal(providerWrite.modifiesEnvironment, true)

  const assignment = analyseExecCommand('$env:PATH = "C:\\evil"', { workspaceRoot: WORKSPACE })
  assert.equal(assignment.modifiesEnvironment, true)
})

/* ------------------------------------------------------------------ */
/* 插件装配                                                           */
/* ------------------------------------------------------------------ */

test('apply() registers the tool, the prompts, the gate, the guard and the result observer', () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, {})
  const names = host.registered.map((definition) => definition.name)
  assert.ok(names.includes('dev_exec'), 'dev_exec 必须被注册')
  assert.ok(names.includes('dev_policy_status'))
  assert.ok(names.includes('dev_policy_explain'))
  assert.ok(names.includes('dev_policy_validate'))
  assert.equal(host.listeners.has('tools/pre-execute'), true)
  assert.equal(host.listeners.has('tools/result'), true)
  assert.equal(host.guards.length, 1)
  assert.equal(host.prompts.length, 2, '一个静态分节与一个动态上下文')

  for (const definition of host.registered) {
    assert.equal(typeof definition.description, 'string')
    assert.ok(definition.parameters?.type === 'object')
    assert.equal(typeof definition.output?.render, 'function')
    assert.ok(definition.output?.schema)
    assert.equal(typeof definition.execute, 'function')
  }
})

test('apply() refuses to register dev_exec without a confining executor', () => {
  const host = createFakeHost({ withoutShell: true })
  plugin.apply(host.ctx, {})
  const names = host.registered.map((definition) => definition.name)
  assert.equal(names.includes('dev_exec'), false)
  assert.ok(names.includes('dev_policy_status'), '诊断能力仍然可用')
})

test('pre-execute only tightens: host deny survives, allow can be raised to ask', async () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, {})
  const gate = host.listeners.get('tools/pre-execute')

  const unmanaged = await gate({ name: 'todo_write', callId: 'c1', arguments: {} }, async () => ({ kind: 'allow' }))
  assert.deepEqual(unmanaged, { kind: 'allow' })

  const hostDenied = await gate(
    { name: 'dev_exec', callId: 'c2', arguments: { description: 'd', command: 'git status' }, agent: agentStub() },
    async () => ({ kind: 'deny', reason: 'host says no' }),
  )
  assert.equal(hostDenied.kind, 'deny')
  assert.equal(hostDenied.reason, 'host says no')

  const escalated = await gate(
    { name: 'dev_exec', callId: 'c3', arguments: { description: 'd', command: 'git commit -m x' }, agent: agentStub() },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(escalated.kind, 'ask')
  // 决策说明已是中文，但预设名与原因码仍保持英文。
  assert.match(escalated.reason, /预设/)
  assert.match(escalated.reason, /windows-dev/)

  const refused = await gate(
    { name: 'dev_exec', callId: 'c4', arguments: { description: 'd', command: 'git push --force' }, agent: agentStub() },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(refused.kind, 'deny')
})

test('raw PowerShell raises host allow to ask and preserves existing host decisions', async () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, { profile: 'windows-dev', policy: { shellTools: 'ask' } })
  const gate = host.listeners.get('tools/pre-execute')
  const downstreamDecisions = [
    { kind: 'ask', reason: 'host confirmation' },
    { kind: 'deny', reason: 'host denial' },
    { kind: 'cancel', reason: 'host cancellation' },
  ]

  for (const name of ['pwsh', 'powershell']) {
    const exec = { name, callId: `raw-${name}`, arguments: { command: 'git status' }, agent: agentStub() }
    const result = await gate(exec, async () => ({ kind: 'allow' }))
    assert.equal(result.kind, 'ask', name)
    assert.ok(result.reason)

    for (const downstream of downstreamDecisions) {
      assert.deepEqual(await gate(exec, async () => downstream), downstream, name)
    }
  }
})

test('raw PowerShell requires approval even when a rule allows it and keeps hard denials', async () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, {
    profile: 'windows-dev',
    policy: { shellTools: 'ask' },
    rules: [{ id: 'raw-git', action: 'allow', match: { tool: 'pwsh', executable: 'git' } }],
  })
  const gate = host.listeners.get('tools/pre-execute')
  const exec = { name: 'pwsh', callId: 'raw-rule', arguments: { command: 'git status' }, agent: agentStub() }
  const allow = async () => ({ kind: 'allow' })

  assert.equal((await gate(exec, allow)).kind, 'ask')
  const credentialCall = { ...exec, callId: 'raw-credential', arguments: { command: 'git credential fill' } }
  assert.equal((await gate(credentialCall, allow)).kind, 'deny')
})

test('guard refuses a dev_exec call that skipped the policy decision or changed its command', async () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, {})
  const gate = host.listeners.get('tools/pre-execute')
  const guard = host.guards[0]

  // 这次执行没有做过决策：宁可拒绝，也不执行未经校验的调用。
  const unverified = { name: 'dev_exec', callId: 'c8', arguments: { description: 'd', command: 'git status' }, agent: agentStub() }
  const missing = guard(unverified)
  assert.ok(missing, '缺少决策时守卫必须拒绝')
  assert.match(missing.reason, /没有开发策略决策/)

  const exec = { name: 'dev_exec', callId: 'c9', arguments: { description: 'd', command: 'git status' }, agent: agentStub() }
  await gate(exec, async () => ({ kind: 'allow' }))
  assert.equal(guard(exec), undefined)

  const tampered = { name: 'dev_exec', callId: 'c9', arguments: { description: 'd', command: 'git push --force' }, agent: agentStub() }
  const otherObject = guard(tampered)
  assert.ok(otherObject, '另一个执行对象没有属于自己的决策，因此被拒绝')
  assert.match(otherObject.reason, /没有开发策略决策/)

  // 在被决策的那个对象上模拟参数被换掉。
  Object.defineProperty(exec, 'arguments', { value: { description: 'd', command: 'git push --force' }, configurable: true })
  const denial = guard(exec)
  assert.ok(denial, '守卫必须拒绝被更换过的命令')
  assert.match(denial.reason, /变化/)
})

test('dev_exec runs through the host shell with the sandbox policy and preset directories', async () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, {})
  const gate = host.listeners.get('tools/pre-execute')
  const tool = host.registered.find((definition) => definition.name === 'dev_exec')

  const exec = {
    name: 'dev_exec',
    callId: 'c20',
    arguments: { description: 'git status', command: 'git status' },
    signal: new AbortController().signal,
    agent: agentStub(),
  }
  const decision = await gate(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow', '受信任工作区里的 git status 会被自动放行')

  const value = await tool.execute(exec.arguments, exec)
  assert.equal(value.exitCode, 0)
  assert.equal(value.sandboxMode, 'workspace-write')
  assert.equal(value.policyDecision, 'allow')
  assert.equal(value.cwd, WORKSPACE)
  assert.equal(typeof value.durationMs, 'number')

  const request = host.calls[0]
  assert.match(request.command, /^& '[A-Z]:.*\\git\.exe' 'status'$/i)
  assert.equal(request.workdir, WORKSPACE)
  assert.deepEqual(request.sandboxPolicy, { mode: 'workspace-write', workspaceRoot: WORKSPACE })
  assert.ok(request.env.CARGO_HOME.includes('.dsh-work'), 'cargo home 被重定向到工作区内')
  assert.ok(request.env.CARGO_HOME.startsWith(WORKSPACE), 'cargo home 留在工作区内')
  assert.equal(request.env.GIT_TERMINAL_PROMPT, '0')
  assert.equal(request.env.npm_config_store_dir.startsWith(WORKSPACE), true)
  assert.ok(request.dshEnv, '受管的 DSH_* 变量会被转发')

  const rendered = tool.output.render(exec.arguments, value)
  assert.ok(Array.isArray(rendered) && rendered[0].type === 'text')
  const footer = rendered[rendered.length - 1].text
  assert.match(footer, /^\[dev_exec: 预设 windows-dev · 沙箱 workspace-write/)
  assert.match(footer, /退出码 0/)
  assert.match(footer, /ms · /)
})

test('dev_exec refuses an argument change between approval and execution', async () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, {})
  const gate = host.listeners.get('tools/pre-execute')
  const tool = host.registered.find((definition) => definition.name === 'dev_exec')

  const exec = { name: 'dev_exec', callId: 'c30', arguments: { description: 'd', command: 'git status' }, agent: agentStub() }
  await gate(exec, async () => ({ kind: 'allow' }))
  exec.arguments = { description: 'd', command: 'git push --force' }

  await assert.rejects(() => tool.execute(exec.arguments, exec), /变化|拒绝/)
})

test('[regression] dev_exec aborts when re-evaluation turns allow into ask', async () => {
  const dir = join(WORKSPACE, '.dsh-work', 'tmp', `swap-${Date.now()}`)
  mkdirSync(dir, { recursive: true })
  const target = join(dir, 'item.txt')
  writeFileSync(target, 'x', 'utf8')
  try {
    const host = createFakeHost()
    plugin.apply(host.ctx, {})
    const gate = host.listeners.get('tools/pre-execute')
    const tool = host.registered.find((definition) => definition.name === 'dev_exec')
    assert.ok(gate && tool)

    const exec = {
      name: 'dev_exec',
      callId: 'swap-allow-to-ask',
      arguments: { description: 'd', command: `git add "${target}"` },
      signal: new AbortController().signal,
      agent: agentStub(),
    }
    // 审批时目标是文件：git add 归为 GIT_ADD → allow。
    assert.equal((await gate(exec, async () => ({ kind: 'allow' }))).kind, 'allow')

    // 执行前把文件换成目录：重评估会变成 GIT_WRITE → ask，必须中止。
    rmSync(target, { force: true })
    mkdirSync(target)
    await assert.rejects(() => tool.execute(exec.arguments, exec), /不再满足自动允许条件/)
    assert.equal(host.calls.length, 0, '没有启动任何进程')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dev_exec reports missing sandbox facts as a guard failure and then disables itself', async () => {
  const resultWithoutSandbox = {
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs: 1000,
    stdout: { text: '', truncated: false },
    stderr: { text: '', truncated: false },
  }
  const host = createFakeHost({ result: resultWithoutSandbox })
  plugin.apply(host.ctx, {})
  const gate = host.listeners.get('tools/pre-execute')
  const tool = host.registered.find((definition) => definition.name === 'dev_exec')

  const exec = { name: 'dev_exec', callId: 'c40', arguments: { description: 'd', command: 'git status' }, agent: agentStub() }
  await gate(exec, async () => ({ kind: 'allow' }))
  await assert.rejects(() => tool.execute(exec.arguments, exec), /沙箱事实/)

  const second = { name: 'dev_exec', callId: 'c41', arguments: { description: 'd', command: 'git status' }, agent: agentStub() }
  await gate(second, async () => ({ kind: 'allow' }))
  await assert.rejects(() => tool.execute(second.arguments, second), /已停用/)
})

test('dev_exec refuses write work in a read-only session before spawning anything', async () => {
  const host = createFakeHost({ mode: 'read-only' })
  plugin.apply(host.ctx, {})
  const gate = host.listeners.get('tools/pre-execute')
  const tool = host.registered.find((definition) => definition.name === 'dev_exec')

  const exec = { name: 'dev_exec', callId: 'c50', arguments: { description: 'd', command: 'cargo build' }, agent: agentStub() }
  const decision = await gate(exec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'deny')
  await assert.rejects(() => tool.execute(exec.arguments, exec), /拒绝/)
  assert.equal(host.calls.length, 0, '没有启动任何进程')
})

test('management tools report state without running anything', async () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, {})
  const status = host.registered.find((definition) => definition.name === 'dev_policy_status')
  const explain = host.registered.find((definition) => definition.name === 'dev_policy_explain')
  const validate = host.registered.find((definition) => definition.name === 'dev_policy_validate')
  const exec = { name: 'dev_policy_status', callId: 'm1', arguments: {}, agent: agentStub() }

  const statusText = await status.execute({}, exec)
  assert.match(statusText, /预设：windows-dev/)
  assert.match(statusText, /沙箱：workspace-write/)
  assert.match(statusText, /执行：dev_exec 可用/)
  assert.match(statusText, /目录：/)
  assert.match(statusText, /规则：已配置/)
  assert.match(statusText, /审计：/)
  assert.match(statusText, /分层：/)
  assert.match(statusText, /配置错误：无/)
  assert.match(statusText, /\.dsh-work/)

  const explanation = await explain.execute({ command: 'git push --force' }, exec)
  assert.match(explanation, /决策：deny/)
  assert.match(explanation, /原因：preset-deny/)
  assert.match(explanation, /操作：/)
  assert.match(explanation, /规则 ID：（无）/)
  assert.match(explanation, /事实：/)
  assert.match(explanation, /git-force-push/)

  const validation = await validate.execute({}, exec)
  assert.match(validation, /生效预设：windows-dev/)
  assert.match(validation, /schema：无错误/)
  assert.match(validation, /路径检查：/)
  assert.match(validation, /工作区信任：/)
  assert.match(validation, /受信任根：/)
  assert.match(validation, new RegExp(WORKSPACE.replace(/\\/g, '\\\\').replace(/:/g, ':')), 'validate 使用调用方会话的工作区')
  assert.equal(host.calls.length, 0, '诊断类工具从不执行命令')
})

test('未选中本插件的权限选项时，闸门不接管，但 dev_exec 拒绝执行', async () => {
  const host = createFakeHost({ preset: 'workspace-write' })
  plugin.apply(host.ctx, {})
  const gate = host.listeners.get('tools/pre-execute')
  const guard = host.guards[0]
  const tool = host.registered.find((definition) => definition.name === 'dev_exec')

  // 未选中时闸门不接管：原样沿用宿主给出的 allow，守卫也不拒绝。
  const exec = {
    name: 'dev_exec',
    callId: 'off-1',
    arguments: { description: '强制推送', command: 'git push --force origin main' },
    signal: new AbortController().signal,
    agent: agentStub(),
  }
  assert.deepEqual(await gate(exec, async () => ({ kind: 'allow' })), { kind: 'allow' })
  assert.equal(guard(exec), undefined, '守卫在未选中时不得拒绝')

  // 但 dev_exec 是本插件新增的工具，未选中时必须 fail-closed，不能成为绕过宿主审批的入口。
  await assert.rejects(() => tool.execute(exec.arguments, exec), /开发策略审查/)
  assert.equal(host.calls.length, 0, '未选中时不得启动任何进程')
})

test('未选中时 dev_exec 直接拒绝执行，不再检查沙箱模式', async () => {
  const host = createFakeHost({ preset: 'workspace-write', mode: 'danger-full-access' })
  plugin.apply(host.ctx, {})
  const tool = host.registered.find((definition) => definition.name === 'dev_exec')
  const exec = { name: 'dev_exec', callId: 'off-2', arguments: { description: 'd', command: 'cargo build' }, agent: agentStub() }
  await assert.rejects(() => tool.execute(exec.arguments, exec), /开发策略审查/)
  assert.equal(host.calls.length, 0, '未启动任何进程')
})

test('默认信任当前会话工作区：构建与测试不再每次询问', async () => {
  const trustedHost = createFakeHost()
  plugin.apply(trustedHost.ctx, {})
  const trustedStatus = trustedHost.registered.find((definition) => definition.name === 'dev_policy_status')
  assert.ok(trustedStatus)
  const trustedText = await trustedStatus.execute({}, { name: 'dev_policy_status', agent: agentStub() })
  assert.match(String(trustedText), /工作区信任：受信任根/)

  const strictTrust = createFakeHost()
  plugin.apply(strictTrust.ctx, { workspace: { trustCurrentWorkspace: false } })
  const strictStatus = strictTrust.registered.find((definition) => definition.name === 'dev_policy_status')
  assert.ok(strictStatus)
  const strictText = await strictStatus.execute({}, { name: 'dev_policy_status', agent: agentStub() })
  assert.match(String(strictText), /工作区信任：不受信任/)
})

test('strict 的原始 shell 限制只作用于选中开发策略审查的会话', () => {
  for (const preset of ['workspace-write', 'dev-policy']) {
    const host = createFakeHost({ preset })
    host.registered.push({ name: 'pwsh' })
    plugin.apply(host.ctx, { profile: 'windows-strict' })
    const listener = host.listeners.get('agent/created')
    assert.ok(listener)
    const agent = {
      id: `agent-${preset}`,
      session: { id: `session-${preset}` },
      ctx: { tools: host.services.tools, effect: (fn: () => any) => fn() },
    }
    listener({ agent })
    if (preset === 'dev-policy') {
      assert.deepEqual(host.restrictions, [{ deny: ['pwsh'] }], '选中时按 strict 隐藏原始 shell')
    } else {
      assert.deepEqual(host.restrictions, [], '未选中时不得改造该会话的工具表')
    }
  }
})

test('设置接口等 webServer 就绪后才注册，且用约定的前缀', () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, {})

  assert.ok(
    host.injectedDeps.some((deps) => deps.includes('webServer')),
    '必须通过 ctx.inject 等待 webServer，而不是在 apply 里直接 ctx.get',
  )
  const route = host.routes.find((candidate) => candidate?.path === '/dsh-dev-policy-7342')
  assert.ok(route, '应当注册设置前缀路由')
  assert.equal(route.kind, 'prefix')
  assert.equal(typeof route.handler, 'function')
})

test('没有 webServer 时不注册路由，也不影响插件激活', () => {
  const host = createFakeHost({ withoutWebServer: true })
  assert.doesNotThrow(() => plugin.apply(host.ctx, {}))
  assert.equal(host.routes.length, 0)
  assert.ok(host.registered.some((definition) => definition.name === 'dev_exec'), '其余能力仍然可用')
})

test('[regression] 设置接口注册失败时，状态必须报告未注册而不是已注册', async () => {
  const host = createFakeHost({ webServerThrows: true })
  plugin.apply(host.ctx, {})
  const tool = host.registered.find((definition) => definition.name === 'dev_policy_status')
  assert.ok(tool)
  const text = await tool.execute({}, { name: 'dev_policy_status', agent: agentStub() })
  assert.match(String(text), /设置接口：未注册/)
  assert.doesNotMatch(String(text), /设置接口：已注册/)
})

test('设置接口的 GET /state 返回可用的 JSON', async () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, {})
  const route = host.routes.find((candidate) => candidate?.path === '/dsh-dev-policy-7342')
  assert.ok(route)

  const response = fakeResponse()
  await route.handler({ url: '/dsh-dev-policy-7342/state', method: 'GET' }, response.res)

  assert.equal(response.res.statusCode, 200)
  assert.match(String(response.res.headers['content-type'] ?? ''), /application\/json/)
  const state = JSON.parse(response.body())
  assert.equal(state.ok, true)
  assert.equal(state.profile, 'windows-dev')
  assert.deepEqual(state.profiles, ['windows-dev', 'windows-strict', 'windows-build'])
  assert.equal(typeof state.writable, 'boolean')
})

test('设置接口对未知子路径返回 404', async () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, {})
  const route = host.routes.find((candidate) => candidate?.path === '/dsh-dev-policy-7342')
  assert.ok(route)

  const response = fakeResponse()
  await route.handler({ url: '/dsh-dev-policy-7342/nope', method: 'GET' }, response.res)
  assert.equal(response.res.statusCode, 404)
})

/* ------------------------------------------------------------------ */
/* 辅助                                                               */
/* ------------------------------------------------------------------ */

/** 最小 Node `ServerResponse` 替身：只收集状态码、头与响应体。 */
function fakeResponse() {
  const chunks: string[] = []
  const res: any = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    writableEnded: false,
    destroyed: false,
    on() { return res },
    off() { return res },
    writeHead(code: number, headers?: Record<string, string>) {
      res.statusCode = code
      Object.assign(res.headers, headers ?? {})
      return res
    },
    write(chunk: any) { chunks.push(String(chunk)); return true },
    end(chunk?: any) {
      if (chunk !== undefined) chunks.push(String(chunk))
      res.writableEnded = true
      return res
    },
  }
  return { res, body: () => chunks.join('') }
}

function agentStub() {  const workspaceRoot = WORKSPACE
  return {
    id: 'agent-1',
    session: { id: 'session-1', header: { cwd: workspaceRoot } },
    ctx: {
      tools: { restrict: () => () => {} },
      effect: () => () => {},
    },
  }
}

void mkdtempSync
void createDevExecTool
