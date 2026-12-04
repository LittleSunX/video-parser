import { isIP } from 'node:net'
import type { ServerConfig } from './config'

export function normalizeIp(value: string | undefined): string {
  if (!value || value.includes('%') || !isIP(value)) throw new Error('Invalid client address')
  if (isIP(value) === 4) return value
  const canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1)
  const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(canonical)
  if (!mapped) return canonical
  const high = parseInt(mapped[1], 16)
  const low = parseInt(mapped[2], 16)
  return [high >>> 8, high & 255, low >>> 8, low & 255].join('.')
}

/** 对非回环 IPv6 地址按 /64 网段归约，防止单用户通过轮换 /128 地址绕过限流或打爆限流表。 */
export function ipRateLimitBucket(canonicalIp: string): string {
  if (isIP(canonicalIp) !== 6 || canonicalIp === '::1') return canonicalIp
  const [leftRaw, rightRaw] = canonicalIp.split('::')
  const left = leftRaw ? leftRaw.split(':') : []
  const right = rightRaw ? rightRaw.split(':') : []
  const missing = 8 - left.length - right.length
  const hextets = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right]
  return `${hextets.slice(0, 4).join(':')}::/64`
}

export function clientIdentity(
  peer: string | undefined,
  headers: Headers,
  trustProxy: ServerConfig['trustProxy'],
): string {
  const address = normalizeIp(peer)
  const loopback = address === '::1' || address.startsWith('127.')
  // Nginx must OVERWRITE X-Real-IP with $remote_addr, never append it.
  // X-Forwarded-For and Forwarded are deliberately never consulted.
  if (trustProxy === 'loopback' && loopback && headers.has('x-real-ip')) {
    return ipRateLimitBucket(normalizeIp(headers.get('x-real-ip') ?? undefined))
  }
  return ipRateLimitBucket(address)
}
