import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createTestDevice } from "../../test-support/testDevice.js";
import { ADMIN, SERVER, childDatabaseEnv, runRunner, scratchDatabase } from "./supplierScratchDatabase.js";
import { createSupplierHarness, PASSWORD } from "./supplierHttpHarness.js";

const nativeTest = process.env.DB_INTEGRATION_TESTS === "1" ? test : test.skip;
const createRoute = { method: "POST", path: "/api/v1/users/create", authType: "jwt-device-password" };
const ttl = 72 * 60 * 60 * 1000;

async function withUsers(t, work) {
  const { name, connection } = await scratchDatabase(t);
  await runRunner(name);
  const h = createSupplierHarness("um-evidence", { database: { database: name, ...ADMIN } });
  try {
    await h.start();
    await work(h, connection, name);
  } finally {
    await h.stop();
  }
}

async function approveDevice(db, id) {
  const device = await createTestDevice();
  const now = Date.now();
  await db.execute("INSERT INTO user_devices (user_id,device_id,public_key,label,status,requested_at,requested_ip,requested_ua,reviewed_at) VALUES (?,?,?,'fixture','approved',?,'','',?)",
    [id, device.deviceId, device.publicKeyDer, now, now]);
  return device;
}

async function signIn(h, device, username, password) {
  const path = "/api/v1/user/login";
  const body = JSON.stringify({ username, password });
  const response = await fetch(h.url + path, { method: "POST", headers: await device.headers({ method: "POST", path, body }), body });
  assert.equal(response.status, 200);
  return (await response.json()).data.token;
}

nativeTest("UM-a all three password paths enforce the length and case boundaries with a 72-hour temporary password and the first-login route exceptions", async t => {
  await withUsers(t, async (h, db) => {
    const admin = await h.makeUser("admin", ["user.mgmt"]);
    const shortest = "Aa" + "1".repeat(10), longest = "Bb" + "2".repeat(198);
    const create = (username, password) => h.send(admin, createRoute, { body: { username, newUserPassword: password } });
    const bad = ["Aa" + "1".repeat(9), "a".repeat(12), "A".repeat(12), longest + "X"];
    for (const password of bad) assert.equal((await create("refused", password)).status, 400);
    assert.deepEqual((await db.query("SELECT id FROM users WHERE username='refused'"))[0], []);
    const name = "new-user";
    const first = await create(name, shortest);
    assert.equal(first.status, 201);
    assert.equal((await create("long-password", longest)).status, 201);
    const id = first.json.data.id;
    const checkTtl = async column => {
      const [[row]] = await db.execute("SELECT created_at, updated_at, temporary_password_expires_at FROM users WHERE id=?", [id]);
      assert.equal(Number(row.temporary_password_expires_at) - Number(row[column]), ttl);
    };
    await checkTtl("created_at");
    const reset = password => h.send(admin, { ...createRoute, path: "/api/v1/users/" + id + "/password/reset" },
      { body: { newUserPassword: password, reason: "Password boundary acceptance" } });
    for (const password of bad) assert.equal((await reset(password)).status, 400);
    for (const password of [longest, shortest]) {
      assert.equal((await reset(password)).status, 200);
      await checkTtl("updated_at");
    }
    const device = await approveDevice(db, id);
    let token = await signIn(h, device, name, shortest);
    const call = async (method, path, body) => {
      const encoded = body === undefined ? undefined : JSON.stringify(body);
      const proof = method === "POST" ? await device.headers({ method, path, body: encoded, token }) : {};
      const response = await fetch(h.url + path, { method, headers: { ...proof, Authorization: "Bearer " + token }, body: encoded });
      const json = await response.json();
      return { status: response.status, code: json.error?.code, json };
    };
    const me = await call("GET", "/api/v1/user/me");
    assert.equal(me.status, 200);
    assert.equal(me.json.data.mustChangePassword, true);
    assert.equal((await call("GET", "/api/v1/users")).code, "PASSWORD_CHANGE_REQUIRED");
    const refreshed = await call("POST", "/api/v1/user/token/refresh");
    assert.equal(refreshed.status, 200, refreshed.code);
    token = refreshed.json.data.token;
    assert.equal((await call("POST", "/api/v1/user/logout", {})).status, 200);
    token = await signIn(h, device, name, shortest);
    const change = (current, next) => call("POST", "/api/v1/user/password/change", { password: current, newPassword: next });
    for (const password of bad) assert.equal((await change(shortest, password)).status, 400);
    const changed = await change(shortest, longest);
    assert.equal(changed.status, 200, changed.code);
    token = await signIn(h, device, name, longest);
    assert.equal((await change(longest, shortest)).status, 200);
    token = await signIn(h, device, name, shortest);
    assert.equal((await call("GET", "/api/v1/user/me")).json.data.mustChangePassword, false);
  });
});

nativeTest("UM-b audit failure rolls back a user edit and a retained audit keeps the deleted operator name without credentials", async t => {
  await withUsers(t, async (h, db) => {
    const admin = await h.makeUser("admin", ["user.mgmt"]);
    const target = await h.makeUser("target", []);
    const route = { method: "POST", path: "/api/v1/users/" + target.userId + "/update" };
    const [before] = await db.execute("SELECT display_name,updated_at FROM users WHERE id=?", [target.userId]);
    await db.query("CREATE TRIGGER fail_um_audit BEFORE INSERT ON user_audit_logs FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture audit failure'");
    const failed = await h.send(admin, route, { body: { displayName: "Edited target" } });
    assert.equal(failed.status, 500);
    assert.deepEqual((await db.execute("SELECT display_name,updated_at FROM users WHERE id=?", [target.userId]))[0], before);
    assert.deepEqual((await db.execute("SELECT id FROM user_audit_logs WHERE actor_user_id=?", [admin.userId]))[0], []);
    await db.query("DROP TRIGGER fail_um_audit");
    const ok = await h.send(admin, route, { body: { displayName: "Edited target" } });
    assert.equal(ok.status, 200);
    const sensitive = "Unique-" + randomUUID() + "-Aa";
    const created = await h.send(admin, createRoute, { body: { username: "retained", newUserPassword: sensitive } });
    assert.equal(created.status, 201);
    await db.execute("DELETE FROM users WHERE id=?", [admin.userId]);
    const [audit] = await db.execute("SELECT * FROM user_audit_logs WHERE actor_username=? ORDER BY id", [admin.username]);
    assert.deepEqual(audit.map(row => [row.action, row.actor_user_id]), [["user.update", null], ["user.create", null]]);
    const observable = [failed.text, ok.text, created.text, JSON.stringify(audit)];
    for (const profile of ["system", "requests"]) {
      const dir = path.join(h.logRoot, profile);
      for (const file of await readdir(dir)) observable.push(await readFile(path.join(dir, file), "utf8"));
    }
    for (const value of [sensitive, PASSWORD, admin.token]) {
      assert.ok(observable.every(text => !text.includes(value)), "raw credential in observable output");
    }
  });
});

nativeTest("UM-c partially applied UM migrations converge and audited break-glass restores a usable sole administrator", async t => {
  const { name, connection: db } = await scratchDatabase(t);
  await runRunner(name);
  const ddl = "migrations/0006_add_user_password_columns.js", seed = "migrations/0008_seed_user_management_permissions.js";
  await db.execute("DELETE FROM fr_schema_migrations WHERE name IN (?,?)", [ddl, seed]);
  await db.query("ALTER TABLE users DROP COLUMN temporary_password_expires_at");
  await db.query("DELETE rp FROM role_permissions rp JOIN roles r ON r.id=rp.role_id JOIN permissions p ON p.id=rp.permission_id WHERE r.name='system-admin' AND p.name='user.mgmt'");
  await runRunner(name);
  await runRunner(name);
  const [ledger] = await db.execute("SELECT name FROM fr_schema_migrations WHERE name IN (?,?) ORDER BY name", [ddl, seed]);
  assert.deepEqual(ledger.map(row => row.name), [ddl, seed]);
  const [columns] = await db.query("SHOW COLUMNS FROM users WHERE Field IN ('must_change_password','temporary_password_expires_at')");
  assert.equal(columns.length, 2);
  const [grants] = await db.query("SELECT p.name FROM role_permissions rp JOIN permissions p ON rp.permission_id=p.id JOIN roles r ON rp.role_id=r.id WHERE r.name='system-admin' AND p.name IN ('user.mgmt','role.mgmt','device.mgmt') ORDER BY p.name");
  assert.deepEqual(grants.map(row => row.name), ["device.mgmt", "role.mgmt", "user.mgmt"]);
  const username = "recovery-admin", password = randomUUID() + "Aa";
  function cli(script, args, input) {
    const result = spawnSync(process.execPath, ["scripts/" + script + ".js", ...args], {
      cwd: SERVER, env: { ...process.env, ...childDatabaseEnv(name) }, input, encoding: "utf8"
    });
    assert.equal(result.status, 0, result.stderr);
  }
  cli("createUser", [username], password);
  const [[actor]] = await db.execute("SELECT id FROM users WHERE username=?", [username]);
  await db.execute("UPDATE users SET status='disabled', failed_login_attempts=5, locked_until=? WHERE id=?", [Date.now() + 60000, actor.id]);
  const reason = "Isolated sole administrator recovery";
  cli("grantRole", [username, "system-admin", "--reason", reason]);
  const [[restored]] = await db.execute("SELECT status, failed_login_attempts, locked_until FROM users WHERE id=?", [actor.id]);
  assert.deepEqual(restored, { status: "active", failed_login_attempts: 0, locked_until: null });
  const [audit] = await db.execute("SELECT actor_user_id, actor_username, target_label, reason FROM user_audit_logs WHERE target_id=? AND action='user.roles' AND reason=?", [actor.id, reason]);
  assert.equal(audit.length, 1);
  assert.match(audit[0].actor_username, /^cli:.+/);
  assert.equal(audit[0].actor_user_id, null);
  assert.equal(audit[0].target_label, username);
  const h = createSupplierHarness("um-recovery", { database: { database: name, ...ADMIN } });
  try {
    await h.start();
    const device = await approveDevice(db, actor.id);
    const token = await signIn(h, device, username, password);
    assert.equal((await h.send({ token }, { method: "GET", path: "/api/v1/users" })).status, 200);
  } finally {
    await h.stop();
  }
});
