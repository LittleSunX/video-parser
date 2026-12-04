import { ref, watch, type Ref } from 'vue'

/** Keep the fallback action available until its inline counterpart is fully visible. */
export function useElementVisibility(target: Readonly<Ref<HTMLElement | undefined>>) {
  const visible = ref(false)
  watch(
    target,
    (element, _previous, onCleanup) => {
      visible.value = false
      if (!element || typeof IntersectionObserver === 'undefined') return
      let active = true
      const observer = new IntersectionObserver(
        (entries) => {
          if (!active) return
          for (let index = entries.length - 1; index >= 0; index--) {
            const entry = entries[index]
            if (entry.target !== element) continue
            // 125%/150% DPI 缩放下完全可见元素的交叉比例可能是 0.996，放宽至 0.95 避免误判。
            visible.value = entry.isIntersecting && entry.intersectionRatio >= 0.95
            break
          }
        },
        { threshold: [0, 0.95, 1] },
      )
      observer.observe(element)
      onCleanup(() => {
        active = false
        observer.disconnect()
      })
    },
    { immediate: true, flush: 'post' },
  )
  return visible
}
