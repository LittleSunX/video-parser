import { afterEach, expect, test, vi } from 'vitest'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gzipSync } from 'node:zlib'
import { createGuardedFetch, isPrivateOrReservedIp } from '../server/src/outbound-guard.ts'
import workerEntry from '../worker/src/index.ts'
import { createCloudflareRuntime } from '../worker/src/cloudflare-runtime.ts'
import { createLogSummary } from '../scripts/diagnostics-summary.mjs'
import { runMonitor } from '../scripts/monitor-runtime.mjs'
import { validateVpsConfig } from '../scripts/deploy-vps.mjs'
import { main as acceptanceMain } from '../scripts/acceptance.mjs'
import { readReleaseArchive } from '../deploy/apply-vps-release.mjs'

const tempDirs = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('outbound IP guard blocks private, loopback, CGNAT, metadata, mapped IPv4, and NAT64 addresses', async () => {
  for (const ip of [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '192.168.1.1',
    '100.64.0.1',
    '169.254.169.254',
    '0.0.0.0',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '64:ff9b::169.254.169.254',
    '64:ff9b::10.0.0.1',
  ]) {
    expect(isPrivateOrReservedIp(ip), ip).toBe(true)
  }

  for (const ip of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111']) {
    expect(isPrivateOrReservedIp(ip), ip).toBe(false)
  }

  const innerFetch = vi.fn(async () => new Response('ok'))
  const guarded = createGuardedFetch(innerFetch, async (host) =>
    host === 'metadata.internal'
      ? [{ address: '169.254.169.254', family: 4 }]
      : [{ address: '93.184.216.34', family: 4 }],
  )
  await expect(guarded('https://metadata.internal/latest')).rejects.toThrow(/blocked/i)
  expect(innerFetch).not.toHaveBeenCalled()

  const allowed = await guarded('https://example.com/ok')
  expect(allowed.status).toBe(200)
  expect(innerFetch).toHaveBeenCalledTimes(1)
})

test('worker entry normalizes IPv6 /64, fails closed on malformed CF-Connecting-IP, and normalizes empty version metadata', async () => {
  const seenKeys = []
  const env = {
    CF_VERSION_METADATA: { id: '   ', tag: '', timestamp: '2026-01-01T00:00:00.000Z' },
    PARSE_RATE_LIMITER: {
      limit: async ({ key }) => {
        seenKeys.push(key)
        return { success: true }
      },
    },
    DOWNLOAD_RATE_LIMITER: { limit: async () => ({ success: true }) },
  }
  const runtime = createCloudflareRuntime(env)
  expect(runtime.version.id).toBe('unknown')
  expect(runtime.version.tag).toBeUndefined()

  const badIp = await workerEntry.fetch(
    new Request('https://api.example/api/health', {
      headers: { 'CF-Connecting-IP': '192.0.2.1, 192.0.2.2' },
    }),
    env,
  )
  expect(badIp.status).toBe(400)
  expect(badIp.headers.get('access-control-allow-origin')).toBe('*')
  expect((await badIp.json()).error.code).toBe('INVALID_CLIENT_ADDRESS')

  await workerEntry.fetch(
    new Request('https://api.example/api/parse', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '2001:db8:abcd:1234::99',
      },
      body: '{}',
    }),
    env,
  )
  expect(seenKeys).toEqual(['video-parser:parse:2001:db8:abcd:1234::/64'])
})

test('diagnostics summary counts NDJSON 5xx only as serverErrors, ignores malformed attempts, and gates 403/429 on non-cancelled', () => {
  const summary = createLogSummary()
  const req4xx = '00000000-0000-4000-8000-000000000001'
  const req5xx = '00000000-0000-4000-8000-000000000002'
  const reqGhost = '00000000-0000-4000-8000-000000000003'
  const reqCancel = '00000000-0000-4000-8000-000000000004'
  // NDJSON 4xx error must NOT increment parse.serverErrors.
  summary.add({
    event: 'request_response',
    requestId: req4xx,
    operation: 'parse',
    status: 200,
    durationMs: 10,
  })
  summary.add({
    event: 'request_error',
    requestId: req4xx,
    operation: 'parse',
    status: 400,
    code: 'INVALID_INPUT',
  })
  summary.add({
    event: 'parse_stream_complete',
    requestId: req4xx,
    outcome: 'error',
    status: 400,
    code: 'INVALID_INPUT',
    durationMs: 10,
  })
  // NDJSON 5xx error MUST increment parse.serverErrors.
  summary.add({
    event: 'request_response',
    requestId: req5xx,
    operation: 'parse',
    status: 200,
    durationMs: 12,
  })
  summary.add({
    event: 'parse_stream_complete',
    requestId: req5xx,
    outcome: 'error',
    status: 502,
    code: 'REQUEST_FAILED',
    durationMs: 12,
  })
  // Malformed upstream_attempt (missing valid attempt number) must be ignored cleanly.
  summary.add({
    event: 'upstream_attempt',
    requestId: reqGhost,
    strategy: 'mobile-feed',
    endpoint: 'bad endpoint!',
    attempt: 0,
    result: 'success',
  })
  // Cancelled 429 must not inflate rateLimited numerator.
  summary.add({
    event: 'upstream_attempt',
    requestId: reqCancel,
    strategy: 'mobile-feed',
    endpoint: 'iesdouyin-detail',
    attempt: 1,
    result: 'cancelled',
    status: 429,
    durationMs: 5,
  })

  const report = summary.finish()
  expect(report.parse.observed).toBe(3)
  expect(report.parse.failed).toBe(2)
  expect(report.parse.serverErrors).toBe(1)
  expect(report.upstream.attempts).toBe(1)
  expect(report.upstream.strategies['mobile-feed'].rateLimited).toBe(0)
  expect(report.upstream.strategies['mobile-feed'].cancelled).toBe(1)
  expect(report.ignoredLines).toBe(1)
})

test('runMonitor recovers stale lockfiles from dead processes and resets state on backward clock step', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'video-parser-monitor-reg-'))
  tempDirs.push(dir)
  const lockPath = join(dir, 'monitor.lock')
  // Create a stale lock (10 minutes old, non-existent PID).
  await fs.writeFile(
    lockPath,
    JSON.stringify({ pid: 999_999_999, startedAt: new Date(Date.now() - 600_000).toISOString() }),
  )
  const baseConfig = {
    healthUrl: 'http://127.0.0.1:8787/api/health',
    unit: 'video-parser.service',
  }
  const emptySummary = createLogSummary().finish()
  const journal = async () => ({
    ok: true,
    accepted: 1,
    versions: { v1: emptySummary },
  })
  // First pass at a future timestamp creates a valid snapshot with matching fingerprint.
  await runMonitor({
    config: baseConfig,
    stateDirectory: dir,
    now: Date.parse('2099-01-01T00:00:00.000Z'),
    healthProbe: async () => ({ ok: false, reason: 'down' }),
    journal,
  })
  // Re-plant stale lock before second pass with backward clock step.
  await fs.writeFile(
    lockPath,
    JSON.stringify({ pid: 999_999_999, startedAt: new Date(Date.now() - 600_000).toISOString() }),
  )
  const result = await runMonitor({
    config: baseConfig,
    stateDirectory: dir,
    now: Date.parse('2026-06-01T00:00:00.000Z'),
    healthProbe: async () => ({ ok: true, version: 'v1' }),
    journal,
  })
  expect(result.report.clockReset).toBe(true)
  expect(result.report.activeAlerts).toEqual([])
  await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('deploy-vps rejects null port and percent-expanded SSH paths, and acceptance validates deadline bounds', async () => {
  expect(() =>
    validateVpsConfig({
      host: '203.0.113.10',
      user: 'deploy',
      port: null,
      identityFile: 'id_ed25519',
      knownHostsFile: 'known_hosts',
      site: 'https://example.com',
    }),
  ).toThrow(/port/i)

  expect(() =>
    validateVpsConfig({
      host: '203.0.113.10',
      user: 'deploy',
      port: 22,
      identityFile: '/tmp/%r/id_ed25519',
      knownHostsFile: 'known_hosts',
      site: 'https://example.com',
    }),
  ).toThrow(/%|SSH/i)

  // acceptance rejects --deadline smaller than --timeout and accepts deadlines above 120s.
  const dir = await fs.mkdtemp(join(tmpdir(), 'video-parser-accept-reg-'))
  tempDirs.push(dir)
  const samplesPath = join(dir, 'samples.json')
  await fs.writeFile(
    samplesPath,
    JSON.stringify({
      samples: [
        {
          kind: 'video',
          input: 'https://v.douyin.com/video1/',
          expected: { images: 0, livePhotos: 0 },
        },
        {
          kind: 'image',
          input: 'https://v.douyin.com/image1/',
          expected: { images: 1, livePhotos: 0 },
        },
        {
          kind: 'live-photo',
          input: 'https://v.douyin.com/live1/',
          expected: { images: 3, livePhotos: 3 },
        },
      ],
    }),
  )
  await expect(
    acceptanceMain([
      '--worker',
      'https://example.com',
      '--samples',
      samplesPath,
      '--timeout',
      '20000',
      '--deadline',
      '10000',
    ]),
  ).rejects.toThrow(/deadline/i)
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  await acceptanceMain([
    '--worker',
    'https://example.com',
    '--samples',
    samplesPath,
    '--timeout',
    '30000',
    '--deadline',
    '180000',
    '--dry-run',
  ])
  stdout.mockRestore()
})

test('apply-vps-release rejects calendar rollover timestamps inside release archives', async () => {
  function tarHeader(name, size) {
    const header = Buffer.alloc(512, 0)
    header.write(name, 0, 100, 'utf8')
    header.write('0000644\0', 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
    header.write('00000000000\0', 136, 12, 'ascii')
    header.fill(0x20, 148, 156)
    header.write('0', 156, 1, 'ascii')
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
    return header
  }
  const commit = 'a'.repeat(40)
  const files = [
    [
      'server/version.json',
      Buffer.from(
        JSON.stringify({
          runtime: 'node',
          id: '11111111-2222-4333-8444-555555555555',
          tag: commit,
          timestamp: '2026-02-31T00:00:00.000Z',
        }),
      ),
    ],
    ['server/index.mjs', Buffer.from('console.log(1)\n')],
    ['frontend/index.html', Buffer.from('<!doctype html>\n')],
    [
      'frontend/version.json',
      Buffer.from(
        JSON.stringify({
          commit,
          timestamp: '2026-02-31T00:00:00.000Z',
        }),
      ),
    ],
  ]
  const blocks = []
  for (const [name, body] of files) {
    blocks.push(tarHeader(name, body.length), body)
    const pad = (512 - (body.length % 512)) % 512
    if (pad) blocks.push(Buffer.alloc(pad, 0))
  }
  blocks.push(Buffer.alloc(1024, 0))
  const archiveBytes = gzipSync(Buffer.concat(blocks))
  const dir = await fs.mkdtemp(join(tmpdir(), 'video-parser-release-reg-'))
  tempDirs.push(dir)
  const archivePath = join(dir, 'release.tar.gz')
  await fs.writeFile(archivePath, archiveBytes)
  const sha256 = createHash('sha256').update(archiveBytes).digest('hex')
  await expect(readReleaseArchive(archivePath, commit, sha256)).rejects.toThrow(/构建时间|版本/)
})
