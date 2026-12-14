<script setup>
import { nextTick, onBeforeUnmount, ref, useId } from "vue";
import { RECEIPT_STOCK_STATUSES } from "./receiptForm.js";

const dialog = ref(null), summary = ref(null), titleId = useId();
let finish;
const stockLabel = (status) => RECEIPT_STOCK_STATUSES.find(option => option.value === status)?.label ?? status;
const locationLabel = (code, id) => code || (id ? `#${id}` : "未選擇");

async function review(snapshot) {
  summary.value = snapshot;
  await nextTick();
  dialog.value.returnValue = "";
  return new Promise((resolve) => {
    finish = resolve;
    dialog.value.showModal();
  });
}

function close() {
  finish?.(dialog.value.returnValue === "confirm");
  finish = undefined;
  summary.value = null;
}

onBeforeUnmount(() => finish?.(false));
defineExpose({ review });
</script>

<template>
  <dialog ref="dialog" class="receipt-confirm-dialog rounded-borders" :aria-labelledby="titleId"
    :class="$q.dark.isActive ? 'bg-dark text-white' : 'bg-white text-dark'" @close="close">
    <h2 :id="titleId" class="text-h6 q-mt-none">確認收貨並入庫</h2>
    <p>確認後會將整張收貨單一起入庫並更新採購單收貨進度。日後如需更正，請另開沖銷單。</p>
    <template v-if="summary">
      <dl class="q-my-md">
        <div><dt>採購單</dt><dd>{{ summary.orderNumber }}</dd></div>
        <div><dt>供應商</dt><dd>{{ summary.supplier }}</dd></div>
        <div v-if="summary.supplierExceptionReason"><dt>供應商例外原因</dt><dd>{{ summary.supplierExceptionReason }}</dd></div>
      </dl>
      <section v-for="line in summary.lines" :key="line.purchaseOrderLineId" class="q-my-md">
        <h3 class="text-subtitle1 text-weight-bold q-my-sm">第 {{ line.lineNumber }} 行：{{ line.skuCode }} — {{ line.skuName }}</h3>
        <p v-if="line.over > 0" class="text-negative q-mb-xs">
          預計超收 {{ line.over }} {{ line.baseUomCode }}（以伺服器確認時重算為準）<br />
          超收原因：{{ line.overReceiptReason || "未填寫" }}
        </p>
        <p v-else-if="line.overReceiptReason" class="q-mb-xs">超收原因：{{ line.overReceiptReason }}</p>
        <p v-if="line.skuExceptionReason" class="q-mb-xs">貨品例外原因：{{ line.skuExceptionReason }}</p>
        <ol class="detail-list q-my-sm">
          <li v-for="(detail, index) in line.details" :key="index" class="q-mb-sm">
            <dl class="q-my-xs">
              <div><dt>批號</dt><dd>{{ detail.lotNumber || "—" }}</dd></div>
              <div><dt>到期日</dt><dd>{{ detail.expiryDate || "—" }}</dd></div>
              <div><dt>倉庫</dt><dd>{{ locationLabel(detail.warehouseCode, detail.warehouseId) }}</dd></div>
              <div><dt>庫位</dt><dd>{{ locationLabel(detail.binCode, detail.binId) }}</dd></div>
              <div><dt>庫存狀態</dt><dd>{{ stockLabel(detail.stockStatus) || "未選擇" }}</dd></div>
              <div><dt>基本單位數量</dt><dd>{{ detail.baseQuantity ?? "未填寫" }} {{ line.baseUomCode }}</dd></div>
              <div v-if="detail.expiryOverrideReason"><dt>低效期放行原因</dt><dd>{{ detail.expiryOverrideReason }}</dd></div>
            </dl>
            <p v-if="detail.expiryLifeText" class="q-mb-xs">{{ detail.expiryLifeText }}</p>
          </li>
        </ol>
      </section>
    </template>
    <form method="dialog" class="row justify-end q-gutter-sm q-mt-sm">
      <q-btn type="submit" value="cancel" flat color="primary" label="取消" autofocus />
      <q-btn type="submit" value="confirm" color="primary" label="確認入庫" />
    </form>
  </dialog>
</template>

<style scoped>
.receipt-confirm-dialog {
  width: min(44rem, calc(100% - 2rem));
  max-height: calc(100% - 2rem);
  border: 0;
  padding: 1rem;
  overflow-wrap: anywhere;
  overscroll-behavior: contain;
}
.receipt-confirm-dialog::backdrop { background: rgb(0 0 0 / 0.45); overflow: hidden; overscroll-behavior: contain; }
dl > div { display: flex; flex-wrap: wrap; gap: 0 0.5rem; }
dt { font-weight: 600; }
dd { margin: 0; }
.detail-list { padding-inline-start: 1.25rem; }
</style>
