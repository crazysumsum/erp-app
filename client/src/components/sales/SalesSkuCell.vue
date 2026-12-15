<script setup>
import EllipsisCell from "@/framework/ui/EllipsisCell.vue";
defineProps({ line: { type: Object, required: true }, warning: { type: String, default: "" } });
</script>

<template>
  <q-td v-if="warning" class="text-left sku-warning">
    {{ line.skuCode }} — {{ line.skuName }}
    <div role="note" :aria-label="line.skuCode + ' ' + warning" class="bg-warning text-dark q-pa-xs">{{ warning }}</div>
  </q-td>
  <EllipsisCell v-else :text="`${line.skuCode} — ${line.skuName}`" />
</template>

<style scoped>
.sku-warning { white-space: normal; overflow-wrap: anywhere; min-width: 12rem; max-width: 22rem; }
</style>
