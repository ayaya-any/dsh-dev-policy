# DSH tools pipeline — verified API contract digest

Installed source of truth: **`@deepseek-ai/dsh-tools` 0.2.2-rc.5** (peer `@deepseek-ai/cordis` 4.1.0),
read from `…\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-tools\src\*.ts`.
Citations are package-relative `src/file.ts:line`. Names were re-checked against the shipped
`lib/index.js` (imported with the bundled Electron binary as Node).

> **Generation trap.** `execute` does **not** return `{ content, isError }` in this version.
> `ToolDefinition.output` is **mandatory**; `execute(args, exec)` returns only a canonical
> **JSON value**, and the tool's `output.render(args, value)` produces model-facing
> `ContentBlock[]`. Failures are signalled by **throwing** (`src/contracts.ts:27-40`,
> `src/pipeline.ts:280-281`, `:545-575`).

---

## 1. `ToolsService` methods (exact signatures)

`ctx.tools` is declared in `src/index.ts:32-36`; class `ToolsService` (`:99`) is the default
export, also exported as `ToolRuntime`.

```ts
register(definition: ToolDefinition, options: ToolRegistrationOptions = {}): () => void   // :128
restrict(filter: ToolRestriction): () => void                                              // :162
guard(guard: ToolGuard): () => void                                                        // :384
checkGuards(exec: ToolExecution): ToolGuardDenial | undefined                              // :393
definitions(scope?: ScopeKey, toolSet?: ResolvedToolSet): readonly ToolDefinition[]        // :305
schemas(scope?: ScopeKey, toolSet?: ResolvedToolSet): ToolSchema[]                         // :316
get(name: string, scope?: ScopeKey, toolSet?: ResolvedToolSet): ToolDefinition | undefined // :239
executable(name: string, scope?: ScopeKey, toolSet?: ResolvedToolSet): ToolDefinition | undefined // :251
// also: resolve(context: ToolActivationContext): Promise<ResolvedToolSet>  // :264
//       execute(input: ToolBatchInput): Promise<ToolBatchResult>           // :375
//       setExecutor(executor: ToolExecutor): () => void                    // :325
```

- `register` returns the exact disposer. It throws `TypeError` for a malformed `output`
  declaration or a non-positive `timeoutMs`, `JsonSchemaError` (`UNSUPPORTED_SCHEMA`) for an
  unsupported `output.schema`, and `Error` for the reserved name `run_code` (`RUN_CODE_NAME`)
  or a duplicate name in the same layer (`src/index.ts:128-153`).
- `restrict` **requires a scoped context** (`agent.ctx`); unscoped use throws. Empty filter,
  unknown global names, and `run_code` throw. Returns the disposer that lifts the mask.
- `guard` is **synchronous only**; returns its disposer.
- `checkGuards` returns the first denial (a `string` result is normalized to `{ reason }`).
- `schemas()` is the wire projection `projectToolSchema(def, true)`: only
  `{ name, description, parameters, deferLoading? }`; `output`, `execute`, `timeoutMs` and
  presentation callbacks never reach the model (`src/schema.ts:641-646`).
- `get()` = visible view; `executable()` = execution lookup and, **without** a `toolSet`,
  excludes every registration that declares `when` (`src/index.ts:251-255`).
- `scope: ScopeKey` is `type ScopeKey = object` (`dsh-scope/src/index.ts:15`): pass the Agent
  itself, e.g. `ctx.tools.get(exec.name, exec.agent)` (`dsh-tool-call-timeout-policy/src/index.ts:57`).

---

## 2. `ToolDefinition` — full shape

Inherited from `ToolSchema` (`dsh-llm/src/types.ts:517-528`): `deferLoading?: true`;
`name: string`; `description: string`; `parameters: Record<string, unknown>` ("JSON Schema
object for the arguments").

```ts
// src/contracts.ts:27-103 (doc comments elided)
export interface ToolDefinition extends ToolSchema {
  readonly output: ToolOutputDefinition                                   // MANDATORY
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>
  projectContent?(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): ContentBlock[] | undefined
  finalizeContent?(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): ContentBlock[] | undefined
  timeoutMs?: number                 // declarative; enforced only by dsh-tool-call-timeout-policy
  isConcurrencySafe?(args: unknown): boolean
  presentCall?(args: unknown): ToolCallView | undefined
  presentResult?(args: unknown, result: ToolResult): ToolResultView | undefined
}

// src/contracts.ts:17-24
export interface ToolOutputDefinition {
  readonly schema: JsonSchemaNode              // raw supported JSON Schema, enforced on every success
  render(args: unknown, value: JsonValue): ContentBlock[]   // pure projection to model content
  presentationMeta?(args: unknown, value: JsonValue): JsonValue  // UI/replay only, never model-visible
}
```

**Input schema field — accepted formats.** At the `ToolDefinition` level `parameters` is a
**raw JSON Schema object** (`Record<string, unknown>`), i.e. exactly what the model receives;
`register()` does not subset-validate it, only snapshots it as lossless JSON. The author DSL
(`required: true` per property) is a `defineTool` convenience compiled to raw JSON Schema:

| Field | Type | Format |
|---|---|---|
| `parameters` (raw definition) | `Record<string, unknown>` | raw JSON Schema object; tools validate their own arguments (`src/contracts.ts:185-186`) |
| `defineTool({ parameters })` | `ParameterSchemaSpec` | compiled by `parameterSchemaSpecToJsonSchema` → implicit open object root; requiredness = per-property `required: true` (`src/schema.ts:100-112`, `:450-459`) |
| `output.schema` (raw) | `JsonSchemaNode` | raw subset, asserted at `register` (`src/index.ts:136`) |
| `defineTool({ output: { schema } })` | `ValueSchemaSpec` | compiled by `valueSchemaSpecToJsonSchema` (`src/schema.ts:439-443`) |

Raw subset (`src/json-schema.ts:31-56`): `type` (`object|array|string|number|integer|boolean|null`),
`properties`, `required`, `additionalProperties`, `items`, `enum`, `const`, `oneOf`, plus
annotations `description`, `title`, `default`, `examples` — nothing else is accepted. Schemastery
is **not** used for tool schemas (only for `ToolsService.Config`).

`execute` argument `ToolRunContext` (`src/contracts.ts:245-262`) = `ToolExecution` (§5) plus:

```ts
deferContext(context: UserMessage): void   // context emitted after this tool/result
concludeTurn(): void                       // a success may end the agent turn
```

---

## 3. How a result becomes model-visible output

Pipeline (`src/pipeline.ts:545-575`): snapshot the returned value as lossless JSON → validate
against `output.schema` (violations throw `ToolOutputError` / `INVALID_TOOL_OUTPUT`) → deep-freeze
as `value` → `content = output.render(exec.arguments, value)` (snapshotted, must be lossless JSON)
→ optional `meta = output.presentationMeta(exec.arguments, value)` persisted for Host/Client
presentation only. The model sees exactly the returned blocks.

`ContentBlock` is the merge-extensible union `text | reasoning | image`
(`dsh-llm/src/types.ts:69-96`, `:144-157`): `{ type: 'text'; text: string }`,
`{ type: 'reasoning'; text: string }`, `{ type: 'image'; attachment; offloaded? }`.

**Exact shapes a tool should produce**

- **Text**: `output.schema: { type: 'string' }`; return the string;
  `render: (_args, value) => [{ type: 'text', text: value }]`. No JSON envelope and no
  `isError` field ever appears in content.
- **Error**: **throw** — never return one. The executor materializes
  `content: [{ type: 'text', text: 'Error: ' + message }]`, `isError: true`,
  `error: { message, info? }` (`src/pipeline.ts:719-726`). A thrown `HarnessError`
  additionally records `info = { name, code }` (`:689-696`); a plain `Error` records none.
- **Structured data**: object-rooted `output.schema` (declare `additionalProperties` explicitly),
  return the object, and `render` flattens chosen fields into one or more text blocks; optional
  `presentationMeta` returns extra JSON for UI cards.

Author helpers exported by the package (runtime-verified): `defineTool`,
`parameterSchemaSpecToJsonSchema`, `valueSchemaSpecToJsonSchema`, `validateArgs`,
`projectToolSchema`, `assertSupportedJsonSchema`, `assertObjectJsonSchema`,
`validateJsonSchemaValue`, plus error classes `ToolArgsError` (`INVALID_ARGS`),
`ToolOutputError` (`INVALID_TOOL_OUTPUT`), `ToolContextUnavailableError`
(`TOOL_CONTEXT_UNAVAILABLE`), `ToolNotFoundError` (`UNKNOWN_TOOL`), `ToolActivationError`
(`TOOL_ACTIVATION_FAILED`), `JsonSchemaError` (`UNSUPPORTED_SCHEMA`) and constants
`RUN_CODE_NAME`, `TOOL_ABORTED`, `TOOL_ABORTED_BEFORE_DISPATCH`. There is **no** result-object
constructor in this version: the canonical value + `render` pair is the constructor.
`value`, `content` and `meta` must be lossless JSON and are deep-frozen.

---

## 4. `ToolRegistrationOptions` and scoping

```ts
// src/contracts.ts:106-125
export interface ToolActivationContext {
  readonly agent: Agent
  readonly modelSelection: Readonly<ModelSelection>
  readonly signal: AbortSignal
}
export interface ToolRegistrationOptions {
  readonly when?: (context: ToolActivationContext) => boolean | Promise<boolean>
}
```

- `when` runs once per model step during `resolve()`; `false` removes the tool from declarations
  **and** dispatch; a thrown condition fails step preparation as `TOOL_ACTIVATION_FAILED`
  (`src/index.ts:264-297`). Conditional tools called without a resolved set fail `UNKNOWN_TOOL`.
- Scope is the agent. Registrations/restrictions/guards live in `ScopedLayers`; registering via
  the root `ctx.tools` = global, via `agent.ctx.tools` = agent-scoped (shadows globals and is
  exempt from global restrictions) (`src/index.ts:199-227`). Agent surface: `readonly ctx: Context`
  (`dsh-agent/src/runtime-types.ts:203`), `readonly session: Session` (`:195`).
- Per-agent narrowing: `agent.ctx.tools.restrict({ deny: [...] })` — global names only.
- Guard scope: `checkGuards` walks the global guard layer then `guards.chainLayers(exec.agent)`
  (`src/index.ts:394`). Events flow up the scope chain only, never down
  (`dsh-scope/src/index.ts:158-179`).
- `tools/pre-execute`, `tools/execute`, `tools/post-execute` are dispatched via
  `scopeTarget(this.tools, exec.agent)` — agent-scoped listeners receive only that agent's calls
  (`src/events.ts:14-41`, `src/pipeline.ts:199`, `:305`, `:496`).

---

## 5. `ToolExecution` — every field (input to `tools/pre-execute`)

```ts
// src/contracts.ts:175-225
export interface ToolExecutionInput {
  readonly callId: ToolCallId
  readonly rootCallId?: ToolCallId
  readonly name: string
  readonly schema?: ToolSchema               // PTC binding-time schema; frozen, never logged
  readonly arguments: unknown                // lossless parsed args, deep-frozen
  readonly agent?: Agent                     // set by the agent loop
  readonly toolSet?: ResolvedToolSet         // step admission (conditional tools need it)
  readonly parent?: ToolExecutionToken       // enclosing transport execution (PTC sub-dispatch)
  readonly signal: AbortSignal               // caller-owned cancellation
}
export interface ToolExecution extends ToolExecutionInput {
  readonly rootCallId: ToolCallId            // resolved for every root and nested execution
  readonly token: ToolExecutionToken         // executor-assigned opaque identity
}
```

- `ToolExecutionToken` is an opaque branded `symbol`; `ToolCallId` comes from `dsh-llm`.
- The pre-execute object is the **same mutable object** later handed to `tools/execute` and to
  `execute(args, exec)`; at runtime it also exposes `deferContext`/`concludeTurn` (a
  `ToolRunContext`), although the event declares the narrower `ToolExecution`
  (`src/pipeline.ts:131-158`). Use a `WeakMap` keyed by `exec` to carry per-call state across
  stages (`dsh-tool-jobs/src/index.ts:285-293`).
- `exec.signal` may be replaced only by a `tools/execute` wrapper; the caller signal is re-fused
  before the body (`src/pipeline.ts:263-293`). `Object.freeze(exec)` happens just before
  `tools/result` (`:407-410`). Arguments are not rewritable by policy (`README.md:197`).

---

## 6. `PreToolDecision` — complete union and waterfall mechanics

```ts
// src/contracts.ts:375-379
export type PreToolDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string; info?: ToolErrorInfo }
  | { kind: 'cancel' }
  | { kind: 'ask'; reason?: string; displayReason?: { readonly en: string; readonly [locale: string]: string } }

// src/events.ts:18
'tools/pre-execute'(this: Scoped<ToolsService>, exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision>
```

Terminal default passed by the pipeline: `() => Promise.resolve({ kind: 'allow' })`
(`src/pipeline.ts:200-203`). Listener form: `async (exec, next) => {…}`
(real example `dsh-workspace-changes/src/index.ts:179-187`).

| Listener returns | Effect |
|---|---|
| `return next()` | Delegate; if nobody decides, the call is **allowed**. |
| `{ kind: 'allow' }` without `next()` | Short-circuit: allow. |
| `{ kind: 'deny', reason, info? }` | Denied: model content `Error: <reason>`, `isError: true`, `info` recorded (`src/pipeline.ts:214-226`). |
| `{ kind: 'cancel' }` | Canonical pre-dispatch cancellation: `Error: tool call aborted before dispatch`, `info { name:'AbortError', code:'ABORTED_BEFORE_DISPATCH' }` (`:211-213`, `:781-792`). |
| `{ kind: 'ask', reason?, displayReason? }` | Host approval service decides (§12); only `allowed-once` proceeds. |
| `await next()` then own decision | Legal — the outermost listener's return wins, so policy order matters. |
| nothing (`undefined`) | Bug: the waterfall yields `undefined`, `gate.kind` throws, call settles as an internal error result. Always return a decision. |

**What `next()` does** (Cordis `waterfall`, `cordis/src/events.ts:246-261`): listeners are
composed **outermost-first**; `next()` invokes the next listener and finally the pipeline's
terminal default; it may be called **exactly once** per listener (a second call throws
`next() called multiple times`); not calling it vetoes the inner chain. Dispatch is scope-routed
by `exec.agent` via the `Scoped<ToolsService>` receiver.

Denials and `cancel` are `post-result` outcomes, so `tools/post-execute` runs over them too
(`src/pipeline.ts:215-229`).

---

## 7. `PostToolDecision` variants

```ts
// src/contracts.ts:386-389
export type PostToolDecision =
  | { kind: 'accept'; content?: ContentBlock[]; value?: never; additionalContexts?: UserMessage[] }
  | { kind: 'accept'; value: JsonValue; content?: never; additionalContexts?: UserMessage[] }
  | { kind: 'block'; feedback: ContentBlock[]; info?: ToolErrorInfo; additionalContexts?: UserMessage[] }
```

Event `(exec, result, next)` (`src/events.ts:41`), terminal default `{ kind: 'accept' }`;
application in `src/pipeline.ts:494-533`:

- `accept` (neither field) → result unchanged; `additionalContexts` appended.
- `accept` + `content` → replaces model-visible content only.
- `accept` + `value` → revalidated against `output.schema` and re-rendered like a fresh body
  value; throws `TypeError` if the result is already an error or if both `value` and `content`
  are present.
- `block` → `isError: true`, `content = feedback`, `error.message` derived from the feedback's
  text blocks (fallback `'tool result blocked by post-execute policy'`), `info` recorded; context
  deferred by the tool body is discarded unless the block supplies its own.

---

## 8. `ToolGuard` / `ToolGuardDenial` — signatures and timing

```ts
// src/contracts.ts:410-418
export type ToolGuard = (execution: Readonly<ToolExecution>) => string | ToolGuardDenial | undefined
export interface ToolGuardDenial {
  readonly reason: string     // model-facing reason, rendered as the failed call's content
  readonly info?: ToolErrorInfo
}
```

- `ctx.tools.guard(fn)` registers a synchronous guard in the calling scope and returns its disposer.
- A `string` is normalized to `{ reason }`; `undefined` leaves the call intact. There is **no
  allow result**, so guards are monotonic: they can only deny, and listener ordering cannot turn
  a denial back into permission (`src/index.ts:393-401`).
- **Timing** (`src/pipeline.ts:200-230`): `tools/pre-execute` waterfall → if `ask`, approval
  resolves first → `checkGuards(exec)` runs **only when the decision is `allow`** → `tools/execute`
  wrappers → tool body. So: after pre-execute, after approval, before dispatch.
- Denial materialization: `Error: <reason>` content, `isError: true`,
  `error = { message: reason, info? }`, then `tools/post-execute` still runs.

---

## 9. `ToolRestriction` — shape and filtering

```ts
// src/contracts.ts:395-400
export interface ToolRestriction {
  readonly allow?: readonly string[]   // global names that stay visible
  readonly deny?: readonly string[]    // global names removed
}
```

Filtering semantics (`src/index.ts:78-85`, `:199-227`):

- **By exact name only** — no predicate, no scope field.
- Filters only **global/inherited** tools; the viewing scope's own registrations are always added
  and stay visible.
- Restrictions **intersect**: a global tool is visible only if `layers.every(l => l.admits(name))`
  where a layer admits when neither an `allow` set excludes it nor a `deny` set contains it.
- Must be called from a scoped context (`agent.ctx`) or it throws; `{}` throws; unknown names and
  `run_code` throw at call time against `restrictableNames`.
- The mask is applied on every view derivation (so it also hides a matching global tool registered
  later) and is lifted by its disposer via the layer effect.

---

## 10. `ToolExecutionResult` — exact shape

```ts
// src/contracts.ts:271-284, :340-364
export interface ToolErrorInfo { name: string; code: string; reason?: string }
export interface ToolFailure { message: string; info?: ToolErrorInfo }

export interface ToolExecutionSuccess {
  readonly isError: false
  readonly value: JsonValue
  readonly content: ContentBlock[]
  readonly error?: never
  readonly meta?: JsonValue
  readonly additionalContexts?: UserMessage[]
  readonly concludesTurn?: true           // agent loop stops after committing this batch
}
export interface ToolExecutionFailure {
  readonly isError: true
  readonly error: ToolFailure
  readonly value?: never
  readonly content: ContentBlock[]
  readonly meta?: JsonValue
  readonly additionalContexts?: UserMessage[]
  readonly concludesTurn?: never
}
export type ToolExecutionResult = ToolExecutionSuccess | ToolExecutionFailure
```

Discriminator is `isError` (`false`/`true`); there is no `status` string. `value` exists only on
success, `error` only on failure, and `never` makes the other branch unusable.

---

## 11. Error codes and failure signalling

A tool signals failure by **throwing**. Any thrown value becomes a failure result; a thrown
`HarnessError` (`dsh-error`: `message`, stable `code`, `cause`, `name = constructor name`) also
records `error.info = { name, code }` (`src/pipeline.ts:689-696`, `:719-726`). Cancellation is
handled by the executor, not the body.

| Code | Source |
|---|---|
| `INVALID_ARGS` | `ToolArgsError` — `defineTool` argument validation (`src/schema.ts:462-471`) |
| `INVALID_TOOL_OUTPUT` | `ToolOutputError` — value/render/presentationMeta violates the output contract (`src/contracts.ts:328-337`, `src/pipeline.ts:618-620`) |
| `UNSUPPORTED_SCHEMA` | `JsonSchemaError` — raw schema outside the subset (`src/json-schema.ts:65-74`) |
| `UNKNOWN_TOOL` | `ToolNotFoundError` — unregistered, hidden, or not admitted (`src/contracts.ts:292-308`) |
| `TOOL_CONTEXT_UNAVAILABLE` | `ToolContextUnavailableError` (`src/contracts.ts:316-325`) |
| `TOOL_ACTIVATION_FAILED` | `ToolActivationError` — a `when` condition rejected (`src/contracts.ts:140-150`) |
| `ABORTED` / `ABORTED_BEFORE_DISPATCH` | canonical cancellation results, `info.name = 'AbortError'` (`src/contracts.ts:265-268`) |
| `APPROVAL_REJECTED` / `APPROVAL_CANCELLED` / `APPROVAL_UNAVAILABLE` | approval denials, `info.name = 'ApprovalError'` (`src/error-codes.ts:8-21`) |
| `TOOL_EXECUTOR_UNAVAILABLE` | no executor selected or unloaded (`src/executor.ts:97-101`) |
| `TOOL_TIMEOUT` | timeout wrapper (`dsh-tool-call-timeout-policy/src/index.ts:25`) |

Denial paths use data, not exceptions: return `{ kind: 'deny' }` from pre-execute, return a
reason from a guard, or throw a `HarnessError` from the body.

---

## 12. Semantics of `ask` — the Host approval service prompts

An `ask` does **not** require the plugin to request approval. The shared pipeline consumes the
approval seam itself. Proof (`src/pipeline.ts:428-481`; doc comment verbatim, switch arms
abridged as comments):

```ts
  /**
   * Resolve an `ask` decision to allow/deny through the approval seam. The
   * seam is consumed opportunistically with `ctx.get('approval')` — a
   * deployment that composes no ApprovalService keeps the historical degrade
   * to deny, and an unmount mid-session degrades the same way on the next ask.
   * An agent-less execution also degrades: without an agent there is no
   * session to audit to and no UI to route to. Otherwise the outcome maps
   * one-to-one — `allowed-once` proceeds; the three non-grants deny with
   * distinct reasons ... Every denial carries `ApprovalError` with
   * `APPROVAL_REJECTED`, `APPROVAL_CANCELLED`, or `APPROVAL_UNAVAILABLE`.
   */
  private async serviceAsk(exec, ask) {
    const approval = this.ctx.get('approval')
    if (approval === undefined) { /* deny APPROVAL_UNAVAILABLE */ }
    if (exec.agent === undefined) { /* deny APPROVAL_UNAVAILABLE */ }
    const outcome = await approval.request({
      agent: exec.agent, toolName: exec.name, callId: exec.callId,
      ...ask.reason !== undefined ? { reason: ask.reason } : {},
      ...ask.displayReason !== undefined ? { displayReason: ask.displayReason } : {},
      signal: exec.signal,
    })
    switch (outcome) {
      case 'allowed-once': return { decision: { kind: 'allow' }, approvalCancelled: false }
      case 'rejected':   /* deny APPROVAL_REJECTED */
      case 'cancelled':  /* deny APPROVAL_CANCELLED, approvalCancelled: true */
      case 'unavailable':/* deny APPROVAL_UNAVAILABLE */
    }
  }
```

Call site (`src/pipeline.ts:204-207`):

```ts
const askResolution = gate.kind === 'ask' ? await this.serviceAsk(exec, gate) : { decision: gate, approvalCancelled: false }
```

`ApprovalService.request(req: ApprovalRequest): Promise<ApprovalOutcome>` with
`ApprovalRequest = { agent, toolName, callId?, reason?, displayReason?, signal? }` and
`ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'`
(`dsh-user-approval/src/index.ts:224-333`, `src/types.ts:32`, `:62-92`). It appends the
`approval/asked` + `approval/decided` audit pair to the agent's session and delegates to the
composed answerers waterfall — that is the user prompt. It **rejects when no turn is open**
(`:242-250`), which surfaces as an error result; policy `'never'` resolves `rejected`
deterministically before any answerer (`:293-301`).

**Conclusion:** return `{ kind: 'ask', reason, displayReason }` from `tools/pre-execute`; do not
call `ctx.approval.request()` yourself (it would double-prompt and break the audit pair).

---

## 13. Plain-JS usage recipe

Cordis plugin shape: `name`, `inject`, and `apply(ctx, config)`
(`cordis/src/registry.ts:100-133`; real example `dsh-tool-call-timeout-policy/src/index.ts:28-55`).
`defineTool` used from plain JavaScript was verified against the shipped `lib/index.js`.
This matches this workspace's bundle (`"type": "module"`, entry `src/index.js`, patch row id
`dev-policy`); the patch row must inject the same services the plugin declares.

```js
// src/index.js — plain ESM Cordis Host plugin
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'

export const name = 'dev-policy'
export const inject = ['tools'] // plus the other services this plugin uses

export function apply(ctx) {
  // 1. Register a tool: `parameters` is the author DSL, requiredness is `required: true`.
  const disposeTool = ctx.tools.register(defineTool({
    name: 'dev_exec',
    description: 'Run one development command.',
    parameters: {
      command: { type: 'string', required: true, description: 'Command to run.' },
      timeout_ms: { type: 'number', description: 'Cooperative timeout budget in milliseconds.' },
    },
    timeoutMs: 120000, // deadline enforced only if dsh-tool-call-timeout-policy is mounted
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          stdout: { type: 'string', required: true },
          exitCode: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [
        { type: 'text', text: value.stdout === '' ? '(no output)' : value.stdout },
        { type: 'text', text: `exit code: ${value.exitCode}` },
      ],
    },
    async execute(args, exec) {
      // args is agent-supplied data: { command, timeout_ms? }; exec is a ToolRunContext.
      const command = args.command
      if (typeof command !== 'string' || command.trim() === '') {
        throw new ToolArgsError(['command must be a non-empty string'])
      }
      // Return ONLY the canonical value; throw to fail.
      return await run(command, exec.signal) // must resolve to { stdout, exitCode }
    },
  }))

  // 2. Extensible gate: allow / deny / ask. Always delegate with next().
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name !== 'dev_exec') return next()
    const command = exec.arguments && exec.arguments.command // deep-frozen; never rewrite
    if (typeof command === 'string' && /\brm\s+-rf\b/.test(command)) {
      return { kind: 'deny', reason: 'dev_exec refused: destructive command' }
    }
    if (typeof command === 'string' && command.includes('..')) {
      return {
        kind: 'ask',
        reason: 'dev_exec needs approval for a path outside the workspace',
        displayReason: { en: 'Run dev_exec outside the workspace?' },
      }
    }
    return next()
  })

  // 3. Monotonic guard: runs after pre-execute/approval, synchronous, deny-only.
  const disposeGuard = ctx.tools.guard((exec) => {
    if (exec.name !== 'dev_exec') return undefined
    const command = exec.arguments && exec.arguments.command
    return typeof command === 'string' && command.startsWith('sudo ')
      ? { reason: 'dev_exec must not escalate privileges', info: { name: 'DevPolicyError', code: 'DEV_EXEC_SUDO' } }
      : undefined
  })

  // Registrations are fiber-owned; keep the disposers for runtime replacement.
  void disposeTool
  void disposeGuard
}

async function run(command, signal) { /* implementation outside this contract digest */ }
```

Pitfalls this recipe avoids: never call `next()` twice; never return `undefined` from
pre-execute; never rewrite `exec.arguments`; a guard cannot allow; `tools/post-execute` also sees
denials (check `result.isError`); no `ToolsService.execute()` call is needed — the agent loop
dispatches.

---

## 14. UNVERIFIED / limits

- `UNVERIFIED:` bundle packaging/layout rules beyond this workspace's verified `package.json`
  and `cordis.patch.yml` row (`insert: [{ id, name, config }]`).
- `UNVERIFIED:` UI consumption of `presentCall`/`presentResult`/`presentationMeta` — the README
  states the built-in Web Client does not consume `presentCall`/`presentResult` (`README.md:98`).
- `UNVERIFIED:` whether any executor re-validates `parameters` against the schema subset;
  `ToolsService.register` does not — it asserts only `output.schema`.
- Live `cordis_inspect` Service/Event providers rejected explicit `input` payloads in this
  session (`"input" must be an object`, reproduced with several shapes; only input-less
  `Tool.listTools` succeeded), so §1/§6/§7 were verified from `src/*.ts` and a direct import of
  the shipped `lib/index.js`, not from the live provider's generated contract.
- `ToolBatchInput` / `ToolBatchResult` / `ToolExecutor` (`src/executor.ts`) matter only to a
  plugin that mounts a whole executor; not detailed here.
