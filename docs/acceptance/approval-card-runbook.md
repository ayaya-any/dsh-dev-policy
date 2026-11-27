# 审批卡片实机验收运行手册

本手册描述如何用 [scripts/acceptance/approval-card.mjs](../../scripts/acceptance/approval-card.mjs)
在真实 DSH Desktop 上完成审批卡片验收：允许一次、拒绝、取消当前回合，并核对原生审批结论与工具结果。
它面向在 **DSH 之外**运行的执行者（Claude Code 或人），因为验收需要重启 Desktop，而重启会结束
正在显示的 DSH 会话页面。

脚本零依赖（只用 Node ≥ 22 内置的 `fetch` / `WebSocket` / `zlib` zstd），不会修改仓库。

## 1. 它验证什么

| 动作 | 期望的原生审批结论 | 期望的工具结果 |
| --- | --- | --- |
| 允许一次 | `approval/decided` = `allowed-once` | 成功，输出含 `git version` |
| 拒绝 | `rejected` | `APPROVAL_REJECTED`，命令未执行 |
| 取消当前回合 | `cancelled` | `ABORTED_BEFORE_DISPATCH` 或 `APPROVAL_CANCELLED`，命令未执行 |

同时核对：插件审计 `${DSH_HOME}/dev-policy/audit/*.jsonl` 里同一 `callId` 的结果；截图留档。

脚本会读取三个落盘来源：

1. **会话事件日志** `${DSH_HOME}/sessions/<cwd-slug>/<session-id>/session.v4.jsonl.zstd`
   （append-only 多帧 zstd；脚本按帧切分后逐帧解压）里的 `approval/asked`、`approval/decided`、
   `tool/call`、`tool/result`。
2. **插件审计** `${DSH_HOME}/dev-policy/audit/audit-YYYY-MM-DD.jsonl`。
3. **页面截图**（每一步一张）。

## 2. 前置条件

0. **Node ≥ 22**（脚本使用内置 `WebSocket` 与 `zlib` zstd）。

1. **构建产物是最新的**：

   ```powershell
   cd E:\Tools\dsh-dev-policy
   npm test
   ```

   这同时验证 Host 与 Client 的 TypeScript 构建、以及 196 项测试（含审批卡片动作、复核展示与
   会话归属）。

2. **桌面应用带远程调试端口重启**。Desktop 在激活时快照已加载的模块，客户端产物改动只有重启后
   才进入页面：

   ```powershell
   # 1) 正常关闭当前桌面应用（会关闭正在显示的会话页面，这是预期行为）
   Get-Process -Name 'DeepSeek Harness' |
     Where-Object { $_.MainWindowHandle -ne 0 } |
     ForEach-Object { $_.CloseMainWindow() | Out-Null }
   Start-Sleep -Seconds 5
   Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue   # 应当为空

   # 2) 带 CDP 端口启动（Electron 会把这个 Chromium 开关传给主进程）
   Start-Process -FilePath 'C:\Users\admin\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe' `
     -ArgumentList '--remote-debugging-port=9222'

   # 3) 确认 CDP 就绪
   Invoke-WebRequest -UseBasicParsing http://127.0.0.1:9222/json/version
   ```

   > 已有的 `~/.dsh/dsh-restart-desktop.ps1` 不带这个参数，直接用它启动的进程没有 CDP；
   > 要么按上面的命令手动重启，要么把 `Start-Process` 那一行改成带 `-ArgumentList`。

3. **在应用里确认目标会话**。脚本在 `run` 模式默认会点「新建会话」（选择器匹配 `新建/New`）。
   如果这个入口找不到，先手动新建一个空会话，再用 `--no-new-session` 运行，并在运行前自己确认
   该会话没有历史内容——`run` 会向它发送提示。

4. **模型可用**。触发方式是在测试会话里提示模型调用一次原始 `pwsh` 执行 `git --version`；
   这会产生一次真实的模型调用（费用与延迟由部署决定）。

## 3. 第一步：发现（只读）

```powershell
node scripts/acceptance/approval-card.mjs discover
```

- 不发送任何消息、不点按钮，只连接 CDP、读取页面元素、截图。
- 输出 `discover.json`（按钮/输入框/审批卡片摘要）与截图，默认在
  `.dsh-work\tmp\acceptance\<时间戳>\`。

检查 `discover.json`：

- `inputs` 里应当能看到 composer（通常是 `[contenteditable="true"]` 或 `textarea`）。
- `buttons` 里应当能找到「新建会话」。
- 如果脚本找不到它们，写一个选择器覆盖文件（见第 6 节）并用 `--selectors` 传入。

## 4. 第二步：执行三个动作

```powershell
node scripts/acceptance/approval-card.mjs run --actions cancel,reject,allow --confirm
```

流程：

1. 连接 CDP → 校验页面不是认证页 → 点「新建会话」→ 输入 `/permission dev-policy`
   并等待页面出现「开发策略审查」。
2. 对每个动作：发送提示 → 等待 `.dshdp-card[data-approval-key]`（默认 180 秒）→
   点击卡片上的对应按钮 → 等待卡片撤回 → 等 8 秒让持久化落盘。
3. 读取本次运行的会话日志与插件审计，生成 `evidence.json`，逐条打印 PASS/FAIL。

成功时退出码 0；断言失败 1；中止 2。证据目录默认
`.dsh-work\tmp\acceptance\<时间戳>\`（已被 `.gitignore` 忽略）。

常用参数：

| 参数 | 作用 |
| --- | --- |
| `--actions cancel,reject,allow` | 执行哪些动作；可以只跑一个复现问题 |
| `--card-timeout 300000` | 卡片等待上限（模型慢时调大） |
| `--settle 12000` | 每个动作后等待落盘的毫秒数 |
| `--no-new-session` | 使用当前可见会话（运行前自己确认它是空会话） |
| `--preset-selected` | 权限菜单已手动选好「开发策略审查」，跳过 `/permission dev-policy` |
| `--selectors sel.json` | 覆盖选择器 |
| `--session-file <path>` | 直接指定会话日志文件（页面 URL 里读不到会话 id 时使用） |
| `--target-url <片段>` | CDP 有多个页面目标时按 URL 片段选一个 |
| `--cdp http://127.0.0.1:9222` | CDP 端点 |
| `--browser <edge.exe> --url <带 token 的 URL>` | 独立浏览器模式（见第 7 节） |

## 5. 证据与记录

`evidence.json` 的关键字段：

```jsonc
{
  "sessionId": "…",
  "actions": [
    { "ask": { "id": "…", "toolName": "pwsh", "callId": "…" },
      "decision": { "outcome": "cancelled" },
      "call": { "name": "pwsh", "arguments": "…" },
      "result": { "isError": true, "errorCode": "ABORTED_BEFORE_DISPATCH", "output": "…" },
      "audit": { "outcome": "host-error", "errorCode": "APPROVAL_CANCELLED" } }
  ],
  "assertions": [ { "name": "cancel：原生审批结论为 cancelled", "ok": true, "detail": "…" } ]
}
```

把这三次动作的结果填入
[设计文档第 6 节的「审批卡片实机验收记录」](../auto-approval-design.md#第四阶段审批卡片实机验收记录待填)，
并写明：DSH 版本、Profile、测试会话、模型、`npm test` 的用例数、证据目录。

## 6. 选择器覆盖

默认选择器（见脚本 `DEFAULT_SELECTORS`）：

```json
{
  "composer": ["[contenteditable=\"true\"]", "textarea", "[role=\"textbox\"]"],
  "newSession": ["[aria-label*=\"新建\"]", "[aria-label*=\"New\"]", "[title*=\"新建\"]", "[title*=\"New chat\"]", "button[data-testid*=\"new\"]"],
  "card": [".dshdp-card[data-approval-key]", ".dshdp-card"]
}
```

`discover.json` 里的按钮文本/`aria-label` 就是挑选依据。示例覆盖文件：

```json
{
  "newSession": ["[aria-label=\"新对话\"]", "button[title=\"新建对话\"]"],
  "composer": ["div[contenteditable=\"true\"]"]
}
```

## 7. 独立浏览器模式（可选）

`dsh web` 的裸地址 `http://127.0.0.1:<port>/` 会返回 **401 authentication required**，必须使用
启动时打印的带 token URL。因此浏览器模式要求：

```powershell
node scripts/acceptance/approval-card.mjs discover `
  --browser 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe' `
  --url 'http://127.0.0.1:<port>/?token=<token>'
```

注意：

- 本会话的沙箱禁止 `spawn` 外部浏览器（`EPERM`），所以这条路径要在 **DSH 之外**执行。
- 脚本只把**去掉 query 的 URL**写进日志与证据，避免泄漏 token。
- 正式验收优先用 Desktop 自身渲染进程（第 2 节）：窗口内已认证，且验证的就是用户真正看到的页面。

## 8. 排障

| 现象 | 处理 |
| --- | --- |
| `无法连接 CDP` | 应用没有带 `--remote-debugging-port` 启动；按第 2 节重启，并确认旧进程已退出 |
| 页面显示 `authentication required` | 用了裸地址的独立浏览器模式；改用 Desktop 渲染进程，或传入带 token 的 URL |
| 找不到「新建会话」 | 先 `discover` 看按钮文本，写选择器覆盖文件；或手动新建空会话后加 `--no-new-session` |
| 卡片一直不出现 | 确认会话已选中「开发策略审查」、模型确实调用了原始 `pwsh`（而不是 `dev_exec`）；看失败截图里是否出现了**原生**审批卡片——若是，说明旧客户端产物仍在运行，需要重新 `npm test` 并重启 |
| 等待「权限菜单切到开发策略审查」超时 | 手动在输入框下方的权限菜单里选中，然后用 `--preset-selected` 重跑（脚本会跳过 `/permission` 命令） |
| 点按钮返回 `disabled` | 请求已结算或已被别的入口占用；重新触发一次请求 |
| `cancel` 的断言失败但卡片已撤回 | 取消存在竞态：工具结果可能是 `ABORTED_BEFORE_DISPATCH` 或 `APPROVAL_CANCELLED`；两者都接受。若两者都没有，检查是否真的取消了回合 |
| `插件审计与原生结论一致` 失败 | 部署里 `audit.enabled` 被关了，或审计写在别的 `DSH_HOME`；用 `--audit-dir` 指定 |
| `evidence.json` 里 `actions` 为空 | 页面 URL 里读不到会话 id 时脚本会退回「最近修改的会话文件」，并发会话可能选错；用 `--session-file` 指向本次测试会话的 `session.v4.jsonl.zstd` |

## 9. 安全边界

- 验收脚本**只驱动已运行的界面**：不新建审批请求、不绕过宿主审批、不直接执行命令。
- 证据目录包含截图与命令参数，默认落在 `.dsh-work/tmp/`，不要提交到仓库或贴到外部。
- 用独立测试会话；不要用正在讨论工作的会话运行 `run`。
- 取消按钮调用的是原生 `SessionFace.cancel()`，与用户手动点「取消当前回合」完全同一条路径。
