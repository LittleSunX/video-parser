import type { VideoInfo } from '../../types/video'

export interface DouyinItem {
  aweme_id?: unknown
  desc?: unknown
  duration?: unknown
  author?: {
    nickname?: unknown
  }
  video?: {
    duration?: unknown
    bit_rate?: unknown
    play_addr?: unknown
    play_addr_h264?: unknown
    download_addr?: unknown
    cover?: unknown
    origin_cover?: unknown
    dynamic_cover?: unknown
  }
  images?: unknown[]
  image_list?: unknown[]
  image_post_info?: {
    images?: unknown[]
    image_list?: unknown[]
  }
  music?: {
    title?: unknown
    play_url?: unknown
  }
}

/** 内部策略结果；由策略选择器汇总完整性后写入 API 响应。 */
export interface ParsedMediaResult {
  video: VideoInfo
  imagesComplete: boolean
}
