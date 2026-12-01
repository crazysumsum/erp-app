import { parseAndPrecheckCustomerCsv } from "../../../modules/customer/import/CustomerImportProcessor.js";

export async function precheckCustomerImportJob({ importService, database, logger, leaseOwner, leaseDurationMs, maxRows, maxBytes, rowBatchSize }) {
  const job = await importService.claimForPrecheck({ leaseOwner, leaseDurationMs });
  if (!job) return { claimed: false };
  void logger?.info?.("customer.import.claimed", "Customer import claimed for precheck", { jobId: job.id });
  await importService.preparePrecheck({ jobId: job.id, leaseOwner });
  let readingSource = true;
  let result;
  try {
    const source = await importService.readSource(job);
    readingSource = false;
    result = await parseAndPrecheckCustomerCsv({
      source, mode: job.mode, connection: database, maxRows, maxBytes, batchSize: rowBatchSize,
      onRows: (rows) => importService.appendPrecheckRows({ jobId: job.id, leaseOwner, leaseDurationMs, rows })
    });
  } catch (error) {
    const sourceFailure = readingSource || error?.code === "SOURCE_FILE_UNAVAILABLE";
    if (!sourceFailure) {
      // Driver error messages can contain SQL values from the import.
      void logger?.error?.("customer.import.precheck_failed", "Customer import precheck could not finish", {
        jobId: job.id,
        error: { name: error?.name ?? null, code: error?.cause?.code ?? error?.code ?? null }
      });
    }
    result = { jobLevelError: sourceFailure
      ? { code: "SOURCE_FILE_UNAVAILABLE", message: "匯入來源檔案無法讀取或驗證" }
      : { code: "PRECHECK_FAILED", message: "客戶匯入前檢失敗，請聯絡系統管理員" } };
  }
  const summary = await importService.recordPrecheck({ jobId: job.id, leaseOwner, ...result });
  void logger?.info?.("customer.import.prechecked", "Customer import precheck completed", {
    jobId: job.id, status: summary.status,
    counts: { total: summary.totalCount, valid: summary.validCount, warning: summary.warningCount, invalid: summary.invalidCount }
  });
  return { claimed: true, jobId: job.id, status: summary.status };
}
