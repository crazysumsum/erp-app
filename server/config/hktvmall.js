import { ApplicationError } from "../src/framework/errors/ApplicationError.js";

function allowedOrigin(env) {
  const base = env.HKTVMALL_API_BASE_URL?.trim().replace(/\/$/, "");
  if (base === "https://merchant-oapi.shoalter.com" && env.HKTVMALL_ALLOW_LIVE_API === "true") return base;
  if (/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base) && Number(base.split(":")[2]) <= 65535) return base;
  return null;
}

export function unavailableKey() {
  return new ApplicationError("店舖憑證無法使用，請聯絡管理員", { code: "HKTVMALL_KEY_UNAVAILABLE", statusCode: 503 });
}

export function hktvmallConfig(env = process.env) {
  const activeKeyId = env.HKTVMALL_CREDENTIAL_ACTIVE_KEY_ID;
  const keys = new Map();
  try {
    const reserved = ["SUPPLIER_BANK", "CUSTOMER_BANK"].flatMap((prefix) =>
      ["ENCRYPTION", "LOOKUP"].flatMap((type) => Object.values(JSON.parse(env[prefix + "_" + type + "_KEYS"] || "{}")))
    );
    for (const [id, value] of Object.entries(JSON.parse(env.HKTVMALL_CREDENTIAL_ENCRYPTION_KEYS || "{}"))) {
      const bytes = Buffer.from(value, "base64");
      if (
        !/^[A-Za-z0-9._-]{1,50}$/.test(id) ||
        bytes.length !== 32 ||
        bytes.toString("base64") !== value ||
        reserved.some((other) => bytes.equals(Buffer.from(other, "base64")))
      )
        throw unavailableKey();
      keys.set(id, bytes);
    }
  } catch {
    keys.clear();
  }
  return {
    origin: allowedOrigin(env),
    autoPullEnabled: env.HKTVMALL_AUTO_PULL_ENABLED === "true",
    activeKeyId,
    key(id) {
      if (!keys.has(activeKeyId) || !keys.has(id)) throw unavailableKey();
      return keys.get(id);
    }
  };
}
