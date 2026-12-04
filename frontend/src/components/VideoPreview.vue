<script setup lang="ts">
import { ref, watch } from 'vue'
import type { VideoInfo } from '../types/video'
import { platformName } from '../utils/platform'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  video: VideoInfo
  title: string
  mediaLabel: string
  metaSummary: string
}>()

const coverFailed = ref(false)

watch(
  () => props.video.cover,
  () => {
    coverFailed.value = false
  },
)
</script>

<template>
  <section
    class="video-gallery"
    :aria-label="video.mediaType === 'image' ? '图集预览' : '视频封面'"
  >
    <div class="gallery-toolbar">
      <span class="gallery-counter"
        >{{ video.mediaType === 'image' ? '00' : '01' }}
        <span>/ {{ video.mediaType === 'image' ? 'IMAGE' : 'VIDEO' }}</span></span
      ><span class="gallery-caption">{{
        video.mediaType === 'image' ? '图集预览' : '视频封面'
      }}</span>
    </div>
    <div class="video-mat">
      <img
        v-if="video.cover && !coverFailed"
        :src="video.cover"
        :alt="title"
        class="video-cover"
        referrerpolicy="no-referrer"
        decoding="async"
        fetchpriority="high"
        @error="coverFailed = true"
      />
      <div v-else class="media-placeholder">
        <AppIcon :name="video.mediaType === 'image' ? 'image' : 'film'" /><span>{{
          video.mediaType === 'image'
            ? '暂未获取到图集图片，可尝试重新解析'
            : '暂无封面，可直接下载视频'
        }}</span>
      </div>
    </div>
    <div class="image-caption">
      <span>{{ platformName(video.platform) }} · {{ mediaLabel }}</span
      ><span v-if="metaSummary">{{ metaSummary }}</span>
    </div>
  </section>
</template>
