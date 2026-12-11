export function fulfillmentDependencyFailure(error, { readOnly = false } = {}) {
  const requestId = error?.requestId;
  const reference = typeof requestId === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(requestId)
    ? `（請求識別碼：${requestId}）` : "";
  const message = readOnly
    ? "相關服務暫時不可用，資料未有更改。請稍後重新載入。"
    : "相關服務暫時不可用，未能確認這次操作是否完成。請先查詢原操作，不要重新建立。";
  return { message: message + reference, action: readOnly ? "reload" : "recover", preserveInput: true };
}
