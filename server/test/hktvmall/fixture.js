import { createServer } from "node:http";
import { generateKeyPairSync, randomBytes, randomUUID, verify } from "node:crypto";

export async function fakeMall() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const secret = { uuid: randomUUID(), privateKey: privateKey.export({ format: "pem", type: "pkcs8" }) };
  const calls = [];
  const responses = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const [header, payload, signature] = req.headers["x-auth-token"].split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url"));
    const valid =
      verify("RSA-SHA256", Buffer.from(header + "." + payload), publicKey, Buffer.from(signature, "base64url")) &&
      JSON.parse(Buffer.from(header, "base64url")).alg === "RS256" &&
      claims["x-api-key"] === secret.uuid &&
      claims.sub === "shoalter" &&
      claims.name === "shoalter" &&
      Number.isInteger(claims.iat) &&
      Object.keys(claims).length === 4 &&
      req.headers.platformcode === "HKTV" &&
      req.headers.businesstype === "eCommerce";
    calls.push({ valid, method: req.method, path: req.url, body: text && JSON.parse(text), code: req.headers.storecode });
    const reply = responses.shift();
    await reply?.beforeReply?.();
    if (reply === "timeout") return;
    if (reply === "disconnect") return req.socket.destroy();
    res.writeHead(valid ? reply?.status ?? 200 : 401, reply?.headers);
    res.end(JSON.stringify(reply?.body ?? { code: "success", data: [{ storefrontStoreCode: req.headers.storecode }] }));
  });
  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const env = {
    HKTVMALL_AUTO_PULL_ENABLED: "false",
    HKTVMALL_API_BASE_URL: "http://127.0.0.1:" + server.address().port,
    HKTVMALL_CREDENTIAL_ACTIVE_KEY_ID: "test",
    HKTVMALL_CREDENTIAL_ENCRYPTION_KEYS: JSON.stringify({ test: randomBytes(32).toString("base64") })
  };
  return {
    secret,
    calls,
    responses,
    env,
    close: () => {
      server.close();
      server.closeAllConnections();
    }
  };
}

export async function seedSettings(db) {
  const [customer] = await db.execute(
    "INSERT INTO customers (customer_code,customer_code_key,legal_name,legal_name_key,status,created_at,updated_at) VALUES ('HKT','hkt','Mall Customer','mall customer','active',1,1)"
  );
  const [warehouse] = await db.execute(
    "INSERT INTO inventory_warehouses (warehouse_code,normalized_code,warehouse_name,status,created_at,updated_at) VALUES ('HKTEST','hktest','Mall Warehouse','ACTIVE',1,1)"
  );
  const [category] = await db.execute("INSERT INTO item_categories (name,created_at,updated_at) VALUES ('Mall Category',1,1)");
  const [uom] = await db.execute("INSERT INTO item_uoms (code,name,created_at,updated_at) VALUES ('HKTEST','Mall Piece',1,1)");
  return {
    storeCode: "H8888881",
    storeName: "Test Shop",
    customerId: customer.insertId,
    warehouseId: warehouse.insertId,
    autoSkuCategoryId: category.insertId,
    autoSkuUomId: uom.insertId,
    orderPullIntervalMinutes: 5,
    waybillPullIntervalMinutes: 10,
    waybillPaperSize: "A5"
  };
}
