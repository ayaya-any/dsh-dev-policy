# 迁移说明（JavaScript → TypeScript，并统一中文文案）

本文件是这次改造的唯一口径。所有参与改造的协作者都按这一份规则执行。

## 背景

`dsh-dev-policy` 是一个 DeepSeek Harness Bundle。原来用纯 ESM JavaScript 编写（`src/*.js`），
现在要改成 TypeScript（`src/*.ts`），并用 `tsc` 编译到 `dist/`，同时把所有注释与面向用户的
文案统一改成中文。

- 构建：`node node_modules/typescript/bin/tsc -p tsconfig.json`（`rootDir: "."`，`outDir: "dist"`，
  因此 `src/index.ts` → `dist/src/index.js`，`tests/x.test.ts` → `dist/tests/x.test.js`）。
- 编译器：TypeScript 5.9.3，`strict: true`，`module`/`moduleResolution` 均为 `nodenext`。
- 宿主运行时是动态的（Cordis 上下文、工具执行对象、shell/sandbox 服务都没有可导入的类型声明），
  所以**宿主边界一律显式写成 `any`**，不要为了消除 `any` 而编造 DSH 的类型。

## 硬性规则

1. **只改类型与文案，不改行为。** 函数体逻辑、分支、默认值、常量、执行顺序必须逐行等价。
2. **导入路径保持不变**，继续写 `../policy/engine.js` 这种带 `.js` 后缀的形式（`nodenext` 下这是
   正确写法，tsc 会自动映射到同名 `.ts`）。不要改成无后缀。
3. **不要删除原来的 `.js` 文件。** 只新建同名 `.ts`；旧文件由主线统一删除。
4. **导出的名字一律不变**：函数名、常量名、插件 `name`/`inject`/`apply`、工具名、配置键、原因码
   （`REASON.*` 的值）、操作类型（`OPERATION.*` 的值）、`parseErrors` 错误码、环境变量名、
   文件与目录名，全部保持英文原样。
5. **注释与 JSDoc 全部翻成中文**，并把 JSDoc 里与 TS 类型重复的 `@param {…}`、`@returns {…}`、
   `@typedef` 删掉，只保留说明性文字；需要类型的地方用 TS 注解表达。文件头说明性注释保留但翻成中文。
6. **面向用户的字符串全部翻成中文**，包括：决策说明 `message`、错误 `Error(...)` 文案、
   工具 `description`、系统提示正文、`dev_policy_*` 工具输出里的标签与说明、审计里的 `message`。
   保留其中的标识符、命令、路径、原因码不译（用反引号或原样输出）。
7. **中文标点**：正文用「，。：；（）」，不要用英文逗号句号；代码/标识符周围保持反引号。
8. **测试里没有的类型**：不要新增依赖，只用 `node:` 内置模块。
9. **不要执行任何 shell 命令。** 本部署的策略会拒绝，跑了也没用；写完文件即可。
10. **不要改动分配给你之外的文件。**

## 具体写法

- 参数、返回值、局部结构都要有类型。内部结构用文件顶部的 `interface` / `type` 声明，命名用
  PascalCase，例如 `interface EvaluateInput { … }`。
- 宿主边界用 `any`，例如 `apply(ctx: any, config: Record<string, unknown> = {})`、
  `function decide(exec: any, analysis: Analysis, scope: DecideScope): PolicyResult`。
- 可选成员用 `?:`；联合字符串类型直接写 `'allow' | 'ask' | 'deny'`（可以从 `contracts.js` 导入
  对应的常量与类型别名）。
- `import { X } from '...'` 中只用于类型的符号，改成 `import type { X } from '...'`（或
  `import { type X, Y }`）。
- 明确赋值的数组/对象字面量加上类型注解，避免 `never[]`：`const parts: string[] = []`。
- `Object.freeze({...})` 的常量保持原样，用 `as const` 或显式接口标注都可以，但**导出值的运行时
  形态必须与原来一致**（仍然是被冻结的普通对象）。
- 捕获到的 `error` 一律写 `catch (error)`，使用前按 `error instanceof Error` 处理，或写
  `catch (error: any)`；不要写成 `unknown` 后到处断言。
- 不要引入 `enum`（`erasableSyntaxOnly` 风格的约束），沿用现有常量对象。
- 不要使用 `!` 非空断言去掩盖真实判空；确实不可能为空的局部变量可以用，但优先写成显式判断。

## 翻译示例

| 原文 | 中文 |
| --- | --- |
| `Allowed by the windows-dev preset (git-read).` | `已由 windows-dev 预设放行（git-read）。` |
| `The windows-dev preset refuses this operation (git-force-push).` | `windows-dev 预设拒绝该操作（git-force-push）。` |
| `Refused: <path> is outside the session workspace.` | `已拒绝：<path> 位于会话工作区之外。` |
| `dev_exec refuses to run without a resolved sandbox policy.` | `dev_exec 拒绝执行：未能解析出沙箱策略。` |
| `invalid arguments: \`command\` must be a non-empty string` | `参数无效：\`command\` 必须是非空字符串` |
| `Report the effective dsh-dev-policy preset…` | `报告当前生效的 dsh-dev-policy 预设……` |
| `preset: windows-dev`（状态输出标签） | `预设：windows-dev` |

注意：`dsh-dev-policy`、`dev_exec`、`dev_policy_status`、`windows-dev`、`git`、`cargo`、
`workspace-write` 这类专有名词与标识符不翻译。

## 交付自检

- 文件名是 `.ts`，导出名与原 `.js` 完全一致。
- 文件里不再有英文句子（注释、说明、面向用户的字符串）。
- 没有新增依赖，没有改导入路径，没有删旧文件。
- `tsc` 的严格模式能过（`any` 只出现在宿主边界，不在内部逻辑里滥用）。
