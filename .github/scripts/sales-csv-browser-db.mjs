import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import process from "node:process";
import mysql from "mysql2/promise";

const [program, ...args] = process.argv.slice(2);
assert.ok(program, "Pass the approved Sales CSV browser command");
const { DB_SOCKET_PATH: socketPath, DB_ADMIN_USER: user, DB_ADMIN_PASSWORD: password } = process.env;
assert.ok(socketPath && user && password !== undefined, "Sales CSV browser requires the owned MySQL socket and admin");

const database = `erp_sales_p3_${randomBytes(12).toString("hex")}_t038`;
const connection = await mysql.createConnection({ socketPath, user, password });
let created = false;
try {
  await connection.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  created = true;
  const env = { ...process.env, DB_NAME: database, DB_USER: user, DB_PASSWORD: password, DB_SSL_ENABLED: "false" };
  execFileSync("npm", ["run", "migrate", "--workspace", "server"], { env, stdio: "inherit" });
  execFileSync(program, args, { env, stdio: "inherit" });
} finally {
  try {
    if (created) await connection.query(`DROP DATABASE \`${database}\``);
  } finally {
    await connection.end();
  }
}
