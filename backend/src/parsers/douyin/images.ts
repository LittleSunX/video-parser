import { isSafeHttpUrl } from '../../../../shared/video-contract'
import type { ImageAsset } from '../../types/video'
import type { ParsedMediaResult } from './types'
import { normalizeUrl, extractFirstUrl, toPlayableUrl } from './text'

const MAX_IMAGE_SLOTS = 500
const MAX_URL_EXTRACTION_DEPTH = 16
const MAX_URLS_PER_SOURCE = 64

// 身份信息只在解析期间使用，不暴露在 API 中。
const identities = new WeakMap<ImageAsset, Set<string>>()
const declaredLivePhotos = new WeakSet<ImageAsset>()
// API arrays only contain usable assets; keep missing slots for subsequent parser merges.
interface ImageSlots {
  assets: ImageAsset[]
  minImages: number
  minLivePhotos: number
}
const slotsByVisibleImages = new WeakMap<ImageAsset[], ImageSlots>()

function keys(asset: ImageAsset): Set<string> {
  return new Set([
    ...(identities.get(asset) ?? []),
    ...(asset.url ? ['image:' + asset.url.replace(/^http:\/\//i, 'https://')] : []),
    ...(asset.livePhotoUrl
      ? ['live:' + asset.livePhotoUrl.replace(/^http:\/\//i, 'https://')]
      : []),
  ])
}

function mergeSlots(assets: ImageAsset[]): ImageAsset[] {
  const slots: Array<ImageAsset | undefined> = []
  const indexByKey = new Map<string, number>()
  const indexByRef = new Map<ImageAsset, number>()
  let activeCount = 0

  for (const asset of assets) {
    const identity = keys(asset)
    const matchedIndices = new Set<number>()
    const refIndex = indexByRef.get(asset)
    if (refIndex !== undefined && slots[refIndex] !== undefined) matchedIndices.add(refIndex)
    for (const key of identity) {
      const idx = indexByKey.get(key)
      if (idx !== undefined && slots[idx] !== undefined) matchedIndices.add(idx)
    }

    if (!matchedIndices.size) {
      if (activeCount >= MAX_IMAGE_SLOTS) continue
      const pos = slots.length
      slots.push(asset)
      activeCount++
      indexByRef.set(asset, pos)
      for (const key of identity) indexByKey.set(key, pos)
      continue
    }

    const ordered = [...matchedIndices].sort((a, b) => a - b)
    const primaryPos = ordered[0]!
    const existing = slots[primaryPos]!
    if (ordered.length === 1 && existing === asset) continue

    const matches = ordered.map((pos) => slots[pos]!)
    const expectsLivePhoto =
      declaredLivePhotos.has(asset) || matches.some((entry) => declaredLivePhotos.has(entry))
    let merged = existing
    for (const incoming of [...matches.slice(1), asset]) {
      const sameWatermark = Boolean(merged.watermarkFree) === Boolean(incoming.watermarkFree)
      const upgradesToHttps =
        sameWatermark &&
        !!incoming.url &&
        !isSafeHttpUrl(merged.url, true) &&
        isSafeHttpUrl(incoming.url, true)
      const preferIncoming =
        !merged.url ||
        (!!incoming.url && ((!merged.watermarkFree && incoming.watermarkFree) || upgradesToHttps))
      const mergedLive = merged.livePhotoUrl || incoming.livePhotoUrl
      merged = {
        url: preferIncoming ? incoming.url : merged.url,
        watermarkFree: preferIncoming ? incoming.watermarkFree : merged.watermarkFree,
        ...(mergedLive ? { livePhotoUrl: mergedLive } : {}),
      }
      for (const key of keys(incoming)) identity.add(key)
    }
    for (const entry of matches) for (const key of keys(entry)) identity.add(key)
    identities.set(merged, identity)
    if (expectsLivePhoto) declaredLivePhotos.add(merged)

    slots[primaryPos] = merged
    indexByRef.set(merged, primaryPos)
    for (const pos of ordered.slice(1)) {
      const removed = slots[pos]
      if (removed) {
        indexByRef.delete(removed)
        slots[pos] = undefined
        activeCount--
      }
    }
    for (const key of identity) indexByKey.set(key, primaryPos)
  }

  return slots.filter((entry): entry is ImageAsset => entry !== undefined)
}

function visibleImages(slots: ImageSlots): ImageAsset[] {
  const images = slots.assets.filter((asset) => !!asset.url || !!asset.livePhotoUrl)
  if (images.length !== slots.assets.length || slots.minImages || slots.minLivePhotos)
    slotsByVisibleImages.set(images, slots)
  return images
}

function mergeImageSlots(lists: ImageSlots[]): ImageSlots {
  return {
    assets: mergeSlots(lists.flatMap((list) => list.assets)),
    minImages: Math.max(0, ...lists.map((list) => list.minImages)),
    minLivePhotos: Math.max(0, ...lists.map((list) => list.minLivePhotos)),
  }
}

export function mergeImageAssets(first: ImageAsset[], second: ImageAsset[]): ImageAsset[] {
  return visibleImages(
    mergeImageSlots(
      [first, second].map(
        (assets) => slotsByVisibleImages.get(assets) ?? { assets, minImages: 0, minLivePhotos: 0 },
      ),
    ),
  )
}

export function extractImageAssets(input: unknown): ImageAsset[] {
  return extractImageLists([input]).images
}

export function extractImageLists(inputs: unknown[]): {
  images: ImageAsset[]
  imagesComplete: boolean
} {
  const lists = inputs.filter(Array.isArray).map(extractSlots)
  // Count distinct usable assets, not duplicate entries or placeholders, when choosing order.
  const ranked = lists
    .map((slots) => ({
      slots,
      usable: slots.assets.filter((asset) => !!asset.url || !!asset.livePhotoUrl).length,
    }))
    .sort((a, b) => b.usable - a.usable)
  const images = visibleImages(
    ranked.length === 1 ? ranked[0].slots : mergeImageSlots(ranked.map((list) => list.slots)),
  )
  return { images, imagesComplete: hasAllImageResources(images) }
}

function extractSlots(input: unknown[]): ImageSlots {
  const assets: ImageAsset[] = []
  let unknownImages = 0
  let unknownLivePhotos = 0
  for (const image of input) {
    if (!image || typeof image !== 'object' || Array.isArray(image)) {
      unknownImages++
      continue
    }

    const object = image as Record<string, unknown>
    const selected = selectBestImageUrl(object)
    const livePhotoUrl = extractLivePhotoUrl(object)

    const rawImage = selected?.url ? selected.url.trim() : ''
    const normalizedImage = isSafeHttpUrl(rawImage) ? rawImage : ''
    const rawLive = livePhotoUrl ? toPlayableUrl(livePhotoUrl.trim()) : undefined
    const normalizedLive = rawLive && isSafeHttpUrl(rawLive) ? rawLive : undefined

    const asset: ImageAsset = {
      url: normalizedImage,
      ...(normalizedLive ? { livePhotoUrl: normalizedLive } : {}),
      watermarkFree: selected?.watermarkFree ?? false,
    }
    const uri = extractUri(object)
    if (uri) identities.set(asset, new Set(['uri:' + uri]))
    const live = !!(object.video || object.video_play_addr || object.video_download_addr)
    // Without an identity, keep only a count. A fuller list can confirm the count without pairing by position.
    if (!uri && !asset.url && !asset.livePhotoUrl) {
      unknownImages++
      if (live) unknownLivePhotos++
      continue
    }
    if (live) declaredLivePhotos.add(asset)
    assets.push(asset)
  }

  const unique = mergeSlots(assets)
  return {
    assets: unique,
    minImages: unknownImages ? unique.length + unknownImages : 0,
    minLivePhotos: unknownLivePhotos
      ? unique.filter((asset) => asset.livePhotoUrl || declaredLivePhotos.has(asset)).length +
        unknownLivePhotos
      : 0,
  }
}

export interface ImageUrlCandidate {
  url: string
  source: string
  rank: number
  watermarkFree: boolean
}

export function selectBestImageUrl(image: Record<string, unknown>): ImageUrlCandidate | undefined {
  const sources: Array<[string, unknown, number, boolean]> = [
    ['watermark_free_download_url_list', image.watermark_free_download_url_list, 0, true],
    ['watermarkFreeDownloadUrlList', image.watermarkFreeDownloadUrlList, 0, true],
    ['origin_image', image.origin_image, 1, true],
    ['originImage', image.originImage, 1, true],
    ['display_image', image.display_image, 2, true],
    ['displayImage', image.displayImage, 2, true],
    ['url_list', image.url_list, 3, false],
    ['urlList', image.urlList, 3, false],
    ['image_url', image.image_url, 4, false],
    ['image', image.image, 4, false],
    ['origin_url', image.origin_url, 4, false],
    ['download_url', image.download_url, 10, false],
    ['download_addr', image.download_addr, 11, false],
    ['download_url_list', image.download_url_list, 12, false],
  ]

  const candidates: Array<ImageUrlCandidate & { secure: boolean; formatRank: number }> = []

  for (const [source, value, rank, watermarkFree] of sources) {
    for (const url of extractAllUrls(value)) {
      candidates.push({
        url,
        source,
        rank,
        watermarkFree: watermarkFree && !isWatermarkedMediaUrl(url),
        secure: isSafeHttpUrl(url, true),
        formatRank: imageFormatRank(url),
      })
    }
  }

  candidates.sort((left, right) => {
    if (left.watermarkFree !== right.watermarkFree) return left.watermarkFree ? -1 : 1
    if (left.rank !== right.rank) return left.rank - right.rank
    if (left.secure !== right.secure) return left.secure ? -1 : 1
    return left.formatRank - right.formatRank
  })

  const best = candidates[0]
  return best
    ? { url: best.url, source: best.source, rank: best.rank, watermarkFree: best.watermarkFree }
    : undefined
}

export function extractAllUrls(input: unknown, depth = 0): string[] {
  if (depth > MAX_URL_EXTRACTION_DEPTH) return []
  if (typeof input === 'string') {
    const value = normalizeUrl(input).trim()
    return isSafeHttpUrl(value) ? [value] : []
  }

  if (Array.isArray(input)) {
    const urls: string[] = []
    for (const item of input) {
      if (urls.length >= MAX_URLS_PER_SOURCE) break
      for (const url of extractAllUrls(item, depth + 1)) {
        urls.push(url)
        if (urls.length >= MAX_URLS_PER_SOURCE) break
      }
    }
    return urls
  }

  if (input && typeof input === 'object') {
    const object = input as Record<string, unknown>
    let fallback: string[] = []
    for (const key of ['url_list', 'urlList', 'url', 'src']) {
      if (key in object) {
        const urls = extractAllUrls(object[key], depth + 1)
        if (urls.some((url) => isSafeHttpUrl(url, true))) {
          return [...fallback, ...urls].slice(0, MAX_URLS_PER_SOURCE)
        }
        if (fallback.length === 0) fallback = urls
      }
    }
    return fallback.slice(0, MAX_URLS_PER_SOURCE)
  }

  return []
}

export function isWatermarkedMediaUrl(url: string): boolean {
  const normalized = url.toLowerCase()
  return [
    'tplv-dy-water',
    'dy-water',
    'owner_watermark',
    'watermark_image',
    'watermark=1',
    'playwm',
  ].some((hint) => normalized.includes(hint))
}

export function imageFormatRank(url: string): number {
  const path = (() => {
    try {
      return new URL(url).pathname.toLowerCase()
    } catch {
      return url.toLowerCase()
    }
  })()

  return path.includes('.webp') ? 1 : 0
}

export function isHighConfidenceImageResult(result: ParsedMediaResult): boolean {
  const images = result.video.images ?? []
  if (images.length === 0) return false
  const allClean = images.every((image) => !!image.url && image.watermarkFree)
  return allClean && result.imagesComplete && hasAllImageResources(images)
}

export function hasAllImageResources(images: ImageAsset[]): boolean {
  const slots = slotsByVisibleImages.get(images)
  return (
    images.length > 0 &&
    (!slots ||
      (images.length >= slots.minImages &&
        images.filter((image) => !!image.livePhotoUrl).length >= slots.minLivePhotos)) &&
    (slots?.assets ?? images).every(
      (image) => !!image.url && (!declaredLivePhotos.has(image) || !!image.livePhotoUrl),
    )
  )
}

function isLiveVideoAddress(url: string): boolean {
  return !/\.mp3$/i.test(new URL(url).pathname)
}

export function extractLivePhotoUrl(image: Record<string, unknown>): string | undefined {
  let video: Record<string, unknown> | undefined

  if (image.video && typeof image.video === 'object' && !Array.isArray(image.video)) {
    video = image.video as Record<string, unknown>
  } else if (image.video_play_addr && typeof image.video_play_addr === 'object') {
    video = { play_addr: image.video_play_addr }
  } else if (image.video_download_addr && typeof image.video_download_addr === 'object') {
    video = { download_addr: image.video_download_addr }
  }

  if (!video) return undefined

  for (const key of ['play_addr', 'play_addr_h264', 'play_addr_lowbr', 'download_addr']) {
    const address = video[key]
    const uri = extractUri(address)
    const uriIsUrl = !!uri && /^https?:/i.test(uri)
    if (uri && !uriIsUrl && !/mp3/i.test(uri)) return buildLivePhotoPlayUrl(uri)
    const directUrl = extractFirstUrl(uriIsUrl ? [uri, address] : address, isLiveVideoAddress)
    if (directUrl) return directUrl
  }

  const vid = typeof video.vid === 'string' ? video.vid.trim() : ''
  if (/^https?:/i.test(vid)) return extractFirstUrl(vid, isLiveVideoAddress)
  return vid && !/mp3/i.test(vid) ? buildLivePhotoPlayUrl(vid) : undefined
}

export function extractUri(input: unknown): string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const uri = (input as Record<string, unknown>).uri
  return typeof uri === 'string' && uri.trim() ? uri.trim() : undefined
}

export function buildLivePhotoPlayUrl(videoId: string): string {
  return (
    'https://www.iesdouyin.com/aweme/v1/play/?video_id=' +
    encodeURIComponent(videoId) +
    '&ratio=1080p&line=0&is_play_url=1&source=PackSourceEnum_PUBLISH'
  )
}
