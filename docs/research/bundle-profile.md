# DSH bundle packaging contract + desktop capability composition

Installed target: `@deepseek-ai/dsh` **0.2.2-rc.5** inside its ASAR, plus the live `desktop` profile.
Read-only investigation. Path shorthands:

```
BASE    = C:\Users\admin\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai
PROFILE = C:\Users\admin\.dsh\profiles\desktop
SKILL   = %BASE%\dsh-agent-preset\skills\dsh-doc\references
```

Method: `read` on exact ASAR paths; the bundled Electron binary as Node (`ELECTRON_RUN_AS_NODE=1`) for walks,
greps and an in-process read-only recomposition of the live profile using the installation's own
`@deepseek-ai/dsh-app-boot` composer; live Host inspection via `cordis_inspect_query`. Every quotation is
copied from a file read in this session.

---

# A. Bundle packaging contract

## A.1 `package.json` fields a bundle is judged on

Sources: `BASE\dsh-plugin-manager\{README.md,src\index.ts,src\operations.ts,src\install-spec.ts}`,
`BASE\dsh-app-boot\src\{profile.ts,package-meta.ts,plugin-compatibility.ts}`,
`BASE\dsh-package-manifest\src\types.ts`.

The shared author-field declaration is narrow and lists **no** `type`, `exports`, `files`, `scripts`
(`dsh-package-manifest\src\types.ts:8-29`):

```ts
export interface DshPackageManifest {
  name: string
  version: string
  description?: string
  icon?: string            // "SVG, PNG, JPEG, or WebP file relative to this manifest's directory, at most 256 KiB and contained there after realpath resolution."
  private?: boolean        // "Prevent npm publication, for example for local profile projects."
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  engines?: DshEnginesManifest
  dsh?: DshManifest
}
```

```ts
export interface DshBundleManifest {
  platforms?: string[]      // "Supported Node Host platform names; omission allows every operating system."
  patch: string | string[]  // "One patch file path, or an ordered list applied in sequence, each relative to the declaring package root."
  listedByDefault?: boolean // "Show the bundle in GUI lists before the profile enables or installs it; omission means true."
}
```

| Field | Read? | Where | Required / consequence |
|---|---|---|---|
| `dsh.bundle.patch` | yes | `operations.ts:81-85`; `profile.ts:54-71, 694-702`; `index.ts:1085` | **REQUIRED.** No `dsh.bundle` → `not-bundle`: `bundleManifest` answers `undefined`; startup records `"profile bundle ... declares no dsh.bundle in its package.json"`. The named files must exist and parse (`loadOverlayPatches` throws otherwise). |
| `dsh.bundle.platforms` | yes | `profile.ts:697`, `index.ts:1277`, `bundle-platform.ts` | Mismatch → `unsupported-platform`; the package installs but cannot be enabled. |
| `dsh.bundle.listedByDefault` | yes | `index.ts:563-570` | Must be boolean, else diagnostic `'dsh.bundle.listedByDefault must be a boolean'`. Display only. |
| `name` | yes | `index.ts:149-155` (`stringField`), `operations.ts:510-520` | Identity. Post-install, `node_modules/<dep>` must report the expected `name@version`, else `unexpected-package` and the run is undone. |
| `version` | yes | `index.ts:1089` (`version = manifest.version`), `index.ts:194` | Identity; semver required for `update: 'registry'|'git'`; must equal the expected version post-install. |
| `engines.dsh` | yes | `plugin-compatibility.ts:55-61` | Unmet → `incompatible-version` (refused before pnpm for a path/registry spec) unless an exact `name@version`→runtime exemption exists. An own `engines.dsh` decides **alone**; peers are then ignored. |
| `peerDependencies` | conditionally | `plugin-compatibility.ts:62-74` | Checked only when `engines.dsh` is absent, and only `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` keys. `workspace:^|~|*` mean the current runtime. |
| `description` | yes | `index.ts:151`; `package-meta.ts:183-184` | Display fallback only. |
| `icon` | yes | `package-meta.ts:22-55` | Display only; top-level `icon` beats the `./icon` export. A bad icon keeps the text and adds a diagnostic. |
| `private` | **no reader found** | — | No effect on install/activation (the profile project itself declares `"private": true`). |
| `files` | **no DSH reader** | — | npm packaging only; **does not filter a linked directory** (A.2). |
| `scripts` | **no DSH reader** | — | DSH never builds a bundle; only pnpm can run scripts, gated by `allowBuilds` (A.2). |
| `type`, `main`, `exports` | not read by the manager | Node ESM resolution | Govern how the **Loader** imports the row's `name`. `exports` additionally gates `<pkg>/package.json`, `<pkg>/locale/*.json`, `<pkg>/icon` (A.5). |
| `dsh.manifestVersion` | declared (`types.ts:33-34`), not validated | — | Ignore. |

Extra rejection path: after a successful pnpm run the manager also evaluates `engines.dsh`/peers of **every
bare package named by the bundle's inserted rows** (`operations.ts:264-287` `bundleComponentManifests`).

## A.2 Installing a local directory

A local spec must be absolute; `file:`/`link:` prefixes are accepted (`install-spec.ts:70-77`):

```ts
const path = spec.replace(/^(?:file|link):/, '')
if (path !== spec || isAbsolute(path)) {
  if (!isAbsolute(path)) throw invalid(spec, 'a local path must be absolute')
  return TARBALL_SPEC.test(path) ? { kind: 'tarball', spec, path } : { kind: 'path', spec, path }
}
```

Installation is **`pnpm add`**, run in the profile directory — the manager neither copies nor links itself
(`index.ts:1038-1041`):

```ts
run = await this.runPnpm(
  ['add', installSpec, ...options?.saveExact === true ? ['--save-exact'] : [], ...registryArguments(registry)],
  control.abort.signal, requestId, options?.expected,
)
```

Consequences:

- A local directory becomes an ordinary profile dependency recorded as a local spec (`README.md:46`: a
  "`file:` or `link:` path made absolute against the profile or the home directory for `~`"),
  re-absolutized by `dependencySpec` (`install-spec.ts:147-158`).
- DSH documents the result as a **link to the checkout, not a copy** (`SKILL\host-plugin.md:36`):
  > "Local directory installation links the checkout instead, so check the files directly; `files` does not filter a linked directory."
  and (`README.md:52`): "Linked packages use that checkout's dependencies and peers; rebuilding and
  restarting remain necessary after code changes."
  So **no `files` allow-list is applied** to a linked bundle; `files` matters only for a packed tarball or
  registry copy.
- **No build/install script is run by DSH for a Host-only bundle** — none is needed
  (`SKILL\host-plugin.md:7`). pnpm's dependency build scripts are blocked unless approved; a failed run
  reports the pending keys and the manager can record approval (`README.md:72`; `ChangeResult.pendingBuilds`
  / `approvedBuilds`, `types.ts:189-192`), and `approvedBuilds` is only passed after the user approves them.
- Verbatim post-install validation that can undo the run (`operations.ts:500-520`):

```ts
for (const [name, spec] of Object.entries(directDependencies(after))) {
  const packageDir = join(dir, 'node_modules', name)
  const installed = optionalFile(join(packageDir, 'package.json'))
  if (installed === undefined) continue
  const installedAs = `${name}@${String(manifest.version)}`
  const wanted = expected === undefined ? undefined : `${expected.name}@${expected.version}`
  if (name === expected?.name) {
    seen = true
    if (installedAs !== wanted) fail('unexpected-package', `${installedAs} is installed where ${String(wanted)} was expected`)
    else if (manifest.dsh?.bundle === undefined) fail('not-bundle', `${installedAs} declares no bundle`)
    else for (const file of bundlePatchPaths(packageDir, manifest.dsh.bundle)) loadOverlayPatches('dsh', file)
  }
```

- With HMR, installing over an already-installed package is refused (`index.ts:981-985`,
  `ManagementFailure('already-installed')`); a local directory is matched by the `name` in its own manifest
  (`index.ts:263-280`). Remove, then reinstall.
- A failed/cancelled run restores only `package.json` and `pnpm-lock.yaml` (`RESTORED_FILES`, `index.ts:98`).

## A.3 Patch discovery, merge, ids, conflicts

One discovery point, the manifest (`app-boot\src\profile.ts:54-71`):

```ts
export function bundlePatchFiles(bundle: DshBundleManifest): string[] {
  const declared = typeof bundle.patch === 'string' ? [bundle.patch] : bundle.patch
  if (!Array.isArray(declared) || !declared.every(file => typeof file === 'string'))
    throw new Error('dsh.bundle.patch must be a file path or a list of file paths')
  return declared
}
export function bundlePatchPaths(packageDir: string, bundle: DshBundleManifest): string[] {
  return bundlePatchFiles(bundle).map(file => join(packageDir, file))
}
```

Files are read from disk by path join — **the patch file needs no `exports` entry**. An array applies in
declared order; `dsh-web-app` uses this to append its preset files (`BASE\dsh-web-app\package.json:49-59`):

```json
"dsh": { "bundle": { "patch": [
  "./cordis.patch.yml", "./presets/standard.patch.yml", "./presets/ptc.patch.yml",
  "./presets/minimal.patch.yml", "./presets/cordis.patch.yml" ] } }
```

Whole-profile layer order (`app-boot\src\profile-context.ts:74-84`; comment in `PROFILE\cordis.yml:1-4`):

```ts
const patches = structuredClone([
  ...readBundlePatches(binName, context, initialProfile),
  ...(initialProfile?.patches ?? loadOptionalPatches(binName, context.patchPath) ?? []),
  ...(loadOptionalPatches(binName, join(context.home, PROFILE_PATCH_FILENAME)) ?? []),
  ...context.overlays,
])
```

= bundle layers (`dsh.profile.bundles` order) → profile `cordis.patch.yml` → `$DSH_HOME\cordis.patch.yml`
(absent on this machine) → `--patch` overlays → generated telemetry patch.

Merge is one flat patch list over the empty root: `applyPatches([], flattenedPatches, warn)`
(`profile.ts:755-762`; implementation `cordis-plugin-include\src\patch.ts:47-109`, excerpt):

```ts
for (const patch of patches) {
  const { id, insert, name, ...overrides } = patch
  if (insert) {
    const clone = structuredClone(insert)
    if (id) {
      const target = entryMap.get(id)
      if (!target) { warn('patch insert: entry %C not found', id); continue }
      if (!target.group) { warn('patch insert: entry %C is not a group', id); continue }
      target.config.push(...clone)
    } else { data.push(...clone) }
    buildMap(clone); continue
  }
  if (!id) { warn('patch: id is required for non-insert patches'); continue }
  const target = entryMap.get(id)
  if (!target) { warn('patch: entry %C not found', id); continue }
  if (name && name !== target.name) { warn('patch: name mismatch for %C ...skipping', ...); continue }
  for (const [key, value] of Object.entries(overrides)) { if (key === 'id') continue; target[key] = value }
}
```

Consequences:

- **Last write wins per field**; `config` is replaced **wholesale**, never deep-merged — which is why shipped
  patches restate complete configs (`BASE\dsh-base\cordis.patch.yml:6-8`).
- An override naming only `{id, disabled}` toggles a built-in row (`BASE\dsh-web-app\cordis.patch.yml:514-521`).
- **Row ids must be unique within the composed tree** to be addressable. Duplicates are *not rejected*:
  `entryMap.set(entry.id, entry)` silently shadows the earlier row (`patch.ts:51-59`), and the loader reuses
  one `Entry` per id (`cordis-plugin-loader\src\config\group.ts:20-29`, `this.tree.store[id] ??= new Entry(...)`).
- **Conflict with the profile patch: the profile wins** (applied after every bundle layer). The manager's
  toggle writer records only departures and deletes redundant `{id, disabled}` overrides (`src\patch.ts:16-78`).
- Enabling a bundle appends it to `dsh.profile.bundles`, "which can change configuration precedence"
  (`README.md:40`).
- A target row that matches nothing is a warning and skipped; a malformed patch *file* fails loud
  (`app-boot\src\index.ts:591-609`: top-level array of mappings, else throw).

## A.4 Live (HMR) or restart?

`hmr` is a base-bundle row, active whenever a profile context exists (`BASE\dsh-base\cordis.patch.yml:27-32`):

```yaml
    # Profile configuration reloads by default; module roots are opt-in.
    - id: hmr
      name: '@deepseek-ai/dsh-hmr'
      disabled: !!js "!ctx.get('profileContext')"
      config:
        root: []
```

The manager reads that service at operation time (`index.ts:1349-1359`):

```ts
const hmr = this.ownerContext.get('hmr')
if (hmr === undefined) { composeEntries([readProfilePatches('dsh', this.profile)]); return { warnings: [] } }
const { warnings, pending, restartReason } = await hmr.reconcileProfile(requiredIds)
const restart = restartReason ?? pending[0]?.reason
return restart === undefined ? { warnings } : { warnings, restartReason: restart }
```

Result fields (`types.ts:46-52`, `:171-176`; default in `index.ts:1380-1381`):

```ts
export interface ChangeResult {
  changed: boolean
  application: 'applied' | 'restart-required' | 'overridden' | 'failed' | 'cancelled'
  restartReason?: RestartReason
  stage: 'install' | 'enable' | 'remove'
  ...
}
export type RestartReason = 'no-hmr' | 'package-moved' | 'host-module' | 'unmanaged-plugin' | 'module-comparison'
```

```ts
const result: ChangeResult = { ...request, changed: false,
  ...this.ownerContext.get('hmr') !== undefined ? { application: 'applied' } : { application: 'restart-required', restartReason: 'no-hmr' } }
```

In this profile `hmr` is mounted and enabled (live entry `include:hmr`, `status: "schema"`), so a newly
installed bundle activates through HMR (`application: 'applied'`) while **replacing an installed package
needs a restart** to load a fresh JS module generation (`README.md:177`; `SKILL\host-plugin.md:75`). Inserted
rows are picked up live by the same recomposition.

## A.5 Display: locale, icon, exports, detail document

Locale JSON — one file per language under `locale/`, `meta` object (`SKILL\host-plugin.md:42`; read by
`package-meta.ts:124-145` and `dsh-plugin-detail\src\document.ts:42-64`):

```json
{ "meta": { "title": "My decoration", "description": "Draws a badge under the composer.", "detail": "docs/DETAIL.md" } }
```

- `meta.title` / `meta.description` must be non-empty strings when present (`package-meta.ts:104-108`);
  missing title falls back to manifest `name`, missing description to manifest `description`
  (`package-meta.ts:147-156`).
- Locale filenames must be language ids and must live in the same directory as the resolved
  `locale/en.json` (`package-meta.ts:124-145`).
- `meta.detail` rules (`document.ts:31-40`): `/`-separated, relative to the package root, must end
  `.md`/`.markdown`, no absolute path/URL, no `\`, no empty/`.`/`..` segments.
- A declared detail file that does not exist is an **error**, not a README fallback
  (`document.ts:99-111`). The README is used only when no locale in the chain declares `meta.detail`.
- Language chain: language → each shorter prefix → `en` (`document.ts:16-22, 42-65`).
- Size limits: `pluginManager.detailMaxBytes` default **1048576** (locale file and document),
  `detailImageMaxBytes` default **5242880** (`README.md:100-101`); images served: PNG, JPEG, GIF, WebP,
  AVIF, SVG (`document.ts:113-117`).

Icon (`package-meta.ts:16-20`):

```ts
const MAX_ICON_BYTES = 256 * 1024
const ICON_MEDIA_TYPES = new Map([
  ['.svg', 'image/svg+xml'], ['.png', 'image/png'], ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'] ])
```

Top-level `icon` (relative, inside the manifest dir) wins over `./icon`; the exported path must stay inside
the owning package after realpath; must be a regular file ≤ 262144 bytes; returned as a base64 `data:` URL.

`exports` subpaths resolved for metadata, in order (`package-meta.ts:175-199`):

```ts
const englishPath = optionalResourcePath(`${specifier}/locale/en.json`, parentURL)
const manifestPath = packageName === specifier ? optionalResourcePath(`${specifier}/package.json`, parentURL) : undefined
```

Example shape (`SKILL\host-plugin.md:46-49`):

```json
{
  "exports": { "./locale/*.json": "./locale/*.json", "./icon": "./icon.svg" },
  "files": ["index.js", "cordis.patch.yml", "locale/*.json", "docs", "icon.svg"]
}
```

Practical minimum for a package-root (`"."`) bundle: `"."`, `"./package.json"`, `"./locale/*.json"`,
`"./icon"` (exactly `dsh-base`'s set plus `./cordis.patch.yml`, `BASE\dsh-base\package.json:16-24`).

---

# B. How capability rows are composed

## B.1 The rows that provide each capability

All from `BASE\dsh-base\cordis.patch.yml` unless noted.

| Capability | Row id | `name` | Lines |
|---|---|---|---|
| `ctx.tools` | `tools` | `@deepseek-ai/dsh-tools` | 516-517 |
| native tool executor | `tool-executor-native` | `@deepseek-ai/dsh-tool-executor-native` | 519-520 (`tool-executor-ptc` `disabled: true`, 522-524) |
| `ctx.shell` | `pwsh-sandbox` (win32) / `bash-sandbox` (posix) | `@deepseek-ai/dsh-pwsh-sandbox` / `@deepseek-ai/dsh-bash-sandbox` | 249-257 |
| `ctx.shellEnv` | `shell-env` | `@deepseek-ai/dsh-shell-env` | 278-279 |
| `ctx.sandboxPolicy` | `sandbox-policy` | `@deepseek-ai/dsh-sandbox-policy` | 243-247 |
| `ctx.sandbox` | `sandbox` | `@deepseek-ai/dsh-sandbox-local` | 240-241 |
| `ctx.approval` | `approval` | `@deepseek-ai/dsh-user-approval` | 259-262 |
| `ctx.systemPrompt` | `system-prompt` | `@deepseek-ai/dsh-system-prompt` | 528-531 |
| `ctx.workingDirectory` | `working-directory` | `@deepseek-ai/dsh-working-directory` | 166-167 |
| `ctx.fs` | `fs-sandbox` | `@deepseek-ai/dsh-fs-sandbox` | 542-543 |
| `ctx.agents` | `agent` | `@deepseek-ai/dsh-agent` | 82-83 |
| `ctx.agentLoop` | `agent-loop` | `@deepseek-ai/dsh-agent-loop` | 535-538 (`agents: []`) |
| model-facing `pwsh` tool (host) | `tool-pwsh` | `@deepseek-ai/dsh-tool-pwsh` | 285-287 |
| model-facing `bash` tool (host) | `tool-bash` | `@deepseek-ai/dsh-tool-bash` | 281-283 |
| permission presets | `permission` | `@deepseek-ai/dsh-permission-presets` | 264-276 |

`ctx.shell` has no row of its own: `@deepseek-ai/dsh-shell` is the **seam definition** (it declares
`shell: ShellExecutor` and exports the class), and the installed executor registers under that key —
`BASE\dsh-pwsh-sandbox\src\index.ts` module doc (~44-46) and line 52:

```
 * Registers as `ctx.shell` in place of the local pwsh executor and requires a
 * `ctx.sandbox` provider plus `ctx.sandboxPolicy`; ...
export class SandboxPwshExecutor extends PwshLocalExecutor {
```

plus `BASE\dsh-bash-sandbox\src\index.ts:45-46`:

```ts
export class SandboxBashExecutor extends LocalBashExecutor {
  static override inject = ['subprocess', 'sandbox', 'sandboxPolicy']
```

The installed capability map states the same (`BASE\dsh\docs\capability-seams.md:739-747`):

```
| `ctx.shell` | `seam` | [`shell`](...) | [`bash-local`], [`bash-sandbox`], [`pwsh-local`] | [`tool-bash`], [`tool-pwsh`] | ...
| `ctx.sandbox` | `seam` | [`sandbox`] | [`sandbox-local`], [`sandbox-ssh`] | [`bash-sandbox`], [`terminal-bash`], [`api-terminal-controller`] | ...
| `ctx.sandboxPolicy` | `core` | [`sandbox-policy`] | - | [`bash-sandbox`], [`fs-sandbox`], [`terminal-bash`], [`terminal-panel`] | ...
| `ctx.approval` | `seam` | [`user-approval`] | - | [`tools`], [`tool-bash`], [`acp`] | ...
| `ctx.fs` | `seam` | [`fs`] | [`fs-local`], [`fs-sandbox`], [`fs-ssh`] | [`tool-fs`] | [`fs-observation-policy`]
```

Concrete sandbox provider: **local**. `@deepseek-ai/dsh-sandbox-windows-acl` is a *library* the local provider
imports, not a row (`BASE\dsh-sandbox-local\src\index.ts` head: "Windows the ACL restricted-token runner" +
`import { AclWriteGrant, ... } from '@deepseek-ai/dsh-sandbox-windows-acl'`).

## B.2 What is enabled in `desktop` (verified)

`PROFILE\package.json`:

```json
"dsh": { "profile": { "bundles": [
  "@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-context", "dsh-pet" ] } },
"dependencies": { "dsh-context": "0.87.2", "dsh-pet": "^0.4.9" }
```

`dsh-base`/`dsh-web-app` are not profile dependencies; resolution prefers the installation
(`app-boot\src\profile.ts:640-644`: "The installation-first order is the contract that
`@deepseek-ai/dsh-base` (and every other in-box bundle) always comes from the same installation as the
running dsh, never from a profile-local copy."). `dsh-context` and `dsh-pet` are third-party bundles with one
insert each (`PROFILE\node_modules\<pkg>\cordis.patch.yml`).

The official dump is **not available** — the CLI refuses this profile (`dsh\src\args.ts:83-88`):

```
$ ELECTRON_RUN_AS_NODE=1 "<DSH_INSTALL_DIR>\lib\bin.js" --profile desktop --dump-config
exit 1
error: profile "desktop" is managed exclusively by the Electron application
```

So I recomposed the live profile read-only with the same app-boot code path `--dump-config` uses
(`readProfileManifest` + `resolveBundleDir` + `bundlePatchPaths` + `loadOverlayPatches` + `composeEntries`):

```
profile bundles: ["@deepseek-ai/dsh-base","@deepseek-ai/dsh-web-app","dsh-context","dsh-pet"]
layer @deepseek-ai/dsh-base    0.2.2-rc.5 :: cordis.patch.yml (1 patches)
layer @deepseek-ai/dsh-web-app 0.2.2-rc.5 :: cordis.patch.yml + standard.patch.yml + ptc.patch.yml + minimal.patch.yml + cordis.patch.yml (30 patches)
layer dsh-context  0.87.2 :: cordis.patch.yml (1 patches)
layer dsh-pet      0.4.9  :: cordis.patch.yml (1 patches)
TOTAL flattened rows: 204   warnings: []
```

Live cross-check (Host `Config` provider, first page — ids carry the root include prefix; `status` is a
Config-schema projection, not a mount flag):

```json
{ "id": "include", "patchId": "include", "name": "cordis:include", "status": "tree" }
{ "id": "include:tool-plugin-manager", "patchId": "tool-plugin-manager", "name": "@deepseek-ai/dsh-plugin-manager/tools", "status": "inactive" }
{ "id": "include:hmr", "patchId": "hmr", "name": "@deepseek-ai/dsh-hmr", "status": "schema" }
{ "id": "include:agent", "patchId": "agent", "name": "@deepseek-ai/dsh-agent", "status": "absent" }
```

(`total: 207` vs 204 composed + 1 root `include` = 205 → 2 live entries come from a layer not readable in the
profile files; see "Unverified".)

Live `Service` catalog confirms all requested services are mounted: `agents`, `approval`, `fs`, `sandbox`,
`sandboxPolicy`, `shell`, `shellEnv`, `systemPrompt`, `tools`, `workingDirectory` (plus `jobs`, `subprocess`,
`terminals`, `agentLoop`, `skills`, `llm`).

Enabled/disabled in the composed desktop tree:

| Row(s) | Status | Evidence |
|---|---|---|
| `tools`, `tool-executor-native`, `sandbox`, `sandbox-policy`, `approval`, `permission`, `shell-env`, `system-prompt`, `working-directory`, `fs-sandbox`, `agent`, `agent-loop` | enabled | no overriding `disabled` |
| `pwsh-sandbox` | enabled on Windows (`disabled: !!js process.platform !== 'win32'`) | base 255-257 |
| `bash-sandbox` | **disabled** on Windows (`!!js process.platform === 'win32'`) | base 249-253 |
| `tool-bash`, `tool-pwsh` (host rows) | **`disabled: true`** | web-app 517-521 |
| `tool-jobs`, `tool-fs`, `tool-fs-search`, `tool-skill`, `skill-filesystem`, `tool-web`, `tool-todo`, … (host) | **`disabled: true`** — moved behind agent presets | web-app 533-611 |
| `agent-preset-registry` | enabled, `config: { default: standard }` | web-app 616-620 |
| `hmr` | enabled (`!ctx.get('profileContext')` is false in a profile) | base 27-32 + live `schema` |

## B.3 The patch YAML dialect actually used

Nesting rules: a patch file is a **top-level YAML array of mappings**. Each mapping is either
`{ insert: [rows] }` (with optional `id` targeting an existing `group: true` row — appended to that group's
`config` list) or `{ id, [name], ...fields }` overriding that row. Row fields seen in shipped files: `id`,
`name`, `config`, `disabled`, `group`, `inject`, `isolate` (the dialect also accepts `intercept`,
`cordis-plugin-include\src\patch.ts:5-16`). Nesting is the `config` array of a `name: cordis:group` +
`group: true` row.

1. Root insert (`BASE\dsh-base\cordis.patch.yml:15-18`):

```yaml
- insert:
    - id: tool-plugin-manager
      name: '@deepseek-ai/dsh-plugin-manager/tools'
      disabled: true
```

2. Id-targeted override restating a whole `config` (`BASE\dsh-web-app\cordis.patch.yml:17-20`):

```yaml
- id: system-prompt
  config:
    personaPrefix: >-
      You are a coding agent powered by the {{model}} model.
```

3. Id-targeted override that only toggles — no `name` (`BASE\dsh-web-app\cordis.patch.yml:517-521`):

```yaml
- id: tool-bash
  disabled: true

- id: tool-pwsh
  disabled: true
```

4. Literal disable of a base row (`BASE\dsh-base\cordis.patch.yml:292-294`):

```yaml
    - id: fs-observation-policy
      name: '@deepseek-ai/dsh-fs-observation-policy'
      disabled: true
```

5. Nested group with its own isolated realm (`BASE\dsh-web-app\presets\minimal.patch.yml:34-43`):

```yaml
          - id: persistent-shell
            name: cordis:group
            group: true
            isolate:
              terminals: true
            config:
              - id: pty
                name: '@deepseek-ai/dsh-terminal'
              - id: terminal-bash
                name: '@deepseek-ai/dsh-terminal-bash'
                disabled: !!js process.platform === 'win32'
```

6. `!!js` in `disabled` and inside `config` (evaluated against the row's own context;
   `BASE\dsh-base\cordis.patch.yml:246-247, 257`):

```yaml
      disabled: !!js process.platform !== 'win32'
      config:
        mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'
        workspaceRoot: !!js process.cwd()
```

   and `BASE\dsh-web-app\presets\standard.patch.yml:40-44` (`baseUrl` is a Loader binding):

```yaml
          - id: skill-filesystem
            name: '@deepseek-ai/dsh-skill-filesystem'
            config:
              customSkillDirs:
                - !!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('@deepseek-ai/dsh-agent-preset/package.json')), 'skills')
```

7. `cordis:include` — supported by the dialect to load a literal YAML/JSON entry list from `config.path`
   (`SKILL\composition-reference.md:15`); **no shipped bundle patch in this installation uses it** (grep of
   all 30 patch files). The profile root itself is one include: `cordis.yml` is `[]`, and every live entry id
   is prefixed `include:`.

Parser rules: an array of mappings is required, else throw (`app-boot\src\index.ts:591-609`); an inserted
row whose `name` is a relative or absolute path is rewritten to a `file:` URL anchored beside the patch file
(`index.ts:566-577`).

## B.4 Can a row declare `Config`, how does a patch supply it?

Yes. A plugin exports a schemastery `Config` and/or a Service class with `static Config`; the row's `config`
is validated at activation (`SKILL\host-plugin.md:62-65`):

> "`export function apply(ctx, config) {}` with optional `export const inject = ['tools']` and
> `export const Config`." … "A plugin that declares `Config` validates the row's `config` at activation".

Example (`BASE\dsh-sandbox-policy\src\index.ts:137-143`):

```ts
  static Config: z<Config> = z.object({
    mode: z.union(['read-only', 'workspace-write', 'danger-full-access'] as const).default('read-only'),
    // No schema default: process.cwd() is resolved in the constructor …
    workspaceRoot: z.string(),
    additionalWritableRoots: z.array(z.string()).default([]),
  })
```

A patch supplies `config` on the row; overrides replace the whole object (A.3). A bundle can therefore
configure a **built-in** row by id (that is how `dsh-base` configures `sandbox-policy`) without shipping a
plugin package. Rows also take `inject`, e.g. `inject: [credentials]` (`base:155`) and
`inject: [webStartup]` (`web-app:203`).

---

# C. Live capability survey for this `desktop` profile

## C.1 Sandboxed PowerShell tool

Two rows share the id `tool-pwsh`:

- Host plane: `id: tool-pwsh`, `name: @deepseek-ai/dsh-tool-pwsh`, **`disabled: true`**
  (`BASE\dsh-web-app\cordis.patch.yml:520-521`; comment at 497-506 explains the agent plane moved behind
  presets).
- Agent plane: the **default preset `standard`** inserts it per agent
  (`BASE\dsh-web-app\presets\standard.patch.yml:21-26`):

```yaml
          - id: tool-bash
            name: '@deepseek-ai/dsh-tool-bash'
            disabled: !!js process.platform === 'win32'
          - id: tool-pwsh
            name: '@deepseek-ai/dsh-tool-pwsh'
            disabled: !!js process.platform !== 'win32'
```

So a sandboxed PowerShell tool **is** present and enabled on Windows, executed through `ctx.shell` = the
`pwsh-sandbox` row. Neither composed row carries `config`, so schema defaults apply:

- tool row (`BASE\dsh-tool-pwsh\src\index.ts:75-79`):

```ts
export const Config: z<Config> = z.object({
  enableRunInBackground: z.boolean().default(true),
  promoteOnTimeout: z.boolean().default(true),
})
```

- executor, `Config = LocalConfig` (`BASE\dsh-pwsh-local\src\index.ts:126-134`):

```ts
  static Config = z.object({
    cwd: z.string().volatile(),
    timeoutMs: z.number().default(120_000).volatile(),
    maxTimeoutMs: z.number().default(600_000).volatile(),
    maxOutputBytes: z.number().default(64_000).volatile(),
    maxSpillBytes: z.number().default(DEFAULT_MAX_SPILL_BYTES).volatile(),
    graceMs: z.number().default(DEFAULT_GRACE_MS).volatile(),
    pwshPath: z.string().volatile(),
  })
```

  → **timeout 120 s default / 600 s cap, 64 000 output bytes**, spill/grace at package defaults.
  `pwsh-sandbox` row (`BASE\dsh-base\cordis.patch.yml:255-257`):

```yaml
    - id: pwsh-sandbox
      name: '@deepseek-ai/dsh-pwsh-sandbox'
      disabled: !!js process.platform !== 'win32'
```

  no `config`. The POSIX twin sets `timeoutMs: 60000` explicitly (base 249-253) but is disabled here.
- Tool arguments: `command`, `description`, `timeoutMs`, `workdir`, optional `run_in_background`, and —
  only when an escalation target exists — `sandbox_permissions` + `justification`
  (`BASE\dsh-tool-pwsh\src\index.ts:419-433`).

## C.2 `ctx.sandboxPolicy`

Mounted (live catalog `sandboxPolicy`; composed row `sandbox-policy` enabled). Configured default
(`BASE\dsh-base\cordis.patch.yml:243-247`):

```yaml
    - id: sandbox-policy
      name: '@deepseek-ai/dsh-sandbox-policy'
      config:
        mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'
        workspaceRoot: !!js process.cwd()
```

- Deployment default mode = `DSH_PERMISSION_MODE` or **`workspace-write`**; the schema's own default is
  `read-only` (`sandbox-policy\src\index.ts:88-97`).
- `workspaceRoot` = Host `process.cwd()` is only a **fallback**: "Normal agent calls use their session cwd
  instead" (`:98-102`), and `resolve()` prefers `session.header.cwd` (`:222-230`). Effective per-call root for
  this session is the session workspace `E:\Tools\dsh-dev-policy` (session file policy: `workspace-write`).
- `additionalWritableRoots` default `[]`, absolute only; on Windows they apply to file tools only, not to
  sandboxed processes (`:63-70, 103-111`).
- One shared home: `bash-sandbox`, `fs-sandbox`, `terminal-bash`, `terminal-panel` all read it
  (`capability-seams.md:743`).

## C.3 `ctx.approval` and the answerer

Mounted: `approval` row = `@deepseek-ai/dsh-user-approval` (`BASE\dsh-base\cordis.patch.yml:259-262`):

```yaml
    - id: approval
      name: '@deepseek-ai/dsh-user-approval'
      config:
        policy: !!js "(process.env.DSH_PERMISSION_MODE ?? 'workspace-write') === 'danger-full-access' ? 'never' : 'ask'"
```

So policy = `ask` unless launched with `DSH_PERMISSION_MODE=danger-full-access`. The `permission` row pairs
mode+policy for the presets (`base:264-276`: `read-only`→ask, `workspace-write`→ask,
`danger-full-access`→never).

Dispatch: `ctx.approval.request()` runs the `approval/request` waterfall; answerers are listeners, and a
missing/throwing/non-conforming answerer becomes `unavailable` (fail-closed)
(`BASE\dsh\docs\subsystems\approval.md:5, 21, 86`). In this Web/desktop profile the answerer is the browser
client row `ui-approval` (`@deepseek-ai/dsh-client-ui-approval`, inserted at
`BASE\dsh-web-app\cordis.patch.yml:352-353`):

- `BASE\dsh-client-ui-approval\src\client\index.ts:107` — `ctx.remote.$on('approval/request', function (request, next) {`
- `BASE\dsh-api-remotes\src\remote-events.ts:29` — `{ event: 'approval/request', mode: 'waterfall' },`

No other answerer exists here: the ACP bridge registers one only for its own agents
(`BASE\dsh-acp\src\index.ts:158`) and is not in this profile.

## C.4 Persistent shell / bash alternatives

Default desktop composition (`standard` preset): **no persistent-shell rows and no bash tool**. The host
`tool-bash` row is disabled (web-app 517-518), and `bash-sandbox` is disabled on Windows (base 249-253). The
only shell execution entry for a default desktop session is the `pwsh` tool.

Persistent tools exist only in the **`minimal` preset**, in an isolated group
(`BASE\dsh-web-app\presets\minimal.patch.yml:34-52, 60-70`): group id `persistent-shell`
(`cordis:group`, `group: true`, `isolate: { terminals: true }`) containing `pty`
(`@deepseek-ai/dsh-terminal`), `terminal-bash` + `persistent-bash`
(`@deepseek-ai/dsh-tool-bash-persistent`, disabled on win32), `terminal-pwsh`
(`@deepseek-ai/dsh-terminal-bash`, `shellDialect: pwsh`), and `persistent-pwsh`
(`@deepseek-ai/dsh-tool-pwsh-persistent`, `timeoutMs: 300000`, disabled on non-win32). Preset registry
default is `standard` (`agent-preset-registry` → `config: { default: standard }`), so persistent shell is
**conditionally present**: a session switched to `minimal` gains `persistent-pwsh` (and `persistent-bash` on
POSIX) as a second execution entry that does **not** pass through `ctx.shell`.

Other non-`ctx.shell` execution surfaces to consider for policy: `tool-executor-native` (all model tool
calls), `tool-fs` read/write/edit over `ctx.fs` (same `sandboxPolicy`), `jobs` (background processes started
by `pwsh`), `subagent` / `tool-subagent` / `tool-subagent-fork` / `workflow-ptc` (children run in their own
sessions under the same services), and the live `terminals` / `terminalController` services backing the Web
sidebar terminal — whose user terminals explicitly run "independently of the Agent's sandbox mode and
approval policy" (`BASE\dsh-api-terminal-controller\README.md`).

---

# Verified facts my plugin can rely on

- Runtime `@deepseek-ai/dsh` **0.2.2-rc.5**; selected bundles resolve as `dsh-base` 0.2.2-rc.5,
  `dsh-web-app` 0.2.2-rc.5, `dsh-context` 0.87.2, `dsh-pet` 0.4.9.
- A bundle is exactly a package whose `package.json` has `dsh.bundle.patch` (string or ordered string array).
  Without it: `not-bundle` on install/list, and the bundle is skipped at startup.
- Patch files are read from disk by path join relative to the package root — no `exports` entry needed.
- Layer order: bundle layers (`dsh.profile.bundles` order) → `PROFILE\cordis.patch.yml` → home
  `$DSH_HOME\cordis.patch.yml` (absent here) → `--patch` overlays → generated telemetry patch, mounted over
  `PROFILE\cordis.yml` = `[]`.
- The profile patch layer wins over every bundle layer; `config` is replaced wholesale; an override may be
  only `{id, disabled}`; a `name` mismatch makes that patch a skipped warning, not a failure.
- Row ids must be unique de facto (the addressing key; live ids appear as `include:<id>`), but duplicates are
  silently shadowed, not rejected.
- `hmr` is mounted and enabled in this profile: a new bundle activates live (`application: 'applied'`), a
  package replacement reports `restart-required` with `restartReason`.
- Local directory installs are pnpm-installed and **linked**: `files` does not filter them, and DSH runs no
  build. A Host-only ESM bundle needs no dependencies, install script, or build tool.
- Post-install the manager requires `node_modules/<name>/package.json` to be the expected `name@version`, to
  declare `dsh.bundle`, and its patch files to load; else the run is undone.
- Metadata is read without evaluating plugin code from exported resources: `<pkg>/locale/en.json` (+ sibling
  `locale/*.json`), `<pkg>/package.json`, `<pkg>/icon`; icon ≤ 256 KiB SVG/PNG/JPEG/WebP; `meta.detail` is a
  package-relative `/`-separated `.md` path ≤ 1 MiB (`detailMaxBytes` 1048576); a declared but missing detail
  file is an error, not a README fallback.
- Live services in this profile: `ctx.tools`, `ctx.shell`, `ctx.shellEnv`, `ctx.sandbox`,
  `ctx.sandboxPolicy`, `ctx.approval`, `ctx.systemPrompt`, `ctx.workingDirectory`, `ctx.fs`, `ctx.agents`.
- `ctx.shell` here = `pwsh-sandbox` row (`@deepseek-ai/dsh-pwsh-sandbox`, enabled because platform is win32);
  `bash-sandbox` is disabled on win32. `ctx.sandbox` = `sandbox` row →
  `@deepseek-ai/dsh-sandbox-local`; the Windows ACL runner is its internal backend, not a row.
- `ctx.sandboxPolicy` default mode = `process.env.DSH_PERMISSION_MODE ?? 'workspace-write'`; `workspaceRoot`
  = `process.cwd()` only as fallback — the per-call root is the session cwd.
- `ctx.approval` policy = `ask` (unless `DSH_PERMISSION_MODE=danger-full-access`), answered by the browser via
  the `ui-approval` client row over the `approval/request` waterfall; fail-closed to `unavailable`.
- Host `tool-pwsh` / `tool-bash` rows are `disabled: true`; the model-facing `pwsh` tool comes from the
  session preset (`standard`, no row config → `enableRunInBackground: true`, `promoteOnTimeout: true`;
  executor defaults 120 s / 600 s cap / 64 000 output bytes).
- Persistent-shell tools are absent from the default desktop composition and exist only in the `minimal`
  preset's `persistent-shell` group (`persistent-pwsh`, `persistent-bash`, `pty`, `terminal-bash`,
  `terminal-pwsh`; `timeoutMs: 300000`).
- Any plugin row may declare `Config`; a patch supplies/overrides `config`, validated at activation and
  inspectable via the Host `Config` provider.

# Unverified / risky assumptions

- `--dump-config` for `desktop` is refused by the CLI ("profile "desktop" is managed exclusively by the
  Electron application"). The 204-row composition comes from re-running the installation's composer over the
  readable files — near-exact, not official.
- Live inventory reports **207** entries vs 204 composed rows + root `include` = 205. The 2 extra entries come
  from a layer not readable here (Desktop-owned invocation layer or preset-scope mounts); identity unknown.
  Do not assume the readable patch files are the whole live tree.
- `terminals` / `terminalController` are live, but the readable layers mount only
  `@deepseek-ai/dsh-api-terminal-controller`; the `@deepseek-ai/dsh-terminal` PTY provider row is absent from
  the composed profile files. Its origin is UNVERIFIED — assume PTY-backed execution may exist anyway.
- `cordis_inspect_query` rejected every `input` payload in this session ("`input` must be an object"), so
  per-entry live Config schemas / Tool lists / deeper pages could not be read. Config values for composed rows
  come from the recomposition plus package schema defaults.
- That pnpm *links* (vs copies) a directory dependency is pnpm's own resolution behavior; DSH only passes
  `pnpm add <spec>`. DSH's docs and the `file:`/`link:` handling support the linked model, but no install was
  observed, so the on-disk result is unverified.
- Whether a linked bundle's dependency build scripts ever run is unverified in detail; verified is only that
  DSH never builds the bundle and that pnpm scripts require explicit approval.
- Approval answering needs a connected browser peer (`ui-approval`); headless or disconnected clients change
  the outcome to fail-closed `unavailable` — handle that as denial.
- "Sessions use `standard`" comes from `agent-preset-registry.config.default = standard`; per-session preset
  switching changes the tool rows, including whether persistent shell exists.
- Per-session sandbox overrides (`sandbox/mode` events) can differ from the deployment default; resolve policy
  per call instead of caching config.
- The ids of the third-party bundles in this profile (`dsh-context`, `dsh-pet`) are fixed by those packages
  and could collide with a newly chosen id; I did not audit beyond their one-row inserts.
