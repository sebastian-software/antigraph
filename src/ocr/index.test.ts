import { afterEach, describe, expect, test, vi } from 'vitest'

import { createOcrBackend, OCR_ENGINES } from './index'

describe('createOcrBackend', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  test('picks the ollama backend for engine=ollama', () => {
    const backend = createOcrBackend('ollama')
    expect(backend.name).toMatch(/^ollama:/)
  })

  test('picks the mlx backend for engine=mlx', () => {
    const backend = createOcrBackend('mlx')
    expect(backend.name).toMatch(/^mlx:/)
  })

  test('honours model override for ollama', () => {
    const backend = createOcrBackend('ollama', { model: 'qwen2.5vl' })
    expect(backend.name).toBe('ollama:qwen2.5vl')
  })

  test('honours model override for mlx', () => {
    const backend = createOcrBackend('mlx', {
      model: 'mlx-community/MonkeyOCR-3B'
    })
    expect(backend.name).toBe('mlx:mlx-community/MonkeyOCR-3B')
  })

  test('picks the openrouter backend for engine=openrouter', () => {
    const backend = createOcrBackend('openrouter')
    expect(backend.name).toMatch(/^openrouter:/)
    expect(backend.name).toBe('openrouter:nvidia/nemotron-3.5-super-vl:free')
  })

  test('honours model override for openrouter', () => {
    const backend = createOcrBackend('openrouter', {
      model: 'google/gemma-4-31b-it:free'
    })
    expect(backend.name).toBe('openrouter:google/gemma-4-31b-it:free')
  })

  test('openrouter ignores baseUrl and still requests openrouter.ai', async () => {
    const fetchMock = vi.fn((_url: string) =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { content: 'A' } }]
          }),
          { headers: { 'content-type': 'application/json' }, status: 200 }
        )
      )
    )
    vi.stubGlobal('fetch', fetchMock)
    const backend = createOcrBackend('openrouter', {
      apiKey: 'sk-test-fake-openrouter-key',
      baseUrl: 'http://example.invalid'
    })
    await expect(
      backend.transcribe({
        imageBuffer: Buffer.from('fake-image'),
        mimeType: 'image/png',
        prompt: 'Label each glyph'
      })
    ).resolves.toBe('A')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const url = fetchMock.mock.calls[0]?.[0]
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions')
  })

  test('picks a CLI backend for engine=codex and engine=claude', () => {
    expect(createOcrBackend('codex').name).toBe('cli:codex')
    expect(createOcrBackend('claude').name).toBe('cli:claude')
  })

  test('throws on unknown engines', () => {
    expect(() => createOcrBackend('mystery')).toThrow(/Unknown OCR engine/)
    expect(() => createOcrBackend('openai')).toThrow(/Unknown OCR engine/)
    expect(() => createOcrBackend('anthropic')).toThrow(/Unknown OCR engine/)
  })

  test('OCR_ENGINES enumerates the supported engines', () => {
    expect([...OCR_ENGINES]).toStrictEqual([
      'ollama',
      'mlx',
      'codex',
      'claude',
      'openrouter'
    ])
  })
})
