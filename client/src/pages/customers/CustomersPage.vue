<script>
export const page = {
  name: "customers",
  path: "/customers",
  title: "客戶",
  requires: { permissions: ["customer.view"] },
  menu: { group: "customers", icon: "groups", order: 20 }
};
</script>

<script setup>
import { computed, ref, shallowRef, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import appConfig from "@config/app.js";
import PageHeader from "@/framework/layout/PageHeader.vue";
import { dayEndMs, dayStartMs } from "@/framework/time/businessDay.js";
import { CREDIT_LABEL } from "@/components/customers/customerPresentation.js";
import DataTable from "@/framework/ui/DataTable.vue";
import EllipsisCell from "@/framework/ui/EllipsisCell.vue";
import { can } from "@/framework/authorization/can.js";
import { promptPassword } from "@/framework/ui/confirm.js";
import { notifyError, notifySuccess } from "@/framework/ui/notify.js";
import { useSessionStore } from "@/stores/session.js";
import customerService from "@/services/customer.js";
import customerCatalogService from "@/services/customerCatalog.js";
import customerImportService from "@/services/customerImport.js";

const STATUS_LABEL = Object.freeze({ draft: "草稿", pending_approval: "待審批", active: "啟用", suspended: "已暫停", blocked: "已封鎖", archived: "已封存" });
const STATUS_COLOR = Object.freeze({ draft: "grey", pending_approval: "warning", active: "positive", suspended: "grey-7", blocked: "negative", archived: "warning" });
const statusOptions = [{ value: null, label: "全部" }, ...Object.entries(STATUS_LABEL).map(([value, label]) => ({ value, label }))];
const creditOptions = [{ value: "normal", label: CREDIT_LABEL.normal }, { value: "on_hold", label: CREDIT_LABEL.on_hold }];
const CATALOG_FILTERS = [
  ["categoryId", "categories", "客戶分類"],
  ["industryId", "industries", "行業"],
  ["territoryId", "territories", "地區"]
];
const DATE_RANGES = [["created", "建立日期"], ["updated", "更新日期"]];
const route = useRoute();
const router = useRouter();
const session = useSessionStore();
const canManage = computed(() => can(session, { permissions: ["customer.mgmt"] }));
const canViewBank = computed(() => can(session, { permissions: ["customer.bank.view"] }));
const missingOptions = [
  { value: "shippingDefault", label: "預設送貨地址" },
  { value: "billingDefault", label: "預設帳單地址" },
  { value: "contactDefault", label: "預設一般聯絡人" },
  { value: "paymentTerm", label: "付款條件" },
  { value: "credit", label: "信用政策" },
  { value: "generalAttachment", label: "一般附件" },
  { value: "bank", label: "銀行帳戶", restricted: true },
  { value: "bankProof", label: "銀行證明", restricted: true }
];
const visibleMissingOptions = computed(() => missingOptions.filter(option => !option.restricted || canViewBank.value));
const initialQuery = route.query;
const searchText = ref(typeof initialQuery.q === "string" ? initialQuery.q : "");
const statusFilter = ref(typeof initialQuery.status === "string" ? initialQuery.status : null);
const requestedPage = typeof initialQuery.page === "string" ? Number(initialQuery.page) : 1;
const requestedPageSize = typeof initialQuery.pageSize === "string" ? Number(initialQuery.pageSize) : appConfig.defaultPageSize;
const initialPagination = ref({
  page: Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1,
  rowsPerPage: appConfig.pageSizeOptions.includes(requestedPageSize) ? requestedPageSize : appConfig.defaultPageSize,
  rowsNumber: 0,
  sortBy: ["code", "legalName", "accountManager", "status", "updatedAt"].includes(initialQuery.sortBy) ? initialQuery.sortBy : "updatedAt",
  descending: initialQuery.descending !== "false"
});
const currentRequest = shallowRef(initialPagination.value);
const tableKey = ref(0);
const appliedFilters = ref(normalizeFilters(initialQuery));
const draftFilters = ref({ ...appliedFilters.value });
const restrictedMissing = computed(() => !canViewBank.value &&
  missingOptions.some(option => option.restricted && draftFilters.value.missing?.includes(option.value)));
const showMore = ref(Object.keys(appliedFilters.value).length > 0);
const options = ref({ currencies: [], paymentTerms: [], accountManagers: [] });
const catalogOptions = ref({});
const optionsLoading = ref(false);
const optionsError = ref("");
let optionsLoaded = false;
const exporting = ref(false);
const columns = [
  { name: "code", label: "客戶代碼", field: "code", align: "left", sortable: true },
  { name: "legalName", label: "法定名稱", field: "legalName", align: "left", sortable: true },
  { name: "displayName", label: "顯示名稱", field: "displayName", align: "left" },
  { name: "contact", label: "主要聯絡方式", field: row => [row.generalPhone, row.generalEmail].filter(Boolean).join("／") || "未設定", align: "left" },
  { name: "defaultCurrencyCode", label: "貨幣", field: "defaultCurrencyCode", align: "left" },
  { name: "defaultPaymentTermName", label: "付款條件", field: row => row.defaultPaymentTermName || "未設定", align: "left" },
  { name: "accountManager", label: "客戶負責人", field: row => row.accountManagerName || "未設定", align: "left", sortable: true },
  { name: "creditStatus", label: "信用狀態", field: "creditStatus", align: "left" },
  { name: "status", label: "狀態", field: "status", align: "left", sortable: true },
  { name: "updatedAt", label: "更新時間", field: "updatedAt", align: "left", sortable: true },
  { name: "actions", label: "", field: "id", align: "right" }
];

function referenceId(value) {
  if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/u.test(value))) return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}
function dateQuery(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value) || value < "1970-01-02") return undefined;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value ? value : undefined;
}
function normalizeFilters(query) {
  const result = {
    currencyCode: typeof query.currencyCode === "string" && /^[A-Z]{3}$/u.test(query.currencyCode) ? query.currencyCode : undefined,
    paymentTermId: referenceId(query.paymentTermId),
    accountManagerUserId: referenceId(query.accountManagerUserId),
    categoryId: referenceId(query.categoryId),
    industryId: referenceId(query.industryId),
    territoryId: referenceId(query.territoryId),
    creditStatus: creditOptions.some(option => option.value === query.creditStatus) ? query.creditStatus : undefined
  };
  const missing = Array.isArray(query.missing) ? query.missing : [query.missing];
  const selected = missing.filter(value => missingOptions.some(option => option.value === value));
  if (selected.length) result.missing = [...new Set(selected)];
  for (const [prefix] of DATE_RANGES) {
    const from = dateQuery(query[`${prefix}From`]);
    const to = dateQuery(query[`${prefix}To`]);
    if (!from || !to || from <= to) {
      result[`${prefix}From`] = from;
      result[`${prefix}To`] = to;
    }
  }
  return Object.fromEntries(Object.entries(result).filter(([, value]) => value !== undefined));
}
function listFilters() {
  const filters = { ...appliedFilters.value };
  for (const [prefix] of DATE_RANGES) {
    const from = `${prefix}From`;
    const to = `${prefix}To`;
    if (filters[from]) filters[from] = dayStartMs(filters[from]);
    if (filters[to]) filters[to] = dayEndMs(filters[to]);
  }
  return filters;
}
function rangeError(prefix) {
  const from = draftFilters.value[`${prefix}From`];
  const to = draftFilters.value[`${prefix}To`];
  return from && to && from > to ? "結束日期不可早於開始日期" : "";
}
function resetPage() {
  const { rowsPerPage, sortBy, descending } = currentRequest.value;
  initialPagination.value = { page: 1, rowsPerPage, sortBy, descending, rowsNumber: 0 };
  currentRequest.value = initialPagination.value;
  tableKey.value += 1;
}
function applyFilters() {
  if (DATE_RANGES.some(([prefix]) => rangeError(prefix))) return;
  appliedFilters.value = normalizeFilters(draftFilters.value);
  resetPage();
}
function clearFilters() {
  draftFilters.value = {};
  applyFilters();
}
async function loadOptions() {
  optionsLoading.value = true;
  optionsError.value = "";
  const [lookup, ...catalogs] = await Promise.allSettled([
    customerService.filterOptions(),
    ...CATALOG_FILTERS.map(([, catalog]) => customerCatalogService.list(catalog))
  ]);
  const unavailable = [];
  if (lookup.status === "fulfilled") options.value = lookup.value;
  else unavailable.push("貨幣、付款條件及負責人");

  for (const [index, [field, , label]] of CATALOG_FILTERS.entries()) {
    const result = catalogs[index];
    if (result.status === "fulfilled") catalogOptions.value[field] = result.value.items;
    else unavailable.push(label);
  }

  optionsLoaded = unavailable.length === 0;
  optionsError.value = optionsLoaded ? "" : "無法載入選項：" + unavailable.join("、");
  optionsLoading.value = false;
}
function catalogLabel(option) {
  if (!option || typeof option !== "object") return String(option ?? "");
  return `${option.code} · ${option.name}${option.status === "INACTIVE" ? "（已停用）" : ""}`;
}
async function fetchCustomers(request) {
  currentRequest.value = request;
  const { page, rowsPerPage, sortBy, descending } = request;
  const status = statusFilter.value;
  void router.replace({ query: { page, pageSize: rowsPerPage, sortBy, descending: String(descending), q: searchText.value || undefined, status: status || undefined, ...appliedFilters.value } });
  const result = await customerService.list({ ...request, status, ...listFilters() });
  const lastPage = Math.max(1, Math.ceil(result.rowsNumber / rowsPerPage));
  // A row returned during a concurrent count change is still useful. Correct an empty, out-of-range page only.
  if (currentRequest.value === request && result.rows.length === 0 && page > lastPage) {
    initialPagination.value = { page: lastPage, rowsPerPage, sortBy, descending, rowsNumber: result.rowsNumber };
    tableKey.value += 1;
  }
  return result;
}
function formatDate(value) { return new Date(value).toLocaleString("zh-HK", { timeZone: "Asia/Hong_Kong" }); }
function downloadBlob(blob, filename) { const url = URL.createObjectURL(blob); const link = document.createElement("a"); link.href = url; link.download = filename; link.click(); URL.revokeObjectURL(url); }
async function exportCustomers() {
  const password = await promptPassword({ title: "匯出客戶", message: "匯出目前篩選結果為 CSV？檔案不包含銀行、附件或信用備註。", okLabel: "匯出" });
  if (password === null) return;
  exporting.value = true;
  try {
    const result = await customerImportService.createExport({
      password,
      filters: {
        q: searchText.value || undefined, status: statusFilter.value || undefined,
        sortBy: currentRequest.value.sortBy, sortDirection: currentRequest.value.descending ? "desc" : "asc",
        ...listFilters()
      }
    });
    downloadBlob((await customerImportService.downloadExport(result.id)).blob, `customers-export-${result.id}.csv`);
    notifySuccess(`已匯出 ${result.totalCount} 筆客戶資料`);
  } catch (error) { notifyError(error.message || "匯出失敗"); }
  finally { exporting.value = false; }
}
watch(statusFilter, resetPage);
watch(showMore, (open) => {
  if (open && !optionsLoaded && !optionsLoading.value) void loadOptions();
}, { immediate: true });
</script>

<template>
  <div>
    <PageHeader>
      <template #actions>
        <q-btn v-if="canManage" flat icon="download" label="匯出 CSV" :loading="exporting" @click="exportCustomers" />
        <q-btn v-if="canManage" color="primary" unelevated icon="add" label="新增客戶" to="/customers/new" />
      </template>
    </PageHeader>
    <div class="q-px-md q-pb-md row q-gutter-sm items-center">
      <q-input v-model="searchText" dense outlined debounce="300" placeholder="搜尋代碼、名稱、電話、電郵或識別資料" style="width: 300px"><template #prepend><q-icon name="search" /></template></q-input>
      <q-select v-model="statusFilter" dense outlined emit-value map-options :options="statusOptions" label="狀態" style="width: 160px" />
    </div>
    <div class="q-px-md q-pb-md">
      <q-expansion-item v-model="showMore" label="更多篩選">
        <q-form class="q-pa-sm" @submit="applyFilters">
          <q-banner v-if="optionsError" dense class="bg-amber-1 q-mb-sm" role="alert">
            {{ optionsError }}<template #action><q-btn flat label="重試載入選項" @click="loadOptions" /></template>
          </q-banner>
          <div class="row q-col-gutter-sm">
            <q-select v-model="draftFilters.currencyCode" class="col-12 col-sm-3" dense outlined emit-value map-options clearable
              label="預設貨幣" :options="options.currencies" option-value="code" :option-label="catalogLabel" :loading="optionsLoading" />
            <q-select v-model="draftFilters.paymentTermId" class="col-12 col-sm-3" dense outlined emit-value map-options clearable
              label="付款條件" :options="options.paymentTerms" option-value="id" :option-label="catalogLabel" :loading="optionsLoading" />
            <q-select v-model="draftFilters.accountManagerUserId" class="col-12 col-sm-3" dense outlined emit-value map-options clearable
              label="客戶負責人" :options="options.accountManagers" option-value="id" option-label="name" :loading="optionsLoading" />
            <q-select v-model="draftFilters.creditStatus" class="col-12 col-sm-3" dense outlined emit-value map-options clearable
              label="信用狀態" :options="creditOptions" />
            <q-select v-for="[field, , label] in CATALOG_FILTERS" :key="field" v-model="draftFilters[field]"
              class="col-12 col-sm-3" dense outlined emit-value map-options clearable :name="field"
              :label="label" :options="catalogOptions[field] ?? []" option-value="id" option-label="name" :loading="optionsLoading" />
            <div v-if="restrictedMissing" class="col-12 text-negative" role="alert">沒有使用銀行篩選的權限，請清除進階篩選。</div>
            <q-select v-else v-model="draftFilters.missing" class="col-12" dense outlined multiple use-chips emit-value map-options clearable
              label="缺少資料（須同時缺少所選各項）" :options="visibleMissingOptions" />
            <template v-for="[prefix, label] in DATE_RANGES" :key="prefix">
              <q-input v-model="draftFilters[`${prefix}From`]" class="col-12 col-sm-3" type="date" dense outlined stack-label :label="`${label}由`" />
              <q-input v-model="draftFilters[`${prefix}To`]" class="col-12 col-sm-3" type="date" dense outlined stack-label :label="`${label}至`"
                :error="!!rangeError(prefix)" :error-message="rangeError(prefix)" />
            </template>
          </div>
          <div class="row q-gutter-sm q-mt-sm">
            <q-btn color="primary" type="submit" label="套用篩選" />
            <q-btn flat label="清除進階篩選" @click="clearFilters" />
          </div>
        </q-form>
      </q-expansion-item>
    </div>
    <div class="q-px-md q-pb-md">
      <DataTable :key="tableKey" :fetch="fetchCustomers" :columns="columns" :filter="searchText" :initial-pagination="initialPagination" sticky-actions>
        <template #body-cell-legalName="{ value }"><EllipsisCell :text="value" max-width="240px" /></template>
        <template #body-cell-displayName="{ value }"><EllipsisCell :text="value || '—'" max-width="180px" /></template>
        <template #body-cell-contact="{ value }"><EllipsisCell :text="value" max-width="230px" /></template>
        <template #body-cell-creditStatus="{ value }"><q-td class="text-left"><q-badge :color="value === 'on_hold' ? 'warning' : 'grey-7'" :label="CREDIT_LABEL[value] ?? CREDIT_LABEL.not_configured" /></q-td></template>
        <template #body-cell-status="{ value }"><q-td class="text-left"><q-badge :color="STATUS_COLOR[value]" :label="STATUS_LABEL[value] ?? value" /></q-td></template>
        <template #body-cell-updatedAt="{ value }"><q-td class="text-left">{{ formatDate(value) }}</q-td></template>
        <template #body-cell-actions="{ row }"><q-td class="text-right"><q-btn flat dense icon="visibility" :aria-label="`查看 ${row.code} 詳情`" :to="`/customers/${row.id}`" /></q-td></template>
      </DataTable>
    </div>
  </div>
</template>
