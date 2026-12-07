<script>
export const page = {
  name: "sku-margin", path: "/reports/sku-margin", title: "毛利（SKU）",
  requires: { permissions: ["ar.view", "inventory.view"] },
  menu: { group: "salesOrderManagement", icon: "assessment", order: 23 }
};
</script>

<script setup>
import { computed, reactive, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import PageHeader from "@/framework/layout/PageHeader.vue";
import CsvDownload from "@/components/aging/AgingCsvDownload.vue";
import skuMargin from "@/services/skuMargin.js";

const route = useRoute(), router = useRouter();
const fields = ["dateFrom", "dateTo", "skuCode"];
const applied = computed(() => Object.fromEntries(fields.map(key => [key, typeof route.query[key] === "string" ? route.query[key] : ""])));
const form = reactive({ ...applied.value });
const dirty = computed(() => fields.some(key => form[key] !== applied.value[key]));
const version = ref(0), data = ref(null), loading = ref(false), error = ref(""), dateError = ref("");
const kinds = {
  sku: "已計毛利", unknown: "成本未知", foreign: "未計毛利（原幣）",
  skuTotal: "SKU 合計毛利", companyTotal: "公司合計毛利"
};
const hasRows = computed(() => data.value?.rows.some(row => !row.kind.endsWith("Total")));
const query = computed(() => Object.fromEntries(Object.entries(applied.value).filter(([, v]) => v)));
const download = ({ signal }) => skuMargin.download(query.value, signal);

function validate({ dateFrom, dateTo }) {
  const days = (Date.parse(dateTo) - Date.parse(dateFrom)) / 86400000;
  return Number.isInteger(days) && days >= 0 && days < 366 ? "" : "期間須為 1 至 366 天。";
}

function submit() {
  dateError.value = validate(form);
  if (dateError.value) return;
  form.skuCode = (form.skuCode || "").trim();
  if (!dirty.value) version.value++;
  else router.push({ query: Object.fromEntries(Object.entries(form).filter(([, v]) => v)) });
}

watch([applied, version], async ([filters], _, cleanup) => {
  Object.assign(form, filters);
  const controller = new AbortController();
  cleanup(() => controller.abort());
  data.value = null;
  error.value = "";
  loading.value = false;
  dateError.value = "";
  if (!filters.dateFrom && !filters.dateTo) return;
  dateError.value = validate(filters);
  if (dateError.value) return;
  loading.value = true;
  try {
    const result = await skuMargin.read(query.value, controller.signal);
    if (!controller.signal.aborted) data.value = result;
  } catch (failure) {
    if (!controller.signal.aborted) error.value = failure.message || "無法載入毛利報表。";
  } finally {
    if (!controller.signal.aborted) loading.value = false;
  }
}, { immediate: true });
</script>

<template>
  <PageHeader subtitle="收入按發票日期計入，貸項按貸項日期扣減。開票數量為期內已確認發票的數量，退貨不扣減開票數量。" />
  <div class="q-px-md q-pb-md">
    <p>成本只計已開票的港幣出貨。出貨、退貨及沖銷按香港過帳日與開票日中較晚的一天計入，因此先出貨後開票時，成本與收入同期。淨收入為零或負數時，毛利率顯示「—」。</p>
    <form class="row q-col-gutter-md items-start q-mb-md" @submit.prevent="submit">
      <div class="col-12 col-sm-4">
        <q-input v-model="form.dateFrom" name="dateFrom" label="期間開始日期" type="date" outlined stack-label required @update:model-value="dateError = ''" />
      </div>
      <div class="col-12 col-sm-4">
        <q-input v-model="form.dateTo" name="dateTo" label="期間結束日期" type="date" outlined stack-label required @update:model-value="dateError = ''" />
      </div>
      <div class="col-12 col-sm-4">
        <q-input v-model="form.skuCode" name="skuCode" label="SKU 代碼（精確）" maxlength="190" outlined />
      </div>
      <div class="col-12 row q-gutter-sm">
        <q-btn label="查詢" type="submit" color="primary" />
        <CsvDownload :key="JSON.stringify(query)" :download="download" fallback-filename="sku-margin.csv" error-message="匯出毛利報表失敗，請重試。" :disabled="!data || dirty" />
      </div>
    </form>
    <p v-if="dateError" role="alert" class="text-negative">{{ dateError }}</p>
    <p v-else-if="loading" role="status">正在載入毛利報表…</p>
    <p v-else-if="error" role="alert" class="text-negative">{{ error }} <q-btn flat label="重試" @click="version++" /></p>
    <p v-else-if="!data" role="status">請選擇期間後查詢。</p>
    <template v-else>
      <p>成本記錄起日（首筆成本流水，香港日期） {{ data.costStartDate ?? "尚未有成本流水" }}</p>
      <p v-if="!hasRows" role="status">所選期間沒有符合條件的發票、貸項或成本異動。</p>
      <template v-else>
        <p>SKU 合計只計入成本已知的港幣發票行及其期內異動。<span v-if="!applied.skuCode">公司合計再扣除未分配的港幣貸項。</span></p>
        <div class="scroll" role="region" aria-label="SKU 毛利報表" tabindex="0">
          <table class="margin-table">
            <thead><tr><th v-for="label in ['分類','SKU','幣別','開票數量','淨收入','成本','毛利','毛利率（%）']" :key="label" scope="col">{{ label }}</th></tr></thead>
            <tbody>
              <tr v-for="row in data.rows" :key="JSON.stringify([row.kind,row.currency,row.sku])" :class="{ total: row.kind.endsWith('Total') }">
                <th scope="row">{{ kinds[row.kind] ?? (row.currency === "HKD" ? "未分配貸項" : "未計毛利（未分配貸項）") }}</th>
                <td>{{ row.sku ?? "—" }}</td><td>{{ row.currency }}</td>
                <td v-for="field in ['quantity','revenue','cost','profit','margin']" :key="field">{{ row[field] ?? "—" }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-if="data.rows.some(row => row.kind === 'unknown')" class="q-mt-md">成本未知：啟用前已過帳的出貨沒有出庫成本。</p>
      </template>
    </template>
  </div>
</template>

<style scoped>
.margin-table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
.margin-table :is(td, th) { padding: .65rem; text-align: end; border-bottom: 1px solid #bbb; white-space: nowrap; }
.margin-table :is(td, th):nth-child(-n+3) { text-align: start; }
.total { font-weight: bold; }
</style>
