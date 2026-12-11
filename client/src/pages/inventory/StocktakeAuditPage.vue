<script>
export const page = {
  name: "inventory-stocktake-audit",
  path: "/inventory/stocktakes/:id/audit",
  title: "盤點過帳稽核",
  requires: { permissions: ["inventory.view", "inventory.mgmt"] }
};
</script>

<script setup>
import { computed, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { can } from "@/framework/authorization/can.js";
import { useRequestAbort } from "@/framework/http/useRequestAbort.js";
import PageHeader from "@/framework/layout/PageHeader.vue";
import DataTable from "@/framework/ui/DataTable.vue";
import { useSessionStore } from "@/stores/session.js";
import inventory from "@/services/inventory.js";

const route = useRoute();
const session = useSessionStore();
const signal = useRequestAbort();
const id = computed(() => String(route.params.id));
const authorized = computed(() => can(session, { permissions: ["inventory.view", "inventory.mgmt"] }));
const metadata = ref(null);
const requestKey = computed(() => JSON.stringify([session.user?.id, id.value, authorized.value]));
const labels = { POSTING: "過帳", MOVEMENT: "異動", UNLINKED: "待核對" };
const statusText = {
  NOT_POSTED: "盤點尚未過帳。",
  INCOMPLETE: "過帳稽核記錄或異動關聯不完整，請交庫存負責人核對。",
  COMPLETE: "過帳稽核記錄已與本次庫存異動核對。"
};
const columns = [
  { name: "kind", label: "記錄", field: row => labels[row.kind], align: "left" },
  { name: "occurredAt", label: "時間", field: row => new Date(row.occurredAt).toLocaleString("zh-HK", { timeZone: "Asia/Hong_Kong" }), align: "left" },
  { name: "actorLabel", label: "操作者", field: "actorLabel", align: "left" },
  { name: "target", label: "盤點單", field: "target", align: "left" },
  { name: "requestId", label: "請求識別", field: row => row.requestId || "—", align: "left" },
  { name: "movementId", label: "異動 ID", field: row => row.movementId ?? "—", align: "left" },
  { name: "movementGroupId", label: "異動組", field: row => row.movementGroupId ?? "—", align: "left" }
];

let requestId = 0;
watch(requestKey, () => { metadata.value = null; }, { flush: "sync" });

async function fetchRows({ page, rowsPerPage }) {
  metadata.value = null;
  const pending = ++requestId;
  const key = requestKey.value;
  const { rows, rowsNumber, stocktakeNumber, operationId, status } =
    await inventory.listStocktakeAudit(id.value, { page, rowsPerPage, signal });
  if (pending === requestId && key === requestKey.value && authorized.value) {
    metadata.value = { stocktakeNumber, operationId, status };
  }
  return { rows, rowsNumber };
}
</script>

<template>
  <div v-if="authorized">
    <PageHeader :subtitle="metadata?.stocktakeNumber">
      <template #actions>
        <q-btn flat label="返回盤點" :to="{ name: 'inventory-stocktakes', query: { id } }" />
      </template>
    </PageHeader>
    <div class="q-pa-md">
      <div v-if="metadata" role="status" class="q-mb-sm">
        <div>{{ statusText[metadata.status] }}</div>
        <div v-if="metadata.operationId !== null">過帳操作識別 {{ metadata.operationId }}</div>
      </div>
      <section class="scroll" role="region" aria-label="過帳稽核記錄" tabindex="0">
        <DataTable :key="requestKey" :columns="columns" :fetch="fetchRows">
          <template #no-data><p>沒有過帳稽核記錄。</p></template>
        </DataTable>
      </section>
    </div>
  </div>
</template>
