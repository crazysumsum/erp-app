import { protectDeletes } from "./0145_protect_business_master_deletes.js";

export async function up(connection) {
  const [[{ previous }]] = await connection.query("SELECT @@SESSION.lock_wait_timeout AS previous");
  await connection.query("SET SESSION lock_wait_timeout=10");
  try {
    await connection.query(`CREATE TABLE IF NOT EXISTS hktvmall_stores (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      store_code VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      store_name VARCHAR(190) NOT NULL,
      is_enabled TINYINT(1) NOT NULL DEFAULT 0,
      customer_id BIGINT UNSIGNED NOT NULL,
      warehouse_id BIGINT UNSIGNED NOT NULL,
      auto_sku_category_id BIGINT UNSIGNED NOT NULL,
      auto_sku_uom_id BIGINT UNSIGNED NOT NULL,
      credential_ciphertext VARBINARY(8192) NULL,
      credential_iv BINARY(12) NULL,
      credential_auth_tag BINARY(16) NULL,
      encryption_key_id VARCHAR(50) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
      crypto_context CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      credentials_updated_at BIGINT UNSIGNED NULL,
      order_pull_interval_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 5,
      waybill_pull_interval_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 10,
      waybill_paper_size VARCHAR(30) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'A5',
      warehouse_delivery_methods VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
      order_synced_through BIGINT UNSIGNED NULL,
      next_order_pull_at BIGINT UNSIGNED NOT NULL DEFAULT 0,
      next_waybill_pull_at BIGINT UNSIGNED NOT NULL DEFAULT 0,
      version INT UNSIGNED NOT NULL DEFAULT 1,
      created_at BIGINT UNSIGNED NOT NULL,
      updated_at BIGINT UNSIGNED NOT NULL,
      created_by BIGINT UNSIGNED NULL,
      updated_by BIGINT UNSIGNED NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_hktvmall_stores_code (store_code),
      CHECK (order_pull_interval_minutes BETWEEN 1 AND 1440),
      CHECK (waybill_pull_interval_minutes BETWEEN 1 AND 1440),
      CHECK (waybill_paper_size IN ('A5','LABEL_WAYBILL_ONLY','LABEL_WITH_SKU_LIST')),
      CHECK (is_enabled IN (0,1)),
      CHECK (version >= 1),
      CHECK ((credential_ciphertext IS NULL AND credential_iv IS NULL AND credential_auth_tag IS NULL)
          OR (credential_ciphertext IS NOT NULL AND credential_iv IS NOT NULL AND credential_auth_tag IS NOT NULL)),
      FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL,
      FOREIGN KEY (updated_by) REFERENCES users (id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await connection.query(`CREATE TABLE IF NOT EXISTS hktvmall_waybills (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      store_id BIGINT UNSIGNED NOT NULL,
      source VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      paper_size VARCHAR(30) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      order_count SMALLINT UNSIGNED NOT NULL,
      html MEDIUMTEXT NOT NULL,
      html_sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      html_bytes INT UNSIGNED NOT NULL,
      api_log_id BIGINT UNSIGNED NULL,
      run_id BIGINT UNSIGNED NULL,
      requested_by BIGINT UNSIGNED NULL,
      fetched_at BIGINT UNSIGNED NOT NULL,
      PRIMARY KEY (id),
      FOREIGN KEY (store_id) REFERENCES hktvmall_stores (id) ON DELETE RESTRICT,
      FOREIGN KEY (requested_by) REFERENCES users (id) ON DELETE SET NULL,
      KEY idx_hktvmall_waybills_purge (fetched_at, id),
      KEY idx_hktvmall_waybills_run (run_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await connection.query(`CREATE TABLE IF NOT EXISTS hktvmall_orders (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      store_id BIGINT UNSIGNED NOT NULL,
      sub_order_number VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      consignment_code VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
      tracking_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
      platform_order_at BIGINT UNSIGNED NULL,
      delivery_method VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
      platform_status VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
      platform_total_amount DECIMAL(18,4) NULL,
      status VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      failure_code VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
      failure_detail VARCHAR(500) NOT NULL DEFAULT '',
      attempt_no INT UNSIGNED NOT NULL DEFAULT 1,
      detail_attempts INT UNSIGNED NOT NULL DEFAULT 0,
      sales_intake_order_id BIGINT UNSIGNED NULL,
      sales_order_id BIGINT UNSIGNED NULL,
      sales_order_number VARCHAR(20) NOT NULL DEFAULT '',
      first_fetched_at BIGINT UNSIGNED NOT NULL,
      detail_fetched_at BIGINT UNSIGNED NULL,
      erp_order_created_at BIGINT UNSIGNED NULL,
      waybill_status VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'NONE',
      waybill_id BIGINT UNSIGNED NULL,
      waybill_tracking_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
      waybill_fetched_at BIGINT UNSIGNED NULL,
      waybill_attempts INT UNSIGNED NOT NULL DEFAULT 0,
      waybill_printed_at BIGINT UNSIGNED NULL,
      created_at BIGINT UNSIGNED NOT NULL,
      updated_at BIGINT UNSIGNED NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_hktvmall_orders_sub_order (sub_order_number),
      CHECK (status IN ('DISCOVERED','DETAIL_FETCHED','SUBMITTED','ORDER_CREATED','FAILED','HELD')),
      CHECK (waybill_status IN ('NONE','FETCHED','FAILED')),
      FOREIGN KEY (waybill_id) REFERENCES hktvmall_waybills (id) ON DELETE SET NULL,
      FOREIGN KEY (store_id) REFERENCES hktvmall_stores (id) ON DELETE RESTRICT,
      KEY idx_hktvmall_orders_work (store_id, status, id),
      KEY idx_hktvmall_orders_waybill (store_id, waybill_status, id),
      KEY idx_hktvmall_orders_time (store_id, platform_order_at, id),
      KEY idx_hktvmall_orders_sales_order (sales_order_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await connection.query(`CREATE TABLE IF NOT EXISTS hktvmall_order_raw (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      order_id BIGINT UNSIGNED NOT NULL,
      store_id BIGINT UNSIGNED NOT NULL,
      api_log_id BIGINT UNSIGNED NULL,
      payload JSON NOT NULL,
      payload_sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      fetched_at BIGINT UNSIGNED NOT NULL,
      PRIMARY KEY (id),
      FOREIGN KEY (order_id) REFERENCES hktvmall_orders (id) ON DELETE RESTRICT,
      FOREIGN KEY (store_id) REFERENCES hktvmall_stores (id) ON DELETE RESTRICT,
      KEY idx_hktvmall_order_raw_purge (fetched_at, id),
      KEY idx_hktvmall_order_raw_order (order_id, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await connection.query(`CREATE TABLE IF NOT EXISTS hktvmall_api_logs (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      store_id BIGINT UNSIGNED NULL,
      run_id BIGINT UNSIGNED NULL,
      api_name VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      http_method VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      request_path VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      request_headers JSON NOT NULL,
      request_body MEDIUMTEXT NULL,
      response_status SMALLINT UNSIGNED NULL,
      response_body MEDIUMTEXT NULL,
      response_bytes INT UNSIGNED NULL,
      response_sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
      response_truncated TINYINT(1) NOT NULL DEFAULT 0,
      waybill_id BIGINT UNSIGNED NULL,
      outcome VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'PENDING',
      error_message VARCHAR(500) NOT NULL DEFAULT '',
      duration_ms INT UNSIGNED NULL,
      called_at BIGINT UNSIGNED NOT NULL,
      triggered_by BIGINT UNSIGNED NULL,
      PRIMARY KEY (id),
      FOREIGN KEY (store_id) REFERENCES hktvmall_stores (id) ON DELETE RESTRICT,
      FOREIGN KEY (triggered_by) REFERENCES users (id) ON DELETE SET NULL,
      KEY idx_hktvmall_api_logs_purge (called_at, id),
      KEY idx_hktvmall_api_logs_browse (store_id, api_name, called_at),
      KEY idx_hktvmall_api_logs_run (run_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await connection.query(`CREATE TABLE IF NOT EXISTS hktvmall_job_runs (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      store_id BIGINT UNSIGNED NOT NULL,
      job_type VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      trigger_type VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      requested_by BIGINT UNSIGNED NULL,
      range_start BIGINT UNSIGNED NULL,
      range_end BIGINT UNSIGNED NULL,
      only_unprinted TINYINT(1) NOT NULL DEFAULT 0,
      status VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'QUEUED',
      found_count INT UNSIGNED NOT NULL DEFAULT 0,
      new_count INT UNSIGNED NOT NULL DEFAULT 0,
      succeeded_count INT UNSIGNED NOT NULL DEFAULT 0,
      failed_count INT UNSIGNED NOT NULL DEFAULT 0,
      error_code VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
      error_message VARCHAR(500) NOT NULL DEFAULT '',
      created_at BIGINT UNSIGNED NOT NULL,
      started_at BIGINT UNSIGNED NULL,
      finished_at BIGINT UNSIGNED NULL,
      PRIMARY KEY (id),
      FOREIGN KEY (store_id) REFERENCES hktvmall_stores (id) ON DELETE RESTRICT,
      FOREIGN KEY (requested_by) REFERENCES users (id) ON DELETE SET NULL,
      KEY idx_hktvmall_job_runs_queue (status, id),
      KEY idx_hktvmall_job_runs_history (store_id, job_type, id),
      KEY idx_hktvmall_job_runs_purge (created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await connection.query(`CREATE TABLE IF NOT EXISTS hktvmall_audit_logs (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      occurred_at BIGINT UNSIGNED NOT NULL,
      actor_user_id BIGINT UNSIGNED NULL,
      actor_username VARCHAR(190) NOT NULL,
      action VARCHAR(80) NOT NULL,
      target_type VARCHAR(30) NOT NULL,
      target_id BIGINT UNSIGNED NULL,
      target_label VARCHAR(190) NOT NULL,
      reason VARCHAR(190) NOT NULL DEFAULT '',
      detail JSON NULL,
      request_id VARCHAR(64) NOT NULL DEFAULT '',
      ip VARCHAR(45) NOT NULL DEFAULT '',
      PRIMARY KEY (id),
      FOREIGN KEY (actor_user_id) REFERENCES users (id) ON DELETE SET NULL,
      KEY idx_hktvmall_audit_time (occurred_at, id),
      KEY idx_hktvmall_audit_target (target_type, target_id, occurred_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await protectDeletes(connection, "hktvmall_audit_logs");
  } finally {
    await connection.query("SET SESSION lock_wait_timeout = ?", [Number(previous)]);
  }
}
