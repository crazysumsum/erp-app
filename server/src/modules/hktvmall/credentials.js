import { createCipheriv, createDecipheriv, createPrivateKey, randomBytes, sign } from "node:crypto";
import { unavailableKey } from "../../../config/hktvmall.js";
import { ApplicationError } from "../../framework/errors/ApplicationError.js";

const context = (row) => Buffer.from(`hktvmall:credentials:${row.id}:${row.crypto_context}`);

export function encryptCredentials(config, row, { uuid, privateKey }) {
  const data = Buffer.from(JSON.stringify({ uuid, privateKey }));
  try {
    if (
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(uuid) ||
      data.length > 8192 ||
      createPrivateKey(privateKey).asymmetricKeyType !== "rsa"
    )
      throw new Error();
  } catch {
    throw new ApplicationError("請檢查 UUID 和 RSA 私鑰格式", { code: "HKTVMALL_INVALID_SECRET", statusCode: 400 });
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", config.key(config.activeKeyId), iv);
  cipher.setAAD(context(row));
  return {
    credential_ciphertext: Buffer.concat([cipher.update(data), cipher.final()]),
    credential_iv: iv,
    credential_auth_tag: cipher.getAuthTag(),
    encryption_key_id: config.activeKeyId
  };
}

export function decryptCredentials(config, row) {
  try {
    const cipher = createDecipheriv("aes-256-gcm", config.key(row.encryption_key_id), row.credential_iv);
    cipher.setAAD(context(row));
    cipher.setAuthTag(row.credential_auth_tag);
    return JSON.parse(Buffer.concat([cipher.update(row.credential_ciphertext), cipher.final()]).toString());
  } catch {
    throw unavailableKey();
  }
}

export function signToken({ uuid, privateKey }, now) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = { sub: "shoalter", name: "shoalter", iat: Math.floor(now / 1000), "x-api-key": uuid };
  const content = encode({ alg: "RS256", typ: "JWT" }) + "." + encode(claims);
  try {
    return content + "." + sign("RSA-SHA256", Buffer.from(content), privateKey).toString("base64url");
  } catch {
    throw unavailableKey();
  }
}
