const PERMISSION = { name: "inventory.cost.view", description: "查看庫存估值及成本" };

export async function up(connection) {
  await connection.execute(
    "INSERT INTO permissions (name, description, created_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE name = permissions.name",
    [PERMISSION.name, PERMISSION.description, Date.now()]
  );
}
