/**
 * 设置接口的纯函数测试。
 *
 * 只覆盖不依赖 HTTP 与宿主的两部分：请求体校验与配置合并；再各用一组替身验证
 * `buildSettingsState` 的字段完整性、只读判定与接管判定。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { loadPolicyConfig } from '../../src/config/load.js'
import {
  SETTINGS_ROUTE_PREFIX,
  applySettingsPatch,
  buildApprovalContext,
  buildModelCatalog,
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
  llm?: any
  webServerRegister?: (route: any) => () => void
  workingDirectoryRoot?: string
} = {}) {
  const agents = options.preset === undefined && options.workingDirectoryRoot === undefined
    ? []
    : [{ session: { id: 's1' } }]
  const services: Record<string, any> = {}
  if (options.hasEditor !== false) services.configEditor = { edit: async () => {} }
  services.agents = { list: () => agents }
  if (options.preset !== undefined) services.permissionPresets = { current: () => options.preset }
  if (options.workingDirectoryRoot !== undefined) {
    services.workingDirectory = { get: () => options.workingDirectoryRoot }
  }
  if (options.llm !== undefined) services.llm = options.llm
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

/** 用真实分层加载器构造只读状态替身：行配置变化会改变生效配置。 */
function runtimeFromRow(rowConfig: Record<string, any>, dshHome: string): any {
  const workspaceRoot = process.cwd()
  const load = (config: Record<string, any>) => loadPolicyConfig({
    workspaceRoot,
    dshHome,
    userProfile: dshHome,
    rowConfig: config,
    useCache: false,
  })
  return {
    auditDirectory: '',
    configFor: () => load(rowConfig),
    configForRow: (next: Record<string, any>) => load(next),
    review: { status: () => undefined },
    validateConfiguration: () => ({ errors: [] }),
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
    protectedPaths: ['E:/secret/**', '  E:/keys/**  '],
    auditEnabled: false,
    auditRetentionDays: 7,
    auditMaxFileBytes: 2 * 1024 * 1024,
    profileTimeoutMs: 60000,
    preferOfflineDependencies: true,
  })
  assert.equal(all.ok, true)
  assert.deepEqual(all.ok && all.patch, {
    profile: 'windows-build',
    shellTools: 'restrict',
    trustedRoots: ['E:/a', 'E:/b'],
    protectedPaths: ['E:/secret/**', 'E:/keys/**'],
    auditEnabled: false,
    auditRetentionDays: 7,
    auditMaxFileBytes: 2 * 1024 * 1024,
    profileTimeoutMs: 60000,
    preferOfflineDependencies: true,
  })
})

test('请求体校验：新增数值字段按边界校验，超时不超过当前硬上限', () => {
  const invalid: Array<[unknown, RegExp]> = [
    [{ protectedPaths: 'E:/a' }, /受保护路径/],
    [{ protectedPaths: [''] }, /受保护路径/],
    [{ auditRetentionDays: 0 }, /审计保留天数/],
    [{ auditRetentionDays: 3651 }, /审计保留天数/],
    [{ auditRetentionDays: 1.5 }, /整数/],
    [{ auditMaxFileBytes: 1024 }, /审计文件上限/],
    [{ auditMaxFileBytes: 2 * 1024 * 1024 * 1024 }, /审计文件上限/],
    [{ profileTimeoutMs: 500 }, /默认超时/],
    [{ profileTimeoutMs: '60000' }, /整数/],
    [{ preferOfflineDependencies: 'yes' }, /优先离线/],
  ]
  for (const [body, pattern] of invalid) {
    const result = validateSettingsPatch(body)
    assert.equal(result.ok, false, `应拒绝：${JSON.stringify(body)}`)
    assert.match(result.ok === false ? result.error : '', pattern)
  }

  const overCeiling = validateSettingsPatch({ profileTimeoutMs: 700000 }, { maxTimeoutMs: 600000 })
  assert.equal(overCeiling.ok, false)
  assert.match(overCeiling.ok === false ? overCeiling.error : '', /硬上限/)

  const atCeiling = validateSettingsPatch({ profileTimeoutMs: 600000 }, { maxTimeoutMs: 600000 })
  assert.equal(atCeiling.ok, true)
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
    [{ trustCurrentWorkspace: 'yes' }, /信任当前工作区/],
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
  }, 'windows-strict')
  assert.equal(merged.profile, 'windows-strict')
  assert.equal(merged.profiles['windows-strict'].shellTools, 'restrict', 'shellTools 必须写在运行时优先读取的预设级字段')
  assert.equal(merged.policy, undefined, 'shellTools 不再写会被预设遮住的 policy 级字段')
  assert.deepEqual(merged.workspace.trustedRoots, ['E:/x'])
  assert.equal(merged.audit.enabled, false)

  // 没有预设上下文时仍退回 policy 级字段，避免丢掉改动的兜底路径。
  const anonymous = applySettingsPatch({}, { shellTools: 'restrict' })
  assert.equal(anonymous.policy.shellTools, 'restrict')
  assert.equal(anonymous.profiles, undefined)
})

test('配置合并：新增字段写入正确路径，并按预设保存', () => {
  const row = { profiles: { 'windows-dev': { paths: { build: 'E:/w/build' } } } }
  const merged = applySettingsPatch(row, {
    protectedPaths: ['E:/secret/**'],
    auditRetentionDays: 7,
    auditMaxFileBytes: 2 * 1024 * 1024,
    profileTimeoutMs: 60000,
    preferOfflineDependencies: true,
  }, 'windows-dev')

  assert.deepEqual(merged.workspace.protectedPaths, ['E:/secret/**'])
  assert.equal(merged.audit.retentionDays, 7)
  assert.equal(merged.audit.maxFileBytes, 2 * 1024 * 1024)
  assert.equal(merged.profiles['windows-dev'].timeoutMs, 60000)
  assert.equal(merged.profiles['windows-dev'].behavior.preferOfflineDependencies, true)
  assert.deepEqual(merged.profiles['windows-dev'].paths, { build: 'E:/w/build' }, '同一预设下的其它键必须保留')
  assert.deepEqual(row.profiles['windows-dev'].paths, { build: 'E:/w/build' }, '入参不得被修改')

  // 同一次保存里改了预设：按预设保存的字段写到新预设。
  const switched = applySettingsPatch({}, { profile: 'windows-strict', profileTimeoutMs: 90000 })
  assert.equal(switched.profiles['windows-strict'].timeoutMs, 90000)
  assert.equal(switched.profiles['windows-dev'], undefined)

  // 没有预设上下文时，按预设保存的字段被跳过，而不是写到错误的预设。
  const anonymous = applySettingsPatch({}, { profileTimeoutMs: 30000 })
  assert.equal(anonymous.profiles, undefined)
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
    'trustCurrentWorkspace', 'workspaceRoot',
    'protectedPaths', 'auditEnabled', 'auditRetentionDays', 'auditMaxFileBytes',
    'profileTimeoutMs', 'maxTimeoutMs', 'preferOfflineDependencies',
    'auditDirectory', 'writable', 'overridden', 'errors', 'directories', 'pathTemplates',
    'rules', 'layers', 'configPath', 'review',
  ]) {
    assert.ok(key in state, `缺少键 ${key}`)
  }
  assert.equal(state.profile, 'windows-dev')
  assert.equal(state.shellTools, 'ask')
  assert.equal(state.trustCurrentWorkspace, true)
  assert.equal(state.auditEnabled, true)
  assert.deepEqual(state.profiles, ['windows-dev', 'windows-strict', 'windows-build'])
  assert.ok(String(state.directories.build).includes('.dsh-work'))
  assert.equal(state.pathTemplates.build, '${WORKSPACE}/.dsh-work/build', '编辑框保留原始模板文本')
  assert.equal(state.writable, true)
  // 缺失配置时用与 config/default.yaml 一致的默认值。
  assert.deepEqual(state.protectedPaths, [])
  assert.equal(state.auditRetentionDays, 30)
  assert.equal(state.auditMaxFileBytes, 4 * 1024 * 1024)
  assert.equal(state.profileTimeoutMs, 120000)
  assert.equal(state.maxTimeoutMs, 600000)
  assert.equal(state.preferOfflineDependencies, false)
})

test('状态视图：目录解析优先使用活跃会话工作区而不是进程 cwd', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-settings-workspace-'))
  try {
    const state = buildSettingsState({
      ctx: fakeCtx({ workingDirectoryRoot: root }),
      runtime: fakeRuntime(),
      version: '0.5.0',
      logger,
    })
    assert.equal(state.directories.build, join(root, '.dsh-work', 'build'))
    assert.equal(state.directories.venv, join(root, '.dsh-work', 'venv'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('状态视图：数值与偏好字段读取生效配置', () => {
  const runtime = fakeRuntime({
    policy: { shellTools: 'ask', maxTimeoutMs: 300000 },
    audit: { enabled: true, retentionDays: 14, maxFileBytes: 2 * 1024 * 1024 },
    workspace: { trustedRoots: [], protectedPaths: ['E:/secret/**'] },
    profiles: {
      'windows-dev': {
        timeoutMs: 45000,
        maxTimeoutMs: 200000,
        behavior: { preferOfflineDependencies: true },
        paths: {
          build: '${WORKSPACE}/.dsh-work/build',
          cache: '${WORKSPACE}/.dsh-work/cache',
          temp: '${WORKSPACE}/.dsh-work/tmp',
          config: '${WORKSPACE}/.dsh-work/config',
          venv: '${WORKSPACE}/.dsh-work/venv',
        },
      },
    },
  })
  const state = buildSettingsState({ ctx: fakeCtx(), runtime, version: '0.3.0', logger })
  assert.deepEqual(state.protectedPaths, ['E:/secret/**'])
  assert.equal(state.auditRetentionDays, 14)
  assert.equal(state.auditMaxFileBytes, 2 * 1024 * 1024)
  assert.equal(state.profileTimeoutMs, 45000)
  assert.equal(state.maxTimeoutMs, 200000, '取预设上限与部署上限中较小者')
  assert.equal(state.preferOfflineDependencies, true)
})

test('状态视图：新增字段被全局配置覆盖时出现在 overridden 里', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dev-policy-settings-'))
  const file = join(dir, 'config.yaml')
  writeFileSync(file, [
    'schemaVersion: 1',
    'profile: windows-dev',
    'workspace:',
    '  protectedPaths:',
    "    - 'E:/secret/**'",
    'audit:',
    '  retentionDays: 7',
    '  maxFileBytes: 1048576',
    'profiles:',
    '  windows-dev:',
    '    timeoutMs: 60000',
    '    behavior:',
    '      preferOfflineDependencies: true',
  ].join('\n'))
  const runtime = fakeRuntime({ sourcePaths: { global: file } })
  const state = buildSettingsState({ ctx: fakeCtx(), runtime, version: '0.3.0', logger })
  assert.deepEqual(state.overridden.sort(), [
    'auditMaxFileBytes',
    'auditRetentionDays',
    'preferOfflineDependencies',
    'profile',
    'profileTimeoutMs',
    'protectedPaths',
  ])
})

test('状态视图：shellTools 写入预设级字段后能正确回显', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dev-policy-shell-tools-'))
  try {
    const row = applySettingsPatch({}, { shellTools: 'restrict' }, 'windows-dev')
    const runtime = runtimeFromRow(row, join(dir, '.dsh'))
    const state = buildSettingsState({ ctx: fakeCtx(), runtime, version: '0.5.0', logger })
    assert.equal(state.shellTools, 'restrict', '内置预设的 ask 不得再遮住页面写入的 restrict')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('状态视图：保存响应按传入的新行配置计算，而不是旧运行时', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dev-policy-save-state-'))
  try {
    const dshHome = join(dir, '.dsh')
    // 运行时模拟保存前的插件行：空配置；不传 rowConfig 时它只能读到默认值。
    const runtime = runtimeFromRow({}, dshHome)
    const nextRow = applySettingsPatch({}, {
      shellTools: 'restrict',
      trustedRoots: ['E:/trusted'],
      auditRetentionDays: 7,
    }, 'windows-dev')

    const stale = buildSettingsState({ ctx: fakeCtx(), runtime, version: '0.5.0', logger })
    assert.equal(stale.shellTools, 'ask')
    assert.equal(stale.auditRetentionDays, 30)

    const saved = buildSettingsState({ ctx: fakeCtx(), runtime, version: '0.5.0', logger }, { rowConfig: nextRow })
    assert.equal(saved.shellTools, 'restrict')
    assert.deepEqual(saved.trustedRoots, ['E:/trusted'])
    assert.equal(saved.auditRetentionDays, 7)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('状态视图：只有当前预设的 shellTools 才算被全局配置覆盖', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dev-policy-shell-override-'))
  try {
    const file = join(dir, 'config.yaml')

    // policy 级字段只是预设缺失时的兜底，不会覆盖页面写入的预设级字段。
    writeFileSync(file, ['policy:', '  shellTools: restrict'].join('\n'))
    const policyOnly = buildSettingsState({
      ctx: fakeCtx(),
      runtime: fakeRuntime({ sourcePaths: { global: file } }),
      version: '0.5.0',
      logger,
    })
    assert.equal(policyOnly.overridden.includes('shellTools'), false)

    // 全局层直接写当前预设的 shellTools 时，页面写入才会被覆盖。
    writeFileSync(file, ['profiles:', '  windows-dev:', '    shellTools: restrict'].join('\n'))
    const profileLevel = buildSettingsState({
      ctx: fakeCtx(),
      runtime: fakeRuntime({ sourcePaths: { global: file } }),
      version: '0.5.0',
      logger,
    })
    assert.equal(profileLevel.overridden.includes('shellTools'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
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

test('状态视图：webServer 缺失时注册返回 null 而不是伪装成成功', () => {
  const ctx = fakeCtx()
  const original = ctx.get
  ctx.get = (name: string) => (name === 'webServer' ? undefined : original(name))

  const dispose = registerSettingsRoutes({ ctx, runtime: fakeRuntime(), version: '0.3.0', logger })
  assert.equal(dispose, null)
})

test('状态视图：webServer 注册抛错时返回 null 并保留错误', () => {
  const ctx = fakeCtx({
    webServerRegister: () => { throw new Error('route already registered') },
  })
  assert.equal(registerSettingsRoutes({ ctx, runtime: fakeRuntime(), version: '0.3.0', logger }), null)
})

test('保存接口：成功响应用新行配置计算状态，并写入预设级 shellTools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dev-policy-save-http-'))
  try {
    const dshHome = join(dir, '.dsh')
    const userProfile = join(dir, 'user')
    const workspaceRoot = process.cwd()
    const initialRow: Record<string, any> = {}
    let committedRow: Record<string, any> = initialRow

    // 与真实运行时一致：configFor 读取保存前的行配置，configForRow 读取传入的新配置。
    const load = (rowConfig: Record<string, any>) => loadPolicyConfig({
      workspaceRoot,
      dshHome,
      userProfile,
      rowConfig,
      useCache: false,
    })
    const runtime = {
      auditDirectory: '',
      configFor: () => load(initialRow),
      configForRow: (rowConfig: Record<string, any>) => load(rowConfig),
      review: { status: () => undefined },
      validateConfiguration: () => ({ errors: [] }),
    }

    let handler: ((request: any, response: any) => Promise<void>) | undefined
    const services: Record<string, any> = {
      configEditor: {
        edit: async (_entry: any, change: (current: any, inherited: any) => any) => {
          committedRow = change(initialRow, {})
        },
        entries: () => [
          { options: { id: 'dev-policy', name: 'dsh-dev-policy', config: committedRow } },
        ],
      },
      webServer: {
        register: (route: any) => {
          handler = route.handler
          return () => {}
        },
      },
    }
    const ctx = {
      fiber: { entry: { id: 'dev-policy', options: { id: 'dev-policy', name: 'dsh-dev-policy' } } },
      get: (name: string) => services[name],
    }

    const dispose = registerSettingsRoutes({ ctx, runtime, version: '0.5.0', logger })
    assert.ok(dispose)
    assert.equal(typeof handler, 'function')

    const request: any = Readable.from([Buffer.from(JSON.stringify({
      auditRetentionDays: 7,
      shellTools: 'restrict',
      trustedRoots: ['E:/trusted'],
      profileTimeoutMs: 90000,
      preferOfflineDependencies: true,
      paths: {
        build: '${WORKSPACE}/.dsh-work/build2',
        cache: '${WORKSPACE}/.dsh-work/cache2',
        temp: '${WORKSPACE}/.dsh-work/tmp2',
        config: '${WORKSPACE}/.dsh-work/config2',
        venv: '${WORKSPACE}/.dsh-work/venv2',
      },
      reviewEnabled: true,
      reviewMode: 'ask-user',
      reviewProvider: 'deepseek',
      reviewModel: 'deepseek-chat',
      reviewTimeoutMs: 30000,
      reviewOperations: ['git-write'],
    }))])
    request.url = SETTINGS_ROUTE_PREFIX + '/settings'
    request.method = 'POST'
    const response: any = {
      headersSent: false,
      writableEnded: false,
      statusCode: 0,
      body: '',
    }
    response.writeHead = (status: number): void => { response.statusCode = status }
    response.end = (text: string): void => {
      response.body = text
      response.writableEnded = true
    }

    await handler!(request, response)

    assert.equal(response.statusCode, 200)
    const body = JSON.parse(response.body)
    assert.equal(body.ok, true)
    assert.equal(body.state.auditRetentionDays, 7, '响应必须反映刚写入的审计保留天数')
    assert.equal(body.state.shellTools, 'restrict', '响应必须反映刚写入的 shellTools')
    assert.deepEqual(body.state.trustedRoots, ['E:/trusted'])
    assert.equal(body.state.profileTimeoutMs, 90000)
    assert.equal(body.state.preferOfflineDependencies, true)
    assert.equal(body.state.pathTemplates.build, '${WORKSPACE}/.dsh-work/build2')
    assert.equal(body.state.directories.build.endsWith('.dsh-work\\build2'), true)
    assert.equal(body.state.review.enabled, true)
    assert.equal(body.state.review.mode, 'ask-user')
    assert.equal(body.state.review.provider, 'deepseek')
    assert.equal(body.state.review.model, 'deepseek-chat')
    assert.equal(body.state.review.timeoutMs, 30000)
    assert.deepEqual(body.state.review.operations, ['git-write'])

    assert.equal(committedRow.profiles['windows-dev'].shellTools, 'restrict')
    assert.equal(committedRow.audit.retentionDays, 7)
    assert.equal(committedRow.profiles['windows-dev'].timeoutMs, 90000)
    assert.equal(committedRow.review.enabled, true)
    dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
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

/* ------------------------------------------------------------------ */
/* 可编辑的工作区目录与 AI 复核                                        */
/* ------------------------------------------------------------------ */

const WORKSPACE_ROOT = 'E:\\Tools\\dsh-dev-policy'

test('目录校验：五个键齐全、非空，且解析后位于工作区内', () => {
  const valid = {
    build: '${WORKSPACE}/.dsh-work/build',
    cache: '${WORKSPACE}/.dsh-work/cache',
    temp: '${WORKSPACE}/.dsh-work/tmp',
    config: '${WORKSPACE}/.dsh-work/config',
    venv: '${WORKSPACE}/.dsh-work/venv',
  }
  const context = { workspaceRoot: WORKSPACE_ROOT, dshHome: 'C:\\Users\\admin\\.dsh', userProfile: 'C:\\Users\\admin' }

  const accepted = validateSettingsPatch({ paths: valid }, { pathContext: context })
  assert.equal(accepted.ok, true)
  assert.deepEqual(accepted.ok && accepted.patch.paths, valid)

  for (const body of [
    { paths: 'nope' },
    { paths: { build: valid.build } },
    { paths: { ...valid, cache: '  ' } },
  ]) {
    assert.equal(validateSettingsPatch(body, { pathContext: context }).ok, false, JSON.stringify(body))
  }

  const outside = validateSettingsPatch({
    paths: { ...valid, build: 'C:/outside/build' },
  }, { pathContext: context })
  assert.equal(outside.ok, false)
  assert.match(outside.ok === false ? outside.error : '', /工作区/)
})

test('复核校验：模式、超时、操作与启用前置条件', () => {
  const valid = {
    reviewEnabled: true,
    reviewMode: 'approve-for-me',
    reviewProvider: 'deepseek',
    reviewModel: 'deepseek-chat',
    reviewTimeoutMs: 15000,
    reviewOperations: ['git-write'],
    reviewOnDeny: 'ask-user',
  }
  assert.equal(validateSettingsPatch(valid).ok, true)

  for (const [body, pattern] of [
    [{ reviewEnabled: 'yes' }, /布尔/],
    [{ reviewMode: 'auto' }, /模式/],
    [{ reviewTimeoutMs: 500 }, /超时/],
    [{ reviewOperations: ['git-write', 'unknown'] }, /可复核操作/],
    [{ reviewOnDeny: 'auto' }, /拒绝处置/],
    [{ reviewEnabled: true, reviewMode: 'approve-for-me', reviewOperations: ['git-write'] }, /Provider/],
    [{ reviewEnabled: true, reviewMode: 'approve-for-me', reviewProvider: 'p', reviewModel: 'm', reviewOperations: [] }, /复核操作/],
  ] as Array<[any, RegExp]>) {
    const result = validateSettingsPatch(body)
    assert.equal(result.ok, false, JSON.stringify(body))
    assert.match(result.ok === false ? result.error : '', pattern)
  }

  // 部分更新时，缺失字段用当前生效值补齐。
  const partial = validateSettingsPatch(
    { reviewEnabled: true },
    { review: { enabled: false, mode: 'approve-for-me', provider: 'p', model: 'm', operations: ['git-write'] } },
  )
  assert.equal(partial.ok, true)
  const missingProvider = validateSettingsPatch(
    { reviewEnabled: true },
    { review: { enabled: false, mode: 'approve-for-me', provider: '', model: '', operations: [] } },
  )
  assert.equal(missingProvider.ok, false)
})

test('配置合并：目录与复核字段写入正确路径', () => {
  const merged = applySettingsPatch({}, {
    paths: {
      build: '${WORKSPACE}/b', cache: '${WORKSPACE}/c', temp: '${WORKSPACE}/t',
      config: '${WORKSPACE}/cf', venv: '${WORKSPACE}/v',
    },
    reviewEnabled: true,
    reviewMode: 'approve-for-me',
    reviewProvider: 'deepseek',
    reviewModel: 'deepseek-chat',
    reviewTimeoutMs: 15000,
    reviewOperations: ['git-write'],
    reviewOnDeny: 'ask-user',
  }, 'windows-dev')

  assert.deepEqual(merged.profiles['windows-dev'].paths, {
    build: '${WORKSPACE}/b', cache: '${WORKSPACE}/c', temp: '${WORKSPACE}/t',
    config: '${WORKSPACE}/cf', venv: '${WORKSPACE}/v',
  })
  assert.deepEqual(merged.review, {
    enabled: true,
    mode: 'approve-for-me',
    provider: 'deepseek',
    model: 'deepseek-chat',
    timeoutMs: 15000,
    operations: ['git-write'],
    onDeny: 'ask-user',
  })
})

/* ------------------------------------------------------------------ */
/* 模型目录                                                            */
/* ------------------------------------------------------------------ */

test('模型目录：从 ctx.llm 读取 Provider 与模型', async () => {
  const llm = {
    listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'openai', name: 'OpenAI' }],
    listModels: async (provider: string) => {
      if (provider === 'deepseek') {
        return [
          { provider: 'deepseek', id: 'deepseek-chat', name: 'DeepSeek Chat' },
          { provider: 'deepseek', id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
          { provider: 'deepseek', id: 'deepseek-chat', name: '重复项' },
        ]
      }
      throw new Error('offline')
    },
  }
  const catalog = await buildModelCatalog({ ctx: fakeCtx({ llm }), runtime: fakeRuntime(), version: '0.5.0', logger })
  assert.equal(catalog.available, true)
  assert.equal(catalog.providers.length, 2)
  assert.equal(catalog.providers[0].name, 'DeepSeek')
  assert.deepEqual(catalog.providers[0].models, [
    { id: 'deepseek-chat', name: 'DeepSeek Chat' },
    { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
  ], '重复模型只保留第一次出现的')
  assert.equal(catalog.providers[1].error, 'offline')
  assert.deepEqual(catalog.providers[1].models, [], '单个 Provider 失败不影响其它 Provider')
})

test('模型目录：没有 ctx.llm 或读取超时都退回不可用/报错', async () => {
  const absent = await buildModelCatalog({ ctx: fakeCtx(), runtime: fakeRuntime(), version: '0.5.0', logger })
  assert.equal(absent.available, false)
  assert.deepEqual(absent.providers, [])

  const hanging = {
    listProviders: () => [{ id: 'slow', name: 'Slow' }],
    listModels: () => new Promise(() => {}),
  }
  // 超时计时器在实现里是 unref 的；测试期间保留一个 ref 句柄，避免事件循环在
  // 没有其它任务时提前结束，把这个等待超时的用例判成 cancelledByParent。
  const keepAlive = setTimeout(() => {}, 1000)
  try {
    const timedOut = await buildModelCatalog(
      { ctx: fakeCtx({ llm: hanging }), runtime: fakeRuntime(), version: '0.5.0', logger },
      { timeoutMs: 10 },
    )
    assert.equal(timedOut.providers[0].models.length, 0)
    assert.match(String(timedOut.providers[0].error), /超时/)
  } finally {
    clearTimeout(keepAlive)
  }
})
