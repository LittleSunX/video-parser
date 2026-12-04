import { isSafeHttpUrl } from '../../../shared/video-contract'
import { readUpstreamText } from '../utils/upstream-body'
import { createUpstreamAttempt, type Diagnostics } from '../utils/diagnostics'
import { AppError } from '../errors/app-error'
import type { VideoInfo } from '../types/video'
import {
  extractDouyinVideoId,
  fetchParserGet,
  isHostInSuffixes,
  MOBILE_USER_AGENT,
  PARSER_HOST_SUFFIXES,
  SUPPORTED_HOST_SUFFIXES,
} from '../utils/url'
import type { VideoParser } from './base'
import type { ParsedMediaResult } from './douyin/types'
import { mapItemToVideoInfo } from './douyin/map-item'
import { findMediaItem, findFilterReason } from './douyin/items'
import { extractRouterData, pageMatchesExpectedVideo, extractMetaMap } from './douyin/page'
import { runParseStrategies } from './douyin/strategies'
import { createAttemptScheduler, type AttemptScheduler } from './douyin/attempt-scheduler'
import { runOrderedCandidates } from './douyin/ordered-candidates'

export class DouyinParser implements VideoParser {
  supports(url: string): boolean {
    try {
      return isHostInSuffixes(new URL(url).hostname, SUPPORTED_HOST_SUFFIXES)
    } catch {
      return false
    }
  }

  async parse(
    url: string,
    signal?: AbortSignal,
    trace?: Diagnostics,
    onPreview?: (video: VideoInfo) => void,
  ): Promise<VideoInfo> {
    const sourceUrl = new URL(url)
    const videoId = extractDouyinVideoId(sourceUrl)

    if (!videoId) {
      throw new AppError('VIDEO_NOT_FOUND', '没有从链接中识别到抖音视频 ID')
    }

    const strategies = [
      {
        name: 'web-detail',
        run: (strategySignal: AbortSignal, attempts: AttemptScheduler) =>
          this.parseFromWebDetail(videoId, sourceUrl, strategySignal, trace, attempts),
      },
      {
        name: 'mobile-feed',
        run: (
          strategySignal: AbortSignal,
          attempts: AttemptScheduler,
          retain: (result: ParsedMediaResult | undefined) => void,
        ) => this.parseFromMobileFeed(videoId, sourceUrl, strategySignal, trace, attempts, retain),
      },
      {
        name: 'mobile-ssr',
        run: (strategySignal: AbortSignal, attempts: AttemptScheduler) =>
          this.parseFromMobileSsr(videoId, sourceUrl, strategySignal, trace, attempts),
      },
      {
        name: 'page-meta',
        run: (strategySignal: AbortSignal, attempts: AttemptScheduler) =>
          this.parseFromCurrentPage(sourceUrl, videoId, strategySignal, trace, attempts),
      },
    ]

    return runParseStrategies(strategies, signal, trace, onPreview)
  }

  private async parseFromWebDetail(
    videoId: string,
    sourceUrl: URL,
    signal?: AbortSignal,
    trace?: Diagnostics,
    attempts?: AttemptScheduler,
  ): Promise<ParsedMediaResult> {
    const endpoint =
      'https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=' +
      encodeURIComponent(videoId) +
      '&aid=6383'

    let lastError = 'Web Detail 未返回有效作品数据'

    for (let attempt = 0; attempt < 3; attempt += 1) {
      signal?.throwIfAborted()
      const release = await attempts?.acquire(attempt + 1)
      const diagnostic = createUpstreamAttempt(
        trace,
        'web-detail',
        'web-detail',
        attempt + 1,
        signal,
      )
      const requestSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(8000)])
        : AbortSignal.timeout(8000)
      try {
        signal?.throwIfAborted()
        const response = await diagnostic.response(
          async () =>
            (
              await fetchParserGet(endpoint, {
                headers: buildWebDetailHeaders(),
                signal: requestSignal,
              })
            ).response,
        )

        if (!response.ok) {
          diagnostic.result('http_error')
          lastError = 'HTTP ' + response.status
          continue
        }

        const text = await diagnostic.read(() => readUpstreamText(response, requestSignal))
        if (!text.trim()) {
          diagnostic.result('empty_response')
          lastError = '接口返回空响应'
          continue
        }

        const result = diagnostic.extract(() => {
          const data = JSON.parse(text) as unknown
          const item = findMediaItem(data, videoId)
          return item ? mapItemToVideoInfo(item, sourceUrl, videoId) : undefined
        })

        if (result) {
          diagnostic.result('success')
          return result
        }

        diagnostic.result('item_missing')
        lastError = '响应中没有目标作品数据'
      } catch (error) {
        diagnostic.fail(error)
        signal?.throwIfAborted()
        lastError = error instanceof Error ? error.message : String(error)
      } finally {
        diagnostic.finish()
        release?.()
      }
    }

    throw new AppError('PARSE_FAILED', 'Web Detail 解析失败：' + lastError, 422)
  }
  private async parseFromMobileSsr(
    videoId: string,
    sourceUrl: URL,
    signal?: AbortSignal,
    trace?: Diagnostics,
    attempts?: AttemptScheduler,
  ): Promise<ParsedMediaResult> {
    const candidates = [
      { url: sourceUrl.toString(), label: 'source-page' as const },
      {
        url: 'https://www.iesdouyin.com/share/video/' + videoId + '/',
        label: 'share-video' as const,
      },
      {
        url: 'https://www.iesdouyin.com/share/video/' + videoId + '/?app=aweme',
        label: 'share-video-app' as const,
      },
      {
        url: 'https://www.iesdouyin.com/share/video/' + videoId + '/?from_ssr=1',
        label: 'share-video-ssr' as const,
      },
      {
        url: 'https://www.iesdouyin.com/share/note/' + videoId + '/',
        label: 'share-note' as const,
      },
      {
        url: 'https://www.iesdouyin.com/share/slides/' + videoId + '/',
        label: 'share-slides' as const,
      },
      { url: 'https://m.douyin.com/share/note/' + videoId, label: 'mobile-note' as const },
    ]

    let lastError: string | undefined

    for (const [index, candidate] of candidates.entries()) {
      signal?.throwIfAborted()
      const release = await attempts?.acquire(index + 1)
      const diagnostic = createUpstreamAttempt(
        trace,
        'mobile-ssr',
        candidate.label,
        index + 1,
        signal,
      )
      const requestSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(10000)])
        : AbortSignal.timeout(10000)
      try {
        signal?.throwIfAborted()
        const response = await diagnostic.response(
          async () =>
            (
              await fetchParserGet(candidate.url, {
                headers: buildPageHeaders(),
                signal: requestSignal,
              })
            ).response,
        )

        if (!response.ok) {
          diagnostic.result('http_error')
          lastError = 'HTTP ' + response.status
          continue
        }

        const html = await diagnostic.read(() => readUpstreamText(response, requestSignal))

        const result = diagnostic.extract(() => {
          if (!html || html.length < 1000) {
            diagnostic.result('page_too_small')
            lastError = '页面内容过少（' + html.length + ' 字节）'
            return
          }

          const routerData = extractRouterData(html)

          if (!routerData) {
            diagnostic.result('router_data_missing')
            lastError = '页面中未找到 _ROUTER_DATA'
            return
          }

          const item = findMediaItem(routerData, videoId)

          if (!item) {
            diagnostic.result('item_missing')
            const reason = findFilterReason(routerData)
            lastError = reason || '_ROUTER_DATA 中未找到目标作品 item'
            return
          }

          return mapItemToVideoInfo(item, sourceUrl, videoId)
        })
        if (result) {
          diagnostic.result('success')
          return result
        }
      } catch (error) {
        diagnostic.fail(error)
        signal?.throwIfAborted()
        lastError = error instanceof Error ? error.message : String(error)
      } finally {
        diagnostic.finish()
        release?.()
      }
    }

    throw new AppError('PARSE_FAILED', '移动端 SSR 解析失败：' + (lastError || '未知原因'), 422)
  }

  private async parseFromMobileFeed(
    videoId: string,
    sourceUrl: URL,
    signal?: AbortSignal,
    trace?: Diagnostics,
    attempts?: AttemptScheduler,
    retain?: (result: ParsedMediaResult | undefined) => void,
  ): Promise<ParsedMediaResult> {
    const endpoints = [
      {
        url:
          'https://api5-normal-c-hl.amemv.com/aweme/v1/feed/?aweme_id=' +
          encodeURIComponent(videoId) +
          '&aid=6383',
        label: 'feed-amemv-6383' as const,
      },
      {
        url:
          'https://api5-normal-c-hl.amemv.com/aweme/v1/feed/?aweme_id=' +
          encodeURIComponent(videoId) +
          '&aid=1128',
        label: 'feed-amemv-1128' as const,
      },
      {
        url:
          'https://aweme.snssdk.com/aweme/v1/feed/?aweme_id=' +
          encodeURIComponent(videoId) +
          '&aid=6383',
        label: 'feed-snssdk-6383' as const,
      },
      {
        url:
          'https://aweme.snssdk.com/aweme/v1/feed/?aweme_id=' +
          encodeURIComponent(videoId) +
          '&aid=1128',
        label: 'feed-snssdk-1128' as const,
      },
    ]

    const candidateSignal = signal ?? new AbortController().signal
    const scheduler = attempts ?? createAttemptScheduler(candidateSignal, () => {})
    const result = await runOrderedCandidates(
      endpoints.length,
      candidateSignal,
      scheduler,
      async (index, attemptSignal) => {
        const endpoint = endpoints[index]!
        const diagnostic = createUpstreamAttempt(
          trace,
          'mobile-feed',
          endpoint.label,
          index + 1,
          attemptSignal,
        )
        const requestSignal = AbortSignal.any([attemptSignal, AbortSignal.timeout(8000)])
        try {
          attemptSignal.throwIfAborted()
          const response = await diagnostic.response(
            async () =>
              (
                await fetchParserGet(endpoint.url, {
                  headers: {
                    'User-Agent': MOBILE_USER_AGENT,
                    Accept: 'application/json, text/plain, */*',
                  },
                  signal: requestSignal,
                  allowedHosts: PARSER_HOST_SUFFIXES,
                })
              ).response,
          )

          if (!response.ok) {
            diagnostic.result('http_error')
            return
          }

          const text = await diagnostic.read(() => readUpstreamText(response, requestSignal))
          if (!text.trim()) {
            diagnostic.result('empty_response')
            return
          }
          const result = diagnostic.extract(() => {
            const data = JSON.parse(text) as unknown
            const item = findMediaItem(data, videoId)
            return item ? mapItemToVideoInfo(item, sourceUrl, videoId) : undefined
          })

          if (result) {
            diagnostic.result('success')
            return result
          }
          diagnostic.result('item_missing')
        } catch (error) {
          diagnostic.fail(error)
          attemptSignal.throwIfAborted()
          // 尝试备用移动端节点。
        } finally {
          diagnostic.finish()
        }
      },
      retain,
    )
    if (result) return result

    throw new AppError('PARSE_FAILED', '移动端视频详情接口未返回有效数据', 422)
  }

  private async parseFromCurrentPage(
    sourceUrl: URL,
    videoId: string,
    signal?: AbortSignal,
    trace?: Diagnostics,
    attempts?: AttemptScheduler,
  ): Promise<ParsedMediaResult> {
    const release = await attempts?.acquire(1)
    const diagnostic = createUpstreamAttempt(trace, 'page-meta', 'current-page', 1, signal)
    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(8000)])
      : AbortSignal.timeout(8000)
    try {
      signal?.throwIfAborted()
      let finalUrl = ''
      const response = await diagnostic.response(async () => {
        const upstream = await fetchParserGet(sourceUrl, {
          headers: buildPageHeaders(),
          signal: requestSignal,
        })
        finalUrl = upstream.finalUrl
        return upstream.response
      })

      if (!response.ok) {
        diagnostic.result('http_error')
        throw new AppError(
          'REQUEST_FAILED',
          '抖音视频页面请求失败（HTTP ' + response.status + '）',
          502,
        )
      }

      const html = await diagnostic.read(() => readUpstreamText(response, requestSignal))

      return diagnostic.extract(() => {
        if (!pageMatchesExpectedVideo(finalUrl, html, videoId)) {
          diagnostic.result('page_mismatch')
          throw new AppError('VIDEO_NOT_FOUND', '当前页面返回的视频 ID 与目标视频不一致', 422)
        }

        const meta = extractMetaMap(html)
        const title = collapseWhitespace(meta.get('og:title') ?? '抖音视频')
        const rawAuthor = meta.get('author')
        const author = rawAuthor ? collapseWhitespace(rawAuthor) : ''
        const cover = normalizeHttpMetaUrl(meta.get('og:image'))
        const videoUrl =
          normalizeHttpMetaUrl(meta.get('og:video:secure_url')) ??
          normalizeHttpMetaUrl(meta.get('og:video')) ??
          normalizeHttpMetaUrl(meta.get('twitter:player:stream'))

        if (!videoUrl) {
          diagnostic.result('resource_missing')
          throw new AppError(
            'VIDEO_RESOURCE_NOT_FOUND',
            '视频页面存在，但页面中没有可用的视频媒体地址',
            422,
          )
        }

        const result: ParsedMediaResult = {
          imagesComplete: true,
          video: {
            platform: 'douyin',
            mediaType: 'video',
            videoId,
            sourceUrl: sourceUrl.toString(),
            title: title || '抖音视频',
            ...(author ? { author } : {}),
            ...(cover ? { cover } : {}),
            videoUrl,
          },
        }
        diagnostic.result('success')
        return result
      })
    } catch (error) {
      diagnostic.fail(error)
      throw error
    } finally {
      diagnostic.finish()
      release?.()
    }
  }
}

function buildWebDetailHeaders(): Record<string, string> {
  return {
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    Origin: 'https://open.douyin.com',
    Referer: 'https://open.douyin.com/',
  }
}

function buildPageHeaders(): Record<string, string> {
  return {
    'User-Agent': MOBILE_USER_AGENT,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Referer: 'https://www.douyin.com/',
  }
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/** extractMeta 已完成一次 HTML 实体解码，此处仅还原转义斜杠并校验 HTTP(S) 协议。 */
function normalizeHttpMetaUrl(value: string | undefined): string | undefined {
  if (!value) return undefined
  const normalized = value
    .replace(/\\u002F/gi, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .trim()
  return isSafeHttpUrl(normalized) ? normalized : undefined
}
