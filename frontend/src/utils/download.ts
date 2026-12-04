import type { VideoInfo } from '../types/video'
import { sanitizeFilenamePart, truncateFilename } from '../../../shared/filename'
import { isSafeHttpUrl } from '../../../shared/video-contract'
import { apiBaseUrl } from './api-base'
import { platformName } from './platform'

export interface NativeDownloadError {
  code: string
  message: string
}

const filenameEncoder = new TextEncoder()

/** 在非安全 HTTP 上下文（如局域网调试）中 crypto.randomUUID 不可用，降级为 getRandomValues 生成 v4 UUID。 */
export function createErrorToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const bytes = new Uint8Array(16)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes)
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256)
    }
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function buildVideoFilename(video: VideoInfo): string {
  return buildFilename(video, 'mp4')
}

export function buildCoverFilename(video: VideoInfo): string {
  return buildFilename(video, 'jpg', '封面')
}

export function buildImageFilename(video: VideoInfo, index: number): string {
  return buildFilename(video, 'jpg', String(index + 1).padStart(2, '0'))
}

export function buildLivePhotoFilename(video: VideoInfo, index: number): string {
  return buildFilename(video, 'mp4', '实况_' + String(index + 1).padStart(2, '0'))
}

export function buildMusicFilename(video: VideoInfo): string {
  return buildFilename(video, 'mp3', '背景音乐')
}

export function canReadClipboard(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.clipboard?.readText === 'function' &&
    (typeof window === 'undefined' || window.isSecureContext)
  )
}

export async function readClipboardText(): Promise<string> {
  if (!canReadClipboard()) throw new Error('当前浏览器不支持读取剪贴板，请手动粘贴')
  return navigator.clipboard.readText()
}

export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text)
    return
  }

  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  textarea.style.pointerEvents = 'none'

  document.body.appendChild(textarea)
  let copied: boolean
  try {
    textarea.select()
    copied = document.execCommand('copy')
  } finally {
    textarea.remove()
  }

  if (!copied) {
    throw new Error('复制失败，请手动复制')
  }
}

// 跨域媒体由浏览器直接打开，避免视频流量经过 Worker。
// download 属性无法保证跨域下载或文件名，因此保留代理下载入口。
export function openDirectDownload(url: string): void {
  if (!isSafeHttpUrl(url)) return
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.target = '_blank'
  anchor.rel = 'noopener noreferrer'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
}

export function buildDownloadUrl(url: string, filename: string): string {
  return (
    apiBaseUrl +
    '/api/download?url=' +
    encodeURIComponent(url) +
    '&filename=' +
    encodeURIComponent(filename)
  )
}

export function triggerDownload(
  url: string,
  filename: string,
  onError: (error: NativeDownloadError) => void = () => {},
): () => void {
  const token = createErrorToken()
  const downloadUrl = new URL(buildDownloadUrl(url, filename), window.location.href)
  downloadUrl.searchParams.set('errorToken', token)
  const frame = document.createElement('iframe')
  frame.hidden = true
  frame.title = '媒体下载'
  frame.referrerPolicy = 'no-referrer'
  const cleanup = () => {
    window.removeEventListener('message', receiveError)
    frame.remove()
  }
  const receiveError = (event: MessageEvent) => {
    if (event.origin !== downloadUrl.origin || event.source !== frame.contentWindow) return
    const data = event.data
    if (
      !data ||
      data.type !== 'video-parser-download-error' ||
      data.token !== token ||
      typeof data.message !== 'string' ||
      !data.message.trim() ||
      data.message.length > 300 ||
      typeof data.code !== 'string' ||
      !/^[A-Z_]{1,64}$/.test(data.code)
    )
      return
    let message = data.message
    const seconds = Number(data.retryAfter)
    if (data.code === 'RATE_LIMITED' && Number.isFinite(seconds) && seconds > 0)
      message = '请求过于频繁，请等待约 ' + Math.ceil(Math.min(seconds, 3600)) + ' 秒后重试'
    if (typeof data.requestId === 'string' && /^[0-9a-f-]{36}$/i.test(data.requestId))
      message += '（请求编号：' + data.requestId + '）'
    cleanup()
    onError({ code: data.code, message })
  }
  window.addEventListener('message', receiveError)
  try {
    frame.src = downloadUrl.toString()
    document.body.appendChild(frame)
  } catch (error) {
    cleanup()
    throw error
  }
  // 成功下载交由浏览器管理；框架保留至结果清理，避免中途拆除打断传输。
  return cleanup
}

function buildFilename(video: VideoInfo, extension: string, suffix?: string): string {
  const safeId = sanitizeFilenamePart(video.videoId, 64) || 'media'
  const cleanSuffix = suffix ? sanitizeFilenamePart(suffix, 32) : ''
  const tail = [safeId, cleanSuffix].filter(Boolean).join('_')
  const headParts = [
    sanitizeFilenamePart(platformName(video.platform), 16) || '媒体',
    sanitizeFilenamePart(video.author ?? ''),
    sanitizeFilenamePart(video.title),
  ].filter(Boolean)
  const head = truncateFilename(headParts.join('_'), 150 - tail.length - 1)
  // Reserve the ID, item suffix and longest MIME-corrected extension (e.g. .webp).
  const headBudget = Math.max(0, 255 - 5 - filenameEncoder.encode('_' + tail).byteLength)
  const { read } =
    head && headBudget ? filenameEncoder.encodeInto(head, new Uint8Array(headBudget)) : { read: 0 }
  let end = read
  while (end > 0 && (head[end - 1] === '_' || head[end - 1] === '.' || /\s/.test(head[end - 1]!))) {
    end -= 1
  }
  const prefix = head.slice(0, end)
  const basename = prefix ? prefix + '_' + tail : tail

  return basename + '.' + extension
}
