/**
 * 设置接口的纯函数测试。
 *
 * 只覆盖不依赖 HTTP 与宿主的两部分：请求体校验与配置合并；再各用一组替身验证
 * `buildSettingsState` 的字段完整性、只读判定与接管判定。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  SETTINGS_ROUTE_PREFIX,
  applySettingsPatch,
  buildApprovalContext,
  buildSettingsState,
  registerSettingsRoutes,
  validateSettingsPatch,
} from '../../src/api/settings-routes.js'

/* ------------------------------------------------------------------ */
/* 替身                                                                */
/* ------------------------------------------------------------------ */

/** 构造只实现设置接口所需面的替身上下文。 */
function fakeCtx(options: {
  hasEditor?: boolean
  hasEntry?: boolean
  preset?: string
  webServerRegister?: (route: any) => () => void
} = {}) {
  const agents = options.preset === undefined ? [] : [{ session: { id: 's1' } }]
  const services: Record<string, any> = {}
  if (options.hasEditor !== false) services.configEditor = { edit: async () => {} }
  services.agents = { list: () => agents }
  if (options.preset !== undefined) services.permissionPresets = { current: () => options.preset }
  services.webServer = { register: options.webServerRegister ?? (() => () => {}) }
  return {
    fiber: options.hasEntry === false ? {} : { entry: { id: 'dev-policy' } },
    get: (name: string) => services[name],
  }
}

/** 构造只实现 `buildSettingsState` 所用读取面的替身运行时。 */
function fakeRuntime(config: Record<string, any> = {}) {
  return {
    auditDirectory: 'C:\\x\\audit',
    configFor: () => ({
      config: {
        profile: 'windows-dev',
        policy: { shellTools: 'ask' },
        workspace: { trustedRoots: [] },
        audit: { enabled: true },
        rules: [],
        profiles: {
          'windows-dev': {
            paths: {
              build: '${WORKSPACE}/.dsh-work/build',
              cache: '${WORKSPACE}/.dsh-work/cache',
              temp: '${WORKSPACE}/.dsh-work/tmp',
              config: '${WORKSPACE}/.dsh-work/config',
              venv: '${WORKSPACE}/.dsh-work/venv',
            },
          },
        },
        layers: ['bundle-default', 'bundle-preset', 'bundle-row'],
        sourcePaths: { global: '' },
        ...config,
      },
    }),
    validateConfiguration: () => ({ errors: [], layers: ['bundle-default'] }),
  }
}

const logger = { warn: () => {}, info: () => {} }

/* ------------------------------------------------------------------ */
/* 路由常量                                                            */
/* ------------------------------------------------------------------ */

test('设置路由前缀是一个固定的绝对路径', () => {
  assert.equal(SETTINGS_ROUTE_PREFIX, '/dsh-dev-policy-7342')
  assert.ok(SETTINGS_ROUTE_PREFIX.startsWith('/'))
})

/* ------------------------------------------------------------------ */
/* validateSettingsPatch                                               */
/* ------------------------------------------------------------------ */

test('请求体校验：接受部分字段，且只回传出现的键', () => {
  const result = validateSettingsPatch({ profile: 'windows-strict' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.ok && result.patch, { profile: 'windows-strict' })

  const all = validateSettingsPatch({
    profile: 'windows-build',
    shellTools: 'restrict',
    trustedRoots: ['E:/a', '  E:/b  '],
    auditEnabled: false,
  })
  assert.equal(all.ok, true)
  assert.deepEqual(all.ok && all.patch, {
    profile: 'windows-build',
    shellTools: 'restrict',
    trustedRoots: ['E:/a', 'E:/b'],
    auditEnabled: false,
  })
})

test('请求体校验：未知键被忽略，不会漏进配置', () => {
  const result = validateSettingsPatch({ profile: 'windows-dev', sandboxModes: ['danger-full-access'], rules: [] })
  assert.equal(result.ok, true)
  assert.deepEqual(result.ok && result.patch, { profile: 'windows-dev' })
})

test('请求体校验：非法值一律被拒绝并给出中文原因', () => {
  const cases: Array<[unknown, RegExp]> = [
    [null, /JSON 对象/],
    [[], /JSON 对象/],
    ['x', /JSON 对象/],
    [{ profile: 'windows-ultra' }, /预设/],
    [{ profile: 1 }, /预设/],
    [{ shellTools: 'allow' }, /shell/],
    [{ trustedRoots: 'E:/a' }, /数组/],
    [{ trustedRoots: [''] }, /非空/],
    [{ trustedRoots: [1] }, /字符串/],
    [{ auditEnabled: 'yes' }, /布尔/],
  ]
  for (const [body, pattern] of cases) {
    const result = validateSettingsPatch(body)
    assert.equal(result.ok, false, `应拒绝：${JSON.stringify(body)}`)
    assert.match(result.ok === false ? result.error : '', pattern)
  }
})

/* ------------------------------------------------------------------ */
/* applySettingsPatch                                                  */
/* ------------------------------------------------------------------ */

test('配置合并：只覆盖出现的键，其余原样保留，且不修改入参', () => {
  const rowConfig = {
    profile: 'windows-dev',
    policy: { shellTools: 'ask', sandboxModes: ['workspace-write', 'read-only'] },
    workspace: { trustedRoots: ['E:/old'], protectedPaths: ['E:/secret'] },
    audit: { enabled: true, retentionDays: 30 },
    custom: { keep: true },
  }

  const merged = applySettingsPatch(rowConfig, { trustedRoots: ['E:/new'] })

  assert.deepEqual(merged.workspace, { trustedRoots: ['E:/new'], protectedPaths: ['E:/secret'] })
  assert.deepEqual(merged.policy, { shellTools: 'ask', sandboxModes: ['workspace-write', 'read-only'] })
  assert.equal(merged.profile, 'windows-dev')
  assert.deepEqual(merged.audit, { enabled: true, retentionDays: 30 })
  assert.deepEqual(merged.custom, { keep: true })

  // 入参没有被修改
  assert.deepEqual(rowConfig.workspace.trustedRoots, ['E:/old'])
  assert.notEqual(merged.workspace, rowConfig.workspace)
})

test('配置合并：四个字段各自映射到配置里的正确位置', () => {
  const merged = applySettingsPatch({}, {
    profile: 'windows-strict',
    shellTools: 'restrict',
    trustedRoots: ['E:/x'],
    auditEnabled: false,
  })
  assert.equal(merged.profile, 'windows-strict')
  assert.equal(merged.policy.shellTools, 'restrict')
  assert.deepEqual(merged.workspace.trustedRoots, ['E:/x'])
  assert.equal(merged.audit.enabled, false)
})

test('配置合并：损坏的小节被替换成新对象而不是抛错', () => {
  const merged = applySettingsPatch({ policy: 'oops', workspace: null, audit: 42 } as any, {
    shellTools: 'restrict',
    trustedRoots: ['E:/x'],
    auditEnabled: true,
  })
  assert.equal(merged.policy.shellTools, 'restrict')
  assert.deepEqual(merged.workspace.trustedRoots, ['E:/x'])
  assert.equal(merged.audit.enabled, true)
})

/* ------------------------------------------------------------------ */
/* buildSettingsState                                                  */
/* ------------------------------------------------------------------ */

test('状态视图：包含契约要求的全部键', () => {
  const state = buildSettingsState({ ctx: fakeCtx(), runtime: fakeRuntime(), version: '0.3.0', logger })
  for (const key of [
    'ok', 'version', 'policyActive', 'profile', 'profiles', 'shellTools', 'trustedRoots',
    'auditEnabled', 'auditDirectory', 'writable', 'overridden', 'errors', 'directories',
    'rules', 'layers', 'configPath',
  ]) {
    assert.ok(key in state, `缺少键 ${key}`)
  }
  assert.equal(state.profile, 'windows-dev')
  assert.equal(state.shellTools, 'ask')
  assert.equal(state.auditEnabled, true)
  assert.deepEqual(state.profiles, ['windows-dev', 'windows-strict', 'windows-build'])
  assert.ok(String(state.directories.build).includes('.dsh-work'))
  assert.equal(state.writable, true)
})

test('状态视图：没有 configEditor 或没有 profile 行时报告为只读', () => {
  const noEditor = buildSettingsState({ ctx: fakeCtx({ hasEditor: false }), runtime: fakeRuntime(), version: '0.3.0', logger })
  assert.equal(noEditor.writable, false)

  const noEntry = buildSettingsState({ ctx: fakeCtx({ hasEntry: false }), runtime: fakeRuntime(), version: '0.3.0', logger })
  assert.equal(noEntry.writable, false)
})

test('状态视图：按权限菜单的当前选择判定是否接管', () => {
  const off = buildSettingsState({ ctx: fakeCtx({ preset: 'workspace-write' }), runtime: fakeRuntime(), version: '0.3.0', logger })
  assert.equal(off.policyActive, false)

  const on = buildSettingsState({ ctx: fakeCtx({ preset: 'dev-policy' }), runtime: fakeRuntime(), version: '0.3.0', logger })
  assert.equal(on.policyActive, true)

  const none = buildSettingsState({ ctx: fakeCtx(), runtime: fakeRuntime(), version: '0.3.0', logger })
  assert.equal(none.policyActive, false, '没有会话时不得声称接管')
})

test('状态视图：配置诊断被投影成 path/message 两项', () => {
  const runtime = fakeRuntime()
  ;(runtime as any).validateConfiguration = () => ({
    errors: [{ path: 'profiles.windows-dev', message: '缺少条目', layer: 'merged', source: 'x' }],
    layers: [],
  })
  const state = buildSettingsState({ ctx: fakeCtx(), runtime, version: '0.3.0', logger })
  assert.deepEqual(state.errors, [{ path: 'profiles.windows-dev', message: '缺少条目' }])
})

test('状态视图：webServer 缺失时注册退化为空操作而不是抛错', () => {
  const ctx = fakeCtx()
  const original = ctx.get
  ctx.get = (name: string) => (name === 'webServer' ? undefined : original(name))

  const dispose = registerSettingsRoutes({ ctx, runtime: fakeRuntime(), version: '0.3.0', logger })
  assert.equal(typeof dispose, 'function')
  assert.equal(typeof dispose(), 'undefined')
})

/* ------------------------------------------------------------------ */
/* 审批上下文                                                          */
/* ------------------------------------------------------------------ */

/** 构造带审批上下文读取面的替身运行时。 */
function runtimeWithApproval(context: Record<string, any> | null) {
  return {
    ...fakeRuntime(),
    approvalContextFor: (callId: string) => (context !== null && context.callId === callId ? context : null),
  }
}

test('审批上下文：未知 callId 时返回 found:false，绝不编造内容', () => {
  const runtime = runtimeWithApproval({ callId: 'call-1', sessionId: 'session-1', decision: 'ask' })
  const missing = buildApprovalContext({ ctx: fakeCtx(), runtime, version: '0.5.0', logger }, 'call-other', 'session-1')
  assert.equal(missing.ok, true)
  assert.equal(missing.found, false)
  assert.equal(missing.aiReview, null)

  const blank = buildApprovalContext({ ctx: fakeCtx(), runtime, version: '0.5.0', logger }, '', 'session-1')
  assert.equal(blank.found, false)

  const noService = buildApprovalContext({ ctx: fakeCtx(), runtime: fakeRuntime(), version: '0.5.0', logger }, 'call-1', 'session-1')
  assert.equal(noService.found, false)
})

test('审批上下文：会话归属不一致或缺失时按找不到处理', () => {
  const runtime = runtimeWithApproval({
    callId: 'call-1',
    sessionId: 'session-1',
    decision: 'ask',
    message: '需要确认',
    targets: ['src/main.rs'],
  })
  const deps = { ctx: fakeCtx(), runtime, version: '0.5.0', logger }

  // 另一个会话读同一个 callId：不返回任何字段，也不透露这次调用是否存在。
  const other = buildApprovalContext(deps, 'call-1', 'session-2')
  assert.equal(other.found, false)
  assert.equal(other.aiReview, null)
  assert.equal(JSON.stringify(other).includes('src/main.rs'), false)

  // 缺少 sessionId 时同样只返回 found:false。
  assert.equal(buildApprovalContext(deps, 'call-1').found, false)
  assert.equal(buildApprovalContext(deps, 'call-1', '').found, false)

  // 上下文没有记录会话时无法证明归属，按找不到处理。
  const anonymous = runtimeWithApproval({ callId: 'call-3', decision: 'ask' })
  assert.equal(buildApprovalContext({ ctx: fakeCtx(), runtime: anonymous, version: '0.5.0', logger }, 'call-3', 'session-1').found, false)

  // 会话一致时才返回内容。
  assert.equal(buildApprovalContext(deps, 'call-1', 'session-1').found, true)
})

test('审批上下文：会话一致时投影脱敏的复核结论', () => {
  const runtime = runtimeWithApproval({
    callId: 'call-1',
    sessionId: 'session-1',
    decision: 'ask',
    aiReview: {
      status: 'timeout',
      decision: null,
      reasonCode: null,
      reason: '复核推理超时',
      model: 'deepseek:deepseek-chat',
      promptVersion: 'dev-policy-review/1',
      durationMs: 15000,
      at: '2026-11-27T06:00:00.000Z',
      // 即使上游多给了字段，投影也只输出固定的八个键。
      command: 'git commit -m secret',
    },
  })
  const context = buildApprovalContext({ ctx: fakeCtx(), runtime, version: '0.5.0', logger }, 'call-1', 'session-1')
  assert.equal(context.found, true)
  assert.deepEqual(context.aiReview, {
    status: 'timeout',
    decision: null,
    reasonCode: null,
    reason: '复核推理超时',
    model: 'deepseek:deepseek-chat',
    promptVersion: 'dev-policy-review/1',
    durationMs: 15000,
    at: '2026-11-27T06:00:00.000Z',
  })
  assert.equal(JSON.stringify(context).includes('secret'), false, '不得回显命令原文')

  // 没有 status 或根本不是映射时一律为 null，界面据此隐藏分区。
  const malformed = runtimeWithApproval({
    callId: 'call-2',
    sessionId: 'session-1',
    decision: 'ask',
    aiReview: { reason: 'no status' },
  })
  assert.equal(buildApprovalContext({ ctx: fakeCtx(), runtime: malformed, version: '0.5.0', logger }, 'call-2', 'session-1').aiReview, null)
  const notObject = runtimeWithApproval({
    callId: 'call-4',
    sessionId: 'session-1',
    decision: 'ask',
    aiReview: 'boom',
  })
  assert.equal(buildApprovalContext({ ctx: fakeCtx(), runtime: notObject, version: '0.5.0', logger }, 'call-4', 'session-1').aiReview, null)
})

test('审批上下文：直接复用已算好的决策字段', () => {
  const runtime = runtimeWithApproval({
    callId: 'call-1',
    sessionId: 'session-1',
    decision: 'ask',
    reason: 'preset-default',
    ruleIds: ['local-cargo-build', 'another'],
    priority: 100,
    message: 'windows-dev 预设要求确认 build。',
    tool: 'dev_exec',
    executable: 'cargo',
    subcommand: 'build',
    operations: ['build'],
    targets: ['src/main.rs'],
    requiresNetwork: false,
    modifiesEnvironment: false,
    compound: false,
    parseOk: true,
    profile: 'windows-dev',
    sandboxMode: 'workspace-write',
    sandboxEnforcement: 'partial',
    escalation: 'untrusted-workspace',
    recordedAt: '2026-11-27T06:00:00.000Z',
  })

  const context = buildApprovalContext({ ctx: fakeCtx(), runtime, version: '0.5.0', logger }, 'call-1', 'session-1')
  assert.equal(context.found, true)
  assert.equal(context.decision, 'ask')
  assert.equal(context.reason, 'preset-default')
  assert.deepEqual(context.ruleIds, ['local-cargo-build', 'another'])
  assert.equal(context.executable, 'cargo')
  assert.deepEqual(context.operations, ['build'])
  assert.deepEqual(context.targets, ['src/main.rs'])
  assert.deepEqual(context.sandbox, { mode: 'workspace-write', enforcement: 'partial' })
  assert.equal(context.escalation, 'untrusted-workspace')
  assert.equal(context.aiReview, null, '没有发生复核时必须如实为 null')
})

test('审批上下文：不包含环境变量值，只给布尔标记', () => {
  const runtime = runtimeWithApproval({
    callId: 'call-2',
    sessionId: 'session-1',
    decision: 'deny',
    reason: 'deny-managed-environment',
    modifiesEnvironment: true,
    profile: 'windows-dev',
    sandboxMode: 'workspace-write',
  })
  const context = buildApprovalContext({ ctx: fakeCtx(), runtime, version: '0.5.0', logger }, 'call-2', 'session-1')
  assert.equal(context.modifiesEnvironment, true)
  // 响应里不允许出现任何环境变量取值字段。
  const keys = Object.keys(context).map((key) => key.toLowerCase())
  assert.equal(keys.some((key) => key.includes('envvalue') || key === 'env' || key === 'environment'), false)
  const serialised = JSON.stringify(context)
  assert.equal(/PATH=|TOKEN|SECRET|sk-/.test(serialised), false)
})
