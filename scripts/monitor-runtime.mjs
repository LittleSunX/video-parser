import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { advanceAlerts, monitorConfig, validAlertState } from './monitoring/policy.mjs'
import { observeLogs, probeHealth } from './monitoring/observations.mjs'

async function readJson(path, maxBytes) {
  const file = await open(path, 'r')
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > maxBytes) throw new Error('Invalid monitor file')
    const buffer = Buffer.alloc(maxBytes + 1)
    let size = 0
    while (size < buffer.length) {
      const result = await file.read(buffer, size, buffer.length - size, size)
      if (!result.bytesRead) break
      size += result.bytesRead
    }
    if (size > maxBytes) throw new Error('Monitor file exceeds limit')
    return JSON.parse(buffer.subarray(0, size).toString('utf8'))
  } finally {
    await file.close()
  }
}

async function atomicJson(path, data) {
  const temporary = path + '.' + randomUUID() + '.tmp'
  const file = await open(temporary, 'wx', 0o600)
  try {
    try {
      await file.writeFile(JSON.stringify(data) + '\n')
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporary, path)
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

export function journalArguments(config, now, namespace) {
  if (namespace !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(namespace))
    throw new Error('Invalid journal namespace')
  return [
    ...(namespace ? ['--namespace=' + namespace] : []),
    '--unit=' + config.unit,
    '--since',
    '@' + Math.floor(now / 1000 - config.windowSeconds),
    '--until',
    '@' + Math.ceil(now / 1000),
    '--output=json',
    '--no-pager',
    '--quiet',
  ]
}

const STALE_LOCK_MS = 5 * 60 * 1000

function isProcessGone(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error?.code === 'ESRCH'
  }
}

async function acquireLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockPath, 'wx', 0o600)
      try {
        await handle.writeFile(
          JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n',
        )
        await handle.sync()
      } catch (error) {
        try {
          await handle.close()
        } finally {
          await unlink(lockPath).catch(() => {})
        }
        throw error
      }
      return handle
    } catch (error) {
      if (error?.code !== 'EEXIST' || attempt > 0) throw error
      let stale
      try {
        const meta = await readJson(lockPath, 1024)
        const startedAt = Date.parse(meta?.startedAt)
        stale =
          Number.isFinite(startedAt) &&
          Date.now() - startedAt > STALE_LOCK_MS &&
          isProcessGone(meta?.pid)
      } catch {
        stale = false
      }
      if (!stale) throw error
      await unlink(lockPath).catch(() => {})
    }
  }
  throw new Error('Unable to acquire monitor lock')
}

export async function collectJournal(config, now, namespace) {
  const child = spawn('journalctl', journalArguments(config, now, namespace), {
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  })
  const exit = new Promise((resolve) => {
    child.once('error', () => resolve(false))
    child.once('close', (code) => resolve(code === 0))
  })
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000)
  try {
    const logs = await observeLogs(child.stdout, { now, windowSeconds: config.windowSeconds })
    if (!(await exit)) throw new Error('Journal unavailable')
    return logs
  } finally {
    clearTimeout(timer)
    child.kill()
  }
}

/** One bounded sampling pass; the independent timer owns scheduling and survives API restarts. */
export async function runMonitor({
  config,
  stateDirectory,
  lockDirectory = stateDirectory,
  logFile,
  journalNamespace,
  now,
  healthProbe = probeHealth,
  journal = collectJournal,
}) {
  config = monitorConfig(config)
  journalArguments(config, now ?? Date.now(), journalNamespace)
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 })
  await mkdir(lockDirectory, { recursive: true, mode: 0o700 })
  const lockPath = join(lockDirectory, 'monitor.lock')
  const lock = await acquireLock(lockPath)
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([config, logFile ?? '', journalNamespace ?? '']))
    .digest('hex')
  const snapshotPath = join(stateDirectory, 'latest.json')
  try {
    let previous
    try {
      const snapshot = await readJson(snapshotPath, 8 * 1024 * 1024)
      if (snapshot.schema !== 1 || !validAlertState(snapshot.state))
        throw new Error('Invalid saved monitor state')
      if (snapshot.fingerprint === fingerprint) previous = snapshot.state
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    const health = await healthProbe(config.healthUrl)
    // Include this pass's health request even when the previous pass is outside the window.
    let sampledAt = now ?? Date.now()
    let logs
    try {
      if (logFile) {
        const stream = createReadStream(logFile)
        try {
          logs = await observeLogs(stream, { now: sampledAt, windowSeconds: config.windowSeconds })
        } finally {
          stream.destroy()
        }
      } else {
        logs = await journal(config, sampledAt, journalNamespace)
        // journald can timestamp the API's stdout after the HTTP probe has already returned.
        if (
          health.ok &&
          (logs.reason === 'no_usable_records' ||
            (logs.ok && !Object.hasOwn(logs.versions ?? {}, health.version)))
        ) {
          await delay(250)
          sampledAt = now ?? Date.now()
          logs = await journal(config, sampledAt, journalNamespace)
        }
      }
    } catch {
      logs = { ok: false, reason: 'collection_failed', versions: {} }
    }
    const observation = { at: sampledAt, health, logs }
    // NTP 或虚拟机时钟回拨时重置告警状态，避免监控在时钟追平前永久卡死。
    let clockReset = false
    if (previous && sampledAt <= previous.at) {
      previous = undefined
      clockReset = true
    }
    const { state, alerts } = advanceAlerts(previous, observation, config)
    const report = {
      event: 'monitor_observation',
      timestamp: new Date(sampledAt).toISOString(),
      windowSeconds: config.windowSeconds,
      ...(clockReset ? { clockReset: true } : {}),
      health,
      logs,
      activeAlerts: Object.entries(state.rules)
        .filter(([, value]) => value.active)
        .map(([name]) => name),
    }
    // Keep the latest report and alert state in a single atomic snapshot across restarts.
    await atomicJson(snapshotPath, { schema: 1, fingerprint, state, report, alerts })
    return { report, alerts }
  } finally {
    try {
      await lock.close()
    } finally {
      await unlink(lockPath).catch((error) => {
        if (error?.code !== 'ENOENT') throw error
      })
    }
  }
}

export async function monitorMain(args = process.argv.slice(2)) {
  if (args.length === 0 || args.includes('--help')) {
    console.log(
      'Usage: monitor --config <private.json> --state-dir <directory> [--lock-dir <directory>] [--log-file <timestamped.ndjson>] [--journal-namespace <name>]',
    )
    return
  }
  const options = {}
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]
    if (
      !['--config', '--state-dir', '--lock-dir', '--log-file', '--journal-namespace'].includes(
        key,
      ) ||
      options[key] ||
      !args[i + 1] ||
      args[i + 1].startsWith('--')
    )
      throw new Error('Invalid monitor arguments')
    options[key] = args[i + 1]
  }
  if (!options['--config'] || !options['--state-dir'])
    throw new Error('Monitor config and state directory required')
  const { report, alerts } = await runMonitor({
    config: await readJson(resolve(options['--config']), 16 * 1024),
    stateDirectory: resolve(options['--state-dir']),
    ...(options['--lock-dir'] ? { lockDirectory: resolve(options['--lock-dir']) } : {}),
    ...(options['--log-file'] ? { logFile: resolve(options['--log-file']) } : {}),
    journalNamespace: options['--journal-namespace'],
  })
  console.log(JSON.stringify(report))
  for (const event of alerts) console.log(JSON.stringify(event))
}
