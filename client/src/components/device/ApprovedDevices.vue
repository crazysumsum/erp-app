<script setup>
import { ref } from "vue";
import { promptPassword } from "@/framework/ui/confirm.js";
import { notifyError, notifySuccess } from "@/framework/ui/notify.js";
import deviceService from "@/services/device.js";

const username = ref("");
const result = ref(null);
const searching = ref(false);
const busyId = ref(null);

function formatTime(value) {
  return value == null ? "—" : new Date(value).toLocaleString("zh-HK", { timeZone: "Asia/Hong_Kong" });
}

async function lookup() {
  if (searching.value || busyId.value !== null) return;
  const account = username.value;
  result.value = null;
  searching.value = true;
  try {
    const items = await deviceService.listApproved(account);
    if (username.value === account) result.value = { account, items };
  } catch (error) {
    notifyError(error.message || "查詢失敗");
  } finally {
    searching.value = false;
  }
}

async function revoke(row) {
  if (busyId.value !== null) return;
  const { account } = result.value;
  busyId.value = row.id;
  try {
    const password = await promptPassword({
      title: "撤銷設備",
      message: `確定要撤銷「${account}」的設備「${row.label || "未命名"}」（綁定 #${row.id}）？`
        + "這會讓該使用者在所有設備上登出。請輸入你的密碼確認。",
      okLabel: "確認撤銷"
    });
    if (password === null) return;
    await deviceService.revoke(row.id, password, "", account);
    result.value = null;
    notifySuccess("已撤銷設備");
  } catch (error) {
    result.value = null;
    notifyError(error.status === 409 ? "帳號或綁定狀態已變更，請重新查詢。" : error.message || "撤銷失敗");
  } finally {
    busyId.value = null;
  }
}
</script>

<template>
  <div class="q-pa-md">
    <q-form class="row items-start q-col-gutter-sm" @submit="lookup">
      <div class="col-12 col-sm-6">
        <q-input v-model="username" dense outlined label="完整帳號" autocomplete="off" autocapitalize="none"
          hint="區分大小寫，查詢會記入稽核日誌" lazy-rules="ondemand"
          :disable="searching || busyId !== null"
          :rules="[value => /^[A-Za-z0-9._-]{3,190}$/.test(value) || '請輸入完整帳號（3 至 190 個英文字母、數字、點、底線或連字號）']"
          @update:model-value="result = null" />
      </div>
      <div class="col-auto">
        <q-btn type="submit" unelevated color="primary" label="查詢" :loading="searching" :disable="busyId !== null" />
      </div>
    </q-form>
    <div v-if="result" class="q-mt-md">
      <div v-if="!result.items.length" role="status">查無已核准的設備</div>
      <q-list v-else separator bordered>
        <q-item v-for="row in result.items" :key="row.id">
          <q-item-section style="overflow-wrap: anywhere">
            <q-item-label>{{ row.label || "未命名" }}（綁定 #{{ row.id }}）</q-item-label>
            <q-item-label caption>設備編號前綴 {{ row.deviceIdPrefix || "—" }}</q-item-label>
            <q-item-label caption>申請時間 {{ formatTime(row.requestedAt) }}</q-item-label>
            <q-item-label caption>核准時間 {{ formatTime(row.reviewedAt) }}</q-item-label>
          </q-item-section>
          <q-item-section side>
            <q-btn outline color="negative" label="撤銷" :disable="busyId !== null"
              :loading="busyId === row.id" @click="revoke(row)" />
          </q-item-section>
        </q-item>
      </q-list>
    </div>
  </div>
</template>
