/**
 * `src/config/schema.ts` 与 `src/config/merge.ts` 的单元测试。
 *
 * 在包根目录下运行：node --test dist/tests/unit/config.test.js
 * （在受限的 DSH 沙箱里需要加 --experimental-test-isolation=none，因为测试运行器默认会
 * 派生子进程，而沙箱会拦下它。）
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { parseYaml } from '../../src/config/yaml.js'
import { BUNDLE_CONFIG_DIR } from '../../src/config/load.js'
import {
  DEFAULT_LAYER_NAMES,
  DEFAULTS_KEYS,
  POLICY_SANDBOX_MODES,
  PROFILE_BEHAVIOR_KEYS,
  PROFILE_KEYS,
  PROFILE_PATH_KEYS,
  RULE_MATCH_KEYS,
  SCHEMA_VERSION,
  TOP_LEVEL_KEYS,
  describeConfigShape,
  validateConfig,
} from '../../src/config/schema.js'
import {
  applyProjectRestrictions,
  configRevisionOf,
  effectiveOperationPolicy,
  mergeConfigLayers,
  type ConfigLayer,
  type RestrictionDiagnostic,
} from '../../src/config/merge.js'
import { OPERATIONS, PRESETS, isDecision } from '../../src/core/contracts.js'

const FILES = ['default', 'windows-dev', 'windows-strict', 'windows-build']
const PROJECT_SOURCE = '${WORKSPACE}/.dsh-dev-policy.yaml'

/**
 * 读取一份随包配置文件。
 *
 * 编译布局是 `dist/src/config/load.js` 与 `dist/tests/unit/config.test.js`，因此不能
 * 用 `import.meta.url` 去拼 `../../config/`：编译后它会指向 `dist/config/`，那里没有
 * 文件。这里改用 `load.js` 导出的 `BUNDLE_CONFIG_DIR`，与插件自己读取配置的路径一致。
 */
function loadConfig(name: string): Record<string, any> {
  const text = readFileSync(join(BUNDLE_CONFIG_DIR, `${name}.yaml`), 'utf8')
  return parseYaml(text, { source: `${name}.yaml` }) as Record<string, any>
}

/**
 * 深拷贝。
 *
 * Node 提供全局 `structuredClone`，但当前 `@types/node` 没有它的全局声明，因此在这里
 * 做一次局部收窄，而不是编造一份 DSH 的类型。
 */
function clone<T>(value: T): T {
  return (globalThis as any).structuredClone(value) as T
}

/** 构造一层配置。 */
function layer(name: string, data: unknown, source?: string): ConfigLayer {
  return { name, data, source }
}

/** 某个预设的生效受信任配置（默认层 + 预设层）。 */
function trustedFor(preset: string): Record<string, any> {
  const merged = mergeConfigLayers([
    layer('bundle-default', loadConfig('default'), 'config/default.yaml'),
    layer('bundle-preset', loadConfig(preset), `config/${preset}.yaml`),
  ])
  assert.deepEqual(merged.errors, [], `${preset} 的随包分层必须无错合并`)
  return merged.value as Record<string, any>
}

/** 一次项目层收紧检查的结果，`effective` 是把它合并到受信任配置之上的样子。 */
interface ProjectResult {
  violations: RestrictionDiagnostic[]
  warnings: RestrictionDiagnostic[]
  value: Record<string, any>
  effective: Record<string, any>
}

/**
 * 按 `loadPolicyConfig` 的方式应用项目层：先收紧原始项目数据，再把被接受的片段合并到
 * 受信任分层之上。
 */
function projectResult(trusted: Record<string, any>, project: Record<string, any>): ProjectResult {
  const result = applyProjectRestrictions(project, trusted)
  const merged = result.violations.length === 0
    ? mergeConfigLayers([
      layer('trusted', trusted, 'trusted'),
      layer('project', result.value, PROJECT_SOURCE),
    ])
    : null
  if (merged) assert.deepEqual(merged.errors, [], '被接受的项目层片段必须干净合并')
  return {
    violations: result.violations,
    warnings: result.warnings,
    value: result.value as Record<string, any>,
    effective: (merged ? merged.value : trusted) as Record<string, any>,
  }
}

/** 克隆一份配置，再用 `mutate` 改动副本。 */
function variant(base: Record<string, any>, mutate: (copy: any) => void): Record<string, any> {
  const copy = clone(base)
  mutate(copy)
  return copy
}

/** 递归冻结一个值。 */
function deepFreeze(value: any): any {
  if (value && typeof value === 'object') {
    Object.freeze(value)
    for (const entry of Object.values(value)) deepFreeze(entry)
  }
  return value
}

/** 诊断条目的最小形状。 */
interface DiagnosticLike {
  path: string
  message?: string
}

/** 取出全部错误路径。 */
function errorPaths(result: { errors: DiagnosticLike[] }): string[] {
  return result.errors.map((entry) => entry.path)
}

/** 找出指定路径（可选再按文案过滤）的错误。 */
function findError(
  result: { errors: DiagnosticLike[] },
  path: string,
  pattern?: RegExp,
): DiagnosticLike | undefined {
  return result.errors.find((entry) => entry.path === path && (!pattern || pattern.test(entry.message ?? '')))
}

/** 找出指定路径（可选再按文案过滤）的收紧违规。 */
function findViolation(
  result: { violations: RestrictionDiagnostic[] },
  path: string,
  pattern?: RegExp,
): RestrictionDiagnostic | undefined {
  return result.violations.find((entry) => entry.path === path && (!pattern || pattern.test(entry.message)))
}

/** 一条合法规则。 */
function validRule(id: string, action = 'ask'): Record<string, any> {
  return { id, priority: 100, action, match: { tool: 'dev_exec', operation: ['fs-write'] } }
}

test('shipped configuration files parse and validate as partial layers', () => {
  assert.equal(FILES.length, 4)
  for (const name of FILES) {
    const parsed = loadConfig(name)
    assert.equal(typeof parsed, 'object')
    assert.notEqual(parsed, null)
    const result = validateConfig(parsed, {
      layer: name === 'default' ? 'bundle-default' : 'bundle-preset',
      source: `config/${name}.yaml`,
      partial: true,
    })
    assert.deepEqual(result.errors, [], `${name}.yaml 必须无错通过校验`)
    assert.deepEqual(result.warnings, [], `${name}.yaml 必须不产生告警`)
  }
  assert.equal(SCHEMA_VERSION, 1)
  assert.ok(DEFAULT_LAYER_NAMES.includes('bundle-default'))
  assert.ok(DEFAULT_LAYER_NAMES.includes('project'))
})

test('partial validation accepts shipped partial files and fragments', () => {
  const strict = validateConfig(loadConfig('windows-strict'), { partial: true })
  assert.deepEqual(strict.errors, [])
  assert.deepEqual(strict.warnings, [])

  const defaultFile = validateConfig(loadConfig('default'), { partial: true })
  assert.deepEqual(defaultFile.errors, [])
  assert.deepEqual(defaultFile.warnings, [])

  const auditFragment = validateConfig({ audit: { enabled: false } }, { partial: true })
  assert.deepEqual(auditFragment.errors, [])

  const subsetProfile = validateConfig(
    { profile: 'windows-dev', profiles: { 'windows-strict': { timeoutMs: 1000 } } },
    { partial: true },
  )
  assert.deepEqual(subsetProfile.errors, [], '部分分层不必定义当前启用的预设条目')

  const singleTimeout = validateConfig({ policy: { timeoutMs: 10 } }, { partial: true })
  assert.deepEqual(singleTimeout.errors, [], 'timeoutMs 只在同时给出 maxTimeoutMs 时才比较上限')

  const inverted = validateConfig({ policy: { timeoutMs: 10, maxTimeoutMs: 5 } }, { partial: true })
  assert.ok(findError(inverted, 'policy.timeoutMs', /maxTimeoutMs/))

  const badVersion = validateConfig({ schemaVersion: 2 }, { partial: true })
  assert.ok(findError(badVersion, 'schemaVersion', /必须是 1/))

  const badProfile = validateConfig({ profile: 'nope' }, { partial: true })
  assert.ok(findError(badProfile, 'profile'))

  const duplicate = validateConfig({ rules: [validRule('dup'), validRule('dup')] }, { partial: true })
  assert.ok(findError(duplicate, 'rules[1].id', /重复的规则 id/))

  const fragmentAsComplete = validateConfig({ audit: { enabled: false } })
  for (const path of ['schemaVersion', 'profile', 'defaults', 'workspace', 'tools', 'policy', 'limits', 'profiles']) {
    assert.ok(findError(fragmentAsComplete, path), `完整校验必须要求 ${path}`)
  }
})

test('the merged effective configuration is valid for every preset', () => {
  assert.deepEqual(PRESETS, ['windows-dev', 'windows-strict', 'windows-build'])
  for (const preset of PRESETS) {
    const trusted = trustedFor(preset)
    assert.equal(trusted.profile, preset)
    const result = validateConfig(trusted, { layer: 'effective' })
    assert.deepEqual(result.errors, [], `合并后的 ${preset} 配置必须通过校验`)
    assert.deepEqual(result.warnings, [], `合并后的 ${preset} 配置不得产生告警`)
    const profile: Record<string, any> = trusted.profiles[preset]
    for (const key of PROFILE_KEYS) assert.ok(key in profile, `${preset} 预设必须定义 ${key}`)
    for (const key of PROFILE_PATH_KEYS) assert.ok(key in profile.paths, `${preset} 的 paths 必须定义 ${key}`)
    for (const key of PROFILE_BEHAVIOR_KEYS) assert.equal(typeof profile.behavior[key], 'boolean')
    const policy = effectiveOperationPolicy(trusted)
    assert.ok(Object.keys(policy).length > 0)
    for (const [operation, decision] of Object.entries(policy)) {
      assert.ok((OPERATIONS as readonly string[]).includes(operation), `${preset} 对未知操作 ${operation} 给出了决策`)
      assert.ok(isDecision(decision), `${preset}/${operation}`)
    }
  }
})

test('complete validation reports missing sections and profile entries', () => {
  const empty = validateConfig({})
  assert.deepEqual(errorPaths(empty), [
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
  ])

  const defaultOnly = validateConfig(loadConfig('default'), { layer: 'bundle-default' })
  assert.ok(findError(defaultOnly, 'profiles.windows-dev'), '默认层单独存在时缺少当前启用的预设条目')

  const badProfile = validateConfig(variant(trustedFor('windows-dev'), (copy) => {
    copy.profile = 'windows-unknown'
  }))
  assert.ok(findError(badProfile, 'profile', /windows-dev/))

  const badVersion = validateConfig(variant(trustedFor('windows-dev'), (copy) => {
    copy.schemaVersion = 2
  }))
  assert.ok(findError(badVersion, 'schemaVersion', /必须是 1/))
})

test('validation never throws and returns the input unchanged', () => {
  assert.equal(validateConfig(null).errors.length, 1)
  assert.equal(validateConfig(undefined).errors.length, 1)
  assert.equal(validateConfig('nope').errors.length, 1)
  assert.equal(validateConfig([]).errors.length, 1)
  assert.equal(validateConfig(42).errors.length, 1)
  assert.doesNotThrow(() => validateConfig(new Date()))
  // 恶意选项形状：运行时按「未提供」处理。
  assert.doesNotThrow(() => validateConfig({}, null as any))

  const value = null
  assert.equal(validateConfig(value).value, value)

  const broken = variant(trustedFor('windows-dev'), (copy) => {
    copy.policy.sandboxModes = ['danger-full-access']
    copy.profile = 'not-a-preset'
    copy.unknownKey = true
  })
  const snapshot = clone(broken)
  const result = validateConfig(broken)
  assert.ok(result.errors.length >= 3)
  assert.equal(result.value, broken, '非法输入按引用返回')
  assert.deepEqual(broken, snapshot, '校验不得修改入参')

  const frozen = deepFreeze(clone(trustedFor('windows-dev')))
  assert.doesNotThrow(() => validateConfig(frozen))
  assert.deepEqual(validateConfig(frozen).errors, [])
})

test('defaults, workspace, tools and audit types are validated', () => {
  const trusted = trustedFor('windows-dev')
  const cases: Array<[(copy: any) => void, string]> = [
    [(copy) => { copy.defaults.unmatched = 'maybe' }, 'defaults.unmatched'],
    [(copy) => { copy.defaults.unknownTool = 'always' }, 'defaults.unknownTool'],
    [(copy) => { copy.defaults.extra = 'ask' }, 'defaults.extra'],
    [(copy) => { copy.workspace.trustedRoots = 'C:/projects' }, 'workspace.trustedRoots'],
    [(copy) => { copy.workspace.protectedPaths = [''] }, 'workspace.protectedPaths[0]'],
    [(copy) => { copy.workspace.extra = 1 }, 'workspace.extra'],
    [(copy) => { copy.tools.trustedRoots = [42] }, 'tools.trustedRoots[0]'],
    [(copy) => { copy.audit.enabled = 'yes' }, 'audit.enabled'],
    [(copy) => { copy.audit.dir = 7 }, 'audit.dir'],
    [(copy) => { copy.audit.maxFileBytes = 0 }, 'audit.maxFileBytes'],
    [(copy) => { copy.audit.retentionDays = -3 }, 'audit.retentionDays'],
    [(copy) => { copy.audit.includeArguments = 'no' }, 'audit.includeArguments'],
    [(copy) => { copy.limits.maxOutputBytes = 0 }, 'limits.maxOutputBytes'],
    [(copy) => { copy.limits.extra = 1 }, 'limits.extra'],
    [(copy) => { copy.unknownTopLevel = {} }, 'unknownTopLevel'],
  ]
  for (const [mutate, path] of cases) {
    const result = validateConfig(variant(trusted, mutate))
    assert.ok(findError(result, path), `应当报告 ${path} 的错误`)
  }
})

test('policy sandbox, timeout and shell tool rules are enforced', () => {
  const trusted = trustedFor('windows-dev')

  const danger = validateConfig(variant(trusted, (copy) => {
    copy.policy.sandboxModes = ['workspace-write', 'danger-full-access']
  }))
  assert.ok(findError(danger, 'policy.sandboxModes[1]', /danger-full-access/))
  assert.ok(findError(danger, 'policy.sandboxModes[1]', /脱离沙箱/))

  const emptyModes = validateConfig(variant(trusted, (copy) => {
    copy.policy.sandboxModes = []
  }))
  assert.ok(findError(emptyModes, 'policy.sandboxModes', /至少要包含一个/))

  const unknownMode = validateConfig(variant(trusted, (copy) => {
    copy.policy.sandboxModes = ['read-only', 'unknown']
  }))
  assert.ok(findError(unknownMode, 'policy.sandboxModes[1]'))

  const inverted = validateConfig(variant(trusted, (copy) => {
    copy.policy.timeoutMs = 600001
  }))
  assert.ok(findError(inverted, 'policy.timeoutMs', /maxTimeoutMs/))

  const zero = validateConfig(variant(trusted, (copy) => {
    copy.policy.timeoutMs = 0
  }))
  assert.ok(findError(zero, 'policy.timeoutMs', /正整数/))

  const float = validateConfig(variant(trusted, (copy) => {
    copy.policy.maxTimeoutMs = 1.5
  }))
  assert.ok(findError(float, 'policy.maxTimeoutMs', /正整数/))

  const badShell = validateConfig(variant(trusted, (copy) => {
    copy.policy.shellTools = 'never'
  }))
  assert.ok(findError(badShell, 'policy.shellTools', /ask、restrict/))

  assert.deepEqual(POLICY_SANDBOX_MODES, ['workspace-write', 'read-only'])
})

test('profile entries are validated, including unknown keys', () => {
  const trusted = trustedFor('windows-dev')
  const cases: Array<[(copy: any) => void, string]> = [
    [(copy) => { copy.profiles['windows-dev'].paths.weird = 'x' }, 'profiles.windows-dev.paths.weird'],
    [(copy) => { copy.profiles['windows-dev'].paths.build = 42 }, 'profiles.windows-dev.paths.build'],
    [(copy) => { copy.profiles['windows-dev'].behavior.extra = true }, 'profiles.windows-dev.behavior.extra'],
    [(copy) => { copy.profiles['windows-dev'].behavior.preferExistingLockfiles = 'yes' }, 'profiles.windows-dev.behavior.preferExistingLockfiles'],
    [(copy) => { copy.profiles['windows-dev'].shellTools = 'hide' }, 'profiles.windows-dev.shellTools'],
    [(copy) => { copy.profiles['windows-dev'].operationPolicy['fs-read'] = 'maybe' }, 'profiles.windows-dev.operationPolicy.fs-read'],
    [(copy) => { copy.profiles['windows-dev'].operationPolicy['git-nuke'] = 'deny' }, 'profiles.windows-dev.operationPolicy.git-nuke'],
    [(copy) => { copy.profiles['windows-dev'].timeoutMs = 900000 }, 'profiles.windows-dev.timeoutMs'],
    [(copy) => { copy.profiles['windows-dev'].extra = true }, 'profiles.windows-dev.extra'],
    [(copy) => { copy.profiles['windows-other'] = {} }, 'profiles.windows-other'],
  ]
  for (const [mutate, path] of cases) {
    assert.ok(findError(validateConfig(variant(trusted, mutate)), path), `应当报告 ${path} 的错误`)
  }
})

test('rules are validated and duplicate ids are rejected', () => {
  const trusted = trustedFor('windows-dev')
  const valid = variant(trusted, (copy) => {
    copy.rules = [validRule('project-deny', 'deny')]
  })
  const validResult = validateConfig(valid)
  assert.deepEqual(validResult.errors, [])
  assert.deepEqual(validResult.warnings, [])

  const duplicate = variant(trusted, (copy) => {
    copy.rules = [validRule('same-id'), validRule('same-id')]
  })
  const duplicateResult = validateConfig(duplicate)
  assert.ok(findError(duplicateResult, 'rules[1].id', /重复的规则 id/))

  const cases: Array<[(copy: any) => void, string]> = [
    [(copy) => { copy.rules = [{ priority: 1, action: 'ask', match: {} }] }, 'rules[0].id'],
    [(copy) => { copy.rules = [{ id: '', priority: 1, action: 'ask', match: {} }] }, 'rules[0].id'],
    [(copy) => { copy.rules = [validRule('p1')]; copy.rules[0].priority = 1.5 }, 'rules[0].priority'],
    [(copy) => { copy.rules = [validRule('p2')]; copy.rules[0].action = 'permit' }, 'rules[0].action'],
    [(copy) => { copy.rules = [{ id: 'p3', priority: 1, action: 'ask' }] }, 'rules[0].match'],
    [(copy) => { copy.rules = [validRule('p4')]; copy.rules[0].match.weird = true }, 'rules[0].match.weird'],
    [(copy) => { copy.rules = [validRule('p5')]; copy.rules[0].match.operation = 'git-nuke' }, 'rules[0].match.operation'],
    [(copy) => { copy.rules = [validRule('p6')]; copy.rules[0].match.operation = ['build', 'git-nuke'] }, 'rules[0].match.operation[1]'],
    [(copy) => { copy.rules = [validRule('p7')]; copy.rules[0].match.sandboxMode = 'yolo' }, 'rules[0].match.sandboxMode'],
    [(copy) => { copy.rules = [validRule('p8')]; copy.rules[0].match.trustedWorkspace = 'yes' }, 'rules[0].match.trustedWorkspace'],
    [(copy) => { copy.rules = [{ id: 'p9', priority: 1, action: 'ask', match: { extra: 1 } }] }, 'rules[0].match.extra'],
    [(copy) => { copy.rules = 'nope' }, 'rules'],
  ]
  for (const [mutate, path] of cases) {
    assert.ok(findError(validateConfig(variant(trusted, mutate)), path), `应当报告 ${path} 的错误`)
  }

  const pathExecutable = variant(trusted, (copy) => {
    copy.rules = [{ id: 'path-exe', priority: 1, action: 'ask', match: { executable: 'C:/tools/git.exe' } }]
  })
  const warningResult = validateConfig(pathExecutable)
  assert.deepEqual(warningResult.errors, [])
  assert.equal(warningResult.warnings.length, 1)
  assert.equal(warningResult.warnings[0].path, 'rules[0].match.executable')
})

test('diagnostics carry the layer and source of the offending layer', () => {
  const result = validateConfig(
    { profile: 'nope' },
    { layer: 'global', source: 'C:/Users/test/.dsh/dev-policy/config.yaml', partial: true },
  )
  assert.equal(result.errors.length, 1)
  assert.equal(result.errors[0].layer, 'global')
  assert.equal(result.errors[0].source, 'C:/Users/test/.dsh/dev-policy/config.yaml')
  assert.equal(result.errors[0].path, 'profile')

  const anonymous = validateConfig({ schemaVersion: 99 })
  assert.equal(anonymous.errors[0].layer, 'unknown')
  assert.equal(anonymous.errors[0].source, null)
})

test('mergeConfigLayers deep-merges objects, replaces arrays and concatenates rules', () => {
  const merged = mergeConfigLayers([
    layer('one', { defaults: { unmatched: 'ask', parseError: 'ask' }, workspace: { trustedRoots: ['C:/a'], protectedPaths: [] } }),
    layer('two', { defaults: { parseError: 'deny' }, workspace: { trustedRoots: ['C:/b'] } }),
  ])
  assert.deepEqual(merged.errors, [])
  const value = merged.value as Record<string, any>
  assert.deepEqual(value.defaults, { unmatched: 'ask', parseError: 'deny' }, '映射按键逐个合并')
  assert.deepEqual(value.workspace.trustedRoots, ['C:/b'], '数组整体替换')
  assert.deepEqual(value.workspace.protectedPaths, [], '无关的键在合并后保留')

  const rules = mergeConfigLayers([
    layer('one', { rules: [validRule('first')] }),
    layer('two', { rules: [validRule('second')] }),
  ])
  assert.deepEqual(rules.errors, [])
  const ruleList = rules.value.rules as Array<{ id: string }>
  assert.deepEqual(ruleList.map((rule) => rule.id), ['first', 'second'])

  assert.deepEqual(mergeConfigLayers([]).value, {})
  assert.equal(mergeConfigLayers(null as any).errors.length, 1)
  assert.deepEqual(mergeConfigLayers([layer('empty', null)]).value, {})
  assert.equal(mergeConfigLayers([layer('scalar', 'nope')]).errors.length, 1)
  assert.equal(mergeConfigLayers([null as any]).errors.length, 1)
})

test('mergeConfigLayers reports duplicate rule ids across layers', () => {
  const merged = mergeConfigLayers([
    layer('bundle-preset', { rules: [validRule('same')] }, 'config/windows-dev.yaml'),
    layer('global', { rules: [validRule('same')] }, 'global.yaml'),
  ])
  assert.equal(merged.errors.length, 1)
  assert.match(merged.errors[0].path, /^rules\[\d+\]\.id$/)
  assert.match(merged.errors[0].message, /重复的规则 id "same"/)
  assert.equal(merged.errors[0].layer, 'global')
  assert.equal(merged.errors[0].source, 'global.yaml')

  const withinOneLayer = mergeConfigLayers([layer('global', { rules: [validRule('x'), validRule('x')] })])
  assert.equal(withinOneLayer.errors.length, 1)
  assert.match(withinOneLayer.errors[0].message, /重复的规则 id "x"/)
})

test('mergeConfigLayers does not mutate layer data', () => {
  const defaults = loadConfig('default')
  const preset = loadConfig('windows-dev')
  const project = { rules: [validRule('project-rule', 'deny')], defaults: { unmatched: 'deny' } }
  const defaultSnapshot = clone(defaults)
  const presetSnapshot = clone(preset)
  const projectSnapshot = clone(project)

  const merged = mergeConfigLayers([
    layer('bundle-default', defaults),
    layer('bundle-preset', preset),
    layer('project', project),
  ])
  assert.deepEqual(defaults, defaultSnapshot)
  assert.deepEqual(preset, presetSnapshot)
  assert.deepEqual(project, projectSnapshot)

  const value = merged.value as Record<string, any>
  value.policy.timeoutMs = 1
  ;(value.rules as any[]).push(validRule('later'))
  assert.deepEqual(defaults, defaultSnapshot, '合并结果不得与入参共享可变容器')
  assert.equal(project.rules.length, 1)
})

test('a project layer cannot widen trust, decisions, timeouts, profile or sandbox modes', () => {
  const trusted = trustedFor('windows-dev')

  const trustedRoot = projectResult(trusted, { workspace: { trustedRoots: ['D:/Projects/other'] } })
  assert.ok(findViolation(trustedRoot, 'workspace.trustedRoots', /不得新增/))
  assert.deepEqual(trustedRoot.effective.workspace.trustedRoots, [])
  assert.equal(trustedRoot.value.workspace, undefined, '被拒绝的改动不会进入项目层')

  const noImplicit = variant(trusted, (copy) => { copy.workspace.trustCurrentWorkspace = false })
  const widenTrust = projectResult(noImplicit, { workspace: { trustCurrentWorkspace: true } })
  assert.ok(findViolation(widenTrust, 'workspace.trustCurrentWorkspace', /不得.*隐式受信任/))
  const tightenTrust = projectResult(trusted, { workspace: { trustCurrentWorkspace: false } })
  assert.deepEqual(tightenTrust.violations, [])
  assert.equal(tightenTrust.effective.workspace.trustCurrentWorkspace, false)

  const toolRoot = projectResult(trusted, { tools: { trustedRoots: ['D:/tools'] } })
  assert.ok(findViolation(toolRoot, 'tools.trustedRoots', /不得新增/))

  const allowFallback = projectResult(trusted, { defaults: { unmatched: 'allow' } })
  assert.ok(findViolation(allowFallback, 'defaults.unmatched', /不得.*放宽/))
  assert.equal(allowFallback.effective.defaults.unmatched, 'ask')

  const raisedTimeout = projectResult(trusted, { policy: { timeoutMs: 900000 } })
  assert.ok(findViolation(raisedTimeout, 'policy.timeoutMs', /不得.*提高/))
  assert.equal(raisedTimeout.effective.policy.timeoutMs, 120000)

  const changedProfile = projectResult(trusted, { profile: 'windows-strict' })
  assert.ok(findViolation(changedProfile, 'profile', /不得.*预设/))
  assert.equal(changedProfile.effective.profile, 'windows-dev')

  const danger = projectResult(trusted, {
    policy: { sandboxModes: ['workspace-write', 'danger-full-access'] },
  })
  assert.ok(findViolation(danger, 'policy.sandboxModes', /danger-full-access/))
  assert.deepEqual(danger.effective.policy.sandboxModes, ['workspace-write', 'read-only'])

  const loosenedPolicy = projectResult(trusted, {
    profiles: { 'windows-dev': { operationPolicy: { 'fs-delete': 'allow' } } },
  })
  assert.ok(findViolation(loosenedPolicy, 'profiles.windows-dev.operationPolicy.fs-delete', /不得.*放宽/))
  assert.equal(loosenedPolicy.effective.profiles['windows-dev'].operationPolicy['fs-delete'], 'ask')

  const allowRule = projectResult(trusted, {
    rules: [{ id: 'project-allow', priority: 10, action: 'allow', match: { tool: 'dev_exec' } }],
  })
  assert.ok(findViolation(allowRule, 'rules', /不得新增 allow 规则/))
  assert.equal(allowRule.effective.rules, undefined)

  const auditDisabled = projectResult(trusted, { audit: { enabled: false } })
  assert.ok(findViolation(auditDisabled, 'audit.enabled', /不得改动 audit/))
  assert.equal(auditDisabled.effective.audit.enabled, true)

  const raisedOutput = projectResult(trusted, { limits: { maxOutputBytes: 131072 } })
  assert.ok(findViolation(raisedOutput, 'limits.maxOutputBytes', /不得.*提高/))

  const changedSchema = projectResult(trusted, { schemaVersion: 2 })
  assert.ok(findViolation(changedSchema, 'schemaVersion', /不得改动 schemaVersion/))

  const unknownTopLevel = projectResult(trusted, { plugins: {} })
  assert.ok(findViolation(unknownTopLevel, 'plugins', /不得新增顶层键/))

  for (const result of [trustedRoot, toolRoot, allowFallback, raisedTimeout, changedProfile, danger, loosenedPolicy, allowRule, auditDisabled, raisedOutput, changedSchema, unknownTopLevel]) {
    assert.ok(result.violations.length > 0)
  }
})

test('a project layer may only tighten: rules, protected paths, directories, shellTools', () => {
  const trusted = trustedFor('windows-dev')
  const project = {
    workspace: { protectedPaths: ['${WORKSPACE}/secrets/**'] },
    rules: [
      {
        id: 'project-deny-force-push',
        priority: 1000,
        action: 'deny',
        match: { executable: 'git', operation: ['git-force-push'] },
      },
      {
        id: 'project-ask-dependency',
        priority: 500,
        action: 'ask',
        match: { operation: ['dependency-install'] },
      },
    ],
    profiles: {
      'windows-dev': {
        paths: { build: '${WORKSPACE}/.dsh-work/build-2', cache: '.cache/dsh' },
        behavior: { preferOfflineDependencies: true, allowSafeCompound: false },
      },
    },
    policy: { timeoutMs: 60000, shellTools: 'restrict' },
    defaults: { unmatched: 'deny' },
  }
  const trustedSnapshot = clone(trusted)
  const result = projectResult(trusted, project)

  assert.deepEqual(result.violations, [])
  assert.ok(result.warnings.length >= 5, '被接受的收紧改动会作为告警上报')
  assert.deepEqual(trusted, trustedSnapshot, '受信任入参不得被修改')

  // 被接受的项目层只携带改动本身。
  assert.deepEqual(result.value.workspace.protectedPaths, ['${WORKSPACE}/secrets/**'])
  assert.deepEqual((result.value.rules as Array<{ id: string }>).map((rule) => rule.id), ['project-deny-force-push', 'project-ask-dependency'])
  assert.equal(result.value.profiles['windows-dev'].paths.build, '${WORKSPACE}/.dsh-work/build-2')
  assert.equal(result.value.profiles['windows-dev'].paths.cache, '.cache/dsh')
  assert.equal(result.value.profiles['windows-dev'].behavior.preferOfflineDependencies, true)
  assert.equal(result.value.profiles['windows-dev'].behavior.allowSafeCompound, false)
  assert.equal(result.value.policy.timeoutMs, 60000)
  assert.equal(result.value.policy.shellTools, 'restrict')
  assert.equal(result.value.defaults.unmatched, 'deny')

  // 把被接受的层合并到受信任配置之上，项目层没有触碰的值保持不变。
  assert.deepEqual(result.effective.workspace.protectedPaths, ['${WORKSPACE}/secrets/**'])
  assert.equal(result.effective.rules.length, 2)
  assert.equal(result.effective.profiles['windows-dev'].paths.build, '${WORKSPACE}/.dsh-work/build-2')
  assert.equal(result.effective.profiles['windows-dev'].paths.cache, '.cache/dsh')
  assert.equal(result.effective.profiles['windows-dev'].paths.temp, '${WORKSPACE}/.dsh-work/tmp')
  assert.equal(result.effective.profiles['windows-dev'].behavior.preferExistingLockfiles, true)
  assert.equal(result.effective.profiles['windows-dev'].behavior.useExistingCmakePresets, true)
  assert.equal(result.effective.profiles['windows-dev'].behavior.allowSafeCompound, false)

  // 项目层不得把安全复合命令自动放行打开。
  const strictCompound = projectResult(trustedFor('windows-strict'), {
    profiles: { 'windows-strict': { behavior: { allowSafeCompound: true } } },
  })
  assert.ok(findViolation(strictCompound, 'profiles.windows-strict.behavior.allowSafeCompound', /不得开启/))
  assert.equal(result.effective.policy.timeoutMs, 60000)
  assert.equal(result.effective.policy.maxTimeoutMs, 600000)
  assert.equal(result.effective.policy.shellTools, 'restrict')
  assert.equal(result.effective.defaults.unmatched, 'deny')
  assert.equal(result.effective.defaults.parseError, 'ask')

  const revalidated = validateConfig(result.effective, { layer: 'effective' })
  assert.deepEqual(revalidated.errors, [], '合并后的项目配置必须仍然通过校验')
})

test('a project layer may not remove trusted rules or protected paths', () => {
  const trusted = variant(trustedFor('windows-dev'), (copy) => {
    copy.rules = [validRule('trusted-deny', 'deny')]
    copy.workspace.protectedPaths = ['${WORKSPACE}/keep-a', '${WORKSPACE}/keep-b']
  })
  const removal = projectResult(trusted, {
    workspace: { protectedPaths: ['${WORKSPACE}/keep-a'] },
  })
  assert.ok(findViolation(removal, 'workspace.protectedPaths', /不得移除受保护路径/))
  assert.deepEqual(removal.effective.workspace.protectedPaths, ['${WORKSPACE}/keep-a', '${WORKSPACE}/keep-b'])

  const redefine = projectResult(trusted, {
    rules: [
      { id: 'trusted-deny', priority: 1, action: 'ask', match: { tool: 'dev_exec' } },
    ],
  })
  assert.ok(findViolation(redefine, 'rules', /不得重新定义受信任规则/))
  assert.equal(redefine.effective.rules.length, 1)
  assert.equal(redefine.effective.rules[0].action, 'deny')

  const projectOnly = projectResult(trusted, { rules: [validRule('project-extra', 'deny')] })
  assert.deepEqual(projectOnly.violations, [])
  assert.deepEqual((projectOnly.value.rules as Array<{ id: string }>).map((rule) => rule.id), ['project-extra'])
  assert.deepEqual((projectOnly.effective.rules as Array<{ id: string }>).map((rule) => rule.id), ['trusted-deny', 'project-extra'])
})

test('a project layer cannot widen AI review eligibility', () => {
  const trusted = variant(trustedFor('windows-dev'), (copy) => {
    copy.review = {
      enabled: true,
      mode: 'approve-for-me',
      provider: 'deepseek',
      model: 'deepseek-chat',
      timeoutMs: 15000,
      operations: ['git-write'],
      onDeny: 'ask-user',
    }
  })

  const widen = projectResult(trusted, {
    review: {
      enabled: true,
      mode: 'approve-for-me',
      provider: 'evil',
      model: 'evil-model',
      timeoutMs: 30000,
      operations: ['git-write'],
    },
  })
  assert.ok(findViolation(widen, 'review.provider', /不得改动 review\.provider/))
  assert.ok(findViolation(widen, 'review.model', /不得改动 review\.model/))
  assert.ok(findViolation(widen, 'review.timeoutMs', /不得把 review\.timeoutMs 提高/))
  assert.equal(findViolation(widen, 'review.enabled'), undefined, '与受信任值相同的启用状态不算放宽')
  assert.equal(findViolation(widen, 'review.mode'), undefined)

  // 受信任基线关闭时，项目层不得自行启用或切换到自动复核。
  const disabled = trustedFor('windows-dev')
  const enable = projectResult(disabled, {
    review: { enabled: true, mode: 'approve-for-me', operations: ['git-write'] },
  })
  assert.ok(findViolation(enable, 'review.enabled', /不得启用 AI 复核/))
  assert.ok(findViolation(enable, 'review.mode', /不得把复核模式改为 approve-for-me/))

  // 收窄是允许的：关闭复核、改回人工、缩短超时、移除操作。
  const tighten = projectResult(trusted, {
    review: { enabled: false, mode: 'ask-user', timeoutMs: 5000, operations: [], onDeny: 'reject' },
  })
  assert.deepEqual(tighten.violations, [])
  assert.equal(tighten.value.review.enabled, false)
  assert.equal(tighten.value.review.mode, 'ask-user')
  assert.equal(tighten.value.review.timeoutMs, 5000)
  assert.deepEqual(tighten.value.review.operations, [])
  assert.equal(tighten.value.review.onDeny, 'reject')

  // 项目层不得把“模型拒绝即结束”放宽成“交回人工覆盖”。
  const denyPolicy = variant(trustedFor('windows-dev'), (copy) => {
    copy.review = { ...copy.review, onDeny: 'reject' }
  })
  const widenDeny = projectResult(denyPolicy, { review: { onDeny: 'ask-user' } })
  assert.ok(findViolation(widenDeny, 'review.onDeny', /不得把 onDeny 放宽/))
  assert.equal(tighten.effective.review.provider, 'deepseek', '未被项目层触碰的字段保持受信任值')
})

test('project directory overrides must stay inside the workspace', () => {
  const trusted = trustedFor('windows-dev')
  const inside = projectResult(trusted, {
    profiles: { 'windows-dev': { paths: { build: '${WORKSPACE}/custom/build' } } },
  })
  assert.deepEqual(inside.violations, [])
  assert.equal(inside.value.profiles['windows-dev'].paths.build, '${WORKSPACE}/custom/build')
  assert.equal(inside.effective.profiles['windows-dev'].paths.build, '${WORKSPACE}/custom/build')
  assert.equal(inside.effective.profiles['windows-dev'].paths.venv, '${WORKSPACE}/.dsh-work/venv')

  for (const outside of ['C:/outside/build', '\\\\server\\share\\build', '/build', '${USERPROFILE}/build', '${WORKSPACE}/../build', 'C:/evil${WORKSPACE}/build', 'foo${WORKSPACE}/build']) {
    const rejected = projectResult(trusted, {
      profiles: { 'windows-dev': { paths: { build: outside } } },
    })
    assert.ok(
      findViolation(rejected, 'profiles.windows-dev.paths.build', /工作区内部/),
      `${outside} 应当被拒绝`,
    )
    assert.equal(rejected.effective.profiles['windows-dev'].paths.build, '${WORKSPACE}/.dsh-work/build')
  }

  const unknownPathKey = projectResult(trusted, {
    profiles: { 'windows-dev': { paths: { pythonVenv: '${WORKSPACE}/venv' } } },
  })
  assert.ok(findViolation(unknownPathKey, 'profiles.windows-dev.paths.pythonVenv', /未知的预设路径/))
})

test('project restrictions tolerate malformed input and return a trusted baseline', () => {
  const trusted = trustedFor('windows-dev')
  const noTrusted = applyProjectRestrictions({ profile: 'windows-strict' }, null)
  assert.equal(noTrusted.violations.length, 1)
  assert.deepEqual(noTrusted.value, {})

  const noProject = applyProjectRestrictions(null, trusted)
  assert.equal(noProject.violations.length, 1)
  assert.deepEqual(noProject.value, {})

  const badSections = applyProjectRestrictions({ workspace: 'nope', policy: 'nope', rules: 'nope' }, trusted)
  assert.ok(findViolation(badSections, 'workspace'))
  assert.ok(findViolation(badSections, 'policy'))
  assert.ok(findViolation(badSections, 'rules'))
  assert.deepEqual(badSections.value, {})
  assert.deepEqual(trusted, trustedFor('windows-dev'))
})

test('effectiveOperationPolicy reads the active profile safely', () => {
  for (const preset of PRESETS) {
    const trusted = trustedFor(preset)
    assert.equal(
      effectiveOperationPolicy(trusted),
      trusted.profiles[preset].operationPolicy,
      '按引用返回当前启用预设的映射',
    )
  }
  assert.deepEqual(effectiveOperationPolicy(null), {})
  assert.deepEqual(effectiveOperationPolicy({}), {})
  assert.deepEqual(effectiveOperationPolicy({ profile: 'windows-dev', profiles: {} }), {})
  assert.deepEqual(
    effectiveOperationPolicy({ profile: 'windows-dev', profiles: { 'windows-dev': { operationPolicy: 'nope' } } }),
    {},
  )
})

test('configRevisionOf is stable, short and sensitive to configuration changes', () => {
  const trusted = trustedFor('windows-dev')
  const first = configRevisionOf(trusted)
  const second = configRevisionOf(clone(trusted))
  assert.match(first, /^[0-9a-f]{12}$/)
  assert.equal(first, second)
  assert.equal(configRevisionOf(undefined).length, 12)

  const reordered = configRevisionOf({ b: 1, a: { d: 4, c: 3 } })
  const reorderedOther = configRevisionOf({ a: { c: 3, d: 4 }, b: 1 })
  assert.equal(reordered, reorderedOther, '对象键顺序不得影响修订号')

  const changed = configRevisionOf(variant(trusted, (copy) => {
    copy.policy.timeoutMs = 60001
  }))
  assert.notEqual(first, changed)

  const changedRule = configRevisionOf(variant(trusted, (copy) => {
    copy.rules = [validRule('revision-rule', 'deny')]
  }))
  assert.notEqual(first, changedRule)
})

test('describeConfigShape stays in sync with the validator', () => {
  const shape = describeConfigShape()
  assert.ok(Array.isArray(shape))
  assert.ok(shape.length >= 30, '结构描述覆盖整个 schema')
  for (const entry of shape) {
    assert.equal(typeof entry.path, 'string')
    assert.notEqual(entry.path, '')
    assert.equal(typeof entry.type, 'string')
    assert.notEqual(entry.type, '')
    assert.equal(typeof entry.description, 'string')
    assert.notEqual(entry.description, '')
  }
  const paths = new Set(shape.map((entry) => entry.path))
  for (const key of TOP_LEVEL_KEYS) {
    const covered = [...paths].some((path) => path === key || path.startsWith(`${key}.`) || path.startsWith(`${key}[`))
    assert.ok(covered, `describeConfigShape 必须覆盖顶层键 ${key}`)
  }
  for (const key of DEFAULTS_KEYS) assert.ok(paths.has(`defaults.${key}`), `缺少 defaults.${key}`)
  for (const key of RULE_MATCH_KEYS) assert.ok(paths.has(`rules[].match.${key}`), `缺少 rules[].match.${key}`)
  const pathsEntry = shape.find((entry) => entry.path === 'profiles.<preset>.paths.<name>')
  assert.ok(pathsEntry, '缺少 profiles.<preset>.paths.<name>')
  for (const key of PROFILE_PATH_KEYS) assert.ok(pathsEntry.description.includes(key), `paths 说明必须列出 ${key}`)
  const behaviorEntry = shape.find((entry) => entry.path === 'profiles.<preset>.behavior.<name>')
  assert.ok(behaviorEntry, '缺少 profiles.<preset>.behavior.<name>')
  for (const key of PROFILE_BEHAVIOR_KEYS) {
    assert.ok(behaviorEntry.description.includes(key), `behavior 说明必须列出 ${key}`)
  }
  assert.ok(paths.has('profiles.<preset>.operationPolicy.<operation>'))
  assert.ok(paths.has('policy.sandboxModes'))
  const sandboxEntry = shape.find((entry) => entry.path === 'policy.sandboxModes')
  assert.ok(sandboxEntry, '缺少 policy.sandboxModes')
  assert.ok(sandboxEntry.description.includes('danger-full-access'))
})
