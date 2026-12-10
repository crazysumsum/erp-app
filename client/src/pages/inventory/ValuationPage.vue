<script>
export const page = {
  name: "inventory-valuation",
  path: "/inventory/valuation",
  title: "庫存估值",
  requires: { permissions: ["inventory.view", "inventory.cost.view"] },
  menu: { group: "inventory", icon: "assessment", order: 85 }
};
</script>

<script setup>
import { computed, reactive, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import DataTable from "@/framework/ui/DataTable.vue";
import PageHeader from "@/framework/layout/PageHeader.vue";
import { useRequestAbort } from "@/framework/http/useRequestAbort.js";
import InventoryReportDownload from "@/components/inventory/InventoryReportDownload.vue";
import inventory from "@/services/inventory.js";

const route = useRoute();
const router = useRouter();
const signal = useRequestAbort();
const filterFields = [
  { name: "skuCode", label: "SKU 代碼", maxLength: 190 },
  { name: "warehouseCode", label: "倉庫代碼", maxLength: 50 },
  { name: "lotNumber", label: "批號", maxLength: 100 }
];
const filters = computed(() => Object.fromEntries(filterFields.map(({ name }) => [
  name, typeof route.query[name] === "string" ? route.query[name].trim() : ""
])));
const form = reactive({ ...filters.value });
const table = ref(null);
const totalValueHkd = ref(null);
const filterKey = computed(() => JSON.stringify(filters.value));
const dirty = computed(() => filterFields.some(({ name }) => form[name] !== filters.value[name]));
const scopeLabel = computed(() => filters.value.warehouseCode || filters.value.lotNumber ? "所選庫存估值" : "庫存估值合計");

const rowLabels = { ON_HAND: "在庫", IN_TRANSIT: "在途", ROUNDING: "尾差", SKU_TOTAL: "SKU 小計" };
const columns = [
  { name: "skuCode", label: "SKU", field: "skuCode", align: "left" },
  { name: "rowType", label: "類型", field: row => rowLabels[row.rowType], align: "left" },
  { name: "warehouseCode", label: "倉庫", field: row => row.warehouseCode ?? "—", align: "left" },
  { name: "lotNumber", label: "批號", field: row => row.lotNumber ?? "—", align: "left" },
  { name: "quantity", label: "基本數量", field: row => row.quantity ?? "—", align: "right" },
  { name: "unitCostHkd", label: "單位成本（HKD）", field: row => row.unitCostHkd ?? "—", align: "right" },
  { name: "valueHkd", label: "估值（HKD）", field: "valueHkd", align: "right" }
];

watch(filterKey, () => {
  Object.assign(form, filters.value);
  totalValueHkd.value = null;
});

let requestId = 0;
async function fetchRows({ page, rowsPerPage }) {
  const current = ++requestId;
  const key = filterKey.value;
  totalValueHkd.value = null;
  const result = await inventory.listValuation({ ...filters.value, page, rowsPerPage, signal });
  if (current === requestId && key === filterKey.value) totalValueHkd.value = result.totalValueHkd;
  return {
    ...result,
    rows: result.rows.map(row => ({
      ...row, id: JSON.stringify([row.skuCode, row.rowType, row.warehouseCode, row.lotNumber])
    }))
  };
}

function submit() {
  for (const { name } of filterFields) form[name] = (form[name] ?? "").trim();
  if (!dirty.value) return table.value?.reload();
  return router.push({ query: Object.fromEntries(Object.entries(form).filter(([, value]) => value)) });
}

function download(downloadSignal) {
  return inventory.exportValuation({ ...filters.value, signal: downloadSignal });
}
</script>

<template>
  <PageHeader subtitle="按即時庫存及全公司的 SKU 平均成本估值。按倉庫或批號查詢時，合計只計所選在庫資料。" />
  <div class="q-px-md q-pb-md">
    <form class="row q-col-gutter-md items-start q-mb-md" aria-label="估值篩選" @submit.prevent="submit">
      <div v-for="field in filterFields" :key="field.name" class="col-12 col-sm-4">
        <q-input v-model="form[field.name]" :name="field.name" :label="field.label" :maxlength="field.maxLength"
          outlined autocapitalize="none" autocorrect="off" :spellcheck="false" clearable />
      </div>
      <div class="col-12 row items-start q-gutter-sm">
        <q-btn type="submit" color="primary" label="查詢" />
        <InventoryReportDownload v-if="!dirty" :key="filterKey" label="下載 CSV"
          filename="inventory-valuation.csv" :load="download" />
      </div>
    </form>
    <p v-if="totalValueHkd !== null" role="status">{{ scopeLabel }}：HKD {{ totalValueHkd }}</p>
    <section class="scroll" role="region" aria-label="庫存估值結果" tabindex="0">
      <DataTable ref="table" :key="filterKey" :fetch="fetchRows" :columns="columns">
        <template #no-data><p role="status">沒有符合條件的庫存估值。</p></template>
      </DataTable>
    </section>
  </div>
</template>
