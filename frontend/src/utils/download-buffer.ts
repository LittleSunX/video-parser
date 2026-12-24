import { ref } from 'vue'

// 预算计入源媒体与输出 Blob；浏览器复制、解码和下载管理器占用不在此计数中。
export const VIDEO_BUFFER_BYTES = 256 * 1024 * 1024
export const MOBILE_VIDEO_BUFFER_BYTES = 128 * 1024 * 1024
export const LOW_MEMORY_VIDEO_BUFFER_BYTES = 64 * 1024 * 1024
export const PAGE_BUFFER_BUDGET_BYTES = VIDEO_BUFFER_BYTES * 2
// 图片/音乐和 ZIP 的限额独立于视频缓冲预算，避免随视频上限一起增长。
export const SINGLE_BUFFER_BYTES = 64 * 1024 * 1024
export const ZIP_PART_SOURCE_BYTES = 32 * 1024 * 1024

function isMobileBrowser(): boolean {
  if (typeof navigator === 'undefined') return false
  const nav = navigator as Navigator & { userAgentData?: { mobile?: boolean } }
  if (typeof nav.userAgentData?.mobile === 'boolean') return nav.userAgentData.mobile
  const userAgent = navigator.userAgent ?? ''
  if (/iPhone|iPad|iPod|Android|Mobile/i.test(userAgent)) return true
  // iPadOS Safari 默认上报 Macintosh UA，但具备多点触控。
  return /Macintosh/i.test(userAgent) && (navigator.maxTouchPoints ?? 0) > 1
}

/** 在低内存或移动设备上主动降低堆内缓冲上限，让大视频更早转交浏览器原生下载。 */
export function effectiveVideoBufferBytes(): number {
  const memory =
    typeof navigator !== 'undefined'
      ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory
      : undefined
  if (typeof memory === 'number' && memory > 0 && memory <= 4) {
    return LOW_MEMORY_VIDEO_BUFFER_BYTES
  }
  if (isMobileBrowser()) {
    return MOBILE_VIDEO_BUFFER_BYTES
  }
  return VIDEO_BUFFER_BYTES
}

/** 页面内仅允许一个缓冲任务；开始另一任务时释放之前保留的文件。 */
export function createDownloadBufferBudget() {
  const busy = ref(false)
  const reservedBytes = ref(0)
  const heldBytes = ref(0)
  const owners = new Map<symbol, { clear: () => void; bytes: number }>()
  let active: symbol | undefined

  function register(clear: () => void): symbol {
    const owner = Symbol('download')
    owners.set(owner, { clear, bytes: 0 })
    return owner
  }

  function retain(owner: symbol, bytes: number) {
    const entry = owners.get(owner)
    if (!entry) return
    const total = heldBytes.value - entry.bytes + bytes
    if (bytes < 0 || total > PAGE_BUFFER_BUDGET_BYTES)
      throw new Error('当前下载文件超出页面缓冲预算')
    entry.bytes = bytes
    heldBytes.value = total
  }

  function acquire(owner: symbol, bytes: number): (() => void) | undefined {
    if (active || bytes > PAGE_BUFFER_BUDGET_BYTES || !owners.has(owner)) return
    // 同一批量任务的失败重试保留本包文件，其他任务释放其保存与重试引用。
    for (const [key, entry] of owners) {
      if (key !== owner) {
        entry.clear()
        retain(key, 0)
      }
    }
    const lease = Symbol('buffer-lease')
    active = lease
    busy.value = true
    reservedBytes.value = bytes
    return () => {
      if (active !== lease) return
      active = undefined
      busy.value = false
      reservedBytes.value = 0
    }
  }

  function clearRetained(): boolean {
    if (active) return false
    for (const [owner, entry] of owners) {
      entry.clear()
      retain(owner, 0)
    }
    return true
  }

  return { busy, reservedBytes, heldBytes, register, retain, acquire, clearRetained }
}

export type DownloadBufferBudget = ReturnType<typeof createDownloadBufferBudget>
