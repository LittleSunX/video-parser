<script setup lang="ts">
import AppIcon from './AppIcon.vue'

defineProps<{ loading: boolean }>()
</script>

<template>
  <section
    class="empty-state"
    :class="{ 'is-loading': loading }"
    :aria-busy="loading"
    aria-label="支持的内容类型"
  >
    <div class="empty-heading">
      <h2>{{ loading ? '正在解析链接…' : '粘贴链接，选择内容，下载保存。' }}</h2>
      <p>
        {{
          loading
            ? '解析期间可以取消，结果准备好后会显示在这里。'
            : '支持视频、图文和实况，分享文案也可以直接粘贴。'
        }}
      </p>
    </div>
    <div class="content-types">
      <div>
        <AppIcon name="film" /><span>视频</span>
        <p>视频、封面与音乐</p>
      </div>
      <div>
        <AppIcon name="image" /><span>图文</span>
        <p>单张保存，整组打包</p>
      </div>
      <div>
        <AppIcon name="live" /><span>实况</span>
        <p>原图或动态视频</p>
      </div>
    </div>
  </section>
</template>
