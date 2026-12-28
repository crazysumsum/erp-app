import { CustomerLookupService } from "../customer/CustomerLookupService.js";
import { ApplicationError } from "../../framework/errors/ApplicationError.js";

export async function settingsOptions(db) {
  const [categories] = await db.query(`SELECT id,name AS label FROM item_categories c WHERE status='active'
    AND NOT EXISTS (SELECT 1 FROM item_categories child WHERE child.parent_id=c.id) ORDER BY name,id`);
  const [units] = await db.query(
    "SELECT id,CONCAT(code,' · ',name) AS label FROM item_uoms WHERE status='active' ORDER BY code"
  );
  const [warehouses] = await db.query(`SELECT id,CONCAT(warehouse_code,' · ',warehouse_name) AS label
    FROM inventory_warehouses WHERE status='ACTIVE' ORDER BY warehouse_code`);
  return { categories, units, warehouses };
}

function customerOption(row) {
  return { id: row.customerId, label: row.customerCode + " · " + row.displayName };
}

export async function customers(database, { q, id }) {
  const lookup = new CustomerLookupService({ database });
  if (!id) {
    const { items } = await lookup.listActive({ q, purpose: "new_sale" });
    return { items: items.map(customerOption), warnings: [] };
  }
  const customer = await lookup.findById(id, { purpose: "new_sale" });
  if (!customer) throw new ApplicationError("請選擇啟用中的客戶", { code: "HKTVMALL_CUSTOMER_INVALID", statusCode: 422 });
  const shipping = await lookup.listAddresses(id, { purpose: "shipping" });
  const billing = await lookup.listAddresses(id, { purpose: "billing" });
  const credit = await lookup.getCreditPolicy(id);
  const warnings = [];
  if (!shipping.length) warnings.push("客戶沒有可用的送貨地址");
  if (!billing.some((row) => row.isDefault)) warnings.push("客戶沒有啟用中的預設帳單地址");
  if (!customer.defaultPaymentTermId) warnings.push("客戶沒有預設付款條款");
  if (credit.status === "on_hold") warnings.push("客戶信貸已凍結");
  return { items: [customerOption(customer)], warnings };
}

export async function validateReferences(db, input) {
  const { categories, units, warehouses } = await settingsOptions(db);
  if (
    !categories.some((c) => c.id === input.autoSkuCategoryId) ||
    !units.some((u) => u.id === input.autoSkuUomId) ||
    !warehouses.some((w) => w.id === input.warehouseId)
  ) {
    throw new ApplicationError("請選擇有效的末級分類、單位及出貨倉", { code: "HKTVMALL_SETUP_INVALID", statusCode: 422 });
  }
  return (await customers(db, { id: input.customerId })).warnings;
}
