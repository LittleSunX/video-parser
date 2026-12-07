import { afterEach, expect, test, vi } from 'vitest'
import { createSSRApp } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { readFileSync } from 'node:fs'
import DownloadTask from '../frontend/src/components/DownloadTask.vue'
import ImageGallery from '../frontend/src/components/ImageGallery.vue'
import MobileDownloadBar from '../frontend/src/components/MobileDownloadBar.vue'
import ShareLinkForm from '../frontend/src/components/ShareLinkForm.vue'
import TransferPanel from '../frontend/src/components/TransferPanel.vue'
import VideoPreview from '../frontend/src/components/VideoPreview.vue'

afterEach(() => vi.unstubAllGlobals())
const render = (component, props) => renderToString(createSSRApp(component, props))

test.each([
  { visible: true, showTask: false, hidden: true },
  { visible: false, showTask: false, hidden: false },
  { visible: true, showTask: true, hidden: false },
])('fixed download action respects inline visibility and task state: %j', async (state) => {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback) {
        this.callback = callback
      }
      observe(target) {
        this.callback([
          {
            target,
            isIntersecting: state.visible,
            intersectionRatio: state.visible ? 1 : 0,
          },
        ])
      }
      disconnect() {}
    },
  )
  const html = await render(MobileDownloadBar, {
    label: '打包下载全部',
    summary: '6 张图片',
    disabled: false,
    busy: false,
    showTask: state.showTask,
    actionElement: {},
  })
  expect(html.includes('display:none')).toBe(state.hidden)
  expect(html).toContain(state.showTask ? '查看任务' : '下载选项')
})

test.each([
  { url: 'https://example.com/photo.jpg', watermarkFree: true },
  { url: 'https://example.com/photo.jpg', livePhotoUrl: 'https://example.com/live.mp4' },
  { livePhotoUrl: 'https://example.com/live.mp4' },
])('current item exposes its available formats beside the image: %j', async (asset) => {
  const html = await render(ImageGallery, {
    images: [asset, { url: 'https://example.com/second.jpg' }],
    title: '测试作品',
    selectedIndex: 0,
    downloadDisabled: true,
  })
  const caption = html.match(/class="image-caption">([\s\S]*?)<\/div>/)?.[1]
  expect(caption).toBeTruthy()
  expect(caption.includes('动态 MP4')).toBe(Boolean(asset.livePhotoUrl))
  expect(caption.includes(asset.watermarkFree ? '无水印原图' : '高清原图')).toBe(Boolean(asset.url))
  const buttons = [...caption.matchAll(/<button\b([^>]*)>/g)]
  expect(buttons).toHaveLength(Number(Boolean(asset.url)) + Number(Boolean(asset.livePhotoUrl)))
  expect(buttons.every(([, attributes]) => attributes.includes('disabled'))).toBe(true)
})

test.each([
  [true, '无水印原图'],
  [false, '高清原图'],
])('still save accessible name includes its visible label %s: %s', async (watermarkFree, label) => {
  const html = await render(ImageGallery, {
    images: [
      { url: 'https://example.com/first.jpg', watermarkFree: !watermarkFree },
      { url: 'https://example.com/selected.jpg', watermarkFree },
    ],
    title: '测试作品',
    selectedIndex: 1,
    downloadDisabled: false,
  })
  const caption = html.match(/class="image-caption">([\s\S]*?)<\/div>/)?.[1]
  const button = [...caption.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].find(
    ([, , content]) => content.includes(label),
  )
  expect(button).toBeTruthy()
  const accessibleName = button[1].match(/aria-label="([^"]*)"/)?.[1]
  expect(accessibleName).toContain('第 2 张')
  expect(accessibleName).toContain(label)
})

test('image gallery uses no-referrer on images, role=group for switches, and avoids duplicate zoom tab stops', async () => {
  const html = await render(ImageGallery, {
    images: [{ url: 'https://example.com/a.jpg' }, { url: 'https://example.com/b.jpg' }],
    title: '测试图文',
    selectedIndex: 0,
    downloadDisabled: false,
  })
  expect(html).toContain('referrerpolicy="no-referrer"')
  expect(html).toContain('role="group"')
  expect(html).not.toContain('role="tablist"')
  expect(html).toContain('<span class="expand-button icon-button" aria-hidden="true">')
})

test('app template exposes caption copy action and selective save controls', () => {
  const app = readFileSync(new URL('../frontend/src/App.vue', import.meta.url), 'utf8')
  expect(app).toContain('aria-label="复制作品文案"')
  expect(app).toContain('@save-selected="saveAll"')
  expect(app).toContain('v-model:selected-indices="selectedIndices"')
})

test('the sidebar no longer duplicates item saves, while the parser form stays directly accessible', async () => {
  const app = readFileSync(new URL('../frontend/src/App.vue', import.meta.url), 'utf8')
  expect(app.includes('class="current-save"')).toBe(false)
  expect(app).toContain('@save-live="handleDownloadLivePhoto"')
  expect(app).toContain('<header class="hero">')
  expect(app).toContain('<ShareLinkForm')

  const formHtml = await render(ShareLinkForm, {
    modelValue: '',
    loading: false,
    pasting: false,
    canPaste: true,
    canSubmit: false,
    previewing: false,
    showHint: true,
  })
  expect(formHtml).toContain('<form class="parser-form" aria-busy="false">')
  expect(formHtml).toContain('解析链接')
})

test('desktop images get a larger bounded canvas and a narrower information column', () => {
  const styles = readFileSync(
    new URL('../frontend/src/styles/gallery.css', import.meta.url),
    'utf8',
  )
  expect(styles.includes('grid-template-columns: minmax(0, 1fr) 330px;')).toBe(true)
  expect(styles.includes('height: clamp(420px, calc(100dvh - 340px), 600px);')).toBe(true)
})

test('a single item still uses the main save controls without duplicate image actions', async () => {
  const html = await render(ImageGallery, {
    images: [
      { url: 'https://example.com/photo.jpg', livePhotoUrl: 'https://example.com/live.mp4' },
    ],
    title: '单项作品',
    selectedIndex: 0,
    downloadDisabled: false,
  })
  expect(html.includes('class="image-save-actions"')).toBe(false)
})

test('video preview renders empty-image works accurately instead of labeling them as video', async () => {
  const html = await render(VideoPreview, {
    video: { platform: 'douyin', mediaType: 'image', title: '空图集', images: [] },
    title: '空图集',
    mediaLabel: '图文',
    metaSummary: '',
  })
  expect(html).toContain('00 <span>/ IMAGE</span>')
  expect(html).toContain('暂未获取到图集图片，可尝试重新解析')
  expect(html).not.toContain('VIDEO')
})

test('download task does not attach aria-live to rapid progress messages and transfer panel allows dismissing expired batches', async () => {
  const taskHtml = await render(DownloadTask, {
    heading: '下载视频',
    message: '正在下载 50%',
    busy: true,
    progress: 50,
  })
  expect(taskHtml).toContain('<p class="task-message">正在下载 50%</p>')
  expect(taskHtml).not.toContain('aria-live="polite"')

  const idleDownload = {
    downloading: false,
    status: '',
    progress: undefined,
    label: '',
    state: 'idle',
    needsReparse: false,
    canSaveAgain: false,
    cancel: () => {},
    saveAgain: () => {},
  }
  const panelHtml = await render(TransferPanel, {
    loading: false,
    bufferBusy: false,
    canSubmit: true,
    pendingBatch: true,
    coverDownload: idleDownload,
    imageDownload: idleDownload,
    imageDownloadName: '图片',
    musicDownload: idleDownload,
    batchDownloading: false,
    batchProgress: '暂存已到期，请重新点击保存。',
    batchProgressPercent: undefined,
    batchItems: [],
    batchCanRetry: false,
    batchFailed: false,
    batchHasCache: false,
    batchPart: null,
    batchCanContinue: false,
    canSaveBatchAgain: false,
    videoDownloading: false,
    downloadStatus: '',
    downloadProgress: undefined,
    downloadLabel: '',
    downloadState: 'idle',
    downloadNeedsReparse: false,
    canSaveVideoAgain: false,
  })
  expect(panelHtml).toContain('结束任务')
})
