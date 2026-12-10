import { ApplicationError } from "./framework/errors/ApplicationError.js";
import { errorLogFields, includeStackForEnvironment } from "./framework/diagnostics/errorLogFields.js";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { rejectPublishedKeys } from "./framework/configuration/rejectPublishedKeys.js";

dotenv.config({ path: fileURLToPath(new URL("../.env", import.meta.url)) });

let application;

async function bootstrap() {
  const { TZ: zone, NODE_ENV: environment } = process.env;
  const offset = new Date().getTimezoneOffset();
  if ((zone !== "UTC" && zone !== "Etc/UTC") || offset !== 0) {
    const message = `Unsafe process time zone (TZ=${zone ?? "<unset>"}, getTimezoneOffset()=${offset} minutes). ` +
      "MySQL DATE values can shift by a day. Set TZ=UTC and configure the business time zone with APP_TIME_ZONE=Asia/Hong_Kong.";
    if (environment !== "test" && environment !== "development") {
      throw new ApplicationError(message, { code: "UNSAFE_PROCESS_TIME_ZONE" });
    }
    console.warn(message);
  }

  if (environment !== "test") rejectPublishedKeys(process.env);

  const [{ createApplication }, { registerProcessLifecycle }] = await Promise.all([
    import("./framework/application/createApplication.js"),
    import("./framework/application/processLifecycle.js")
  ]);

  application = await createApplication({
    serviceDiscoveryOptions: {
      additionalModuleUrls: [
        new URL("./modules/businessMaster/BusinessMasterService.js", import.meta.url).href,
        new URL("./modules/supplier/SupplierProviderServices.js", import.meta.url).href
      ]
    }
  });
  registerProcessLifecycle({ application });

  const { url } = await application.start();
  console.log(`API listening on ${url}`);

  void import("./modules/purchasing/PurchasingSupplyProjectionService.js")
    .then(({ reconcileRecentPurchasingSupply }) => reconcileRecentPurchasingSupply({
      database: application.services.require("mysqldatabase"),
      time: application.services.require("time"),
      logger: application.logger
    }))
    .catch(async () => {
      try {
        await application.logger.warn("purchasing.supply.startup_failed", "Recent supply reconciliation could not finish", { failedRuns: 1 });
      } catch {
        // The API is already listening even if the reconciliation warning cannot be written.
      }
    });
}

bootstrap().catch(async (error) => {
  const { reportInternalFailure } = await import(
    "./framework/diagnostics/reportInternalFailure.js"
  );

  // 啟動失敗有可能發生在 logger 建立之前（設定錯誤就是最常見的一種），
  // 所以先無條件寫一份到 stderr，再嘗試走正規日誌。
  // 未開始服務請求，訊息不會帶客戶資料；部署人員要靠它知道原因。
  const options = {
    includeMessage: true,
    includeStack: application?.configuration.logging.includeStack ?? includeStackForEnvironment(process.env.NODE_ENV)
  };
  reportInternalFailure("application.startup_failed", error, {}, options);

  if (!application) {
    process.exitCode = 1;
    return;
  }

  await application.logger.error(
    "application.startup_failed",
    "API startup failed",
    {
      error: errorLogFields(error, options)
    }
  );

  const result = await application.shutdown("startup_failure", 1);
  process.exitCode = result.exitCode;
});
