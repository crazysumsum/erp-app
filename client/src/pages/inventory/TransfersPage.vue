<script>
export const page = { name: "inventory-transfers", path: "/inventory/transfers", title: "調撥管理",
  requires: { permissions: ["inventory.view"] }, menu: { group: "inventory", icon: "local_shipping", order: 50 } };
</script>
<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, useId, watch } from "vue";
import { onBeforeRouteLeave, useRoute, useRouter } from "vue-router";
import appConfig from "@config/app.js";
import { can } from "@/framework/authorization/can.js";
import PageHeader from "@/framework/layout/PageHeader.vue";
import DataTable from "@/framework/ui/DataTable.vue";
import { dayStartMs, dayEndMs } from "@/framework/time/businessDay.js";
import InventoryReportDownload from "@/components/inventory/InventoryReportDownload.vue";
import EllipsisCell from "@/framework/ui/EllipsisCell.vue";
import { promptReason } from "@/framework/ui/confirm.js";
import TransferEditor from "@/components/inventory/TransferEditor.vue";
import TransferReceive from "@/components/inventory/TransferReceive.vue";
import { useInventoryDialogFocus } from "@/components/inventory/useInventoryDialogFocus.js";
import { stockStatusLabel } from "@/components/inventory/stockStatusLabel.js";
import inventory from "@/services/inventory.js";
import { useSessionStore } from "@/stores/session.js";
const route = useRoute(), router = useRouter(), session = useSessionStore();
const canOperate = computed(() => can(session, { permissions: ["inventory.view", "inventory.operation"] }));
const positive = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
const statusLabels = { ALL: "全部狀態", DRAFT: "草稿", IN_TRANSIT: "在途", RECEIVED: "已收貨", CANCELLED: "已取消" };
const statusOptions = Object.entries(statusLabels).map(([value, label]) => ({ label, value }));
const text = value => typeof value === "string" ? value : "";
const number = ref(text(route.query.number)), status = ref(Object.hasOwn(statusLabels, route.query.status) ? route.query.status : "ALL");
const numberDraft = ref(number.value);
const createdFrom = ref(typeof route.query.createdFrom === "string" ? route.query.createdFrom : "");
const createdTo = ref(typeof route.query.createdTo === "string" ? route.query.createdTo : "");
const report = ref(null);
let listController;
const sourceWarehouseId = ref(positive(route.query.sourceWarehouseId)), destinationWarehouseId = ref(positive(route.query.destinationWarehouseId));
const selectedId = ref(positive(route.query.id)), selected = ref(null), detailLoading = ref(false), detailError = ref("");
const table = ref(null), editor = ref(null), receiver = ref(null), mode = ref(""), busy = ref(false), operationError = ref("");
const receiveHeadingId = useId();
const historyHeadingId = useId();
const skuWarningId = useId();
function skuWarning(line) {
  if (line.currentSkuStatus == null || line.currentItemStatus == null) return "此 SKU 資料不可用";
  if (line.currentSkuStatus === "active" && line.currentItemStatus !== "archived") return "";
  if (selected.value.status === "DRAFT") return "此 SKU 已停用：請移除此行，或取消整張單據。";
  if (selected.value.status === "IN_TRANSIT") return "此 SKU 已停用，系統不會為此行收貨：請聯絡貨品主管暫時重新啟用後再收貨。";
  return "此 SKU 已停用";
}
const blockedLines = computed(() => selected.value?.lines.filter(skuWarning).length ?? 0);
const historyTime = new Intl.DateTimeFormat("zh-HK", { timeZone: "Asia/Hong_Kong", dateStyle: "short", timeStyle: "medium" });
const transferHistory = computed(() => {
  const detail = selected.value;
  if (!detail) return [];
  return [
    { label: "建立草稿", actor: detail.createdByLabel, time: detail.createdAt },
    { label: "出庫", actor: detail.dispatchedByLabel, time: detail.dispatchedAt },
    { label: "收貨", actor: detail.receivedByLabel, time: detail.receivedAt },
    { label: "取消草稿", actor: detail.cancelledByLabel, time: detail.cancelledAt }
  ].filter(stage => stage.time != null);
});
const receiveTrigger = ref(null), detailHeading = ref(null);
const wrapReceiveTab = useInventoryDialogFocus(() => mode.value === "receive");
const summaries = ref([]), summaryLoading = ref(false), commandId = ref("");
const warehouses = ref([]), warehousePage = ref(0), warehouseTotal = ref(0), warehouseLoading = ref(false), warehouseError = ref("");
const binCodes = ref(new Map());
const pagination = { page: positive(route.query.page) ?? 1, rowsPerPage: appConfig.defaultPageSize, rowsNumber: 0,
  sortBy: ["number", "status", "createdAt", "updatedAt"].includes(route.query.sortBy) ? route.query.sortBy : "updatedAt", descending: route.query.descending !== "false" };
const current = ref({ ...pagination });
let detailGeneration = 0, summaryGeneration = 0;
let binLookupController;
const columns = [
  { name: "number", label: "單號", field: "number", sortable: true, align: "left" },
  { name: "status", label: "狀態", field: "status", sortable: true, align: "left", format: value => statusLabels[value] ?? value },
  { name: "source", label: "來源倉庫", field: "sourceWarehouseId", align: "left" },
  { name: "destination", label: "目的倉庫", field: "destinationWarehouseId", align: "left" },
  { name: "transit", label: "在途數量", field: "inTransitQuantity", align: "right" },
  { name: "actions", label: "詳情", field: "id", align: "right" }
];
const warehouseName = id => warehouses.value.find(row => row.id === id)?.code || `倉庫 #${id}`;
const binKey = (warehouseId, binId) => `${warehouseId}:${binId}`;
const binCode = (warehouseId, binId) => binCodes.value.get(binKey(warehouseId, binId)) ?? "—";
async function loadBinCodes(detail) {
  binLookupController = new AbortController();
  const { signal } = binLookupController;
  const warehousesToRead = [
    [detail.sourceWarehouseId, new Set(detail.lines.map(line => line.sourceBinId))],
    [detail.destinationWarehouseId, new Set(detail.lines.map(line => line.destinationBinId).filter(Boolean))]
  ];
  await Promise.all(warehousesToRead.map(async ([warehouseId, missing]) => {
    const rowsPerPage = 100;
    try {
      for (let page = 1; missing.size && !signal.aborted; page++) {
        const { rows, rowsNumber } = await inventory.listBins(warehouseId, { page, rowsPerPage, status: "ALL", signal });
        if (signal.aborted) return;
        for (const bin of rows) {
          if (missing.delete(bin.id)) binCodes.value.set(binKey(warehouseId, bin.id), bin.code);
        }
        if (!rows.length || page * rowsPerPage >= rowsNumber) return;
      }
    } catch {
      // Keep the rest of the transfer detail usable when the bin list cannot be read.
    }
  }));
}
function syncUrl() {
  router.replace({ query: { number: number.value || undefined, status: status.value === "ALL" ? undefined : status.value,
    sourceWarehouseId: sourceWarehouseId.value || undefined, destinationWarehouseId: destinationWarehouseId.value || undefined,
    createdFrom: createdFrom.value || undefined, createdTo: createdTo.value || undefined,
    page: current.value.page, sortBy: current.value.sortBy, descending: String(current.value.descending), id: selectedId.value || undefined } });
}
async function fetchTransfers(request) {
  current.value = request; syncUrl();
  listController?.abort();
  listController = new AbortController();
  const { signal } = listController;
  report.value = null;
  const from = dayStartMs(createdFrom.value), to = dayEndMs(createdTo.value);
  if ((createdFrom.value && from == null) || (createdTo.value && to == null) || from > to) {
    throw new Error("請輸入有效的建立日期範圍，開始日期不能晚於結束日期。");
  }
  const filters = { status: status.value, sourceWarehouseId: sourceWarehouseId.value,
    destinationWarehouseId: destinationWarehouseId.value, createdFrom: from, createdTo: to,
    sortBy: request.sortBy, descending: request.descending };
  const filter = number.value || undefined;
  const result = await inventory.listTransfers({ ...request, ...filters, filter, signal });
  if (!signal.aborted) report.value = { ...filters, number: filter };
  return result;
}
async function loadDetail(id = selectedId.value) {
  const generation = ++detailGeneration;
  binLookupController?.abort();
  binCodes.value.clear();
  selectedId.value = id; selected.value = null; detailLoading.value = true; detailError.value = ""; syncUrl();
  try {
    const detail = await inventory.getTransfer(id);
    if (generation === detailGeneration) {
      selected.value = detail;
      void loadBinCodes(detail);
    }
  }
  catch (cause) { if (generation === detailGeneration) detailError.value = cause.message || "無法載入調撥，請重試。"; }
  finally { if (generation === detailGeneration) detailLoading.value = false; }
}
async function loadWarehouses() {
  if (warehouseLoading.value) return;
  warehouseLoading.value = true; warehouseError.value = "";
  try { const response = await inventory.listWarehouses({ page: warehousePage.value + 1, rowsPerPage: 100 });
    warehouses.value.push(...response.rows); warehousePage.value++; warehouseTotal.value = response.rowsNumber; }
  catch (cause) { warehouseError.value = cause.message || "無法載入倉庫，請重試。"; }
  finally { warehouseLoading.value = false; }
}
function canLeave() { return !busy.value && (mode.value !== "edit" || editor.value?.canDiscard()) && (mode.value !== "receive" || receiver.value?.canDiscard()); }
function newDraft() {
  binLookupController?.abort();
  detailGeneration++; selectedId.value = null; selected.value = null; detailLoading.value = false;
  detailError.value = ""; operationError.value = ""; syncUrl(); mode.value = "edit";
}
function closeDialog() { if (canLeave()) { mode.value = ""; summaryGeneration++; } }
onBeforeRouteLeave(canLeave);
function openReceive(event) {
  receiveTrigger.value = event.currentTarget;
  mode.value = "receive";
}
function restoreReceiveFocus() {
  const trigger = receiveTrigger.value;
  if (!trigger) return;
  receiveTrigger.value = null;
  (trigger.isConnected ? trigger : detailHeading.value)?.focus();
}
async function saved(result) {
  const receiving = mode.value === "receive";
  mode.value = ""; operationError.value = ""; await loadDetail(result.id); await table.value?.reload();
  if (receiving && !receiveTrigger.value && document.activeElement === document.body) {
    await nextTick();
    detailHeading.value?.focus();
  }
}
async function prepareDispatch() {
  mode.value = "dispatch"; commandId.value = crypto.randomUUID(); await loadSummaries();
}
async function loadSummaries() {
  const generation = ++summaryGeneration;
  summaryLoading.value = true; summaries.value = []; operationError.value = "";
  try { const rows = await Promise.all([...new Set(selected.value.lines.map(line => line.skuId))].map(async skuId => ({
    skuId, code: selected.value.lines.find(line => line.skuId === skuId).skuCode,
    quantity: selected.value.lines.filter(line => line.skuId === skuId).reduce((sum, line) => sum + line.quantity, 0),
    ...await inventory.getStockSummary({ skuId, warehouseId: selected.value.sourceWarehouseId }) })));
    if (generation === summaryGeneration) summaries.value = rows;
  } catch (cause) { if (generation === summaryGeneration) operationError.value = cause.message || "無法載入 Reservation 保障摘要，請重試。"; }
  finally { if (generation === summaryGeneration) summaryLoading.value = false; }
}
async function change(action, reason) {
  if (!canOperate.value || busy.value || (action === "dispatch" && (summaryLoading.value || operationError.value || !summaries.value.length))) return;
  busy.value = true; operationError.value = "";
  try { const result = await inventory[`${action}Transfer`](selected.value.id, { version: selected.value.version, idempotencyKey: commandId.value,
    source: { module: "INVENTORY", documentType: "TRANSFER", documentId: String(selected.value.id), lineId: "", eventId: commandId.value },
    ...(action === "cancel" ? { reason } : {}) }); await saved(result); }
  catch (cause) { operationError.value = `${cause.message || '操作失敗'}。未自動重送；請重載詳情核對版本與庫存。`; }
  finally { busy.value = false; }
}
async function cancelDraft() {
  const reason = await promptReason({ title: "取消草稿", message: "取消整張草稿，不扣庫存。請輸入原因。" });
  if (reason !== null) { commandId.value = crypto.randomUUID(); await change("cancel", reason); }
}
watch([status, sourceWarehouseId, destinationWarehouseId, createdFrom, createdTo], () => table.value?.reload({ resetPage: true }));
onMounted(() => { loadWarehouses(); if (selectedId.value) loadDetail(); });
onUnmounted(() => { listController?.abort(); detailGeneration++; binLookupController?.abort(); });
</script>

<template>
  <div>
    <PageHeader subtitle="整張調撥：草稿 → 在途 → 收貨；不支援部分過帳。" />
    <div class="q-px-md q-pb-md row q-col-gutter-sm items-start">
      <q-input class="col-12 col-sm-4" v-model="number" outlined dense debounce="300" label="搜尋調撥單號" clearable
        @input.capture="numberDraft = $event.target.value" @clear="numberDraft = ''" />
      <q-select class="col-12 col-sm-2" v-model="status" outlined dense emit-value map-options :options="statusOptions" label="調撥狀態" />
      <q-select v-for="field in ['source', 'destination']" :key="field" class="col-12 col-sm-3" outlined dense clearable
        :model-value="field === 'source' ? sourceWarehouseId : destinationWarehouseId" :options="warehouses" option-value="id" option-label="code" emit-value map-options
        :label="field === 'source' ? '來源倉庫篩選' : '目的倉庫篩選'" :loading="warehouseLoading"
        @update:model-value="field === 'source' ? sourceWarehouseId = $event : destinationWarehouseId = $event" />
      <q-input class="col-6 col-sm-3" type="date" dense outlined v-model="createdFrom" label="建立日期從" />
      <q-input class="col-6 col-sm-3" type="date" dense outlined v-model="createdTo" label="建立日期至" />
      <InventoryReportDownload v-if="report && numberDraft === (number || '') && can(session, page.requires)"
        :key="session.user.id" label="匯出調撥 CSV" filename="inventory-transfers.csv"
        :load="signal => inventory.exportTransfers({ ...report, signal })" />
      <div class="col-12"><q-btn v-if="canOperate" color="primary" label="新增調撥" @click="newDraft" />
        <q-btn v-if="warehouseError || warehouses.length < warehouseTotal" flat label="載入篩選倉庫" @click="loadWarehouses" /></div>
      <q-banner v-if="warehouseError" role="alert" class="bg-negative text-white">{{ warehouseError }}</q-banner>
    </div>
    <section class="q-px-md q-pb-md" aria-label="調撥清單">
      <DataTable ref="table" :fetch="fetchTransfers" :columns="columns" :filter="number" :initial-pagination="pagination" row-key="id" sticky-actions>
        <template #body-cell-number="{ value }"><EllipsisCell :text="value" /></template>
        <template #body-cell-source="{ value }"><q-td>{{ warehouseName(value) }}</q-td></template>
        <template #body-cell-destination="{ value }"><q-td>{{ warehouseName(value) }}</q-td></template>
        <template #body-cell-actions="{ row }"><q-td class="text-right"><q-btn flat round icon="chevron_right" :aria-label="`查看調撥 ${row.number}`" @click="loadDetail(row.id)" /></q-td></template>
      </DataTable>
    </section>
    <section v-if="selectedId" class="q-px-md q-pb-md" aria-label="調撥詳情" :aria-busy="detailLoading">
      <q-btn flat label="關閉詳情" @click="selectedId = null; selected = null; detailGeneration++; binLookupController?.abort(); syncUrl()" />
      <div v-if="detailLoading" role="status">正在載入調撥詳情…</div>
      <q-banner v-if="detailError || operationError" role="alert" class="bg-negative text-white q-mb-sm">{{ detailError || operationError }}</q-banner>
      <q-btn v-if="!detailLoading" flat label="重載詳情" @click="operationError = ''; loadDetail()" />
      <template v-if="selected">
        <h2 ref="detailHeading" tabindex="-1" class="text-h6">{{ selected.number }} · {{ statusLabels[selected.status] }}</h2>
        <q-banner v-if="blockedLines" role="alert" class="bg-warning text-black q-mb-sm">本單有 {{ blockedLines }} 行 SKU 已停用，詳見下方標示。</q-banner>
        <p>{{ warehouseName(selected.sourceWarehouseId) }} → {{ warehouseName(selected.destinationWarehouseId) }} · 在途 {{ selected.inTransitQuantity }}</p>
        <h3 :id="historyHeadingId" class="text-subtitle1 q-mb-xs">調撥歷程（香港時間）</h3>
        <ol :aria-labelledby="historyHeadingId" class="transfer-history q-my-sm">
          <li v-for="stage in transferHistory" :key="stage.label">
            {{ stage.label }} · 操作者 {{ stage.actor ?? '—' }} · {{ historyTime.format(stage.time) }}
          </li>
        </ol>
        <q-banner v-if="selected.status === 'IN_TRANSIT'" role="status" class="bg-warning q-mb-md">來源已扣、目的未入；在途不可修改／取消。</q-banner>
        <div v-if="canOperate" class="row q-gutter-sm q-mb-md">
          <template v-if="selected.status === 'DRAFT'">
            <q-btn outline label="編輯草稿" @click="mode = 'edit'" /><q-btn outline label="取消草稿" @click="cancelDraft" :disable="busy" />
            <q-btn color="primary" label="準備整張出庫" @click="prepareDispatch" :disable="busy || !!blockedLines"
              :aria-describedby="blockedLines ? skuWarningId : undefined" />
          </template>
          <q-btn v-if="selected.status === 'IN_TRANSIT'" color="primary" label="準備整張收貨" @click="openReceive"
            :disable="!!blockedLines" :aria-describedby="blockedLines ? skuWarningId : undefined" />
          <span v-if="blockedLines && ['DRAFT', 'IN_TRANSIT'].includes(selected.status)" :id="skuWarningId" class="self-center">
            有 SKU 已停用或資料不可用，無法整張{{ selected.status === 'DRAFT' ? '出庫' : '收貨' }}。
          </span>
        </div>
        <q-list bordered separator><q-item v-for="line in selected.lines" :key="line.id"
          :aria-describedby="skuWarning(line) ? `${skuWarningId}-${line.id}` : undefined"><q-item-section>
          <q-item-label>{{ line.skuCode }} · {{ line.lotNumber || '無批號' }} · {{ line.expiryDate || '無效期' }}</q-item-label>
          <q-item-label v-if="skuWarning(line)" :id="`${skuWarningId}-${line.id}`" class="bg-warning text-black q-pa-xs">{{ skuWarning(line) }}</q-item-label>
          <q-item-label>來源庫位 {{ binCode(selected.sourceWarehouseId, line.sourceBinId) }} →
            {{ line.destinationBinId ? `目的庫位 ${binCode(selected.destinationWarehouseId, line.destinationBinId)}` : '目的未入' }} ·
            {{ stockStatusLabel(line.dispatchStockStatus) }} → {{ stockStatusLabel(line.receiveStockStatus) || '未收貨' }}</q-item-label>
          <q-item-label>數量 {{ line.quantity }} · 在途 {{ line.inTransitQuantity }}</q-item-label>
        </q-item-section></q-item></q-list>
        <p v-if="selected.reason">原因：{{ selected.reason }}</p>
        <h3 class="text-subtitle1">異動追溯</h3><div v-if="!selected.movements.length" role="status">尚無庫存異動。</div>
        <q-list v-else bordered><q-item v-for="movement in selected.movements" :key="movement.movementId" clickable :to="{ path: '/inventory/movements', query: { movementId: movement.movementId } }">
          <q-item-section>異動 {{ movement.movementId }} · {{ movement.direction === 'IN' ? '入' : '出' }} {{ movement.quantity }} · {{ stockStatusLabel(movement.stockStatus) }}</q-item-section>
        </q-item></q-list>
      </template>
    </section>
    <q-dialog :model-value="!!mode" persistent
      :aria-labelledby="mode === 'receive' ? receiveHeadingId : undefined" :no-refocus="!!receiveTrigger"
      @keydown.tab="wrapReceiveTab" @hide="restoreReceiveFocus" @update:model-value="closeDialog">
      <q-card class="transfer-dialog">
        <TransferEditor v-if="mode === 'edit'" ref="editor" :detail="selected" @saved="saved" @close="mode = ''" />
        <TransferReceive v-if="mode === 'receive' && selected" ref="receiver" :detail="selected" :heading-id="receiveHeadingId" @saved="saved" @close="mode = ''" />
        <q-card-section v-if="mode === 'dispatch'">
          <h2 class="text-h6">整張出庫 {{ selected.number }}</h2>
          <p>調撥出庫後，庫存仍須足以保障已預留數量。整張過帳，不支援部分；提交時後端重新檢查庫存及鎖定。</p>
          <div v-if="summaryLoading" role="status">正在載入來源保障摘要…</div>
          <q-banner v-if="operationError" role="alert" class="bg-negative text-white">{{ operationError }}</q-banner>
          <p v-for="row in summaries" :key="row.skuId">{{ row.code }}：來源 {{ row.eligibleOnHand }} · 本單 {{ row.quantity }} · 已預留 {{ row.reserved }} · 可承諾數量 {{ row.atp }}</p>
          <q-btn v-if="operationError" flat label="重試摘要" @click="loadSummaries" />
          <div class="row justify-end q-gutter-sm"><q-btn flat label="返回詳情" :disable="busy" @click="closeDialog" />
            <q-btn color="primary" label="確認整張出庫" :loading="busy" :disable="summaryLoading || !!operationError || !summaries.length || busy" @click="change('dispatch')" /></div>
        </q-card-section>
      </q-card>
    </q-dialog>
  </div>
</template>
<style scoped>
.transfer-history { overflow-wrap: anywhere; }
.transfer-dialog { width: 840px; max-width: 100%; }
</style>
