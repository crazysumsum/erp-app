<script setup>
import DataTable from "@/framework/ui/DataTable.vue";
import customerService from "@/services/customer.js";

const props = defineProps({ customerId: { type: Number, required: true } });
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
const actionLabels = {
  create: "新增", update: "修改", code_change: "修改代碼", status: "變更狀態", activate: "啟用",
  suspend: "暫停", reactivate: "重新啟用", block: "封鎖", unblock: "解除封鎖", archive: "封存",
  restore: "還原", delete: "刪除", deactivate: "停用", clear: "清除", submit: "提交", withdraw: "撤回",
  invalidate: "使申請失效", approve: "批准", reject: "拒絕", reassign: "改派", default: "設為預設", upload: "上傳"
};
const fieldLabels = {
  customerCode: "客戶代碼", legalName: "法定名稱", tradingName: "交易名稱", status: "狀態",
  defaultCurrencyCode: "預設貨幣", defaultPaymentTermId: "付款條件", accountManagerUserId: "客戶負責人",
  generalPhone: "電話", generalEmail: "電郵", purposes: "用途", maskedAccountNumber: "銀行帳號（遮罩）"
};

function formatAction(row) {
  const parts = row.action.split(".");
  const subject = parts.length === 3 ? parts[1] : parts[0];
  return `${targetLabels[subject] ?? subject} · ${actionLabels[parts.at(-1)] ?? row.action}`;
}

function formatValue(value) {
  if (value == null || value === "") return "—";
  if (Array.isArray(value)) return value.map(({ code, isDefault }) => isDefault ? `${code}（預設）` : code).join("、") || "—";
  if (typeof value === "boolean") return value ? "是" : "否";
  return String(value);
}

function fields({ before, after } = {}) {
  return [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
}

function fetchLogs(request) {
  return customerService.auditLogs(props.customerId, request);
}
</script>

<template>
  <DataTable :fetch="fetchLogs" :columns="columns" row-key="id">
    <template #body-cell-occurredAt="{ value }">
      <q-td>{{ new Date(value).toLocaleString("zh-HK", { timeZone: "Asia/Hong_Kong" }) }}</q-td>
    </template>
    <template #body-cell-action="{ row }">
      <q-td class="history-wrap">
        {{ formatAction(row) }}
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
              <dd><span>{{ formatValue(row.detail.before?.[key]) }}</span> → <span>{{ formatValue(row.detail.after?.[key]) }}</span></dd>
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
