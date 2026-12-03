<script setup lang="ts" generic="T">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'

const props = withDefaults(
  defineProps<{
    /** 列表数据 */
    items: T[]
    /** 固定行高；不传则渲染后按实际高度测量，支持不定高 */
    itemHeight?: number
    /** 未测量行高的估算值，越接近真实值滚动条越稳 */
    estimate?: number
    /** 视口上下额外渲染的行数 */
    buffer?: number
    /** 行唯一标识字段，必须稳定 */
    keyField?: string
  }>(),
  {
    estimate: 40,
    buffer: 3,
    keyField: 'id',
  }
)

defineSlots<{ default?: (props: { item: T; index: number }) => unknown }>()

const emit = defineEmits<{ 'reach-bottom': [] }>()

const viewport = ref<HTMLElement>()
const viewH = ref(0)
const scrollTop = ref(0)

/** 已测得的行高，按 key 存，数据增删/重排不会错位 */
const heights = reactive(new Map<string | number, number>())

function keyOf(item: T, index: number): string | number {
  const key = item && typeof item === 'object' ? (item as Record<string, unknown>)[props.keyField] : undefined
  return typeof key === 'string' || typeof key === 'number' ? key : index
}

function rowHeight(index: number) {
  return props.itemHeight ?? heights.get(keyOf(props.items[index], index)) ?? props.estimate
}

/** 每行顶部偏移，长度 = items.length + 1，最后一项是总高度 */
const offsets = computed(() => {
  const arr = [0]
  for (let i = 0; i < props.items.length; i++) arr.push(arr[i] + rowHeight(i))
  return arr
})

const total = computed(() => offsets.value[offsets.value.length - 1])

/** 二分查找某个滚动位置所在的行 */
function indexAt(y: number) {
  let lo = 0
  let hi = props.items.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (offsets.value[mid + 1] <= y) lo = mid + 1
    else hi = mid
  }
  return lo
}

const start = computed(() => Math.max(0, indexAt(scrollTop.value) - props.buffer))
const end = computed(() =>
  Math.min(props.items.length, indexAt(scrollTop.value + viewH.value) + props.buffer + 1)
)
const visible = computed(() => props.items.slice(start.value, end.value))

let reachedBottom = false

function onScroll() {
  const el = viewport.value
  if (!el) return
  scrollTop.value = el.scrollTop

  const bottom = el.scrollTop + el.clientHeight >= el.scrollHeight - props.estimate
  if (bottom && !reachedBottom) emit('reach-bottom')
  reachedBottom = bottom
}

// shortcut: 只在行挂载时量一次，行内图片等异步撑高不会重测，需要时给该行固定 itemHeight
function measureRow(el: unknown, index: number) {
  if (props.itemHeight || !(el instanceof HTMLElement)) return
  const height = el.offsetHeight
  if (height) heights.set(keyOf(props.items[index], index), height)
}

let observer: ResizeObserver | undefined

onMounted(() => {
  const el = viewport.value!
  viewH.value = el.clientHeight
  observer = new ResizeObserver(() => (viewH.value = el.clientHeight))
  observer.observe(el)
})

onBeforeUnmount(() => observer?.disconnect())
</script>

<template>
  <div ref="viewport" class="mc-vlist" tabindex="0" @scroll.passive="onScroll">
    <div class="mc-vlist__phantom" :style="{ height: `${total}px` }">
      <div
        v-for="(item, i) in visible"
        :key="keyOf(item, start + i)"
        class="mc-vlist__item"
        :style="{ top: `${offsets[start + i]}px` }"
        :ref="el => measureRow(el, start + i)"
      >
        <slot :item="item" :index="start + i" />
      </div>
    </div>
  </div>
</template>

<style>
.mc-vlist {
  position: relative;
  /* 高度必须由外部约束（父级定高或组件上写 style），否则会被内容撑开而不滚动 */
  height: 100%;
  overflow-y: auto;
  /* 关闭浏览器滚动锚点补偿，避免测量行高时内容跳动 */
  overflow-anchor: none;
}

.mc-vlist__phantom {
  position: relative;
  width: 100%;
}

.mc-vlist__item {
  position: absolute;
  left: 0;
  right: 0;
}
</style>
