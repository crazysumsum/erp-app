<script setup>
import { onBeforeUnmount, ref, shallowRef, useId } from "vue";
import { useDialogFocus } from "@/framework/ui/useDialogFocus.js";
import { notifyError } from "@/framework/ui/notify.js";
import itemService from "@/services/item.js";
import { formatItemDateTime } from "@/pages/items/formatItemDateTime.js";

const titleId = useId();
const { beforeShow, beforeHide, wrapTab } = useDialogFocus();
const backButton = ref(null);
const open = ref(false);
const loading = ref(false);
const preview = shallowRef(null);
const changed = ref(false);
let pending;

function finish(confirmed = false) {
  open.value = false;
  loading.value = false;
  pending?.resolve(confirmed);
  pending = null;
}

function confirm(targetType, targets) {
  if (pending) return false;
  return new Promise(resolve => {
    pending = { targetType, targets, resolve };
    preview.value = null;
    changed.value = false;
    open.value = true;
    refresh();
  });
}

async function refresh() {
  const request = pending;
  if (!request || loading.value) return;
  loading.value = true;
  try {
    const next = await itemService.previewDeactivation(request.targetType, request.targets);
    if (pending !== request) return;
    if (preview.value) {
      // 單號及 SKU 已由伺服器排序。查詢時間不同不代表核對內容有變。
      if (JSON.stringify(preview.value.skus) === JSON.stringify(next.skus)) {
        finish(true);
        return;
      }
      changed.value = true;
      backButton.value?.$el.focus();
    }
    preview.value = next;
  } catch (error) {
    if (pending !== request) return;
    notifyError(error.message || "無法預覽停用影響，請重新整理後再試");
    finish();
  } finally {
    if (pending === request) loading.value = false;
  }
}

onBeforeUnmount(() => finish());
defineExpose({ confirm });
</script>

<template>
  <q-dialog :model-value="open" persistent :aria-labelledby="titleId"
    @before-show="beforeShow" @before-hide="beforeHide" @keydown.tab="wrapTab">
    <q-card class="column no-wrap" style="width: 640px; max-width: 95vw">
      <q-card-section>
        <h2 :id="titleId" class="text-h6 q-ma-none">停用前核對單據</h2>
        停用可能妨礙調撥收貨或銷售出貨，請先完成原單。在途調撥不能取消。
        即使查詢時沒有命中，仍須人手核對在途調撥及已確認的銷售單。
      </q-card-section>
      <q-card-section v-if="loading" role="status">正在核對單據…</q-card-section>
      <q-card-section v-else-if="preview" class="scroll q-pt-none">
        <q-banner v-if="changed" role="alert" class="bg-warning text-dark q-mb-sm">
          停用影響已變更，請重新核對並確認。
        </q-banner>
        <div class="text-caption">查詢時間 {{ formatItemDateTime(preview.queriedAt, { seconds: true }) }}</div>
        <div v-if="!preview.skus.length">目前沒有啟用中的 SKU。</div>
        <section v-for="sku in preview.skus" :key="sku.skuCode" class="q-mt-sm" style="overflow-wrap: anywhere">
          <strong>{{ sku.skuCode }}</strong>
          <div v-for="(segment, label) in { 在途調撥: sku.transfers, 已分配未出貨銷售單: sku.salesOrders }" :key="label">
            {{ label }} {{ segment.numbers?.join("、") }} {{ segment.message }}
          </div>
        </section>
      </q-card-section>
      <q-card-actions align="right">
        <q-btn ref="backButton" flat autofocus label="返回" @click="finish()" />
        <q-btn unelevated color="negative" label="已核對，繼續停用" :disable="loading || !preview" @click="refresh" />
      </q-card-actions>
    </q-card>
  </q-dialog>
</template>
