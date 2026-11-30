import { afterAll, beforeAll, expect, test } from 'vitest'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { builtinModules } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
let dir
let output
const children = new Set()
beforeAll(async () => {
  const { buildServer } = await import('../server/build.mjs')
  dir = await mkdtemp(join(tmpdir(), 'video-parser-node-build-'))
  output = await buildServer({ outdir: dir })
}, 30_000)
afterAll(async () => {
  for (const child of children) child.kill()
  if (dir) await rm(dir, { recursive: true, force: true })
})

async function probePort(candidate) {
  const socket = createServer()
  try {
    socket.listen(candidate, '127.0.0.1')
    await once(socket, 'listening')
    return socket.address().port
  } finally {
    if (socket.listening) await new Promise((resolve) => socket.close(resolve))
  }
}
async function freePort() {
  // Stay outside OS ephemeral ranges (Linux 32768-60999, macOS/Windows 49152-65535)
  // so parallel listen(0) fixtures in other test workers cannot claim the port first.
  for (let i = 0; i < 20; i++) {
    const candidate = 20_000 + Math.floor(Math.random() * 12_000)
    try {
      return await probePort(candidate)
    } catch {
      // Try another port if this one is already bound.
    }
  }
  return probePort(0)
}
async function launch(extraEnv = {}) {
  const port = await freePort()
  // Windows kill(SIGTERM) is forceful, so deliver the OS event to the actual CLI listener via IPC.
  await writeFile(
    join(dir, 'signal-runner.mjs'),
    "process.on('message', m => { if (m === 'SIGTERM') process.emit('SIGTERM') }); await import('./index.mjs')\n",
  )
  const child = spawn(process.execPath, [join(dir, 'signal-runner.mjs')], {
    cwd: dir,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      TRUST_PROXY: 'none',
      SHUTDOWN_TIMEOUT_MS: '100',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  children.add(child)
  let text = ''
  child.stdout.on('data', (chunk) => {
    text += chunk
  })
  child.stderr.on('data', (chunk) => {
    text += chunk
  })
  const exit = once(child, 'exit').then(([code, signal]) => {
    children.delete(child)
    return { code, signal }
  })
  const url = `http://127.0.0.1:${port}`
  return { child, exit, url, logs: () => text }
}
async function health(app) {
  for (let i = 0; i < 200; i++) {
    if (app.child.exitCode !== null) throw Error('CLI exited: ' + app.logs())
    if (app.logs().includes('"event":"server_listening"')) {
      return (await fetch(app.url + '/api/health')).json()
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw Error('CLI did not listen: ' + app.logs())
}
async function stop(app) {
  if (process.platform === 'win32') app.child.send('SIGTERM')
  else app.child.kill('SIGTERM')
  return app.exit
}

test('build emits standalone API and monitor bundles with an immutable API identity', async () => {
  const version = JSON.parse(await readFile(join(dir, 'version.json'), 'utf8'))
  expect(version).toEqual({
    runtime: 'node',
    id: expect.stringMatching(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/),
    tag: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    timestamp: expect.any(String),
  })
  expect(new Date(version.timestamp).toISOString()).toBe(version.timestamp)
  const allowed = new Set(builtinModules.flatMap((name) => [name, 'node:' + name]))
  const imports = Object.values(output.metafile.outputs).flatMap((file) => file.imports)
  expect(imports.every((item) => item.external && allowed.has(item.path))).toBe(true)
  expect(await readFile(join(dir, 'index.mjs'), 'utf8')).not.toContain('cloudflare:')
  const monitorHelp = execFileSync(process.execPath, [join(dir, 'monitor.mjs'), '--help'], {
    cwd: dir,
    encoding: 'utf8',
  })
  expect(monitorHelp).toContain('--state-dir')
  expect(monitorHelp.match(/Usage:/g)).toHaveLength(1)
  const { buildServer } = await import('../server/build.mjs')
  const next = await buildServer({ outdir: join(dir, 'next') })
  expect(next.version.id).not.toBe(version.id)
  expect(next.version.tag).toBe(version.tag)
})

test('bundled monitor samples the running API and writes one private snapshot without node_modules', async () => {
  const app = await launch()
  try {
    const result = await health(app)
    const config = join(dir, 'monitor-config.json')
    const logs = join(dir, 'monitor-fixture.ndjson')
    const state = join(dir, 'monitor-state')
    await writeFile(config, JSON.stringify({ healthUrl: app.url + '/api/health' }))
    await writeFile(
      logs,
      JSON.stringify({
        event: 'parse_selection',
        requestId: '00000000-0000-4000-8000-000000000001',
        timestamp: new Date().toISOString(),
        runtime: 'node',
        version: result.data.version,
        outcome: 'success',
        reason: 'complete',
        sinceRequestMs: 100,
      }),
    )
    const output = execFileSync(
      process.execPath,
      [join(dir, 'monitor.mjs'), '--config', config, '--state-dir', state, '--log-file', logs],
      { cwd: dir, encoding: 'utf8' },
    )
    const report = JSON.parse(output)
    expect(report.health).toMatchObject({ ok: true, version: result.data.version })
    expect(report.logs.versions[result.data.version].parse.complete).toBe(1)
    expect(JSON.parse(await readFile(join(state, 'latest.json'), 'utf8')).report).toEqual(report)
  } finally {
    await stop(app)
  }
})

test('bundled CLI runs without node_modules, survives cwd changes and keeps version across restarts', async () => {
  const version = JSON.parse(await readFile(join(dir, 'version.json'), 'utf8'))
  for (let i = 0; i < 2; i++) {
    const app = await launch()
    const result = await health(app)
    expect(result.data).toMatchObject({
      runtime: 'node',
      version: version.id,
      versionTag: version.tag,
      versionCreatedAt: version.timestamp,
    })
    expect(await stop(app)).toEqual({ code: 0, signal: null })
    expect(app.logs()).toContain('server_stopped')
  }
  expect(JSON.parse(await readFile(join(dir, 'version.json'), 'utf8'))).toEqual(version)
}, 10_000)

test('CLI refuses missing or invalid metadata and invalid configuration without disclosing values', async () => {
  const original = await readFile(join(dir, 'version.json'), 'utf8')
  const marker = 'PRIVATE_UPSTREAM?token=secret'
  try {
    for (const contents of [
      null,
      '{bad',
      JSON.stringify({ ...JSON.parse(original), id: marker }),
      JSON.stringify({ ...JSON.parse(original), tag: 'short' }),
    ]) {
      if (contents === null) await rm(join(dir, 'version.json'))
      else await writeFile(join(dir, 'version.json'), contents)
      const app = await launch()
      expect((await app.exit).code).toBe(1)
      expect(app.logs()).toContain('startup_failed')
      expect(app.logs()).not.toContain(marker)
      await expect(fetch(app.url + '/api/health')).rejects.toThrow()
    }
  } finally {
    await writeFile(join(dir, 'version.json'), original)
  }
  const invalid = await launch({ TRUST_PROXY: marker })
  expect((await invalid.exit).code).toBe(1)
  expect(invalid.logs()).not.toContain(marker)
}, 10_000)

test('version loader rejects incomplete, malformed and foreign metadata rather than inventing defaults', async () => {
  const { validateNodeVersion, loadVersion } = await import('../server/src/version.ts')
  const version = JSON.parse(await readFile(join(dir, 'version.json'), 'utf8'))
  expect(await loadVersion(join(dir, 'version.json'))).toEqual(version)
  expect(Object.isFrozen(validateNodeVersion(version))).toBe(true)
  for (const input of [
    null,
    {},
    { ...version, runtime: 'cloudflare-worker' },
    { ...version, id: 'unknown' },
    { ...version, tag: undefined },
    { ...version, tag: 'a'.repeat(39) },
    { ...version, timestamp: undefined },
    { ...version, timestamp: '2026-02-30T00:00:00.000Z' },
    { ...version, timestamp: 'not-a-date' },
  ])
    expect(() => validateNodeVersion(input)).toThrow('Invalid build metadata')
  await expect(loadVersion(resolve(dir, 'missing.json'))).rejects.toThrow('Invalid build metadata')
})

test('backend exports and shared tsconfig paths stay in sync without per-runtime duplication', async () => {
  const pkg = JSON.parse(await readFile(join(root, 'backend/package.json'), 'utf8'))
  const sharedRaw = (await readFile(join(root, 'backend/tsconfig.paths.json'), 'utf8')).replace(
    /^\s*\/\/.*$/gm,
    '',
  )
  const shared = JSON.parse(sharedRaw)
  const expectedPaths = Object.fromEntries(
    Object.entries(pkg.exports).map(([subpath, target]) => [
      `${pkg.name}/${subpath.replace(/^\.\//, '')}`,
      [target],
    ]),
  )
  expect(shared.compilerOptions.paths).toEqual(expectedPaths)

  for (const runtimeConfig of ['server/tsconfig.json', 'worker/tsconfig.json']) {
    const parsed = JSON.parse(await readFile(join(root, runtimeConfig), 'utf8'))
    expect(parsed.extends).toBe('../backend/tsconfig.paths.json')
    expect(parsed.compilerOptions.paths).toBeUndefined()
  }
})
