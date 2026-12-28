import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ServiceContainer } from "../src/framework/services/ServiceContainer.js";
import { discoverServiceDefinitions } from "../src/framework/services/serviceDiscovery.js";

function definition(ServiceClass) {
  return Object.freeze({
    ...ServiceClass.service,
    eager: ServiceClass.service.eager !== false,
    ServiceClass,
    moduleUrl: `virtual:${ServiceClass.name}`
  });
}

async function javascriptFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      files.push(...(await javascriptFiles(entryPath)));
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      files.push(entryPath);
    }
  }

  return files;
}

test("service container initializes singleton dependencies once and shuts down in reverse order", async () => {
  const events = [];

  class LoggingService {
    static service = {
      name: "logging",
      lifecycle: "singleton",
      dependencies: []
    };

    constructor() {
      events.push("construct:logging");
    }

    async initialize() {
      events.push("initialize:logging");
    }

    async shutdown() {
      events.push("shutdown:logging");
    }
  }

  class OrderService {
    static service = {
      name: "order",
      lifecycle: "singleton",
      dependencies: ["logging"]
    };

    constructor({ services }) {
      this.logging = services.require("logging");
      events.push("construct:order");
    }

    async initialize() {
      events.push("initialize:order");
    }

    async shutdown() {
      events.push("shutdown:order");
    }
  }

  const container = new ServiceContainer({
    definitions: [definition(OrderService), definition(LoggingService)]
  });
  await container.initialize();

  assert.equal(container.require("order"), await container.resolve("order"));
  assert.equal(container.require("order").logging, container.require("logging"));

  const result = await container.shutdown();
  assert.equal(result.closed, true);
  assert.deepEqual(events, [
    "construct:logging",
    "initialize:logging",
    "construct:order",
    "initialize:order",
    "shutdown:order",
    "shutdown:logging"
  ]);
});

test("service container rejects missing and circular dependencies", () => {
  class MissingDependencyService {
    static service = {
      name: "missingDependency",
      lifecycle: "singleton",
      dependencies: ["unknown"]
    };
  }

  assert.throws(
    () => new ServiceContainer({ definitions: [definition(MissingDependencyService)] }),
    /missing dependency/
  );

  class FirstService {
    static service = {
      name: "first",
      lifecycle: "singleton",
      dependencies: ["second"]
    };
  }

  class SecondService {
    static service = {
      name: "second",
      lifecycle: "singleton",
      dependencies: ["first"]
    };
  }

  assert.throws(
    () =>
      new ServiceContainer({
        definitions: [definition(FirstService), definition(SecondService)]
      }),
    /Circular service dependency/
  );
});

test("service discovery finds the built-in public services", async () => {
  const definitions = await discoverServiceDefinitions();
  const summary = definitions.map(({ name, lifecycle, dependencies }) => ({
    name,
    lifecycle,
    dependencies: [...dependencies]
  }));

  assert.deepEqual(summary, [
    {
      // 簽發與驗證 JWT 的服務。策略只負責從 header 取出 token，密鑰留在這裡。
      name: "jwt",
      lifecycle: "singleton",
      dependencies: []
    },
    {
      // 認證策略也是一般 service，因此出現在這份清單裡。
      name: "auth.jwt",
      lifecycle: "singleton",
      // 撤銷檢查在策略裡，不在 jwt service 裡：jwt 保持零依賴，簽發與驗證
      // 不該被綁上資料庫。
      dependencies: ["jwt", "tokenRevocation", "time", "logging"]
    },
    {
      // JWT 加設備簽章：繼承 auth.jwt 的 JWT 驗證與撤銷檢查，多要求請求本身
      // 由簽發這個 token 的那台已核准設備發出。目前只有續期在用。
      name: "auth.jwtDevice",
      lifecycle: "singleton",
      dependencies: ["jwt", "tokenRevocation", "deviceBinding", "time", "logging"]
    },
    {
      // 疊上密碼再確認的 auth.jwtDevice：JWT + 已核准設備的簽章 + 當下的密碼，
      // 三者齊備才放行。給能提權的端點用（建立用戶、配角色、配權限、重設
      // 密碼）。
      name: "auth.jwtDevicePassword",
      lifecycle: "singleton",
      dependencies: ["jwt", "tokenRevocation", "deviceBinding", "mysqldatabase", "time", "logging"]
    },
    {
      // JWT 加密碼再確認：同一個模式的另一個實例，第二因子換成密碼。給改密碼
      // 這類「已登入但要再次確認身份」的高風險端點用。
      name: "auth.jwtPassword",
      lifecycle: "singleton",
      dependencies: ["jwt", "tokenRevocation", "mysqldatabase", "time", "logging"]
    },
    {
      // 自己不記錄任何東西，但 BaseAuthStrategy 會取用 logging。
      name: "auth.public",
      lifecycle: "singleton",
      dependencies: ["logging"]
    },
    {
      // 啟動時比對程式碼裡的權限目錄與 permissions 表，缺項就拒絕啟動。
      // eager，所以它在這份清單裡出現就代表它真的會在每次啟動時跑。
      name: "permissionCatalogue",
      lifecycle: "singleton",
      dependencies: ["mysqldatabase", "logging"]
    },
    {
      name: "context",
      lifecycle: "singleton",
      dependencies: ["time"]
    },
    {
      name: "customer.references",
      lifecycle: "singleton",
      dependencies: []
    },
    {
      name: "job.customerAttachmentRecovery",
      lifecycle: "singleton",
      dependencies: ["scheduler", "mysqldatabase", "time", "filetypes"]
    },
    {
      name: "job.customerImportWorker",
      lifecycle: "singleton",
      dependencies: ["scheduler", "mysqldatabase", "logging", "time"]
    },
    {
      // 設備綁定：驗證請求確實由某一台已綁定的設備發出。續期靠它，所以它是
      // 認證路徑的一部分，而不是附加功能。
      name: "deviceBinding",
      lifecycle: "singleton",
      dependencies: ["mysqldatabase", "logging", "time"]
    },
    {
      name: "job.deviceBindingPurge",
      lifecycle: "singleton",
      dependencies: ["scheduler", "deviceBinding"]
    },
    {
      name: "filetypes",
      lifecycle: "singleton",
      dependencies: []
    },
    { name: "fulfillmentOpenMatter", lifecycle: "singleton", dependencies: ["mysqldatabase"] },
    { name: "job.fulfillmentConfirmationRecovery", lifecycle: "singleton", dependencies: ["scheduler", "mysqldatabase", "time", "logging"] },
    { name: "fulfillment.shipmentConfirmation", lifecycle: "singleton", dependencies: ["mysqldatabase", "time", "logging"] },
    { name: "job.fulfillmentReversalRecovery", lifecycle: "singleton", dependencies: ["scheduler", "mysqldatabase", "time", "logging"] },
    { name: "job.hktvmall", lifecycle: "singleton", dependencies: ["scheduler", "mysqldatabase", "time", "logging", "salesJobs"] },
    {
      // 共享 store 需要注入 mysqldatabase——那正是它必須是 service 的原因。
      name: "idempotency",
      lifecycle: "singleton",
      dependencies: ["mysqldatabase", "logging", "context", "time"]
    },
    {
      // 每個 job 緊接在它服務的 service 後面，因為它就住在那個 service 的
      // jobs/ 子目錄裡，而自發現是按模組路徑排序的。這份清單的順序本身就說明
      // 了工作屬於誰。
      //
      // cluster scope：idempotency 表是所有實例共用的，每台都掃一次只是重複
      // 同一個 DELETE。
      name: "job.idempotencyPurge",
      lifecycle: "singleton",
      dependencies: ["scheduler", "idempotency"]
    },
    {
      // 清理已終結（invalid／completed／failed／cancelled）、滿 1 年保留期
      // 嘅 Import 原始檔／結果檔。cluster scope：import 根目錄同樣是所有
      // 實例共用的儲存磁碟區，理由跟 job.itemMediaCleanup 一致。
      name: "job.itemImportFileCleanup",
      lifecycle: "singleton",
      dependencies: ["scheduler", "mysqldatabase", "logging", "time"]
    },
    {
      // CSV 匯入嘅 preflight validation。冇 cluster scope：job 之間嘅互斥由
      // item_import_jobs 自己嘅 lease_owner／lease_until compare-and-set 做到
      // （同一個 job 只有一個 owner），唔靠 scheduler 嘅 cluster lease，多個
      // 實例各自 tick 反而可以並行處理唔同嘅 job。
      name: "job.itemImportWorker",
      lifecycle: "singleton",
      dependencies: ["scheduler", "mysqldatabase", "logging", "time"]
    },
    {
      // 掃受控 Item media 根目錄，清走 DB 已經沒有引用、超過 grace period 的
      // 檔案。cluster scope：media 根目錄是所有實例共用的儲存磁碟區，每個
      // 實例各掃一次只是重複讀同一個目錄同同一張表。
      name: "job.itemMediaCleanup",
      lifecycle: "singleton",
      dependencies: ["scheduler", "mysqldatabase", "logging", "time"]
    },
    {
      name: "logging",
      lifecycle: "singleton",
      dependencies: ["time"]
    },
    {
      // jobs/ 就在 src/services/ 底下，所以定時工作被同一套自發現載入，
      // 不需要第四套機制。
      name: "job.logRetention",
      lifecycle: "singleton",
      dependencies: ["scheduler", "logging"]
    },
    {
      name: "mysqldatabase",
      lifecycle: "singleton",
      dependencies: ["logging", "context"]
    },
    {
      // 限流器是 service，中間件只是它的產出。框架用 get() 取它，所以停用之後
      // 應用照常啟動，只是不掛限流。
      name: "requestLimiter",
      lifecycle: "singleton",
      dependencies: ["logging", "time"]
    },
    {
      // 排程器依賴被隔離在葉子裡：掛在限流器身上的話，停用排程器會讓限流器
      // 建構失敗，而框架用 get() 取限流器——等於靜默地關掉限流。
      name: "job.rateLimitPurge",
      lifecycle: "singleton",
      dependencies: ["scheduler", "requestLimiter"]
    },
    {
      name: "salesJobs",
      lifecycle: "singleton",
      dependencies: ["mysqldatabase", "time", "logging"]
    },
    {
      name: "job.salesBackorderAllocation",
      lifecycle: "singleton",
      dependencies: ["scheduler", "salesJobs"]
    },
    {
      name: "job.salesConfirmationRecovery",
      lifecycle: "singleton",
      dependencies: ["scheduler", "salesJobs"]
    },
    {
      name: "job.salesExport",
      lifecycle: "singleton",
      dependencies: ["scheduler", "salesJobs"]
    },
    {
      name: "job.salesFileRetention",
      lifecycle: "singleton",
      dependencies: ["scheduler", "salesJobs", "mysqldatabase", "time", "logging"]
    },
    {
      name: "job.salesImport",
      lifecycle: "singleton",
      dependencies: ["scheduler", "salesJobs"]
    },
    {
      name: "job.salesQuotationExpiry",
      lifecycle: "singleton",
      dependencies: ["scheduler", "salesJobs"]
    },
    {
      name: "scheduler",
      lifecycle: "singleton",
      dependencies: ["logging", "time", "mysqldatabase"]
    },
    {
      // 排程器唯一自己的 job：發佈自己的統計。執行別人的工作不是它的事，但
      // 公開自己的狀態是。
      //
      // instance scope：每個實例都必須回報自己，換成 cluster 就只剩 leader
      // 那一台有資料，而「哪一台不健康」正是這張表要回答的問題。
      name: "job.schedulerStatsFlush",
      lifecycle: "singleton",
      dependencies: ["scheduler", "logging", "mysqldatabase"]
    },
    {
      // Supplier import 執行（T42）。冇 cluster scope：互斥靠 supplier_import_jobs 自己嘅
      // lease compare-and-set，同 job.itemImportWorker 一樣。
      name: "job.supplierImportWorker",
      lifecycle: "singleton",
      dependencies: ["scheduler", "mysqldatabase", "logging", "time"]
    },
    {
      // Supplier import 檔案保留期（T48）。cluster scope：所有實例共用同一個 import root；
      // 用 worker 開機驗過嘅 root。
      name: "job.supplierImportFilePurge",
      lifecycle: "singleton",
      dependencies: ["scheduler", "mysqldatabase", "logging", "time", "job.supplierImportWorker"]
    },
    {
      // Supplier 營運指標同告警（T50，HD-083）：每 5 分鐘，cluster scope。
      name: "job.supplierMetrics",
      lifecycle: "singleton",
      dependencies: ["scheduler", "mysqldatabase", "logging", "time"]
    },
    {
      name: "time",
      lifecycle: "singleton",
      dependencies: []
    },
    {
      name: "tokenRevocation",
      lifecycle: "singleton",
      dependencies: ["mysqldatabase", "logging", "time"]
    },
    {
      // instance scope：快照在每個實例自己的記憶體裡，每一台都得自己刷新。
      name: "job.tokenRevocationRefresh",
      lifecycle: "singleton",
      dependencies: ["scheduler", "tokenRevocation", "logging"]
    }
  ]);
});

test("service discovery rejects duplicate service names", async () => {
  class FirstService {
    static service = {
      name: "duplicate",
      lifecycle: "singleton",
      dependencies: []
    };
  }

  class SecondService {
    static service = {
      name: "duplicate",
      lifecycle: "singleton",
      dependencies: []
    };
  }

  await assert.rejects(
    () =>
      discoverServiceDefinitions({
        moduleUrls: ["virtual:first", "virtual:second"],
        moduleLoader: async (url) =>
          url === "virtual:first" ? { FirstService } : { SecondService }
      }),
    /Duplicate service name/
  );
});

test("service container rolls initialized services back when startup fails", async () => {
  const events = [];

  class ReadyService {
    static service = {
      name: "ready",
      lifecycle: "singleton",
      dependencies: []
    };

    async initialize() {
      events.push("initialize:ready");
    }

    async shutdown() {
      events.push("shutdown:ready");
    }
  }

  class FailingService {
    static service = {
      name: "failing",
      lifecycle: "singleton",
      dependencies: ["ready"]
    };

    async initialize() {
      events.push("initialize:failing");
      throw new Error("startup failed");
    }

    async shutdown() {
      events.push("shutdown:failing");
    }
  }

  const container = new ServiceContainer({
    definitions: [definition(ReadyService), definition(FailingService)]
  });

  await assert.rejects(() => container.initialize(), /startup failed/);
  assert.deepEqual(events, [
    "initialize:ready",
    "initialize:failing",
    "shutdown:failing",
    "shutdown:ready"
  ]);
});

test("request and transient services remain isolated inside service scopes", async () => {
  let requestInstances = 0;
  let transientInstances = 0;
  let requestShutdowns = 0;
  let transientShutdowns = 0;

  class SharedService {
    static service = {
      name: "shared",
      lifecycle: "singleton",
      dependencies: []
    };
  }

  class TransientService {
    static service = {
      name: "transientValue",
      lifecycle: "transient",
      dependencies: ["shared"]
    };

    constructor({ services }) {
      this.shared = services.require("shared");
      this.instanceNumber = ++transientInstances;
    }

    async shutdown() {
      transientShutdowns += 1;
    }
  }

  class RequestService {
    static service = {
      name: "requestValue",
      lifecycle: "request",
      dependencies: ["shared", "transientValue"]
    };

    constructor({ services }) {
      this.shared = services.require("shared");
      this.transient = services.require("transientValue");
      this.instanceNumber = ++requestInstances;
    }

    async shutdown() {
      requestShutdowns += 1;
    }
  }

  const container = new ServiceContainer({
    definitions: [
      definition(RequestService),
      definition(TransientService),
      definition(SharedService)
    ]
  });
  await container.initialize();
  const firstScope = container.createScope();
  const secondScope = container.createScope();
  const first = await firstScope.resolve("requestValue");
  const firstAgain = await firstScope.resolve("requestValue");
  const second = await secondScope.resolve("requestValue");

  assert.equal(first, firstAgain);
  assert.notEqual(first, second);
  assert.equal(first.shared, container.require("shared"));
  assert.equal(requestInstances, 2);
  assert.equal(transientInstances, 2);
  assert.equal(container.get("requestValue"), undefined);

  assert.equal((await firstScope.shutdown()).closed, true);
  assert.equal((await secondScope.shutdown()).closed, true);
  assert.equal(requestShutdowns, 2);
  assert.equal(transientShutdowns, 2);
});

test("service resolution automatically uses the active asynchronous request scope", async () => {
  class RequestService {
    static service = {
      name: "requestValue",
      lifecycle: "request",
      dependencies: []
    };
  }

  const container = new ServiceContainer({
    definitions: [definition(RequestService)]
  });
  const scope = container.createScope();
  const resolved = await scope.run(async () => {
    await Promise.resolve();
    return container.resolve("requestValue");
  });

  assert.equal(resolved, await scope.resolve("requestValue"));
  await scope.shutdown();
  assert.throws(
    () => scope.run(() => container.resolve("requestValue")),
    /scope is closed/
  );
});

for (const lifecycle of ["request", "transient"]) {
  test(`${lifecycle} services initialized after scope shutdown are closed instead of tracked`, async () => {
    const events = [];
    let releaseInitialization;
    let markInitializationStarted;
    const initializationStarted = new Promise((resolve) => {
      markInitializationStarted = resolve;
    });
    const initializationGate = new Promise((resolve) => {
      releaseInitialization = resolve;
    });

    class LateService {
      static service = {
        name: "late",
        lifecycle,
        dependencies: []
      };

      async initialize() {
        events.push("initialize:start");
        markInitializationStarted();
        await initializationGate;
        events.push("initialize:end");
      }

      async shutdown() {
        events.push("shutdown");
      }
    }

    const container = new ServiceContainer({
      definitions: [definition(LateService)]
    });
    const scope = container.createScope();
    const resolving = scope.resolve("late");

    await initializationStarted;
    const shuttingDown = scope.shutdown({ timeoutMs: 5 });

    assert.throws(() => scope.run(() => {}), /scope is closed/);

    const result = await shuttingDown;

    if (lifecycle === "request") {
      assert.equal(result.closed, false);
      assert.deepEqual(
        result.failures.map(({ name }) => name),
        ["request-service-initialization"]
      );
    } else {
      assert.equal(result.closed, true);
    }

    releaseInitialization();

    await assert.rejects(resolving, /scope is closed/);
    assert.deepEqual(events, ["initialize:start", "initialize:end", "shutdown"]);
    assert.equal(scope.get("late"), undefined);
    await assert.rejects(() => scope.resolve("late"), /scope is closed/);
  });
}

test("singleton services reject request-scoped dependencies", () => {
  class RequestService {
    static service = {
      name: "requestValue",
      lifecycle: "request",
      dependencies: []
    };
  }

  class InvalidSingletonService {
    static service = {
      name: "invalidSingleton",
      lifecycle: "singleton",
      dependencies: ["requestValue"]
    };
  }

  assert.throws(
    () =>
      new ServiceContainer({
        definitions: [definition(RequestService), definition(InvalidSingletonService)]
      }),
    /cannot depend on request service/
  );
});

test("production modules do not directly construct container-owned public services", async () => {
  const sourceDirectory = fileURLToPath(new URL("../src/", import.meta.url));
  const files = await javascriptFiles(sourceDirectory);
  const violations = [];
  const directPublicServiceConstruction =
    /new\s+(?:MySqlDatabaseService|RequestContextService|LoggingService)\s*\(/;

  for (const file of files) {
    const source = await readFile(file, "utf8");

    if (directPublicServiceConstruction.test(source)) {
      violations.push(path.relative(sourceDirectory, file));
    }

    if (
      /new\s+Logger\s*\(/.test(source) &&
      !file.endsWith(path.join("services", "logging", "LoggerRegistry.js"))
    ) {
      violations.push(path.relative(sourceDirectory, file));
    }

    if (
      /new\s+(?:LoggerRegistry|SystemLogger)\s*\(/.test(source) &&
      !file.endsWith(path.join("services", "logging", "LoggingService.js"))
    ) {
      violations.push(path.relative(sourceDirectory, file));
    }
  }

  assert.deepEqual(violations, []);
});
