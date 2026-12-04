export type DownloadState = 'receiving' | 'handed-off' | 'fallback' | 'cancelled' | 'failed'

export const REPARSE_ERROR_CODES = new Set(['MEDIA_UNAVAILABLE', 'INVALID_URL', 'DOWNLOAD_FAILED'])

const MAX_RETAINED_NATIVE_FRAMES = 8

export function formatDownloadProgress(
  received: number,
  total?: number,
): { percent: number | undefined; message: string } {
  const percent = total ? Math.min(100, Math.round((received / total) * 100)) : undefined
  return {
    percent,
    message:
      percent !== undefined
        ? '正在下载 ' + percent + '%'
        : '已接收 ' + (received / 1024 / 1024).toFixed(1) + ' MB',
  }
}

/** 追踪移交给浏览器的原生下载 iframe，有界留存避免重复点击无限累积 DOM 节点。 */
export function createNativeDownloadRegistry() {
  const handles = new Set<() => void>()

  return {
    track(dispose: (() => void) | undefined) {
      if (typeof dispose !== 'function') return
      handles.add(dispose)
      while (handles.size > MAX_RETAINED_NATIVE_FRAMES) {
        const oldest = handles.values().next().value
        if (!oldest) break
        handles.delete(oldest)
        oldest()
      }
    },
    release(dispose: (() => void) | undefined) {
      if (dispose) handles.delete(dispose)
    },
    clearAll() {
      for (const dispose of handles) dispose()
      handles.clear()
    },
  }
}
