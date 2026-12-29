const PERMISSIONS = [
  { name: "hktvmall.view", description: "查看 HKTVmall 店舖、訂單、執行紀錄及運單狀態" },
  { name: "hktvmall.operation", description: "操作 HKTVmall 訂單及列印運單" },
  { name: "hktvmall.settings", description: "管理 HKTVmall 店舖設定及憑證" },
  { name: "hktvmall.log.view", description: "查看 HKTVmall 介面日誌及訂單原始資料" }
];

export async function up(connection) {
  const now = Date.now();
  for (const { name, description } of PERMISSIONS) {
    await connection.execute(
      "INSERT INTO permissions (name, description, created_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE name = permissions.name",
      [name, description, now]
    );
  }
}
