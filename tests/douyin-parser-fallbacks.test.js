import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { DouyinParser } from '../backend/src/parsers/douyin.ts'
import { parseVideo } from '../backend/src/services/parse-service.ts'
import { formatDuration } from '../frontend/src/utils/duration.ts'

const originalFetch = global.fetch

afterEach(() => {
  vi.useRealTimers()
  global.fetch = originalFetch
})

const id = '7685989846276676267'
const url = 'https://www.douyin.com/video/' + id
const cleanImage = { watermark_free_download_url_list: ['https://p.douyinpic.com/image.jpg'] }
const itemResponse = (images) => Response.json({ aweme_detail: { aweme_id: id, images } })

function hangUntilAborted(signal) {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

test('ordinary clean photo returns after the first successful strategy', async () => {
  let calls = 0
  global.fetch = async () => {
    calls++
    return itemResponse([cleanImage])
  }
  const result = await new DouyinParser().parse(url)
  assert.equal(result.mediaType, 'image')
  assert.equal(result.images.length, 1)
  assert.equal(calls, 1)
})

test('three complete live tracks still seek clean images from fallback', async () => {
  let calls = 0
  global.fetch = async () => {
    calls++
    return itemResponse(
      [1, 2, 3].map((index) => ({
        ...(calls === 1
          ? { url_list: ['https://p.douyinpic.com/' + index + '.jpg'] }
          : { watermark_free_download_url_list: ['https://p.douyinpic.com/' + index + '.jpg'] }),
        video: { play_addr: { uri: 'live-' + index } },
      })),
    )
  }
  const result = await new DouyinParser().parse(url)
  assert.equal(calls, 2)
  assert.equal(result.images.length, 3)
  assert.equal(
    result.images.every((image) => image.livePhotoUrl && image.watermarkFree),
    true,
  )
})

test('a complete live entry does not hide an unparsed entry', async () => {
  let calls = 0
  global.fetch = async () => {
    calls++
    const live = (index) => ({
      watermark_free_download_url_list: ['https://p.douyinpic.com/' + index + '.jpg'],
      video: { play_addr: { uri: 'live-' + index } },
    })
    return itemResponse([live(1), calls === 1 ? {} : live(2)])
  }
  const result = await new DouyinParser().parse(url)
  assert.equal(calls, 2)
  assert.equal(result.images.length, 2)
})

test('known but missing live track continues fallback', async () => {
  let calls = 0
  global.fetch = async () => {
    calls++
    return itemResponse([
      { ...cleanImage, video: calls === 1 ? {} : { play_addr: { uri: 'live-video-id' } } },
    ])
  }
  const result = await new DouyinParser().parse(url)
  assert.equal(calls, 2)
  assert.match(result.images[0].livePhotoUrl, /video_id=live-video-id/)
})

test('a partial image list does not prevent fallback from recovering missing images', async () => {
  let calls = 0
  global.fetch = async () => {
    calls++
    return itemResponse(
      calls === 1
        ? [cleanImage, {}]
        : [
            cleanImage,
            {
              ...cleanImage,
              watermark_free_download_url_list: ['https://p.douyinpic.com/second.jpg'],
            },
          ],
    )
  }
  const result = await new DouyinParser().parse(url)
  assert.equal(calls, 2)
  assert.equal(result.images.length, 2)
})

test('client cancellation stops retries and returns the cancellation error', async () => {
  const controller = new AbortController()
  let calls = 0
  global.fetch = async (_url, options) => {
    calls++
    controller.abort()
    return hangUntilAborted(options.signal)
  }
  await assert.rejects(parseVideo(url, controller.signal), {
    code: 'REQUEST_CANCELLED',
    status: 499,
  })
  assert.equal(calls, 1)
})

test('shared deadline aborts stalled upstreams and returns a timeout', async () => {
  vi.useFakeTimers()
  let calls = 0
  let aborted = 0
  global.fetch = (_url, options) => {
    calls++
    options.signal.addEventListener('abort', () => aborted++, { once: true })
    return hangUntilAborted(options.signal)
  }
  const pending = assert.rejects(parseVideo(url), { code: 'PARSE_TIMEOUT', status: 504 })
  await vi.advanceTimersByTimeAsync(30_000)
  await pending
  assert.equal(calls, 2)
  assert.equal(aborted, 2)
})

test('short-link expansion is included in the same total deadline', async () => {
  vi.useFakeTimers()
  global.fetch = (_url, options) => hangUntilAborted(options.signal)
  const pending = assert.rejects(parseVideo('https://v.douyin.com/example/'), {
    code: 'PARSE_TIMEOUT',
  })
  await vi.advanceTimersByTimeAsync(30_000)
  await pending
})

test('timeout preserves already obtained usable images and aborts remaining strategies', async () => {
  vi.useFakeTimers()
  let calls = 0
  let aborted = 0
  global.fetch = async (_url, options) => {
    calls++
    if (calls === 1) return itemResponse([{ url_list: ['https://p.douyinpic.com/image.jpg'] }])
    options.signal.addEventListener('abort', () => aborted++, { once: true })
    return hangUntilAborted(options.signal)
  }
  const pending = parseVideo(url)
  await vi.advanceTimersByTimeAsync(30_000)
  const result = await pending
  assert.equal(result.images.length, 1)
  assert.equal(calls, 3)
  assert.equal(aborted, 2)
})

test('milliseconds are consistent for short and long videos', async () => {
  assert.equal(formatDuration(8000), '00:08')
  assert.equal(formatDuration(10000), '00:10')
  assert.equal(formatDuration(65000), '01:05')
  assert.equal(formatDuration(undefined), '')
  assert.equal(formatDuration(Infinity), '')
  assert.equal(formatDuration(-100), '')
  global.fetch = async () =>
    Response.json({
      aweme_detail: {
        aweme_id: id,
        duration: 0,
        video: { duration: 8000, play_addr: { url_list: ['https://v.douyinvod.com/video.mp4'] } },
      },
    })
  const result = await new DouyinParser().parse(url)
  assert.equal(result.duration, 8000)
})
