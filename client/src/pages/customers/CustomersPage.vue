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
import DataTable from "@/framework/ui/DataTable.vue";
import EllipsisCell from "@/framework/ui/EllipsisCell.vue";
import { can } from "@/framework/authorization/can.js";
import { promptPassword } from "@/framework/ui/confirm.js";
import { notifyError, notifySuccess } from "@/framework/ui/notify.js";
import { useSessionStore } from "@/stores/session.js";
import customerService from "@/services/customer.js";
import customerImportService from "@/services/customerImport.js";

const STATUS_LABEL = Object.freeze({ draft: "草稿", pending_approval: "待審批", active: "啟用", suspended: "已暫停", blocked: "已封鎖", archived: "已封存" });
const STATUS_COLOR = Object.freeze({ draft: "grey", pending_approval: "warning", active: "positive", suspended: "grey-7", blocked: "negative", archived: "warning" });
const statusOptions = [{ value: null, label: "全部" }, ...Object.entries(STATUS_LABEL).map(([value, label]) => ({ value, label }))];
const route = useRoute();
const router = useRouter();
const session = useSessionStore();
const canManage = computed(() => can(session, { permissions: ["customer.mgmt"] }));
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
const table = ref(null);
const tableKey = ref(0);
const exporting = ref(false);
const columns = [
  { name: "code", label: "客戶代碼", field: "code", align: "left", sortable: true },
  { name: "legalName", label: "法定名稱", field: "legalName", align: "left", sortable: true },
  { name: "displayName", label: "顯示名稱", field: "displayName", align: "left" },
  { name: "defaultCurrencyCode", label: "貨幣", field: "defaultCurrencyCode", align: "left" },
  { name: "status", label: "狀態", field: "status", align: "left", sortable: true },
  { name: "updatedAt", label: "更新時間", field: "updatedAt", align: "left", sortable: true },
  { name: "actions", label: "", field: "id", align: "right" }
];

async function fetchCustomers(request) {
  currentRequest.value = request;
  const { page, rowsPerPage, sortBy, descending } = request;
  const status = statusFilter.value;
  void router.replace({ query: { page, pageSize: rowsPerPage, sortBy, descending: String(descending), q: searchText.value || undefined, status: status || undefined } });
  const result = await customerService.list({ ...request, status });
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
        sortBy: currentRequest.value.sortBy, sortDirection: currentRequest.value.descending ? "desc" : "asc"
      }
    });
    downloadBlob((await customerImportService.downloadExport(result.id)).blob, `customers-export-${result.id}.csv`);
    notifySuccess(`已匯出 ${result.totalCount} 筆客戶資料`);
  } catch (error) { notifyError(error.message || "匯出失敗"); }
  finally { exporting.value = false; }
}
watch(statusFilter, () => table.value?.reload());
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
      <DataTable :key="tableKey" ref="table" :fetch="fetchCustomers" :columns="columns" :filter="searchText" :initial-pagination="initialPagination" sticky-actions>
        <template #body-cell-legalName="{ value }"><EllipsisCell :text="value" max-width="240px" /></template>
        <template #body-cell-displayName="{ value }"><EllipsisCell :text="value || '—'" max-width="180px" /></template>
        <template #body-cell-status="{ value }"><q-td class="text-left"><q-badge :color="STATUS_COLOR[value]" :label="STATUS_LABEL[value] ?? value" /></q-td></template>
        <template #body-cell-updatedAt="{ value }"><q-td class="text-left">{{ formatDate(value) }}</q-td></template>
        <template #body-cell-actions="{ row }"><q-td class="text-right"><q-btn flat dense icon="visibility" :aria-label="`查看 ${row.code} 詳情`" :to="`/customers/${row.id}`" /></q-td></template>
      </DataTable>
    </div>
  </div>
</template>
