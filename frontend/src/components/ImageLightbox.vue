<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { ImageAsset } from '../types/video'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  open: boolean
  images: ImageAsset[]
  selectedIndex: number
  title: string
  downloadDisabled: boolean
  imageFailed: boolean
}>()

const emit = defineEmits<{
  close: []
  select: [index: number]
  save: [live: boolean]
  imageError: []
  touchstart: [event: TouchEvent]
  touchend: [event: TouchEvent]
}>()

const dialog = ref<HTMLDialogElement>()
let scrollLocked = false
let previousOverflow = ''
let returnFocus: HTMLElement | null = null

function unlockScroll() {
  if (!scrollLocked) return
  scrollLocked = false
  document.body.style.overflow = previousOverflow
}

function restoreFocus() {
  const target = returnFocus
  returnFocus = null
  if (target?.isConnected) target.focus()
}

async function syncDialog(shouldOpen: boolean) {
  if (shouldOpen) {
    if (dialog.value?.open) return
    returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    await nextTick()
    if (!props.open || !dialog.value || dialog.value.open) return
    previousOverflow = document.body.style.overflow
    dialog.value.showModal()
    document.body.style.overflow = 'hidden'
    scrollLocked = true
    return
  }
  if (dialog.value?.open) dialog.value.close()
  unlockScroll()
  restoreFocus()
}

watch(
  () => props.open,
  (nextOpen) => {
    void syncDialog(nextOpen)
  },
)

onBeforeUnmount(() => {
  if (dialog.value?.open) dialog.value.close()
  unlockScroll()
  returnFocus = null
})

function handleClose() {
  unlockScroll()
  if (props.open) emit('close')
  restoreFocus()
}

function onBackdropClick(event: MouseEvent) {
  if (event.target === dialog.value) handleClose()
}
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="dialog"
      class="image-dialog"
      aria-label="图片放大预览"
      @close="handleClose"
      @cancel.prevent="handleClose"
      @click="onBackdropClick"
    >
      <div v-if="open && images[selectedIndex]" class="dialog-shell">
        <div class="dialog-header">
          <span aria-live="polite"
            >第 {{ selectedIndex + 1 }} / {{ images.length }} 张 ·
            {{ images[selectedIndex]!.livePhotoUrl ? 'Live Photo' : '静态图片' }}</span
          ><button
            type="button"
            class="icon-button"
            aria-label="关闭放大预览"
            autofocus
            @click="handleClose"
          >
            <AppIcon name="close" />
          </button>
        </div>
        <div
          class="dialog-media"
          @touchstart.passive="emit('touchstart', $event)"
          @touchend.passive="emit('touchend', $event)"
        >
          <img
            v-if="images[selectedIndex]!.url && !imageFailed"
            :src="images[selectedIndex]!.url"
            :alt="title + ' · 第 ' + (selectedIndex + 1) + ' 张'"
            referrerpolicy="no-referrer"
            @error="emit('imageError')"
          />
          <div v-else class="media-placeholder">
            <AppIcon name="image" /><span>暂无静态预览，可关闭预览后下载</span>
          </div>
          <button
            v-if="images.length > 1"
            type="button"
            class="gallery-prev gallery-nav icon-button"
            aria-label="上一张图片"
            :disabled="selectedIndex === 0"
            @click="emit('select', selectedIndex - 1)"
          >
            <AppIcon name="left" />
          </button>
          <button
            v-if="images.length > 1"
            type="button"
            class="gallery-next gallery-nav icon-button"
            aria-label="下一张图片"
            :disabled="selectedIndex === images.length - 1"
            @click="emit('select', selectedIndex + 1)"
          >
            <AppIcon name="right" />
          </button>
        </div>
        <div class="dialog-footer">
          <p class="dialog-hint">左右滑动或方向键切换 · Esc 关闭</p>
          <div
            v-if="images[selectedIndex]!.url || images[selectedIndex]!.livePhotoUrl"
            class="dialog-actions"
          >
            <button
              v-if="images[selectedIndex]!.url"
              type="button"
              class="secondary-button"
              :aria-label="
                '保存第 ' +
                (selectedIndex + 1) +
                ' 张' +
                (images[selectedIndex]!.watermarkFree ? '无水印原图' : '高清原图')
              "
              :disabled="downloadDisabled"
              @click="emit('save', false)"
            >
              <AppIcon name="download" />{{
                images[selectedIndex]!.watermarkFree ? '无水印原图' : '高清原图'
              }}
            </button>
            <button
              v-if="images[selectedIndex]!.livePhotoUrl"
              type="button"
              class="secondary-button"
              :aria-label="'保存第 ' + (selectedIndex + 1) + ' 项动态 MP4'"
              :disabled="downloadDisabled"
              @click="emit('save', true)"
            >
              <AppIcon name="film" />动态 MP4
            </button>
          </div>
        </div>
      </div>
    </dialog>
  </Teleport>
</template>
