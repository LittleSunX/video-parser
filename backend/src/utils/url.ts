import { readUpstreamText } from './upstream-body'
import { AppError } from '../errors/app-error'
import { currentPageVideoId } from '../parsers/douyin/page'
import { extractDouyinVideoId } from './douyin-id'

export { extractDouyinVideoId } from './douyin-id'

export const SUPPORTED_HOST_SUFFIXES = ['douyin.com', 'iesdouyin.com'] as const
export const PARSER_HOST_SUFFIXES = [
  'douyin.com',
  'iesdouyin.com',
  'amemv.com',
  'snssdk.com',
] as const

const TRAILING_URL_PUNCTUATION = new Set('，。；！？、）】》」』),.;!?')

export const MOBILE_USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

function trimTrailingPunctuation(value: string): string {
  let end = value.length
  while (end > 0 && TRAILING_URL_PUNCTUATION.has(value[end - 1]!)) end -= 1
  return value.slice(0, end)
}

export function isHostInSuffixes(hostname: string, allowedSuffixes: readonly string[]): boolean {
  const normalized = hostname.toLowerCase()
  return allowedSuffixes.some(
    (suffix) => normalized === suffix || normalized.endsWith('.' + suffix),
  )
}

export function extractUrl(input: string): URL {
  const match = input.match(/https?:\/\/[^\s<>"']+/i)

  if (!match) {
    throw new AppError('INVALID_URL', '没有找到有效的视频链接')
  }

  const cleaned = trimTrailingPunctuation(match[0])

  try {
    return new URL(cleaned)
  } catch {
    throw new AppError('INVALID_URL', '视频链接格式不正确')
  }
}

export function validateSupportedUrl(url: URL): void {
  validateAllowedHostUrl(url, SUPPORTED_HOST_SUFFIXES, {
    disallowedCode: 'UNSUPPORTED_PLATFORM',
    disallowedMessage: '目前支持抖音公开作品，请粘贴抖音分享链接',
  })
}

export interface AllowedHostOptions {
  protocolMessage?: string
  disallowedCode?: string
  disallowedMessage?: string
  status?: number
}

export function validateAllowedHostUrl(
  url: URL,
  allowedSuffixes: readonly string[],
  {
    protocolMessage = '仅支持 HTTPS 链接',
    disallowedCode = 'INVALID_URL',
    disallowedMessage = '上游重定向地址不在允许的域名中',
    status = 400,
  }: AllowedHostOptions = {},
): void {
  if (url.protocol !== 'https:') {
    throw new AppError(status >= 500 ? disallowedCode : 'INVALID_URL', protocolMessage, status)
  }

  if (url.username || url.password || (url.port && url.port !== '443')) {
    throw new AppError(
      status >= 500 ? disallowedCode : 'INVALID_URL',
      '链接不能包含登录信息或自定义端口',
      status,
    )
  }

  if (!isHostInSuffixes(url.hostname, allowedSuffixes)) {
    throw new AppError(disallowedCode, disallowedMessage, status)
  }
}

export interface ParserGetOptions {
  headers: Record<string, string>
  signal?: AbortSignal
  allowedHosts?: readonly string[]
}

export interface ParserGetResponse {
  response: Response
  finalUrl: string
}

export async function fetchParserGet(
  initialUrl: string | URL,
  { headers, signal, allowedHosts = SUPPORTED_HOST_SUFFIXES }: ParserGetOptions,
): Promise<ParserGetResponse> {
  let current = typeof initialUrl === 'string' ? new URL(initialUrl) : initialUrl

  for (let index = 0; index <= 6; index += 1) {
    signal?.throwIfAborted()
    validateAllowedHostUrl(
      current,
      allowedHosts,
      index > 0 ? { disallowedCode: 'REQUEST_FAILED', status: 502 } : undefined,
    )
    const response = await fetch(current.toString(), {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal,
    })
    if (signal?.aborted) {
      if (!response.bodyUsed) void response.body?.cancel().catch(() => {})
      signal.throwIfAborted()
    }

    if (![301, 302, 303, 307, 308].includes(response.status)) {
      return {
        response,
        finalUrl: response.url || (index > 0 ? current.toString() : ''),
      }
    }

    const location = response.headers.get('location')
    if (!response.bodyUsed) void response.body?.cancel().catch(() => {})
    if (!location) {
      throw new AppError('REQUEST_FAILED', '上游重定向缺少目标地址', 502)
    }
    try {
      current = new URL(location, current)
    } catch {
      throw new AppError('REQUEST_FAILED', '上游重定向地址格式无效', 502)
    }
  }

  throw new AppError('REQUEST_FAILED', '上游重定向次数过多', 502)
}

export async function resolveSupportedUrl(inputUrl: URL, signal?: AbortSignal): Promise<URL> {
  let current = inputUrl

  for (let index = 0; index < 10; index += 1) {
    signal?.throwIfAborted()
    validateSupportedUrl(current)

    // 一旦 URL 中已经带有作品 ID，就不需要继续请求跳转。
    if (extractDouyinVideoId(current)) {
      return current
    }

    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(8000)])
      : AbortSignal.timeout(8000)
    let response: Response

    try {
      response = await fetch(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': MOBILE_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9',
        },
        signal: requestSignal,
      })
    } catch {
      signal?.throwIfAborted()
      throw new AppError('URL_RESOLVE_FAILED', '展开分享链接失败，请稍后重试', 502)
    }

    try {
      if (![301, 302, 303, 307, 308].includes(response.status)) {
        if (response.ok) {
          const html = await readUpstreamText(response, requestSignal)
          const videoId = currentPageVideoId(html, current.toString())

          if (videoId) {
            return new URL('https://www.iesdouyin.com/share/video/' + videoId)
          }
        }

        return current
      }

      const location = response.headers.get('location')

      if (!location) {
        return current
      }

      current = new URL(location, current)
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof AppError) throw error
      throw new AppError('URL_RESOLVE_FAILED', '展开分享链接失败，请稍后重试', 502)
    } finally {
      // 取消未消费的响应，不等待远端清理完成，以免拖延下一跳。
      if (!response.bodyUsed) void response.body?.cancel().catch(() => {})
    }
  }

  throw new AppError('URL_RESOLVE_FAILED', '分享链接重定向次数过多', 502)
}
