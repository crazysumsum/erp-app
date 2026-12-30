<script>
export const page = {
  name: "inventory-reservations",
  path: "/inventory/reservations",
  title: "預留與分配",
  requires: { permissions: ["inventory.view"] },
  menu: { group: "inventory", icon: "assignment", order: 40 }
};
</script>

<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import appConfig from "@config/app.js";
import { can } from "@/framework/authorization/can.js";
import PageHeader from "@/framework/layout/PageHeader.vue";
import DataTable from "@/framework/ui/DataTable.vue";
import { notifyError, notifySuccess } from "@/framework/ui/notify.js";
import { dayStartMs, dayEndMs } from "@/framework/time/businessDay.js";
import InventoryReportDownload from "@/components/inventory/InventoryReportDownload.vue";
import InventoryReferenceFilter from "@/components/inventory/InventoryReferenceFilter.vue";
import AllocationPanel from "@/components/inventory/AllocationPanel.vue";
import inventoryService from "@/services/inventory.js";
import sales from "@/services/sales.js";
import { useSessionStore } from "@/stores/session.js";

const route = useRoute();
const router = useRouter();
const session = useSessionStore();
const canOperate = computed(() => can(session, { permissions: ["inventory.operation"] }));
const canFefoOverride = computed(() => can(session, { permissions: ["inventory.fefo.override"] }));
const canReadSales = computed(() => can(session, { permissions: ["sales.view"] }));
const inProgress = "ACTIVE,PARTIALLY_CONSUMED";
const positive = (value) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
const search = ref(typeof route.query.q === "string" ? route.query.q : "");
const status = ref(typeof route.query.status === "string" ? route.query.status : inProgress);
const warehouseId = ref(typeof route.query.warehouseId === "string" ? route.query.warehouseId : "");
const searchDraft = ref(search.value);
const createdFrom = ref(typeof route.query.createdFrom === "string" ? route.query.createdFrom : "");
const createdTo = ref(typeof route.query.createdTo === "string" ? route.query.createdTo : "");
const report = ref(null);
let listController;
const uncovered = ref(route.query.uncovered === "true");
const table = ref(null);
const selected = ref(null);
const detailLoading = ref(false);
const detailError = ref("");
const showAllocation = ref(false);
const allocationLocations = ref(new Map());
const salesNumbers = ref(new Map());
const pendingSalesNumbers = new Set();
const sourceController = new AbortController();
const pagination = { page: positive(route.query.page) ?? 1, rowsPerPage: appConfig.defaultPageSize,
  rowsNumber: 0, sortBy: ["skuCode", "createdAt", "updatedAt", "status"].includes(route.query.sortBy) ? route.query.sortBy : "updatedAt",
  descending: route.query.descending !== "false" };
const current = ref({ ...pagination });
const statuses = [
  { label: "進行中", value: inProgress },
  { label: "全部狀態", value: "ALL" }, { label: "有效", value: "ACTIVE" },
  { label: "部分耗用", value: "PARTIALLY_CONSUMED" }, { label: "已耗用", value: "CONSUMED" },
  { label: "已釋放", value: "RELEASED" }, { label: "已取消", value: "CANCELLED" }
];
const columns = [
  { name: "skuCode", label: "SKU", field: (row) => row.sku.code, align: "left", sortable: true },
  { name: "warehouse", label: "倉庫", field: (row) => row.warehouse.code, align: "left" },
  { name: "source", label: "來源單據", field: "source", align: "left" },
  { name: "status", label: "狀態", field: "status", align: "left", sortable: true },
  { name: "original", label: "原始", field: "originalQuantity", align: "right" },
  { name: "outstanding", label: "未完成", field: "outstandingQuantity", align: "right" },
  { name: "uncovered", label: "未覆蓋", field: (row) => row.availability.uncoveredReserved, align: "right" },
  { name: "actions", label: "操作", field: "id", align: "right" }
];
const sourceText = (source) => `${source.module} / ${source.documentType} / ${source.documentId}` +
  ` / 行 ${source.lineId || '—'} / 事件 ${source.eventId}`;
const salesOrderId = (source) => source.module === "SALES" && source.documentType === "SALES_ORDER" &&
  /^[1-9]\d*$/u.test(source.documentId) ? positive(source.documentId) : null;
const sourceNumber = (source) => canReadSales.value ? salesNumbers.value.get(salesOrderId(source)) : undefined;

async function loadSourceNumber(id) {
  pendingSalesNumbers.add(id);
  try {
    const order = await sales.getOrder(id, { signal: sourceController.signal });
    if (!sourceController.signal.aborted && order.id === id && order.number) salesNumbers.value.set(id, order.number);
  } catch {
    // Keep reservations available if the related order cannot be read.
  } finally {
    pendingSalesNumbers.delete(id);
  }
}

function loadSourceNumbers(rows) {
  if (!canReadSales.value || sourceController.signal.aborted) return;
  for (const row of rows) {
    const id = salesOrderId(row.source);
    if (id && !salesNumbers.value.has(id) && !pendingSalesNumbers.has(id)) void loadSourceNumber(id);
  }
}

function syncUrl(pageNumber = 1) {
  router.replace({ query: { q: search.value || undefined, status: status.value === inProgress ? undefined : status.value,
    uncovered: uncovered.value ? "true" : undefined, page: pageNumber,
    warehouseId: warehouseId.value || undefined, createdFrom: createdFrom.value || undefined, createdTo: createdTo.value || undefined,
    sortBy: current.value.sortBy, descending: String(current.value.descending), id: selected.value?.id ?? undefined } });
}
async function fetchReservations(request) {
  current.value = request;
  syncUrl(request.page);
  listController?.abort();
  listController = new AbortController();
  const { signal } = listController;
  report.value = null;
  const from = dayStartMs(createdFrom.value), to = dayEndMs(createdTo.value);
  if ((createdFrom.value && from == null) || (createdTo.value && to == null) || from > to) {
    throw new Error("請輸入有效的建立日期範圍，開始日期不能晚於結束日期。");
  }
  if (warehouseId.value && !positive(warehouseId.value)) throw new Error("請選擇有效的倉庫。");
  const filters = { status: status.value, warehouseId: positive(warehouseId.value) ?? undefined,
    uncovered: uncovered.value || undefined, createdFrom: from, createdTo: to, sortBy: request.sortBy, descending: request.descending };
  const filter = search.value || undefined;
  const result = await inventoryService.listReservations({ ...request, ...filters, filter, signal });
  if (!signal.aborted) {
    report.value = { ...filters, q: filter };
    loadSourceNumbers(result.rows);
  }
  return result;
}
async function loadDetail(id) {
  detailLoading.value = true;
  detailError.value = "";
  try {
    selected.value = await inventoryService.getReservation(id);
    loadSourceNumbers([selected.value]);
    syncUrl(current.value.page);
  } catch (error) {
    detailError.value = error.message || "無法載入預留詳情";
  } finally {
    detailLoading.value = false;
  }
}
function closeDetail() {
  showAllocation.value = false;
  selected.value = null;
  syncUrl(current.value.page);
}
async function refreshAfterAllocation() {
  await loadDetail(selected.value.id);
  await table.value?.reload();
}
async function copySource() {
  try {
    await navigator.clipboard.writeText(sourceText(selected.value.source));
    notifySuccess("來源識別已複製");
  } catch {
    notifyError("無法複製來源識別，請手動選取文字");
  }
}
watch([status, uncovered, warehouseId, createdFrom, createdTo], () => table.value?.reload({ resetPage: true }));
watch(() => selected.value?.allocations, async (allocations, _, onCleanup) => {
  allocationLocations.value = new Map();
  if (!allocations?.length) return;
  const controller = new AbortController();
  const { signal } = controller;
  onCleanup(() => controller.abort());
  for (const balanceId of new Set(allocations.map((allocation) => allocation.balanceId))) {
    if (signal.aborted) break;
    try {
      const stock = await inventoryService.getStock(balanceId, { signal });
      if (!signal.aborted && stock.balanceId === balanceId) {
        allocationLocations.value.set(balanceId, { binCode: stock.bin?.code, lotNumber: stock.lot?.number });
      }
    } catch {
      // An unavailable stock detail leaves the allocation and its quantities visible.
    }
  }
});
onMounted(() => { if (positive(route.query.id)) loadDetail(positive(route.query.id)); });
onUnmounted(() => { sourceController.abort(); listController?.abort(); });
</script>

<template>
  <div>
    <PageHeader subtitle="查看來源預留、數量變化及實際分配。" />
    <div class="q-px-md q-pb-md row q-col-gutter-sm items-center">
      <q-input class="col-12 col-sm-5 col-md-3" v-model="search" dense outlined debounce="300" clearable label="搜尋 SKU 或來源識別"
        @input.capture="searchDraft = $event.target.value" @clear="searchDraft = ''" />
      <q-select class="col-12 col-sm-4 col-md-2" v-model="status" dense outlined emit-value map-options :options="statuses" label="狀態" />
      <InventoryReferenceFilter class="col-12 col-sm-3" kind="warehouse" label="倉庫" v-model="warehouseId" />
      <q-toggle class="col-12 col-sm-auto" v-model="uncovered" label="只看未覆蓋" />
      <q-input class="col-6 col-sm-3" type="date" dense outlined v-model="createdFrom" label="建立日期從" />
      <q-input class="col-6 col-sm-3" type="date" dense outlined v-model="createdTo" label="建立日期至" />
      <InventoryReportDownload v-if="report && searchDraft === (search || '') && can(session, page.requires)"
        :key="session.user.id" label="匯出預留 CSV" filename="inventory-reservations.csv"
        :load="signal => inventoryService.exportReservations({ ...report, signal })" />
    </div>
    <section class="q-px-md q-pb-md" aria-labelledby="reservations-heading">
      <h2 id="reservations-heading" class="text-h6 q-mt-none">庫存預留</h2>
      <DataTable ref="table" :fetch="fetchReservations" :columns="columns" :filter="search"
        :initial-pagination="pagination" row-key="id" sticky-actions>
        <template #body-cell-source="{ row }">
          <q-td><router-link v-if="sourceNumber(row.source)" :to="{ name: 'sales-order-detail', params: { id: salesOrderId(row.source) } }">{{ sourceNumber(row.source) }}</router-link>
            <span v-else>單號未提供</span></q-td>
        </template>
        <template #body-cell-status="{ value }"><q-td><q-badge :color="value === 'ACTIVE' ? 'positive' : 'grey-7'" :label="statuses.find((item) => item.value === value)?.label || value" /></q-td></template>
        <template #body-cell-uncovered="{ value }"><q-td class="text-right"><q-icon v-if="value" name="error" color="negative" class="q-mr-xs" /><span>{{ value ? `未覆蓋 ${value}` : '0' }}</span></q-td></template>
        <template #body-cell-actions="{ row }"><q-td class="text-right"><q-btn flat round dense icon="chevron_right" :aria-label="`查看預留 ${row.id} 詳情`" @click="loadDetail(row.id)" /></q-td></template>
      </DataTable>
    </section>

    <section v-if="selected || detailLoading || detailError" class="q-px-md q-pb-lg" aria-labelledby="reservation-detail-heading" :aria-busy="detailLoading">
      <q-separator class="q-mb-md" />
      <q-btn flat icon="arrow_back" label="關閉詳情" class="q-mb-sm" @click="closeDetail" />
      <q-banner v-if="detailError" role="alert" class="bg-negative text-white q-mb-md">{{ detailError }}
        <template #action><q-btn flat label="重試" @click="loadDetail(selected?.id || route.query.id)" /></template>
      </q-banner>
      <div v-if="detailLoading" role="status">正在載入預留詳情…</div>
      <template v-if="selected">
        <div class="row items-center q-gutter-sm q-mb-md">
          <h2 id="reservation-detail-heading" class="text-h6 q-ma-none">預留 {{ selected.id }} 詳情</h2>
          <q-space />
          <q-btn v-if="canOperate && selected.outstandingQuantity > 0" color="primary" unelevated icon="inventory_2" label="分配庫存" @click="showAllocation = true" />
        </div>
        <div class="text-body2 q-mb-sm">{{ selected.sku.code }} — {{ selected.sku.name }} · {{ selected.warehouse.code }} · {{ statuses.find((item) => item.value === selected.status)?.label || selected.status }}</div>
        <div class="row q-col-gutter-sm q-mb-md" aria-label="預留數量明細">
          <q-card v-for="item in [['原始', selected.originalQuantity], ['已耗用', selected.consumedQuantity], ['已釋放', selected.releasedQuantity], ['未完成', selected.outstandingQuantity]]"
            :key="item[0]" flat bordered class="col-6 col-sm-3"><q-card-section class="q-pa-sm"><span class="text-caption text-grey-8">{{ item[0] }}</span><div class="text-h6">{{ item[0] }} {{ item[1] }}</div></q-card-section></q-card>
        </div>
        <q-banner v-if="selected.availability.uncoveredReserved > 0" role="status" class="bg-warning text-dark q-mb-md">
          未覆蓋 {{ selected.availability.uncoveredReserved }}；請檢查可用庫存與到期批號，再決定補貨或調整來源單據。
        </q-banner>
        <div class="row items-center q-gutter-sm q-mb-md"><span>來源：<router-link v-if="sourceNumber(selected.source)"
          :to="{ name: 'sales-order-detail', params: { id: salesOrderId(selected.source) } }">{{ sourceNumber(selected.source) }}</router-link>
          <template v-else>單號未提供</template></span>
          <q-btn flat dense icon="content_copy" label="複製來源識別" @click="copySource" /></div>
        <h3 class="text-subtitle1 q-mb-sm">現有分配</h3>
        <div v-if="!selected.allocations.length" role="status" class="text-grey-7">尚無分配</div>
        <q-list v-else bordered separator><q-item v-for="(allocation, index) in selected.allocations" :key="allocation.id">
          <q-item-section>
            第 {{ index + 1 }} 筆分配 · {{ allocationLocations.get(allocation.balanceId)?.binCode || '庫位未能取得' }}
            · {{ allocation.lotId === null ? '無批號' : allocationLocations.get(allocation.balanceId)?.lotNumber || '批號未能取得' }}
            · {{ allocation.expiryDate || '無效期' }}
          </q-item-section>
          <q-item-section side>未完成 {{ allocation.outstandingQuantity }} · {{ statuses.find((item) => item.value === allocation.status)?.label || allocation.status }}</q-item-section>
        </q-item></q-list>
      </template>
    </section>
    <AllocationPanel v-if="selected" v-model="showAllocation" :reservation="selected" :can-fefo-override="canFefoOverride" @updated="refreshAfterAllocation" />
  </div>
</template>
