<script setup>
defineProps({ filters: { type: Object, required: true } });
const fields = {
  view: "檢視",
  q: "客戶／PO",
  number: "訂單編號",
  status: "狀態",
  sourceType: "來源",
  channelCode: "渠道",
  externalOrderId: "外部訂單編號",
  customerId: "客戶 ID",
  warehouseId: "倉庫 ID",
  hasBackorder: "有欠貨",
  orderDateFrom: "訂單日期由",
  orderDateTo: "訂單日期至",
  updatedFrom: "更新時間由",
  updatedTo: "更新時間至",
};
const views = { all: "全部", mine: "我的訂單", outstanding: "未完成", backorder: "有欠貨", finalized: "已結束" };
const sorts = {
  number: "訂單編號",
  customerCode: "客戶代碼",
  customerName: "客戶名稱",
  orderDate: "訂單日期",
  updatedAt: "更新時間",
  status: "狀態",
  sourceType: "來源",
  totalAmount: "總額",
};
function display(key, value) {
  if (key === "view") return views[value];
  if (typeof value === "boolean") return value ? "是" : "否";
  return Array.isArray(value) ? value.join("、") : value;
}
</script>
<template>
  <div class="sales-export-filters">
    <p>
      {{ filters.outstanding ? "僅限未完成訂單" : "銷售訂單" }} · 按{{ sorts[filters.sortBy]
      }}{{ filters.descending ? "降序" : "升序" }}
    </p>
    <template v-for="(label, key) in fields" :key="key">
      <div v-if="filters[key] !== undefined">{{ label }}：{{ display(key, filters[key]) }}</div>
    </template>
  </div>
</template>
<style scoped>
.sales-export-filters {
  overflow-wrap: anywhere;
  margin-bottom: 1rem;
}
</style>
