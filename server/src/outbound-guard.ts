import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

function parseIpv4Octets(ip: string): [number, number, number, number] | undefined {
  const parts = ip.split('.')
  if (parts.length !== 4) return undefined
  const nums = parts.map((part) => Number(part))
  if (nums.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return undefined
  return nums as [number, number, number, number]
}

function isPrivateIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip)
  if (!octets) return true
  const [a, b, c] = octets
  if (a === 0) return true // 0.0.0.0/8 ("this" network)
  if (a === 10) return true // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 (CGNAT / RFC 6598)
  if (a === 127) return true // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return true // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
  return false
}

function expandIpv6Hextets(ip: string): number[] | undefined {
  let canonical: string
  try {
    canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1)
  } catch {
    return undefined
  }
  const [leftRaw, rightRaw, extra] = canonical.split('::')
  if (extra !== undefined) return undefined
  const left = leftRaw ? leftRaw.split(':') : []
  const right = rightRaw ? rightRaw.split(':') : []
  const missing = 8 - left.length - right.length
  if (missing < 0 || (rightRaw === undefined && missing !== 0)) return undefined
  const parts = [...left, ...Array<string>(missing).fill('0'), ...right]
  if (parts.length !== 8) return undefined
  const hextets = parts.map((part) => parseInt(part, 16))
  if (hextets.some((value) => !Number.isInteger(value) || value < 0 || value > 0xffff)) {
    return undefined
  }
  return hextets
}

export function isPrivateOrReservedIp(ip: string): boolean {
  if (!ip || ip.includes('%')) return true
  const family = isIP(ip)
  if (family === 4) return isPrivateIpv4(ip)
  if (family !== 6) return true
  const hextets = expandIpv6Hextets(ip)
  if (!hextets) return true
  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets
  const allZeroPrefix = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0
  // :: /128 and ::1 /128
  if (allZeroPrefix && h5 === 0 && h6 === 0 && (h7 === 0 || h7 === 1)) return true
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (allZeroPrefix && h5 === 0xffff) {
    const ipv4 = [h6 >>> 8, h6 & 0xff, h7 >>> 8, h7 & 0xff].join('.')
    return isPrivateIpv4(ipv4)
  }
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    const ipv4 = [h6 >>> 8, h6 & 0xff, h7 >>> 8, h7 & 0xff].join('.')
    return isPrivateIpv4(ipv4)
  }
  // 100::/64 (discard-only)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true
  // 2001:db8::/32 (documentation)
  if (h0 === 0x2001 && h1 === 0x0db8) return true
  // fc00::/7 (unique local)
  if ((h0 & 0xfe00) === 0xfc00) return true
  // fe80::/10 (link-local) & fec0::/10 (deprecated site-local)
  if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) return true
  // ff00::/8 (multicast)
  if ((h0 & 0xff00) === 0xff00) return true
  return false
}

export type LookupAll = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<Array<{ address: string; family: number }>>

export function createGuardedFetch(
  baseFetch: typeof globalThis.fetch,
  lookupAll: LookupAll = (hostname, options) => lookup(hostname, options),
): typeof globalThis.fetch {
  return async (input, init) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    let url: URL
    try {
      url = new URL(rawUrl)
    } catch {
      return baseFetch(input, init)
    }
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      const host =
        url.hostname.startsWith('[') && url.hostname.endsWith(']')
          ? url.hostname.slice(1, -1)
          : url.hostname
      if (isIP(host)) {
        if (isPrivateOrReservedIp(host)) throw new TypeError('Blocked private outbound IP')
      } else {
        const records = await lookupAll(host, { all: true, verbatim: true })
        if (!records.length || records.some((record) => isPrivateOrReservedIp(record.address))) {
          throw new TypeError('Blocked private outbound IP')
        }
      }
    }
    return baseFetch(input, init)
  }
}

export function installOutboundIpGuard(): void {
  // 离线 Nginx 集成测试使用 --import 预加载本地回环夹具 fetch，不重复包装。
  if (process.env.NGINX_FIXTURE_ORIGIN) return
  globalThis.fetch = createGuardedFetch(globalThis.fetch)
}
