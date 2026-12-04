import type { ApiRuntime, ApiVersion } from '@video-parser/backend/runtime'

interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

export interface Env {
  CF_VERSION_METADATA?: Omit<ApiVersion, 'runtime'>
  PARSE_RATE_LIMITER: RateLimiter
  DOWNLOAD_RATE_LIMITER: RateLimiter
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function createCloudflareRuntime(env: Env): ApiRuntime {
  const metadata = env?.CF_VERSION_METADATA
  const tag = nonEmpty(metadata?.tag)
  const timestamp = nonEmpty(metadata?.timestamp)
  return {
    version: {
      id: nonEmpty(metadata?.id) ?? 'unknown',
      runtime: 'cloudflare-worker',
      ...(tag ? { tag } : {}),
      ...(timestamp ? { timestamp } : {}),
    },
    async rateLimit(kind, clientId) {
      if (kind !== 'parse' && kind !== 'download') return { status: 'unavailable' }
      const limiter = kind === 'parse' ? env?.PARSE_RATE_LIMITER : env?.DOWNLOAD_RATE_LIMITER
      if (!limiter) {
        console.error(
          JSON.stringify({
            event: 'rate_limit_binding_missing',
            runtime: 'cloudflare-worker',
            operation: kind,
          }),
        )
        return { status: 'unavailable' }
      }
      try {
        const result = await limiter.limit({ key: 'video-parser:' + kind + ':' + clientId })
        if (result.success === true) return { status: 'allowed' }
        if (result.success === false) return { status: 'limited', retryAfter: 60 }
      } catch {
        console.error(
          JSON.stringify({
            event: 'rate_limit_failed',
            runtime: 'cloudflare-worker',
            operation: kind,
          }),
        )
      }
      return { status: 'unavailable' }
    },
  }
}
