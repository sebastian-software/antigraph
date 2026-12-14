import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { createOpenRouterBackend } from './openrouter'

const FAKE_KEY = 'sk-test-fake-openrouter-key'
const DEFAULT_MODEL = 'nvidia/nemotron-3.5-super-vl:free'
const FALLBACK_1 = 'google/gemma-4-31b-it:free'
const FALLBACK_2 = 'meta/muse-ember-1.1:free'

function request() {
  return {
    imageBuffer: Buffer.from('fake-image'),
    mimeType: 'image/png',
    prompt: 'Label each glyph'
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
    status
  })
}

function successResponse(content: string): Response {
  return jsonResponse({
    choices: [{ finish_reason: 'stop', message: { content } }]
  })
}

function errorResponse(
  status: number,
  message: string,
  headers?: Record<string, string>
): Response {
  const init: { headers: Record<string, string>; status: number } = {
    headers: { 'content-type': 'application/json', ...headers },
    status
  }
  return new Response(JSON.stringify({ error: { message } }), init)
}

function rateLimitedResponse(
  errorFields: Record<string, string>,
  headers: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify({ error: errorFields }), {
    headers: { 'content-type': 'application/json', ...headers },
    status: 429
  })
}

function requestedModels(fetchMock: {
  mock: { calls: readonly unknown[][] }
}): string[] {
  return fetchMock.mock.calls.map((call) => {
    const init = call[1] as RequestInit
    const body = JSON.parse(init.body as string) as { model: string }
    return body.model
  })
}

async function advanceAndExpectReject(
  promise: Promise<string>,
  ms: number,
  pattern: RegExp
): Promise<void> {
  promise.catch(() => null)
  await vi.advanceTimersByTimeAsync(ms)
  await expect(promise).rejects.toThrow(pattern)
}

async function advanceAndCaptureError(
  promise: Promise<string>,
  ms: number
): Promise<Error> {
  promise.catch(() => null)
  await vi.advanceTimersByTimeAsync(ms)
  return promise.then(
    () => new Error('expected promise to reject'),
    (error_: unknown) => error_ as Error
  )
}

function hangingFetch(url: string, init?: RequestInit): Promise<Response> {
  void url
  return new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      reject(new Error('The operation was aborted'))
    })
  })
}

describe('createOpenRouterBackend', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubEnv('OPENROUTER_API_KEY', FAKE_KEY)
    vi.spyOn(console, 'error').mockImplementation(() => {
      void 0
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.resetAllMocks()
    vi.restoreAllMocks()
  })

  test('success path: valid response is cleaned and returned', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(successResponse('  A  \n12\nB '))
    )
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend()
    const result = await backend.transcribe(request())

    expect(result).toBe('A\nB')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit
    ]
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions')
    const headers = init.headers as Record<string, string>
    expect(headers.authorization).toBe(`Bearer ${FAKE_KEY}`)
    const body = JSON.parse(init.body as string) as {
      max_tokens: number
      model: string
    }
    expect(body.model).toBe(DEFAULT_MODEL)
    expect(body.max_tokens).toBe(32_768)
  })

  test('missing key: throws clear error when OPENROUTER_API_KEY is not set', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', '')
    const fetchMock = vi.fn(() => Promise.resolve(successResponse('A')))
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend()
    await expect(backend.transcribe(request())).rejects.toThrow(
      /OPENROUTER_API_KEY/
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('401: immediate throw with no retry', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(errorResponse(401, 'invalid credentials'))
    )
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend()
    await advanceAndExpectReject(backend.transcribe(request()), 60_000, /401/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test('404: no retry, moves to next fallback model and logs to stderr', async () => {
    const fetchMock = vi
      .fn(() => Promise.resolve(successResponse('Z')))
      .mockResolvedValueOnce(errorResponse(404, 'model not found'))
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend()
    await expect(backend.transcribe(request())).resolves.toBe('Z')

    expect(requestedModels(fetchMock)).toStrictEqual([
      DEFAULT_MODEL,
      FALLBACK_1
    ])
    expect(console.error).toHaveBeenCalledWith(
      `[openrouter] falling back to ${FALLBACK_1}`
    )
  })

  test('"no endpoints" in body: no retry, moves to next fallback model', async () => {
    const fetchMock = vi
      .fn(() => Promise.resolve(successResponse('Y')))
      .mockResolvedValueOnce(
        errorResponse(500, 'No endpoints available for this model')
      )
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend()
    await expect(backend.transcribe(request())).resolves.toBe('Y')
    expect(requestedModels(fetchMock)).toStrictEqual([
      DEFAULT_MODEL,
      FALLBACK_1
    ])
  })

  test('429 then success: honours Retry-After capped at 60s', async () => {
    const fetchMock = vi
      .fn(() => Promise.resolve(successResponse('Q')))
      .mockResolvedValueOnce(
        errorResponse(429, 'rate limited', { 'retry-after': '90' })
      )
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend()
    const promise = backend.transcribe(request())

    await vi.advanceTimersByTimeAsync(59_999)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    await expect(promise).resolves.toBe('Q')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(requestedModels(fetchMock)).toStrictEqual([
      DEFAULT_MODEL,
      DEFAULT_MODEL
    ])
  })

  test('429 daily limit via limit_source: immediate fatal, no retry/fallback, includes reset, no key', async () => {
    const reset = '2026-12-14T00:00:00.000Z'
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        rateLimitedResponse(
          {
            limit_source: 'openrouter_free_tier_daily',
            message: 'Daily limit exceeded'
          },
          { 'x-ratelimit-reset': reset }
        )
      )
    )
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend()
    const error = await advanceAndCaptureError(
      backend.transcribe(request()),
      60_000
    )
    expect(error.message).toMatch(/daily free limit is exhausted/i)
    expect(error.message).toContain(reset)
    expect(error.message).not.toContain(FAKE_KEY)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(requestedModels(fetchMock)).toStrictEqual([DEFAULT_MODEL])
  })

  test('429 daily limit via free-models-per-day message: immediate fatal with no retry/fallback', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        errorResponse(
          429,
          'Rate limit exceeded: free-models-per-day limit reached'
        )
      )
    )
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend()
    const error = await advanceAndCaptureError(
      backend.transcribe(request()),
      60_000
    )
    expect(error.message).toMatch(/daily free limit is exhausted/i)
    expect(error.message).not.toContain(FAKE_KEY)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(requestedModels(fetchMock)).toStrictEqual([DEFAULT_MODEL])
  })

  test('429 upstream_provider_shared_pool: skips retries on model and moves to next model', async () => {
    const fetchMock = vi
      .fn(() => Promise.resolve(successResponse('U')))
      .mockResolvedValueOnce(
        rateLimitedResponse({
          limit_source: 'upstream_provider_shared_pool',
          message: 'Shared upstream pool exhausted'
        })
      )
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend()
    await expect(backend.transcribe(request())).resolves.toBe('U')
    expect(requestedModels(fetchMock)).toStrictEqual([
      DEFAULT_MODEL,
      FALLBACK_1
    ])
    expect(console.error).toHaveBeenCalledWith(
      `[openrouter] falling back to ${FALLBACK_1}`
    )
  })

  test('5xx then fallback model: retries 5 attempts then falls back', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(successResponse('M')))
    for (let i = 0; i < 5; i += 1) {
      fetchMock.mockResolvedValueOnce(errorResponse(503, 'unavailable'))
    }
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend()
    const promise = backend.transcribe(request())
    await vi.advanceTimersByTimeAsync(15_000)
    await expect(promise).resolves.toBe('M')

    expect(fetchMock).toHaveBeenCalledTimes(6)
    expect(requestedModels(fetchMock)).toStrictEqual([
      DEFAULT_MODEL,
      DEFAULT_MODEL,
      DEFAULT_MODEL,
      DEFAULT_MODEL,
      DEFAULT_MODEL,
      FALLBACK_1
    ])
    expect(console.error).toHaveBeenCalledWith(
      `[openrouter] falling back to ${FALLBACK_1}`
    )
  })

  test('all models fail: clear error listing all models attempted', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(errorResponse(500, 'provider down'))
    )
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend()
    const error = await advanceAndCaptureError(
      backend.transcribe(request()),
      45_000
    )
    expect(error.message).toContain(DEFAULT_MODEL)
    expect(error.message).toContain(FALLBACK_1)
    expect(error.message).toContain(FALLBACK_2)
    expect(error.message).toContain(`${DEFAULT_MODEL}: HTTP 500`)
    expect(error.message).toContain(`${FALLBACK_1}: HTTP 500`)
    expect(error.message).toContain(`${FALLBACK_2}: HTTP 500`)
    expect(error.message).not.toContain(FAKE_KEY)
    expect(requestedModels(fetchMock)).toStrictEqual([
      ...Array.from({ length: 5 }, () => DEFAULT_MODEL),
      ...Array.from({ length: 5 }, () => FALLBACK_1),
      ...Array.from({ length: 5 }, () => FALLBACK_2)
    ])
  })

  test('empty content after cleanup: goes to next model without retrying', async () => {
    const fetchMock = vi
      .fn(() => Promise.resolve(successResponse('E')))
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [{ finish_reason: 'stop', message: { content: null } }]
        })
      )
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend()
    await expect(backend.transcribe(request())).resolves.toBe('E')
    expect(requestedModels(fetchMock)).toStrictEqual([
      DEFAULT_MODEL,
      FALLBACK_1
    ])
  })

  test('empty content on all models: one attempt per model, then fails', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          choices: [{ finish_reason: 'stop', message: { content: null } }]
        })
      )
    )
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend()
    await advanceAndExpectReject(
      backend.transcribe(request()),
      60_000,
      /empty content/
    )
    expect(requestedModels(fetchMock)).toStrictEqual([
      DEFAULT_MODEL,
      FALLBACK_1,
      FALLBACK_2
    ])
  })

  test('finish_reason "length": goes to next model without retrying, never success on that model', async () => {
    const fetchMock = vi
      .fn(() => Promise.resolve(successResponse('L')))
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [{ finish_reason: 'length', message: { content: 'A' } }]
        })
      )
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend()
    await expect(backend.transcribe(request())).resolves.toBe('L')
    expect(requestedModels(fetchMock)).toStrictEqual([
      DEFAULT_MODEL,
      FALLBACK_1
    ])
  })

  test('finish_reason "length" on all models: one attempt per model, then fails', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          choices: [{ finish_reason: 'length', message: { content: 'A' } }]
        })
      )
    )
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend()
    const error = await advanceAndCaptureError(
      backend.transcribe(request()),
      60_000
    )
    expect(error.message).toContain('length')
    expect(error.message).toContain(`${DEFAULT_MODEL}: finish_reason length`)
    expect(error.message).toContain(`${FALLBACK_1}: finish_reason length`)
    expect(error.message).toContain(`${FALLBACK_2}: finish_reason length`)
    expect(error.message).not.toContain(FAKE_KEY)
    expect(requestedModels(fetchMock)).toStrictEqual([
      DEFAULT_MODEL,
      FALLBACK_1,
      FALLBACK_2
    ])
  })

  test('all models fail: lists short reason per model with length usage and HTTP 429 upstream', async () => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string) as { model: string }
      if (body.model === DEFAULT_MODEL) {
        return Promise.resolve(
          jsonResponse({
            choices: [{ finish_reason: 'length', message: { content: 'A' } }],
            usage: {
              completion_tokens: 32_768,
              completion_tokens_details: { reasoning_tokens: 1234 }
            }
          })
        )
      }
      if (body.model === FALLBACK_1) {
        return Promise.resolve(
          rateLimitedResponse({
            limit_source: 'upstream_provider_shared_pool',
            message: 'Shared upstream pool exhausted'
          })
        )
      }
      return Promise.resolve(
        jsonResponse({
          choices: [{ finish_reason: 'length', message: { content: 'B' } }],
          usage: { completion_tokens: 100, reasoning_tokens: 7 }
        })
      )
    })
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend()
    const error = await advanceAndCaptureError(
      backend.transcribe(request()),
      60_000
    )
    expect(error.message).toContain(
      `${DEFAULT_MODEL}: finish_reason length completion_tokens=32768 reasoning_tokens=1234; ${FALLBACK_1}: HTTP 429 upstream; ${FALLBACK_2}: finish_reason length completion_tokens=100 reasoning_tokens=7`
    )
    expect(error.message).not.toContain(FAKE_KEY)
    expect(requestedModels(fetchMock)).toStrictEqual([
      DEFAULT_MODEL,
      FALLBACK_1,
      FALLBACK_2
    ])
  })

  test('key never in errors', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(errorResponse(401, `bad key ${FAKE_KEY} rejected`))
    )
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend()
    const error: unknown = await backend.transcribe(request()).then(
      () => null,
      (error_: unknown) => error_
    )
    expect(error).toBeInstanceOf(Error)
    const message = (error as Error).message
    expect(message).not.toContain(FAKE_KEY)
    expect(message).toContain('401')
    expect(message).toContain(DEFAULT_MODEL)
  })

  test('per-request timeout: AbortController + 120s timeout is respected', async () => {
    let call = 0
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      call += 1
      if (call === 1) return hangingFetch(url, init)
      return Promise.resolve(successResponse('T'))
    })
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend()
    const promise = backend.transcribe(request())
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    await expect(promise).resolves.toBe('T')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  test('overall deadline: ~10 minute deadline throws clear error and aborts in-flight request', async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) =>
      hangingFetch(url, init)
    )
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend()
    await advanceAndExpectReject(
      backend.transcribe(request()),
      600_000,
      /deadline/
    )
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  test('explicit model deduplication: fallback model passed via --model is not tried twice', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(errorResponse(500, 'provider down'))
    )
    vi.stubGlobal('fetch', fetchMock)

    const backend = createOpenRouterBackend({ model: FALLBACK_1 })
    await advanceAndExpectReject(
      backend.transcribe(request()),
      60_000,
      /all models failed/
    )

    const models = requestedModels(fetchMock)
    expect(new Set(models)).toStrictEqual(new Set([FALLBACK_1, FALLBACK_2]))
    expect(models.filter((m) => m === FALLBACK_1)).toHaveLength(5)
    expect(models.filter((m) => m === FALLBACK_2)).toHaveLength(5)
  })
})
