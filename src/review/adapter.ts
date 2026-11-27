/**
 * Reviewer 的 Provider 适配器。
 *
 * 设计 §3.3：「独立 Reviewer 使用部署选定的 Provider、模型和固定版本提示词。初版只做
 * 一次结构化推理，建议默认超时 15 秒、重试 0 次。」
 *
 * 这里只通过宿主的 `ctx.llm.stream()` 发起一次请求：
 *   - 没有重试、没有工具、没有会话历史、不写任何 Session 日志
 *   - 超时与调用方的取消信号合并，任何一方先触发就结束本次推理
 *   - 模型返回的文本原样交给 `protocol.ts` 校验，本模块不做任何解释
 */

import type { ReviewProviderFailure, ReviewProviderRequest, ReviewProviderResult } from './contracts.js'

/** Reviewer 的 Provider 接口；测试注入替身，生产使用 `ctx.llm.stream()`。 */
export interface ReviewProvider {
  /** 发起一次推理，返回模型原始文本。 */
  review: (request: ReviewProviderRequest) => Promise<ReviewProviderResult>
}

/** 组合取消信号：`AbortSignal.any` 可用时直接用它，否则手动转发。 */
export function combineSignals(signals: AbortSignal[]): { signal: AbortSignal; dispose: () => void } {
  const anyFunction = (AbortSignal as any).any
  if (typeof anyFunction === 'function') {
    try {
      return { signal: anyFunction.call(AbortSignal, signals), dispose: () => {} }
    } catch {
      // 落到手动实现。
    }
  }
  const controller = new AbortController()
  const listeners: Array<() => void> = []
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason)
      break
    }
    const onAbort = (): void => controller.abort(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    listeners.push(() => signal.removeEventListener('abort', onAbort))
  }
  return {
    signal: controller.signal,
    dispose: () => {
      for (const off of listeners) off()
      listeners.length = 0
    },
  }
}

/** 一个超时信号及其清理函数。 */
interface TimeoutSignal {
  signal: AbortSignal
  dispose: () => void
}

/** 创建超时信号；`dispose` 负责清掉计时器，避免拖住事件循环。 */
export function createTimeoutSignal(timeoutMs: number): TimeoutSignal {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new Error('review-timeout'))
  }, Math.max(1, Math.round(timeoutMs)))
  // 计时器不应单独让进程保持存活；`unref` 只在 Node 上存在，浏览器/测试替身里没有。
  const unref = (timer as any).unref
  if (typeof unref === 'function') unref.call(timer)
  return {
    signal: controller.signal,
    dispose: () => clearTimeout(timer),
  }
}

/**
 * 用宿主的 `ctx.llm` 构造 Provider。
 *
 * `ctx.llm` 不存在时返回 `null`；调用方据此把请求判为「Provider 不可用」并走人工应答。
 */
export function createLlmReviewProvider(ctx: any): ReviewProvider | null {
  const llm = readService(ctx, 'llm')
  if (llm === null || typeof llm.stream !== 'function') return null
  return {
    async review(request: ReviewProviderRequest): Promise<ReviewProviderResult> {
      const options = {
        provider: request.provider,
        model: request.model,
        system: request.system,
        messages: request.messages,
        temperature: 0,
        signal: request.signal,
        sessionId: request.sessionId,
        purpose: 'dev-policy-review',
      }
      let stream: any
      try {
        stream = llm.stream(options)
      } catch (error) {
        return failureOf(error, request)
      }
      return readStream(stream, request)
    },
  }
}

/**
 * 读取流式响应，收集文本增量并确认终止状态。
 *
 * 只接受「零或多个推理块 + 一个正常结束的 stop」；`error`、`aborted`、缺少终止块、
 * 流里出现非文本输出都算 Provider 失败，交给调用方回落人工应答。
 */
async function readStream(stream: any, request: ReviewProviderRequest): Promise<ReviewProviderResult> {
  if (stream === null || stream === undefined) {
    return { ok: false, failure: 'provider-error', message: '模型服务没有返回流' }
  }
  const iterator = typeof stream[Symbol.asyncIterator] === 'function' || typeof stream[Symbol.iterator] === 'function'
    ? stream
    : null
  if (iterator === null) {
    return { ok: false, failure: 'provider-error', message: '模型服务返回的对象不可迭代' }
  }

  let text = ''
  let finished = false
  try {
    for await (const chunk of iterator) {
      if (finished) {
        return { ok: false, failure: 'provider-error', message: '模型在终止块之后继续输出' }
      }
      const type = typeof chunk?.type === 'string' ? chunk.type : ''
      if (type === 'text-delta') {
        text += typeof chunk.text === 'string' ? chunk.text : ''
        continue
      }
      if (type === 'reasoning-delta' || type === 'block-start' || type === 'block-end') continue
      if (type === 'usage') continue
      if (type === 'tool-call-delta') {
        return { ok: false, failure: 'invalid-response', message: '模型返回了工具调用而不是决定' }
      }
      if (type === 'finish') {
        finished = true
        const reason = chunk.reason
        const kind = typeof reason?.kind === 'string' ? reason.kind : ''
        if (kind === 'stop') continue
        const error = reason?.failure ?? reason?.error ?? reason
        return failureOf(error, request)
      }
    }
  } catch (error) {
    return failureOf(error, request)
  }
  if (!finished) {
    return failureOf(new Error('模型流没有给出终止块'), request, 'provider-error')
  }
  return { ok: true, text }
}

/** 把异常归类成超时、取消或 Provider 失败。 */
function failureOf(
  error: unknown,
  request: ReviewProviderRequest,
  fallback: ReviewProviderFailure = 'provider-error',
): ReviewProviderResult {
  const record = error !== null && typeof error === 'object' ? error as Record<string, unknown> : null
  const message = error instanceof Error
    ? error.message
    : typeof record?.message === 'string'
      ? record.message
      : String(error ?? '')
  if (request.signal?.aborted === true) {
    const reason = (request.signal as any).reason
    const text = reason instanceof Error ? reason.message : String(reason ?? '')
    if (text.includes('review-timeout')) return { ok: false, failure: 'timeout', message: '复核推理超时' }
    return { ok: false, failure: 'cancelled', message: '复核推理被取消' }
  }
  return {
    ok: false,
    failure: fallback,
    message: message === '' ? '复核推理失败' : message.slice(0, 200),
  }
}

/** 从上下文里取一个服务；取不到或抛错时返回 `null`。 */
function readService(ctx: any, name: string): any {
  if (ctx === null || ctx === undefined) return null
  try {
    const value = typeof ctx.get === 'function' ? ctx.get(name) : undefined
    return value === undefined ? null : value
  } catch {
    return null
  }
}
