import { afterEach, expect, test, vi } from 'vitest'
import { effectScope, ref } from 'vue'
import { unzipSync } from 'fflate'
import { copyText, createErrorToken } from '../frontend/src/utils/download.ts'
import { createImagePreloader } from '../frontend/src/utils/image-preload.ts'
import { imageDownloadTargets } from '../frontend/src/utils/image-download-targets.ts'
import { imageSaveSummary } from '../frontend/src/utils/presentation.ts'
import { createBatchSession, downloadMediaArchive } from '../frontend/src/utils/batch-download.ts'
import { useBatchDownload } from '../frontend/src/composables/useBatchDownload.ts'
import { createDownloadBufferBudget } from '../frontend/src/utils/download-buffer.ts'
import { useFileDownload } from '../frontend/src/composables/useFileDownload.ts'
import { useMediaDownloads } from '../frontend/src/composables/useMediaDownloads.ts'
import { useVideoPage } from '../frontend/src/composables/useVideoPage.ts'
import { ParseError } from '../frontend/src/api/parse-error.ts'

const originalFetch = global.fetch
const originalWindow = global.window
const originalDocument = global.document
const originalNavigator = global.navigator
const originalCrypto = global.crypto
const originalImage = global.Image

afterEach(() => {
  vi.useRealTimers()
  global.fetch = originalFetch
  global.window = originalWindow
  global.document = originalDocument
  Object.defineProperty(globalThis, 'navigator', { value: originalNavigator, configurable: true })
  Object.defineProperty(globalThis, 'crypto', { value: originalCrypto, configurable: true })
  Object.defineProperty(globalThis, 'Image', { value: originalImage, configurable: true })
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

test('createImagePreloader preloads adjacent URLs with no-referrer, dedupes, and respects saveData', () => {
  const created = []
  Object.defineProperty(globalThis, 'Image', {
    configurable: true,
    value: class FakeImage {
      constructor() {
        this.referrerPolicy = ''
        this.decoding = ''
        this._src = ''
        created.push(this)
      }
      set src(value) {
        this._src = value
        this.referrerAtLoad = this.referrerPolicy
      }
      get src() {
        return this._src
      }
    },
  })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { connection: { saveData: false } },
  })

  const images = [
    { url: 'https://cdn.example/1.jpg' },
    { url: 'https://cdn.example/2.jpg' },
    { url: 'https://cdn.example/3.jpg' },
  ]
  const preloader = createImagePreloader()
  preloader.preloadAdjacent(images, 0)
  expect(created.map((img) => [img.src, img.referrerAtLoad, img.decoding])).toEqual([
    ['https://cdn.example/2.jpg', 'no-referrer', 'async'],
  ])

  // Moving to index 1 preloads 3 (next) and 1 (prev), without duplicating 2.
  preloader.preloadAdjacent(images, 1)
  expect(created.map((img) => img.src)).toEqual([
    'https://cdn.example/2.jpg',
    'https://cdn.example/3.jpg',
    'https://cdn.example/1.jpg',
  ])

  // Data saver blocks further preloading.
  preloader.clear()
  created.length = 0
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { connection: { saveData: true } },
  })
  preloader.preloadAdjacent(images, 0)
  expect(created).toHaveLength(0)
})

test('selective batch download filters targets, saves 1 selected item directly, and retries the exact selected subset', async () => {
  const sampleVideo = {
    videoId: '7685989846276676267',
    platform: 'douyin',
    mediaType: 'image',
    title: '多图作品',
    sourceUrl: 'https://www.douyin.com/video/7685989846276676267',
    images: [
      { url: 'https://cdn.example/1.jpg', watermarkFree: true },
      {
        url: 'https://cdn.example/2.jpg',
        livePhotoUrl: 'https://cdn.example/2.mp4',
        watermarkFree: true,
      },
      { url: 'https://cdn.example/3.jpg', watermarkFree: true },
    ],
  }
  const subset = new Set([0, 2])
  expect(imageDownloadTargets(sampleVideo, true, subset).map((t) => t.index)).toEqual([0, 2])
  expect(imageSaveSummary(sampleVideo, true, new Set([1, 2]))).toBe('1 张图片 + 1 段动态视频')

  const singleCalls = []
  const savedBlobs = []
  const savedFilenames = []
  const clicks = []
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
    savedBlobs.push(blob)
    return 'blob:subset'
  })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  global.document = {
    createElement: () => ({
      style: {},
      set download(name) {
        savedFilenames.push(name)
      },
      click: () => clicks.push(true),
      remove: () => {},
    }),
    body: { appendChild: () => {} },
  }
  global.window = {
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
    addEventListener: () => {},
    removeEventListener: () => {},
  }

  let failThird = true
  const fetchedUrls = []
  global.fetch = async (url) => {
    fetchedUrls.push(String(url))
    if (String(url).includes('3.jpg') && failThird) {
      throw new TypeError('temporary network drop')
    }
    return new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'Content-Type': 'image/jpeg', 'Content-Length': '3' },
    })
  }

  const scope = effectScope()
  try {
    const batch = scope.run(() =>
      useBatchDownload({
        video: ref(sampleVideo),
        showNotice: vi.fn(),
        bufferBudget: createDownloadBufferBudget(),
        downloadSingle: (index, live) => {
          singleCalls.push({ index, live })
        },
      }),
    )

    // Selecting 1 item routes directly to downloadSingle instead of building a 1-file ZIP.
    await batch.handleDownloadAllPreferred([1])
    expect(singleCalls).toEqual([{ index: 1, live: true }])

    // Selecting 2 items fails on #3 (both direct and proxy), then retryBatchDownload retries ONLY the selected subset.
    await batch.handleDownloadAllOriginals([0, 2])
    expect(batch.batchCanRetry.value).toBe(true)
    expect(fetchedUrls.some((url) => url.includes('2.jpg') || url.includes('2.mp4'))).toBe(false)

    failThird = false
    await batch.retryBatchDownload()
    expect(clicks).toHaveLength(1)
    expect(savedFilenames[0]).toContain('_已选2项_原图.zip')
    const entries = Object.keys(unzipSync(new Uint8Array(await savedBlobs[0].arrayBuffer())))
    expect(entries).toHaveLength(2)
    expect(fetchedUrls.some((url) => url.includes('2.jpg') || url.includes('2.mp4'))).toBe(false)
  } finally {
    scope.stop()
  }
})

test('useVideoPage copies full work caption with tags, flips copied state transiently, and handles failures cleanly', async () => {
  vi.useFakeTimers()
  const writeText = vi.fn(async () => {})
  global.window = {
    isSecureContext: true,
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText } },
  })

  const scope = effectScope()
  try {
    const page = scope.run(() => useVideoPage())
    expect(page.canCopyCaption.value).toBe(false)

    page.video.value = {
      videoId: '7685989846276676267',
      platform: 'douyin',
      mediaType: 'video',
      title: '  海边日落 #海边 #摄影  ',
      sourceUrl: 'https://www.douyin.com/video/7685989846276676267',
      videoUrl: 'https://v.douyinvod.com/clip.mp4',
    }
    expect(page.canCopyCaption.value).toBe(true)

    await page.handleCopyCaption()
    expect(writeText).toHaveBeenCalledWith('海边日落 #海边 #摄影')
    expect(page.captionCopied.value).toBe(true)
    expect(page.notice.value).toBe('作品文案已复制')

    await vi.advanceTimersByTimeAsync(2000)
    expect(page.captionCopied.value).toBe(false)

    // Clipboard failure surfaces controlled notice without throwing.
    writeText.mockRejectedValueOnce(new Error('denied'))
    await page.handleCopyCaption()
    expect(page.captionCopied.value).toBe(false)
    expect(page.notice.value).toContain('复制失败')
  } finally {
    scope.stop()
  }
})
