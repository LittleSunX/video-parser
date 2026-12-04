import { afterEach, expect, test, vi } from 'vitest'
import {
  encodeRfc8187Value,
  sanitizeDownloadFilename,
  sanitizeFilenamePart,
} from '../shared/filename.ts'
import { imageFilename, safeDownloadFilename } from '../shared/media.ts'
import { validateProxyMediaRange } from '../shared/media-response.ts'
import { validateVideoInfo } from '../shared/video-contract.ts'
import { extractRouterData } from '../backend/src/parsers/douyin/page.ts'
import { extractAllUrls, mergeImageAssets } from '../backend/src/parsers/douyin/images.ts'
import { mapItemToVideoInfo } from '../backend/src/parsers/douyin/map-item.ts'
import { runParseStrategies } from '../backend/src/parsers/douyin/strategies.ts'
import { fetchParserGet, resolveSupportedUrl } from '../backend/src/utils/url.ts'
import { readParseInput } from '../backend/src/utils/parse-input.ts'
import { fetchMedia, MAX_PROXY_MEDIA_BYTES } from '../backend/src/services/media-download.ts'
import { handleRequest } from '../backend/src/http/handle-request.ts'

const originalFetch = global.fetch

afterEach(() => {
  global.fetch = originalFetch
  vi.restoreAllMocks()
})

test('filename sanitization runs linearly on pathological dots, strips Bidi/C1, and blocks reserved names', () => {
  const started = performance.now()
  expect(sanitizeFilenamePart('a' + '. '.repeat(25_000))).toBe('a')
  expect(sanitizeDownloadFilename('.' + ' '.repeat(25_000) + '.'.repeat(25_000) + 'a')).toBe('a')
  expect(performance.now() - started).toBeLessThan(100)

  expect(sanitizeFilenamePart('foo\u202Egpj.exe\u0085bar')).toBe('foogpj.exebar')
  expect(sanitizeDownloadFilename('..hidden..')).toBe('hidden')
  expect(sanitizeDownloadFilename('CON.mp4')).toBe('_CON.mp4')
  expect(sanitizeDownloadFilename('nul')).toBe('_nul')
  expect(encodeRfc8187Value("a'b(c)*d 中文.mp4")).toBe('a%27b%28c%29%2Ad%20%E4%B8%AD%E6%96%87.mp4')
})

test('media filename helpers preserve non-media dots and neutralize active executable extensions', () => {
  expect(imageFilename('release.v2.0', 'image/webp')).toBe('release.v2.0.webp')
  expect(imageFilename('photo.jpeg', 'image/png')).toBe('photo.png')
  expect(safeDownloadFilename('payload.html', 'video/mp4')).toBe('payload.mp4')
  expect(safeDownloadFilename('xss.svg', 'image/jpeg')).toBe('xss.jpg')
  expect(safeDownloadFilename('nested.html.exe', 'video/mp4')).toBe('nested.mp4')
  expect(safeDownloadFilename('dropper.exe', 'application/octet-stream')).toBe('dropper.bin')
  expect(safeDownloadFilename('clip.mp4', 'video/mp4')).toBe('clip.mp4')
})

test('video contract rejects empty still URLs that have no livePhotoUrl', () => {
  const base = {
    videoId: '7685989846276676267',
    platform: 'douyin',
    mediaType: 'image',
    title: '图集',
    sourceUrl: 'https://www.douyin.com/video/7685989846276676267',
  }
  const invalid = validateVideoInfo({ ...base, images: [{ url: '' }] })
  expect(invalid).toEqual({ valid: false, issue: 'resource' })

  const valid = validateVideoInfo({
    ...base,
    images: [{ url: '', livePhotoUrl: 'https://v.douyinvod.com/live.mp4' }],
  })
  expect(valid.valid).toBe(true)
})

test('page script parser avoids ReDoS on unclosed tags and handles nested template literals and regex newlines', () => {
  const unclosedScripts = '<script>'.repeat(5_000) + 'window._ROUTER_DATA = {"ok":true};'
  const started = performance.now()
  expect(extractRouterData(unclosedScripts)).toBeUndefined()
  expect(performance.now() - started).toBeLessThan(150)

  const html = `<!doctype html><html><head><script>
    const tpl = \`outer \${\`inner \${1 + 2}\`} window._ROUTER_DATA = {"fake":1}\`;
    const broken = /not-closed
    const rx = /a\\/b[\\/]c/g;
    window._ROUTER_DATA = {"loaderData":{"video_(id)/page":{"videoInfoRes":{"item_list":[{"aweme_id":"123"}]}}}};
  </script></head></html>`
  expect(extractRouterData(html)).toEqual({
    loaderData: {
      'video_(id)/page': { videoInfoRes: { item_list: [{ aweme_id: '123' }] } },
    },
  })
})

test('image merging is linear, upgrades http to https at equal watermark rank, and bounds URL extraction', () => {
  const first = Array.from({ length: 600 }, (_, i) => ({
    url: `http://p.douyinpic.com/img-${i}.jpg`,
    watermarkFree: false,
  }))
  const second = Array.from({ length: 600 }, (_, i) => ({
    url: `https://p.douyinpic.com/img-${i}.jpg`,
    watermarkFree: false,
  }))
  const started = performance.now()
  const merged = mergeImageAssets(first, second)
  expect(performance.now() - started).toBeLessThan(150)
  expect(merged).toHaveLength(500)
  expect(merged[0].url).toBe('https://p.douyinpic.com/img-0.jpg')

  // Deeply nested object must stop at bounded depth without throwing or runaway work.
  let nested = { url: 'https://p.douyinpic.com/deep.jpg' }
  for (let i = 0; i < 40; i++) nested = { child: nested }
  expect(extractAllUrls(nested)).toEqual([])
})

test('mapItemToVideoInfo handles non-string untrusted fields and whitespace-only descriptions', () => {
  const result = mapItemToVideoInfo(
    {
      aweme_id: '7685989846276676267',
      desc: '   \n\t  ',
      author: { nickname: { bad: true } },
      music: { title: 12345, play_url: { url_list: ['https://sf.douyinvod.com/bgm.mp3'] } },
      video: { play_addr: { url_list: ['https://v.douyinvod.com/clip.mp4'] } },
    },
    new URL('https://www.douyin.com/video/7685989846276676267'),
    '7685989846276676267',
  )
  expect(result.video.title).toBe('抖音视频')
  expect(result.video.author).toBeUndefined()
  expect(result.video.musicTitle).toBeUndefined()
})

test('runParseStrategies preserves retained mobile-feed images when a later video strategy finishes', async () => {
  const video = await runParseStrategies([
    {
      name: 'mobile-feed',
      async run(_signal, _attempts, retain) {
        retain({
          video: {
            platform: 'douyin',
            mediaType: 'image',
            title: '图文作品',
            images: [
              { url: 'https://p.douyinpic.com/1.jpg', watermarkFree: true },
              { url: 'https://p.douyinpic.com/2.jpg', watermarkFree: true },
            ],
          },
          expectedImageCount: 2,
        })
        throw new Error('secondary check failed')
      },
    },
    {
      name: 'video-fallback',
      async run() {
        return {
          video: {
            platform: 'douyin',
            mediaType: 'video',
            title: '图文作品',
            videoUrl: 'https://v.douyinvod.com/audio-slide.mp4',
          },
        }
      },
    },
  ])
  expect(video.mediaType).toBe('image')
  expect(video.images).toHaveLength(2)
})

test('URL resolver maps upstream read and malformed redirect failures to 502, and fetchParserGet cancels aborted bodies', async () => {
  global.fetch = async () =>
    new Response(null, { status: 302, headers: { location: 'http://[::1' } })
  await expect(resolveSupportedUrl(new URL('https://v.douyin.com/abc/'))).rejects.toMatchObject({
    status: 502,
    code: 'URL_RESOLVE_FAILED',
  })

  global.fetch = async () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          controller.error(new Error('socket reset'))
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/html' } },
    )
  await expect(resolveSupportedUrl(new URL('https://v.douyin.com/abc/'))).rejects.toMatchObject({
    status: 502,
    code: 'URL_RESOLVE_FAILED',
  })

  const cancel = vi.fn(async () => {})
  const controller = new AbortController()
  global.fetch = async () => {
    controller.abort()
    return {
      status: 200,
      ok: true,
      headers: new Headers(),
      body: { cancel },
    }
  }
  await expect(
    fetchParserGet('https://www.douyin.com/video/123', { headers: {}, signal: controller.signal }),
  ).rejects.toThrow()
  expect(cancel).toHaveBeenCalledTimes(1)
})

test('readParseInput cancels oversized bodies and maps stream read errors to 400/499', async () => {
  const cancel = vi.fn(async () => {})
  const oversized = new Request('https://api.example/api/parse', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': '999999' },
    body: '{}',
  })
  Object.defineProperty(oversized, 'body', { value: { cancel } })
  await expect(readParseInput(oversized)).rejects.toMatchObject({
    status: 413,
    code: 'INPUT_TOO_LARGE',
  })
  expect(cancel).toHaveBeenCalledTimes(1)

  const broken = new Request('https://api.example/api/parse', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    duplex: 'half',
    body: new ReadableStream({
      pull(controller) {
        controller.error(new Error('client reset'))
      },
    }),
  })
  await expect(readParseInput(broken)).rejects.toMatchObject({
    status: 400,
    code: 'INVALID_INPUT',
  })
})

test('media download rejects SVG, validates HTTP 200 Content-Length, enforces byte cap, and sets security headers', async () => {
  const mediaUrl = new URL('https://p.douyinpic.com/file.jpg')

  global.fetch = async () =>
    new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', {
      status: 200,
      headers: { 'Content-Type': 'image/svg+xml' },
    })
  await expect(fetchMedia(mediaUrl, null, new AbortController().signal)).rejects.toMatchObject({
    status: 422,
    code: 'MEDIA_UNAVAILABLE',
  })

  global.fetch = async () =>
    new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Length': String(MAX_PROXY_MEDIA_BYTES + 1),
      },
    })
  await expect(fetchMedia(mediaUrl, null, new AbortController().signal)).rejects.toMatchObject({
    status: 413,
    code: 'DOWNLOAD_FAILED',
  })

  // Malformed/multi-range header is ignored instead of forwarded upstream.
  let seenRange = null
  global.fetch = async (_url, init) => {
    seenRange = new Headers(init?.headers).get('Range')
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: { 'Content-Type': 'video/mp4', 'Content-Length': '4' },
    })
  }
  const okResp = await fetchMedia(mediaUrl, 'bytes=0-1, 2-3', new AbortController().signal)
  expect(seenRange).toBeNull()
  expect(await okResp.arrayBuffer()).toHaveProperty('byteLength', 4)

  // Proxy range validator rejects invalid Content-Length on HTTP 200.
  expect(
    validateProxyMediaRange(
      { status: 200, headers: new Headers({ 'Content-Length': 'abc' }) },
      false,
    ),
  ).toEqual({ valid: false })
  expect(
    validateProxyMediaRange(
      { status: 200, headers: new Headers({ 'Content-Length': '10' }) },
      false,
    ),
  ).toEqual({ valid: true, length: 10 })

  // Full handleRequest sets nosniff, neutralizes .html filename, and emits RFC 8187 filename*.
  global.fetch = async () =>
    new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'Content-Type': 'image/jpeg', 'Content-Length': '3' },
    })
  const runtime = {
    version: { runtime: 'node', id: 'test-v1' },
    rateLimit: async () => ({ status: 'allowed' }),
  }
  const downloadReq = new Request(
    `https://api.example/api/download?url=${encodeURIComponent('https://p.douyinpic.com/pic.jpg')}&filename=${encodeURIComponent("CON'测试.html")}`,
  )
  const downloadRes = await handleRequest(downloadReq, runtime, { clientId: '192.0.2.1' })
  expect(downloadRes.status).toBe(200)
  expect(downloadRes.headers.get('x-content-type-options')).toBe('nosniff')
  const disposition = downloadRes.headers.get('content-disposition')
  expect(disposition).toContain("filename*=UTF-8''CON%27%E6%B5%8B%E8%AF%95.jpg")
  expect(disposition).not.toContain('.html')
})
