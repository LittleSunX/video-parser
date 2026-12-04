import { AppError } from '../errors/app-error'
import { validateProxyMediaRange } from '../../../shared/media-response'
import { errorCode, type Diagnostics } from '../utils/diagnostics'
import { MOBILE_USER_AGENT, validateAllowedHostUrl } from '../utils/url'

const MEDIA_HOST_SUFFIXES = [
  'douyinvod.com',
  'douyinpic.com',
  'douyinstatic.com',
  'douyin.com',
  'iesdouyin.com',
  'byteimg.com',
  'bytecdn.cn',
  'bytedance.com',
  'snssdk.com',
  'amemv.com',
  'zjcdn.com',
  'volccdn.com',
  'byteicdn.com',
  'bytefcdnrd.com',
  'ibytedtos.com',
  'pstatp.com',
  'bytegecko.com',
] as const

// 仅限制响应头等待、单次读取停滞与单文件字节上限，不限制持续传输的大文件总时长。
const RESPONSE_TIMEOUT_MS = 15000
const READ_TIMEOUT_MS = 30000
export const MAX_PROXY_MEDIA_BYTES = 1024 * 1024 * 1024

function normalizeRangeHeader(range: string | null): string | null {
  if (!range) return null
  const trimmed = range.trim()
  if (!trimmed || trimmed.length > 64) return null
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed)
  if (!match || (!match[1] && !match[2])) return null
  if (match[1] && match[2]) {
    const start = Number(match[1])
    const end = Number(match[2])
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return null
  } else {
    const bound = Number(match[1] || match[2])
    if (!Number.isSafeInteger(bound)) return null
  }
  return `bytes=${match[1]}-${match[2]}`
}

export async function fetchMedia(
  initialUrl: URL,
  range: string | null,
  clientSignal: AbortSignal,
  trace?: Diagnostics,
): Promise<Response> {
  const started = Date.now()
  const validRange = normalizeRangeHeader(range)
  const controller = new AbortController()
  const cancel = () => controller.abort(new AppError('DOWNLOAD_CANCELLED', '下载已取消', 499))
  if (clientSignal.aborted) cancel()
  else clientSignal.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(
    () => controller.abort(new AppError('DOWNLOAD_TIMEOUT', '等待媒体响应超时', 504)),
    RESPONSE_TIMEOUT_MS,
  )
  const cleanup = () => {
    clearTimeout(timer)
    clientSignal.removeEventListener('abort', cancel)
  }
  let upstream: Response | undefined
  try {
    let current = initialUrl
    for (let index = 0; index < 6; index++) {
      controller.signal.throwIfAborted()
      validateMediaUrl(current)
      const headers: Record<string, string> = {
        'User-Agent': MOBILE_USER_AGENT,
        Referer: 'https://www.douyin.com/',
        Accept: '*/*',
        // Node fetch may decode compressed bodies while keeping the encoded length/range.
        'Accept-Encoding': 'identity',
      }
      if (validRange) headers.Range = validRange
      upstream = await fetch(current.toString(), {
        headers,
        redirect: 'manual',
        signal: controller.signal,
      })
      controller.signal.throwIfAborted()
      if (![301, 302, 303, 307, 308].includes(upstream.status)) break
      const location = upstream.headers.get('Location')
      if (!location) throw new AppError('DOWNLOAD_FAILED', '媒体重定向缺少地址', 502)
      void upstream.body?.cancel().catch(() => {})
      upstream = undefined
      try {
        current = new URL(location, current)
      } catch {
        throw new AppError('DOWNLOAD_FAILED', '媒体重定向地址格式无效', 502)
      }
    }
    if (!upstream) throw new AppError('DOWNLOAD_FAILED', '媒体资源重定向次数过多', 502)
    const encoding = upstream.headers.get('Content-Encoding')?.trim().toLowerCase()
    if ((upstream.ok || upstream.status === 416) && encoding && encoding !== 'identity') {
      // Do not strip headers and guess: Content-Range also describes encoded bytes.
      throw new AppError('DOWNLOAD_FAILED', '媒体服务器返回了不支持的传输编码', 502)
    }
    if (upstream.status === 416) {
      // 保留范围错误及资源长度，避免下载器把续传边界误判成网关故障。
      const headers = new Headers()
      for (const name of ['Content-Range', 'Accept-Ranges']) {
        const value = upstream.headers.get(name)
        if (value) headers.set(name, value)
      }
      cleanup()
      controller.abort()
      void upstream.body?.cancel().catch(() => {})
      return new Response(null, { status: 416, headers })
    }
    if ([401, 403, 404, 410].includes(upstream.status)) {
      throw new AppError('MEDIA_UNAVAILABLE', 'Media HTTP ' + upstream.status, 422)
    }
    if (upstream.status === 429) throw new AppError('UPSTREAM_BUSY', 'Media HTTP 429', 503)
    if (!upstream.ok && upstream.status !== 206) {
      throw new AppError('DOWNLOAD_FAILED', '媒体资源下载失败（HTTP ' + upstream.status + '）', 502)
    }

    const contentType = upstream.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()
    // 缺失类型和通用二进制仍可流式透传，明确拒绝可执行矢量图及非媒体网页/JSON。
    if (
      contentType &&
      (contentType === 'image/svg+xml' ||
        (!/^(video|image|audio)\//.test(contentType) && contentType !== 'application/octet-stream'))
    ) {
      throw new AppError('MEDIA_UNAVAILABLE', '上游返回的内容不是媒体文件', 422)
    }
    if (!upstream.body || /^0+$/.test(upstream.headers.get('Content-Length')?.trim() ?? ''))
      throw new AppError('DOWNLOAD_FAILED', '媒体响应为空', 502)
    const mediaRange = validateProxyMediaRange(upstream, Boolean(validRange))
    if (!mediaRange.valid) throw new AppError('DOWNLOAD_FAILED', '媒体响应不完整', 502)
    if (mediaRange.length !== undefined && mediaRange.length > MAX_PROXY_MEDIA_BYTES)
      throw new AppError('DOWNLOAD_FAILED', '媒体文件超过代理下载大小上限', 413)
    clearTimeout(timer)
    const body = guardMediaStream(
      upstream.body,
      controller,
      cleanup,
      mediaRange.length,
      (outcome, bytes, error) =>
        trace?.emit('download_transfer', {
          outcome,
          bytes,
          rangeRequest: !!validRange,
          durationMs: Math.max(0, Date.now() - started),
          ...(error === undefined ? {} : { code: errorCode(error) }),
        }),
    )
    return new Response(body, { status: upstream.status, headers: upstream.headers })
  } catch (error) {
    cleanup()
    const reason = controller.signal.aborted ? controller.signal.reason : error
    controller.abort(reason)
    void upstream?.body?.cancel().catch(() => {})
    if (reason instanceof AppError) throw reason
    throw new AppError('DOWNLOAD_NETWORK_ERROR', '媒体网络连接失败', 502)
  }
}

function guardMediaStream(
  body: ReadableStream<Uint8Array>,
  abortController: AbortController,
  cleanup: () => void,
  expectedLength?: number,
  onEnd?: (outcome: 'success' | 'error' | 'cancelled', bytes: number, error?: unknown) => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  let ended = false
  let received = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let output: ReadableStreamDefaultController<Uint8Array>
  const report = (outcome: 'success' | 'error' | 'cancelled', error?: unknown) => {
    try {
      onEnd?.(outcome, received, error)
    } catch {
      /* 诊断失败不能改变媒体传输。 */
    }
  }
  const finish = () => {
    ended = true
    clearTimeout(timer)
    cleanup()
    abortController.signal.removeEventListener('abort', onAbort)
  }
  const stopReader = () => {
    void reader
      .cancel()
      .catch(() => {})
      .finally(() => reader.releaseLock())
  }
  const onAbort = () => {
    if (ended) return
    const reason = abortController.signal.reason
    report(
      reason instanceof AppError && reason.code === 'DOWNLOAD_CANCELLED' ? 'cancelled' : 'error',
      reason,
    )
    finish()
    output.error(abortController.signal.reason)
    stopReader()
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      output = controller
      abortController.signal.addEventListener('abort', onAbort, { once: true })
      if (abortController.signal.aborted) onAbort()
    },
    async pull(controller) {
      if (ended) return
      // 只在等待上游数据时计时，浏览器背压暂停读取不算上游停滞。
      timer = setTimeout(
        () => abortController.abort(new AppError('DOWNLOAD_TIMEOUT', '媒体读取超时', 504)),
        READ_TIMEOUT_MS,
      )
      try {
        const { done, value } = await reader.read()
        clearTimeout(timer)
        if (ended) return
        if (done) {
          if (!received) throw new AppError('DOWNLOAD_FAILED', '媒体响应为空', 502)
          if (expectedLength !== undefined && received !== expectedLength)
            throw new AppError('DOWNLOAD_FAILED', '媒体响应不完整', 502)
          finish()
          reader.releaseLock()
          controller.close()
          report('success')
        } else {
          received += value.byteLength
          if (received > MAX_PROXY_MEDIA_BYTES)
            throw new AppError('DOWNLOAD_FAILED', '媒体文件超过代理下载大小上限', 413)
          if (expectedLength !== undefined && received > expectedLength)
            throw new AppError('DOWNLOAD_FAILED', '媒体响应超出声明范围', 502)
          controller.enqueue(value)
        }
      } catch (error) {
        if (!ended)
          abortController.abort(
            error instanceof AppError
              ? error
              : new AppError('DOWNLOAD_NETWORK_ERROR', '媒体传输中断', 502),
          )
      }
    },
    cancel() {
      if (ended) return
      finish()
      report('cancelled')
      abortController.abort(new AppError('DOWNLOAD_CANCELLED', '下载已取消', 499))
      stopReader()
    },
  })
}

function validateMediaUrl(url: URL): void {
  validateAllowedHostUrl(url, MEDIA_HOST_SUFFIXES, {
    protocolMessage: '仅支持 HTTPS 媒体地址',
    disallowedCode: 'INVALID_URL',
    disallowedMessage: '该媒体地址不在允许的下载域名中',
  })
}
