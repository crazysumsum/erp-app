<script>
export const page = { name: "purchase-order-detail", path: "/purchasing/purchase-orders/:id", title: "採購單詳情", requires: { permissions: ["purchasing.view"] } };
</script>
<script setup>
import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import appConfig from "@config/app.js";
import PageHeader from "@/framework/layout/PageHeader.vue";
import DataTable from "@/framework/ui/DataTable.vue";
import { formatMoney, formatQuantity } from "@/framework/ui/numberFormat.js";
import EllipsisCell from "@/framework/ui/EllipsisCell.vue";
import ApprovalSnapshotPanel from "@/components/purchasing/ApprovalSnapshotPanel.vue";
import PurchaseOrderLifecycleDialog from "@/components/purchasing/PurchaseOrderLifecycleDialog.vue";
import PurchaseOrderProgress from "@/components/purchasing/PurchaseOrderProgress.vue";
import PurchaseOrderReceipts from "@/components/purchasing/PurchaseOrderReceipts.vue";
import { addressText, masterStatusLabel, printKind, skuWarnings, statusColors, statusLabels, timestamp, warningText } from "@/components/purchasing/purchaseOrderPresentation.js";
import { isZeroPrice } from "@/components/purchasing/purchasingEditorMath.js";
import { useCommandEvent } from "@/composables/purchasing/useCommandEvent.js";
import { usePurchaseOrder } from "@/composables/purchasing/usePurchaseOrder.js";
import { confirm, promptReason } from "@/framework/ui/confirm.js";
import { notifyError, notifySuccess, notifyWarning } from "@/framework/ui/notify.js";
import { useSessionStore } from "@/stores/session.js";
import purchasing from "@/services/purchasing.js";

const route = useRoute(), router = useRouter(), session = useSessionStore();
const copyCommand = useCommandEvent(), withdrawCommand = useCommandEvent(), decisionCommand = useCommandEvent();
const lifecycleCommand = useCommandEvent();
const { document, loading, error, load } = usePurchaseOrder();
// 呢個頁係 record 嘅穩定 owner（換 PO 時 vue-router 重用佢；panel 會因 loading／error 卸載）。Key 綁 actor、route 上嘅 PO 同目標：
// 同一 context 重新載入唔清走未確定操作；換 PO／actor 唔會用錯原 record，返嚟仍然可以用原 eventId 確認結果。
const poId = computed(() => Number(route.params.id));
const commandKey = (action) => `${session.user?.id}:${poId.value}:${action}`;
const lifecycleKey = computed(() => commandKey("lifecycle"));
const lifecycle = reactive({ target: null, message: "" });
const lifecyclePending = computed(() => lifecycleCommand.pending(lifecycleKey.value));
const lifecycleBusy = computed(() => lifecycleCommand.isBusy(lifecycleKey.value));
const canManage = computed(() => session.permissions.includes("purchasing.mgmt"));
// 可見回調只屬於發出嗰次生命週期：真正換 PO、換 actor 或者卸載就作廢；普通同 context GET 唔算離開。
let generation = 0;
const decision = reactive({ key: null, message: "", stale: false });
watch([poId, () => session.user?.id], () => {
  generation += 1;
  Object.assign(decision, { key: null, message: "", stale: false });
  Object.assign(lifecycle, { target: null, message: "" });
});
watch(canManage, (allowed) => { if (!allowed) lifecycle.target = null; });
onBeforeUnmount(() => { generation += 1; });

// 審批決定要 purchasing.approval，其餘寫入要 purchasing.mgmt（§6.1 六個權限互不繼承）；server 仍然會再驗。
const APPROVAL_STATUSES = { PENDING: "待審批", APPROVED: "已批准", REJECTED: "已拒絕", WITHDRAWN: "已撤回", INVALIDATED: "已失效" };
const AUDIT_ACTIONS = {
  "purchase_order.created": "建立採購單", "purchase_order.updated": "更新採購單", "purchase_order.copied": "複製採購單",
  "purchase_order.submitted": "提交審批", "purchase_order.confirmed": "確認採購單", "purchase_order.approved": "批准採購單",
  "purchase_order.rejected": "拒絕採購單", "purchase_order.approval_withdrawn": "撤回審批",
  "purchase_order.confirmation_withdrawn": "撤回確認", "purchase_order.cancelled": "取消採購單",
  "purchase_order.remaining_closed": "結清餘量", "purchasing.operation_conflict": "操作衝突"
};
const emptyAudit = () => ({ items: [], page: 0, hasMore: false, loading: false, error: false });
const audit = ref(emptyAudit());
const auditEntries = computed(() => audit.value.page ? audit.value.items : document.value?.auditSummary ?? []);
const canLoadOlderAudit = computed(() => audit.value.page ? audit.value.hasMore : auditEntries.value.length === 20);
watch(document, () => { audit.value = emptyAudit(); });

async function loadOlderAudit() {
  const state = audit.value, id = poId.value, gen = generation;
  if (state.loading) return;
  state.loading = true;
  state.error = false;
  const current = () => audit.value === state && gen === generation;
  const appendPage = async () => {
    const { items, total, page, pageSize } = await purchasing.listPurchaseOrderAudit(id, { page: state.page + 1 });
    if (!current()) return;
    const seen = new Set(state.items.map(entry => entry.id));
    state.items.push(...items.filter(entry => !seen.has(entry.id)));
    state.page = page;
    state.hasMore = page * pageSize < total;
  };
  try {
    // The existing detail summary has no IDs; obtain the first identified page before appending.
    if (state.page === 0) await appendPage();
    if (current() && state.hasMore) await appendPage();
  } catch {
    if (current()) state.error = true;
  } finally {
    state.loading = false;
  }
}

const AUDIT_OUTCOMES = { SUCCEEDED: "成功", REJECTED: "未成功", FAILED: "失敗" };
const DECISIONS = ["approve", "reject"];
const LIFECYCLE = {
  withdrawConfirmation: { label: "撤回確認", impact: "採購單將回到草稿，重新提交後才可收貨。",
    success: "已撤回確認，回到草稿。", send: "withdrawPurchaseOrderConfirmation" },
  cancel: { label: "取消採購單", impact: "取消後不能收貨，待審批的申請也會失效。",
    success: "已取消。", send: "cancelPurchaseOrder" },
  closeRemaining: { label: "結清餘量", impact: "勾選的明細結清後不能再收貨；已收數量不變。",
    success: "已結清所選明細的餘量。", send: "closePurchaseOrderRemaining" }
};
const actions = computed(() => (document.value?.allowedActions ?? [])
  .filter((action) => session.permissions.includes(DECISIONS.includes(action) ? "purchasing.approval" : "purchasing.mgmt")));
const sum = (field) => document.value.lines.reduce((total, line) => total + BigInt(line[field]), 0n).toString();
const lineWarnings = computed(() => skuWarnings(document.value, actions.value));
const master = computed(() => document.value?.currentMasterDifferences);
const orderAmount = (value) => formatMoney(value, document.value.currencyCode, document.value.currencyDecimalPlaces);
const overview = computed(() => {
  const value = document.value;
  return [
    ["供應商快照", `${value.supplierCode} — ${value.supplierName}`], ["訂購地址快照", addressText(value.orderingAddress)],
    ["貨幣", `${value.currencyCode} — ${value.currencyName}`], ["付款條款快照", value.paymentTerm ? `${value.paymentTerm.code} — ${value.paymentTerm.name}` : "未設定"],
    ["訂單日期", value.orderDate], ["預計交貨日", value.expectedDeliveryDate || "未設定"],
    ["預設收貨倉", value.defaultWarehouseCode || "未設定"], ["採購員", value.buyerLabel || "未設定"],
    ["供應商參考", value.supplierReference || "—"], ["小計／總額", `${value.currencyCode} ${orderAmount(value.subtotalAmount)}／${orderAmount(value.totalAmount)}`],
    ["建立", `${value.createdByLabel}，${timestamp(value.createdAt)}`], ["最後更新", `${value.updatedByLabel}，${timestamp(value.updatedAt)}`],
    ...(value.confirmedAt ? [["確認時間", timestamp(value.confirmedAt)]] : []), ...(value.closedAt ? [["結案時間", timestamp(value.closedAt)]] : []), ...(value.cancelledAt ? [["取消時間", timestamp(value.cancelledAt)]] : [])
  ];
});
const columns = [
  { name: "lineNumber", label: "行", field: "lineNumber", align: "left" },
  { name: "sku", label: "SKU", field: "skuName", align: "left" },
  { name: "ordered", label: "訂購", field: "orderedQuantity", align: "right" },
  { name: "base", label: "數量（基本單位）", field: "orderedBaseQuantity", align: "left" },
  { name: "unitPrice", label: "單價", field: "unitPrice", align: "right" },
  { name: "lineAmount", label: "明細總額", field: "lineAmount", format: orderAmount, align: "right" },
  { name: "expectedDeliveryDate", label: "預計交貨", field: "expectedDeliveryDate", align: "left" },
  { name: "lineNote", label: "備註", field: "lineNote", align: "left" }
];
const BASE_ROWS = [["訂購數量", "orderedBaseQuantity"], ["累計收貨量（沖銷前）", "grossReceivedBaseQuantity"], ["已沖銷數量", "reversedBaseQuantity"], ["淨收貨量（扣除沖銷）", "netReceivedBaseQuantity"],
  ["待收數量", "outstandingBaseQuantity"], ["超收數量", "overReceivedBaseQuantity"], ["已結清餘量", "closedRemainingBaseQuantity"]];

// 喺開任何 dialog 之前捕捉原 generation 同目標；dialog 返嚟時 context 唔同就唔送（0 HTTP）。
const capture = (action) => ({ id: poId.value, number: document.value?.number ?? "", version: document.value?.version, key: commandKey(action), gen: generation });
function openLifecycle(action) {
  if (!actions.value.includes(action) || lifecycleBusy.value || lifecyclePending.value) return;
  const lines = action === "closeRemaining"
    ? document.value.lines.filter((line) => line.outstandingBaseQuantity !== "0")
    : [];
  if (action === "closeRemaining" && !lines.length) return;
  lifecycle.message = "";
  lifecycle.target = { ...capture("lifecycle"), action, lines, ...LIFECYCLE[action] };
}

async function sendLifecycle(target, fields) {
  const { id, key, version, action, gen } = target;
  if (gen !== generation || !canManage.value) return;
  lifecycle.message = "";
  try {
    const result = await lifecycleCommand.run(
      { ...fields, version }, (body) => purchasing[LIFECYCLE[action].send](id, body), key, { action }
    );
    if (gen !== generation) return;
    notifySuccess(`${result.number} ${LIFECYCLE[action].success}`);
    await load({ keep: true });
  } catch (failure) {
    if (gen !== generation) return;
    lifecycle.message = failure.message || "採購單操作失敗。";
    if (!lifecycleCommand.isUncertain(key) && (RELOAD.includes(failure.code) || failure.status === 403)) {
      await load({ keep: true });
    }
  }
}

function confirmLifecycle(fields) {
  const target = lifecycle.target;
  lifecycle.target = null;
  if (target && actions.value.includes(target.action)) return sendLifecycle(target, fields);
}

function retryLifecycle() {
  const pending = lifecyclePending.value;
  if (!pending || lifecycleBusy.value) return;
  const { payload, meta } = pending;
  return sendLifecycle({ ...capture("lifecycle"), version: payload.version, action: meta.action }, payload);
}

async function copy(target = capture("copy")) {
  const { id, number, key, gen } = target;
  if (gen !== generation) return;
  try {
    const result = await copyCommand.run({}, (body) => purchasing.copyPurchaseOrder(id, body), key, { action: "copy" });
    if (gen !== generation) return; // 晚到：已經離開或者換咗 PO／actor
    notifySuccess(`已由 ${number} 複製為 ${result.number}。`);
    result.warnings.forEach((warning) => notifyWarning(warningText(warning)));
    await router.push(`/purchasing/purchase-orders/${result.id}`);
  } catch (failure) {
    if (gen === generation && !copyCommand.isUncertain(key)) notifyError(failure.message || "複製失敗");
  }
}
async function withdraw(target = capture("withdraw"), reason = "") {
  const { id, version, key, gen } = target;
  if (gen !== generation) return;
  try {
    const result = await withdrawCommand.run({ version, reason }, (body) => purchasing.withdrawPurchaseOrderApproval(id, body), key, { action: "withdraw" });
    if (gen !== generation) return;
    notifySuccess(`${result.number} 已撤回審批，回到草稿。`);
    await load({ keep: true });
  } catch (failure) {
    if (gen === generation && !withdrawCommand.isUncertain(key)) notifyError(failure.message || "撤回失敗");
  }
}
async function askWithdraw() {
  const target = capture("withdraw");
  const reason = await promptReason({ title: "撤回審批", message: `撤回 ${target.number} 的審批？採購單會回到草稿，需要重新提交。`, okLabel: "撤回" });
  if (reason === null || target.gen !== generation) return;
  await withdraw(target, reason.trim());
}
// 審批決定：record key 連 approval ID，所以重新提交後嘅新 pending approval 唔會撞到舊決定。
const RELOAD = ["VERSION_CONFLICT", "PO_STATE_CONFLICT", "APPROVAL_ASSIGNEE_MISMATCH", "CONCURRENT_OPERATION"];
const decisionKey = (approvalId) => `${session.user?.id}:${poId.value}:decision:${approvalId}`;
const panelKey = computed(() => (document.value?.approval ? decisionKey(document.value.approval.id) : null));
const panelPending = computed(() => (panelKey.value ? decisionCommand.pending(panelKey.value) : null));
const canDecide = computed(() => ["purchasing.view", "purchasing.approval"].every((permission) => session.permissions.includes(permission)));
// Panel 處理唔到嘅未確定決定（例如決定已 commit 但回應丟失，GET 返嚟 approval 係 null；或者已經冇權）：喺頁面另外顯示，
// 唔當 PO 目前狀態或者他人歷史係原 event 終局。有權就用原 action／目標／body 再輸入密碼重試；冇權只顯示被擋。
const detachedDecisions = computed(() => decisionCommand.uncertainRecords.value.filter(({ meta }) => meta.actorId === session.user?.id && meta.poId === poId.value
  && !(meta.approvalId === document.value?.approval?.id && actions.value.includes(meta.action))));
const replayPasswords = reactive({});
async function sendDecision({ key, meta, payload, password }) {
  const gen = generation, retry = decisionCommand.isUncertain(key);
  const send = meta.action === "approve" ? purchasing.approvePurchaseOrder : purchasing.rejectPurchaseOrder;
  Object.assign(decision, { key, message: "", stale: false });
  try {
    const result = await decisionCommand.run(payload, (body) => send(meta.poId, { ...body, password }), key, meta);
    if (gen !== generation) return;
    Object.assign(decision, { key: null, message: "" });
    notifySuccess(meta.action === "approve" ? `${result.number} 已批准並確認。` : `${result.number} 已拒絕，回到草稿。`);
    await load({ keep: true });
  } catch (failure) {
    if (gen !== generation) return;
    const uncertain = decisionCommand.isUncertain(key);
    decision.stale = !uncertain && RELOAD.includes(failure.code);
    decision.message = uncertain ? `${retry && failure.message ? `${failure.message}。` : ""}結果尚未確認；請再輸入密碼，重試同一操作以確認結果。` : failure.message || "操作失敗";
  }
}
function decide({ action, reason, password }) {
  const { approval, version, number } = document.value;
  return sendDecision({ key: panelKey.value, meta: { action, approvalId: approval.id, poId: poId.value, actorId: session.user?.id, number },
    payload: { version, ...(reason ? { reason } : {}) }, password });
}
function replay(record) {
  const password = replayPasswords[record.key] ?? "";
  replayPasswords[record.key] = "";
  return sendDecision({ ...record, password });
}
async function askCopy() {
  const target = capture("copy");
  if (await confirm({ title: "複製採購單", message: `以 ${target.number} 建立新草稿？會佔用一個新編號，並按目前主資料重新驗證。`, okLabel: "複製" }) && target.gen === generation) await copy(target);
}
</script>

<template>
  <div>
    <PageHeader :title="document?.number ?? '採購單詳情'" subtitle="交易快照不因主資料變更而改變；目前主資料另區顯示。" />
    <div class="q-px-md q-pb-md">
      <q-banner v-for="record in detachedDecisions" :key="record.key" role="status" class="bg-warning text-dark q-mb-md" data-testid="po-detached-decision">
        {{ record.meta.number }} 的{{ record.meta.action === "approve" ? "批准" : "拒絕" }}結果尚未確認；目前畫面不能當作原操作的結果。
        <template v-if="decision.key === record.key && decision.message"><br>{{ decision.message }}</template>
        <template v-if="canDecide">
          <q-input v-model="replayPasswords[record.key]" label="確認用密碼" type="password" autocomplete="current-password" class="q-mt-sm" outlined dense />
          <q-btn class="q-mt-sm" :label="`以原內容重試${record.meta.action === 'approve' ? '批准' : '拒絕'}`" :loading="decisionCommand.isBusy(record.key)" :disable="!replayPasswords[record.key]" @click="replay(record)" />
        </template>
        <template v-else><br>你目前沒有審批權限，未能重試確認；請聯絡管理員。</template>
      </q-banner>
      <q-skeleton v-if="loading" type="rect" aria-label="載入採購單" />
      <q-banner v-else-if="error" role="alert" class="bg-negative text-white">{{ error }}<template #action><q-btn flat label="重試" @click="load()" /><q-btn flat label="返回採購單列表" to="/purchasing/purchase-orders" /></template></q-banner>
      <template v-else-if="document">
        <q-banner v-if="lineWarnings.size" role="alert" class="bg-warning text-dark q-mb-md">本單有 {{ lineWarnings.size }} 行 SKU 已停用，詳見下方標示。</q-banner>
        <q-banner v-if="lifecyclePending" role="status" class="bg-warning text-dark q-mb-md">
          {{ LIFECYCLE[lifecyclePending.meta.action].label }}結果尚未確認。請以原資料重試。
          <div v-if="lifecycle.message">{{ lifecycle.message }}</div>
          <template v-if="canManage" #action><q-btn flat label="重試原操作" :loading="lifecycleBusy" @click="retryLifecycle" /></template>
        </q-banner>
        <q-banner v-else-if="lifecycle.message" role="alert" class="bg-negative text-white q-mb-md">{{ lifecycle.message }}</q-banner>
        <q-banner v-if="copyCommand.isUncertain(commandKey('copy'))" role="status" class="bg-warning text-dark q-mb-md">複製結果尚未確認；請重試同一操作以確認結果，不會重複建立。<template #action><q-btn flat label="重試確認結果" :loading="copyCommand.isBusy(commandKey('copy'))" @click="copy()" /></template></q-banner>
        <q-banner v-if="withdrawCommand.isUncertain(commandKey('withdraw'))" role="status" class="bg-warning text-dark q-mb-md">撤回結果尚未確認；請重試同一操作以確認結果。<template #action><q-btn flat label="重試確認結果" :loading="withdrawCommand.isBusy(commandKey('withdraw'))" @click="withdraw()" /></template></q-banner>
        <div class="row items-center q-gutter-sm q-mb-md">
          <q-badge :color="statusColors[document.status]" :label="statusLabels[document.status]" />
          <span>版本 {{ document.version }}</span>
          <q-btn v-if="actions.includes('edit')" label="編輯草稿" :to="`/purchasing/purchase-orders/${document.id}/edit`" />
          <q-btn v-if="actions.includes('withdraw')" label="撤回審批" :loading="withdrawCommand.isBusy(commandKey('withdraw'))" :disable="withdrawCommand.isUncertain(commandKey('withdraw'))" @click="askWithdraw" />
          <q-btn v-if="actions.includes('copy')" label="複製" :loading="copyCommand.isBusy(commandKey('copy'))" :disable="copyCommand.isUncertain(commandKey('copy'))" @click="askCopy" />
          <template v-for="(operation, action) in LIFECYCLE" :key="action">
            <q-btn v-if="actions.includes(action)" outline color="negative" :label="operation.label"
              :disable="lifecycleBusy || !!lifecyclePending" @click="openLifecycle(action)" />
          </template>
          <q-btn v-if="printKind(document.status)" label="列印" :to="`/purchasing/purchase-orders/${document.id}/print`" />
          <q-btn flat label="返回採購單列表" to="/purchasing/purchase-orders" />
        </div>
        <ApprovalSnapshotPanel v-if="document.approval" :key="document.approval.id" :approval="document.approval" :actions="actions.filter((action) => DECISIONS.includes(action))"
          :approval-blocked="lineWarnings.size > 0" :uncertain-action="panelPending?.meta.action ?? null" :pending-reason="panelPending?.payload.reason ?? ''" :busy="decisionCommand.isBusy(panelKey)"
          :error-message="decision.key === panelKey ? decision.message : ''" :stale="decision.key === panelKey && decision.stale" @decide="decide" @reload="load({ keep: true })" />
        <q-card flat bordered class="q-mb-md">
          <q-card-section>
            <h2 class="text-h6 q-ma-none q-mb-md">概覽</h2>
            <dl class="row q-col-gutter-md q-my-none break-word">
              <div v-for="[label, value] in overview" :key="label" class="col-12 col-md-6"><dt class="text-caption text-grey-7">{{ label }}</dt><dd class="q-ml-none">{{ value }}</dd></div>
              <div class="col-12 col-md-6"><dt class="text-caption text-grey-7">已收／訂購（基本單位）</dt><dd class="q-ml-none"><PurchaseOrderProgress :received="sum('netReceivedBaseQuantity')" :ordered="sum('orderedBaseQuantity')" /></dd></div>
              <div class="col-12"><dt class="text-caption text-grey-7">備註</dt><dd class="q-ml-none pre-line">{{ document.notes || "—" }}</dd></div>
            </dl>
          </q-card-section>
        </q-card>
        <h2 class="text-h6 q-ma-none q-mb-md">明細</h2>
        <DataTable :rows="document.lines" :columns="columns" :initial-pagination="{ page: 1, rowsPerPage: appConfig.defaultPageSize, sortBy: null, descending: false }">
          <template #body-cell-sku="{ row }">
            <q-td v-if="lineWarnings.has(row.id)" class="sku-warning-cell break-word" :aria-describedby="`po-sku-warning-${row.id}`">
              {{ row.skuCode }} — {{ row.skuName }}
              <div :id="`po-sku-warning-${row.id}`" class="bg-warning text-dark q-pa-xs">{{ lineWarnings.get(row.id) }}</div>
            </q-td>
            <EllipsisCell v-else :text="`${row.skuCode} — ${row.skuName}`" max-width="160px" />
          </template>
          <template #body-cell-ordered="{ row }"><q-td class="text-right">{{ formatQuantity(row.orderedQuantity) }} {{ row.purchaseUomCode }}</q-td></template>
          <template #body-cell-unitPrice="{ row }">
            <q-td class="text-right">{{ formatMoney(row.unitPrice) }}<div v-if="isZeroPrice(row.unitPrice)" class="text-caption break-word"><q-icon name="money_off" aria-hidden="true" /> 零價：{{ row.zeroPriceReason }}</div></q-td>
          </template>
          <template #body-cell-base="{ row }">
            <q-td>
              <div v-for="[label, field] in BASE_ROWS" :key="field">{{ label }} {{ row[field] }} {{ row.baseUomCode }}</div>
              <div v-if="row.overReceivedBaseQuantity !== '0'" class="text-caption"><q-icon name="warning" aria-hidden="true" /> 超收</div>
            </q-td>
          </template>
          <template #body-cell-expectedDeliveryDate="{ row }"><q-td>{{ row.expectedDeliveryDate || "未設定" }}</q-td></template>
          <template #body-cell-lineNote="{ row }"><EllipsisCell :text="row.lineNote" /></template>
        </DataTable>
        <q-card tag="section" flat bordered class="q-mt-md" aria-labelledby="po-approval-history">
          <q-card-section>
            <h2 id="po-approval-history" class="text-h6 q-ma-none q-mb-sm">審批歷程</h2>
            <p v-if="!document.approvalHistory?.length" class="q-mb-none">尚無審批紀錄。</p>
            <ol v-else class="q-pl-md q-mb-none break-word">
              <li v-for="entry in document.approvalHistory" :key="entry.id" class="q-mb-sm">
                <strong>{{ APPROVAL_STATUSES[entry.status] ?? "未知狀態" }}</strong>
                <div>提交人：{{ entry.requestedByLabel }}・<time :datetime="new Date(entry.requestedAt).toISOString()">{{ timestamp(entry.requestedAt) }}</time></div>
                <div>審批人：{{ entry.approverLabel }}<template v-if="entry.decidedAt != null">・<time :datetime="new Date(entry.decidedAt).toISOString()">{{ timestamp(entry.decidedAt) }}</time></template></div>
                <div v-if="entry.requestNote">提交備註：{{ entry.requestNote }}</div>
                <div v-if="entry.decisionReason">決定理由：{{ entry.decisionReason }}</div>
              </li>
            </ol>
          </q-card-section>
        </q-card>
        <PurchaseOrderReceipts v-if="document.status !== 'DRAFT'" :purchase-order="document" />
        <q-card v-if="document.auditSummary" tag="section" flat bordered class="q-mt-md" aria-labelledby="po-audit-summary">
          <q-card-section>
            <h2 id="po-audit-summary" class="text-h6 q-ma-none q-mb-sm">稽核摘要</h2>
            <p v-if="!auditEntries.length" class="q-mb-none">尚無稽核紀錄。</p>
            <template v-else>
              <p class="text-caption q-mb-sm" role="status">已顯示 {{ auditEntries.length }} 筆稽核紀錄。</p>
              <ol class="q-pl-md q-mb-none break-word">
                <li v-for="(entry, index) in auditEntries" :key="entry.id ?? index" class="q-mb-sm">
                  <strong>{{ AUDIT_ACTIONS[entry.action] ?? "採購操作" }}・{{ AUDIT_OUTCOMES[entry.outcome] ?? "未知結果" }}</strong>
                  <div>{{ entry.actorLabel }}・<time :datetime="new Date(entry.occurredAt).toISOString()">{{ timestamp(entry.occurredAt) }}</time></div>
                  <div v-if="entry.reason">原因：{{ entry.reason }}</div>
                </li>
              </ol>
              <p v-if="audit.error" class="text-negative q-mt-sm" role="alert">未能載入較早紀錄，請重試。</p>
              <q-btn v-if="canLoadOlderAudit" flat label="載入較早紀錄" class="q-mt-sm"
                :loading="audit.loading" @click="loadOlderAudit" />
            </template>
          </q-card-section>
        </q-card>
        <q-card v-if="master.supplier || master.lines.length" flat bordered class="q-mt-md" data-testid="po-current-master">
          <q-card-section>
            <h2 class="text-h6 q-ma-none q-mb-md">目前主資料</h2>
            <p>以下目前值與交易快照不同，只供參考，不改寫上方快照。</p>
            <p v-if="master.supplier" class="break-word">供應商：{{ master.supplier.supplierCode }} — {{ master.supplier.supplierName }}（{{ masterStatusLabel(master.supplier.status) }}）</p>
            <ul v-if="master.lines.length" class="q-my-none">
              <li v-for="line in master.lines" :key="line.lineId" class="break-word">{{ line.skuCode }} — {{ line.skuName }}（SKU {{ masterStatusLabel(line.skuStatus) }}；商品{{ masterStatusLabel(line.itemStatus) }}）</li>
            </ul>
          </q-card-section>
        </q-card>
      </template>
    </div>
    <PurchaseOrderLifecycleDialog :target="lifecycle.target" @cancel="lifecycle.target = null" @confirm="confirmLifecycle" />
  </div>
</template>

<style scoped>
.pre-line { white-space: pre-line; }
.sku-warning-cell { min-width: 160px; max-width: 240px; white-space: normal; }
.break-word { overflow-wrap: anywhere; }
</style>
