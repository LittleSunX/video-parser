import type { Platform } from '../types/video'

const PLATFORM_NAMES: Record<Platform, string> = {
  douyin: '抖音',
  kuaishou: '快手',
  xiaohongshu: '小红书',
  tiktok: 'TikTok',
  unknown: '未知平台',
}

export function platformName(platform: Platform): string {
  return PLATFORM_NAMES[platform]
}
