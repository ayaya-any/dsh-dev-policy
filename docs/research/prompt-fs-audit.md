# DSH Host-plugin API contract digest

Installed DeepSeek Harness, read from the shipped `src/*.ts` in the ASAR —
`@deepseek-ai/dsh-desktop-runtime@0.2.2-rc.5`, `@deepseek-ai/cordis@4.1.0`. All
`BASE/<pkg>/src/<file>` paths resolve from:

```
BASE = C:\Users\admin\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai
```

Type bodies are copied from source (JSDoc trimmed; names, types, optionality, union values exact).
Anything unproven from source is prefixed `UNVERIFIED:`.

## A. System prompt (`dsh-system-prompt`)

### A1. Exact registry-input types — `dsh-system-prompt/src/index.ts:42-90`

```ts
export interface AssembleContext { scope?: ScopeKey; signal?: AbortSignal }
export interface PromptSection {
  readonly name: string
  readonly order: number
  readonly text: string | ((context: AssembleContext) => string)
  readonly interpolate?: boolean
  readonly complete?: boolean
}
export interface PromptContext {
  readonly name: string
  readonly order: number
  readonly text: string | ((context: AssembleContext) => string)
  readonly interpolate?: boolean
  readonly required?: boolean
}
```

- **No `content` field** — the text field is `text` for both types.
- `text` is `string` or a **synchronous** provider; `async` is not allowed (`Promise<string>` does
  not satisfy `string`). Async work belongs in the assemble waterfall.
- `interpolate` defaults to `true`; `false` keeps `{{...}}` literal. `complete: true` (sections only)
  makes that section the sole prompt after assembly; two effective complete sections make
  `assemble()` throw. `required: true` (contexts only) survives runtime-context suppression.
- Duplicate names throw per layer (global or same scope, `index.ts:413-423`); a **scoped**
  registration silently **shadows** a global of the same name (`dsh-scope/src/store.ts:208-217`).
- `AssembleContext` is merge-extended at runtime with `agent?: Agent` and
  `modelSelection?: Readonly<ModelSelection>` (`dsh-agent/src/runtime-types.ts:18-25`) and
  `toolSet?: ResolvedToolSet` (`dsh-tools/src/index.ts:18-23`). `agent` is absent for
  bare/diagnostic `assemble()` calls; the loop passes `{ agent, scope: agent, signal? }`
  (`dsh-agent/src/dispatch.ts:174-176`).

### A2. Every valid order name

`PromptSectionOrderName = keyof typeof SECTION_ORDERS` (`index.ts:136-176`), 35 names:

```
HARNESS_IDENTITY -1000  DEPLOYMENT_PERSONA_PREFIX 0  PLAN_POLICY 500  TEAM_POLICY 600  PTC_ONLY 800
FILE_REFERENCE 900  TOOL_BASH 1000  TOOL_PWSH 1010  TOOL_READ 1100  TOOL_WRITE 1200  TOOL_EDIT 1300
TOOL_APPLY_PATCH 1350  TOOL_GLOB 1400  TOOL_GREP 1500  TOOL_JOBS 1600  TOOL_PTY 1700  TOOL_PTY_PANEL 1710
TOOL_WEB_SEARCH 2000  TOOL_WEB_FETCH 2100  TOOL_LSP 2200  TOOL_SESSION_QUERY 2300  TOOL_GOAL 2400
TOOL_SCHEDULE 2500  TOOL_WORKFLOW 2600  TOOL_RALPH 2700  TOOL_SUBAGENT 2800  TOOL_REPORT 2900
TOOL_COMPUTER_USE 3000  MCP_SERVERS 3100  TOOLS_SDK 5000  DELIVERABLE_FILE_REFERENCES 9000
STRUCTURED_OUTPUT 9900  HARNESS_SOURCE 10000  WEB_SURFACE 10100  DEPLOYMENT_PERSONA_SUFFIX 10200
```

`PromptContextOrderName = keyof typeof CONTEXT_ORDERS` (`index.ts:178-189`), 6 names:
`WORKING_DIRECTORY 100`, `SANDBOX_POLICY 110`, `APPROVAL_POLICY 115`, `SUBAGENT_DELEGATION 120`,
`HARNESS_SOURCE 200`, `WEB_SURFACE 210`. Repository packages resolve positions with
`getSectionOrder(name)` / `getContextOrder(name)` (`index.ts:501-512`); an external plugin may pass
**any finite number** (non-finite throws `TypeError`, `index.ts:486-488,521-523`). Sections sort by
`order` then code-unit `name`; contexts by `order` only.

### A3. Registration and cleanup

`index.ts:485-529`: `section(section: PromptSection): () => void` and
`context(context: PromptContext): () => void`. Both return **the exact Cordis effect disposer**
(`ScopedLayers.effect` → `ctx.effect`, `dsh-scope/src/store.ts:219-266`), owned by the calling plugin
fiber: removed automatically on unload/HMR, removable early via the return value. Registration **and**
disposal both emit `system-prompt/change` (`store.ts:232,257-262` → `index.ts:446-449`). Register
through `agent.ctx` for an agent-scoped (shadowing) contribution, on the plugin's own `ctx` for a
global one. Shipped dynamic required context (`dsh-working-directory/src/index.ts:109-115`):

```ts
ctx.systemPrompt.context({ name: 'working-directory:current',
  order: ctx.systemPrompt.getContextOrder('WORKING_DIRECTORY'), required: true, interpolate: false,
  text: context => context.agent === undefined ? '' : this.contextText(context.agent.session) })
```

### A4. Re-render, `change`, `assemble`

- Context `text` providers are re-evaluated on **every** `assemble()` (`resolveContext`,
  `index.ts:387-393`; mapped at `:676-683`), so a live-state provider needs no manual invalidation.
  `refreshContext(assembly, context)` re-runs only context providers for request admission
  (`:579-609`). The loop calls `assemble(context)` once per proposed step before `agent/pre-step`
  (`dsh-agent-loop/src/agent.ts:300`).
- `system-prompt/assemble` is a **scope-filtered waterfall** (`index.ts:31`):
  `(this: Scoped<SystemPrompt>, assembly: PromptPresentation, context: AssembleContext, next: () => Promise<PromptPresentation>) => Promise<PromptPresentation>`.
  Listeners may rewrite `sections`/`contexts`/`variables`; text is authoritative, but tool
  declarations stay provider-owned and a `complete` section is restored afterwards as the sole
  section (`:684-696`). The working-directory plugin is the shipped async pattern: register a context
  **and** a `prepend: true` assemble listener that rewrites that contribution's `text`
  (`dsh-working-directory/src/index.ts:116-129`).
- `system-prompt/change` is `emit`, no args, deliberately unfiltered (`index.ts:32-37`; README:116);
  it signals registry mutation, not state change. In the packaged tree only the registry produces
  it; `UNVERIFIED:` whether the Web client subscribes elsewhere (no listener exists under
  `.../dsh/**`, searched). `PromptPresentation`/`PromptAssembly` (`:125-134`):
  `{ sections: AssembledSection[]; contexts: AssembledContext[]; variables: Record<string, string | undefined> }`
  plus `tools: ToolSchema[]`.

## B. Session, workspace, agent, call identity

### B1. Working directory and Session

`dsh-working-directory/src/index.ts:136-195`:

```ts
get(session: Session): string
ensure(agent: Agent, signal?: AbortSignal): Promise<string>
set(agent: Agent, path: string, signal?: AbortSignal): Promise<string>
```

`get` is synchronous, no I/O (committed value or `defaultDirectory`, `:141-143`); `ensure`
validates/restores before returning. Service: `interface Context { workingDirectory: … }`
(`:37-39`), inject `workingDirectory`; coordination waterfall `working-directory/access`
(`request: { agent: Agent; path: string | null; signal: AbortSignal }`, `:32-35`).

`dsh-session/src/index.ts:555-604` — `Session` is a plain class (not a Service):
`readonly header: SessionHeader` (`id`, `cwd`, `createdAt`, `parentSession?`, `origin?`,
`delegationDepth?`, `agentPreset?`, `isSeeded`, `version`), `get id(): SessionId` (= `header.id`),
`readonly inheritedEventCount`, `readonly firstLiveSeq`, `readonly firstLifecycleSeq`,
`get seq()`, `get surface()`, `append(...)`. `SessionId = Branded<'SessionId'>`
(`dsh-session/src/types.ts:21`). `header.cwd` is the immutable **original** project directory; the
live directory is the `working-directory/change` projection (`dsh-working-directory/src/index.ts:52-60`).

### B2. Agent shape and Agent→Session mapping

`dsh-agent/src/types.ts:15-19` — `export interface Agent { readonly id: SessionId }` ("Session-backed
Agent identity"). Runtime face (`dsh-agent/src/runtime-types.ts:190-272`): `readonly options`,
`readonly session: Session`, `readonly model`, `readonly inbox`, `readonly status`
(`'idle' | 'running'`), `readonly ctx: Context`, plus `cancel`, `whenIdle`, `runMaintenance`,
`send`, `followup`, `steer`, `inject`. Map an Agent to its Session with **`agent.session`**.
`agent.id` is the same `SessionId` as `agent.session.id`: the loop does `const id = session.id`
(`dsh-agent-loop/src/index.ts:469`) and constructs `ReactLoopAgent(loopCtx, id, agentOptions, session, …)`
(`:574-578`; constructor `dsh-agent-loop/src/agent.ts:137-145`).

### B3. What a tool's `execute` sees — `ToolRunContext` (`dsh-tools/src/contracts.ts:175-262`)

```ts
export interface ToolExecutionInput {
  readonly callId: ToolCallId
  readonly rootCallId?: ToolCallId
  readonly name: string
  readonly schema?: ToolSchema
  readonly arguments: unknown
  readonly agent?: Agent
  readonly toolSet?: ResolvedToolSet
  readonly parent?: ToolExecutionToken
  readonly signal: AbortSignal
}
export interface ToolExecution extends ToolExecutionInput {
  readonly rootCallId: ToolCallId
  readonly token: ToolExecutionToken
}
export interface ToolRunContext extends ToolExecution {
  deferContext(context: UserMessage): void
  concludeTurn(): void
}
```

`execute(args: unknown, exec: ToolRunContext): Promise<unknown>` (`contracts.ts:40`), therefore:
Session = `exec.agent?.session` (`agent` is optional — nested/PTC/direct callers may omit it); Agent =
`exec.agent`; tool call id = `exec.callId` (`ToolCallId`); root call id = `exec.rootCallId`; abort
signal = `exec.signal` (caller signal fused by the pipeline, `pipeline.ts:263-292`); raw arguments =
`exec.arguments` (`unknown`, losslessly JSON-snapshotted and deep-frozen, `pipeline.ts:154-158`).

### B4. `tools/pre-execute` identity — `dsh-tools/src/events.ts:18`

```ts
'tools/pre-execute'(this: Scoped<ToolsService>, exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision>
```

It receives `ToolExecution` — the **same identity fields** as `execute` (`callId`, `rootCallId`,
`name`, `arguments`, `agent`, `toolSet`, `parent`, `signal`, `token`), minus `deferContext` /
`concludeTurn`. Dispatch uses the agent as scope carrier and `{ kind: 'allow' }` as terminal
(`pipeline.ts:199-203`); `this` is only a scope carrier, so
`ctx.on('tools/pre-execute', (exec, next) => …)` is the normal registration.

```ts
// contracts.ts:375-379, :402-419; dsh-tools/src/index.ts:381-397
export type PreToolDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string; info?: ToolErrorInfo }
  | { kind: 'cancel' }
  | { kind: 'ask'; reason?: string; displayReason?: { readonly en: string; readonly [locale: string]: string } }
export type ToolGuard = (execution: Readonly<ToolExecution>) => string | ToolGuardDenial | undefined
// ctx.tools.guard(guard: ToolGuard): () => void — deny-only, checked after pre-execute and approval
```

## C. Filesystem intents and observation

### C1. `FsTarget` and guard vocabulary — `dsh-fs/src/types.ts`

```ts
export type FsTargetKey = Branded<'FsTargetKey'>   // opaque; never parse
export type FsVersion   = Branded<'FsVersion'>     // opaque freshness token
export interface FsTarget { targetKey: FsTargetKey; displayPath: string }        // :60-68
export type FsObservation =                                                       // :52-54
  | { readonly kind: 'present'; readonly version: FsVersion }
  | { readonly kind: 'absent' }
export type FsWriteIntent =                                                       // :123-125
  | { kind: 'createIfAbsent' }
  | { kind: 'replaceIfVersion'; version: FsVersion }
export interface FsInfo { version: FsVersion; type: 'file' | 'directory' | 'other'; size?: number }
```

Provider guards (`dsh-fs/src/index.ts:271-350`): `writeText(target, content, expected?: FsWriteIntent,
signal?, sandboxPolicy?)`, `editText(target, edit, expected?: { version: FsVersion }, …)`,
`deleteFile(target, expected?: { version: FsVersion }, …)`. Omission ⇒ **unconditional** mutation; the
check is atomic inside the provider (`createIfAbsent` → `FS_NOT_OBSERVED` if present,
`replaceIfVersion` → `FS_STALE_VERSION` on absence/mismatch).

### C2. The three intent waterfalls — `dsh-fs/src/index.ts:58-94`

```ts
'fs/write-intent'(target: FsTarget, actor: object | undefined, next: () => FsWriteIntent | undefined | Promise<FsWriteIntent | undefined>): Promise<FsWriteIntent | undefined>
'fs/edit-intent'(target: FsTarget, actor: object | undefined, next: () => { version: FsVersion } | undefined | Promise<{ version: FsVersion } | undefined>): Promise<{ version: FsVersion } | undefined>
'fs/delete-intent'(target: FsTarget, actor: object | undefined, next: () => { version: FsVersion } | undefined | Promise<{ version: FsVersion } | undefined>): Promise<{ version: FsVersion } | undefined>
'fs/observed'(target: FsTarget, observation: FsObservation, actor: object | undefined): void   // emit, sync recorder only
```

- `actor` is the opaque tool-execution object; shipped tools pass their `exec`
  (`dsh-tool-fs/src/write.ts:121`, `dsh-tool-fs/src/patch/plan.ts:78-93`).
- Returning **`undefined`** ⇒ no guard ⇒ unconditional mutation (built-in terminal is
  `() => undefined`). Returning **a value** ⇒ that value is the guard for this mutation
  (`FsWriteIntent` = create-vs-replace choice; `{ version }` = CAS basis).
- "Single-slot / first returned guard wins" is **accurate**, in waterfall terms: listeners run
  outermost-first and the first listener returning **without calling `next()`** settles the slot;
  later listeners and the terminal are never reached (`cordis/src/events.ts:236-261`). Calling
  `next()` first makes a listener a *wrapper*, not a second decider. Policy README confirms: "Each
  intent slot holds exactly one decider: this plugin fully decides and never calls `next()`. The
  slot is first-wins by registration order — this plugin owning it is the default-deployment
  convention, not an event-enforced invariant" (`dsh-fs-observation-policy/README.md:78-81`).

### C3. Can a plugin deny a host file-tool write through these events?

**No, not by contract** — the slot only selects a guard; neither return type has a deny arm.
`dsh-tool-fs/src/write.ts:118-124`: the write tool awaits
`ctx.waterfall('fs/write-intent', target, exec, () => undefined)` then calls
`ctx.fs.writeText(target, input.content, intent, …)` — the returned value is used only as `expected`.
`dsh-fs-observation-policy/README.md:80`: "Layered permission, audit, or sandbox interception belongs
on the `tools/execute` waterfall instead." The supported deny channel is `tools/pre-execute` →
`{ kind: 'deny', reason, info? }`, materialized as a failed tool result with `Error: <reason>`
(`dsh-tools/src/pipeline.ts:214-226`).

Caveat, not a deny API: a throw from an intent listener does fail the tool, because the tool does not
catch around the waterfall and the pipeline converts a thrown `execute` into an error result
(`dsh-tools/src/pipeline.ts:276-288`). `UNVERIFIED:` that this is intended for denial — prefer
`tools/pre-execute` or `ctx.tools.guard()`.

### C4. `fs-observation-policy`, second listeners, sandbox

`dsh-fs-observation-policy/src/index.ts:21-141` is event-only (no service, no `inject`), keyed by
`actor.agent.session` (`FsObservationActor`, `src/types.ts:23-29`): records `fs/observed`
synchronously (`:99-103,138-140`); maps unseen/absent → `{ kind: 'createIfAbsent' }` and present →
`{ kind: 'replaceIfVersion', version }` for writes (`:61-71`); requires a prior present observation
for edit/delete, throwing `FsError('… requires reading "<displayPath>" first', 'FS_NOT_OBSERVED')` or
`FS_NOT_FOUND` (`:73-97`); drops all state on disposal (`:118-123`). Shipped compositions load it
**disabled** (`README.md:30`).

A second listener is **not an error, but order-dependent**: an earlier non-calling decider wins and
later ones never run; a wrapper (`await next()` first) composes. Shipped precedent:
`dsh-workspace-changes/src/index.ts:164-178` registers `{ prepend: true }`, awaits `next()`, captures
the target, and returns the inner intent unchanged. There is no conflict detection, only registration
order. Sandbox is a separate layer, not a listener: `dsh-fs-sandbox/src/index.ts:156-178` fences every
mutation per call — `read-only` throws `FsError(…, 'FS_SANDBOX_DENIED')`, `workspace-write`
re-canonicalizes and requires containment in `writableRoots(policy)`, `danger-full-access` is unfenced.

## D. Approval (`dsh-user-approval`)

### D1. Exact shapes — `src/types.ts:32,63-92`; `src/index.ts:55-68,128-149`

```ts
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
export type ApprovalPolicy = 'ask' | 'never'
export interface ApprovalRequestEvent {
  readonly agent: Agent; readonly toolName: string; readonly callId?: ToolCallId
  readonly reason?: string
  readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
  readonly signal?: AbortSignal
}
// ApprovalRequest extends the event and redeclares the same five readonly fields, adding none.
export interface ApprovalRequest extends ApprovalRequestEvent {
  readonly agent: Agent; readonly toolName: string; readonly callId?: ToolCallId
  readonly reason?: string; readonly signal?: AbortSignal
}
```

`'allowed-once'` is the only grant. Audit events (log-only, never model-visible):
`approval/asked { id, toolName, callId?, reason? }` and `approval/decided { id, outcome }`, with
`ApprovalRequestId` branded (`types.ts:34-60`). Policy override event:
`approval/policy { policy, source?: 'delegation' }` (`index.ts:41-46`). Answerer waterfall:
`'approval/request'(this: Scoped<Agent>, req: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>)`
(`types.ts:78-92`); no listener ⇒ `'unavailable'`.

### D2. Who calls `request()`?

**The tools pipeline does it automatically** for a `tools/pre-execute` decision of
`{ kind: 'ask' }`; a tool plugin does **not** call `ctx.approval.request()` for that flow
(`dsh-tools/src/pipeline.ts:204-206,428-481`):

```ts
const askResolution = gate.kind === 'ask'
  ? await this.serviceAsk(exec, gate)
  : { decision: gate, approvalCancelled: false }
```

`serviceAsk` resolves `ctx.get('approval')` opportunistically and maps `allowed-once → allow`,
`rejected → deny (APPROVAL_REJECTED)`, `cancelled → deny (APPROVAL_CANCELLED)`,
`unavailable → deny (APPROVAL_UNAVAILABLE)`, passing `{ agent: exec.agent, toolName: exec.name,
callId: exec.callId, reason?, displayReason?, signal: exec.signal }`; a missing service or missing
`exec.agent` degrades straight to `APPROVAL_UNAVAILABLE` (`:444-456`). Error identities:
`dsh-tools/src/error-codes.ts:8-21` (`APPROVAL_ERROR_NAME = 'ApprovalError'`). A direct
`ctx.approval.request(req)` is legal **only inside an open turn** — it throws otherwise
(`dsh-user-approval/src/index.ts:242-250`) — and appends the audit pair before returning the outcome;
sandbox escalation is the shipped precedent (`dsh-sandbox/src/escalation.ts:10-14`).

### D3. Policy, override, "unavailable"

`index.ts:211-222,270-285`: `setPolicy(agent: Agent, policy: ApprovalPolicy): void` appends the
durable `approval/policy` event (via `setApprovalPolicy(session, policy)`, `:117-122`) and queues a
model-visible switch notice (no-op when unchanged); `overrideOf(session: Session): ApprovalPolicy |
undefined` reads the **last** logged policy with no default applied; effective policy is
`overrideOf(session) ?? this.config.policy ?? 'ask'`. `'never'` is decided inside the service
**before any waterfall dispatch**, so it deterministically returns `'rejected'` regardless of listener
order (`:296-301`). "Unavailable" = the outcome `'unavailable'` when no answerer claims, an answerer
throws, or a rogue return is normalized (`:306-318`); in the pipeline that is a deny with
`info.code === 'APPROVAL_UNAVAILABLE'` and message
`tool "<name>" requires approval, but no approval channel is available`
(`dsh-tools/src/pipeline.ts:475-478`).

## E. Diagnostics and audit logging

Every Cordis `Context` exposes `logger` (`cordis/src/context.ts:27-28`, initialized `:81`).
`LoggerService` is **callable** and also carries the methods (`cordis/src/logger.ts:183-275`):
`ctx.logger(name?) => Logger`, plus `ctx.logger.error/info/warn/debug(...)` which auto-name the logger
from the current fiber. `Logger` methods are `(format: any, ...param: any[]) => void`, printf
placeholders `%s %d %i %f %o %O %c %%` (`logger.ts:50-61,99-131`). The exact shipped idiom:

```js
ctx.logger.warn('my-plugin: skipped "%s" (%d bytes)', path, size)
const log = ctx.logger('dsh-dev-policy'); log.warn('policy reloaded (%d rules)', rules.length)
```

Shipped examples: `dsh-working-directory/src/index.ts:235` (`this.ctx.logger.warn(...)`),
`dsh-workspace-changes/src/index.ts:138`, `dsh-session/src/index.ts:415-418`.
`ctx.logger.exporter(exporter)` attaches a structured sink, fiber-disposed (`logger.ts:236-242`).
Typed routable failures use `HarnessError` (`dsh-error/src/index.ts:13-22`):
`new HarnessError(message, code, options?)` with `readonly code: string`; `FsError` specializes it
(`dsh-fs/src/types.ts:218-226`). `UNVERIFIED:` no separate plugin-facing "diagnostics"/"audit
record" service exists under `@deepseek-ai/*`; warnings go to the Cordis logger and durable audit
facts are Session events (e.g. `approval/asked` / `approval/decided`).

## F. Plain-JS usage recipe (verified minimal snippets)

Module shape used by installed packages: named `name`, optional named `inject`, `apply(ctx)` — e.g.
`export const name` + `export function apply(ctx)` (`dsh-fs-observation-policy/src/index.ts:107,115`)
and `export const inject = [...]` (e.g. `dsh-agent-instructions/src/index.ts:35`); a missing injected
service keeps the fiber inactive. Shipped plugins do import runtime values across DSH packages (e.g.
`import { FsError } from '@deepseek-ai/dsh-fs'`), so imports work when the loader resolves them; the
snippets use only `ctx`.

### F1. System-prompt section + dynamic context

```js
export const name = 'dsh-dev-policy'
export const inject = ['systemPrompt']

export function apply(ctx) {
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'dev-policy:rules', order: 450,          // any finite order; TOOL_BASH guidance starts at 1000
    interpolate: false,                            // keep literal {{...}} in this text
    text: 'Deployment policy: file writes under src/vendor are rejected.',
  }), 'dev-policy section')

  ctx.systemPrompt.context({
    name: 'dev-policy:state',
    order: ctx.systemPrompt.getContextOrder('SANDBOX_POLICY'),
    required: false,
    text: (assembleContext) => {
      const agent = assembleContext.agent
      return agent === undefined ? '' : `Policy mode: strict for session ${agent.session.id}.`
    },
  })
}
```

`section()`/`context()` already return fiber-owned disposers; `ctx.effect(...)` adds only a label.
Never call a returned disposer twice.

### F2. Session working directory + ids

```js
export const inject = ['workingDirectory']

export function apply(ctx) {
  ctx.on('tools/pre-execute', (exec, next) => {
    const agent = exec.agent
    if (agent === undefined) return next()
    const cwd = ctx.workingDirectory.get(agent.session)     // sync, committed value
    ctx.logger.warn('dev-policy: %s call %s in %s (agent %s)', exec.name, exec.callId, cwd, agent.id)
    return next()
  })
}
// validate first when touching the filesystem:
//   const cwd = await ctx.workingDirectory.ensure(agent, exec.signal)
```

### F3. Denying a file write (supported mechanism)

Do **not** deny through `fs/write-intent` (C3). Deny in the tool pipeline — this covers `write`,
`edit`, `apply_patch` and any other registered tool:

```js
export function apply(ctx) {
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name !== 'write') return next()
    const target = String(exec.arguments?.file_path ?? '')
    if (!target.replace(/\\/g, '/').includes('/src/vendor/')) return next()
    return { kind: 'deny',
      reason: `dev-policy: "${target}" is under src/vendor and is read-only for agents`,
      info: { name: 'DevPolicyError', code: 'DEV_POLICY_DENIED' } }
  })
}
// Deny-only alternative, cannot be un-denied by any later listener (checked after pre-execute and
// approval): ctx.tools.guard((exec) => blocked(exec) ? 'dev-policy: blocked' : undefined)
```

Ask-then-deny instead: return `{ kind: 'ask', reason }`; the pipeline performs the approval request
(F5, D2).

### F4. Observing write intents without deciding them

```js
export function apply(ctx) {
  ctx.on('fs/write-intent', async (target, actor, next) => {   // prepend so next() reaches the decider
    const intent = await next()
    ctx.logger.warn('dev-policy: write to %s (guard: %s)',
      target.displayPath, intent === undefined ? 'none' : intent.kind)
    return intent
  }, { prepend: true })
}
```

### F5. Requesting approval

```js
export const inject = ['approval']            // or ctx.get('approval') to degrade gracefully

export function apply(ctx) {
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name !== 'dev_exec') return next()
    // Simplest: let the pipeline ask and map the outcome to allow/deny:
    //   return { kind: 'ask', reason: 'dev_exec runs a workspace build script' }
    if (exec.agent === undefined) return { kind: 'deny', reason: 'no agent to route approval through' }
    const outcome = await ctx.approval.request({       // legal: a tool call holds an open turn
      agent: exec.agent, toolName: exec.name, callId: exec.callId,
      reason: 'dev_exec runs a workspace build script', signal: exec.signal })
    return outcome === 'allowed-once' ? next() : { kind: 'deny', reason: `dev_exec not approved (${outcome})` }
  })
}
// outcome: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable' — fail closed on 'unavailable'.
// setPolicy(agent, 'never') makes every ask reject deterministically.
```

### F6. Logging a warning to the host log

```js
ctx.logger.warn('dev-policy: config row %s ignored: %s', row.id, reason)
ctx.logger('dsh-dev-policy').warn('policy reloaded (%d rules)', rules.length)
```

## G. Open items and source index

Every claim above carries its inline `pkg/src/file:line` citation. Load-bearing sources:
`dsh-system-prompt/src/index.ts:42-90,136-189,446-529,621-696`;
`dsh-working-directory/src/index.ts:136-195`; `dsh-session/src/index.ts:555-604`;
`dsh-agent/src/types.ts:15-19` + `dsh-agent-loop/src/index.ts:469,574`;
`dsh-tools/src/contracts.ts:175-262,375-419` + `events.ts:18` + `pipeline.ts:204-206,428-481`;
`dsh-fs/src/types.ts:16-125` + `src/index.ts:58-94` + `dsh-tool-fs/src/write.ts:118-124`;
`cordis/src/events.ts:236-261` + `logger.ts:50-275`;
`dsh-user-approval/src/types.ts:32,63-92` + `src/index.ts:128-149,242-301`;
`dsh-fs-observation-policy/README.md:78-81`; `dsh-fs-sandbox/src/index.ts:156-178`.

`UNVERIFIED:` a client-side consumer of `system-prompt/change` (none packaged); throwing from
`fs/*-intent` as denial (C3); an arbitrary audit-record API (E). Out of scope: tool
registration/`output` contract, bundle manifest and `cordis.patch.yml` schema, client/UI plugins,
session projections.
