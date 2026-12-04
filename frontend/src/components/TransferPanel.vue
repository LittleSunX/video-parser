<script setup lang="ts">
import { computed, ref } from 'vue'
import type { FileDownload } from '../composables/useFileDownload'
import type { BatchItemStatus } from '../utils/batch-download'
import type { DownloadState } from '../utils/transfer-helpers'
import DownloadTask from './DownloadTask.vue'
import MediaDownloadStatus from './MediaDownloadStatus.vue'

const props = defineProps<{
  loading: boolean
  bufferBusy: boolean
  canSubmit: boolean
  pendingBatch: boolean
  coverDownload: FileDownload
  imageDownload: FileDownload
  imageDownloadName: string
  musicDownload: FileDownload
  batchDownloading: boolean
  batchProgress: string
  batchProgressPercent?: number
  batchItems: BatchItemStatus[]
  batchCanRetry: boolean
  batchFailed: boolean
  batchHasCache: boolean
  batchPart: { number: number; count: number; size: number; final: boolean } | null
  batchCanContinue: boolean
  canSaveBatchAgain: boolean
  videoDownloading: boolean
  downloadStatus: string
  downloadProgress?: number
  downloadLabel: string
  downloadState: DownloadState
  downloadNeedsReparse: boolean
  canSaveVideoAgain: boolean
}>()

const emit = defineEmits<{
  reparse: []
  saveBatchPart: []
  saveBatchAgain: []
  continueBatch: []
  retryBatch: []
  stopBatch: []
  saveVideoAgain: []
  cancelVideo: []
}>()

const panelElement = ref<HTMLElement>()

const hasBatchTask = computed(
  () =>
    !!(
      props.batchProgress ||
      props.batchItems.length ||
      props.batchPart ||
      props.canSaveBatchAgain ||
      props.batchCanContinue
    ),
)

const visible = computed(
  () =>
    !!(
      props.downloadStatus ||
      props.coverDownload.status ||
      props.imageDownload.status ||
      props.musicDownload.status ||
      hasBatchTask.value
    ),
)

const batchHeading = computed(() => {
  if (props.batchDownloading) return '正在准备打包文件'
  if (props.batchPart) return '这一包已准备好'
  if (props.batchCanContinue) return '可以继续准备下一包'
  if (props.batchFailed) return '打包未完成'
  return '打包下载进度'
})

const videoHeading = computed(() => {
  if (props.downloadState === 'handed-off') return props.downloadLabel + '已交给浏览器保存'
  if (props.downloadState === 'fallback') return '已发起' + props.downloadLabel + '下载'
  if (props.downloadState === 'failed') return props.downloadLabel + '下载失败'
  if (props.downloadState === 'cancelled') return props.downloadLabel + '下载已取消'
  return '正在下载' + props.downloadLabel
})

const canDismissBatch = computed(
  () =>
    !props.batchDownloading &&
    (props.batchHasCache ||
      props.batchCanContinue ||
      props.batchFailed ||
      (!!props.batchProgress && !props.batchPart && !props.canSaveBatchAgain)),
)

function scrollIntoFocus() {
  panelElement.value?.scrollIntoView({ block: 'start' })
  panelElement.value?.focus({ preventScroll: true })
}

defineExpose({ scrollIntoFocus, visible })
</script>

<template>
  <section
    v-if="visible"
    ref="panelElement"
    class="transfer-panel"
    tabindex="-1"
    aria-label="下载任务"
  >
    <MediaDownloadStatus
      label="封面"
      :download="coverDownload"
      :actions-disabled="loading || pendingBatch"
      :can-reparse="canSubmit"
      @reparse="emit('reparse')"
    />
    <MediaDownloadStatus
      :label="imageDownloadName"
      :download="imageDownload"
      :actions-disabled="loading || pendingBatch"
      :can-reparse="canSubmit"
      @reparse="emit('reparse')"
    />
    <MediaDownloadStatus
      label="背景音乐"
      :download="musicDownload"
      :actions-disabled="loading || pendingBatch"
      :can-reparse="canSubmit"
      @reparse="emit('reparse')"
    />
    <DownloadTask
      v-if="hasBatchTask"
      :heading="batchHeading"
      :message="batchProgress"
      :busy="batchDownloading"
      :progress="batchProgressPercent"
      :state="batchFailed ? 'failed' : undefined"
    >
      <template #actions>
        <button
          v-if="batchPart"
          class="task-primary"
          type="button"
          :disabled="loading || bufferBusy"
          @click="emit('saveBatchPart')"
        >
          保存第 {{ batchPart.number }} 包（{{ batchPart.count }} 项，{{
            (batchPart.size / 1024 / 1024).toFixed(1)
          }}
          MB）
        </button>
        <button
          v-if="canSaveBatchAgain && !batchPart"
          class="text-button"
          type="button"
          :disabled="loading || bufferBusy"
          @click="emit('saveBatchAgain')"
        >
          再次保存 ZIP
        </button>
        <button
          v-if="batchCanContinue"
          class="task-primary"
          type="button"
          :disabled="loading || bufferBusy"
          @click="emit('continueBatch')"
        >
          继续准备下一包
        </button>
        <button
          v-if="batchCanRetry && !batchDownloading"
          class="text-button"
          type="button"
          :disabled="loading || bufferBusy"
          @click="emit('retryBatch')"
        >
          重试未完成项
        </button>
        <button
          v-if="canDismissBatch"
          class="text-button task-dismiss"
          type="button"
          @click="emit('stopBatch')"
        >
          结束任务
        </button>
        <button
          v-if="batchDownloading"
          class="text-button task-dismiss"
          type="button"
          @click="emit('stopBatch')"
        >
          取消下载
        </button>
      </template>
      <details v-if="batchItems.length" class="task-details">
        <summary>文件明细 · {{ batchItems.length }} 项</summary>
        <ol class="task-files" aria-label="批量文件状态">
          <li v-for="(item, index) in batchItems" :key="item.filename">
            第 {{ index + 1 }} 项：{{ item.message }}
          </li>
        </ol>
      </details>
    </DownloadTask>
    <DownloadTask
      v-if="downloadStatus"
      :heading="videoHeading"
      :message="downloadStatus"
      :state="downloadState"
      :busy="videoDownloading"
      :progress="downloadProgress"
    >
      <template #actions>
        <button
          v-if="canSaveVideoAgain"
          class="text-button"
          type="button"
          :disabled="loading || bufferBusy"
          @click="emit('saveVideoAgain')"
        >
          再次保存{{ downloadLabel }}
        </button>
        <button
          v-if="downloadNeedsReparse"
          class="text-button"
          type="button"
          :disabled="!canSubmit"
          @click="emit('reparse')"
        >
          重新解析
        </button>
        <button
          v-if="videoDownloading"
          class="text-button task-dismiss"
          type="button"
          @click="emit('cancelVideo')"
        >
          取消下载
        </button>
      </template>
    </DownloadTask>
  </section>
</template>
