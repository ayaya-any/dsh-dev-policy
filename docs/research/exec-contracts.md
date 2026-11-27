# DSH exec contracts — sandboxed shell execution (verified digest)

Installed DSH **0.2.2-rc.5**, read from shipped TypeScript under
`BASE = ...\resources\app.asar\dsh\node_modules\@deepseek-ai` (`dsh-shell`, `dsh-shell-env`, `dsh-sandbox`, `dsh-sandbox-policy`,
`dsh-subprocess`, `dsh-tool-pwsh`, `dsh-pwsh-local`, `dsh-pwsh-sandbox`, `dsh-timeout`, `dsh-tools`, `dsh-working-directory`;
caller patterns from `dsh-experimental-forge-session`, `dsh-web-app`). Type blocks copy declarations exactly (JSDoc shortened with
`…`). `UNVERIFIED:` = unproven by these files.

## 1. `ShellExecRequest` (`dsh-shell\src\types.ts:61-104`)

```ts
export interface ShellExecRequest {
  command: string
  workdir?: string | undefined
  timeoutMs?: number | undefined
  onExpiry?: ShellExpiryPolicy | undefined
  stdoutMaxBytes?: number | undefined
  signal?: AbortSignal | undefined
  stdin?: string | undefined
  /** Ordinary variables, merged after the credential scrub; managed facts belong in `dshEnv`, which merges after this map,
   * so an entry here can never displace one. */
  env?: Record<string, string> | undefined
  /** Harness-owned `DSH_*` variables; executors discard ambient `DSH_*` entries before merging this snapshot last. */
  dshEnv?: DshEnvironment | undefined
  /** Fully resolved per-call sandbox policy; sandboxing executors default it. */
  sandboxPolicy?: SandboxExecutionPolicy | undefined
}
```

`ShellExpiryPolicy = 'kill' | 'none'` (`types.ts:53`). No `cwd`, `argv`, `shell`, `description`, `maxOutputBytes`, or `sandboxMode`
field exists.

Field notes: `command` is **one shell string**, never argv (the pwsh executor spawns `pwsh -NoLogo -NoProfile -NonInteractive -Command
<preamble + command>`); the working-directory field is `workdir` (not `cwd`); `env` = ordinary variables, `dshEnv` = managed `DSH_*`
snapshot merged last; `sandboxPolicy` = per-call policy; `timeoutMs`/`onExpiry` own the deadline, `signal` the cancellation.

## 2. `ShellExecSpec`, `ShellExecution`, `ShellRunResult`, `ShellSandboxInfo`

### 2.1 Resolved spec (`types.ts:111-137`)

```ts
export interface ShellExecSpec {
  command: string
  workdir: string
  timeoutMs: number
  onExpiry: ShellExpiryPolicy
  stdoutMaxBytes: number
  signal?: AbortSignal | undefined
  stdin?: string | undefined
  env?: Record<string, string> | undefined
  dshEnv?: DshEnvironment | undefined
  sandboxPolicy: SandboxExecutionPolicy | undefined
}
```

`workdir`, `timeoutMs`, `onExpiry`, `stdoutMaxBytes` are required; `sandboxPolicy` is required-but-may-be-`undefined`.

### 2.2 Handle (`types.ts:226-238`)

```ts
export interface ShellExecution extends ShellProcess {
  /** Foreground projection: settles when the process closes ...; rejects only for infrastructure failures ... memoized. */
  result(): Promise<ShellRunResult>
}
```

Inherited `ShellProcess` fields (`types.ts:188-220`): `status: ShellProcessStatus` (`'running'|'completed'|'killed'`),
`exitCode: number | null`, `signal: NodeJS.Signals | null`, `readonly done: Promise<void>`, `sandbox?: ShellSandboxInfo`,
`readOutput(): ShellProcessRead`, `observed: ShellObservedStreams` (`{stdout,stderr}` of `SubprocessOutputReader`), `kill(): boolean`;
`ShellProcessRead = { delta: string; lossy: boolean; stdoutSpillPath?: string; stderrSpillPath?: string }` (`types.ts:171-180`).

### 2.3 Outcome (`types.ts:140-165`)

```ts
export interface ShellRunResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  /** FIRST cause: the executor's own timeout (mutually exclusive with `aborted`). */
  timedOut: boolean
  /** FIRST cause: the caller's abort signal (not the executor timeout). */
  aborted: boolean
  timeoutMs: number
  stdout: CollectedOutput
  stderr: CollectedOutput
  sandbox?: ShellSandboxInfo
}
// dsh-subprocess\src\types.ts:22-29
export interface CollectedOutput {
  /** Collected text — the TAIL of the stream when truncated. */
  text: string
  truncated: boolean
  spillPath?: string
}
// dsh-shell\src\types.ts:35-44
export interface ShellSandboxInfo {
  mode: SandboxMode
  /** Whether the sandbox denied a file operation. */
  denied: boolean
  /** How completely the selected runner enforced the requested mode. */
  enforcement?: SandboxEnforcement
  /** Whether the sandbox runner failed before the command could run. */
  runnerFailed?: boolean
}
```

Reading a run: `exitCode` (`null` = signal death or preparation expiry), `signal`, `timedOut`, `aborted`, `timeoutMs`; `stdout`/`stderr`
are `CollectedOutput` whose `.text` is the **tail** when `truncated`, with `spillPath` for the complete stream; `sandbox` =
`{mode, denied, enforcement?, runnerFailed?}`. Background: `readOutput()` → `{delta, lossy, stdoutSpillPath?, stderrSpillPath?}`;
`observed.*.readFrom(offset)` is non-consuming. `dsh-pwsh-sandbox` **throws** `SandboxUnavailableError` (`SANDBOX_UNAVAILABLE`) for a
foreground runner failure and stamps `proc.sandbox` at settlement (`denied` from backend denial signatures + stderr; `runnerFailed`
when proven); `sandbox.mode` may be `danger-full-access` (unconfined, `denied:false`).

## 3. `sandboxPolicy.resolve(request)`

### 3.1 Vocabulary (`dsh-sandbox\src\index.ts`)

```ts
// :38
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
// :76 — enforcement completeness, NOT a field of SandboxExecutionPolicy
export type SandboxEnforcement = 'full' | 'partial'
// :48-69
export interface SandboxExecutionPolicy {
  /** The file-effect mode this execution runs under. */
  mode: SandboxMode
  /** Absolute root directory `workspace-write` may write under. */
  workspaceRoot: string
  /** Extra physical absolute dirs for `workspace-write`; absent means none (Windows process confinement ignores these). */
  additionalWritableRoots?: readonly string[]
  sessionId?: SessionId
}
// :86-89
export interface SandboxPolicy extends SandboxExecutionPolicy {
  mode: ConfinedSandboxMode   // = Exclude<SandboxMode, 'danger-full-access'>
}
```

`'partial'`: "an active backend or older kernel ABI cannot govern every promised file effect; callers requiring an absolute boundary
must not treat it as `full`". Enforcement is produced by `SandboxProvider.confine()` (`ConfinedArgv.enforcement`) and surfaces only as
`ShellSandboxInfo.enforcement`.

### 3.2 Request + resolution (`dsh-sandbox-policy\src\index.ts`)

```ts
// :114-120
export interface SandboxPolicyRequest {
  /** Calling session; its immutable cwd becomes the workspace boundary. */
  session?: Session
  /** Explicit approved mode override, which outranks session policy. */
  mode?: SandboxMode
}
// :208-220 (verbatim body)
resolve(request: SandboxPolicyRequest = {}): SandboxExecutionPolicy {
  const { session } = request
  const registrations = session === undefined ? undefined : this.writableRootRegistrations.get(session)
  const additionalWritableRoots = registrations === undefined
    ? this.additionalWritableRoots
    : resolveAdditionalWritableRoots([...(this.additionalWritableRoots ?? []), ...registrations.values()])
  return {
    mode: request.mode ?? (session === undefined ? undefined : this.overrideOf(session)) ?? this.defaultMode,
    workspaceRoot: this.sessionWorkspaceRoot(session),
    ...additionalWritableRoots === undefined ? {} : { additionalWritableRoots },
    ...session === undefined ? {} : { sessionId: session.id },
  }
}
```

Precedence: `request.mode` → session's last `sandbox/mode` event (`overrideOf`) → deployment default (`'read-only'` unless configured).
`workspaceRoot` = `session.header.cwd` else configured root (`config.workspaceRoot ?? process.cwd()`, absolute, no NUL).
`additionalWritableRoots` = configured roots + live `registerWritableRoot(session, dir)` grants (**absent** when none). Throws
`SandboxInvalidRootError` (`SANDBOX_INVALID_ROOT`) on a relative/NUL session cwd.

### 3.3 How `dsh-tool-pwsh` calls it (`src\index.ts:233-242`)

```ts
const defaultMode = ctx.shell.sandboxMode
const escalationModes: readonly SandboxMode[] = defaultMode === undefined ? [] : ESCALATION_TARGETS
const sandboxPolicy: SandboxPolicyService | undefined = defaultMode === undefined ? undefined : ctx.get('sandboxPolicy')
if (defaultMode !== undefined && sandboxPolicy === undefined) {
  throw new Error('tool-pwsh: the mounted bash executor confines but ctx.sandboxPolicy is missing')
}
const resolveSandboxPolicy = (exec: ToolExecution): SandboxExecutionPolicy | undefined =>
  sandboxPolicy?.resolve(exec.agent === undefined ? {} : { session: exec.agent.session })
```

The **Session comes from the tool execution**: `exec.agent.session` (`ToolExecution.agent?: Agent`, `dsh-tools\src\contracts.ts:188`);
agentless calls resolve `{}`. `ctx.shell.sandboxMode` is the capability gate (base `undefined`; `SandboxPwshExecutor` returns
`ctx.sandboxPolicy.defaultMode`). Executor fallback when no policy is passed (`dsh-pwsh-sandbox\src\index.ts:92-94`):
`sandboxPolicy: request.sandboxPolicy ?? this.ctx.sandboxPolicy.resolve()`.

### 3.4 Escalation

`ESCALATION_TARGETS = ['workspace-write','danger-full-access']`; `WIDER_MODES = {'read-only':['workspace-write','danger-full-access'],
'workspace-write':['danger-full-access']}` (`dsh-sandbox\src\escalation.ts:64-77`). An approved `sandbox_permissions` mode becomes
`{...standingPolicy, mode: approvedMode}` before execution.

## 4. `shellEnv.collect(exec)`

Signature (`dsh-shell-env\src\index.ts:164`): `collect(execution: ToolExecution): DshEnvironment` — it needs the **current
`ToolExecution`** (the `exec` a tool body receives); it reads `execution.agent` and passes the execution to each contributor.

```ts
// dsh-subprocess\src\types.ts:13-19
export const DSH_ENV_PREFIX = 'DSH_' as const
export type DshEnvironmentKey = `${typeof DSH_ENV_PREFIX}${string}`
export type DshEnvironment = Readonly<Record<DshEnvironmentKey, string>>
```

Built-ins: `DSH_HOME`, `DSH_SHELL='1'`, `DSH_NODE_EXECUTABLE=process.execPath` (omitted under a single-executable app),
`DSH_SESSION_ID` (only with an agent), and with `ctx.profileContext`: `DSH_PROFILE`, `DSH_PROFILE_DIR`, `DSH_INSTALL_DIR`; frozen,
key-sorted. Plugins add facts via `ctx.shellEnv.register({name, variables:{DSH_X:{description}}, resolve:()=>({DSH_X: value})})`
(verified `dsh-web-app\src\index.ts:209`); keys must start with `DSH_`, built-in keys are reserved.

Forwarding by the pwsh tool (`src\index.ts:536-544`):

```ts
const cwd = exec.agent === undefined ? undefined : await ctx.workingDirectory.ensure(exec.agent, exec.signal)
const workdir = resolveWorkdir(args.workdir, cwd)
const request: ShellExecRequest = {
  command: args.command,
  ...workdir !== undefined ? { workdir } : {},
  ...args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {},
  dshEnv: ctx.shellEnv.collect(exec),
  ...policy !== undefined ? { sandboxPolicy: policy } : {},
}
```

`ctx.workingDirectory.ensure(agent: Agent, signal?: AbortSignal): Promise<string>` returns the session cwd; a relative `workdir` is
resolved against it. Spawn merge order (`dsh-pwsh-local\src\index.ts:216`): `env: {...ENV_OVERRIDES, ...spec.env, ...spec.dshEnv}` with
`ENV_OVERRIDES = {NO_COLOR:'1', PAGER:'cat', GIT_PAGER:'cat'}`; ambient `DSH_*` entries are discarded before the merge.

## 5. Configuration schemas

### 5.1 `dsh-tool-pwsh` Config — full schema (`src\index.ts:87-99`)

```ts
/** Configuration for the pwsh tool. */
export interface Config {
  /** Expose `run_in_background` while a job registry is composed (default true); disabled calls are also rejected. */
  enableRunInBackground?: boolean
  /** Keep a foreground command that reaches its timeout running as a background job instead of killing it (default true). */
  promoteOnTimeout?: boolean
}
export const Config: z<Config> = z.object({
  enableRunInBackground: z.boolean().default(true),
  promoteOnTimeout: z.boolean().default(true),
})
```

| Option | Default | Meaning |
|---|---|---|
| `enableRunInBackground` | `true` | Advertise `run_in_background` while a job registry is composed; `false` rejects forced background calls (`JobError JOB_BACKGROUND_DISABLED`). |
| `promoteOnTimeout` | `true` | On foreground timeout keep the command as its already-registered job (`kind:'promoted'`) instead of killing it; requires background + registry. |

This plugin has **no timeout, output-cap, or mode allow/deny options**, and never rejects `danger-full-access` itself.

### 5.2 Executor config (`dsh-pwsh-local\src\index.ts:126-134`; inherited verbatim by `dsh-pwsh-sandbox`)

`static Config = z.object({ cwd: z.string().volatile(), timeoutMs: z.number().default(120_000).volatile(), maxTimeoutMs:
z.number().default(600_000).volatile(), maxOutputBytes: z.number().default(64_000).volatile(), maxSpillBytes:
z.number().default(DEFAULT_MAX_SPILL_BYTES).volatile(), graceMs: z.number().default(DEFAULT_GRACE_MS).volatile(), pwshPath:
z.string().volatile() })` — `cwd` (→ `process.cwd()`) default workdir; `timeoutMs`/`maxTimeoutMs` default foreground timeout and cap;
`maxOutputBytes` per-stream in-memory cap (tail kept, rest spilled); `maxSpillBytes` spill cap (64 MiB); `graceMs` kill/drain grace
(≤ `MAX_TIMER_DELAY_MS`); `pwshPath` explicit executable (else probed).

Policy config (`dsh-sandbox-policy\src\index.ts:137-143`): `mode` `z.union(['read-only','workspace-write','danger-full-access']
as const).default('read-only')`, `workspaceRoot` `z.string()` (no schema default; `process.cwd()` in the constructor),
`additionalWritableRoots` `z.array(z.string()).default([])`.

## 6. Exact path: tool args → `ctx.shell.resolve` → `ctx.shell.execute`

### 6.1 Args + validation (`src\index.ts:83-122`)

```ts
interface PwshToolArgs {
  command: string
  description: string
  timeoutMs?: number
  workdir?: string
  run_in_background?: boolean
  sandbox_permissions?: string
  justification?: string
}

function validatePwshArgs(args: PwshToolArgs): void {
  if (args.command.trim().length === 0) throw new ToolArgsError(['invalid command: expected a non-empty string'])
  if (args.description.trim().length === 0) throw new ToolArgsError(['invalid description: expected a non-empty string'])
  if (args.timeoutMs !== undefined && (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)) {
    throw new ToolArgsError([`invalid timeoutMs: expected a positive number, got ${JSON.stringify(args.timeoutMs)}`])
  }
  validateEscalationArgs(args.sandbox_permissions, args.justification)
}
```

### 6.2 `execute()` — order of operations (`:526-582`, excerpts)

1. `validatePwshArgs(args)`; 2. `standingPolicy = resolveSandboxPolicy(exec)`; 3. resolve escalation, then
`policy = approvedMode === undefined ? standingPolicy : {...standingPolicy, mode: approvedMode}`;
4. `cwd = exec.agent === undefined ? undefined : await ctx.workingDirectory.ensure(exec.agent, exec.signal)`;
5. `workdir = resolveWorkdir(args.workdir, cwd)`; 6. build `request` (§4 block); 7. branch:

```ts
if (args.run_in_background === true) {
  if (!backgroundEnabled) throw new JobError('run_in_background is disabled for this deployment (enableRunInBackground: false)', 'JOB_BACKGROUND_DISABLED')
  if (jobs === undefined) throw new ToolContextUnavailableError('background jobs unavailable: load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs')
  if (exec.signal.aborted) throw toolAborted()
  const spec = ctx.shell.resolve({ ...request, onExpiry: 'none' })
  return { kind: 'background' as const, jobId: startJob(jobs, args, exec, spec).id, cwd: spec.workdir }
}
// jobs !== undefined && promote: const spec = ctx.shell.resolve({...request, onExpiry:'none'}); return waitOnJob(...)
const spec = ctx.shell.resolve({ ...request, signal: exec.signal })
let result: ShellRunResult
try { result = await (await ctx.shell.execute(spec)).result() } catch (error) { throw launchFailure(error, exec.signal) }
if (result.aborted) throw toolAborted()
return canonicalPwshResult(result, spec.workdir)
```

A job-registration refusal (`startJob` throws, e.g. owner job limit) only logs a warning and falls back to the plain foreground path.

### 6.3 Refusals (verified)

| Trigger | Error / code |
|---|---|
| blank `command`/`description`; non-positive/non-finite `timeoutMs` | `ToolArgsError` `INVALID_ARGS` (`invalid arguments: …`) |
| unpaired/blank escalation fields; target not strictly wider than effective mode | `SandboxEscalationError` `SANDBOX_ESCALATION_INVALID_ARGUMENT` |
| escalation with no advertised targets / no approval service / no agent / no channel | `SANDBOX_ESCALATION_UNAVAILABLE` |
| user rejected / cancelled approval | `SANDBOX_ESCALATION_REJECTED` / `SANDBOX_ESCALATION_CANCELLED` |
| `run_in_background` with `enableRunInBackground:false` / no job registry | `JobError` `JOB_BACKGROUND_DISABLED` / `ToolContextUnavailableError` `TOOL_CONTEXT_UNAVAILABLE` |
| aborted before background start, or `result.aborted` | `HarnessError('tool call aborted')`, `name='AbortError'`, code `ABORTED` |
| plugin load: confining executor but no `ctx.sandboxPolicy` | `Error('tool-pwsh: the mounted bash executor confines but ctx.sandboxPolicy is missing')` in `apply` |
| spawn/preparation failure | original error, or `subprocessSpawnFailure(error,'pwsh')` → `SUBPROCESS_SPAWN_*` |
| confined foreground runner failure | `SandboxUnavailableError` `SANDBOX_UNAVAILABLE` |
| unusable executor config / `stdoutMaxBytes` / `graceMs` too large | `Error('pwsh-local: <field> …')` |

**Verified absences:** no `danger-full-access` rejection; no `workdir` vs `workspaceRoot` check; no sandbox-provider check in this tool
(a confining executor's own `inject = ['subprocess','sandbox','sandboxPolicy']` leaves `ctx.shell` unmounted when no provider exists,
so the tool never activates).

### 6.4 Executor resolve (`dsh-pwsh-local\src\index.ts:163-185`)

`resolve()` applies `clampTimeout(request.timeoutMs, config.timeoutMs, config.maxTimeoutMs, …)` = `Math.min(requested ?? default,
max)` (`dsh-timeout\src\index.ts:45-55`), takes `stdoutMaxBytes = request.stdoutMaxBytes ?? config.maxOutputBytes` (not clamped),
fills `workdir = request.workdir ?? config.cwd ?? process.cwd()` and `onExpiry = request.onExpiry ?? 'kill'`, then copies
`signal/stdin/env/dshEnv` and `sandboxPolicy` through. argv = `[pwshPath,'-NoLogo','-NoProfile','-NonInteractive','-Command',
ENCODING_PREAMBLE + command]`; `onExpiry:'kill'` fuses `deadline(spec.signal, spec.timeoutMs, 'BASH_TIMEOUT')`, so `timedOut` is the
first-cause timeout and `aborted` the upstream abort.

## 7. Model-visible result

`dsh-tool-pwsh\src\index.ts:94-107` (verbatim) — the `output.schema` foreground value:

```ts
interface PwshForegroundResult {
  cwd: string
  kind: 'foreground'
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  aborted: boolean
  /** The reason the command was stopped from outside this call, such as a human kill of its job. */
  stopped?: string
  timeoutMs: number
  stdout: { text: string; truncated: boolean; spillPath?: string }
  stderr: { text: string; truncated: boolean; spillPath?: string }
  sandbox?: { mode: string; denied: boolean; enforcement?: string; runnerFailed?: boolean }
}
```

`canonicalPwshResult(result, cwd)` is a pure projection with `cwd = spec.workdir` (executor-resolved launch dir, unaffected by the
command's own `cd`). `output.schema.oneOf` adds `{kind:'background', jobId, cwd}` and `{kind:'promoted', cwd, jobId, timeoutMs,
output}` (`additionalProperties:false`); `presentationMeta = (_args, value) => ({cwd: value.cwd})`; background ack renders exactly
`started background job <id>`.

Render (`src\render.ts:48-86`): body = stdout (when `truncated`: `${text}\n[output truncated; full output: ${spillPath ?? '(unavailable)'}]`),
then `[stderr]\n<stderr tail>`, `(no output)` if empty; markers in order: `[sandbox: file access denied under <mode> mode]` (+ escalation
hint when advertised), `[timed out after <timeoutMs>ms]`, `[stopped: <reason>]`, `[killed by signal: <signal>]` **else** `[exit code: <n>]`
when nonzero (clean exit 0 emits none); promoted/job reads add `[still running after <timeoutMs>ms; moved to background job <jobId>]`,
`[some output was dropped from memory; full output: <paths|(unavailable)>]`, and the runner-failure notice.

Capping: per-stream in-memory caps (stdout = `spec.stdoutMaxBytes` → default `maxOutputBytes` 64 000 B; stderr always `maxOutputBytes`);
overflow keeps the **tail** and sets `truncated`; the complete stream spills to a temp file capped by `maxSpillBytes` (64 MiB), exposed as
`spillPath` while intact; background reads report `lossy` + spill paths.

## 8. Declared services and registration

`dsh-tool-pwsh\src\index.ts:52-53`: `export const name = 'tool-pwsh'`;
`export const inject = ['tools', 'shell', 'systemPrompt', 'shellEnv', 'workingDirectory']` — no `using` declaration.
`apply(ctx, config)` registers: (1) `ctx.systemPrompt.section({name:'tool:pwsh', order: ctx.systemPrompt.getSectionOrder('TOOL_PWSH'),
text:'…'})`; (2) `ctx.tools.register(defineTool({...}))` — foreground-only, replaced while `ctx.jobs` is composed via
`ctx.inject(['jobs'], jobCtx => ...)` and restored on unload via `jobCtx.effect(...)`; (3) optional services via
`ctx.get('sandboxPolicy')`, `ctx.get('jobs')`, `ctx.get('approval')`. Only `inject` gates activation.

## 9. Constants

| Constant | Value | Source |
|---|---|---|
| Default foreground timeout / cap | `120_000` ms / `600_000` ms | `dsh-pwsh-local\src\index.ts:128-129` |
| Caps: in-memory / spill / grace | `64_000` B / `67_108_864` B (64 MiB) / `3_000` ms | `:52,55,130-132` |
| Max schedulable timer | `MAX_TIMER_DELAY_MS = 2_147_483_647` ms | `dsh-timeout\src\index.ts:25` |
| Default mode / fallback root | `'read-only'` / `process.cwd()` | `dsh-sandbox-policy\src\index.ts:138,164` |
| Timeout cap formula | `min(requested ?? default, max)` | `dsh-timeout\src\index.ts:45-55` |

The tool plugin contributes none of these; they belong to the mounted executor and policy service.

## 10. Plain-JS usage recipe

Minimal host plugin; no imports needed (all reached through `ctx`). `exec` is a `ToolExecution`, which supplies the Session
(`exec.agent.session`), the `DSH_*` snapshot, and cancellation.

```js
// src/dev-exec.js — plain ESM Cordis Host plugin.
export const name = 'dev-policy-exec'
export const inject = ['shell', 'shellEnv']          // required for activation

/** Resolve + execute one command; return the mapped foreground result. */
export async function runOnce(ctx, { command, exec, workdir, timeoutMs, env }) {
  // 1. Standing policy from the calling Session ({} = agentless/sessionless fallback).
  const sandboxPolicy = ctx.get('sandboxPolicy')
    ?.resolve(exec?.agent === undefined ? {} : { session: exec.agent.session })

  // 2. Request: ordinary env, managed dshEnv, caller signal.
  const request = {
    command,
    ...(workdir !== undefined ? { workdir } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(exec !== undefined ? { dshEnv: ctx.shellEnv.collect(exec), signal: exec.signal } : {}),
    ...(sandboxPolicy !== undefined ? { sandboxPolicy } : {}),
  }

  // 3. Resolve (fills workdir/timeoutMs/onExpiry/stdoutMaxBytes), then execute.
  const spec = ctx.shell.resolve(request)
  const process = await ctx.shell.execute(spec)
  const result = await process.result()              // rejects only for infrastructure failures

  // 4. Map exactly the seam's fields.
  return {
    cwd: spec.workdir,
    exitCode: result.exitCode,                       // number | null
    signal: result.signal,                           // NodeJS.Signals | null
    timedOut: result.timedOut,
    aborted: result.aborted,
    timeoutMs: result.timeoutMs,
    stdout: result.stdout,                           // { text (tail), truncated, spillPath? }
    stderr: result.stderr,
    sandbox: result.sandbox,                         // { mode, denied, enforcement?, runnerFailed? } | undefined
  }
}

export function apply(ctx, config = {}) {
  ctx.inject(['shell', 'shellEnv'], (scope) => {
    if (scope.shell.sandboxMode === undefined) return        // plugin policy: run only where the host confines
    if (typeof config.probeCommand !== 'string') return
    runOnce(scope, { command: config.probeCommand, timeoutMs: config.timeoutMs })
      .then((mapped) => scope.logger.info(`exit=${mapped.exitCode} sandbox=${mapped.sandbox?.mode ?? '(none)'}`),
      (error) => scope.logger.warn(`dev-exec: failed: ${error instanceof Error ? error.message : String(error)}`))
  })
}
```

Verified notes: `ctx.get(name)` is the optional-service read the pwsh tool uses; `scope.inject`, `scope.effect`, `scope.logger` are used
by shipped plugins; `ctx.shell.sandboxMode` is the executor's declared default mode (`undefined` = no confinement). Without a
`ToolExecution`, skip `dshEnv`/`signal` (policy then resolves sessionless). `UNVERIFIED:` whether every third-party env contributor
tolerates a duck-typed object instead of a real `ToolExecution` (the registry's built-ins only read `execution.agent`).

## 11. Unverified / gaps

- `UNVERIFIED:` exact spill-file naming, location, and lifetime (`dsh-subprocess-local` internals not read); only the
  `spillPath`/`stdoutSpillPath`/`stderrSpillPath` contract is verified.
- `UNVERIFIED:` which `SandboxEnforcement` value (`full` vs `partial`) this Windows host's ACL runner reports.
- `UNVERIFIED:` `ToolRegistrationOptions`/`defineTool` details beyond the fields `dsh-tool-pwsh` uses — read `dsh-tools\src\contracts.ts`.
- `UNVERIFIED:` the approval service surface beyond `ctx.approval.request({agent, toolName, callId, reason, displayReason?, signal?})`.
- `UNVERIFIED:` whether `ctx.shellEnv.collect()` accepts a hand-built object outside a real tool execution (see §10).
