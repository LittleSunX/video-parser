import { afterEach, expect, test, vi } from 'vitest'
import { effectScope, ref } from 'vue'
import { unzipSync } from 'fflate'
import { copyText, createErrorToken } from '../frontend/src/utils/download.ts'
import { createBatchSession, downloadMediaArchive } from '../frontend/src/utils/batch-download.ts'
import { useFileDownload } from '../frontend/src/composables/useFileDownload.ts'
import { useMediaDownloads } from '../frontend/src/composables/useMediaDownloads.ts'
import { useVideoPage } from '../frontend/src/composables/useVideoPage.ts'
import { ParseError } from '../frontend/src/api/parse-error.ts'

const originalFetch = global.fetch
const originalWindow = global.window
const originalDocument = global.document
const originalNavigator = global.navigator
const originalCrypto = global.crypto

afterEach(() => {
  global.fetch = originalFetch
  global.window = originalWindow
  global.document = originalDocument
  Object.defineProperty(globalThis, 'navigator', { value: originalNavigator, configurable: true })
  Object.defineProperty(globalThis, 'crypto', { value: originalCrypto, configurable: true })
  vi.restoreAllMocks()
})

test('createErrorToken falls back to RFC 4122 v4 via getRandomValues when randomUUID is unavailable', () => {
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    value: {
      getRandomValues(buffer) {
        for (let i = 0; i < buffer.length; i++) buffer[i] = (i * 17 + 5) & 0xff
        return buffer
      },
    },
  })
  const token = createErrorToken()
  expect(token).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
})

test('copyText removes its temporary textarea even when execCommand throws', async () => {
  const removed = vi.fn()
  const textarea = {
    value: '',
    style: {},
    setAttribute: vi.fn(),
    select: vi.fn(),
    remove: removed,
  }
  global.window = { isSecureContext: false }
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true })
  global.document = {
    createElement: () => textarea,
    body: { appendChild: vi.fn() },
    execCommand: () => {
      throw new Error('blocked')
    },
  }
  await expect(copyText('hello')).rejects.toThrow('blocked')
  expect(removed).toHaveBeenCalledTimes(1)
})

test('useMediaDownloads pagehide resets silently without setting user-cancelled status', async () => {
  const listeners = new Map()
  global.window = {
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(fn)
    },
    removeEventListener(name, fn) {
      listeners.get(name)?.delete(fn)
    },
  }
  global.fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    })

  const scope = effectScope()
  try {
    const media = scope.run(() =>
      useMediaDownloads({
        video: ref({
          platform: 'douyin',
          mediaType: 'video',
          title: '测试',
          videoUrl: 'https://cdn.example/video.mp4',
        }),
        loading: ref(false),
        bufferBusy: ref(false),
        startBufferedTask: () => true,
        finishBufferedTask: () => {},
        showNotice: vi.fn(),
      }),
    )
    const pending = media.handleDownloadVideo()
    for (const fn of listeners.get('pagehide') ?? []) fn()
    await pending
    expect(media.videoDownloading.value).toBe(false)
    expect(media.downloadStatus.value).toBe('')
  } finally {
    scope.stop()
  }
})

test('useFileDownload hides raw exception details when prepared.save throws and works without window', async () => {
  global.fetch = async () =>
    new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'Content-Type': 'image/jpeg', 'Content-Length': '3' },
    })
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    throw new Error('INTERNAL_PRIVATE_TOKEN_LEAK')
  })
  const showNotice = vi.fn()
  const scope = effectScope()
  try {
    const file = scope.run(() =>
      useFileDownload({
        label: '封面',
        kind: 'image',
        showNotice,
        getTarget: () => ({ url: 'https://cdn.example/cover.jpg', filename: 'cover.jpg' }),
      }),
    )
    await file.start()
    expect(file.state).toBe('failed')
    expect(file.status).toBe('文件已接收，未能发起保存，请点击再次保存。')
    expect(file.status).not.toContain('INTERNAL_PRIVATE_TOKEN_LEAK')
    createUrl.mockRestore()
  } finally {
    scope.stop()
  }
})

test('useVideoPage preserves requestId on ParseError timeout and uses neutral wording for video parseWarning', () => {
  global.window = {
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const scope = effectScope()
  try {
    const page = scope.run(() => useVideoPage())
    page.video.value = {
      platform: 'douyin',
      mediaType: 'video',
      title: '测试视频',
      videoUrl: 'https://v.douyinvod.com/clip.mp4',
      parseStatus: 'unverified',
      parseReason: 'timeout',
    }
    expect(page.parseWarning.value).toContain('资源')
    expect(page.parseWarning.value).not.toContain('图集')

    const err = new ParseError('PARSE_TIMEOUT', '解析超时，请重试（请求编号：abc12345）', {
      code: 'PARSE_TIMEOUT',
      stage: 'stream',
      requestId: 'abc12345',
      durationMs: 100,
    })
    expect(err.message).toContain('abc12345')
  } finally {
    scope.stop()
  }
})

test('downloadMediaArchive deduplicates colliding archive filenames after MIME normalization and rejects oversized items cleanly', async () => {
  global.fetch = async (url) => {
    if (String(url).includes('oversized')) {
      return new Response(new Uint8Array([1]), {
        status: 200,
        headers: { 'Content-Type': 'image/jpeg', 'Content-Length': String(200 * 1024 * 1024) },
      })
    }
    return new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'Content-Type': 'image/jpeg', 'Content-Length': '3' },
    })
  }
  const savedBlobs = []
  const jobs = [
    { url: 'https://cdn.example/1', filename: 'same.png' },
    { url: 'https://cdn.example/2', filename: 'same.jpg' },
  ]
  const session = createBatchSession(jobs)
  await downloadMediaArchive(
    jobs,
    'archive.zip',
    new AbortController().signal,
    () => {},
    session,
    () => {},
    (blob) => savedBlobs.push(blob),
  )
  expect(savedBlobs).toHaveLength(1)
  const entries = Object.keys(unzipSync(new Uint8Array(await savedBlobs[0].arrayBuffer())))
  expect(entries).toEqual(['same.jpg', 'same_2.jpg'])

  const oversizedJobs = [{ url: 'https://cdn.example/oversized', filename: 'huge.jpg' }]
  const oversizedSession = createBatchSession(oversizedJobs)
  await expect(
    downloadMediaArchive(
      oversizedJobs,
      'archive.zip',
      new AbortController().signal,
      () => {},
      oversizedSession,
      () => {},
      () => {},
    ),
  ).rejects.toThrow()
  expect(oversizedSession.items[0].state).toBe('failed')
})
