/**
 * 面向模型的策略说明。
 *
 * 两部分贡献（设计 §4.1、§7）：
 *   - 一个固定分节，说明本部署稳定的约定
 *   - 一个上下文，展示当前生效且已通过校验的参数
 *
 * 分节文本在插件加载期间从不变化，因此提示缓存始终有效；上下文只随真实状态变化。
 * 项目配置提供的任何内容都不会作为指令插入：这里只展示本插件自己产出的、经过校验的值。
 */

const SECTION_NAME = 'dev-policy:conventions'
const CONTEXT_NAME = 'dev-policy:state'

/** 固定的约定说明。没有动态值，因此这个分节可以被提示缓存复用。 */
export const CONVENTIONS_TEXT: string = [
  '## 开发策略',
  '',
  '本部署对工具调用施加一套用户自有的策略。开发命令通过 `dev_exec` 运行：它在会话工作区沙箱中执行一条命令，并使用项目的构建、缓存与临时目录。',
  '',
  '- 工作区内的读取与搜索允许；常规编辑允许；删除、移动与批量重写需要确认。',
  '- Git：可识别的只读命令、显式暂存文件与创建分支自动执行。提交、切换分支、合并、恢复与仓库配置需要确认。改写历史、强制推送以及全局或系统配置会被拒绝。',
  '- 只有在受信任的工作区中，构建与测试才自动执行。依赖安装与还原需要确认；全局安装（`-g`、`cargo install`、`winget`、`choco`、`scoop`）会被拒绝。',
  '- 凭据存储（`~/.ssh`、`~/.aws`、`~/.azure`、`.git-credentials`、`.npmrc`、`.pypirc`、`.netrc`）、DSH 主目录与 Windows 系统目录受保护。切勿将机密复制到项目或缓存目录。',
  '- 命令串联、管道、重定向、变量与 `Invoke-Expression` 无法被分类，因此永远不会自动批准。',
  '- 启用 AI 复核时，它只可能替用户批准一次已在当前任务中明确授权、且限定在工作区内的操作；被复核或人工拒绝的调用不会执行。收到拒绝后说明具体阻碍，在已有授权内继续其他工作，不要重复提交同一操作。',
  '',
  '使用 `dev_policy_status` 查看当前生效的策略与复核状态，使用 `dev_policy_explain` 在不运行命令的情况下复现某条命令的决策。',
].join('\n')

/** 注册所需的运行时钩子。 */
interface PromptRuntime {
  stateText: (assembleContext?: any) => string
  order?: number
}

/**
 * 注册两个提示贡献。
 *
 * 返回清理函数数组；宿主服务不存在时返回空数组。
 */
export function registerPromptSections(systemPrompt: any, runtime: PromptRuntime): Array<() => void> {
  if (!systemPrompt || typeof systemPrompt.section !== 'function') return []
  const disposers: Array<() => void> = []

  const sectionOrder = resolveOrder(systemPrompt, 'getSectionOrder', 'PLAN_POLICY', 520)
  disposers.push(systemPrompt.section({
    name: SECTION_NAME,
    order: sectionOrder,
    interpolate: false,
    text: CONVENTIONS_TEXT,
  }))

  if (typeof systemPrompt.context === 'function') {
    const contextOrder = resolveOrder(systemPrompt, 'getContextOrder', 'SANDBOX_POLICY', 111)
    disposers.push(systemPrompt.context({
      name: CONTEXT_NAME,
      order: contextOrder,
      required: false,
      interpolate: false,
      text: (assembleContext: any) => {
        try {
          return runtime.stateText(assembleContext)
        } catch {
          return ''
        }
      },
    }))
  }

  return disposers
}

/**
 * 读取宿主服务给出的排序值；方法不存在或返回值异常时使用回退值。
 */
function resolveOrder(
  systemPrompt: any,
  method: 'getSectionOrder' | 'getContextOrder',
  name: string,
  fallback: number,
): number {
  const resolve = systemPrompt?.[method]
  if (typeof resolve !== 'function') return fallback
  try {
    const value = resolve.call(systemPrompt, name)
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback
  } catch {
    return fallback
  }
}
