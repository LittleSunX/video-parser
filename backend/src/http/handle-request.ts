import { createDiagnostics, errorCode, mediaCounts, withDiagnostics } from '../utils/diagnostics'
import type { Diagnostics } from '../utils/diagnostics'
import { safeDownloadFilename } from '../../../shared/media'
import { encodeRfc8187Value, sanitizeDownloadFilename } from '../../../shared/filename'
import { fetchMedia } from '../services/media-download'
import { AppError } from '../errors/app-error'
import { parseVideo } from '../services/parse-service'
import {
  CORS_HEADERS,
  ERROR_TOKEN_PATTERN,
  jsonResponse,
  notFoundResponse,
  optionsResponse,
} from '../utils/response'
import { enforceRateLimit } from '../utils/rate-limit'
import { readParseInput } from '../utils/parse-input'
import { errorResponse } from '../utils/error-response'
import { downloadErrorPage } from '../utils/download-error-page'
import { acceptsParseStream, parseStreamResponse } from '../services/parse-stream'
import { extractUrl, validateSupportedUrl } from '../utils/url'
import type { ApiRequestContext, ApiRuntime } from './runtime'

export { createDiagnostics, withDiagnostics } from '../utils/diagnostics'
export { downloadErrorPage } from '../utils/download-error-page'
export { CORS_HEADERS, ERROR_TOKEN_PATTERN }

export async function handleRequest(
  request: Request,
  runtime: ApiRuntime,
  context: ApiRequestContext,
): Promise<Response> {
  const trace = createDiagnostics(runtime.version)
  const started = Date.now()
  let url: URL | undefined
  try {
    url = new URL(request.url)
  } catch {
    const response = jsonResponse(
      { success: false, error: { code: 'INVALID_REQUEST', message: '请求地址格式不正确' } },
      400,
    )
    trace.emit('request_response', {
      operation: 'other',
      status: response.status,
      durationMs: Math.max(0, Date.now() - started),
    })
    return withDiagnostics(response, trace)
  }
  const response = await routeRequest(request, url, runtime, context, trace)
  const path = url.pathname
  const operation =
    path === '/api/parse' ? 'parse' : path === '/api/download' ? 'download' : 'other'
  trace.emit('request_response', {
    operation,
    status: response.status,
    durationMs: Math.max(0, Date.now() - started),
  })
  return withDiagnostics(response, trace)
}

async function routeRequest(
  request: Request,
  url: URL,
  runtime: ApiRuntime,
  context: ApiRequestContext,
  trace: Diagnostics,
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return optionsResponse()
  }

  if (request.method === 'GET' && url.pathname === '/api/health') {
    return jsonResponse({
      success: true,
      data: {
        service: 'video-parser-api',
        status: 'ok',
        runtime: runtime.version.runtime,
        version: trace.version,
        versionTag: runtime.version.tag ?? null,
        versionCreatedAt: runtime.version.timestamp ?? null,
      },
    })
  }

  if (request.method === 'GET' && url.pathname === '/api/download') {
    return handleDownload(request, url, runtime, context, trace)
  }

  if (request.method === 'POST' && url.pathname === '/api/parse') {
    return handleParse(request, runtime, context, trace)
  }

  return notFoundResponse()
}

async function handleParse(
  request: Request,
  runtime: ApiRuntime,
  context: ApiRequestContext,
  trace: Diagnostics,
): Promise<Response> {
  try {
    await enforceRateLimit(runtime, context.clientId, 'parse')
    const input = await readParseInput(request)
    if (acceptsParseStream(request)) {
      validateSupportedUrl(extractUrl(input))
      return parseStreamResponse(input, request.signal, trace)
    }
    const video = await parseVideo(input, request.signal, trace)
    trace.emit('parse_result', mediaCounts(video))

    return jsonResponse({
      success: true,
      data: video,
    })
  } catch (error) {
    const response = errorResponse(error, 'parse')
    trace.emit('request_error', { code: errorCode(error), status: response.status })
    return response
  }
}

async function handleDownload(
  request: Request,
  requestUrl: URL,
  runtime: ApiRuntime,
  context: ApiRequestContext,
  trace: Diagnostics,
): Promise<Response> {
  try {
    await enforceRateLimit(runtime, context.clientId, 'download')
    const rawUrl = requestUrl.searchParams.get('url')
    const filename = sanitizeDownloadFilename(requestUrl.searchParams.get('filename') || 'download')

    if (!rawUrl) {
      throw new AppError('INVALID_INPUT', '缺少下载地址')
    }

    if (rawUrl.length > 8192) throw new AppError('INVALID_URL', '下载地址过长，请重新解析')

    let mediaUrl: URL

    try {
      mediaUrl = new URL(rawUrl)
    } catch {
      throw new AppError('INVALID_URL', '下载地址格式不正确')
    }

    const upstream = await fetchMedia(mediaUrl, request.headers.get('Range'), request.signal, trace)

    const headers = new Headers()
    const contentType = upstream.headers.get('Content-Type')
    const contentLength = upstream.headers.get('Content-Length')
    const contentRange = upstream.headers.get('Content-Range')
    const acceptRanges = upstream.headers.get('Accept-Ranges')

    if (contentType) headers.set('Content-Type', contentType)
    if (contentLength) headers.set('Content-Length', contentLength)
    if (contentRange) headers.set('Content-Range', contentRange)
    if (acceptRanges) headers.set('Accept-Ranges', acceptRanges)

    headers.set('Access-Control-Allow-Origin', '*')
    headers.set('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length')
    headers.set('X-Content-Type-Options', 'nosniff')
    if (upstream.status !== 416)
      headers.set(
        'Content-Disposition',
        'attachment; filename="download"; filename*=UTF-8\'\'' +
          encodeRfc8187Value(safeDownloadFilename(filename, contentType)),
      )
    headers.set('Cache-Control', 'private, max-age=0, no-store')

    return new Response(upstream.body, {
      status: upstream.status,
      headers,
    })
  } catch (error) {
    const response = errorResponse(error, 'download')
    trace.emit('request_error', { code: errorCode(error), status: response.status })
    const token = requestUrl.searchParams.get('errorToken') ?? ''
    if (ERROR_TOKEN_PATTERN.test(token)) return downloadErrorPage(response, token, trace)
    return response
  }
}
