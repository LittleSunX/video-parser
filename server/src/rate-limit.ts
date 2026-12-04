import type { ApiOperation, RateLimitResult } from '@video-parser/backend/runtime'

const WINDOW_MS = 60_000

export function createRateLimiter(
  options: {
    now?: () => number
    maxKeys?: number
    cleanupIntervalMs?: number
  } = {},
) {
  const now = options.now ?? (() => Math.floor(performance.now()))
  const maxKeys = options.maxKeys ?? 10_000
  const cleanupIntervalMs = options.cleanupIntervalMs ?? 30_000
  if (
    !Number.isSafeInteger(maxKeys) ||
    maxKeys < 1 ||
    !Number.isSafeInteger(cleanupIntervalMs) ||
    cleanupIntervalMs < 1 ||
    cleanupIntervalMs > 2_147_483_647
  ) {
    throw new Error('Invalid rate limiter settings')
  }
  const perOperationMax = maxKeys >= 4 ? Math.floor(maxKeys * 0.75) : maxKeys
  let lastTime = -Infinity
  const readTime = () => {
    const time = now()
    if (!Number.isFinite(time) || time < lastTime) throw new Error('Rate limiter clock unavailable')
    lastTime = time
    return time
  }
  // All windows share fixed WINDOW_MS and reset via delete+set, keeping Map strictly sorted by expires.
  const windows = new Map<string, { operation: ApiOperation; count: number; expires: number }>()
  const counts: Record<ApiOperation, number> = { parse: 0, download: 0 }
  let closed = false
  const removeKey = (key: string, entry: { operation: ApiOperation }) => {
    if (windows.delete(key)) counts[entry.operation] = Math.max(0, counts[entry.operation] - 1)
  }
  const cleanup = (time: number) => {
    for (const [key, window] of windows) {
      if (time < window.expires) break
      removeKey(key, window)
    }
  }
  const timer = setInterval(() => {
    try {
      cleanup(readTime())
    } catch {
      /* Keep live budgets when the clock fails. */
    }
  }, cleanupIntervalMs)
  timer.unref()
  return {
    get size() {
      return windows.size
    },
    async limit(operation: ApiOperation, clientId: string): Promise<RateLimitResult> {
      if (closed || !['parse', 'download'].includes(operation) || !clientId || clientId.length > 64)
        return { status: 'unavailable' }
      let time: number
      try {
        time = readTime()
      } catch {
        return { status: 'unavailable' }
      }
      const key = `${operation}:${clientId}`
      let window = windows.get(key)
      if (!window || time >= window.expires) {
        if (window) removeKey(key, window)
        if (windows.size >= maxKeys || counts[operation] >= perOperationMax) cleanup(time)
        if (windows.size >= maxKeys || counts[operation] >= perOperationMax) {
          return { status: 'unavailable' }
        }
        window = { operation, count: 0, expires: time + WINDOW_MS }
        windows.set(key, window)
        counts[operation]++
      }
      if (window.count >= (operation === 'parse' ? 10 : 120)) {
        return { status: 'limited', retryAfter: Math.ceil((window.expires - time) / 1000) }
      }
      window.count++
      return { status: 'allowed' }
    },
    close() {
      closed = true
      clearInterval(timer)
      windows.clear()
      counts.parse = 0
      counts.download = 0
    },
  }
}
