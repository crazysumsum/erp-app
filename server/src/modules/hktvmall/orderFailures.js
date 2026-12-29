import { ApplicationError } from "../../framework/errors/ApplicationError.js";

const reasons = {
  AUTO_DISABLED: "自動取單及自動取運單未開啟，請核對系統設定。",
  STORE_DISABLED: "店舖已停用，請核對連線與設定後再啟用。",
  STORE_CHANGED: "店舖設定已變更，請核對設定後再取單。",
  STORE_SETUP_INVALID: "請檢查店舖的客戶和出貨倉。",
  HKTVMALL_KEY_UNAVAILABLE: "店舖憑證無法解密，請聯絡管理員。",
  HTTP_401: "認證失敗，請管理員檢查店舖代碼、憑證和系統時間。",
  HTTP_403: "平台拒絕存取，請管理員檢查店舖授權。",
  RATE_LIMITED: "平台限制呼叫次數，請稍後重取。",
  NETWORK_ERROR: "未能連線至平台，請檢查網絡後重取。",
  TIMEOUT: "平台未能及時回應，請稍後重取。",
  DUPLICATE_CALL: "平台判定為重複請求，請稍後重取。",
  BUSINESS_FAIL: "平台拒絕請求或回應格式不符，請管理員核對介面日誌。",
  PAGE_INVALID: "取單頁碼或總頁數不符，請縮短時段後重取。",
  CALL_LIMIT: "已達本次呼叫上限，請分段重取。",
  DETAIL_REJECTED: "連續五次未取到有效訂單內容，請核對平台後重試。",
  DETAIL_MISSING: "平台未回傳唯一有效的訂單內容，下次取單會再試。",
  RAW_EXPIRED: "原始資料已到期，請重新取回訂單內容。",
  SALES_DATE_INVALID: "平台下單時間格式不正確，請核對原始資料。",
  SALES_QUANTITY_INVALID: "請核對貨品數量，基本單位數量須為正整數。",
  SALES_PRICE_INVALID: "請核對訂單折後金額和小數位數。",
  EMPTY_ORDER: "平台未提供訂單明細，請核對原始資料。",
  TOO_MANY_LINES: "合併後超過銷售單的 100 行上限，請人手核對。",
  SKU_CODE_INVALID: "貨品編號無效，請核對原始資料。",
  SKU_NOT_SELLABLE: "SKU 存在但不可銷售，請檢查貨品及基本單位。",
  SKU_PRICE_INVALID: "新貨品原價無效或為零，請先人手建立貨品再重試。",
  SKU_SETUP_INVALID: "請檢查自動新增貨品的分類和基本單位。",
  CUSTOMER_CREDIT_ON_HOLD: "客戶信貸已凍結，解除後再重試。",
  CUSTOMER_NOT_SALEABLE: "客戶不可用於銷售，請核對店舖客戶。",
  WAREHOUSE_INVALID: "出貨倉不可用，請核對店舖設定。",
  SALES_INPUT_INVALID: "請核對客戶、貨幣、付款條款和訂單明細。",
  TECHNICAL_RETRY: "銷售接單暫時無法完成，系統會沿用原請求重試。",
  RESULT_UNAVAILABLE: "未能取得這間店舖的銷售結果，請管理員核對接單紀錄。",
  INTERRUPTED: "工作中斷，請重新取單。已建訂單不會重複建立。",
  WAYBILL_INCOMPLETE: "部分訂單沒有可用運單號或平台未提供運單，請核對後再取。",
  WAYBILL_LIMIT: "已達單次工作上限，請縮短時段後重取，或只生成尚未列印的運單。",
  PARTIAL_FAILURE: "部分訂單未完成，請查看待處理清單。",
  INTERNAL_ERROR: "處理中斷，請以工作編號聯絡管理員。"
};

export function failure(error) {
  // Never forward an upstream message, SQL error or arbitrary exception to an operator.
  const candidate = error instanceof ApplicationError ? error.publicCode : null;
  const code = candidate && /^[A-Z][A-Z0-9_]{0,79}$/.test(candidate) ? candidate : "INTERNAL_ERROR";
  return { code, message: reasonFor(code) };
}

export function reasonFor(code) {
  if (!code) return "";
  return (
    reasons[code] ??
    (code.startsWith("HTTP_") ? "平台回傳錯誤，請管理員核對介面日誌。" : "請按錯誤碼檢查貨品、店舖設定和銷售接單資料。")
  );
}
