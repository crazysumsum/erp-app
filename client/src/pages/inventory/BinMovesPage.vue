<script>
export const page = {
  name: "inventory-bin-moves",
  path: "/inventory/bin-moves",
  title: "庫位移動",
  requires: { permissions: ["inventory.view", "inventory.operation"] },
  menu: { group: "inventory", icon: "swap_horiz", order: 25 }
};
</script>

<script setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import PageHeader from "@/framework/layout/PageHeader.vue";
import ReferencePicker from "@/framework/ui/ReferencePicker.vue";
import { stockStatusLabel } from "@/components/inventory/stockStatusLabel.js";
import { stocktakeBinLockMessage } from "@/components/inventory/stocktakeBinLockMessage.js";
import { can } from "@/framework/authorization/can.js";
import { ERROR_CODE_MESSAGES } from "@/framework/http/errorMessages.js";
import inventory from "@/services/inventory.js";
import { useSessionStore } from "@/stores/session.js";

const session = useSessionStore();
const actor = computed(() => session.user?.id);
const allowed = computed(() => Boolean(actor.value) && can(session, page.requires));
const warehouse = ref(null), lines = ref([]), reason = ref("");
const preview = ref(null), receipt = ref(null), pending = ref(null);
const error = ref(""), storageError = ref(false), busy = ref(false), retryAvailable = ref(false);
const feedback = ref(null), confirmation = ref(null);
let nextLine = 0, request;

const positive = value => Number.isSafeInteger(value) && value > 0;
const validVersion = value => positive(value) && value <= 4_294_967_295;
const validReason = value => typeof value === "string" && !/\p{Cc}/u.test(value) && new TextEncoder().encode(value).length <= 500;
const storageKey = id => `inventory-bin-move:v1:${id}`;
const uuid = value => typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);

function addLine() { lines.value.push({ id: ++nextLine, source: null, destination: null, quantity: "" }); }
function selectWarehouse(value) {
  warehouse.value = value;
  lines.value = [];
  addLine();
}
function reset() {
  selectWarehouse(null);
  reason.value = "";
  error.value = "";
  preview.value = null;
  receipt.value = null;
}
watch([actor, allowed], () => {
  request?.abort();
  request = null;
  busy.value = false;
  reset();
  pending.value = null;
  retryAvailable.value = false;
  storageError.value = false;
  if (!allowed.value) return;
  try {
    const saved = sessionStorage.getItem(storageKey(actor.value));
    if (!saved) return;
    const { documentId, eventId, body } = JSON.parse(saved);
    if (!uuid(documentId) || !uuid(eventId) || (body !== undefined && !validStoredBody(body))) {
      throw new Error("Invalid source reference");
    }
    pending.value = { source: makeSource(documentId, eventId), body };
  } catch {
    storageError.value = true;
    error.value = "無法讀取原操作識別，請聯絡管理員核對。";
  }
}, { immediate: true, flush: "sync" });
onBeforeUnmount(() => request?.abort());

function makeSource(documentId, eventId) {
  return { module: "INVENTORY", documentType: "BIN_MOVE", documentId, lineId: "", eventId };
}
function validStoredBody(body) {
  return body && positive(body.warehouseId) && Array.isArray(body.lines) && body.lines.length >= 1 && body.lines.length <= 100 &&
    Object.keys(body).every(key => ["warehouseId", "reason", "lines"].includes(key)) &&
    (!Object.hasOwn(body, "reason") || validReason(body.reason)) &&
    body.lines.every(line => line && Object.keys(line).length === 5 && positive(line.sourceBalanceId) &&
      positive(line.destinationBinId) && positive(line.quantity) && validVersion(line.expectedSourceVersion) &&
      (line.expectedDestinationVersion === null || validVersion(line.expectedDestinationVersion)));
}
function saveReference(source, body) {
  sessionStorage.setItem(storageKey(actor.value), JSON.stringify({ documentId: source.documentId, eventId: source.eventId, body }));
  pending.value = { source, body };
}
function clearReference() {
  try {
    sessionStorage.removeItem(storageKey(actor.value));
    pending.value = null;
    retryAvailable.value = false;
  } catch {
    storageError.value = true;
    showError("結果已收到，但無法清除本頁的操作識別。請聯絡管理員核對。");
  }
}
function showError(message) {
  error.value = message;
  nextTick(() => feedback.value?.focus());
}
async function run(action, onError) {
  if (busy.value || !allowed.value) return;
  const own = new AbortController();
  const current = () => !own.signal.aborted && allowed.value && request === own;
  request = own;
  busy.value = true;
  error.value = "";
  try { await action(own.signal, current); }
  catch (cause) { if (current()) onError(cause); }
  finally { if (request === own) { request = null; busy.value = false; } }
}

async function searchWarehouses(filter, signal) {
  const { rows } = await inventory.listWarehouses({ filter, signal, status: "ACTIVE", rowsPerPage: 30 });
  return rows.map(row => ({ ...row, id: row.warehouseId ?? row.id }));
}
async function searchSources(filter, signal) {
  const { rows } = await inventory.listStocks({ filter, signal, warehouseId: warehouse.value.id, availability: "IN_STOCK", rowsPerPage: 50 });
  return rows.filter(row => row.bucketFree > 0).map(row => ({ ...row, id: row.balanceId }));
}
async function searchBins(line, filter, signal) {
  const { rows } = await inventory.listBins(warehouse.value.id, { filter, signal, status: "ACTIVE", rowsPerPage: 50 });
  return rows.map(row => ({ ...row, id: row.binId ?? row.id })).filter(row => row.id !== line.source?.bin.binId);
}
const displayBucket = row => [row.sku.code, row.bin.code, row.lot?.number, stockStatusLabel(row.stockStatus)].filter(Boolean).join(" · ");
function selectSource(line, row) {
  line.source = row;
  line.destination = null;
}
const sameLot = (row, from) => (row.lot?.lotId ?? null) === (from.lot?.lotId ?? null);

async function destinationVersion(from, binId, signal) {
  const ids = new Set();
  let total, match;
  for (let pageNumber = 1; ; pageNumber++) {
    const { rows, rowsNumber } = await inventory.listStocks({
      warehouseId: from.warehouse.warehouseId, binId, skuId: from.sku.skuId,
      status: from.stockStatus, availability: "ALL", sortBy: "lot", page: pageNumber, rowsPerPage: 100, signal
    });
    if (!Array.isArray(rows) || !Number.isSafeInteger(rowsNumber) || rowsNumber < 0 ||
        (total !== undefined && total !== rowsNumber) || rows.length !== Math.min(100, rowsNumber - ids.size)) {
      throw new Error("目的庫存資料不完整，請重新核對。");
    }
    total = rowsNumber;
    for (const row of rows) {
      if (!positive(row.balanceId) || ids.has(row.balanceId) || row.warehouse.warehouseId !== from.warehouse.warehouseId ||
          row.bin.binId !== binId || row.sku.skuId !== from.sku.skuId || row.stockStatus !== from.stockStatus) {
        throw new Error("目的庫存資料已變更，請重新核對。");
      }
      ids.add(row.balanceId);
      if (sameLot(row, from)) {
        if (match || !positive(row.version)) throw new Error("目的庫存版本無法確認。");
        match = row;
      }
    }
    if (ids.size === total) return match?.version ?? null;
  }
}
function validateDraft() {
  if (!warehouse.value) throw new Error("請選擇倉庫。");
  const cleanReason = reason.value.trim();
  if (!validReason(cleanReason)) {
    throw new Error("原因最多 500 bytes，請移除換行或控制字元。");
  }
  const totals = new Map();
  for (const [index, line] of lines.value.entries()) {
    const from = line.source, to = line.destination, quantity = Number(line.quantity);
    if (!from || !to || from.warehouse.warehouseId !== warehouse.value.id || to.id === from.bin.binId) {
      throw new Error(`第 ${index + 1} 行：請選擇同倉且不同的來源與目的庫位。`);
    }
    if (!/^[1-9][0-9]*$/u.test(line.quantity) || !positive(quantity)) {
      throw new Error(`第 ${index + 1} 行：移動數量必須是正整數。`);
    }
    const total = (totals.get(from.balanceId) ?? 0) + quantity;
    if (!positive(total) || total > from.bucketFree) throw new Error(`第 ${index + 1} 行：移動總數超過來源可移數量。`);
    totals.set(from.balanceId, total);
  }
  return cleanReason;
}
const knownError = cause => typeof cause?.code === "string" && Object.hasOwn(ERROR_CODE_MESSAGES, cause.code)
  ? ERROR_CODE_MESSAGES[cause.code] : null;

function prepare() {
  return run(async (signal, current) => {
    const cleanReason = validateDraft();
    const reviewed = [], sources = new Map(), destinations = new Map();
    for (const line of lines.value) {
      const selected = line.source;
      let from = sources.get(selected.balanceId);
      if (!from) {
        from = await inventory.getStock(selected.balanceId, { signal });
        if (from.balanceId !== selected.balanceId || from.warehouse.warehouseId !== warehouse.value.id ||
            from.bin.binId !== selected.bin.binId || from.sku.skuId !== selected.sku.skuId ||
            from.stockStatus !== selected.stockStatus || !sameLot(from, selected) || !positive(from.version) ||
            from.version !== selected.version) {
          throw new Error("來源庫存已變更，請重新選取來源並核對數量。");
        }
        sources.set(from.balanceId, from);
      }
      const target = line.destination;
      const key = [target.id, from.sku.skuId, from.lot?.lotId ?? 0, from.stockStatus].join(":");
      if (!destinations.has(key)) destinations.set(key, await destinationVersion(from, target.id, signal));
      reviewed.push({ from, target, input: {
        sourceBalanceId: from.balanceId, destinationBinId: target.id, quantity: Number(line.quantity),
        expectedSourceVersion: from.version, expectedDestinationVersion: destinations.get(key)
      } });
    }
    if (!current()) return;
    preview.value = { warehouseId: warehouse.value.id, reason: cleanReason, rows: reviewed };
    await nextTick();
    confirmation.value?.focus();
  }, cause => showError(knownError(cause) ?? (cause?.name === "Error" ? cause.message : "無法讀取庫存，請重新核對。")));
}
const validReceipt = value => value?.status === "POSTED" && positive(value.operationId) &&
  uuid(value.movementGroupId) && positive(value.lineCount) && value.lineCount <= 100;
const rejectedCodes = new Set([
  "BIN_LOCKED_BY_STOCKTAKE", "VERSION_CONFLICT", "INSUFFICIENT_STOCK", "BIN_WAREHOUSE_MISMATCH",
  "WAREHOUSE_INVALID", "BIN_INVALID", "INVENTORY_RESOURCE_NOT_FOUND", "INVENTORY_INPUT_INVALID",
  "INVENTORY_QUANTITY_INVALID", "LOT_DATA_CONFLICT", "SKU_NOT_INVENTORY_TRACKED", "SERIAL_TRACKING_UNSUPPORTED",
  "PERMISSION_STALE", "CONCURRENT_OPERATION"
]);

async function postPending(signal, current, rows) {
  const { source, body } = pending.value;
  retryAvailable.value = false;
  const result = await inventory.postBinMove({ source, idempotencyKey: source.eventId, ...body }, { signal });
  if (!current()) return;
  if (!validReceipt(result) || result.lineCount !== body.lines.length) throw new Error("Unconfirmed receipt");
  receipt.value = { result, source, rows };
  preview.value = null;
  clearReference();
}
function showPostError(cause) {
  preview.value = null;
  if (!pending.value) {
    showError("無法保存操作識別，未送出庫位移動。");
  } else if (cause?.name === "ApiError" && cause.status >= 400 && cause.status < 500 && rejectedCodes.has(cause.code)) {
    const detail = stocktakeBinLockMessage(cause, cause) ?? knownError(cause) ?? "庫位移動已拒絕，請重新核對。";
    showError(detail);
    clearReference();
  } else {
    showError("庫位移動結果待確認。請查詢原操作結果。");
  }
}
function confirmMove() {
  if (!preview.value || pending.value || storageError.value) return;
  return run(async (signal, current) => {
    const prepared = preview.value;
    const source = makeSource(crypto.randomUUID(), crypto.randomUUID());
    saveReference(source, { warehouseId: prepared.warehouseId, ...(prepared.reason ? { reason: prepared.reason } : {}),
      lines: prepared.rows.map(row => row.input) });
    await postPending(signal, current, prepared.rows);
  }, showPostError);
}
function retryOriginal() {
  if (!retryAvailable.value || !pending.value?.body || storageError.value) return;
  return run((signal, current) => postPending(signal, current, []), showPostError);
}
function queryOriginal() {
  if (!pending.value) return;
  return run(async (signal, current) => {
    const { source, body } = pending.value;
    retryAvailable.value = false;
    const operation = await inventory.findOperationBySource(source, { signal });
    if (!current()) return;
    if (operation === null && body) {
      retryAvailable.value = true;
      showError("目前查不到原操作，可用原識別重送同一批明細。");
      return;
    }
    const result = operation?.resultSummary;
    if (operation?.resultType !== "MOVEMENT_GROUP" || !validReceipt(result) ||
        (body && result.lineCount !== body.lines.length) || result.operationId !== operation.operationId ||
        result.movementGroupId !== operation.resultId) {
      showError("目前無法確認原操作結果。請稍後再查詢，或提供操作識別給管理員。");
      return;
    }
    receipt.value = { result, source, rows: [] };
    clearReference();
  }, () => showError("原操作查詢未完成，請保留操作識別並稍後再查詢。"));
}

const stockLink = (row, binId) => ({ name: "inventory-stocks",
  query: { warehouseId: row.from.warehouse.warehouseId, skuId: row.from.sku.skuId, binId } });
const movementLink = source => ({ name: "inventory-movements", query: {
  movementType: "BIN_MOVE", sourceModule: source.module, sourceDocumentType: source.documentType, sourceDocumentId: source.documentId
} });
</script>

<template>
  <main v-if="allowed">
    <PageHeader subtitle="移動同一倉庫內的庫存。跨倉移動請使用調撥。" />
    <div class="q-px-md q-pb-md">
      <p v-if="error" ref="feedback" role="alert" tabindex="-1" class="text-negative">{{ error }}</p>
      <section v-if="receipt">
        <p role="status">已完成庫位移動，共 {{ receipt.result.lineCount }} 行。操作 #{{ receipt.result.operationId }}，異動群組 #{{ receipt.result.movementGroupId }}。</p>
        <ul v-if="receipt.rows.length">
          <li v-for="(row, index) in receipt.rows" :key="index">
            {{ row.from.sku.code }} ·
            <router-link :to="stockLink(row, row.from.bin.binId)">查看 {{ row.from.bin.code }} 庫存</router-link> ·
            <router-link :to="stockLink(row, row.target.id)">查看 {{ row.target.code }} 庫存</router-link>
          </li>
        </ul>
        <router-link :to="movementLink(receipt.source)">查看庫存異動</router-link>
        <div class="q-mt-md"><q-btn v-if="!storageError" outline color="primary" label="新增庫位移動" @click="reset" /></div>
      </section>
      <section v-else-if="pending">
        <p>操作識別：{{ pending.source.documentId }} / {{ pending.source.eventId }}</p>
        <div class="q-gutter-sm">
          <q-btn outline color="primary" label="查詢原操作結果" :disable="busy || storageError" @click="queryOriginal" />
          <q-btn v-if="retryAvailable" color="primary" label="以原識別重送" :disable="busy || storageError" @click="retryOriginal" />
        </div>
      </section>
      <section v-else-if="preview">
        <h2 ref="confirmation" tabindex="-1" class="text-subtitle1">確認整批庫位移動</h2>
        <ol>
          <li v-for="(row, index) in preview.rows" :key="index">
            {{ displayBucket(row.from) }} → {{ row.target.code }}：{{ row.input.quantity }} {{ row.from.baseUom.uomCode }}
            <span v-if="row.from.lot?.expiryDate"> · 效期 {{ row.from.lot.expiryDate }}</span>
          </li>
        </ol>
        <p v-if="preview.reason">原因：{{ preview.reason }}</p>
        <div class="q-gutter-sm">
          <q-btn outline label="返回修改" :disable="busy" @click="preview = null" />
          <q-btn color="primary" label="確認移動" :disable="busy" @click="confirmMove" />
        </div>
      </section>
      <form v-else-if="!storageError" novalidate @submit.prevent="prepare">
        <ReferencePicker label="倉庫" :model-value="warehouse" :search="searchWarehouses" :disable="busy" @update:model-value="selectWarehouse" />
        <template v-if="warehouse">
          <fieldset v-for="(line, index) in lines" :key="line.id" class="q-mt-md q-pa-sm">
            <legend>第 {{ index + 1 }} 行</legend>
            <div class="row q-col-gutter-sm">
              <div class="col-12 col-sm-5">
                <ReferencePicker label="來源庫存" :model-value="line.source" :search="searchSources" :option-label="displayBucket"
                  :disable="busy" @update:model-value="selectSource(line, $event)" />
              </div>
              <div class="col-12 col-sm-4">
                <ReferencePicker :key="line.source?.balanceId" v-model="line.destination" label="目的庫位"
                  :search="(filter, signal) => searchBins(line, filter, signal)" :disable="busy || !line.source" />
              </div>
              <div class="col-12 col-sm-3">
                <q-input v-model="line.quantity" label="移動數量" inputmode="numeric" dense outlined :disable="busy" />
              </div>
            </div>
            <div v-if="line.source" class="q-mt-sm">
              可移 {{ line.source.bucketFree }} <span>{{ line.source.baseUom.uomCode }}</span>
              <span v-if="line.source.lot?.expiryDate"> · 效期 {{ line.source.lot.expiryDate }}</span>
            </div>
            <q-btn v-if="lines.length > 1" flat label="移除此行" :disable="busy" @click="lines.splice(index, 1)" />
          </fieldset>
          <q-btn flat color="primary" label="新增明細" class="q-mt-sm" :disable="busy || lines.length >= 100" @click="addLine" />
          <q-input v-model="reason" label="原因（選填）" dense outlined :disable="busy" class="q-my-md" />
          <q-btn type="submit" color="primary" label="核對明細" :disable="busy" />
        </template>
      </form>
    </div>
  </main>
</template>
