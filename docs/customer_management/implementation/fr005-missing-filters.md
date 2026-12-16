# FR-005 · 客戶清單缺資料篩選

第二期分支，基線 `a9afd03f`。本說明記錄 [FR-LIST-005](../01_requirement_spec.md) 的實作決定，不變更第一期範圍或 UAT 結論。

原需求的七項中，「缺附件」拆為「缺一般附件」與「缺銀行證明」，共八項。這樣每個條件對不同讀者都有固定含義。若某客戶只有一份有效銀行證明，所有可讀客戶者都能以「缺一般附件」找到他。具銀行查看權的人用「缺銀行證明」則找不到他。

| `missing` | 符合缺漏的條件 |
| --- | --- |
| `shippingDefault` | 沒有有效的預設送貨地址 |
| `billingDefault` | 沒有有效的預設帳單地址 |
| `contactDefault` | 沒有有效的預設一般聯絡人 |
| `paymentTerm` | 沒有預設付款條件 |
| `credit` | 未建信用政策，零額度仍屬已建立 |
| `bank` | 沒有有效銀行帳戶 |
| `generalAttachment` | 沒有有效的 `general` 附件 |
| `bankProof` | 沒有有效的 `bank_sensitive` 且文件類型為 `bank_proof` 的附件 |

地址、聯絡人、帳戶與附件只計 `active`。停用的一般附件仍算缺漏。各條件限同一客戶，清單總數、分頁及匯出使用相同交集。單選可傳字串，多選使用不重複的陣列，網址重複使用 `missing` 參數。例如 `?missing=paymentTerm&missing=generalAttachment` 只列兩者都缺的客戶。套用或清除進階篩選回到第一頁，既有封存規則不變。

清單沿用 `customer.view`，匯出另須既有管理權與密碼確認。`bank` 和 `bankProof` 另需 `customer.bank.view`。無權者看不到這兩個選項，直接請求會收到 403。清單與匯出依交易內重查的權限判定。已儲存的匯出依原篩選重查，包括工作重放、完成、復原、詳情及讀檔前後。CSV 欄位不變，不傳銀行或附件明細。不改資料庫、角色或權限設定。
