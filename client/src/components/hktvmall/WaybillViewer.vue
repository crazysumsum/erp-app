<script setup>
import { ref, shallowRef } from "vue";
import api from "@/services/hktvmall.js";
import { showWaybill } from "./waybill.js";

const props = defineProps({ storeId: {type:Number,required:true}, document: {type:Object,required:true} });
defineEmits(["close"]);
const container = ref(null);
const print = shallowRef(null);
const error = ref("");
async function open() {
  try {
    const {html} = await api.waybill({storeId:props.storeId,id:props.document.id});
    if (container.value) print.value = await showWaybill(container.value,html);
  } catch (e) { error.value = e.message; }
}
</script>

<template>
  <q-dialog :model-value="true" @show="open" @hide="$emit('close')">
    <q-card class="viewer column no-wrap">
      <q-card-section class="row items-center justify-between">
        <strong>運單預覽 · 文件 #{{ document.id }}</strong>
        <div>
          <q-btn flat label="列印" icon="print" color="primary" :disable="!print" @click="print()" />
          <q-btn v-close-popup flat label="關閉" />
        </div>
      </q-card-section>
      <q-banner v-if="document.stale" role="alert" class="bg-amber-1">運單已過時，請重新取運單並核對最新運單號。</q-banner>
      <q-banner v-if="error" role="alert" class="bg-red-1">{{ error }}</q-banner>
      <q-linear-progress v-else-if="!print" indeterminate />
      <div ref="container" class="col" />
    </q-card>
  </q-dialog>
</template>

<style scoped>
.viewer { width: 900px; max-width: 95vw; height: 88vh; }
.viewer :deep(iframe) { width: 100%; height: 100%; border: 0; display: block; }
</style>
