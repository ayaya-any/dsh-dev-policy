/**
 * AI 复核的端到端集成测试。
 *
 * 用替身宿主跑真实的插件 `apply()`、真实的策略引擎、真实的资格判定与输出校验，
 * 只把两处宿主边界换成替身：
 *   - `ctx.llm.stream()`：返回脚本化的流式响应
 *   - `approval/request` waterfall：直接调用插件注册的监听器
 *
 * 覆盖设计 §5 阶段 2 的完成条件：规则放行与硬拒绝的推理次数为零；只有合格请求能被
 * 单次批准；响应晚到或调用变化时无法执行。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import * as plugin from '../../src/index.js'
import { REVIEW_PROMPT_VERSION } from '../../src/review/prompt.js'

const WORKSPACE = process.cwd()

/* ------------------------------------------------------------------ */
/* 替身宿主                                                            */
/* ------------------------------------------------------------------ */

/** `createFakeHost` 的选项。 */
interface FakeHostOptions {
  /** 模型返回的文本；默认给出一个批准。 */
  llmText?: string
  /** 让 `ctx.llm` 缺席，用来验证 Provider 不可用时的降级。 */
  withoutLlm?: boolean
  /** 让 `ctx.llm.stream()` 直接抛错。 */
  llmThrows?: boolean
  /** 让模型流永不结束，用来验证超时。 */
  llmHangs?: boolean
  /** 让模型流永不结束且完全忽略 abort，用来验证硬超时兜底。 */
  llmNeverEnds?: boolean
  /** 每次 `ctx.llm.stream()` 被调用时执行；用来模拟等待期间的事实变化。 */
  llmOnCall?: () => void
  /** `review` 配置覆盖。 */
  review?: Record<string, any>
  /** 是否把工作区列为受信任根。 */
  trusted?: boolean
  /** 会话在权限菜单里的选择。 */
  preset?: string
  /** 会话日志事件；默认包含一个 turn 与一条用户指令。 */
  sessionEvents?: any[]
  /** shell 执行结果覆盖。 */
  result?: any
}

/** 默认的会话日志：一个打开的回合 + 一条直接用户指令。 */
const DEFAULT_EVENTS = [
  { type: 'turn/start', data: { turn: 1 } },
  {
    type: 'user/message',
    data: {
      source: { kind: 'user' },
      content: [{ type: 'text', text: '请把这次改动提交，提交信息写 fix review' }],
    },
  },
]

/** 造一个脚本化的模型流。 */
function streamOf(text: string, signal: AbortSignal): AsyncIterable<any> {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'finish', reason: { kind: 'stop' } }
      void signal
    },
  }
}

/** 造一个永不结束、直到被取消才停止的模型流。 */
function hangingStream(signal: AbortSignal): AsyncIterable<any> {
  return {
    async *[Symbol.asyncIterator]() {
      while (!signal.aborted) {
        await new Promise<void>((resolve) => setTimeout(resolve, 10))
      }
      return
    },
  }
}

/** 造一个完全忽略 abort、永不结束的模型流（模拟不守规矩的 Provider）。 */
function neverEndingStream(): AsyncIterable<any> {
  return {
    async *[Symbol.asyncIterator]() {
      await new Promise<void>(() => {})
    },
  }
}

/** 创建一个替身宿主。 */
function createFakeHost(options: FakeHostOptions = {}) {
  const registered: any[] = []
  const listeners = new Map<string, { listener: any; options: any }>()
  const guards: any[] = []
  const calls: any[] = []
  const routes: any[] = []
  const llmCalls: any[] = []
  const injectedDeps: string[][] = []

  const llmText = options.llmText ?? '{"decision":"approve","reasonCode":"authorized-in-scope","reason":"任务明确要求提交"}'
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
      restrict() {
        return () => {}
      },
    },
    workingDirectory: {
      get: () => WORKSPACE,
      ensure: async () => WORKSPACE,
    },
    sandboxPolicy: {
      defaultMode: 'workspace-write',
      workspaceRoot: WORKSPACE,
      resolve: () => ({ mode: 'workspace-write', workspaceRoot: WORKSPACE }),
    },
    shell: {
      sandboxMode: 'workspace-write',
      resolve(request: any) {
        calls.push(request)
        return { command: request.command, workdir: WORKSPACE, timeoutMs: 1000, onExpiry: 'kill', sandboxPolicy: { mode: 'workspace-write', workspaceRoot: WORKSPACE } }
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
              timeoutMs: 1000,
              stdout: { text: '', truncated: false },
              stderr: { text: '', truncated: false },
              sandbox: { mode: 'workspace-write', denied: false, enforcement: 'partial' },
            }
          },
        }
      },
    },
    shellEnv: { collect: () => ({ DSH_HOME: '' }) },
    permissionPresets: {
      current: () => options.preset ?? 'dev-policy',
      catalog: () => ({ options: [], defaultOptions: [], defaultPreset: 'workspace-write' }),
    },
    webServer: {
      register(route: any) {
        routes.push(route)
        return () => {}
      },
    },
    llm: {
      stream(streamOptions: any) {
        llmCalls.push(streamOptions)
        options.llmOnCall?.()
        if (options.llmThrows === true) throw new Error('provider down')
        if (options.llmNeverEnds === true) return neverEndingStream()
        if (options.llmHangs === true) return hangingStream(streamOptions.signal)
        return streamOf(llmText, streamOptions.signal)
      },
    },
  }
  if (options.withoutLlm === true) delete services.llm

  const ctx: any = {
    tools: services.tools,
    get: (name: string) => services[name],
    logger: { warn() {}, info() {}, error() {} },
    effect(fn: () => any) {
      return fn()
    },
    on(event: string, listener: any, eventOptions?: any) {
      listeners.set(event, { listener, options: eventOptions })
      return () => listeners.delete(event)
    },
    inject(deps: string[], callback: any) {
      injectedDeps.push([...deps])
      if (deps.some((name) => services[name] === undefined)) return
      callback({ ...ctx, tools: services.tools })
    },
  }

  return { ctx, services, registered, listeners, guards, calls, routes, llmCalls, injectedDeps }
}

/** 造一个 agent 替身；`sessionEvents` 可以按用例替换。 */
function agentStub(options: FakeHostOptions = {}) {
  const events = options.sessionEvents ?? DEFAULT_EVENTS
  return {
    id: 'agent-1',
    session: {
      id: 'session-1',
      snapshotEvents: () => events,
    },
    ctx: {
      tools: { restrict: () => () => {} },
      effect: () => () => {},
    },
  }
}

/** 组装本插件行的 `config`（部署补丁层）。 */
function rowConfig(options: FakeHostOptions = {}): Record<string, any> {
  return {
    profile: 'windows-dev',
    // 测试期间不写真实审计目录；审计行为由单元测试与实现本身保证。
    audit: { enabled: false },
    workspace: { trustedRoots: options.trusted === false ? [] : [WORKSPACE] },
    review: {
      enabled: true,
      mode: 'approve-for-me',
      provider: 'deepseek',
      model: 'deepseek-chat',
      timeoutMs: 2000,
      operations: ['git-write'],
      ...options.review,
    },
  }
}

/** 造一次 `dev_exec` 执行对象。 */
function execStub(callId: string, command: string, agent: any) {
  return {
    name: 'dev_exec',
    callId,
    arguments: { description: 'd', command },
    signal: new AbortController().signal,
    agent,
  }
}

/** 走一次预执行闸门；宿主下游固定返回 allow。 */
async function gate(host: ReturnType<typeof createFakeHost>, exec: any): Promise<any> {
  const entry = host.listeners.get('tools/pre-execute')
  assert.ok(entry, '插件必须注册预执行闸门')
  return entry.listener(exec, async () => ({ kind: 'allow' }))
}

/** 走一次审批 waterfall；`next` 记录人工应答是否被调用。 */
async function approve(host: ReturnType<typeof createFakeHost>, exec: any, nextOutcome: string = 'allowed-once') {
  const entry = host.listeners.get('approval/request')
  assert.ok(entry, '插件必须注册 approval/request 监听器')
  const state = { nextCalls: 0 }
  const outcome = await entry.listener(
    { agent: exec.agent, toolName: exec.name, callId: exec.callId, signal: exec.signal },
    async () => {
      state.nextCalls += 1
      return nextOutcome
    },
  )
  return { outcome, nextCalls: state.nextCalls }
}

/** 读一次审批上下文的 HTTP 投影；默认用测试会话的标识做归属核对。 */
async function approvalContext(
  host: ReturnType<typeof createFakeHost>,
  callId: string,
  sessionId: string = 'session-1',
): Promise<any> {
  const route = host.routes.find((candidate) => candidate?.path === '/dsh-dev-policy-7342')
  assert.ok(route, '必须注册设置前缀路由')
  const response = fakeResponse()
  const query = `/dsh-dev-policy-7342/approval?callId=${encodeURIComponent(callId)}`
    + `&sessionId=${encodeURIComponent(sessionId)}`
  await route.handler({ url: query, method: 'GET' }, response.res)
  assert.equal(response.res.statusCode, 200)
  return JSON.parse(response.body())
}

/* ------------------------------------------------------------------ */
/* 注册与降级                                                          */
/* ------------------------------------------------------------------ */

test('approval/request 监听器以 prepend 注册', () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, rowConfig())
  const entry = host.listeners.get('approval/request')
  assert.ok(entry, '必须订阅 approval/request')
  assert.deepEqual(entry.options, { prepend: true }, '复核处理器必须排在人工应答者之前')
})

test('Git commit variants outside one explicit message stay with the native approver', async () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, rowConfig())
  const agent = agentStub()
  for (const command of [
    'git commit',
    'git commit --dry-run',
    'git commit --amend -m fixture',
    'git commit -m fixture README.md',
    'git commit -m " "',
  ]) {
    const exec = execStub(command, command, agent)
    assert.equal((await gate(host, exec)).kind, 'ask', command)
    assert.deepEqual(await approve(host, exec, 'rejected'), { outcome: 'rejected', nextCalls: 1 }, command)
  }
  assert.equal(host.llmCalls.length, 0)
})

test('未启用复核时，任何审批请求都不推理，原样交回人工', async () => {
  const host = createFakeHost({ review: { enabled: false } })
  plugin.apply(host.ctx, rowConfig({ review: { enabled: false } }))
  const agent = agentStub()
  const exec = execStub('c-off', 'git commit -m "fix review"', agent)
  const decision = await gate(host, exec)
  assert.equal(decision.kind, 'ask')

  const { outcome, nextCalls } = await approve(host, exec)
  assert.equal(outcome, 'allowed-once')
  assert.equal(nextCalls, 1, '人工应答必须被调用')
  assert.equal(host.llmCalls.length, 0, '未启用时不得推理')
})

test('规则放行、硬拒绝、复合命令、非白名单动作都不会发起推理', async () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, rowConfig())
  const agent = agentStub()

  for (const [callId, command] of [
    ['c-allow', 'git status'],
    ['c-deny', 'git push --force origin main'],
    ['c-add', 'git add .'],
    ['c-compound', 'git commit -m x; git status'],
    ['c-install', 'npm install'],
  ]) {
    const exec = execStub(callId, command, agent)
    await gate(host, exec)
    const { nextCalls } = await approve(host, exec)
    assert.equal(nextCalls, 1, `${command} 必须回到人工应答`)
  }
  assert.equal(host.llmCalls.length, 0, '不合格的请求不得发起任何推理')
})

test('未选中开发策略审查的会话不参与复核', async () => {
  const host = createFakeHost({ preset: 'workspace-write' })
  plugin.apply(host.ctx, rowConfig())
  const agent = agentStub()
  const exec = execStub('c-off-session', 'git commit -m x', agent)
  await gate(host, exec)
  const { nextCalls } = await approve(host, exec)
  assert.equal(nextCalls, 1)
  assert.equal(host.llmCalls.length, 0)
})

test('子 Agent 会话不做自动复核：任务来自父模型而不是用户原话', async () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, rowConfig())
  const agent = agentStub()
  // 给会话打上委派来源标记；读不到用户原话，资格判定失败。
  Object.assign(agent.session, { header: { origin: 'subagent', parentSession: 'parent-session' } })
  const exec = execStub('c-subagent', 'git commit -m "fix review"', agent)
  const decision = await gate(host, exec)
  assert.equal(decision.kind, 'ask')
  const { nextCalls } = await approve(host, exec)
  assert.equal(nextCalls, 1)
  assert.equal(host.llmCalls.length, 0)

  const status = host.registered.find((definition) => definition.name === 'dev_policy_status')
  const text = await status.execute({}, exec)
  assert.match(text, /AI 复核最近未通过：读不到用户任务摘录/)
})

/* ------------------------------------------------------------------ */
/* 决策映射                                                            */
/* ------------------------------------------------------------------ */

test('模型批准 → allowed-once，只推理一次，并投影到审批上下文', async () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, rowConfig())
  const agent = agentStub()
  const exec = execStub('c-approve', 'git commit -m "fix review"', agent)

  const decision = await gate(host, exec)
  assert.equal(decision.kind, 'ask')

  const first = await approve(host, exec)
  assert.equal(first.outcome, 'allowed-once')
  assert.equal(first.nextCalls, 0, '复核批准时不再打扰人工')
  assert.equal(host.llmCalls.length, 1, '每个请求最多推理一次')

  const call = host.llmCalls[0]
  assert.equal(call.provider, 'deepseek')
  assert.equal(call.model, 'deepseek-chat')
  assert.equal(call.temperature, 0)
  assert.equal(call.purpose, 'dev-policy-review')
  assert.equal(call.sessionId, 'session-1')
  assert.ok(typeof call.system === 'string' && call.system.includes('authorization reviewer'))
  const payload = JSON.parse(call.messages[0].content[0].text)
  assert.equal(payload.promptVersion, REVIEW_PROMPT_VERSION)
  assert.equal(payload.action.command, 'git commit -m "fix review"')
  assert.equal(payload.environment.trustedWorkspace, true)
  assert.ok(payload.task.excerpt.includes('提交'))

  // 同一个调用再次进入审批：快照已被消费，必须交回人工。
  const second = await approve(host, exec)
  assert.equal(second.nextCalls, 1)
  assert.equal(host.llmCalls.length, 1, '不得为同一次调用再次推理')

  const context = await approvalContext(host, 'c-approve')
  assert.equal(context.found, true)
  assert.equal(context.aiReview.status, 'approved')
  assert.equal(context.aiReview.decision, 'approve')
  assert.equal(context.aiReview.reasonCode, 'authorized-in-scope')
  assert.equal(context.aiReview.model, 'deepseek:deepseek-chat')
  assert.equal(context.aiReview.promptVersion, REVIEW_PROMPT_VERSION)
  // 复核结论里不含命令原文或模型输入。
  assert.equal(JSON.stringify(context.aiReview).includes('fix review'), false)
})

test('sandboxed-command 允许动态命令进入 Reviewer 并单次批准', async () => {
  const host = createFakeHost({ review: { operations: ['sandboxed-command'] } })
  plugin.apply(host.ctx, rowConfig({ review: { operations: ['sandboxed-command'] } }))
  const agent = agentStub()
  const exec = execStub('c-sandboxed', `$x='ok'; Write-Output $x`, agent)

  assert.equal((await gate(host, exec)).kind, 'ask')
  const result = await approve(host, exec)
  assert.equal(result.outcome, 'allowed-once')
  assert.equal(result.nextCalls, 0)
  assert.equal(host.llmCalls.length, 1)
  const payload = JSON.parse(host.llmCalls[0].messages[0].content[0].text)
  assert.equal(payload.action.sandboxed, true)
  assert.equal(payload.action.compound, true)
})

test('模型拒绝 → rejected，并复用同一等价操作的拒绝结论', async () => {
  const host = createFakeHost({
    llmText: '{"decision":"deny","reasonCode":"no-authorization","reason":"任务没有要求提交"}',
  })
  plugin.apply(host.ctx, rowConfig())
  const agent = agentStub()

  const first = execStub('c-deny-1', 'git commit -m "fix review"', agent)
  await gate(host, first)
  const denied = await approve(host, first)
  assert.equal(denied.outcome, 'rejected')
  assert.equal(denied.nextCalls, 0)
  assert.equal(host.llmCalls.length, 1)

  // 同一回合里语义等价的另一个 commit：复用拒绝，不再推理，也不再询问人工。
  const second = execStub('c-deny-2', 'git commit -m "fix review"', agent)
  await gate(host, second)
  const reused = await approve(host, second)
  assert.equal(reused.outcome, 'rejected')
  assert.equal(reused.nextCalls, 0, '等价操作的重复请求直接复用拒绝，不再询问人工')
  assert.equal(host.llmCalls.length, 1)
})

test('模型拒绝且 onDeny: ask-user 时，人工允许一次可覆盖', async () => {
  const host = createFakeHost({
    llmText: '{"decision":"deny","reasonCode":"no-authorization","reason":"任务没有要求提交"}',
    review: { onDeny: 'ask-user' },
  })
  plugin.apply(host.ctx, rowConfig({ review: { onDeny: 'ask-user' } }))
  const agent = agentStub()
  const exec = execStub('c-override-deny', 'git commit -m "fix review"', agent)
  await gate(host, exec)

  const result = await approve(host, exec, 'allowed-once')
  assert.equal(result.outcome, 'allowed-once', '人工允许一次覆盖模型拒绝')
  assert.equal(result.nextCalls, 1, '模型拒绝后交给原生人工审批')
  assert.equal(host.llmCalls.length, 1)

  const context = await approvalContext(host, 'c-override-deny')
  assert.equal(context.aiReview.status, 'denied', '审计仍保留模型的拒绝结论')
  assert.equal(context.aiReview.decision, 'deny')

  // 人工允许一次不应把等价操作加入“复用拒绝”集合；第二次仍应重新走人工审批。
  const second = execStub('c-override-deny-2', 'git commit -m "fix review"', agent)
  await gate(host, second)
  const secondResult = await approve(host, second, 'allowed-once')
  assert.equal(secondResult.nextCalls, 1, '人工覆盖过的拒绝不得静默复用')
  assert.equal(secondResult.outcome, 'allowed-once')
  assert.equal(host.llmCalls.length, 2, '第二次仍需重新推理')
})

test('模型拒绝且 onDeny: ask-user 时，人工审批前卡片就能看到拒绝结论', async () => {
  const host = createFakeHost({
    llmText: '{"decision":"deny","reasonCode":"no-authorization","reason":"任务没有要求提交"}',
  })
  plugin.apply(host.ctx, rowConfig({ review: { onDeny: 'ask-user' } }))
  const agent = agentStub()
  const exec = execStub('c-override-preview', 'git commit -m "fix review"', agent)
  await gate(host, exec)

  const entry = host.listeners.get('approval/request')
  assert.ok(entry)
  let release!: (outcome: string) => void
  const human = new Promise<string>((resolve) => { release = resolve })
  const outcomePromise = entry.listener(
    { agent, toolName: 'dev_exec', callId: exec.callId, signal: exec.signal },
    () => human,
  )

  // 模型流是异步的；等它完成后，人工应答之前读卡片投影。
  await new Promise<void>((resolve) => setTimeout(resolve, 50))
  const context = await approvalContext(host, 'c-override-preview')
  assert.equal(context.aiReview.status, 'denied', '人工应答前卡片应看到模型拒绝')
  assert.equal(context.aiReview.decision, 'deny')

  release('rejected')
  assert.equal(await outcomePromise, 'rejected')
})

test('模型要求人工 → next()，并记录 human 结论', async () => {
  const host = createFakeHost({
    llmText: '{"decision":"human","reasonCode":"insufficient-evidence","reason":"任务摘录被截断"}',
  })
  plugin.apply(host.ctx, rowConfig())
  const agent = agentStub()
  const exec = execStub('c-human', 'git commit -m "fix review"', agent)
  await gate(host, exec)

  const { outcome, nextCalls } = await approve(host, exec)
  assert.equal(outcome, 'allowed-once')
  assert.equal(nextCalls, 1)
  const context = await approvalContext(host, 'c-human')
  assert.equal(context.aiReview.status, 'human')
  assert.equal(context.aiReview.decision, 'human')
})

test('Provider 错误、非法输出与超时都回落人工', async () => {
  for (const [name, options] of [
    ['provider-error', { llmThrows: true }],
    ['invalid-response', { llmText: 'garbage' }],
  ] as const) {
    const host = createFakeHost(options as FakeHostOptions)
    plugin.apply(host.ctx, rowConfig())
    const agent = agentStub()
    const exec = execStub(`c-${name}`, 'git commit -m "fix review"', agent)
    await gate(host, exec)
    const { outcome, nextCalls } = await approve(host, exec)
    assert.equal(nextCalls, 1, `${name} 必须转人工`)
    assert.equal(outcome, 'allowed-once')
    const context = await approvalContext(host, `c-${name}`)
    assert.equal(context.aiReview.status, name)
    assert.equal(context.aiReview.decision, null)
  }

  // 超时：模型流永不结束，超时后转人工（配置允许的最短超时是 1 秒）。
  const host = createFakeHost({ llmHangs: true })
  plugin.apply(host.ctx, rowConfig({ review: { timeoutMs: 1000 } }))
  const agent = agentStub()
  const exec = execStub('c-timeout', 'git commit -m "fix review"', agent)
  await gate(host, exec)
  const started = Date.now()
  const { nextCalls } = await approve(host, exec)
  assert.equal(nextCalls, 1, '超时必须转人工')
  assert.ok(Date.now() - started >= 900, '应当真的等待到超时')
  const context = await approvalContext(host, 'c-timeout')
  assert.equal(context.aiReview.status, 'timeout')
})

test('没有可用的 Provider 时资格失败，请求直接转人工', async () => {
  const host = createFakeHost({ withoutLlm: true })
  plugin.apply(host.ctx, rowConfig())
  const agent = agentStub()
  const exec = execStub('c-no-llm', 'git commit -m "fix review"', agent)
  const decision = await gate(host, exec)
  assert.equal(decision.kind, 'ask')
  const { nextCalls } = await approve(host, exec)
  assert.equal(nextCalls, 1)
  assert.equal(host.llmCalls.length, 0)

  const status = host.registered.find((definition) => definition.name === 'dev_policy_status')
  const text = await status.execute({}, exec)
  assert.match(text, /AI 复核：已启用但未生效/)
})

/* ------------------------------------------------------------------ */
/* 事实变化与守卫                                                      */
/* ------------------------------------------------------------------ */

test('等待复核期间配置变化时，结论不被采用', async () => {
  const config = rowConfig()
  const host = createFakeHost()
  plugin.apply(host.ctx, config)
  const agent = agentStub()
  const exec = execStub('c-stale', 'git commit -m "fix review"', agent)
  await gate(host, exec)

  // 模拟宿主重新挂载前的配置改动：修订号随之变化，快照失效。
  config.review = { ...config.review, model: 'another-model' }

  const { nextCalls } = await approve(host, exec)
  assert.equal(nextCalls, 1)
  assert.equal(host.llmCalls.length, 0, '事实变化后不得发起推理')
  const context = await approvalContext(host, 'c-stale')
  assert.equal(context.aiReview.status, 'stale')
})

test('推理期间配置变化时，模型结论不被采用', async () => {
  const config = rowConfig()
  const host = createFakeHost({
    llmOnCall: () => {
      config.review = { ...config.review, model: 'another-model' }
    },
  })
  plugin.apply(host.ctx, config)
  const agent = agentStub()
  const exec = execStub('c-stale-mid', 'git commit -m "fix review"', agent)
  await gate(host, exec)

  const { nextCalls } = await approve(host, exec)
  assert.equal(nextCalls, 1, '事实变化后必须转人工')
  assert.equal(host.llmCalls.length, 1, '推理已经发生，但结论被丢弃')
  const context = await approvalContext(host, 'c-stale-mid')
  assert.equal(context.aiReview.status, 'stale')
  assert.equal(context.aiReview.decision, 'approve', '模型确实批准了，但结论只用于诊断')
})

test('宿主取消时按原生 cancel 结算，迟到的模型输出被丢弃', async () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, rowConfig())
  const agent = agentStub()
  const exec = execStub('c-cancel', 'git commit -m "fix review"', agent)
  await gate(host, exec)

  const controller = new AbortController()
  controller.abort(new Error('user cancelled the turn'))
  const entry = host.listeners.get('approval/request')
  assert.ok(entry)
  const state = { nextCalls: 0 }
  const outcome = await entry.listener(
    { agent, toolName: 'dev_exec', callId: 'c-cancel', signal: controller.signal },
    async () => { state.nextCalls += 1; return 'allowed-once' },
  )
  assert.equal(outcome, 'cancelled')
  assert.equal(state.nextCalls, 0, '取消不应再询问人工')
  assert.equal(host.llmCalls.length, 0, '已取消的请求不应再调用模型')
  const context = await approvalContext(host, 'c-cancel')
  assert.equal(context.aiReview.status, 'cancelled')
})

test('Provider 忽略 abort 时，复核仍由独立的硬超时兜底并回到人工', async () => {
  const host = createFakeHost({ llmNeverEnds: true, review: { timeoutMs: 1000 } })
  plugin.apply(host.ctx, rowConfig())
  const agent = agentStub()
  const exec = execStub('c-ignore-abort', 'git commit -m "fix review"', agent)
  await gate(host, exec)

  const started = Date.now()
  const result = await approve(host, exec)
  assert.equal(result.nextCalls, 1, '超时后必须回到人工应答')
  assert.equal(result.outcome, 'allowed-once')
  assert.equal(host.llmCalls.length, 1)
  assert.ok(Date.now() - started < 5000, '不能在永不结束的 Provider 上挂死')
})

test('审批请求越过原回合时转人工', async () => {
  const events = [...DEFAULT_EVENTS]
  const host = createFakeHost()
  plugin.apply(host.ctx, rowConfig())
  const agent = agentStub({ sessionEvents: events })
  const exec = execStub('c-turn', 'git commit -m "fix review"', agent)
  await gate(host, exec)

  // 回合在等待期间结束、下一回合已经开始：快照不再属于当前回合。
  events.push({ type: 'turn/start', data: { turn: 2 } })
  const { nextCalls } = await approve(host, exec)
  assert.equal(nextCalls, 1)
  assert.equal(host.llmCalls.length, 0)
  const context = await approvalContext(host, 'c-turn')
  assert.equal(context.aiReview.status, 'stale')
})

test('复核通过后，守卫会因配置变化结束该次调用', async () => {
  const config = rowConfig()
  const host = createFakeHost()
  plugin.apply(host.ctx, config)
  const agent = agentStub()
  const exec = execStub('c-guard', 'git commit -m "fix review"', agent)
  await gate(host, exec)
  const { outcome } = await approve(host, exec)
  assert.equal(outcome, 'allowed-once')

  const guard = host.guards[0]
  assert.equal(guard(exec), undefined, '事实未变时放行')

  config.review = { ...config.review, model: 'another-model' }
  const denial = guard(exec)
  assert.ok(denial, '配置变化后必须拒绝')
  assert.match(denial.reason, /配置发生了变化/)
  assert.equal(denial.info.code, 'DEV_POLICY_REVIEW_STALE_CONFIG')
})

test('复核通过后，命令变化仍由原有守卫拦住', async () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, rowConfig())
  const agent = agentStub()
  const exec = execStub('c-guard-cmd', 'git commit -m "fix review"', agent)
  await gate(host, exec)
  assert.equal((await approve(host, exec)).outcome, 'allowed-once')

  const guard = host.guards[0]
  Object.defineProperty(exec, 'arguments', {
    value: { description: 'd', command: 'git push --force' },
    configurable: true,
  })
  const denial = guard(exec)
  assert.ok(denial)
  assert.match(denial.reason, /变化/)
})

/* ------------------------------------------------------------------ */
/* 诊断与设置                                                          */
/* ------------------------------------------------------------------ */

test('dev_policy_status 与设置状态都报告 AI 复核配置与计数', async () => {
  const host = createFakeHost({
    llmText: '{"decision":"deny","reasonCode":"no-authorization","reason":"任务没有要求提交"}',
  })
  plugin.apply(host.ctx, rowConfig())
  const agent = agentStub()
  const exec = execStub('c-status', 'git commit -m "fix review"', agent)
  await gate(host, exec)
  await approve(host, exec)

  const statusTool = host.registered.find((definition) => definition.name === 'dev_policy_status')
  const text = await statusTool.execute({}, exec)
  assert.match(text, /AI 复核：已启用（deepseek\/deepseek-chat，模式 approve-for-me/)
  assert.match(text, /可复核动作：git commit/)
  assert.match(text, /AI 复核计数：推理 1，批准 0，拒绝 1/)
  assert.match(text, /拒绝 1/)

  const validate = host.registered.find((definition) => definition.name === 'dev_policy_validate')
  const validation = await validate.execute({}, exec)
  assert.match(validation, /AI 复核：已启用（deepseek\/deepseek-chat/)
  assert.match(validation, /已允许复核的操作：git-write/)

  const route = host.routes.find((candidate) => candidate?.path === '/dsh-dev-policy-7342')
  const response = fakeResponse()
  await route.handler({ url: '/dsh-dev-policy-7342/state', method: 'GET' }, response.res)
  const state = JSON.parse(response.body())
  assert.equal(state.review.enabled, true)
  assert.equal(state.review.configured, true)
  assert.equal(state.review.mode, 'approve-for-me')
  assert.equal(state.review.provider, 'deepseek')
  assert.equal(state.review.model, 'deepseek-chat')
  assert.deepEqual(state.review.operations, ['git-write'])
  assert.deepEqual(state.review.reviewableActions, [
    'git commit',
    'build（任意程序）',
    'test（任意程序）',
    'git push/pull',
    'git fetch/clone/ls-remote',
    'sandboxed-command（任意程序）',
  ])
  assert.equal(state.review.stats.reviews, 1)
  assert.equal(state.review.stats.denied, 1)
})

test('审批上下文在没有发生复核时保持 aiReview 为 null', async () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, rowConfig())
  const agent = agentStub()
  const exec = execStub('c-no-review', 'git commit -m "fix review"', agent)
  await gate(host, exec)
  const context = await approvalContext(host, 'c-no-review')
  assert.equal(context.found, true)
  assert.equal(context.aiReview, null)
  assert.equal(context.decision, 'ask')
})

test('审批详情按会话归属：另一个会话读不到同一次调用', async () => {
  const host = createFakeHost()
  plugin.apply(host.ctx, rowConfig())
  const agent = agentStub()
  const exec = execStub('c-owner', 'git commit -m "fix review"', agent)
  await gate(host, exec)

  const own = await approvalContext(host, 'c-owner', 'session-1')
  assert.equal(own.found, true)

  const other = await approvalContext(host, 'c-owner', 'session-2')
  assert.equal(other.found, false)
  assert.equal(other.aiReview, null)
  assert.equal(JSON.stringify(other).includes('fix review'), false, '不得回显其他会话的命令或参数')
})

/* ------------------------------------------------------------------ */
/* 辅助                                                               */
/* ------------------------------------------------------------------ */

/** 最小 Node `ServerResponse` 替身。 */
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
