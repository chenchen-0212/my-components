<script setup lang="ts">
import { VList } from '@mc-ui/core'

definePage({
  meta: { title: '虚拟列表', order: 9 },
})

const items = Array.from({ length: 10000 }, (_, i) => ({ id: i, text: `Item ${i}` }))
</script>

<template>
  <!-- 虚拟列表必须由外部给高度，否则撑不出滚动条 -->
  <div style="height: 400px">
    <VList :items="items" :itemHeight="150">
      <template #default="{ item }">
        <div>{{ item.id }} - {{ item.text }}</div>
      </template>
    </VList>
  </div>
</template>
