import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { hktvmallConfig } from "../../config/hktvmall.js";
import { encryptCredentials, decryptCredentials } from "../../src/modules/hktvmall/credentials.js";

test("HKTVmall live origin requires explicit opt-in and keys must be independent", () => {
  const live = "https://merchant-oapi.shoalter.com";
  const env = { NODE_ENV: "production", HKTVMALL_API_BASE_URL: live };
  assert.equal(hktvmallConfig(env).origin, null);
  env.HKTVMALL_ALLOW_LIVE_API = "true";
  assert.equal(hktvmallConfig(env).origin, live);
  for (const bad of ["", live + "/api", live + ".invalid", "http://127.0.0.1@other.invalid", "http://localhost.invalid"]) {
    assert.equal(hktvmallConfig({ ...env, HKTVMALL_API_BASE_URL: bad }).origin, null);
  }
  const keys = JSON.stringify({ k: randomBytes(32).toString("base64") });
  assert.throws(
    () =>
      hktvmallConfig({
        HKTVMALL_CREDENTIAL_ACTIVE_KEY_ID: "k",
        HKTVMALL_CREDENTIAL_ENCRYPTION_KEYS: keys,
        SUPPLIER_BANK_ENCRYPTION_KEYS: keys
      }).key("k"),
    { code: "HKTVMALL_KEY_UNAVAILABLE" }
  );
});

test("HKTVmall credentials require RSA and UUID and are bound to the store and context", () => {
  const key = randomBytes(32);
  const config = { activeKeyId: "k", key: () => key };
  const row = { id: 1, crypto_context: randomUUID() };
  const secret = {
    uuid: randomUUID(),
    privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs8" })
  };
  for (const bad of [
    { ...secret, uuid: "bad" },
    { ...secret, privateKey: "bad" }
  ]) {
    assert.throws(() => encryptCredentials(config, row, bad), { code: "HKTVMALL_INVALID_SECRET" });
  }
  Object.assign(row, encryptCredentials(config, row, secret));
  assert.deepEqual(decryptCredentials(config, row), secret);
  for (const change of [{ id: 2 }, { crypto_context: randomUUID() }, { credential_auth_tag: Buffer.alloc(16) }]) {
    assert.throws(() => decryptCredentials(config, { ...row, ...change }), { code: "HKTVMALL_KEY_UNAVAILABLE" });
  }
  assert.throws(() => decryptCredentials({ key: () => randomBytes(32) }, row), { code: "HKTVMALL_KEY_UNAVAILABLE" });
});
