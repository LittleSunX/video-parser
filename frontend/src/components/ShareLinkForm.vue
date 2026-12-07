<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  modelValue: string
  loading: boolean
  pasting: boolean
  canPaste: boolean
  canSubmit: boolean
  previewing: boolean
  showHint: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
  submit: []
  clear: []
  paste: []
  cancel: []
  editingChange: [editing: boolean]
}>()

const inputElement = ref<HTMLTextAreaElement>()
let resizeObserver: ResizeObserver | undefined
let lastWidth = 0

function resizeInput() {
  const element = inputElement.value
  if (!element) return
  element.style.height = '0px'
  const contentHeight = element.scrollHeight
  const clampedHeight = Math.min(126, Math.max(42, contentHeight))
  element.style.height = clampedHeight + 'px'
  element.style.overflowY = contentHeight > 126 ? 'auto' : 'hidden'
}

watch(
  () => [props.modelValue, props.loading] as const,
  async () => {
    await nextTick()
    resizeInput()
  },
)

onMounted(() => {
  resizeInput()
  window.addEventListener('resize', resizeInput)
  if (typeof ResizeObserver !== 'undefined' && inputElement.value) {
    lastWidth = inputElement.value.clientWidth
    resizeObserver = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0
      if (Math.abs(width - lastWidth) >= 1) {
        lastWidth = width
        resizeInput()
      }
    })
    resizeObserver.observe(inputElement.value)
  }
})
onBeforeUnmount(() => {
  window.removeEventListener('resize', resizeInput)
  resizeObserver?.disconnect()
})

function onInput(event: Event) {
  emit('update:modelValue', (event.target as HTMLTextAreaElement).value)
}

function submitOnEnter(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
  event.preventDefault()
  emit('submit')
}

function focusInput() {
  inputElement.value?.focus()
}

defineExpose({ focusInput })
</script>

<template>
  <form class="parser-form" :aria-busy="loading" @submit.prevent="emit('submit')">
    <label class="sr-only" for="share-link">分享链接或分享文案</label>
    <div class="input-row">
      <AppIcon name="link" />
      <textarea
        id="share-link"
        ref="inputElement"
        :value="modelValue"
        rows="1"
        placeholder="粘贴抖音分享链接或文案"
        :disabled="loading"
        @input="onInput"
        @focus="emit('editingChange', true)"
        @blur="emit('editingChange', false)"
        @keydown="submitOnEnter"
      />
      <div class="input-actions">
        <button
          v-if="modelValue && !loading"
          type="button"
          class="clear-input icon-button"
          aria-label="清空链接与解析结果"
          @click="emit('clear')"
        >
          <AppIcon name="close" />
        </button>
        <button
          v-else-if="canPaste && !loading"
          type="button"
          class="paste-input"
          aria-label="粘贴剪贴板中的分享链接"
          :disabled="pasting"
          @click="emit('paste')"
        >
          <span v-if="pasting" class="button-spinner" aria-hidden="true" />
          <AppIcon v-else name="clipboard" />
          <span>粘贴</span>
        </button>
        <button class="parse-button" type="submit" :disabled="!canSubmit">
          <span v-if="loading" class="button-spinner" aria-hidden="true" /><span>{{
            loading ? '正在解析' : '解析链接'
          }}</span
          ><AppIcon v-if="!loading" name="arrow" />
        </button>
      </div>
    </div>
    <div v-if="loading" class="parse-progress" role="status">
      <span>{{ previewing ? '已找到作品，正在检查资源与画质…' : '正在寻找这份作品，请稍候…' }}</span
      ><button type="button" class="text-button" @click="emit('cancel')">取消解析</button>
    </div>
    <p v-else-if="showHint" class="input-hint">
      支持完整分享文案，按 Enter 解析，Shift + Enter 换行。
    </p>
  </form>
</template>
