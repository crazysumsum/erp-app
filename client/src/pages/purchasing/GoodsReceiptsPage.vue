<script>
export const page = { name: "goods-receipts", path: "/purchasing/goods-receipts", title: "收貨單", requires: { permissions: ["purchasing.view"] }, menu: { group: "purchasingReceiving", icon: "move_to_inbox", order: 30 } };
</script>
<script setup>
import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { exportFile } from "quasar";
import appConfig from "@config/app.js";
import PageHeader from "@/framework/layout/PageHeader.vue";
import DataTable from "@/framework/ui/DataTable.vue";
import EllipsisCell from "@/framework/ui/EllipsisCell.vue";
import { can } from "@/framework/authorization/can.js";
import { useSessionStore } from "@/stores/session.js";
import purchasing from "@/services/purchasing.js";
import { receiptStatusColors, receiptStatusLabels } from "@/components/purchasing/goodsReceiptPresentation.js";

const session = useSessionStore(), route = useRoute(), router = useRouter();
const receive = computed(() => can(session, { permissions: ["purchasing.view", "receiving.operation"] }));
const codes = [
  { key: "grNumber", label: "收貨單編號", limit: 20 },
  { key: "purchaseOrderNumber", label: "採購單編號", limit: 20 },
  { key: "supplierCode", label: "供應商代碼", limit: 64 },
  { key: "skuCode", label: "SKU 代碼", limit: 190 },
  { key: "warehouseCode", label: "倉庫代碼", limit: 50 }
];
const keys = [...codes.map(code => code.key), "businessReceiptDateFrom", "businessReceiptDateTo", "status", "hasOverReceipt", "hasExpiryOverride"];
const filters = reactive({});
const exporting = ref(false), exportError = ref("");
const yesNo = [{ label: "是", value: "true" }, { label: "否", value: "false" }];

function activeFilters(source) {
  const query = {};
  for (const key of keys) {
    const value = source[key];
    if (key === "status") {
      if (value?.length) query.status = [value].flat();
    } else if (typeof value === "string" && value.trim()) query[key] = value.trim();
  }
  return query;
}
const applied = computed(() => activeFilters(route.query));
const tableKey = computed(() => JSON.stringify(applied.value));
const changed = computed(() => JSON.stringify(activeFilters(filters)) !== tableKey.value);
const invalidDates = computed(() => Boolean(filters.businessReceiptDateFrom && filters.businessReceiptDateTo &&
  filters.businessReceiptDateFrom > filters.businessReceiptDateTo));
const invalidNumber = key => (key === "grNumber" || key === "purchaseOrderNumber") && /[^\x20-\x7e]/u.test(filters[key] ?? "");
const invalidFilters = computed(() => invalidDates.value || invalidNumber("grNumber") || invalidNumber("purchaseOrderNumber"));
function syncFilters(query) {
  for (const key of keys) filters[key] = query[key] ?? (key === "status" ? [] : null);
  exportError.value = "";
}
watch(applied, syncFilters, { immediate: true });
function apply() {
  if (!invalidFilters.value) router.replace({ query: activeFilters(filters) });
}
function reset() {
  syncFilters({});
  router.replace({ query: {} });
}

const statusOptions = Object.entries(receiptStatusLabels).map(([value, label]) => ({ value, label }));
const columns = [
  { name: "number", label: "收貨單編號", field: "number", align: "left" },
  { name: "status", label: "狀態", field: "status", align: "left" },
  { name: "purchaseOrderNumber", label: "採購單", field: "purchaseOrderNumber", align: "left" },
  { name: "supplierName", label: "供應商", field: "supplierName", align: "left" },
  { name: "businessReceiptDate", label: "收貨日期", field: "businessReceiptDate", align: "left" },
  { name: "totalReceivedBaseQuantity", label: "收貨數量（基本單位）", field: "totalReceivedBaseQuantity", align: "right" },
  { name: "exceptions", label: "例外", align: "left" },
  { name: "actions", label: "操作", align: "right" }
];
const controller = new AbortController();
onBeforeUnmount(() => controller.abort());
const fetchRows = ({ page, rowsPerPage }) => purchasing.listGoodsReceipts({ ...applied.value, page, rowsPerPage, signal: controller.signal });

async function exportReceipts() {
  if (exporting.value || changed.value || invalidFilters.value) return;
  exporting.value = true;
  exportError.value = "";
  try {
    const { blob, fileName, contentType } = await purchasing.exportGoodsReceipts({ ...applied.value, signal: controller.signal });
    if (exportFile(fileName || "goods-receipts.csv", blob, contentType) !== true) exportError.value = "無法下載 CSV，請重試";
  } catch (error) {
    if (!controller.signal.aborted) exportError.value = error?.message ? `匯出 CSV 失敗。${error.message}` : "匯出 CSV 失敗";
  } finally {
    exporting.value = false;
  }
}
</script>

<template>
  <div>
    <PageHeader subtitle="從已確認的採購單建立收貨單；確認後才會入庫。">
      <template #actions>
        <q-btn flat icon="download" label="匯出 CSV" :disable="changed || invalidFilters" :loading="exporting" @click="exportReceipts" />
        <q-btn v-if="receive" color="primary" label="新增收貨單" to="/purchasing/goods-receipts/new" />
      </template>
    </PageHeader>
    <div class="q-px-md q-pb-md">
      <form class="row q-col-gutter-md q-mb-md" @submit.prevent="apply">
        <div v-for="code in codes" :key="code.key" class="col-12 col-sm-6 col-md-3">
          <q-input v-model="filters[code.key]" :label="code.label" :maxlength="code.limit" clearable outlined dense
            :error="invalidNumber(code.key)" :error-message="`${code.label}請使用半形英數字及符號`" hide-bottom-space />
        </div>
        <div class="col-12 col-sm-6 col-md-3">
          <q-select v-model="filters.status" label="狀態" :options="statusOptions" multiple emit-value map-options clearable outlined dense />
        </div>
        <div class="col-12 col-sm-6 col-md-3">
          <q-input v-model="filters.businessReceiptDateFrom" label="收貨日期從" type="date" stack-label outlined dense />
        </div>
        <div class="col-12 col-sm-6 col-md-3">
          <q-input v-model="filters.businessReceiptDateTo" label="收貨日期至" type="date" stack-label outlined dense
            :error="invalidDates" error-message="結束日期不可早於開始日期" hide-bottom-space />
        </div>
        <div class="col-6 col-md-3">
          <q-select v-model="filters.hasOverReceipt" label="是否超收" :options="yesNo" emit-value map-options clearable outlined dense />
        </div>
        <div class="col-6 col-md-3">
          <q-select v-model="filters.hasExpiryOverride" label="是否有效期例外" :options="yesNo" emit-value map-options clearable outlined dense />
        </div>
        <div class="col-12 col-md-6 row items-center q-gutter-x-sm">
          <q-btn type="submit" color="primary" label="套用篩選" :disable="invalidFilters" />
          <q-btn flat label="清除篩選" @click="reset" />
          <span v-if="changed && !invalidFilters" class="text-caption">請先套用篩選再匯出</span>
        </div>
      </form>
      <q-banner v-if="exportError" class="bg-negative text-white q-mb-md" role="alert">{{ exportError }}</q-banner>
      <DataTable :key="tableKey" :fetch="fetchRows" :columns="columns" sticky-actions :initial-pagination="{ page: 1, rowsPerPage: appConfig.defaultPageSize, rowsNumber: 0 }">
        <template #body-cell-status="{ row }"><q-td><q-badge :color="receiptStatusColors[row.status]" :label="receiptStatusLabels[row.status]" /></q-td></template>
        <template #body-cell-supplierName="{ row }"><EllipsisCell :text="`${row.supplierCode} — ${row.supplierName}`" max-width="160px" /></template>
        <template #body-cell-exceptions="{ row }">
          <q-td>
            <q-badge v-if="row.hasOverReceipt" color="orange-9" label="超收" />
            <q-badge v-if="row.hasExpiryOverride" color="deep-orange-9" label="效期例外" />
            <span v-if="!row.hasOverReceipt && !row.hasExpiryOverride">—</span>
          </q-td>
        </template>
        <template #body-cell-actions="{ row }">
          <q-td class="text-right">
            <q-btn v-if="row.status === 'DRAFT' && receive" flat dense label="編輯" :aria-label="`編輯 ${row.number}`" :to="`/purchasing/goods-receipts/${row.id}/edit`" />
            <q-btn flat dense label="查看" :aria-label="`查看 ${row.number}`" :to="`/purchasing/goods-receipts/${row.id}`" />
          </q-td>
        </template>
      </DataTable>
    </div>
  </div>
</template>
