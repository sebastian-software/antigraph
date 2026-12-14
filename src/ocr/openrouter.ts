import type { OcrBackend, OcrRequest } from './types'

import { cleanupOcrText } from './text-cleanup'

export const OPENROUTER_DEFAULTS = {
  baseUrl: 'https://openrouter.ai/api/v1',
  model: 'nvidia/nemotron-3.5-super-vl:free'
} as const
export const FALLBACK_MODELS: readonly string[] = [
  'google/gemma-4-31b-it:free',
  'meta/muse-ember-1.1:free'
]
const PER_REQUEST_TIMEOUT_MS = 120_000
const OVERALL_DEADLINE_MS = 600_000
const MAX_ATTEMPTS_PER_MODEL = 5
const MAX_TOKENS = 32_768
export interface OpenRouterBackendOptions {
  baseUrl?: string
  model?: string
  apiKey?: string
}
interface OpenAIChatCompletionResponse {
  choices?: Array<{
    finish_reason?: string
    message?: { content?: Array<{ text?: string }> | null | string }
  }>
  error?: { message?: string } | string
  usage?: {
    completion_tokens?: number
    completion_tokens_details?: { reasoning_tokens?: number }
    reasoning_tokens?: number
  }
}
type AttemptErrorKind = 'deadline' | 'fatal' | 'next-model' | 'retryable'
class AttemptError extends Error {
  constructor(
    message: string,
    readonly kind: AttemptErrorKind,
    readonly options: { reason?: string; retryAfterMs?: null | number } = {}
  ) {
    super(message)
  }
}
interface AttemptContext {
  apiKey: string
  baseUrl: string
  deadlineAt: number
  model: string
  req: OcrRequest
}
function redact(text: string, apiKey: string): string {
  if (apiKey.length === 0) return text
  return text.replaceAll(apiKey, '[redacted]')
}
const retryable = (message: string, reason = 'retryable'): AttemptError =>
  new AttemptError(message, 'retryable', { reason })
const nextModel = (message: string, reason = 'next-model'): AttemptError =>
  new AttemptError(message, 'next-model', { reason })
function providerMessageFromBodyText(text: string, apiKey: string): string {
  const trimmed = text.trim()
  if (trimmed.length === 0) return 'unknown error'
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: string } | string
    }
    const errorValue = parsed.error
    const rawMessage =
      typeof errorValue === 'string' ? errorValue : errorValue?.message
    if (rawMessage !== undefined && rawMessage.length > 0) {
      return redact(rawMessage, apiKey)
    }
  } catch {
    return redact(trimmed.replaceAll(/\s+/g, ' ').slice(0, 200), apiKey)
  }
  return redact(trimmed.replaceAll(/\s+/g, ' ').slice(0, 200), apiKey)
}
const deadlineError = (ctx: AttemptContext): AttemptError =>
  new AttemptError(
    `OpenRouter overall deadline exceeded after ${OVERALL_DEADLINE_MS}ms (model: ${ctx.model})`,
    'deadline'
  )
function abortAttemptError(
  error_: unknown,
  ctx: AttemptContext,
  abortKind: 'deadline' | 'timeout' | null
): AttemptError {
  if (abortKind === 'deadline' || Date.now() >= ctx.deadlineAt)
    return deadlineError(ctx)
  if (abortKind === 'timeout')
    return retryable(`OpenRouter timed out (model: ${ctx.model})`, 'timeout')
  const message = error_ instanceof Error ? error_.message : 'network error'
  return retryable(
    `OpenRouter network error (model: ${ctx.model}): ${redact(message, ctx.apiKey)}`,
    'network error'
  )
}
async function fetchOnce(
  ctx: AttemptContext,
  controller: AbortController,
  abortState: { kind: 'deadline' | 'timeout' | null }
): Promise<Response> {
  const dataUrl = `data:${ctx.req.mimeType};base64,${ctx.req.imageBuffer.toString('base64')}`
  const content = [
    { type: 'image_url', image_url: { url: dataUrl } },
    { text: ctx.req.prompt, type: 'text' }
  ]
  const payload = {
    max_tokens: MAX_TOKENS,
    messages: [{ content, role: 'user' }],
    model: ctx.model,
    stream: false,
    temperature: 0
  }
  try {
    return await fetch(`${ctx.baseUrl}/chat/completions`, {
      body: JSON.stringify(payload),
      headers: {
        authorization: `Bearer ${ctx.apiKey}`,
        'content-type': 'application/json'
      },
      method: 'POST',
      signal: controller.signal
    })
  } catch (error_) {
    throw abortAttemptError(error_, ctx, abortState.kind)
  }
}
function throwForErrorStatus(
  ctx: AttemptContext,
  res: Response,
  bodyText: string
): never {
  const providerMessage = providerMessageFromBodyText(bodyText, ctx.apiKey)
  const lowered = bodyText.toLowerCase()
  const isDailyLimit =
    res.status === 429 &&
    (lowered.includes('openrouter_free_tier_daily') ||
      lowered.includes('free-models-per-day'))
  const reset = res.headers.get('x-ratelimit-reset')
  const resetText = reset === null ? '' : ` (X-RateLimit-Reset: ${reset})`
  const upstream = lowered.includes('upstream_provider_shared_pool')
  const noEndpoints = lowered.includes('no endpoints')
  const reason = `HTTP ${res.status}${upstream ? ' upstream' : ''}${noEndpoints ? ' no endpoints' : ''}`
  const retryRaw = res.headers.get('retry-after')
  const retrySeconds = retryRaw === null ? Number.NaN : Number(retryRaw)
  const retryAfterMs = Number.isFinite(retrySeconds)
    ? Math.min(Math.max(retrySeconds, 0) * 1000, 60_000)
    : null
  let message = `OpenRouter ${res.status} for model ${ctx.model}: ${providerMessage}`
  let kind: AttemptErrorKind = 'fatal'
  if (isDailyLimit)
    message = `OpenRouter daily free limit is exhausted (429, model: ${ctx.model})${resetText}: ${providerMessage}`
  else if (res.status === 429 && upstream) kind = 'next-model'
  else if (res.status === 404 || noEndpoints) kind = 'next-model'
  else if (res.status === 429 || res.status >= 500) kind = 'retryable'
  throw new AttemptError(message, kind, { reason, retryAfterMs })
}
function lengthReason(usage: OpenAIChatCompletionResponse['usage']): string {
  const reasoningTokens =
    usage?.completion_tokens_details?.reasoning_tokens ??
    usage?.reasoning_tokens
  const parts: string[] = []
  if (usage?.completion_tokens !== undefined)
    parts.push(`completion_tokens=${usage.completion_tokens}`)
  if (reasoningTokens !== undefined)
    parts.push(`reasoning_tokens=${reasoningTokens}`)
  return `finish_reason length${parts.length === 0 ? '' : ` ${parts.join(' ')}`}`
}
function validateSuccessBody(ctx: AttemptContext, bodyText: string): string {
  let body: null | OpenAIChatCompletionResponse
  try {
    body = JSON.parse(bodyText) as OpenAIChatCompletionResponse
  } catch {
    body = null
  }
  if (body === null)
    throw retryable(`OpenRouter invalid JSON (model: ${ctx.model})`)
  if (body.error !== undefined)
    throw retryable(
      `OpenRouter error for model ${ctx.model}: ${providerMessageFromBodyText(bodyText, ctx.apiKey)}`,
      'error'
    )
  const choice = body.choices?.[0]
  if (choice?.finish_reason === 'length') {
    const reason = lengthReason(body.usage)
    throw nextModel(`OpenRouter ${reason} (model: ${ctx.model})`, reason)
  }
  const rawContent = choice?.message?.content
  const textContent =
    typeof rawContent === 'string'
      ? rawContent
      : Array.isArray(rawContent)
        ? rawContent.map((part) => part.text ?? '').join('')
        : ''
  const cleaned = cleanupOcrText(textContent)
  if (cleaned.trim().length === 0)
    throw nextModel(
      `OpenRouter empty content (model: ${ctx.model})`,
      'empty content'
    )
  return cleaned
}
async function attemptOnce(ctx: AttemptContext): Promise<string> {
  const remainingAtStart = ctx.deadlineAt - Date.now()
  if (remainingAtStart <= 0) throw deadlineError(ctx)
  const controller = new AbortController()
  const abortState: { kind: 'deadline' | 'timeout' | null } = { kind: null }
  const timer = setTimeout(
    () => {
      abortState.kind = Date.now() >= ctx.deadlineAt ? 'deadline' : 'timeout'
      controller.abort()
    },
    Math.min(PER_REQUEST_TIMEOUT_MS, remainingAtStart)
  )
  try {
    const res = await fetchOnce(ctx, controller, abortState)
    let bodyText: string
    try {
      bodyText = await res.text()
    } catch (error_) {
      throw abortAttemptError(error_, ctx, abortState.kind)
    }
    if (!res.ok) throwForErrorStatus(ctx, res, bodyText)
    return validateSuccessBody(ctx, bodyText)
  } finally {
    clearTimeout(timer)
  }
}
type ModelOutcome = { ok: false; reason: string } | { ok: true; text: string }
async function runModelAttempts(ctx: AttemptContext): Promise<ModelOutcome> {
  let lastReason = 'unknown error'
  for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_MODEL; attempt += 1) {
    if (Date.now() >= ctx.deadlineAt) throw deadlineError(ctx)
    try {
      return { ok: true, text: await attemptOnce(ctx) }
    } catch (error_) {
      if (!(error_ instanceof AttemptError)) throw error_
      if (error_.kind === 'deadline' || error_.kind === 'fatal') throw error_
      lastReason = error_.options.reason ?? error_.kind
      if (error_.kind === 'next-model' || attempt >= MAX_ATTEMPTS_PER_MODEL)
        break
      const remaining = ctx.deadlineAt - Date.now()
      if (remaining <= 0) throw deadlineError(ctx)
      const delay = Math.min(
        error_.options.retryAfterMs ?? 1000 * 2 ** (attempt - 1),
        remaining
      )
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delay)
      })
      if (Date.now() >= ctx.deadlineAt) throw deadlineError(ctx)
    }
  }
  return { ok: false, reason: lastReason }
}
export function createOpenRouterBackend(
  options: OpenRouterBackendOptions = {}
): OcrBackend {
  const baseUrl = (options.baseUrl ?? OPENROUTER_DEFAULTS.baseUrl).replace(
    /\/{1,16}$/,
    ''
  )
  const primaryModel = options.model ?? OPENROUTER_DEFAULTS.model
  const models = [...new Set([primaryModel, ...FALLBACK_MODELS])]
  return {
    name: `openrouter:${primaryModel}`,
    async transcribe(req: OcrRequest) {
      const apiKey = options.apiKey ?? process.env.OPENROUTER_API_KEY ?? ''
      if (apiKey.length === 0) {
        throw new Error(
          'OpenRouter API key not set: set OPENROUTER_API_KEY environment variable.'
        )
      }
      const baseCtx = {
        apiKey,
        baseUrl,
        deadlineAt: Date.now() + OVERALL_DEADLINE_MS,
        req
      }
      const failures: string[] = []
      try {
        for (const model of models) {
          if (failures.length > 0)
            console.error(`[openrouter] falling back to ${model}`)
          const outcome = await runModelAttempts({ ...baseCtx, model })
          if (outcome.ok) return outcome.text
          failures.push(`${model}: ${redact(outcome.reason, apiKey)}`)
        }
      } catch (error_) {
        if (!(error_ instanceof AttemptError)) throw error_
        const msg =
          error_.kind === 'deadline'
            ? `OpenRouter overall deadline exceeded after ${OVERALL_DEADLINE_MS}ms (failed: ${failures.join('; ')})`
            : redact(error_.message, apiKey)
        throw new Error(msg, { cause: error_ })
      }
      throw new Error(`OpenRouter all models failed: ${failures.join('; ')}`)
    }
  }
}
