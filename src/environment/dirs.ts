/**
 * 工作区目录约定，以及开发工具在每次调用时获得的环境变量。
 *
 * 设计 §6.3：默认目录位于 `${WORKSPACE}/.dsh-work` 下；凡是支持 cache/target 目录的
 * 工具都被指向其中之一，这样构建不会把状态散落到用户目录或整台机器上。
 */

import { resolveTarget } from '../security/paths.js'

/** 每个预设都会定义的目录键。 */
export const DIRECTORY_KEYS = Object.freeze(['build', 'cache', 'temp', 'config', 'venv'] as const)

/** 一次解析得到的工作区目录。 */
export interface WorkspaceDirs {
  /** `.dsh-work` 根目录。 */
  root: string
  build: string
  cache: string
  temp: string
  config: string
  venv: string
  /** 解析后落在工作区之外的目录。 */
  outsideWorkspace: string[]
}

/** 注入 `dev_exec` 子进程环境时的选项。 */
export interface ToolEnvironmentOptions {
  behavior?: Record<string, boolean>
  includeGitGuards?: boolean
}

/** 解析目录时的上下文。 */
interface DirectoryContext {
  workspaceRoot: string
  variables: Record<string, string>
}

/** 预设配置中本模块用到的部分。 */
interface ProfilePathsConfig {
  paths?: Record<string, string>
}

/** `dshWorkIgnoreState` 的依赖注入，便于测试替换文件读取。 */
interface DshWorkIgnoreDeps {
  readFile?: (path: string) => Promise<string>
}

/**
 * 解析配置好的工作区目录，替换占位符，并逐个确认仍位于工作区内。
 */
export function resolveWorkspaceDirs(profileConfig: ProfilePathsConfig | undefined, context: DirectoryContext): WorkspaceDirs {
  const configured: Record<string, string> = profileConfig?.paths ?? {}
  const workspaceRoot = context.workspaceRoot
  const dirs: Record<string, string> = { root: joinWorkspace(workspaceRoot, '.dsh-work') }
  const outsideWorkspace: string[] = []

  for (const key of DIRECTORY_KEYS) {
    const raw = typeof configured[key] === 'string' && configured[key].trim() !== ''
      ? configured[key]
      : defaultPathFor(key, workspaceRoot)
    const expanded = expand(raw, { ...context.variables, WORKSPACE: workspaceRoot })
    const resolved = resolveTarget(workspaceRoot, expanded)
    if (!resolved.withinWorkspace) outsideWorkspace.push(expanded)
    dirs[key] = resolved.absolute ?? expanded
  }
  return {
    root: dirs.root,
    build: dirs.build,
    cache: dirs.cache,
    temp: dirs.temp,
    config: dirs.config,
    venv: dirs.venv,
    outsideWorkspace,
  }
}

function defaultPathFor(key: string, workspaceRoot: string): string {
  const suffixes: Record<string, string> = {
    build: '.dsh-work/build',
    cache: '.dsh-work/cache',
    temp: '.dsh-work/tmp',
    config: '.dsh-work/config',
    venv: '.dsh-work/venv',
  }
  return joinWorkspace(workspaceRoot, suffixes[key] ?? `.dsh-work/${key}`)
}

function joinWorkspace(root: string, suffix: string): string {
  const base = String(root ?? '').replace(/[\\/]+$/, '')
  return `${base}\\${suffix.replace(/\//g, '\\')}`
}

/**
 * 展开 `${NAME}` 占位符；未知的名字原样保留，这样一处笔误是可见的，而不是悄悄
 * 变成空路径。
 */
export function expand(text: string, variables: Record<string, string>): string {
  return String(text).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match: string, name: string): string => {
    const value = variables?.[name]
    return typeof value === 'string' ? value : match
  })
}

/**
 * 注入 `dev_exec` 子进程的环境变量。
 *
 * 只设置那些重定向缓存、构建产物目录与交互式提示的变量。宿主、用户与系统环境保持
 * 不动：调用方以每次调用的覆盖层提供这些变量，由宿主合并到它自己的环境之上。
 */
export function toolEnvironment(dirs: WorkspaceDirs, options: ToolEnvironmentOptions = {}): Record<string, string> {
  const env: Record<string, string> = {
    // Cargo
    CARGO_HOME: join(dirs.cache, 'cargo-home'),
    CARGO_TARGET_DIR: join(dirs.build, 'cargo'),
    // npm / pnpm
    npm_config_cache: join(dirs.cache, 'npm'),
    npm_config_store_dir: join(dirs.cache, 'pnpm'),
    // pnpm 也会通过它自己的变量读取 store
    PNPM_HOME: join(dirs.cache, 'pnpm-home'),
    // pip / uv
    PIP_CACHE_DIR: join(dirs.cache, 'pip'),
    UV_CACHE_DIR: join(dirs.cache, 'uv'),
    // vcpkg / conan
    VCPKG_DOWNLOADS: join(dirs.cache, 'vcpkg'),
    CONAN_HOME: join(dirs.cache, 'conan'),
    // NuGet
    NUGET_PACKAGES: join(dirs.cache, 'nuget'),
    // ccache / sccache
    CCACHE_DIR: join(dirs.cache, 'ccache'),
    SCCACHE_DIR: join(dirs.cache, 'sccache'),
    // 在沙箱允许的范围内，把临时工作留在工作区里。
    TMPDIR: dirs.temp,
  }

  if (options.includeGitGuards !== false) {
    // 非交互式 Git：不弹凭据提示、不分页、不加可选锁。
    env.GIT_TERMINAL_PROMPT = '0'
    env.GIT_PAGER = 'cat'
    env.PAGER = 'cat'
    env.GIT_OPTIONAL_LOCKS = '0'
    if (options.behavior?.preferOfflineDependencies === true) {
      env.GIT_CONFIG_NOSYSTEM = '1'
    }
  }
  return env
}

function join(base: string, child: string): string {
  return `${String(base).replace(/[\\/]+$/, '')}\\${child.replace(/\//g, '\\')}`
}

/**
 * 报告该工作区的 Git 是否忽略 `.dsh-work`。只读：插件自身从不修改 `.gitignore`
 * （设计 §6.3）。
 */
export async function dshWorkIgnoreState(dirs: WorkspaceDirs, deps: DshWorkIgnoreDeps = {}): Promise<'ignored' | 'not-ignored' | 'unknown'> {
  const readFile = deps.readFile
  if (typeof readFile !== 'function') return 'unknown'
  try {
    const text = await readFile(join(dirs.root, '..').replace(/\\[^\\]+$/, '') + '\\.gitignore')
    const lines = text.split(/\r?\n/).map((line) => line.trim())
    return lines.some((line) => line === '.dsh-work' || line === '.dsh-work/' || line === '/.dsh-work')
      ? 'ignored'
      : 'not-ignored'
  } catch {
    return 'unknown'
  }
}
