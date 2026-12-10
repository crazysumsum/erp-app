<script setup>
import { computed, reactive, ref } from "vue";
import DataTable from "@/framework/ui/DataTable.vue";
import customerService from "@/services/customer.js";

const props = defineProps({ customerId: { type: Number, required: true } });
const emptyFilters = { actor: "", action: null, targetType: null, from: "", to: "" };
const draft = reactive({ ...emptyFilters });
const appliedFilters = ref({});
const tableKey = ref(0);
const initialPagination = ref(null);
let rowsPerPage;
const invalidRange = computed(() => Boolean(draft.from && draft.to && draft.from > draft.to));
const columns = [
  { name: "occurredAt", label: "時間", field: "occurredAt", align: "left" },
  { name: "actorUsername", label: "操作者", field: "actorUsername", align: "left" },
  { name: "action", label: "動作", field: "action", align: "left" },
  { name: "reason", label: "原因", field: "reason", align: "left" },
  { name: "detail", label: "前後資料", field: "detail", align: "left" }
];
const targetLabels = {
  customer: "客戶", address: "地址", contact: "聯絡人", identifier: "識別資料",
  credit: "信用政策", approval: "啟用審批", bank: "銀行帳戶", attachment: "附件"
};
const targetOptions = Object.entries(targetLabels).map(([value, label]) => ({ value, label }));
const actionLabels = {
  create: "新增", update: "修改", code_change: "修改代碼", status: "變更狀態", activate: "啟用",
  suspend: "暫停", reactivate: "重新啟用", block: "封鎖", unblock: "解除封鎖", archive: "封存",
  restore: "還原", delete: "刪除", deactivate: "停用", clear: "清除", submit: "提交", withdraw: "撤回",
  invalidate: "使申請失效", approve: "批准", reject: "拒絕", reassign: "改派", default: "設為預設", upload: "上傳"
};
const fieldLabels = {
  customerCode: "客戶代碼", legalName: "法定名稱", tradingName: "交易名稱", status: "狀態",
  defaultCurrencyCode: "預設貨幣", defaultPaymentTermId: "付款條件", accountManagerUserId: "客戶負責人",
  generalPhone: "電話", generalEmail: "電郵", purposes: "用途", maskedAccountNumber: "銀行帳號（遮罩）",
  changedFields: "變更欄位",
  accountHolderName: "帳戶名稱", bankName: "銀行名稱", bankCountryCode: "國家／地區", bankCode: "銀行代碼",
  branchCode: "分行代碼", swiftBic: "SWIFT／BIC", accountCurrencyCode: "帳戶貨幣", purposeCode: "用途", accountNumber: "帳號"
};

function formatAction(action) {
  const parts = action.split(".");
  const subject = parts.length === 3 ? parts[1] : parts[0];
  return `${targetLabels[subject] ?? subject} · ${actionLabels[parts.at(-1)] ?? action}`;
}

const actionOptions = [
  "customer.create", "customer.update", "customer.code_change", "customer.status",
  "customer.activate", "customer.suspend", "customer.reactivate", "customer.block", "customer.unblock",
  "customer.archive", "customer.restore", "customer.delete",
  "customer.address.create", "customer.address.update", "customer.address.deactivate",
  "customer.contact.create", "customer.contact.update", "customer.contact.deactivate",
  "customer.identifier.create", "customer.identifier.update", "customer.identifier.deactivate",
  "customer.credit.create", "customer.credit.update", "customer.credit.clear",
  "approval.submit", "approval.withdraw", "approval.invalidate", "approval.approve", "approval.reject", "approval.reassign",
  "bank.create", "bank.update", "bank.default", "bank.deactivate",
  "attachment.upload", "attachment.update", "attachment.deactivate", "attachment.delete"
].map(value => ({ value, label: formatAction(value) }));

function formatValue(value, field) {
  if (field === "changedFields") return value?.map(name => fieldLabels[name] ?? name).join("、") || "—";
  if (value == null || value === "") return "—";
  if (Array.isArray(value)) return value.map(({ code, isDefault }) => isDefault ? `${code}（預設）` : code).join("、") || "—";
  if (typeof value === "boolean") return value ? "是" : "否";
  return String(value);
}

function fields({ before, after } = {}) {
  return [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
}

function applyFilters() {
  if (invalidRange.value) return;
  appliedFilters.value = {
    actor: draft.actor.trim() || undefined,
    action: draft.action || undefined,
    targetType: draft.targetType || undefined,
    from: draft.from ? Date.parse(draft.from + "T00:00:00.000+08:00") : undefined,
    to: draft.to ? Date.parse(draft.to + "T23:59:59.999+08:00") : undefined
  };
  initialPagination.value = { page: 1, rowsPerPage, rowsNumber: 0, sortBy: null, descending: false };
  tableKey.value += 1;
}

function clearFilters() {
  Object.assign(draft, emptyFilters);
  applyFilters();
}

function fetchLogs(request) {
  rowsPerPage = request.rowsPerPage;
  return customerService.auditLogs(props.customerId, { ...request, ...appliedFilters.value });
}
</script>

<template>
  <q-form class="q-mb-md" aria-label="客戶歷程篩選" @submit="applyFilters">
    <div class="row q-col-gutter-sm">
      <q-input v-model="draft.actor" dense outlined class="col-12 col-sm-4" label="操作者帳號" maxlength="190" />
      <q-select v-model="draft.targetType" dense outlined emit-value map-options clearable class="col-12 col-sm-4"
        label="對象類型" :options="targetOptions" />
      <q-select v-model="draft.action" dense outlined emit-value map-options clearable class="col-12 col-sm-4"
        label="動作" :options="actionOptions" />
      <q-input v-model="draft.from" dense outlined stack-label type="date" class="col-12 col-sm-4" label="開始日期" />
      <q-input v-model="draft.to" dense outlined stack-label type="date" class="col-12 col-sm-4" label="結束日期"
        :error="invalidRange" error-message="結束日期不可早於開始日期" />
    </div>
    <div class="row q-gutter-sm q-mt-sm">
      <q-btn type="submit" color="primary" label="套用歷程篩選" />
      <q-btn type="button" flat label="清除歷程篩選" @click="clearFilters" />
    </div>
  </q-form>
  <DataTable :key="tableKey" :fetch="fetchLogs" :columns="columns" :initial-pagination="initialPagination" row-key="id">
    <template #body-cell-occurredAt="{ value }">
      <q-td>{{ new Date(value).toLocaleString("zh-HK", { timeZone: "Asia/Hong_Kong" }) }}</q-td>
    </template>
    <template #body-cell-action="{ row }">
      <q-td class="history-wrap">
        {{ formatAction(row.action) }}
        <div v-if="row.targetLabel" class="text-caption">{{ row.targetLabel }}</div>
      </q-td>
    </template>
    <template #body-cell-reason="{ value }">
      <q-td class="history-wrap">{{ value || "—" }}</q-td>
    </template>
    <template #body-cell-detail="{ row }">
      <q-td class="history-wrap">
        <details v-if="row.detail && fields(row.detail).length">
          <summary>查看變更詳情</summary>
          <dl>
            <template v-for="key in fields(row.detail)" :key="key">
              <dt>{{ fieldLabels[key] ?? key }}</dt>
              <dd><span>{{ formatValue(row.detail.before?.[key], key) }}</span> → <span>{{ formatValue(row.detail.after?.[key], key) }}</span></dd>
            </template>
          </dl>
        </details>
        <span v-else>—</span>
      </q-td>
    </template>
  </DataTable>
</template>

<style scoped>
.history-wrap { max-width: 18rem; white-space: normal; overflow-wrap: anywhere; }
.history-wrap summary { cursor: pointer; }
.history-wrap dd { margin-inline-start: 0; margin-block-end: 0.5rem; }
</style>
