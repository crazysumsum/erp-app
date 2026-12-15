<script setup>
defineProps({ count: { type: Number, required: true } });
</script>

<template>
  <q-banner v-if="count" role="alert" class="bg-warning text-dark q-mb-md">本單有 {{ count }} 行 SKU 已停用，詳見下方標示。</q-banner>
</template>
