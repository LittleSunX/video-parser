import type { ImageAsset } from '../types/video'

interface NetworkInformationLike {
  saveData?: boolean
}

function isDataSaverEnabled(): boolean {
  if (typeof navigator === 'undefined') return false
  const connection = (navigator as Navigator & { connection?: NetworkInformationLike }).connection
  return connection?.saveData === true
}

/**
 * 静默预加载当前图片的相邻图片（优先下一张，其次上一张），
 * 严格保持 no-referrer 并尊重用户的省流量模式。
 */
export function createImagePreloader() {
  const seen = new Set<string>()
  const retained: HTMLImageElement[] = []

  function preloadUrl(url: string | undefined) {
    if (!url || seen.has(url)) return
    if (typeof Image === 'undefined' || isDataSaverEnabled()) return
    seen.add(url)
    const image = new Image()
    image.referrerPolicy = 'no-referrer'
    image.decoding = 'async'
    image.src = url
    retained.push(image)
    // 仅保留少量最近预加载引用，避免大图集占用过多对象引用。
    if (retained.length > 6) retained.shift()
  }

  function preloadAdjacent(images: readonly ImageAsset[], currentIndex: number) {
    if (images.length <= 1) return
    preloadUrl(images[currentIndex + 1]?.url)
    preloadUrl(images[currentIndex - 1]?.url)
  }

  function clear() {
    seen.clear()
    retained.length = 0
  }

  return { preloadAdjacent, clear }
}
