import { afterEach, expect, test, vi } from 'vitest'
import {
  createPreparedDownload,
  PREPARED_DOWNLOAD_TTL_MS,
} from '../frontend/src/utils/prepared-download'
import {
  createDownloadBufferBudget,
  effectiveVideoBufferBytes,
  LOW_MEMORY_VIDEO_BUFFER_BYTES,
  MOBILE_VIDEO_BUFFER_BYTES,
  PAGE_BUFFER_BUDGET_BYTES,
  SINGLE_BUFFER_BYTES,
  VIDEO_BUFFER_BYTES,
  ZIP_PART_SOURCE_BYTES,
} from '../frontend/src/utils/download-buffer'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function browser() {
  const clicks = []
  vi.stubGlobal('document', {
    body: { appendChild: vi.fn() },
    createElement: () => ({
      click() {
        clicks.push({ href: this.href, filename: this.download })
      },
      remove: vi.fn(),
    }),
  })
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:prepared')
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  return { clicks, create, revoke }
}

test('repeated click saves reuse one URL, and clearing releases the file immediately', () => {
  vi.useFakeTimers()
  const { clicks, create, revoke } = browser()
  const prepared = createPreparedDownload()
  const blob = new Blob(['same bytes'], { type: 'video/mp4' })
  prepared.prepare(blob, 'video.mp4')
  prepared.save()
  prepared.save()
  prepared.save()
  expect(clicks).toEqual(new Array(3).fill({ href: 'blob:prepared', filename: 'video.mp4' }))
  expect(create).toHaveBeenCalledExactlyOnceWith(blob)
  expect(revoke).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(1)
  prepared.clear()
  expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:prepared')
  expect(prepared.canSave.value).toBe(false)
  expect(prepared.save()).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
})

test('TTL releases the file and URL after the last save, without revoking an active retry early', async () => {
  vi.useFakeTimers()
  const { revoke } = browser()
  const expired = vi.fn()
  const prepared = createPreparedDownload(expired)
  prepared.prepare(new Blob(['data']), 'file.zip')
  prepared.save()
  await vi.advanceTimersByTimeAsync(PREPARED_DOWNLOAD_TTL_MS - 1)
  expect(prepared.canSave.value).toBe(true)
  prepared.save()
  await vi.advanceTimersByTimeAsync(1)
  expect(revoke).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(PREPARED_DOWNLOAD_TTL_MS - 1)
  expect(prepared.canSave.value).toBe(false)
  expect(revoke).toHaveBeenCalledOnce()
  expect(expired).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

test('buffer tasks are mutually exclusive and a new task releases retained files before reserving', () => {
  const budget = createDownloadBufferBudget()
  const clearFirst = vi.fn()
  const first = budget.register(clearFirst)
  const second = budget.register(vi.fn())
  const releaseFirst = budget.acquire(first, PAGE_BUFFER_BUDGET_BYTES)
  expect(budget.busy.value).toBe(true)
  expect(budget.acquire(second, PAGE_BUFFER_BUDGET_BYTES)).toBeUndefined()
  expect(clearFirst).not.toHaveBeenCalled()
  budget.retain(first, SINGLE_BUFFER_BYTES)
  expect(budget.heldBytes.value).toBe(SINGLE_BUFFER_BYTES)
  releaseFirst()
  expect(budget.acquire(second, PAGE_BUFFER_BUDGET_BYTES + 1)).toBeUndefined()
  expect(clearFirst).not.toHaveBeenCalled()
  const releaseSecond = budget.acquire(second, PAGE_BUFFER_BUDGET_BYTES)
  expect(clearFirst).toHaveBeenCalledOnce()
  expect(budget.heldBytes.value).toBe(0)
  expect(budget.reservedBytes.value).toBe(PAGE_BUFFER_BUDGET_BYTES)
  releaseFirst()
  expect(budget.busy.value).toBe(true)
  releaseSecond()
  expect(budget.busy.value).toBe(false)
  expect(budget.reservedBytes.value).toBe(0)
  expect(ZIP_PART_SOURCE_BYTES).toBe(32 * 1024 * 1024)
})

test('video buffering grows while small-file and ZIP limits stay unchanged', () => {
  expect(VIDEO_BUFFER_BYTES).toBe(256 * 1024 * 1024)
  expect(MOBILE_VIDEO_BUFFER_BYTES).toBe(128 * 1024 * 1024)
  expect(LOW_MEMORY_VIDEO_BUFFER_BYTES).toBe(64 * 1024 * 1024)
  expect(PAGE_BUFFER_BUDGET_BYTES).toBe(512 * 1024 * 1024)
  expect(SINGLE_BUFFER_BYTES).toBe(64 * 1024 * 1024)
  expect(ZIP_PART_SOURCE_BYTES).toBe(32 * 1024 * 1024)
})

test('effective video buffer cap steps down on mobile and low-memory devices', () => {
  vi.stubGlobal('navigator', {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0',
    deviceMemory: 8,
  })
  expect(effectiveVideoBufferBytes()).toBe(VIDEO_BUFFER_BYTES)

  vi.stubGlobal('navigator', {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0',
    deviceMemory: 4,
  })
  expect(effectiveVideoBufferBytes()).toBe(LOW_MEMORY_VIDEO_BUFFER_BYTES)

  vi.stubGlobal('navigator', {
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
  })
  expect(effectiveVideoBufferBytes()).toBe(MOBILE_VIDEO_BUFFER_BYTES)

  vi.stubGlobal('navigator', {
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
    maxTouchPoints: 5,
  })
  expect(effectiveVideoBufferBytes()).toBe(MOBILE_VIDEO_BUFFER_BYTES)

  vi.stubGlobal('navigator', {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) Mobile',
    userAgentData: { mobile: true },
    deviceMemory: 8,
  })
  expect(effectiveVideoBufferBytes()).toBe(MOBILE_VIDEO_BUFFER_BYTES)

  vi.stubGlobal('navigator', {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) Mobile',
    userAgentData: { mobile: true },
    deviceMemory: 4,
  })
  expect(effectiveVideoBufferBytes()).toBe(LOW_MEMORY_VIDEO_BUFFER_BYTES)
})

test('retained buffers cannot exceed the page total, and native tasks cannot clear an active buffer', () => {
  const budget = createDownloadBufferBudget()
  const first = budget.register(vi.fn())
  const second = budget.register(vi.fn())
  budget.retain(first, VIDEO_BUFFER_BYTES)
  budget.retain(second, VIDEO_BUFFER_BYTES)
  expect(budget.heldBytes.value).toBe(PAGE_BUFFER_BUDGET_BYTES)
  expect(() => budget.retain(second, VIDEO_BUFFER_BYTES + 1)).toThrow('预算')
  const release = budget.acquire(first, PAGE_BUFFER_BUDGET_BYTES)
  expect(budget.clearRetained()).toBe(false)
  release()
  expect(budget.clearRetained()).toBe(true)
  expect(budget.heldBytes.value).toBe(0)
})
