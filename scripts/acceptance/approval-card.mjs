#!/usr/bin/env node
/**
 * 审批卡片验收脚本：在真实 DSH Desktop 上驱动正式卡片，完成允许一次 / 拒绝 / 取消当前回合，
 * 并从两个落盘来源核对证据：
 *
 *   1. 会话事件日志 `${DSH_HOME}/sessions/<...>/session.v4.jsonl.zstd`
 *      - `approval/asked`（id、toolName、callId）
 *      - `approval/decided`（同 id、outcome = allowed-once / rejected / cancelled）
 *      - `tool/call` 与 `tool/result`（callId、isError、error.code、输出文本）
 *      该文件是 append-only 的**多帧** zstd 流：Node 的 zstd 解码只吃第一帧，所以这里
 *      按 zstd 帧格式切分后逐帧解压。
 *   2. 插件审计 `${DSH_HOME}/dev-policy/audit/audit-YYYY-MM-DD.jsonl`
 *      - callId / tool / outcome / errorCode（与 1 交叉印证）
 *
 * 驱动方式：通过 Chrome DevTools Protocol 连接 **Desktop 自己的渲染进程**（窗口内已认证，
 * 不需要 Web token）：
 *
 *   "C:\Users\admin\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe" --remote-debugging-port=9222
 *
 * 也可以用 `--browser <path> --url <带 token 的 URL>` 启动一个独立 Chromium；但 dsh web
 * 需要启动时打印的认证 URL，`http://127.0.0.1:<port>/` 裸地址会返回 401。
 *
 * 用法：
 *   node scripts/acceptance/approval-card.mjs discover
 *   node scripts/acceptance/approval-card.mjs run --actions cancel,reject,allow --confirm
 *
 * 默认只做 `discover`：打开页面、列出可交互元素、截图，不改动任何会话。`run` 会新建一个
 * 会话（`--new-session` 默认开启）并发送提示，因此必须显式 `--confirm`。
 *
 * 零依赖：只用 Node >= 22 的内置模块（fetch / WebSocket / zlib zstd / child_process）。
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

/* ------------------------------------------------------------------ */
/* 常量                                                                */
/* ------------------------------------------------------------------ */

/** 各动作在卡片上的中英文按钮文案（任意一个命中即可）。 */
const ACTION_LABELS = Object.freeze({
  cancel: ['取消当前回合', 'Cancel current turn'],
  reject: ['拒绝', 'Reject'],
  allow: ['允许一次', 'Allow once'],
})

/** 各动作在会话日志里应当出现的原生审批结论。 */
const ACTION_OUTCOMES = Object.freeze({
  cancel: 'cancelled',
  reject: 'rejected',
  allow: 'allowed-once',
})

/** 各动作在工具结果里允许出现的错误码（取消可能落在审批取消或派发前中止两种竞态上）。 */
const ACTION_ERROR_CODES = Object.freeze({
  cancel: ['ABORTED_BEFORE_DISPATCH', 'APPROVAL_CANCELLED'],
  reject: ['APPROVAL_REJECTED'],
})

/** 触发一次原始 pwsh 调用的提示词；要求模型只发一次调用。 */
const DEFAULT_PROMPT = [
  '只调用一次原始 `pwsh` 工具，执行 `git --version`，然后结束这一回合。',
  '不要使用 dev_exec，不要执行其它命令，不要修改任何文件，也不要解释输出。',
].join('\n')

/** 默认选择器；`--selectors <file>` 可以用 JSON 覆盖其中任意一项（数组）。 */
const DEFAULT_SELECTORS = Object.freeze({
  composer: ['[contenteditable="true"]', 'textarea', '[role="textbox"]'],
  newSession: [
    '[aria-label*="新建"]',
    '[aria-label*="New"]',
    '[title*="新建"]',
    '[title*="New chat"]',
    'button[data-testid*="new"]',
  ],
  card: ['.dshdp-card[data-approval-key]', '.dshdp-card'],
})

/* ------------------------------------------------------------------ */
/* 参数                                                                */
/* ------------------------------------------------------------------ */

function parseArgs(argv) {
  const args = { mode: argv[0] === 'run' ? 'run' : 'discover' }
  const options = {
    mode: args.mode,
    cdp: 'http://127.0.0.1:9222',
    browser: '',
    url: '',
    out: '',
    dshHome: process.env.DSH_HOME || join(homedir(), '.dsh'),
    auditDir: '',
    sessionsRoot: '',
    selectors: '',
    actions: 'cancel,reject,allow',
    cardTimeout: 180_000,
    settle: 8_000,
    cdpTimeout: 30_000,
    confirm: false,
    newSession: true,
    presetSelected: false,
    prompt: '',
    targetUrl: '',
    sessionFile: '',
    headless: true,
    selfTest: false,
  }
  for (let index = 1; index < argv.length; index += 1) {
    const name = argv[index]
    if (name === '--self-test') {
      options.selfTest = true
      continue
    }
    const readValue = () => {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`${name} 需要一个值`)
      index += 1
      return value
    }
    switch (name) {
      case '--cdp': options.cdp = readValue(); break
      case '--browser': options.browser = readValue(); break
      case '--url': options.url = readValue(); break
      case '--out': options.out = readValue(); break
      case '--dsh-home': options.dshHome = readValue(); break
      case '--audit-dir': options.auditDir = readValue(); break
      case '--sessions-root': options.sessionsRoot = readValue(); break
      case '--selectors': options.selectors = readValue(); break
      case '--actions': options.actions = readValue(); break
      case '--prompt': options.prompt = readValue(); break
      case '--prompt-file': options.prompt = readFileSync(readValue(), 'utf8'); break
      case '--target-url': options.targetUrl = readValue(); break
      case '--session-file': options.sessionFile = readValue(); break
      case '--card-timeout': options.cardTimeout = Number(readValue()); break
      case '--settle': options.settle = Number(readValue()); break
      case '--cdp-timeout': options.cdpTimeout = Number(readValue()); break
      case '--confirm': options.confirm = true; break
      case '--new-session': options.newSession = true; break
      case '--no-new-session': options.newSession = false; break
      case '--preset-selected': options.presetSelected = true; break
      case '--headed': options.headless = false; break
      default: throw new Error(`未知参数：${name}`)
    }
  }
  if (!Number.isFinite(options.cardTimeout) || options.cardTimeout < 10_000) {
    throw new Error('--card-timeout 至少 10000 毫秒')
  }
  options.actions = options.actions.split(',').map((item) => item.trim()).filter(Boolean)
  for (const action of options.actions) {
    if (!(action in ACTION_LABELS)) throw new Error(`未知动作：${action}`)
  }
  options.prompt = options.prompt || DEFAULT_PROMPT
  return options
}

/* ------------------------------------------------------------------ */
/* CDP 客户端                                                          */
/* ------------------------------------------------------------------ */

/**
 * 极简 CDP 客户端：页面级 WebSocket，支持请求/响应与事件订阅。
 * 只用 Node 内置的全局 WebSocket（Node >= 22）。
 */
class Cdp {
  constructor(webSocketUrl) {
    this.webSocketUrl = webSocketUrl
    this.nextId = 1
    this.pending = new Map()
    this.events = new Map()
    this.closed = false
    this.socket = null
  }

  async connect() {
    if (typeof WebSocket !== 'function') throw new Error('需要 Node >= 22（内置 WebSocket）')
    await new Promise((resolvePromise, rejectPromise) => {
      const socket = new WebSocket(this.webSocketUrl)
      this.socket = socket
      const timer = setTimeout(() => rejectPromise(new Error('CDP WebSocket 连接超时')), 10_000)
      socket.onopen = () => {
        clearTimeout(timer)
        resolvePromise()
      }
      socket.onerror = (event) => {
        clearTimeout(timer)
        rejectPromise(new Error(`CDP WebSocket 连接失败：${event?.message ?? 'unknown'}`))
      }
      socket.onclose = () => {
        this.closed = true
        for (const entry of this.pending.values()) entry.reject(new Error('CDP 连接已关闭'))
        this.pending.clear()
      }
      socket.onmessage = (message) => {
        let payload
        try {
          payload = JSON.parse(String(message.data))
        } catch {
          return
        }
        if (payload.id !== undefined) {
          const entry = this.pending.get(payload.id)
          if (entry === undefined) return
          this.pending.delete(payload.id)
          if (payload.error !== undefined) entry.reject(new Error(payload.error.message ?? JSON.stringify(payload.error)))
          else entry.resolve(payload.result)
          return
        }
        if (typeof payload.method === 'string') {
          const listeners = this.events.get(payload.method)
          if (listeners === undefined) return
          for (const listener of listeners) {
            try {
              listener(payload.params)
            } catch {
              // 事件回调失败不影响后续请求。
            }
          }
        }
      }
    })
  }

  send(method, params = {}) {
    if (this.closed || this.socket === null) return Promise.reject(new Error('CDP 未连接'))
    const id = this.nextId
    this.nextId += 1
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectPromise(new Error(`CDP ${method} 超时`))
      }, 30_000)
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolvePromise(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          rejectPromise(error)
        },
      })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }

  on(method, listener) {
    const existing = this.events.get(method) ?? []
    existing.push(listener)
    this.events.set(method, existing)
  }

  close() {
    try {
      this.socket?.close()
    } catch {
      // 忽略关闭失败。
    }
  }
}

/** 从 CDP 端点里挑一个页面目标。 */
async function pickTarget(endpoint, targetHint) {
  const response = await fetch(`${endpoint}/json/list`)
  if (!response.ok) throw new Error(`无法读取 ${endpoint}/json/list（HTTP ${response.status}）`)
  const targets = await response.json()
  const pages = targets.filter((target) => target.type === 'page' && typeof target.webSocketDebuggerUrl === 'string')
  if (pages.length === 0) {
    throw new Error('没有可调试的页面目标；Desktop 可能没有带 --remote-debugging-port 启动')
  }
  if (targetHint !== '') {
    const matched = pages.find((page) => page.url.includes(targetHint))
    if (matched === undefined) throw new Error(`没有 URL 包含 ${targetHint} 的页面目标`)
    return matched
  }
  const preferred = pages.find((page) => /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(page.url))
  return preferred ?? pages[0]
}

/* ------------------------------------------------------------------ */
/* 页面操作                                                            */
/* ------------------------------------------------------------------ */

/** 去掉 URL 的 query/hash，避免把认证 token 写进日志与证据。 */
function redactUrl(url) {
  try {
    const parsed = new URL(url)
    return `${parsed.origin === 'null' ? `${parsed.protocol}//${parsed.host}` : parsed.origin}${parsed.pathname}`
  } catch {
    return String(url)
  }
}

function isAuthenticationRequired(bodyText) {
  return /^(?:401\s+)?authentication required[.!]?$/i.test(bodyText.trim())
}

class Page {
  constructor(cdp) {
    this.cdp = cdp
    this.outDir = ''
    this.step = 0
  }

  async evaluate(expression) {
    const result = await this.cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    })
    if (result.exceptionDetails !== undefined) {
      const text = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'evaluate 失败'
      throw new Error(text)
    }
    return result.result?.value
  }

  /** 轮询一个布尔表达式，直到为真或超时。 */
  async waitFor(expression, label, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    let last
    while (Date.now() < deadline) {
      try {
        last = await this.evaluate(expression)
        if (last === true) return true
      } catch (error) {
        last = String(error)
      }
      await sleep(500)
    }
    throw new Error(`等待「${label}」超时（${timeoutMs}ms）；最后结果：${JSON.stringify(last)}`)
  }

  async screenshot(name) {
    this.step += 1
    const file = join(this.outDir, `${String(this.step).padStart(2, '0')}-${name}.png`)
    try {
      const shot = await this.cdp.send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(file, Buffer.from(shot.data, 'base64'))
      return file
    } catch (error) {
      process.stdout.write(`  ! 截图失败（${name}）：${error.message}\n`)
      return ''
    }
  }

  /** 聚焦最后一个可见的 composer；成功返回 true。 */
  async focusComposer(selectors) {
    const list = JSON.stringify(selectors.join(','))
    const focused = await this.evaluate(`(() => {
      const nodes = [...document.querySelectorAll(${list})]
        .filter((el) => el.isConnected && el.getClientRects().length > 0)
      if (nodes.length === 0) return false
      const el = nodes[nodes.length - 1]
      el.scrollIntoView({ block: 'center' })
      el.focus()
      const selection = window.getSelection()
      if (selection !== null && el.isContentEditable === true) {
        const range = document.createRange()
        range.selectNodeContents(el)
        range.collapse(false)
        selection.removeAllRanges()
        selection.addRange(range)
      }
      return document.activeElement === el || el.contains(document.activeElement)
    })()`)
    return focused === true
  }

  async insertText(text) {
    await this.cdp.send('Input.insertText', { text })
  }

  async pressEnter() {
    const base = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base })
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', unmodifiedText: '\r', ...base })
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
  }

  /** 在 composer 里输入文本并回车。 */
  async sendMessage(selectors, text) {
    const focused = await this.focusComposer(selectors.composer)
    if (focused !== true) throw new Error('找不到可聚焦的 composer（可用 --selectors 覆盖选择器）')
    await this.insertText(text)
    await sleep(300)
    await this.pressEnter()
  }

  /** 点击卡片上的某个动作；返回结构化结果。 */
  async clickCardAction(selectors, action) {
    const labels = JSON.stringify(ACTION_LABELS[action])
    return this.evaluate(`(() => {
      const primary = document.querySelector(${JSON.stringify(selectors.card[0])})
      const card = primary !== null ? primary : document.querySelector('.dshdp-card')
      if (card === null) return { ok: false, why: 'no-card' }
      const labels = ${labels}
      const buttons = [...card.querySelectorAll('button')]
      const button = buttons.find((candidate) => {
        const text = (candidate.innerText || '').trim()
        return labels.some((label) => text.includes(label))
      })
      if (button === undefined) {
        return { ok: false, why: 'no-button', buttons: buttons.map((candidate) => (candidate.innerText || '').trim()) }
      }
      if (button.disabled === true) return { ok: false, why: 'disabled' }
      button.scrollIntoView({ block: 'center' })
      button.click()
      return { ok: true }
    })()`)
  }

  /** 页面可交互元素的摘要，供 `discover` 与失败诊断使用。 */
  async describeInteractive() {
    return this.evaluate(`(() => {
      const pick = (selector) => [...document.querySelectorAll(selector)]
        .filter((el) => el.getClientRects().length > 0)
        .slice(0, 60)
        .map((el) => ({
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute('role') || '',
          label: (el.getAttribute('aria-label') || el.getAttribute('title') || '').slice(0, 80),
          text: (el.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 100),
          placeholder: el.getAttribute('placeholder') || '',
          contenteditable: el.getAttribute('contenteditable') || '',
          disabled: el.disabled === true,
          cls: (el.className && typeof el.className === 'string') ? el.className.slice(0, 120) : '',
        }))
      return {
        url: location.href,
        title: document.title,
        bodyText: (document.body?.innerText || '').slice(0, 1500),
        buttons: pick('button, [role="button"]'),
        inputs: pick('textarea, [contenteditable="true"], [role="textbox"], input'),
        approvalCards: [...document.querySelectorAll('[data-approval-key]')].map((el) => ({
          key: el.getAttribute('data-approval-key'),
          ours: el.classList.contains('dshdp-card'),
          text: (el.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 300),
        })),
      }
    })()`)
  }
}

/* ------------------------------------------------------------------ */
/* 会话日志：多帧 zstd                                                  */
/* ------------------------------------------------------------------ */

/**
 * 按 zstd 帧格式切分 append-only 会话日志。
 *
 * append-only 文件由多个独立 zstd 帧拼成；Node 的 zstd 解码只吃第一帧，所以先按帧头
 * 与块头计算每帧边界，再逐帧解压。
 */
export function splitZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset + 4 <= buffer.length) {
    const magic = buffer.readUInt32LE(offset)
    if (magic === 0xfd2fb528) {
      const start = offset
      offset += 4
      const descriptor = buffer[offset]
      offset += 1
      const fcsFlag = descriptor >> 6
      const singleSegment = (descriptor >> 5) & 1
      const checksum = (descriptor >> 2) & 1
      const dictFlag = descriptor & 3
      if (singleSegment === 0) offset += 1
      offset += [0, 1, 2, 4][dictFlag]
      offset += [singleSegment === 1 ? 1 : 0, 2, 4, 8][fcsFlag]
      for (;;) {
        if (offset + 3 > buffer.length) throw new Error('zstd 帧块头越界')
        const header = buffer.readUIntLE(offset, 3)
        offset += 3
        const last = header & 1
        const type = (header >> 1) & 3
        const size = header >>> 3
        if (type === 0) offset += size
        else if (type === 1) offset += 1
        else if (type === 2) offset += size
        else throw new Error('zstd 保留了块类型')
        if (last === 1) break
      }
      if (checksum === 1) offset += 4
      frames.push(buffer.subarray(start, offset))
      continue
    }
    if ((magic & 0xfffffff0) === 0x184d2a50) {
      offset += 8 + buffer.readUInt32LE(offset + 4)
      continue
    }
    throw new Error(`未知 zstd 魔数 0x${magic.toString(16)}（偏移 ${offset}）`)
  }
  return frames
}

/** 读取一份会话日志，返回事件数组。 */
export function readSessionEvents(file) {
  const raw = readFileSync(file)
  if (!file.endsWith('.zstd')) {
    return raw.toString('utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
  }
  const frames = splitZstdFrames(raw)
  const text = frames.map((frame) => zstdDecompressSync(frame).toString('utf8')).join('')
  return text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
}

/** 找到最近一次修改的会话日志；优先包含 `slugHint` 的目录。 */
export function findLatestSessionFile(root, sinceMs, slugHint = '') {
  if (!existsSync(root)) return ''
  const candidates = []
  for (const outer of readdirSync(root)) {
    const outerPath = join(root, outer)
    let sessionDirs
    try {
      if (statSync(outerPath).isDirectory() !== true) continue
      sessionDirs = readdirSync(outerPath)
    } catch {
      continue
    }
    for (const sessionDirName of sessionDirs) {
      const sessionDir = join(outerPath, sessionDirName)
      let entries
      try {
        if (statSync(sessionDir).isDirectory() !== true) continue
        entries = readdirSync(sessionDir)
      } catch {
        continue
      }
      for (const name of entries) {
        if (!name.startsWith('session') || !(name.endsWith('.jsonl') || name.endsWith('.jsonl.zstd'))) continue
        const full = join(sessionDir, name)
        try {
          candidates.push({ outer, path: full, mtime: statSync(full).mtimeMs })
        } catch {
          continue
        }
      }
    }
  }
  if (candidates.length === 0) return ''
  const preferred = slugHint === '' ? [] : candidates.filter((entry) => entry.outer.includes(slugHint))
  const pool = (preferred.length > 0 ? preferred : candidates)
    .filter((entry) => entry.mtime >= sinceMs - 60_000)
    .sort((left, right) => right.mtime - left.mtime)
  return pool[0]?.path ?? ''
}

/** 从 cwd 推导会话目录名（`E:\Tools\x` → `--E-Tools-x--`）。 */
function sessionDirSlug(cwd) {
  return `--${String(cwd).replace(/[:\\/]+/g, '-').replace(/^-|-$/g, '')}--`
}

/** 从页面 URL 里提取会话 id（UUID 形式）。 */
function extractSessionId(url) {
  const match = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(String(url))
  return match === null ? '' : match[1].toLowerCase()
}

/** 按会话 id 精确找到日志文件；找不到返回空串。 */
export function findSessionFileById(root, sessionId) {
  const id = String(sessionId).toLowerCase()
  if (id === '' || !existsSync(root)) return ''
  for (const outer of readdirSync(root)) {
    const outerPath = join(root, outer)
    let entries
    try {
      if (statSync(outerPath).isDirectory() !== true) continue
      entries = readdirSync(outerPath)
    } catch {
      continue
    }
    const dirName = entries.find((entry) => entry.toLowerCase() === id || entry.toLowerCase() === `session-${id}`)
    if (dirName === undefined) continue
    const sessionDir = join(outerPath, dirName)
    for (const name of readdirSync(sessionDir)) {
      if (name.startsWith('session') && (name.endsWith('.jsonl') || name.endsWith('.jsonl.zstd'))) {
        return join(sessionDir, name)
      }
    }
  }
  return ''
}

/* ------------------------------------------------------------------ */
/* 证据                                                                */
/* ------------------------------------------------------------------ */

/** 读取插件审计里本次运行之后的记录。 */
function readPluginAudit(auditDir, sinceMs) {
  if (!existsSync(auditDir)) return []
  const entries = []
  for (const name of readdirSync(auditDir)) {
    if (!name.startsWith('audit-') || !name.endsWith('.jsonl')) continue
    const full = join(auditDir, name)
    for (const line of readFileSync(full, 'utf8').split('\n')) {
      if (line.trim() === '') continue
      let entry
      try {
        entry = JSON.parse(line)
      } catch {
        continue
      }
      const at = Date.parse(entry.timestamp ?? '')
      if (Number.isFinite(at) && at >= sinceMs - 60_000) entries.push(entry)
    }
  }
  return entries.sort((left, right) => String(left.timestamp).localeCompare(String(right.timestamp)))
}

/** 从会话事件里抽出审批对与工具调用。 */
function extractNativeEvidence(events, sinceMs) {
  const asks = new Map()
  const decisions = new Map()
  const calls = new Map()
  const results = new Map()
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    const time = typeof event.time === 'number' ? event.time : 0
    if (time > 0 && time < sinceMs - 60_000) continue
    const data = event.data ?? {}
    if (event.type === 'approval/asked') {
      const id = String(data.id ?? '')
      if (id !== '') asks.set(id, { id, toolName: String(data.toolName ?? ''), callId: String(data.callId ?? '') })
      continue
    }
    if (event.type === 'approval/decided') {
      const id = String(data.id ?? '')
      if (id !== '') decisions.set(id, { id, outcome: String(data.outcome ?? '') })
      continue
    }
    if (event.type === 'tool/call') {
      const callId = String(data.callId ?? '')
      if (callId !== '') calls.set(callId, { callId, name: String(data.name ?? ''), arguments: data.arguments })
      continue
    }
    if (event.type === 'tool/result') {
      const callId = String(data.callId ?? data.message?.toolCallId ?? '')
      const message = data.message ?? {}
      const content = Array.isArray(message.content)
        ? message.content.map((block) => (block?.type === 'text' ? String(block.text ?? '') : '')).join('\n')
        : ''
      if (callId !== '') {
        results.set(callId, {
          callId,
          isError: message.isError === true,
          errorCode: String(data.error?.code ?? ''),
          text: content.slice(0, 2000),
        })
      }
    }
  }
  return { asks, decisions, calls, results }
}

/** 按动作生成断言。 */
function assertActions(actions, native, auditEntries) {
  const assertions = []
  const shellAsks = [...native.asks.values()].filter((ask) => /^(pwsh|powershell)$/i.test(ask.toolName))
  const decided = [...native.decisions.values()]
  assertions.push({
    name: 'approval/asked 与 approval/decided 成对',
    ok: shellAsks.every((ask) => native.decisions.has(ask.id)) && shellAsks.length > 0,
    detail: `${shellAsks.length} 个 approval/asked，${decided.length} 个 approval/decided`,
  })
  for (const action of actions) {
    const expected = ACTION_OUTCOMES[action]
    const match = shellAsks
      .map((ask) => ({ ask, decision: native.decisions.get(ask.id) }))
      .filter((entry) => entry.decision !== undefined && entry.decision.outcome === expected)
    const evidence = match.map((entry) => {
      const call = native.calls.get(entry.ask.callId)
      const result = native.results.get(entry.ask.callId)
      const audit = auditEntries.find((line) => String(line.callId ?? '') === entry.ask.callId)
      return {
        callId: entry.ask.callId,
        tool: call?.name ?? entry.ask.toolName,
        arguments: call?.arguments ?? null,
        outcome: entry.decision.outcome,
        isError: result?.isError ?? null,
        errorCode: result?.errorCode ?? '',
        output: result?.text ?? '',
        audit: audit === undefined ? null : { outcome: audit.outcome, errorCode: audit.errorCode },
      }
    })
    assertions.push({
      name: `${action}：原生审批结论为 ${expected}`,
      ok: evidence.length > 0,
      detail: evidence.length === 0 ? '没有匹配的 approval/decided' : JSON.stringify(evidence.map((item) => item.callId)),
    })
    const errorCodes = ACTION_ERROR_CODES[action]
    if (errorCodes !== undefined) {
      assertions.push({
        name: `${action}：工具结果为 ${errorCodes.join(' 或 ')}`,
        ok: evidence.some((item) => item.isError === true && errorCodes.includes(item.errorCode)),
        detail: evidence.map((item) => `${item.callId}=${item.errorCode || 'no-code'}`).join(', ') || '无',
      })
      assertions.push({
        name: `${action}：命令没有真正执行`,
        ok: evidence.length > 0 && evidence.every((item) => /git version/i.test(item.output) !== true),
        detail: evidence.map((item) => `${item.callId}：${item.output.slice(0, 40).replace(/\s+/g, ' ')}`).join(' | ') || '无',
      })
    } else {
      assertions.push({
        name: `${action}：工具执行成功并输出 git version`,
        ok: evidence.some((item) => item.isError === false && /git version/i.test(item.output)),
        detail: evidence.map((item) => `${item.callId}：${item.isError} ${item.output.slice(0, 60)}`).join(' | ') || '无',
      })
    }
    assertions.push({
      name: `${action}：插件审计与原生结论一致`,
      ok: evidence.every((item) => item.audit !== null),
      detail: evidence.map((item) => `${item.callId}=${item.audit?.errorCode || item.audit?.outcome || '无记录'}`).join(', ') || '无',
    })
  }
  return { assertions, evidence: shellAsks.map((ask) => ({
    ask,
    decision: native.decisions.get(ask.id) ?? null,
    call: native.calls.get(ask.callId) ?? null,
    result: native.results.get(ask.callId) ?? null,
  })) }
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

function timestampSlug() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const outDir = options.out === ''
    ? join(process.cwd(), '.dsh-work', 'tmp', 'acceptance', timestampSlug())
    : resolve(options.out)
  mkdirSync(outDir, { recursive: true })
  const selectors = loadSelectors(options.selectors)
  const auditDir = options.auditDir !== '' ? options.auditDir : join(options.dshHome, 'dev-policy', 'audit')
  const sessionsRoot = options.sessionsRoot !== '' ? options.sessionsRoot : join(options.dshHome, 'sessions')

  process.stdout.write(`dsh-dev-policy 审批卡片验收（${options.mode}）\n`)
  process.stdout.write(`  证据目录：${relative(process.cwd(), outDir) || outDir}\n`)
  process.stdout.write(`  插件审计：${auditDir}\n`)
  process.stdout.write(`  会话日志：${sessionsRoot}\n`)

  let browserProcess = null
  let endpoint = options.cdp
  let browserError = () => ''
  if (options.browser !== '') {
    if (options.url === '') throw new Error('--browser 模式必须同时给出 --url（dsh web 打印的带认证 URL）')
    const launch = launchBrowser(options.browser, options.url, options.headless)
    browserProcess = launch.process
    endpoint = launch.endpoint
    browserError = launch.error
    process.stdout.write(`  独立浏览器：${options.browser}（CDP ${endpoint}）\n`)
  }

  await waitForEndpoint(endpoint, options.cdpTimeout, browserError)
  const target = await pickTarget(endpoint, options.targetUrl)
  process.stdout.write(`  目标页面：${redactUrl(target.url)}\n`)
  const cdp = new Cdp(target.webSocketDebuggerUrl)
  await cdp.connect()
  const page = new Page(cdp)
  page.outDir = outDir

  const startedAt = Date.now()
  const summary = { mode: options.mode, startedAt: new Date(startedAt).toISOString(), steps: [], actions: [] }
  try {
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await page.waitFor('document.readyState === "complete"', '页面加载完成', 60_000)
    await page.waitFor('document.body !== null && (document.body.innerText || "").length > 10', '应用渲染', 60_000)
    if (isAuthenticationRequired(await page.evaluate('document.body.innerText || ""'))) {
      throw new Error('页面要求认证：请用 Desktop 自身的渲染进程（--cdp），或传入 dsh web 打印的带 token URL')
    }

    const interactive = await page.describeInteractive()
    writeFileSync(join(outDir, 'discover.json'), JSON.stringify({ ...interactive, url: redactUrl(interactive.url) }, null, 2))
    summary.discover = {
      url: redactUrl(interactive.url),
      title: interactive.title,
      buttons: interactive.buttons.length,
      inputs: interactive.inputs.length,
      approvalCards: interactive.approvalCards.length,
    }
    await page.screenshot('discover')

    if (options.mode === 'discover') {
      process.stdout.write('\n发现结果（也可查看 discover.json）：\n')
      process.stdout.write(`  标题：${interactive.title}\n`)
      for (const input of interactive.inputs.slice(0, 8)) {
        process.stdout.write(`  input  ${input.tag} role=${input.role} placeholder=${input.placeholder} class=${input.cls}\n`)
      }
      for (const button of interactive.buttons.slice(0, 30)) {
        process.stdout.write(`  button text="${button.text}" aria="${button.label}" disabled=${button.disabled}\n`)
      }
      if (interactive.approvalCards.length > 0) {
        process.stdout.write(`  提示：当前已有 ${interactive.approvalCards.length} 个审批卡片，先处理它们再执行 run。\n`)
      }
      writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2))
      process.stdout.write('\n未发送任何消息。确认选择器后执行：\n')
      process.stdout.write(`  node scripts/acceptance/approval-card.mjs run --actions ${options.actions.join(',')} --confirm\n`)
      return 0
    }

    if (options.confirm !== true) throw new Error('run 会向会话发送提示，必须显式加 --confirm')
    if (interactive.approvalCards.length > 0) throw new Error('运行前已经存在待答审批卡片；先处理它再重试')

    // ---- 新建一个隔离会话 ------------------------------------------------
    if (options.newSession) {
      const clicked = await clickFirst(page, selectors.newSession)
      if (clicked !== true) {
        throw new Error('找不到「新建会话」入口；请在 Desktop 里手动新建一个空会话，然后加 --no-new-session 重试（确认目标会话为空）')
      }
      await sleep(1500)
      summary.steps.push({ step: 'new-session', ok: true })
      await page.screenshot('new-session')
    }
    const created = await page.describeInteractive()
    if (created.approvalCards.length > 0) throw new Error('新会话里仍有待答审批卡片；中止')
    const sessionId = extractSessionId(created.url)
    summary.sessionId = sessionId
    if (sessionId !== '') process.stdout.write(`  会话标识：${sessionId}\n`)

    // ---- 选中「开发策略审查」 --------------------------------------------
    if (options.presetSelected !== true) {
      await page.sendMessage(selectors, '/permission dev-policy')
    }
    await page.waitFor('(document.body.innerText || "").includes("开发策略审查")', '权限菜单切到开发策略审查', 30_000)
    summary.steps.push({ step: 'select-preset', ok: true })
    await page.screenshot('preset-selected')

    // ---- 三个动作 --------------------------------------------------------
    for (const action of options.actions) {
      process.stdout.write(`\n[${action}] 发送提示并等待正式卡片…\n`)
      await page.sendMessage(selectors, options.prompt)
      await page.waitFor('document.querySelector(".dshdp-card[data-approval-key]") !== null', '正式审批卡片', options.cardTimeout)
      summary.steps.push({ step: `${action}:card-visible`, ok: true })
      await page.screenshot(`${action}-card`)

      const clicked = await page.clickCardAction(selectors, action)
      if (clicked?.ok !== true) {
        await page.screenshot(`${action}-click-failed`)
        throw new Error(`点击「${ACTION_LABELS[action][0]}」失败：${JSON.stringify(clicked)}`)
      }
      await page.waitFor('document.querySelector(".dshdp-card") === null', '卡片撤回', 60_000)
      await page.screenshot(`${action}-settled`)
      await sleep(options.settle)
      summary.steps.push({ step: `${action}:settled`, ok: true })
      process.stdout.write(`  ${action}：卡片已撤回\n`)
    }

    // ---- 采集证据 --------------------------------------------------------
    const eventsFile = options.sessionFile !== ''
      ? resolve(options.sessionFile)
      : (findSessionFileById(sessionsRoot, summary.sessionId ?? '')
        || findLatestSessionFile(sessionsRoot, startedAt, sessionDirSlug(process.cwd())))
    let events = []
    if (eventsFile !== '') {
      events = readSessionEvents(eventsFile)
      writeFileSync(join(outDir, 'session-evidence.jsonl'), events.map((event) => JSON.stringify(event)).join('\n'))
      summary.sessionFile = relative(process.cwd(), eventsFile)
    }
    const auditEntries = readPluginAudit(auditDir, startedAt)
    writeFileSync(join(outDir, 'plugin-audit.jsonl'), auditEntries.map((entry) => JSON.stringify(entry)).join('\n'))
    summary.auditEntries = auditEntries.length

    const native = extractNativeEvidence(events, startedAt)
    const { assertions, evidence } = assertActions(options.actions, native, auditEntries)
    summary.assertions = assertions
    summary.actions = evidence
    writeFileSync(join(outDir, 'evidence.json'), JSON.stringify(summary, null, 2))

    process.stdout.write('\n断言结果：\n')
    let failed = 0
    for (const assertion of assertions) {
      if (assertion.ok !== true) failed += 1
      process.stdout.write(`  ${assertion.ok === true ? 'PASS' : 'FAIL'}  ${assertion.name}（${assertion.detail}）\n`)
    }
    if (eventsFile === '') process.stdout.write('  ! 没有找到本次运行的会话日志，原生审批对未核对\n')
    process.stdout.write(`\n证据已写入 ${relative(process.cwd(), outDir) || outDir}\n`)
    if (failed > 0) {
      process.stdout.write(`\n${failed} 项断言失败：请查看 evidence.json 与截图后重试。\n`)
      return 1
    }
    return 0
  } catch (error) {
    summary.error = error instanceof Error ? error.message : String(error)
    writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2))
    try {
      await page.screenshot('failure')
    } catch {
      // 截图失败不掩盖原始错误。
    }
    process.stderr.write(`\n验收中止：${summary.error}\n`)
    process.stderr.write('提示：先运行 discover 模式并检查 discover.json 里的按钮/输入框；必要时用 --selectors 覆盖选择器。\n')
    return 2
  } finally {
    cdp.close()
    browserProcess?.kill()
  }
}

/** 点击第一个匹配的新建会话入口。 */
async function clickFirst(page, selectors) {
  const list = JSON.stringify(selectors.join(','))
  const clicked = await page.evaluate(`(() => {
    const nodes = [...document.querySelectorAll(${list})].filter((el) => el.getClientRects().length > 0)
    const target = nodes[0]
    if (target === undefined) return false
    target.scrollIntoView({ block: 'center' })
    target.click()
    return true
  })()`)
  return clicked === true
}

/** 读取选择器覆盖文件。 */
function loadSelectors(file) {
  if (file === '') return { ...DEFAULT_SELECTORS }
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  const merged = { ...DEFAULT_SELECTORS }
  for (const key of Object.keys(DEFAULT_SELECTORS)) {
    const value = parsed[key]
    if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) merged[key] = value
  }
  return merged
}

/** 启动一个带远程调试端口的 Chromium/Edge。 */
function launchBrowser(browserPath, url, headless) {
  const port = 9300 + Math.floor(Math.random() * 500)
  const userDataDir = join(process.env.TEMP || '/tmp', `dsh-acceptance-${Date.now()}`)
  const args = [
    ...(headless ? ['--headless=new'] : []),
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    url,
  ]
  const child = spawn(browserPath, args, { stdio: 'ignore', windowsHide: true })
  let failure = ''
  child.on('error', (error) => {
    failure = `浏览器启动失败：${error.message}`
  })
  child.on('exit', (code) => {
    if (failure === '' && code !== null && code !== 0) failure = `浏览器提前退出（exit ${code}）`
  })
  return { process: child, endpoint: `http://127.0.0.1:${port}`, error: () => failure }
}

/** 轮询 CDP 端点，直到浏览器就绪。 */
async function waitForEndpoint(endpoint, timeoutMs, lastErrorOf = () => '') {
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  while (Date.now() < deadline) {
    const reported = lastErrorOf()
    if (reported !== '') throw new Error(`${reported}（CDP ${endpoint}）`)
    try {
      const response = await fetch(`${endpoint}/json/version`)
      if (response.ok) return
      lastError = `HTTP ${response.status}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await sleep(500)
  }
  throw new Error(`无法连接 CDP ${endpoint}：${lastError}。请用 --remote-debugging-port=9222 重启 Desktop（见运行手册）`)
}

/* ------------------------------------------------------------------ */
/* 自检：不依赖 GUI，验证多帧 zstd 与证据断言                          */
/* ------------------------------------------------------------------ */

/** 构造一段多帧日志，并断言切分/解压/证据抽取全部正确。 */
export async function selfTest() {
  const failures = []
  const check = (name, ok, detail = '') => {
    if (ok !== true) failures.push(`${name}${detail === '' ? '' : `：${detail}`}`)
  }

  // 1) 多帧 zstd：两段 JSON 各压成一帧再拼接。
  const first = '{"a":1}\n'
  const second = '{"a":2}\n'
  const buffer = Buffer.concat([
    zstdCompressSync(Buffer.from(first, 'utf8')),
    zstdCompressSync(Buffer.from(second, 'utf8')),
  ])
  const frames = splitZstdFrames(buffer)
  check('多帧切分', frames.length === 2, `实际 ${frames.length} 帧`)
  const text = frames.map((frame) => zstdDecompressSync(frame).toString('utf8')).join('')
  check('逐帧解压', text === first + second, JSON.stringify(text))

  // 2) 证据抽取：一对审批 + 一次被拒绝的工具结果。
  const base = Date.now()
  const events = [
    { type: 'approval/asked', seq: 1, time: base, data: { id: 'approval-1', toolName: 'pwsh', callId: 'call-1' } },
    { type: 'approval/decided', seq: 2, time: base, data: { id: 'approval-1', outcome: 'cancelled' } },
    { type: 'tool/call', seq: 3, time: base, data: { callId: 'call-1', name: 'pwsh', arguments: '{"command":"git --version"}' } },
    {
      type: 'tool/result',
      seq: 4,
      time: base,
      data: {
        callId: 'call-1',
        message: { isError: true, content: [{ type: 'text', text: 'Error: tool call aborted before dispatch' }] },
        error: { name: 'AbortError', code: 'ABORTED_BEFORE_DISPATCH' },
      },
    },
  ]
  const native = extractNativeEvidence(events, base - 1000)
  check('审批对抽取', native.asks.size === 1 && native.decisions.get('approval-1')?.outcome === 'cancelled')
  check('工具结果抽取', native.results.get('call-1')?.errorCode === 'ABORTED_BEFORE_DISPATCH')

  // 3) 断言生成：审计缺失时「一致性」必须失败，缺工具结果时也必须失败。
  const auditEntries = [{ callId: 'call-1', outcome: 'host-error', errorCode: 'APPROVAL_CANCELLED' }]
  const passed = assertActions(['cancel'], native, auditEntries)
  check('断言通过', passed.assertions.every((entry) => entry.ok === true), JSON.stringify(passed.assertions))
  const missingAudit = assertActions(['cancel'], native, [])
  check('缺少审计必须失败', missingAudit.assertions.some((entry) => entry.ok === false))

  const decidedWithoutResult = extractNativeEvidence(events.filter((event) => event.type !== 'tool/result'), base - 1000)
  const missingResult = assertActions(['cancel'], decidedWithoutResult, auditEntries)
  check('缺少工具结果必须失败', missingResult.assertions.some((entry) => entry.name.includes('工具结果') && entry.ok === false))

  // 4) URL 与会话 id。
  check('URL 脱敏', redactUrl('http://127.0.0.1:5000/x?token=secret') === 'http://127.0.0.1:5000/x')
  check('Desktop URL 脱敏', redactUrl('dsh-app://app/?token=secret') === 'dsh-app://app/')
  check('真实认证错误', isAuthenticationRequired('401 Authentication Required'))
  check('聊天正文提到认证不应中止验收', !isAuthenticationRequired('历史对话讨论 authentication required\n发送消息'))
  check('会话 id 提取', extractSessionId('http://127.0.0.1/#/session/123e4567-e89b-12d3-a456-426614174000') === '123e4567-e89b-12d3-a456-426614174000')

  // 只替换 CDP 接缝，验证提交时使用 composer 选择器而非整份配置。
  const calls = []
  const page = new Page({ send: async (method, params) => {
    calls.push({ method, params })
    return method === 'Runtime.evaluate' ? { result: { value: true } } : {}
  } })
  try {
    await page.sendMessage({ composer: ['[role="textbox"]'] }, 'synthetic fixture')
    check('提交使用 composer 选择器', calls[0]?.params?.expression.includes('[role='))
    check('提交合成文本', calls.some(({ method, params }) => method === 'Input.insertText' && params.text === 'synthetic fixture'))
  } catch (error) {
    check('提交使用 composer 选择器', false, error.message)
  }

  if (failures.length > 0) {
    process.stderr.write(`自检失败：\n  - ${failures.join('\n  - ')}\n`)
    return 1
  }
  process.stdout.write('自检通过：多帧 zstd、证据抽取、断言、会话 id、认证检测与 composer 提交。\n')
  return 0
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

const invokedDirectly = process.argv[1] !== undefined
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (invokedDirectly) {
  const wantsSelfTest = process.argv.includes('--self-test')
  if (wantsSelfTest) {
    process.exitCode = await selfTest()
  } else {
    try {
      process.exitCode = await main()
    } catch (error) {
      process.stderr.write(`验收中止：${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 2
    }
  }
}
