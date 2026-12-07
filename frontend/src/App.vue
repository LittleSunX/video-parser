<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { isSafeHttpUrl } from '../../shared/video-contract'
import { formatDuration } from './utils/duration'
import { imageDownloadLabel, imageDownloadTargets } from './utils/image-download-targets'
import { formatFileSize, imageSaveSummary, presentTitle } from './utils/presentation'
import { platformName } from './utils/platform'
import { useVideoPage } from './composables/useVideoPage'
import AppIcon from './components/AppIcon.vue'
import EmptyState from './components/EmptyState.vue'
import ImageGallery from './components/ImageGallery.vue'
import MobileDownloadBar from './components/MobileDownloadBar.vue'
import ShareLinkForm from './components/ShareLinkForm.vue'
import TransferPanel from './components/TransferPanel.vue'
import VideoPreview from './components/VideoPreview.vue'
import WorkTitle from './components/WorkTitle.vue'

const {
  input,
  loading,
  pasting,
  canPaste,
  handlePaste,
  errorMessage,
  errorDiagnostics,
  copyingProblemInfo,
  copyProblemInfo,
  canCopyCaption,
  captionCopied,
  handleCopyCaption,
  video,
  previewing,
  notice,
  canSubmit,
  livePhotoCount,
  preferredDownloadCount,
  originalDownloadCount,
  preferredDownloadLabel,
  originalDownloadLabel,
  hasArchiveDownloads,
  parseWarning,
  imageQualityNotice,
  handleParse,
  cancelParse,
  handleClear,
  bufferBusy,
  canSaveVideoAgain,
  saveVideoAgain,
  canSaveBatchAgain,
  saveBatchAgain,
  batchPartLimitMiB,
  batchDownloading,
  batchProgress,
  batchProgressPercent,
  batchItems,
  batchCanRetry,
  batchFailed,
  pendingBatch,
  batchHasCache,
  batchPart,
  batchCanContinue,
  saveBatchPart,
  continueBatchDownload,
  retryBatchDownload,
  videoDownloading,
  downloadStatus,
  downloadProgress,
  downloadLabel,
  downloadState,
  downloadNeedsReparse,
  videoDirectLinkNumber,
  videoDirectLinkCount,
  handleSwitchVideoLink,
  handleCopyVideoUrl,
  handleDownloadVideo,
  cancelVideoDownload,
  handleOpenVideoLink,
  handleProxyDownloadVideo,
  coverDownload,
  imageDownload,
  imageDownloadName,
  handleDownloadImage,
  handleDownloadLivePhoto,
  handleDownloadAllPreferred,
  handleDownloadAllOriginals,
  stopBatchDownload,
  musicDownload,
} = useVideoPage()

const selectedIndex = ref(0)
const selectedIndices = ref<number[]>([])
const saveMode = ref<'motion' | 'stills'>('motion')
const editingInput = ref(false)
const formComponent = ref<InstanceType<typeof ShareLinkForm>>()
const saveOptionsElement = ref<HTMLElement>()
const primarySaveElement = ref<HTMLElement>()
const transferComponent = ref<InstanceType<typeof TransferPanel>>()

const title = computed(() => presentTitle(video.value?.title ?? ''))
const videoDurationText = computed(() => formatDuration(video.value?.duration))
const videoSizeText = computed(() => formatFileSize(video.value?.videoSize))
const videoMetaSummary = computed(() =>
  [videoDurationText.value, videoSizeText.value].filter(Boolean).join(' · '),
)
const safeSourceUrl = computed(() => {
  const url = video.value?.sourceUrl
  return url && isSafeHttpUrl(url) ? url : undefined
})

const saveControlsDisabled = computed(
  () => loading.value || bufferBusy.value || batchDownloading.value || pendingBatch.value,
)
const hasCustomSelection = computed(() => selectedIndices.value.length > 0)
const selectedIndexSet = computed(() =>
  hasCustomSelection.value ? new Set(selectedIndices.value) : undefined,
)
const selectedTargets = computed(() =>
  hasCustomSelection.value
    ? imageDownloadTargets(video.value, saveMode.value === 'motion', selectedIndexSet.value)
    : [],
)
const saveCount = computed(() => {
  if (hasCustomSelection.value) return selectedTargets.value.length
  return saveMode.value === 'motion' ? preferredDownloadCount.value : originalDownloadCount.value
})
const saveSummary = computed(() => {
  const summary = imageSaveSummary(video.value, saveMode.value === 'motion', selectedIndexSet.value)
  if (!summary) return ''
  return hasCustomSelection.value ? `已选 ${summary}` : summary
})
const saveLabel = computed(() => {
  if (batchDownloading.value) return '正在准备文件…'
  if (hasCustomSelection.value) {
    return saveCount.value > 1
      ? `打包下载已选（${saveCount.value} 项）`
      : imageDownloadLabel(selectedTargets.value)
  }
  if (saveCount.value > 1) return '打包下载全部'
  return saveMode.value === 'motion' ? preferredDownloadLabel.value : originalDownloadLabel.value
})
const mediaLabel = computed(() =>
  video.value?.mediaType === 'image' ? (livePhotoCount.value ? '实况图文' : '图文') : '视频',
)
const downloadBusy = computed(
  () => bufferBusy.value || batchDownloading.value || videoDownloading.value,
)
const mobileShowsTask = computed(
  () =>
    downloadBusy.value ||
    pendingBatch.value ||
    batchFailed.value ||
    downloadState.value === 'failed' ||
    [imageDownload, coverDownload, musicDownload].some((download) => download.state === 'failed'),
)
const mobileAction = computed(() => {
  const disabled = loading.value || downloadBusy.value
  if (batchPart.value)
    return { label: `保存第 ${batchPart.value.number} 包`, disabled, run: saveBatchPart }
  if (batchCanContinue.value) return { label: '继续下一包', disabled, run: continueBatchDownload }
  if (batchCanRetry.value) return { label: '重试未完成项', disabled, run: retryBatchDownload }
  if (batchFailed.value) return { label: '查看下载问题', disabled, run: showDownloadDetails }
  if (video.value?.mediaType === 'image')
    return {
      label: saveLabel.value,
      disabled: disabled || saveControlsDisabled.value || !saveCount.value,
      run: saveAll,
    }
  return {
    label: '下载视频',
    disabled: disabled || !video.value?.videoUrl,
    run: handleDownloadVideo,
  }
})
const mobileLabel = computed(() =>
  loading.value
    ? '正在检查资源…'
    : downloadBusy.value
      ? batchDownloading.value
        ? '正在准备文件…'
        : '正在下载…'
      : mobileAction.value.label,
)
const mobileSummary = computed(() => {
  if (loading.value) return '资源检查完成后即可下载'
  if (batchPart.value)
    return `第 ${batchPart.value.number} 包已就绪 · ${batchPart.value.count} 项文件`
  if (batchCanContinue.value) return '上一包已请求保存，可继续下载'
  if (videoDownloading.value && downloadStatus.value) return downloadStatus.value
  if (batchDownloading.value && batchProgress.value) return batchProgress.value
  if (downloadBusy.value) return '下载进行中，请保持页面打开'
  if (batchFailed.value) return '打包未完成，请查看下载任务'
  return video.value?.mediaType === 'image'
    ? saveSummary.value || '暂无可下载资源'
    : ['视频', videoDurationText.value, videoSizeText.value].filter(Boolean).join(' · ')
})

function showDownloadDetails() {
  if (mobileShowsTask.value && transferComponent.value?.visible) {
    transferComponent.value.scrollIntoFocus()
    return
  }
  saveOptionsElement.value?.scrollIntoView({ block: 'start' })
  saveOptionsElement.value?.focus({ preventScroll: true })
}

watch(
  () => video.value?.videoId,
  () => {
    selectedIndex.value = 0
    selectedIndices.value = []
    saveMode.value = 'motion'
  },
)
watch(
  () => video.value?.images?.length ?? 0,
  (length) => {
    selectedIndex.value = Math.max(0, Math.min(selectedIndex.value, length - 1))
    if (selectedIndices.value.length) {
      selectedIndices.value = selectedIndices.value.filter((index) => index >= 0 && index < length)
    }
  },
)

async function onPaste() {
  const started = await handlePaste()
  if (started === false) formComponent.value?.focusInput()
}
function saveAll() {
  const subset = hasCustomSelection.value ? selectedIndices.value : undefined
  return saveMode.value === 'motion'
    ? handleDownloadAllPreferred(subset)
    : handleDownloadAllOriginals(subset)
}
function clearSelectedIndices() {
  selectedIndices.value = []
}
</script>

<template>
  <main
    class="page-shell"
    :class="{ 'has-download-bar': video && !editingInput, 'has-result': !!video }"
  >
    <div class="toast-region" role="status" aria-live="polite">
      <Transition name="toast">
        <div v-if="notice" class="toast-message">{{ notice }}</div>
      </Transition>
    </div>

    <header class="hero">
      <div>
        <span class="eyebrow">视频 · 图文 · 实况下载</span>
        <h1>留住<span>一闪而过</span>的喜欢。</h1>
      </div>
      <span class="platform-support"><span />当前支持抖音</span>
    </header>

    <ShareLinkForm
      ref="formComponent"
      v-model="input"
      :loading="loading"
      :pasting="pasting"
      :can-paste="canPaste"
      :can-submit="canSubmit"
      :previewing="previewing"
      :show-hint="!video && !errorMessage"
      @submit="handleParse"
      @clear="handleClear"
      @paste="onPaste"
      @cancel="cancelParse"
      @editing-change="editingInput = $event"
    />

    <section v-if="errorMessage" class="message-card error-card" role="alert">
      <strong>暂时没能解析这份作品</strong><span>{{ errorMessage }}</span>
      <div class="inline-actions">
        <button class="secondary-button" type="button" :disabled="!canSubmit" @click="handleParse">
          重试解析
        </button>
        <button
          v-if="errorDiagnostics"
          class="text-button"
          type="button"
          :disabled="loading || copyingProblemInfo"
          @click="copyProblemInfo"
        >
          {{ copyingProblemInfo ? '正在复制…' : '复制问题信息' }}
        </button>
      </div>
      <small v-if="errorDiagnostics">问题信息不包含分享文案与媒体地址。</small>
    </section>
    <section v-if="parseWarning" class="message-card warning-card" role="status">
      <strong>资源完整性尚未确认</strong><span>{{ parseWarning }}</span>
      <button class="text-button" type="button" :disabled="!canSubmit" @click="handleParse">
        重新解析尝试补齐<AppIcon name="arrow" />
      </button>
    </section>

    <section v-if="video" class="result-card" aria-label="解析结果">
      <ImageGallery
        v-if="video.mediaType === 'image' && video.images?.length"
        :key="video.videoId"
        v-model:selected-index="selectedIndex"
        v-model:selected-indices="selectedIndices"
        :images="video.images"
        :title="title.text"
        :download-disabled="saveControlsDisabled"
        @save="handleDownloadImage"
        @save-live="handleDownloadLivePhoto"
        @save-selected="saveAll"
      />
      <VideoPreview
        v-else
        :video="video"
        :title="title.text"
        :media-label="mediaLabel"
        :meta-summary="videoMetaSummary"
      />

      <section class="work-details" aria-label="作品信息与保存选项">
        <div class="result-status" role="status">
          <span :class="{ 'status-loading': previewing }" />{{
            previewing
              ? '正在检查资源与画质'
              : parseWarning
                ? '可用资源已就绪'
                : mediaLabel + '已就绪'
          }}
        </div>
        <div class="work-heading">
          <WorkTitle :text="title.text" />
          <div v-if="video.author || canCopyCaption" class="work-byline">
            <p v-if="video.author" class="author">@ {{ video.author }}</p>
            <button
              v-if="canCopyCaption"
              type="button"
              class="copy-caption-button"
              aria-label="复制作品文案"
              @click="handleCopyCaption"
            >
              <AppIcon :name="captionCopied ? 'check' : 'copy'" />
              <span>{{ captionCopied ? '已复制' : '复制文案' }}</span>
            </button>
          </div>
        </div>
        <div v-if="title.tags.length" class="work-tags">
          <span v-for="tag in title.tags" :key="tag">{{ tag }}</span>
        </div>
        <div v-if="video.mediaType !== 'image'" class="work-meta">
          <span><AppIcon name="film" />{{ platformName(video.platform) }}视频</span>
          <span v-if="videoDurationText">{{ videoDurationText }}</span>
          <span v-if="videoSizeText">{{ videoSizeText }}</span>
        </div>
        <p v-if="previewing" class="download-tip">画质与资源检查完成后即可下载。</p>

        <div
          v-if="video.mediaType === 'image'"
          ref="saveOptionsElement"
          class="save-options image-save-options"
          tabindex="-1"
        >
          <div class="section-header">
            <span class="section-label">{{
              hasCustomSelection
                ? `已选保存（${selectedIndices.length} 项）`
                : (video.images?.length ?? 0) > 1
                  ? '整组保存'
                  : '保存格式'
            }}</span>
            <button
              v-if="hasCustomSelection"
              type="button"
              class="text-button clear-selection-button"
              :disabled="saveControlsDisabled"
              @click="clearSelectedIndices"
            >
              清除已选
            </button>
          </div>
          <div
            v-if="livePhotoCount > 0"
            class="format-switch"
            role="group"
            aria-label="整组下载内容"
          >
            <button
              type="button"
              :aria-pressed="saveMode === 'motion'"
              :disabled="saveControlsDisabled"
              @click="saveMode = 'motion'"
            >
              <AppIcon name="live" />保留动态
            </button>
            <button
              type="button"
              :aria-pressed="saveMode === 'stills'"
              :disabled="saveControlsDisabled || !originalDownloadCount"
              @click="saveMode = 'stills'"
            >
              <AppIcon name="image" />仅存原图
            </button>
          </div>
          <p class="format-summary" aria-live="polite">{{ saveSummary || '暂无可下载资源' }}</p>
          <button
            v-if="saveCount"
            ref="primarySaveElement"
            class="download-button"
            type="button"
            :disabled="saveControlsDisabled"
            @click="saveAll"
          >
            <span>{{ saveLabel }}</span
            ><AppIcon name="download" />
          </button>
          <p v-if="livePhotoCount > 0" class="download-tip">
            {{
              saveMode === 'motion'
                ? '实况内容将保存为 MP4 视频文件'
                : '仅保存静态图片，不包含动态部分'
            }}
          </p>

          <p v-if="imageQualityNotice" class="quality-note" role="status">
            {{ imageQualityNotice }}
          </p>
        </div>

        <div v-else ref="saveOptionsElement" class="save-options" tabindex="-1">
          <span class="section-label">保存这份作品</span>
          <button
            v-if="video.videoUrl"
            ref="primarySaveElement"
            class="download-button"
            type="button"
            :disabled="loading || bufferBusy || videoDownloading"
            @click="handleDownloadVideo"
          >
            <span>{{ videoDownloading ? '正在下载…' : '下载视频' }}</span
            ><AppIcon name="download" />
          </button>
          <div class="inline-actions secondary-downloads">
            <button
              v-if="video.cover"
              class="text-button"
              type="button"
              :disabled="saveControlsDisabled"
              @click="coverDownload.start"
            >
              <AppIcon name="image" />{{ coverDownload.downloading ? '正在下载封面…' : '下载封面' }}
            </button>
            <button
              v-if="video.videoUrl"
              class="text-button"
              type="button"
              :disabled="loading"
              @click="handleCopyVideoUrl"
            >
              <AppIcon name="copy" />复制视频地址
            </button>
          </div>
          <details
            v-if="video.videoUrl"
            class="alternate-downloads"
            :open="downloadState === 'failed'"
          >
            <summary>备用下载与直链</summary>
            <div class="inline-actions">
              <button
                class="secondary-button"
                type="button"
                :disabled="loading || bufferBusy || videoDownloading"
                @click="handleProxyDownloadVideo"
              >
                备用下载
              </button>
              <button
                class="secondary-button"
                type="button"
                :disabled="loading"
                @click="handleOpenVideoLink"
              >
                打开直链<AppIcon name="arrow" />
              </button>
              <button
                v-if="videoDirectLinkCount > 1"
                class="secondary-button"
                type="button"
                :disabled="loading || videoDownloading"
                @click="handleSwitchVideoLink"
              >
                切换直链（{{ videoDirectLinkNumber }}/{{ videoDirectLinkCount }}）
              </button>
            </div>
          </details>
        </div>

        <TransferPanel
          ref="transferComponent"
          :loading="loading"
          :buffer-busy="bufferBusy"
          :can-submit="canSubmit"
          :pending-batch="pendingBatch"
          :cover-download="coverDownload"
          :image-download="imageDownload"
          :image-download-name="imageDownloadName"
          :music-download="musicDownload"
          :batch-downloading="batchDownloading"
          :batch-progress="batchProgress"
          :batch-progress-percent="batchProgressPercent"
          :batch-items="batchItems"
          :batch-can-retry="batchCanRetry"
          :batch-failed="batchFailed"
          :batch-has-cache="batchHasCache"
          :batch-part="batchPart"
          :batch-can-continue="batchCanContinue"
          :can-save-batch-again="canSaveBatchAgain"
          :video-downloading="videoDownloading"
          :download-status="downloadStatus"
          :download-progress="downloadProgress"
          :download-label="downloadLabel"
          :download-state="downloadState"
          :download-needs-reparse="downloadNeedsReparse"
          :can-save-video-again="canSaveVideoAgain"
          @reparse="handleParse"
          @save-batch-part="saveBatchPart"
          @save-batch-again="saveBatchAgain"
          @continue-batch="continueBatchDownload"
          @retry-batch="retryBatchDownload"
          @stop-batch="stopBatchDownload"
          @save-video-again="saveVideoAgain"
          @cancel-video="cancelVideoDownload"
        />

        <button
          v-if="video.musicUrl"
          class="music-download"
          type="button"
          :disabled="saveControlsDisabled || musicDownload.downloading"
          @click="musicDownload.start"
        >
          <span class="music-icon"><AppIcon name="music" /></span
          ><span
            ><small>{{ musicDownload.downloading ? '正在下载背景音乐…' : '背景音乐' }}</small
            ><span>{{ video.musicTitle || '作品背景音乐' }}</span></span
          ><AppIcon name="download" />
        </button>
        <a
          v-if="safeSourceUrl"
          class="original-link text-button"
          :href="safeSourceUrl"
          target="_blank"
          rel="noopener noreferrer"
          >查看原作品<AppIcon name="arrow"
        /></a>
        <details class="download-help">
          <summary>下载说明</summary>
          <p class="download-tip">
            下载时请保持页面打开，接收完成会自动请求保存。若浏览器未保存，可在 30
            秒内再次保存；开始新下载会释放上一份暂存。实际保存状态请查看浏览器下载列表。
          </p>
          <p v-if="video.mediaType === 'video'" class="download-tip">
            下载遇到问题可使用备用下载；打开直链需从播放器菜单手动保存。
          </p>
          <template v-else>
            <p v-if="hasArchiveDownloads" class="download-tip">
              批量下载保存为 ZIP，每包媒体内容最多 {{ batchPartLimitMiB }} MB，超出会分包保存；
              单个文件超过 {{ batchPartLimitMiB }} MB 请逐项下载。小作品自动保存一包；
              大作品请逐包点击保存，再继续下一包。中途失败可重试未完成项。
            </p>
            <p class="download-tip">
              实况作品优先提供 MP4 动态视频；静态图片会区分“无水印原图”和“高清原图”。
              只有来源明确提供无水印图片时，才会标记“无水印原图”。
            </p>
          </template>
        </details>
      </section>
    </section>

    <EmptyState v-else-if="!errorMessage" :loading="loading" />

    <MobileDownloadBar
      v-if="video && !editingInput"
      :label="mobileLabel"
      :summary="mobileSummary"
      :disabled="mobileAction.disabled"
      :busy="loading || downloadBusy"
      :show-task="mobileShowsTask"
      :action-element="primarySaveElement"
      @download="mobileAction.run"
      @details="showDownloadDetails"
    />

    <footer class="page-footer">
      <details>
        <summary>使用与版权说明</summary>
        <p>
          本工具仅用于公开内容的解析辅助，请遵守相关法律法规及平台规则。解析内容版权归原作者或相关权利人所有，请勿用于侵权传播、未经授权的商业用途或其他违法违规行为。因不当使用产生的相关责任由使用者自行承担。
        </p>
      </details>
    </footer>
  </main>
</template>
