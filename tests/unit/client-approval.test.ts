/**
 * 浏览器半侧产物的集成测试。
 *
 * 客户端产物是 classic script，不能被 `import`，所以这里用 `node:vm` 在一个
 * 假 `window` 里执行编译后的 `dist/client/index.js`，捕获
 * `window.__ModuleLoader__.load({ id, factory })`，再用假 `require('react')` 和
 * 假 Cordis 上下文跑 `apply`，最后直接调用 chain 的 `select` 验证接管条件。
 *
 * 这样可以在没有浏览器的环境里验证三件最容易出错的事：
 *   1. 只注册了 `conversation.composer`，**没有**重复注册原生审批 Factory；
 *   2. chain 的 `priority` 比原生审批（1）小；
 *   3. `select` 在「不是审批」「不是 dev-policy 会话」「读投影失败」时都显式返回
 *      `null`（返回 `undefined` 也会当选，等于抢走别人的 composer）。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'

const require_ = createRequire(import.meta.url)

/** 产物路径：`dist/tests/unit/*.js` → `dist/client/index.js`。 */
const CLIENT_ARTIFACT = new URL('../../client/index.js', import.meta.url)

/**
 * 读取并执行客户端产物，返回被 ModuleLoader 捕获的注册。
 *
 * `fetchImpl` 默认直接失败：大多数用例只验证接管与动作语义，不需要 Host 数据；
 * 需要审批详情的用例传入自己的替身。
 */
function loadBundle(fetchImpl: any = defaultFetch()) {
  const code = readFileSync(CLIENT_ARTIFACT, 'utf8')
  /** @type {Array<{ id: string, factory: (req: any) => any }>} */
  const registrations: Array<{ id: string; factory: (req: any) => any }> = []
  const styleElements: any[] = []

  const document = {
    baseURI: 'http://127.0.0.1:59036/',
    head: {
      appendChild(node: any) { styleElements.push(node); return node },
      removeChild(node: any) { const index = styleElements.indexOf(node); if (index >= 0) styleElements.splice(index, 1); return node },
    },
    createElement(tag: string) {
      return {
        tagName: tag,
        style: {} as Record<string, string>,
        attributes: {} as Record<string, string>,
        textContent: '',
        setAttribute(name: string, value: string) { this.attributes[name] = value },
        remove() {},
      }
    },
    querySelector() { return null },
  }

  const sandbox: any = {
    window: {
      __ModuleLoader__: {
        load(registration: { id: string; factory: (req: any) => any }) { registrations.push(registration) },
      },
    },
    document,
    location: { pathname: '/' },
    URL,
    console,
    setTimeout,
    clearTimeout,
    fetch: fetchImpl,
  }
    sandbox.globalThis = sandbox
    vm.runInNewContext(code, sandbox, { filename: 'client/index.js' })

    return { registrations, styleElements }
}

/** 默认的 `fetch` 替身：测试环境不发起网络请求。 */
function defaultFetch(): any {
  return async function (): Promise<any> {
    throw new Error('测试环境不发起网络请求')
  }
}

/** 造一个 JSON 响应替身。 */
function jsonResponse(body: any): Promise<any> {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: async () => body,
  })
}

/** 造一个记录请求 URL 的 `fetch` 替身。 */
function fetchRecorder(body: any): { impl: any; urls: string[] } {
  const urls: string[] = []
  const impl = function (url: string): Promise<any> {
    urls.push(url)
    return jsonResponse(body)
  }
  return { impl, urls }
}

/** 最小 React 替身：只满足工厂在 `apply` 前后用到的表面。 */
function fakeReact() {
  const createElement = () => null
  const noopHook = () => undefined
  const target: any = {
    createElement,
    Fragment: 'Fragment',
    useState: (initial: any) => [initial, () => {}],
    useReducer: (_reducer: any, initial: any) => [initial, () => {}],
    useEffect: noopHook,
    useLayoutEffect: noopHook,
    useMemo: (factory: any) => factory(),
    useCallback: (fn: any) => fn,
    useRef: (value: any) => ({ current: value }),
    useContext: () => null,
    useId: () => 'id',
    createContext: (value: any) => ({ _value: value, Provider: 'Provider', Consumer: 'Consumer' }),
    Component: class {},
    PureComponent: class {},
    memo: (fn: any) => fn,
  }
  return new Proxy(target, {
    get(object, property) {
      if (property in object) return object[property as string]
      return () => null
    },
  })
}

/** 假 Cordis 客户端上下文：记录座位注册并暴露 `ctx.effect`。 */
function fakeContext(services: Record<string, any> = {}) {
  /** @type {Array<{ slot: string, options: any, component: any }>} */
  const slotsRegistered: Array<{ slot: string; options: any; component: any }> = []
  const factories: any[] = []
  const effects: any[] = []
  /** 记录远程事件订阅与待答交互发布，用于断言"不重复创建审批请求"。 */
  const remoteSubscriptions: string[] = []
  const pendingRegistrations: any[] = []

  const ctx: any = {
    locale: {
      register: () => () => {},
      bind: () => (key: string) => key,
      resolveText: () => '',
    },
    slots: {
      inject(slot: string, callback: () => any) { return callback() },
      register(options: any, component: any) {
        slotsRegistered.push({ slot: options?.name ?? '(none)', options, component })
        return () => {}
      },
      registerFactory(options: any, component: any) {
        factories.push({ options, component })
        return () => {}
      },
    },
    effect(factory: () => any) { const dispose = factory(); effects.push(dispose); return dispose },
    inject(_deps: string[], callback: (scope: any) => void) { callback(ctx) },
    get(name: string) { return services[name] },
    on() { return () => {} },
    remote: {
      $on(event: string) { remoteSubscriptions.push(event); return () => {} },
    },
    uiSession: {
      registerPendingInteraction(...args: any[]) { pendingRegistrations.push(args); return () => {} },
    },
  }
  return { ctx, slotsRegistered, factories, effects, remoteSubscriptions, pendingRegistrations }
}

/** 造一个通过鸭子类型检查的 pending approval。 */
function pendingApproval(overrides: Record<string, any> = {}) {
  return {
    kind: 'approval',
    key: 'approval:1',
    toolName: 'dev_exec',
    callId: 'call-1',
    reason: 'windows-dev 预设要求确认 build。',
    answerable: true,
    answer: async () => {},
    result: new Promise(() => {}),
    ...overrides,
  }
}

/**
 * 极小 React 运行时：只覆盖审批卡片用到的 hook、context、类组件与错误边界。
 *
 * 它不是通用渲染器，只让测试能从真实按钮事件走到客户端注册的处理器；函数组件
 * 的 hook 按组件类型持久化，足以覆盖本文件里的单卡片场景。
 */
function testRuntime() {
  const hookStores = new Map<any, any[]>()
  const classInstances = new Map<any, any>()
  const effectQueue: any[] = []
  const contexts: any[] = []
  let currentHooks: any[] = []
  let hookIndex = 0
  let dirty = false
  let rootElement: any = null
  let tree: any = null

  class Component {
    props: any
    state: any
    constructor(props: any) {
      this.props = props
      this.state = {}
    }
    setState(update: any): void {
      const next: any = typeof update === 'function' ? update(this.state) : update
      this.state = Object.assign({}, this.state, next)
      dirty = true
    }
    forceUpdate(): void { dirty = true }
  }

  function hooksFor(type: any): any[] {
    let hooks = hookStores.get(type)
    if (!hooks) {
      hooks = []
      hookStores.set(type, hooks)
    }
    return hooks
  }

  function depsEqual(left: any, right: any): boolean {
    if (left === null || left === undefined || right === null || right === undefined) return left === right
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1) {
      if (!Object.is(left[index], right[index])) return false
    }
    return true
  }

  function slotAt(): any {
    const slot: any = currentHooks[hookIndex]
    hookIndex += 1
    return slot
  }

  function useState(initial: any): any[] {
    let slot = slotAt()
    if (!slot) {
      slot = { value: typeof initial === 'function' ? initial() : initial }
      currentHooks[hookIndex - 1] = slot
    }
    return [slot.value, function (update: any): void {
      slot.value = typeof update === 'function' ? update(slot.value) : update
      dirty = true
    }]
  }

  function useReducer(reducer: any, initial: any, init?: any): any[] {
    let slot = slotAt()
    if (!slot) {
      slot = { value: typeof init === 'function' ? init(initial) : initial }
      currentHooks[hookIndex - 1] = slot
    }
    return [slot.value, function (action: any): void {
      slot.value = reducer(slot.value, action)
      dirty = true
    }]
  }

  function useRef(value: any): any {
    let slot = slotAt()
    if (!slot) {
      slot = { current: value }
      currentHooks[hookIndex - 1] = slot
    }
    return slot
  }

  function useMemo(factory: any, deps: any): any {
    let slot = slotAt()
    if (!slot || !depsEqual(slot.deps, deps)) {
      slot = { deps: deps, value: factory() }
      currentHooks[hookIndex - 1] = slot
    }
    return slot.value
  }

  function useCallback(callback: any, deps: any): any {
    let slot = slotAt()
    if (!slot || !depsEqual(slot.deps, deps)) {
      slot = { deps: deps, value: callback }
      currentHooks[hookIndex - 1] = slot
    }
    return slot.value
  }

  function useEffect(create: any, deps: any): void {
    let slot = slotAt()
    if (!slot) {
      slot = { deps: undefined, cleanup: undefined }
      currentHooks[hookIndex - 1] = slot
    }
    effectQueue.push({ slot, create, deps })
  }

  function useContext(context: any): any {
    for (let index = contexts.length - 1; index >= 0; index -= 1) {
      if (contexts[index].context === context) return contexts[index].value
    }
    return context._value
  }

  function createContext(value: any): any {
    const context: any = { _value: value }
    context.Provider = { __context: context }
    context.Consumer = { __context: context }
    return context
  }

  function createElement(type: any, props: any, ...children: any[]): any {
    const next: any = Object.assign({}, props)
    if (children.length === 1) next.children = children[0]
    else if (children.length > 1) next.children = children
    return { type, props: next, key: next.key }
  }

  function renderChildren(value: any): any[] {
    if (value === null || value === undefined || value === false || value === true) return []
    if (Array.isArray(value)) {
      const list: any[] = []
      for (const entry of value) list.push(...renderChildren(entry))
      return list
    }
    if (typeof value !== 'object') return [{ type: '#text', props: {}, children: [String(value)] }]
    const rendered: any = renderElement(value)
    if (rendered === null || rendered === undefined) return []
    return Array.isArray(rendered) ? rendered : [rendered]
  }

  function renderElement(element: any): any {
    if (element === null || element === undefined || element === false || element === true) return null
    if (Array.isArray(element)) return renderChildren(element)
    if (typeof element !== 'object') return { type: '#text', props: {}, children: [String(element)] }
    const type: any = element.type
    const props: any = element.props === undefined ? {} : element.props
    if (typeof type === 'string') {
      if (type === 'Fragment') return renderChildren(props.children)
      return { type, props, children: renderChildren(props.children) }
    }
    if (type !== null && type !== undefined && typeof type === 'object' && type.__context !== undefined) {
      contexts.push({ context: type.__context, value: props.value })
      try {
        return renderChildren(props.children)
      } finally {
        contexts.pop()
      }
    }
    const isClass: boolean = typeof type === 'function' && type.prototype !== undefined
      && typeof type.prototype.render === 'function'
    if (isClass) {
      let instance: any = classInstances.get(type)
      if (!instance) {
        instance = new type(props)
        instance.__mounted = false
        classInstances.set(type, instance)
      } else {
        instance.props = props
      }
      const isBoundary: boolean = typeof type.getDerivedStateFromError === 'function'
      try {
        const output: any = instance.render()
        const rendered: any = renderElement(output)
        if (instance.__mounted !== true) {
          instance.__mounted = true
          if (typeof instance.componentDidMount === 'function') instance.componentDidMount()
        }
        return rendered
      } catch (error) {
        if (isBoundary !== true) throw error
        instance.state = Object.assign({}, instance.state, type.getDerivedStateFromError(error))
        if (typeof instance.componentDidCatch === 'function') instance.componentDidCatch(error)
        if (instance.__mounted !== true) {
          instance.__mounted = true
          if (typeof instance.componentDidMount === 'function') instance.componentDidMount()
        }
        return renderElement(instance.render())
      }
    }
    if (typeof type === 'function') {
      const previousHooks: any[] = currentHooks
      const previousIndex: number = hookIndex
      currentHooks = hooksFor(type)
      hookIndex = 0
      let output: any
      try {
        output = type(props)
      } finally {
        currentHooks = previousHooks
        hookIndex = previousIndex
      }
      return renderElement(output)
    }
    return null
  }

  function commitEffects(): void {
    const queue: any[] = effectQueue.splice(0)
    for (const entry of queue) {
      const deps: any = entry.deps
      if (deps !== undefined && depsEqual(entry.slot.deps, deps)) continue
      if (typeof entry.slot.cleanup === 'function') entry.slot.cleanup()
      entry.slot.deps = deps
      const cleanup: any = entry.create()
      entry.slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined
    }
  }

  function paint(): void {
    dirty = false
    tree = renderElement(rootElement)
    commitEffects()
  }

  const react: any = {
    createElement,
    Fragment: 'Fragment',
    useState,
    useReducer,
    useEffect,
    useLayoutEffect: useEffect,
    useMemo,
    useCallback,
    useRef,
    useContext,
    useId: () => 'id',
    createContext,
    Component,
    PureComponent: Component,
    memo: (fn: any) => fn,
  }

  return {
    react,
    mount(component: any, props: any): any {
      rootElement = createElement(component, props)
      paint()
      return tree
    },
    update(props: any): any {
      rootElement = Object.assign({}, rootElement, { props: Object.assign({}, rootElement.props, props) })
      paint()
      return tree
    },
    flush(maxRounds: number = 12): any {
      for (let round = 0; round < maxRounds; round += 1) {
        if (dirty !== true) break
        paint()
      }
      return tree
    },
  }
}

/** 递归收集宿主 `button`。 */
function buttonsOf(tree: any): any[] {
  const found: any[] = []
  function walk(node: any): void {
    if (node === null || node === undefined) return
    if (Array.isArray(node)) {
      for (const entry of node) walk(entry)
      return
    }
    if (node.type === 'button') found.push(node)
    if (Array.isArray(node.children)) for (const child of node.children) walk(child)
  }
  walk(tree)
  return found
}

/** 按元素 key 找按钮（源码给三个动作各有稳定 key）。 */
function buttonOf(tree: any, key: string): any {
  const found: any = buttonsOf(tree).find((button: any) => button.props !== undefined && button.props.key === key)
  assert.ok(found, '缺少按钮：' + key)
  return found
}

/** 找带键盘处理器的卡片容器。 */
function cardOf(tree: any): any {
  let found: any = null
  function walk(node: any): void {
    if (found !== null) return
    if (node === null || node === undefined) return
    if (Array.isArray(node)) {
      for (const entry of node) walk(entry)
      return
    }
    if (node.props !== undefined && typeof node.props.onKeyDown === 'function') found = node
    if (found === null && Array.isArray(node.children)) for (const child of node.children) walk(child)
  }
  walk(tree)
  assert.ok(found, '缺少带键盘处理的卡片容器')
  return found
}

/** 造一个只提供 `binding(id).session` 的 sessions 服务。 */
function cancelSessions(sessions: Record<string, any>): any {
  return {
    binding(id: string) {
      const session: any = sessions[id]
      return session === undefined ? undefined : { session }
    },
  }
}

/** 用测试 React 构造插件，并返回 composer 座位。 */
function composerWithServices(services: Record<string, any>, runtime: any, fetchImpl?: any): any {
  const plugin = buildPlugin(runtime.react, fetchImpl)
  const { ctx, slotsRegistered } = fakeContext(services)
  plugin.apply(ctx)
  const composer = slotsRegistered.find((entry) => entry.slot === 'conversation.composer')
  assert.ok(composer, '缺少 composer chain 注册')
  return composer
}

/** 挂载一张审批卡片；`resolveCancel` 来自插件注册的 inject。 */
function mountCard(composer: any, runtime: any, pending: any, sessionId: string): any {
  const injected: any = composer.options.inject()
  return runtime.mount(composer.component, Object.assign({
    sessionId,
    pendingInteraction: pending,
    t: (key: string) => key,
  }, injected))
}

/** 造一个带 `permissions` 投影的假会话。 */
function fakeSession(currentValue: string | (() => never)) {
  return {
    id: 'session-1',
    projections: {
      faceOf() {
        return {
          getSnapshot() {
            if (typeof currentValue === 'function') return (currentValue as () => never)()
            return { currentValue }
          },
        }
      },
    },
  }
}

/* ------------------------------------------------------------------ */

test('客户端产物注册一个 id 为包名的工厂，且 apply 不抛错', () => {
  const { registrations } = loadBundle()
  assert.equal(registrations.length, 1, '只能有一个 ModuleLoader 注册')
  assert.equal(registrations[0].id, 'dsh-dev-policy')

  const plugin = registrations[0].factory((name: string) => {
    if (name === 'react') return fakeReact()
    throw new Error(`未预期的 require(${name})`)
  })
  assert.equal(typeof plugin, 'object')
  assert.equal(plugin.name, 'dsh-dev-policy')
  assert.equal(typeof plugin.apply, 'function')

  const { ctx } = fakeContext()
  assert.doesNotThrow(() => plugin.apply(ctx))
})

test('接管 composer 的 chain 优先级低于原生审批，且不重复注册原生 Factory', () => {
  const plugin = buildPlugin()
  const { ctx, slotsRegistered, factories } = fakeContext()
  plugin.apply(ctx)

  const composer = slotsRegistered.filter((entry) => entry.slot === 'conversation.composer')
  assert.equal(composer.length, 1, '应当只注册一个 composer chain 条目')
  const options = composer[0].options
  assert.equal(typeof options.select, 'function', 'chain 条目必须有 select')
  assert.equal(options.priority, 0, '必须比原生审批的 priority 1 更小，才能先被选中')
  assert.equal(typeof composer[0].component, 'function')

  assert.equal(
    factories.some((entry) => entry?.options?.name === 'conversation.approval.card'),
    false,
    '不允许重复注册原生审批 Factory',
  )
  assert.equal(
    slotsRegistered.some((entry) => entry.slot === 'conversation.approval.card'),
    false,
  )
})

test('select：不是审批交互时显式返回 null（交回原生）', () => {
  const { select } = composerSelect()
  assert.equal(select({ pendingInteraction: null, session: fakeSession('dev-policy') }), null)
  assert.equal(select({ pendingInteraction: undefined, session: fakeSession('dev-policy') }), null)
  assert.equal(select({ pendingInteraction: { kind: 'question' }, session: fakeSession('dev-policy') }), null)
  assert.equal(select({ session: fakeSession('dev-policy') }), null)
  // 返回值必须是 null，不是 undefined：chain 的判据是 `matched !== null`。
  assert.notEqual(select({ pendingInteraction: { kind: 'question' }, session: fakeSession('dev-policy') }), undefined)
})

test('select：会话没有选中「开发策略审查」时返回 null', () => {
  const { select } = composerSelect()
  for (const preset of ['workspace-write', 'read-only', 'danger-full-access', 'custom']) {
    assert.equal(select({ pendingInteraction: pendingApproval(), session: fakeSession(preset) }), null, preset)
  }
})

test('select：选中「开发策略审查」且是审批时接管', () => {
  const { select } = composerSelect()
  const pending = pendingApproval()
  assert.equal(select({ pendingInteraction: pending, session: fakeSession('dev-policy') }), pending)
})

test('select：读投影失败时返回 null，绝不因此抢走原生 UI', () => {
  const { select } = composerSelect()
  assert.equal(select({ pendingInteraction: pendingApproval(), session: undefined }), null)
  assert.equal(select({ pendingInteraction: pendingApproval(), session: {} }), null)
  assert.equal(
    select({ pendingInteraction: pendingApproval(), session: fakeSession(() => { throw new Error('投影不可用') }) }),
    null,
  )
  assert.equal(select({ pendingInteraction: pendingApproval(), session: { projections: { faceOf: () => { throw new Error('boom') } } } }), null)
})

test('select 永不抛错（任意畸形 owner）', () => {
  const { select } = composerSelect()
  for (const owner of [undefined, null, {}, { session: null, pendingInteraction: null }, { session: { projections: null } }]) {
    assert.doesNotThrow(() => select(owner as any))
    assert.equal(select(owner as any), null)
  }
})

/* ------------------------------------------------------------------ */
/* 生产路径：owner.session 是快照，没有 projections                    */
/* ------------------------------------------------------------------ */

/** 造一个只提供 `binding(id).session.projections` 的假 sessions 服务。 */
function fakeSessions(currentValue: string | undefined) {
  return {
    binding(id: string) {
      if (currentValue === undefined) return undefined
      return { session: fakeSession(currentValue), id }
    },
  }
}

test('select：走 sessions 服务解析权限选择（owner.session 无 projections 时）', () => {
  const plugin = buildPlugin()
  const { ctx, slotsRegistered } = fakeContext({ sessions: fakeSessions('dev-policy') })
  plugin.apply(ctx)
  const composer = slotsRegistered.find((entry) => entry.slot === 'conversation.composer')
  assert.ok(composer)

  const pending = pendingApproval()
  const owner = { sessionId: 'session-1', session: undefined, pendingInteraction: pending }
  assert.equal(composer.options.select(owner), pending, '必须能通过 sessions.binding 读到 dev-policy')
})

test('select：sessions 服务缺失或会话未 materialize 时返回 null', () => {
  const missing = buildPluginWith({})
  assert.equal(missing({ sessionId: 'session-1', pendingInteraction: pendingApproval() }), null)

  const unmaterialised = buildPluginWith({ sessions: fakeSessions(undefined) })
  assert.equal(unmaterialised({ sessionId: 'session-1', pendingInteraction: pendingApproval() }), null)

  const other = buildPluginWith({ sessions: fakeSessions('workspace-write') })
  assert.equal(other({ sessionId: 'session-1', pendingInteraction: pendingApproval() }), null)
})

test('不重复创建审批请求：不订阅 approval/request、不发布 pending interaction', () => {
  const plugin = buildPlugin()
  const { ctx, remoteSubscriptions, pendingRegistrations } = fakeContext()
  plugin.apply(ctx)

  assert.equal(remoteSubscriptions.includes('approval/request'), false, '不应自建 approval/request 监听')
  assert.equal(pendingRegistrations.length, 0, '不应发布第二个 PendingApproval')
})

/* ------------------------------------------------------------------ */
/* 取消当前回合：正式按钮 -> 原生 SessionFace.cancel()                  */
/* ------------------------------------------------------------------ */

/** 可手动结算的 Promise。 */
function deferred(): any {
  let resolve: any
  let reject: any
  const promise: Promise<any> = new Promise((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

/** 键盘事件替身。 */
function keyEvent(key: string, target: any = null): any {
  const event: any = {
    defaultPrevented: false,
    repeat: false,
    isComposing: false,
    key,
    keyCode: 0,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    target,
    preventDefault() { event.defaultPrevented = true },
    stopPropagation() {},
  }
  return event
}

/**
 * 等到 VM realm 里排队的 Promise 回调也跑完。
 *
 * 客户端产物在 `node:vm` 里执行，它创建的 Promise 属于另一个 realm；测试代码
 * `await Promise.resolve()` 只推进本 realm 的微任务，跨 realm 的 thenable 还要多
 * 跳几次才能把 `setState` 落下来。这里等一个真实任务，确保断言看到的是最终状态。
 */
function tick(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve)
  })
}

/** 把渲染树里的文本拼起来，用来断言状态提示。 */
function textOf(tree: any): string {
  const parts: string[] = []
  function walk(node: any): void {
    if (node === null || node === undefined) return
    if (typeof node === 'string') {
      parts.push(node)
      return
    }
    if (Array.isArray(node)) {
      for (const entry of node) walk(entry)
      return
    }
    if (typeof node === 'object') walk(node.children)
  }
  walk(tree)
  return parts.join(' ')
}

test('取消：只取消当前会话一次，不提交 answer，也不碰另一会话', async () => {
  const runtime = testRuntime()
  const counts: Record<string, number> = { a: 0, b: 0 }
  const sessions = cancelSessions({
    'session-a': { cancel: async () => { counts.a += 1 } },
    'session-b': { cancel: async () => { counts.b += 1 } },
  })
  const answers: string[] = []
  const pending = pendingApproval({ answer: async (outcome: string) => { answers.push(outcome) } })
  const composer = composerWithServices({ sessions }, runtime)
  const tree = mountCard(composer, runtime, pending, 'session-a')

  buttonOf(tree, 'cancel').props.onClick()
  await Promise.resolve()
  runtime.flush()

  assert.equal(counts.a, 1, '只调用会话 A 的 cancel')
  assert.equal(counts.b, 0, '绝不取消另一个会话')
  assert.equal(answers.length, 0, '取消不经过 pending.answer')
})

test('拒绝：仍然只提交 rejected，两个会话的 cancel 都不被调用', async () => {
  const runtime = testRuntime()
  const counts: Record<string, number> = { a: 0, b: 0 }
  const sessions = cancelSessions({
    'session-a': { cancel: async () => { counts.a += 1 } },
    'session-b': { cancel: async () => { counts.b += 1 } },
  })
  const answers: string[] = []
  const pending = pendingApproval({ answer: async (outcome: string) => { answers.push(outcome) } })
  const composer = composerWithServices({ sessions }, runtime)
  const tree = mountCard(composer, runtime, pending, 'session-a')

  buttonOf(tree, 'reject').props.onClick()
  await Promise.resolve()
  runtime.flush()

  assert.deepEqual(answers, ['rejected'])
  assert.equal(counts.a, 0)
  assert.equal(counts.b, 0)
})

test('提交互斥：取消进行中时允许/拒绝不提交；应答进行中时取消不触发', async () => {
  const cancelPending = deferred()
  const runtime = testRuntime()
  const counts: Record<string, number> = { cancel: 0, answer: 0 }
  const sessions = cancelSessions({
    'session-a': { cancel: () => { counts.cancel += 1; return cancelPending.promise } },
  })
  const pending = pendingApproval({ answer: async () => { counts.answer += 1 } })
  const composer = composerWithServices({ sessions }, runtime)
  const tree = mountCard(composer, runtime, pending, 'session-a')

  buttonOf(tree, 'cancel').props.onClick()
  buttonOf(tree, 'allow').props.onClick()
  buttonOf(tree, 'reject').props.onClick()

  assert.equal(counts.cancel, 1)
  assert.equal(counts.answer, 0, '取消已经占用这次请求，应答必须被拒绝对待')

  const answerPending = deferred()
  const secondRuntime = testRuntime()
  const secondCounts: Record<string, number> = { cancel: 0, answer: 0 }
  const secondSessions = cancelSessions({
    'session-a': { cancel: () => { secondCounts.cancel += 1 } },
  })
  const secondPending = pendingApproval({
    key: 'approval:2',
    answer: () => { secondCounts.answer += 1; return answerPending.promise },
  })
  const secondComposer = composerWithServices({ sessions: secondSessions }, secondRuntime)
  const secondTree = mountCard(secondComposer, secondRuntime, secondPending, 'session-a')

  buttonOf(secondTree, 'allow').props.onClick()
  buttonOf(secondTree, 'cancel').props.onClick()

  assert.equal(secondCounts.answer, 1)
  assert.equal(secondCounts.cancel, 0, '应答提交中时取消入口不可触发')
})

test('回合与请求失效：绑定丢失、已撤回与旧回调都不能取消新回合', async () => {
  const runtime = testRuntime()
  const withoutSessions = composerWithServices({}, runtime)
  const pending = pendingApproval()
  const tree = mountCard(withoutSessions, runtime, pending, 'session-a')
  assert.equal(buttonOf(tree, 'cancel').props.disabled, true, '缺少 sessions 服务时取消按钮禁用')
  buttonOf(tree, 'allow').props.onClick()
  await Promise.resolve()
  runtime.flush()

  const initRuntime = testRuntime()
  const initCounts: Record<string, number> = { cancel: 0, answer: 0 }
  const initSessions = cancelSessions({ 'session-a': { cancel: () => { initCounts.cancel += 1 } } })
  const withdrawn = pendingApproval({ key: 'approval:9', answerable: false, answer: async () => { initCounts.answer += 1 } })
  const initComposer = composerWithServices({ sessions: initSessions }, initRuntime)
  const initTree = mountCard(initComposer, initRuntime, withdrawn, 'session-a')
  assert.equal(buttonOf(initTree, 'cancel').props.disabled, true, '已撤回请求不能取消')
  buttonOf(initTree, 'cancel').props.onClick()
  await Promise.resolve()
  initRuntime.flush()
  assert.equal(initCounts.cancel, 0)

  const lostRuntime = testRuntime()
  let bound = true
  const lostCounts: Record<string, number> = { cancel: 0 }
  const lostSessions = {
    binding(id: string) {
      if (bound !== true || id !== 'session-a') return undefined
      return { session: { cancel: () => { lostCounts.cancel += 1 } } }
    },
  }
  const lostComposer = composerWithServices({ sessions: lostSessions }, lostRuntime)
  const lostTree = mountCard(lostComposer, lostRuntime, pendingApproval({ key: 'approval:10' }), 'session-a')
  assert.equal(buttonOf(lostTree, 'cancel').props.disabled, false)
  bound = false
  buttonOf(lostTree, 'cancel').props.onClick()
  await Promise.resolve()
  lostRuntime.flush()
  assert.equal(lostCounts.cancel, 0, '点击时绑定已经丢失就不能取消')

  const switchRuntime = testRuntime()
  const switchCounts: Record<string, number> = { a: 0, b: 0 }
  const switchSessions = cancelSessions({
    'session-a': { cancel: () => { switchCounts.a += 1 } },
    'session-b': { cancel: () => { switchCounts.b += 1 } },
  })
  const first = pendingApproval({ key: 'approval:3' })
  const second = pendingApproval({ key: 'approval:4' })
  const switchComposer = composerWithServices({ sessions: switchSessions }, switchRuntime)
  const oldTree = mountCard(switchComposer, switchRuntime, first, 'session-a')
  const oldCancel = buttonOf(oldTree, 'cancel').props.onClick

  mountCard(switchComposer, switchRuntime, second, 'session-b')
  switchRuntime.flush()

  oldCancel()
  await Promise.resolve()
  switchRuntime.flush()
  assert.equal(switchCounts.a, 0, '旧卡片回调不能取消新回合')

  buttonOf(switchRuntime.flush(), 'cancel').props.onClick()
  await Promise.resolve()
  switchRuntime.flush()
  assert.equal(switchCounts.b, 1, '新卡片只取消新会话')
  assert.equal(switchCounts.a, 0)
})

test('取消失败：同步异常、Promise 拒绝与 ok:false 都提示并可重试', async () => {
  const cases: Array<() => any> = [
    () => { throw new Error('sync-boom') },
    () => Promise.reject(new Error('reject-boom')),
    () => Promise.resolve({ ok: false, error: 'refused' }),
  ]
  for (const failing of cases) {
    const runtime = testRuntime()
    let calls = 0
    const sessions = cancelSessions({
      'session-a': {
        cancel: () => {
          calls += 1
          if (calls === 1) return failing()
          return Promise.resolve({ ok: true })
        },
      },
    })
    const pending = pendingApproval()
    const composer = composerWithServices({ sessions }, runtime)
    const tree = mountCard(composer, runtime, pending, 'session-a')

    buttonOf(tree, 'cancel').props.onClick()
    await tick()
    runtime.flush()
    assert.equal(calls, 1)
    assert.equal(buttonOf(runtime.flush(), 'cancel').props.disabled, false, '仍可答时必须允许重试')
    assert.equal(buttonOf(runtime.flush(), 'allow').props.disabled, false)
    assert.match(textOf(runtime.flush()), /sync-boom|reject-boom|refused/, '失败必须显示提示')

    buttonOf(runtime.flush(), 'cancel').props.onClick()
    await tick()
    runtime.flush()
    assert.equal(calls, 2, '重试必须真的再次调用 cancel')
  }
})

test('成功后保持禁用，直到原生 pending 结算或撤回', async () => {
  const runtime = testRuntime()
  const result = deferred()
  const sessions = cancelSessions({ 'session-a': { cancel: async () => ({ ok: true }) } })
  const pending = pendingApproval({ result: result.promise })
  const composer = composerWithServices({ sessions }, runtime)
  const tree = mountCard(composer, runtime, pending, 'session-a')

  buttonOf(tree, 'cancel').props.onClick()
  await tick()
  runtime.flush()
  assert.equal(buttonOf(runtime.flush(), 'cancel').props.disabled, true, '宿主接收后保持禁用')
  assert.equal(buttonOf(runtime.flush(), 'allow').props.disabled, true)
  assert.equal(buttonOf(runtime.flush(), 'reject').props.disabled, true)

  result.reject(new Error('withdrawn'))
  await tick()
  runtime.flush()
  const settled = runtime.flush()
  // 只断言三个动作按钮：卡片里还有折叠区按钮，它们没有 disabled 语义。
  for (const key of ['cancel', 'allow', 'reject']) {
    assert.equal(buttonOf(settled, key).props.disabled, true, '撤回后仍然禁用：' + key)
  }
})

test('迟到结果不能修改下一张卡片', async () => {
  const runtime = testRuntime()
  const late = deferred()
  const counts: Record<string, number> = { a: 0, b: 0 }
  const sessions = cancelSessions({
    'session-a': { cancel: () => { counts.a += 1; return late.promise } },
    'session-b': { cancel: () => { counts.b += 1 } },
  })
  const first = pendingApproval({ key: 'approval:5' })
  const second = pendingApproval({ key: 'approval:6' })
  const composer = composerWithServices({ sessions }, runtime)
  mountCard(composer, runtime, first, 'session-a')
  buttonOf(runtime.flush(), 'cancel').props.onClick()
  await Promise.resolve()
  assert.equal(counts.a, 1)

  mountCard(composer, runtime, second, 'session-b')
  runtime.flush()
  late.reject(new Error('late withdrawal'))
  await Promise.resolve()
  runtime.flush()

  const current = runtime.flush()
  assert.equal(buttonOf(current, 'cancel').props.disabled, false, '下一张卡片不受迟到结果影响')
  buttonOf(current, 'cancel').props.onClick()
  await Promise.resolve()
  assert.equal(counts.b, 1)
  assert.equal(counts.a, 1)
})

test('降级卡片：取消仍只走当前会话，并与应答互斥', async () => {
  function crashingPending(answer: any): any {
    const pending = pendingApproval({ key: 'approval:7', answer })
    Object.defineProperty(pending, 'toolName', {
      get() { throw new Error('render crash') },
      configurable: true,
    })
    return pending
  }

  const runtime = testRuntime()
  const counts: Record<string, number> = { cancel: 0, answer: 0 }
  const sessions = cancelSessions({ 'session-a': { cancel: () => { counts.cancel += 1 } } })
  const composer = composerWithServices({ sessions }, runtime)
  const tree = mountCard(composer, runtime, crashingPending(async () => { counts.answer += 1 }), 'session-a')

  buttonOf(tree, 'cancel').props.onClick()
  await Promise.resolve()
  runtime.flush()
  assert.equal(counts.cancel, 1)
  assert.equal(counts.answer, 0)

  const mutexRuntime = testRuntime()
  const mutexCounts: Record<string, number> = { cancel: 0, answer: 0 }
  const mutexSessions = cancelSessions({ 'session-a': { cancel: () => { mutexCounts.cancel += 1 } } })
  const mutexComposer = composerWithServices({ sessions: mutexSessions }, mutexRuntime)
  const mutexTree = mountCard(mutexComposer, mutexRuntime, crashingPending(async () => {
    mutexCounts.answer += 1
    return new Promise(() => {})
  }), 'session-a')

  buttonOf(mutexTree, 'allow').props.onClick()
  buttonOf(mutexTree, 'cancel').props.onClick()
  assert.equal(mutexCounts.answer, 1)
  assert.equal(mutexCounts.cancel, 0)
})

test('键盘：常规卡片 Esc 继续拒绝；取消按钮自己处理 Enter', async () => {
  const rejectRuntime = testRuntime()
  const rejected: string[] = []
  const sessions = cancelSessions({ 'session-a': { cancel: async () => {} } })
  const rejectComposer = composerWithServices({ sessions }, rejectRuntime)
  const rejectTree = mountCard(rejectComposer, rejectRuntime, pendingApproval({
    answer: async (outcome: string) => { rejected.push(outcome) },
  }), 'session-a')
  const event = keyEvent('Escape')
  cardOf(rejectTree).props.onKeyDown(event)
  await Promise.resolve()
  assert.deepEqual(rejected, ['rejected'])
  assert.equal(event.defaultPrevented, true)

  const enterRuntime = testRuntime()
  const allowed: string[] = []
  const enterComposer = composerWithServices({
    sessions: cancelSessions({ 'session-a': { cancel: async () => {} } }),
  }, enterRuntime)
  const enterTree = mountCard(enterComposer, enterRuntime, pendingApproval({
    answer: async (outcome: string) => { allowed.push(outcome) },
  }), 'session-a')
  cardOf(enterTree).props.onKeyDown(keyEvent('Enter'))
  await Promise.resolve()
  assert.deepEqual(allowed, ['allowed-once'], 'Enter 仍然允许一次')

  const cancelRuntime = testRuntime()
  const counts: Record<string, number> = { cancel: 0, answer: 0 }
  const cancelSessionsService = cancelSessions({ 'session-a': { cancel: () => { counts.cancel += 1 } } })
  const cancelComposer = composerWithServices({ sessions: cancelSessionsService }, cancelRuntime)
  const cancelTree = mountCard(cancelComposer, cancelRuntime, pendingApproval({
    answer: async () => { counts.answer += 1 },
  }), 'session-a')
  const cancelButton = buttonOf(cancelTree, 'cancel')
  const enterOnButton = keyEvent('Enter', { closest: (selector: string) => selector.indexOf('button') >= 0 ? {} : null })
  cardOf(cancelTree).props.onKeyDown(enterOnButton)
  assert.deepEqual({ cancel: counts.cancel, answer: counts.answer }, { cancel: 0, answer: 0 }, '按钮上的 Enter 不抢成允许')
  cancelButton.props.onClick()
  await Promise.resolve()
  assert.equal(counts.cancel, 1)
  assert.equal(counts.answer, 0)
})

test('崩溃降级：常规取消提交中切降级后共享同一把闸门，不重复取消或放行', async () => {
  const runtime = testRuntime()
  let crash = false
  const cancelPending = deferred()
  const counts: Record<string, number> = { cancel: 0, answer: 0 }
  const sessions = cancelSessions({
    'session-a': { cancel: () => { counts.cancel += 1; return cancelPending.promise } },
  })
  const pending = pendingApproval({ answer: async () => { counts.answer += 1 } })
  Object.defineProperty(pending, 'toolName', {
    get() {
      if (crash === true) throw new Error('render crash')
      return 'dev_exec'
    },
    configurable: true,
  })
  const composer = composerWithServices({ sessions }, runtime)
  const tree = mountCard(composer, runtime, pending, 'session-a')
  const staleCancel = buttonOf(tree, 'cancel').props.onClick

  staleCancel()
  assert.equal(counts.cancel, 1, '增强卡片先发出唯一一次取消')

  // 取消还在飞时增强卡片崩溃，降级卡片必须沿用同一把锁。
  crash = true
  runtime.update({})
  const fallback = runtime.flush()
  for (const key of ['cancel', 'allow', 'reject']) {
    assert.equal(buttonOf(fallback, key).props.disabled, true, '降级卡片反映共享闸门：' + key)
  }
  assert.match(textOf(fallback), /提交中|Submitting/, '状态展示反映共享闸门')

  buttonOf(fallback, 'cancel').props.onClick()
  buttonOf(fallback, 'allow').props.onClick()
  buttonOf(fallback, 'reject').props.onClick()
  staleCancel()
  await tick()
  runtime.flush()

  assert.equal(counts.cancel, 1, '降级卡片不得重复取消')
  assert.equal(counts.answer, 0, '降级卡片不得放行应答')
  assert.equal(buttonOf(runtime.flush(), 'cancel').props.disabled, true, '仍保持禁用直到原生结算')
})

test('崩溃降级：常规应答提交中切降级后，降级卡片不能取消', async () => {
  const runtime = testRuntime()
  let crash = false
  const answerPending = deferred()
  const counts: Record<string, number> = { cancel: 0, answer: 0 }
  const sessions = cancelSessions({
    'session-a': { cancel: () => { counts.cancel += 1 } },
  })
  const pending = pendingApproval({
    answer: () => { counts.answer += 1; return answerPending.promise },
  })
  Object.defineProperty(pending, 'toolName', {
    get() {
      if (crash === true) throw new Error('render crash')
      return 'dev_exec'
    },
    configurable: true,
  })
  const composer = composerWithServices({ sessions }, runtime)
  const tree = mountCard(composer, runtime, pending, 'session-a')

  buttonOf(tree, 'allow').props.onClick()
  assert.equal(counts.answer, 1)

  crash = true
  runtime.update({})
  const fallback = runtime.flush()
  assert.equal(buttonOf(fallback, 'cancel').props.disabled, true, '应答提交中降级卡片取消也禁用')
  buttonOf(fallback, 'cancel').props.onClick()
  buttonOf(fallback, 'allow').props.onClick()

  await tick()
  runtime.flush()
  assert.equal(counts.cancel, 0, '应答已经占用这次请求，降级取消必须无效')
  assert.equal(counts.answer, 1, '降级卡片不得重复提交应答')
})

test('绑定被替换为另一个 SessionFace 时，旧卡片不能对新绑定执行取消', async () => {
  const runtime = testRuntime()
  const counts: Record<string, number> = { stale: 0, next: 0 }
  const staleSession = { cancel: () => { counts.stale += 1 } }
  let currentSession = staleSession
  const sessions = {
    binding(id: string) {
      if (id !== 'session-a') return undefined
      return { session: currentSession }
    },
  }
  const composer = composerWithServices({ sessions }, runtime)
  const tree = mountCard(composer, runtime, pendingApproval(), 'session-a')
  const staleCancel = buttonOf(tree, 'cancel').props.onClick

  // 会话座位被换成了另一个原生 SessionFace。
  currentSession = { cancel: () => { counts.next += 1 } }
  staleCancel()
  await tick()
  runtime.flush()

  assert.equal(counts.stale, 0)
  assert.equal(counts.next, 0, '旧卡片的渲染绑定已被替换，不能取消新绑定')
  assert.equal(buttonOf(runtime.flush(), 'cancel').props.disabled, false, '拒绝后仍可重试')
  assert.match(textOf(runtime.flush()), /无法取消|cannot cancel/, '必须提示当前会话无法取消')

  // 重新渲染后拿到的是新绑定，此时取消才允许打到新会话上。
  runtime.update({})
  buttonOf(runtime.flush(), 'cancel').props.onClick()
  await tick()
  runtime.flush()
  assert.equal(counts.next, 1, '重新渲染后的入口可以取消当前绑定')
  assert.equal(counts.stale, 0)
})

/* ------------------------------------------------------------------ */
/* AI 复核状态与审批详情的会话归属                                      */
/* ------------------------------------------------------------------ */

test('AI 复核：摘要说明人工接手依据，分区展示脱敏结论', async () => {
  const runtime = testRuntime()
  const { impl } = fetchRecorder({
    ok: true,
    found: true,
    callId: 'call-1',
    decision: 'ask',
    message: 'windows-dev 预设要求确认 git-write。',
    aiReview: {
      status: 'timeout',
      decision: null,
      reasonCode: null,
      reason: '复核推理超时',
      model: 'deepseek:deepseek-chat',
      promptVersion: 'dev-policy-review/1',
      durationMs: 15000,
      at: '2026-11-27T08:00:00.000Z',
    },
  })
  const composer = composerWithServices({}, runtime, impl)
  mountCard(composer, runtime, pendingApproval(), 'session-a')
  await tick()
  runtime.flush()

  const summary = textOf(runtime.flush())
  assert.match(summary, /转人工（复核超时）/, '摘要必须说明复核为什么转人工')
  assert.match(summary, /复核推理超时/)

  const toggle = buttonsOf(runtime.flush()).find((button: any) => textOf(button).includes('AI 复核'))
  assert.ok(toggle, '缺少 AI 复核分区入口')
  toggle.props.onClick()
  runtime.flush()

  const expanded = textOf(runtime.flush())
  assert.match(expanded, /dev-policy-review\/1/, '展示固定提示词版本')
  assert.match(expanded, /deepseek:deepseek-chat/, '展示复核模型')
  assert.match(expanded, /15000 ms/, '展示推理耗时')
})

test('AI 复核：没有结论或字段畸形时整段不渲染，详情仍说明未启用', async () => {
  for (const aiReview of [null, undefined, { reason: '没有 status' }, 'boom', []]) {
    const runtime = testRuntime()
    const { impl } = fetchRecorder({ ok: true, found: true, callId: 'call-1', decision: 'ask', aiReview })
    const composer = composerWithServices({}, runtime, impl)
    mountCard(composer, runtime, pendingApproval(), 'session-a')
    await tick()
    runtime.flush()

    const collapsed = textOf(runtime.flush())
    assert.equal(collapsed.includes('AI 复核：'), false, '没有结论时不得渲染复核摘要：' + JSON.stringify(aiReview))
    assert.equal(
      buttonsOf(runtime.flush()).some((button: any) => textOf(button).includes('AI 复核')),
      false,
      '没有结论时不得渲染复核分区',
    )

    const details = buttonsOf(runtime.flush()).find((button: any) => textOf(button).includes('详情'))
    assert.ok(details, '缺少详情入口')
    details.props.onClick()
    runtime.flush()
    assert.match(textOf(runtime.flush()), /未启用 AI 复核/, '详情必须如实说明未启用复核')
  }
})

test('审批详情查询带会话标识；缺少会话标识时不发起查询', async () => {
  const runtime = testRuntime()
  const fetcher = fetchRecorder({ ok: true, found: true, callId: 'call-1', decision: 'ask' })
  const composer = composerWithServices({}, runtime, fetcher.impl)
  mountCard(composer, runtime, pendingApproval(), 'session-a')
  await tick()
  runtime.flush()

  assert.equal(fetcher.urls.length, 1, '应当查询一次审批详情')
  assert.match(fetcher.urls[0], /callId=call-1/)
  assert.match(fetcher.urls[0], /sessionId=session-a/, '必须带上发起审批的会话标识')

  const secondRuntime = testRuntime()
  const secondFetcher = fetchRecorder({ ok: true, found: true, callId: 'call-1', decision: 'ask' })
  const secondComposer = composerWithServices({}, secondRuntime, secondFetcher.impl)
  mountCard(secondComposer, secondRuntime, pendingApproval({ key: 'approval:2' }), '')
  await tick()
  secondRuntime.flush()

  assert.equal(secondFetcher.urls.length, 0, '缺少会话标识时不得查询审批详情')
  assert.match(textOf(secondRuntime.flush()), /无法获取策略详情/)
})

test('AI 复核：Host 返回 found:false（会话不属于查询方）时不渲染任何复核内容', async () => {
  const runtime = testRuntime()
  // Host 对跨会话查询只回 found:false，不带任何字段。
  const { impl } = fetchRecorder({ ok: true, found: false, callId: 'call-1', aiReview: null })
  const composer = composerWithServices({}, runtime, impl)
  mountCard(composer, runtime, pendingApproval(), 'session-a')
  await tick()
  runtime.flush()

  assert.match(textOf(runtime.flush()), /无法获取策略详情/)
  assert.equal(buttonsOf(runtime.flush()).some((button: any) => textOf(button).includes('AI 复核')), false)
})

/* ------------------------------------------------------------------ */

/** 用给定服务构造插件并返回其 composer select。 */
function buildPluginWith(services: Record<string, any>): (owner: any) => any {
  const plugin = buildPlugin()
  const { ctx, slotsRegistered } = fakeContext(services)
  plugin.apply(ctx)
  const composer = slotsRegistered.find((entry) => entry.slot === 'conversation.composer')
  assert.ok(composer, '缺少 composer chain 注册')
  return composer.options.select
}

/* ------------------------------------------------------------------ */

/** 构造插件并 `apply`，返回可用的 composer select。 */
function composerSelect(): { select: (owner: any) => any } {
  const plugin = buildPlugin()
  const { ctx, slotsRegistered } = fakeContext()
  plugin.apply(ctx)
  const composer = slotsRegistered.find((entry) => entry.slot === 'conversation.composer')
  assert.ok(composer, '缺少 composer chain 注册')
  return { select: composer.options.select }
}

/** 读取产物并实例化插件对象；默认仍用最小 React 替身。 */
function buildPlugin(react: any = fakeReact(), fetchImpl?: any): any {
  const { registrations } = loadBundle(fetchImpl)
  return registrations[0].factory((name: string) => {
    if (name === 'react') return react
    throw new Error(`未预期的 require(${name})`)
  })
}

void require_
