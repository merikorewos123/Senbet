/**
 * SENBET Cloudflare Worker API + Static Assets
 * Multi-Shard TiDB Cloud (up to 50 Starter instances / 250 GiB) + Multi-Drive (up to 4 x 15 GB / 60 GB)
 * + Telegram Permanent Storage & Re-hydration + Cybersecurity Hardening & Fault Localization
 */
import { connect } from "@tidbcloud/serverless";

const TABLES = [
  "users", "sessions", "departments", "resources", "exams", "attendance",
  "reports", "directives", "materials", "messages",
  "sub_departments", "dept_permissions", "teacher_assignments",
  "student_transfers", "registration_requests"
];

const ALL_ROLES = ["head", "deputy", "secretary", "dept_head", "dept_member", "teacher", "accountant", "student"];
const UPLOADER_ROLES = ["head", "deputy", "secretary", "teacher", "dept_head", "accountant"];
const ADMIN_STAFF_ROLES = ["head", "deputy", "secretary"];

const PBKDF2_ITERATIONS = 100000;
const MAX_PASSWORD_UTF8_BYTES = 512;
const UPLOAD_CHUNK_SIZE = 18_874_368; // 72 * 256 KiB (< 20 MB Telegram getFile limit)
const DRIVE_SINGLE_BASE64_LIMIT = 35_000_000;
const TELEGRAM_CHUNK_BYTES = 18_000_000; // legacy constant retained for backward compatibility
const TELEGRAM_MAX_FILE_BYTES = 20 * 1024 * 1024; // SENBET Free-tier Telegram mirroring policy
const FILE_TTL_MS = 21 * 24 * 60 * 60 * 1000;
const SHARD_SOFT_CAP_BYTES = Math.floor(4.5 * 1024 * 1024 * 1024); // 4.5 GiB (90% of 5 GiB Starter limit)
const RESERVATION_LOCK_MS = 15 * 60 * 1000;

const DOC_LIMIT_BYTES = 70 * 1024 * 1024;
const MEDIA_LIMIT_BYTES = 250 * 1024 * 1024;
const DOC_EXT = new Set(["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "csv", "rtf", "odt", "ods", "odp", "png", "jpg", "jpeg", "gif", "webp", "svg"]);
const AUDIO_EXT = new Set(["mp3", "wav", "m4a", "ogg", "aac", "flac"]);
const VIDEO_EXT = new Set(["mp4", "webm", "mov", "mkv", "avi"]);
const BLOCKED_EXT = new Set(["html", "htm", "js", "mjs", "cjs", "exe", "msi", "bat", "cmd", "sh", "php", "jsp", "asp", "aspx", "dll", "so"]);

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers }
  });

const err = (error, status = 400, meta = null) =>
  json(meta ? { error, ...meta } : { error }, status);

const now = () => new Date().toISOString().replace("T", " ").slice(0, 19);

// SEO Preservation
const SEO_TERMS = ["ደቂቀ መዊዕ","ቅዱስ መርቆሬዎስ","መጥምቀ መለኮት ቅዱስ ዮሐንስ","ደቂቀ መዊዕ ቅዱስ መርቆሬዎስ እና መጥምቀ መለኮት ቅዱስ ዮሐንስ","ሰንበት ትምህርት ቤት","ሰንበት","የሰንበት ትምህርት ቤት መምህራን እና ተማሪዎች","የኢትዮጵያ ኦርቶዶክስ ተዋሕዶ ሰንበት ትምህርት ቤት","Dekike Mewi","Dekike Mewie","Dekike Mewi Kidus Merkorios","Kidus Merkorios","St. Mercurius","Saint Mercurius","Metmike Melekot Kidus Yohannes","Kidus Yohannes","St. John the Baptist","Dekike Mewi Kidus Merkorios and Metmike Melekot Kidus Yohannes Sunday School","Senbet","Senbet Timhirt Bet","Senbet Temari","Sunday School","Ethiopian Orthodox Sunday School Portal","Addis Ababa Sunday School"];
const SEO_TITLE = "ደቂቀ መዊዕ ቅዱስ መርቆሬዎስ እና መጥምቀ መለኮት ቅዱስ ዮሐንስ | Dekike Mewie | " + SEO_TERMS.join(" | ");
const SEO_DESCRIPTION = SEO_TERMS.join(" | ") + ". Ethiopian Orthodox Tewahedo Sunday School in Addis Ababa, Ethiopia. Official learning portal for teachers and students, lessons, educational resources, announcements, registration and school administration.";
const SEO_SCHEMA = {"@context":"https://schema.org","@type":"EducationalOrganization","name":"ደቂቀ መዊዕ ቅዱስ መርቆሬዎስ እና መጥምቀ መለኮት ቅዱስ ዮሐንስ","alternateName":SEO_TERMS,"description":SEO_DESCRIPTION,"url":"https://senbet.1surapro25.workers.dev/","inLanguage":["am","en"],"areaServed":[{"@type":"Country","name":"Ethiopia"},{"@type":"City","name":"Addis Ababa"}],"keywords":SEO_TERMS.join(", "),"audience":{"@type":"EducationalAudience","educationalRole":["teacher","student"]}};

function enhanceHtml(response) {
  if (!(response.headers.get("content-type") || "").includes("text/html")) return response;
  return new HTMLRewriter()
    .on("title", { element(e) { e.setInnerContent(SEO_TITLE); } })
    .on('meta[name="description"]', { element(e) { e.setAttribute("content", SEO_DESCRIPTION); } })
    .on('meta[name="keywords"]', { element(e) { e.setAttribute("content", SEO_TERMS.join(", ")); } })
    .on('meta[property="og:title"]', { element(e) { e.setAttribute("content", SEO_TITLE); } })
    .on('meta[property="og:description"]', { element(e) { e.setAttribute("content", SEO_DESCRIPTION); } })
    .on('meta[property="og:site_name"]', { element(e) { e.setAttribute("content", SEO_TERMS[3]); } })
    .on('link[rel="canonical"]', { element(e) { e.setAttribute("href", "https://senbet.1surapro25.workers.dev/"); } })
    .on("head", {
      element(e) {
        e.append('<meta property="og:image" content="https://senbet.1surapro25.workers.dev/og-image.png"><meta property="og:image:secure_url" content="https://senbet.1surapro25.workers.dev/og-image.png"><meta property="og:image:type" content="image/png"><meta property="og:image:width" content="1403"><meta property="og:image:height" content="736"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="https://senbet.1surapro25.workers.dev/og-image.png">', { html: true });
        e.append('<script type="application/ld+json">' + JSON.stringify(SEO_SCHEMA) + '</script>', { html: true });
      }
    })
    .transform(response);
}

// ---------------- Multi-Shard TiDB Engine & Optional KV Fallback ----------------
const schemaReady = new WeakMap();
const migrationComplete = new WeakSet();
const bootstrappedEnvs = new WeakSet();
const MEMORY_KV = new Map();

function parseTiDbShardsOptional(env) {
  const rawJson = String(env?.TIDB_SHARDS_JSON || "").trim();
  if (rawJson) {
    try {
      const list = JSON.parse(rawJson);
      if (Array.isArray(list) && list.length > 0) {
        const valid = list
          .map((item, idx) => ({
            shardId: String(item.shardId || `org${String(item.orgIndex || Math.floor(idx / 5) + 1).padStart(2, "0")}_s${item.starterIndex || (idx % 5) + 1}`),
            orgIndex: Number(item.orgIndex || Math.floor(idx / 5) + 1),
            starterIndex: Number(item.starterIndex || (idx % 5) + 1),
            host: String(item.host || "").trim().replace(/^https?:\/\//i, "").split("/")[0].replace(/:\d+$/, ""),
            username: String(item.username || item.user || "").trim(),
            password: String(item.password || ""),
            database: String(item.database || "").trim(),
          }))
          .filter((s) => s.host && s.username && s.password && s.database);
        if (valid.length > 0) return valid;
      }
    } catch {}
  }
  const host = String(env?.TIDB_HOST || "").trim().replace(/^https?:\/\//i, "").split("/")[0].replace(/:\d+$/, "");
  const username = String(env?.TIDB_USER || "").trim();
  const password = String(env?.TIDB_PASSWORD || "");
  const database = String(env?.TIDB_DATABASE || "").trim();
  if (!host || !username || !password || !database) return [];
  return [{ shardId: "org01_s1", orgIndex: 1, starterIndex: 1, host, username, password, database }];
}

function hasTiDbConfig(env) {
  return parseTiDbShardsOptional(env).length > 0;
}

function parseTiDbShards(env) {
  const shards = parseTiDbShardsOptional(env);
  if (!shards.length) {
    throw new Error("TiDB configuration is not set; running in standalone KV fallback mode.");
  }
  return shards;
}

function getCatalogShardConfig(env) {
  return parseTiDbShards(env)[0];
}

function getShardConfigById(env, shardId) {
  const shards = parseTiDbShards(env);
  return shards.find((s) => s.shardId === shardId) || shards[0];
}

async function execShardSql(shardCfg, statement, params = null) {
  const conn = connect({ host: shardCfg.host, username: shardCfg.username, password: shardCfg.password, database: shardCfg.database });
  return conn.execute(statement, params);
}

async function sql(env, statement, params = null) {
  return execShardSql(getCatalogShardConfig(env), statement, params);
}

function sqlDateTime(value) {
  if (!value) return null;
  const raw = String(value);
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? raw.replace(" ", "T") + "Z" : raw;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 19).replace("T", " ");
}

function parsePayload(value) {
  if (value == null) return null;
  try { return typeof value === "string" ? JSON.parse(value) : value; } catch { return null; }
}

const CORE_TABLES = {
  users: { table: "senbet_users", columns: ["id","username","role","department","assigned_grade","full_name","created_at","payload"], values: row => [String(row.id), row.username ?? null, row.role ?? null, row.department ?? null, row.assignedGrade ?? null, row.fullName ?? null, sqlDateTime(row.createdAt), JSON.stringify(row)] },
  resources: { table: "senbet_resources", columns: ["id","title","resource_type","target_grade","target_division","uploaded_by","group_id","part_index","part_label","part_filename","created_at","expires_at","payload"], values: row => [String(row.id), row.title ?? null, row.resourceType ?? null, row.targetGrade ?? null, row.targetDivision ?? null, row.uploadedBy == null ? null : String(row.uploadedBy), row.groupId ?? null, row.partIndex == null ? null : Number(row.partIndex), row.partLabel ?? null, row.partFilename ?? null, sqlDateTime(row.createdAt), row.expiresAt == null ? null : Number(row.expiresAt), JSON.stringify(row)] },
  materials: { table: "senbet_materials", columns: ["id","department","title","file_type","uploaded_by","group_id","part_index","part_label","part_filename","created_at","expires_at","payload"], values: row => [String(row.id), row.department ?? null, row.title ?? null, row.fileType ?? null, row.uploadedBy == null ? null : String(row.uploadedBy), row.groupId ?? null, row.partIndex == null ? null : Number(row.partIndex), row.partLabel ?? null, row.partFilename ?? null, sqlDateTime(row.createdAt), row.expiresAt == null ? null : Number(row.expiresAt), JSON.stringify(row)] },
  reports: { table: "senbet_reports", columns: ["id","department","submitted_by","status","title","created_at","expires_at","payload"], values: row => [String(row.id), row.department ?? null, row.submittedBy == null ? null : String(row.submittedBy), row.status ?? null, row.title ?? null, sqlDateTime(row.createdAt), row.expiresAt == null ? null : Number(row.expiresAt), JSON.stringify(row)] }
};

const DDL = [
  "CREATE TABLE IF NOT EXISTS senbet_users (id VARCHAR(191) NOT NULL PRIMARY KEY, username VARCHAR(191) NULL, role VARCHAR(32) NULL, department VARCHAR(191) NULL, assigned_grade INT NULL, full_name VARCHAR(255) NULL, created_at DATETIME NULL, payload LONGTEXT NOT NULL, KEY idx_su_username (username), KEY idx_su_role_grade (role, assigned_grade), KEY idx_su_department (department)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_resources (id VARCHAR(191) NOT NULL PRIMARY KEY, title VARCHAR(255) NULL, resource_type VARCHAR(32) NULL, target_grade INT NULL, target_division VARCHAR(32) NULL, uploaded_by VARCHAR(191) NULL, group_id VARCHAR(80) NULL, part_index INT NULL, part_label VARCHAR(127) NULL, part_filename VARCHAR(255) NULL, created_at DATETIME NULL, expires_at BIGINT NULL, payload LONGTEXT NOT NULL, KEY idx_sr_grade_division (target_grade, target_division), KEY idx_sr_uploaded_by (uploaded_by), KEY idx_sr_group_id (group_id, part_index), KEY idx_sr_created_at (created_at), KEY idx_sr_expires_at (expires_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_materials (id VARCHAR(191) NOT NULL PRIMARY KEY, department VARCHAR(191) NULL, title VARCHAR(255) NULL, file_type VARCHAR(32) NULL, uploaded_by VARCHAR(191) NULL, group_id VARCHAR(80) NULL, part_index INT NULL, part_label VARCHAR(127) NULL, part_filename VARCHAR(255) NULL, created_at DATETIME NULL, expires_at BIGINT NULL, payload LONGTEXT NOT NULL, KEY idx_sm_department (department), KEY idx_sm_uploaded_by (uploaded_by), KEY idx_sm_group_id (group_id, part_index), KEY idx_sm_created_at (created_at), KEY idx_sm_expires_at (expires_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_reports (id VARCHAR(191) NOT NULL PRIMARY KEY, department VARCHAR(191) NULL, submitted_by VARCHAR(191) NULL, status VARCHAR(32) NULL, title VARCHAR(255) NULL, created_at DATETIME NULL, expires_at BIGINT NULL, payload LONGTEXT NOT NULL, KEY idx_sp_department_status (department, status), KEY idx_sp_submitted_by (submitted_by), KEY idx_sp_created_at (created_at), KEY idx_sp_expires_at (expires_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_records (table_name VARCHAR(64) NOT NULL, record_id VARCHAR(191) NOT NULL, created_at DATETIME NULL, payload LONGTEXT NOT NULL, PRIMARY KEY (table_name, record_id), KEY idx_srec_record_id (record_id), KEY idx_srec_created_at (created_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_kv (key_name VARCHAR(512) NOT NULL PRIMARY KEY, value LONGTEXT NULL, expires_at BIGINT NULL, KEY idx_skv_expires_at (expires_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_settings (setting_key VARCHAR(128) NOT NULL PRIMARY KEY, setting_value LONGTEXT NOT NULL, updated_by VARCHAR(255) NULL, updated_at DATETIME NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_migrations (migration_key VARCHAR(64) NOT NULL PRIMARY KEY, cursor_value LONGTEXT NULL, completed TINYINT NOT NULL DEFAULT 0, processed_count BIGINT NOT NULL DEFAULT 0, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_shard_registry (shard_id VARCHAR(32) NOT NULL PRIMARY KEY, org_index INT NOT NULL, starter_index INT NOT NULL, used_bytes BIGINT NOT NULL DEFAULT 0, max_bytes BIGINT NOT NULL DEFAULT 4831838208, status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE', last_checked_at DATETIME NULL, last_error TEXT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_entity_locator (entity_type VARCHAR(48) NOT NULL, entity_id VARCHAR(191) NOT NULL, shard_id VARCHAR(32) NOT NULL, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY (entity_type, entity_id), KEY idx_sel_shard (shard_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_drive_accounts (drive_id VARCHAR(16) NOT NULL PRIMARY KEY, label VARCHAR(64) NOT NULL, script_url TEXT NOT NULL, limit_bytes BIGINT NOT NULL DEFAULT 16106127360, usage_bytes BIGINT NOT NULL DEFAULT 0, available_bytes BIGINT NOT NULL DEFAULT 15843983360, pending_reserved_bytes BIGINT NOT NULL DEFAULT 0, pending_reserved_until BIGINT NOT NULL DEFAULT 0, mail_remaining_quota INT NOT NULL DEFAULT 100, status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE', updated_at BIGINT NOT NULL DEFAULT 0) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_material_parts (parent_kind VARCHAR(24) NOT NULL, parent_id VARCHAR(80) NOT NULL, part_index INT NOT NULL, range_unit VARCHAR(24) NULL, range_start VARCHAR(64) NULL, range_end VARCHAR(64) NULL, part_label VARCHAR(127) NULL, part_filename VARCHAR(255) NULL, byte_length BIGINT NOT NULL DEFAULT 0, drive_id VARCHAR(16) NULL, drive_file_id VARCHAR(191) NULL, telegram_file_id VARCHAR(191) NULL, storage_mode VARCHAR(24) NOT NULL DEFAULT 'dual', created_at DATETIME NULL, PRIMARY KEY (parent_kind, parent_id, part_index), KEY idx_smp_drive (drive_id, drive_file_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_password_reset_otps (id VARCHAR(64) NOT NULL PRIMARY KEY, user_id VARCHAR(191) NOT NULL, email VARCHAR(255) NOT NULL, otp_hash VARCHAR(64) NOT NULL, expires_at BIGINT NOT NULL, attempts INT NOT NULL DEFAULT 0, used_at BIGINT NULL, created_at BIGINT NOT NULL, KEY idx_spro_user (user_id), KEY idx_spro_expires (expires_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_finance_accounts (id VARCHAR(64) NOT NULL PRIMARY KEY, name VARCHAR(191) NOT NULL, account_type VARCHAR(32) NOT NULL DEFAULT 'cash', current_balance_cents BIGINT NOT NULL DEFAULT 0, is_active TINYINT NOT NULL DEFAULT 1, created_at DATETIME NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_finance_categories (id VARCHAR(64) NOT NULL PRIMARY KEY, name VARCHAR(191) NOT NULL, tx_type VARCHAR(16) NOT NULL, dept_id VARCHAR(64) NULL, created_at DATETIME NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_finance_transactions (id VARCHAR(64) NOT NULL PRIMARY KEY, tx_code VARCHAR(48) NULL, type VARCHAR(16) NOT NULL, category VARCHAR(64) NOT NULL, account_id VARCHAR(64) NULL, category_id VARCHAR(64) NULL, amount DECIMAL(14,2) NOT NULL, amount_cents BIGINT NOT NULL DEFAULT 0, description TEXT NULL, party_name VARCHAR(191) NULL, member_id VARCHAR(191) NULL, date_et VARCHAR(32) NULL, transaction_date DATE NOT NULL, status VARCHAR(16) NOT NULL DEFAULT 'approved', reversal_of_id VARCHAR(64) NULL, recorded_by VARCHAR(191) NOT NULL, approved_by VARCHAR(191) NULL, receipt_upload_id VARCHAR(80) NULL, receipt_file_name VARCHAR(255) NULL, receipt_mime_type VARCHAR(127) NULL, receipt_chunks LONGTEXT NULL, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, KEY idx_sft_date (transaction_date), KEY idx_sft_type (type), KEY idx_sft_category (category), KEY idx_sft_member (member_id), KEY idx_sft_date_type (transaction_date,type)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_google_drive_sync (upload_id VARCHAR(80) NOT NULL, chunk_index INT NOT NULL, file_name VARCHAR(255) NOT NULL, sync_status VARCHAR(16) NOT NULL DEFAULT 'pending', google_drive_file_id VARCHAR(191) NULL, error_message TEXT NULL, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY (upload_id,chunk_index), KEY idx_sgds_status_updated (sync_status,updated_at), KEY idx_sgds_file_id (google_drive_file_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_member_contributions (member_id VARCHAR(191) NOT NULL, contribution_month CHAR(7) NOT NULL, status VARCHAR(16) NOT NULL DEFAULT 'unpaid', amount DECIMAL(14,2) NOT NULL DEFAULT 0, expected_cents BIGINT NOT NULL DEFAULT 0, paid_cents BIGINT NOT NULL DEFAULT 0, transaction_id VARCHAR(64) NULL, recorded_by VARCHAR(191) NULL, paid_at DATE NULL, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY (member_id,contribution_month), KEY idx_smc_month_status (contribution_month,status), KEY idx_smc_member (member_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_audit_logs (id VARCHAR(64) NOT NULL PRIMARY KEY, actor_id VARCHAR(191) NULL, actor_name VARCHAR(255) NULL, actor_role VARCHAR(32) NULL, action VARCHAR(80) NOT NULL, entity_type VARCHAR(64) NULL, entity_id VARCHAR(191) NULL, details LONGTEXT NULL, trace_id VARCHAR(64) NULL, created_at DATETIME NOT NULL, KEY idx_sal_created (created_at), KEY idx_sal_action (action)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_system_health_logs (id VARCHAR(64) NOT NULL PRIMARY KEY, trace_id VARCHAR(64) NOT NULL, stage VARCHAR(48) NOT NULL, target_node VARCHAR(64) NOT NULL, message TEXT NOT NULL, details TEXT NULL, status_code INT NOT NULL DEFAULT 500, created_at BIGINT NOT NULL, KEY idx_sshl_created (created_at), KEY idx_sshl_stage (stage)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
];

async function ensureSchema(env) {
  if (!hasTiDbConfig(env)) return;
  let ready = schemaReady.get(env);
  if (!ready) {
    ready = (async () => {
      for (const statement of DDL) await sql(env, statement);
      await sql(env, "INSERT IGNORE INTO senbet_migrations (migration_key, cursor_value, completed, processed_count) VALUES (?, NULL, 0, 0)", ["kv_to_tidb_v1"]);
      const shards = parseTiDbShards(env);
      for (const s of shards) {
        await sql(env, "INSERT IGNORE INTO senbet_shard_registry (shard_id, org_index, starter_index, used_bytes, max_bytes, status) VALUES (?, ?, ?, 0, ?, 'ACTIVE')", [s.shardId, s.orgIndex, s.starterIndex, SHARD_SOFT_CAP_BYTES]);
      }
    })();
    schemaReady.set(env, ready);
  }
  try { await ready; } catch (error) { schemaReady.delete(env); throw error; }
}

async function ensureBootstrapped(env) {
  if (bootstrappedEnvs.has(env)) return;
  if (!hasTiDbConfig(env)) {
    await ensureSeed(env);
    bootstrappedEnvs.add(env);
    return;
  }
  try {
    const check = await sql(env, "SELECT setting_value FROM senbet_settings WHERE setting_key = ? LIMIT 1", ["meta:initialized"]);
    if (check[0]?.setting_value === "1") {
      bootstrappedEnvs.add(env);
      return;
    }
  } catch {}
  await ensureSchema(env);
  await ensureSeed(env);
  try {
    await setDbSetting(env, "meta:initialized", "1", "system");
  } catch {}
  bootstrappedEnvs.add(env);
}

// ---------------- Fault Localization & Audit Logging ----------------
function makeTraceId() {
  return "tr_" + crypto.randomUUID().replace(/-/g, "").slice(0, 14);
}

async function logHealthEvent(env, { traceId, stage, targetNode, message, details = "", statusCode = 500 }) {
  const row = {
    id: crypto.randomUUID().replace(/-/g, ""),
    trace_id: String(traceId || makeTraceId()),
    stage: String(stage || "CLOUDFLARE_EDGE"),
    target_node: String(targetNode || "worker"),
    message: String(message || "Unknown failure").slice(0, 500),
    details: String(details || "").slice(0, 1000),
    status_code: Number(statusCode || 500),
    created_at: Date.now()
  };
  try {
    if (hasTiDbConfig(env)) {
      await sql(env, "INSERT INTO senbet_system_health_logs (id, trace_id, stage, target_node, message, details, status_code, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
        row.id, row.trace_id, row.stage, row.target_node, row.message, row.details, row.status_code, row.created_at
      ]);
    } else {
      const list = parsePayload(await kvGet(env, "meta:health_logs")) || [];
      list.unshift(row);
      await kvPut(env, "meta:health_logs", JSON.stringify(list.slice(0, 120)));
    }
  } catch {}
}

function buildFaultEnvelope(traceId, stage, targetNode, message) {
  return { error: message, traceId, stage, targetNode };
}

async function recordAuditLog(env, actor, action, entityType, entityId, details = "", traceId = null) {
  const row = {
    id: crypto.randomUUID().replace(/-/g, ""),
    actor_id: actor?.id != null ? String(actor.id) : null,
    actor_name: actor?.fullName || actor?.username || "System",
    actor_role: actor?.role || "system",
    action: String(action),
    entity_type: entityType ? String(entityType) : null,
    entity_id: entityId != null ? String(entityId) : null,
    details: typeof details === "string" ? details.slice(0, 1500) : JSON.stringify(details).slice(0, 1500),
    trace_id: traceId,
    created_at: now()
  };
  try {
    if (hasTiDbConfig(env)) {
      await sql(env, "INSERT INTO senbet_audit_logs (id, actor_id, actor_name, actor_role, action, entity_type, entity_id, details, trace_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
        row.id, row.actor_id, row.actor_name, row.actor_role, row.action, row.entity_type, row.entity_id, row.details, row.trace_id, row.created_at
      ]);
    } else {
      const list = parsePayload(await kvGet(env, "meta:audit_logs")) || [];
      list.unshift(row);
      await kvPut(env, "meta:audit_logs", JSON.stringify(list.slice(0, 200)));
    }
  } catch {}
}

// ---------------- KV, TiDB & Settings Storage Compatibility ----------------
function idKey(table, id) { return `${table}:${id}`; }

async function rawKvGet(env, key) {
  if (env?.SENBET_DB) return env.SENBET_DB.get(key);
  const entry = MEMORY_KV.get(key);
  if (!entry) return null;
  if (entry.expiresAt && entry.expiresAt <= Date.now()) {
    MEMORY_KV.delete(key);
    return null;
  }
  return entry.value;
}

async function rawKvPut(env, key, value, options = {}) {
  const ttl = Number(options.expirationTtl || 0);
  if (env?.SENBET_DB) {
    if (ttl > 0) await env.SENBET_DB.put(key, String(value), { expirationTtl: ttl });
    else await env.SENBET_DB.put(key, String(value));
    return;
  }
  MEMORY_KV.set(key, { value: String(value), expiresAt: ttl > 0 ? Date.now() + ttl * 1000 : null });
}

async function rawKvDelete(env, key) {
  if (env?.SENBET_DB) {
    await env.SENBET_DB.delete(key);
    return;
  }
  MEMORY_KV.delete(key);
}

async function rawKvList(env, prefix) {
  if (env?.SENBET_DB) {
    const keys = [];
    let cursor;
    do {
      const page = await env.SENBET_DB.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
      keys.push(...(page.keys || []));
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return keys;
  }
  const out = [];
  for (const k of MEMORY_KV.keys()) {
    if (k.startsWith(prefix)) out.push({ name: k });
  }
  return out;
}

async function migrationState(env) {
  if (!hasTiDbConfig(env)) {
    return { complete: true, cursor: null, processedCount: 0, mode: env?.SENBET_DB ? "kv" : "memory" };
  }
  const rows = await sql(env, "SELECT cursor_value, completed, processed_count FROM senbet_migrations WHERE migration_key = ? LIMIT 1", ["kv_to_tidb_v1"]);
  const row = rows[0] || {};
  const done = Number(row.completed || 0) === 1;
  if (done) migrationComplete.add(env);
  return { complete: done, cursor: row.cursor_value || null, processedCount: Number(row.processed_count || 0) };
}

async function migrationDone(env) {
  if (migrationComplete.has(env)) return true;
  return (await migrationState(env)).complete;
}

async function selectActiveShardForInsert(env) {
  const shards = parseTiDbShards(env);
  if (shards.length === 1) return shards[0];
  try {
    const regRows = await sql(env, "SELECT shard_id, used_bytes, max_bytes, status FROM senbet_shard_registry ORDER BY org_index ASC, starter_index ASC");
    const byId = new Map(regRows.map((r) => [String(r.shard_id), r]));
    for (const s of shards) {
      const r = byId.get(s.shardId);
      if (!r || (r.status === "ACTIVE" && Number(r.used_bytes || 0) < Number(r.max_bytes || SHARD_SOFT_CAP_BYTES))) {
        return s;
      }
    }
  } catch {}
  return shards[0];
}

async function locateEntityShard(env, entityType, entityId) {
  const shards = parseTiDbShards(env);
  if (shards.length === 1) return shards[0];
  try {
    const rows = await sql(env, "SELECT shard_id FROM senbet_entity_locator WHERE entity_type = ? AND entity_id = ? LIMIT 1", [entityType, String(entityId)]);
    if (rows[0]?.shard_id) return getShardConfigById(env, String(rows[0].shard_id));
  } catch {}
  return shards[0];
}

async function listKvTable(env, table) {
  const keys = await rawKvList(env, table + ":");
  const rows = [];
  for (let start = 0; start < keys.length; start += 40) {
    const batch = keys.slice(start, start + 40);
    for (const key of batch) {
      const val = parsePayload(await rawKvGet(env, key.name));
      if (val) rows.push(val);
    }
  }
  return rows;
}

async function migrateKvBatch(env, limit = 1000) {
  const state = await migrationState(env);
  if (state.complete || !env.SENBET_DB) return state;
  const page = await env.SENBET_DB.list({ limit: Math.min(1000, Math.max(1, limit)), ...(state.cursor ? { cursor: state.cursor } : {}) });
  const keys = page.keys || [];
  for (const key of keys) {
    const rawVal = await env.SENBET_DB.get(key.name);
    if (rawVal == null) continue;
    const split = key.name.indexOf(":");
    const prefix = split < 0 ? "" : key.name.slice(0, split);
    const suffix = split < 0 ? "" : key.name.slice(split + 1);
    if (Object.prototype.hasOwnProperty.call(CORE_TABLES, prefix)) {
      const row = parsePayload(rawVal);
      if (row && row.id != null) {
        const cfg = CORE_TABLES[prefix];
        const values = cfg.values(row);
        const placeholders = "(" + cfg.columns.map(() => "?").join(",") + ")";
        const updates = cfg.columns.slice(1).map((c) => c + "=VALUES(" + c + ")").join(",");
        await sql(env, "INSERT IGNORE INTO " + cfg.table + " (" + cfg.columns.join(",") + ") VALUES " + placeholders + " ON DUPLICATE KEY UPDATE " + updates, values);
      }
    } else if (TABLES.includes(prefix) && suffix) {
      const row = parsePayload(rawVal);
      if (row && row.id != null) {
        await sql(env, "INSERT IGNORE INTO senbet_records (table_name,record_id,created_at,payload) VALUES (?,?,?,?)", [prefix, String(row.id), sqlDateTime(row.createdAt), JSON.stringify(row)]);
      }
    } else {
      await sql(env, "INSERT IGNORE INTO senbet_kv (key_name,value,expires_at) VALUES (?,?,?)", [key.name, rawVal, key.expiration ? Number(key.expiration) * 1000 : null]);
    }
  }
  const complete = Boolean(page.list_complete);
  await sql(env, "UPDATE senbet_migrations SET cursor_value = ?, completed = ?, processed_count = processed_count + ? WHERE migration_key = ?", [complete ? null : (page.cursor || null), complete ? 1 : 0, keys.length, "kv_to_tidb_v1"]);
  return migrationState(env);
}

async function all(env, table) {
  if (!hasTiDbConfig(env)) {
    return listKvTable(env, table);
  }
  const config = CORE_TABLES[table];
  const result = config
    ? await sql(env, "SELECT payload FROM " + config.table)
    : await sql(env, "SELECT payload FROM senbet_records WHERE table_name = ?", [table]);
  const rows = result.map((r) => parsePayload(r.payload)).filter(Boolean);
  if (await migrationDone(env) || !env?.SENBET_DB) return rows;
  const merged = new Map(rows.map((r) => [String(r.id), r]));
  for (const r of await listKvTable(env, table)) if (!merged.has(String(r.id))) merged.set(String(r.id), r);
  return [...merged.values()];
}

async function get(env, table, id) {
  if (!hasTiDbConfig(env)) {
    return parsePayload(await rawKvGet(env, idKey(table, id)));
  }
  const config = CORE_TABLES[table];
  const result = config
    ? await sql(env, "SELECT payload FROM " + config.table + " WHERE id = ? LIMIT 1", [String(id)])
    : await sql(env, "SELECT payload FROM senbet_records WHERE table_name = ? AND record_id = ? LIMIT 1", [table, String(id)]);
  const row = result[0] ? parsePayload(result[0].payload) : null;
  if (row || await migrationDone(env) || !env?.SENBET_DB) return row;
  return parsePayload(await env.SENBET_DB.get(idKey(table, id)));
}

async function put(env, table, row) {
  if (!hasTiDbConfig(env)) {
    await rawKvPut(env, idKey(table, row.id), JSON.stringify(row));
    return row;
  }
  const config = CORE_TABLES[table];
  if (config) {
    const values = config.values(row);
    const placeholders = "(" + config.columns.map(() => "?").join(",") + ")";
    const updates = config.columns.slice(1).map((c) => c + "=VALUES(" + c + ")").join(",");
    await sql(env, "INSERT INTO " + config.table + " (" + config.columns.join(",") + ") VALUES " + placeholders + " ON DUPLICATE KEY UPDATE " + updates, values);
  } else {
    await sql(env, "INSERT INTO senbet_records (table_name,record_id,created_at,payload) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE created_at=VALUES(created_at), payload=VALUES(payload)", [table, String(row.id), sqlDateTime(row.createdAt), JSON.stringify(row)]);
  }
  const shard = await selectActiveShardForInsert(env);
  if (shard && shard.shardId !== "org01_s1" && config) {
    try {
      const values = config.values(row);
      const placeholders = "(" + config.columns.map(() => "?").join(",") + ")";
      const updates = config.columns.slice(1).map((c) => c + "=VALUES(" + c + ")").join(",");
      await execShardSql(shard, "INSERT INTO " + config.table + " (" + config.columns.join(",") + ") VALUES " + placeholders + " ON DUPLICATE KEY UPDATE " + updates, values);
      await sql(env, "INSERT INTO senbet_entity_locator (entity_type,entity_id,shard_id) VALUES (?,?,?) ON DUPLICATE KEY UPDATE shard_id=VALUES(shard_id)", [table, String(row.id), shard.shardId]);
    } catch {}
  } else {
    try {
      await sql(env, "INSERT INTO senbet_entity_locator (entity_type,entity_id,shard_id) VALUES (?,?,?) ON DUPLICATE KEY UPDATE shard_id=VALUES(shard_id)", [table, String(row.id), "org01_s1"]);
    } catch {}
  }
  if (!(await migrationDone(env)) && env?.SENBET_DB) await env.SENBET_DB.put(idKey(table, row.id), JSON.stringify(row));
  return row;
}

async function remove(env, table, id) {
  if (!hasTiDbConfig(env)) {
    await rawKvDelete(env, idKey(table, id));
    return;
  }
  const config = CORE_TABLES[table];
  const shard = await locateEntityShard(env, table, id);
  if (config) {
    await sql(env, "DELETE FROM " + config.table + " WHERE id = ?", [String(id)]);
    if (shard && shard.shardId !== "org01_s1") {
      try { await execShardSql(shard, "DELETE FROM " + config.table + " WHERE id = ?", [String(id)]); } catch {}
    }
  } else {
    await sql(env, "DELETE FROM senbet_records WHERE table_name = ? AND record_id = ?", [table, String(id)]);
  }
  try { await sql(env, "DELETE FROM senbet_entity_locator WHERE entity_type = ? AND entity_id = ?", [table, String(id)]); } catch {}
  if (!(await migrationDone(env)) && env?.SENBET_DB) await env.SENBET_DB.delete(idKey(table, id));
}

async function kvGet(env, key) {
  if (!hasTiDbConfig(env)) return rawKvGet(env, key);
  const rows = await sql(env, "SELECT value, expires_at FROM senbet_kv WHERE key_name = ? LIMIT 1", [key]);
  if (rows[0]) {
    const expires = rows[0].expires_at == null ? null : Number(rows[0].expires_at);
    if (expires && expires <= Date.now()) {
      await sql(env, "DELETE FROM senbet_kv WHERE key_name = ?", [key]);
      return null;
    }
    return rows[0].value == null ? null : String(rows[0].value);
  }
  if (await migrationDone(env) || !env?.SENBET_DB) return null;
  return env.SENBET_DB.get(key);
}

async function kvPut(env, key, value, options = {}) {
  if (!hasTiDbConfig(env)) return rawKvPut(env, key, value, options);
  const ttl = Number(options.expirationTtl || 0);
  const expiresAt = ttl > 0 ? Date.now() + ttl * 1000 : null;
  await sql(env, "INSERT INTO senbet_kv (key_name,value,expires_at) VALUES (?,?,?) ON DUPLICATE KEY UPDATE value=VALUES(value), expires_at=VALUES(expires_at)", [key, String(value), expiresAt]);
  if (!(await migrationDone(env)) && env?.SENBET_DB) {
    await rawKvPut(env, key, value, options);
  }
}

async function kvDelete(env, key) {
  if (!hasTiDbConfig(env)) return rawKvDelete(env, key);
  await sql(env, "DELETE FROM senbet_kv WHERE key_name = ?", [key]);
  if (!(await migrationDone(env)) && env?.SENBET_DB) await env.SENBET_DB.delete(key);
}

async function getDbSetting(env, key) {
  if (hasTiDbConfig(env)) {
    try {
      const rows = await sql(env, "SELECT setting_value FROM senbet_settings WHERE setting_key = ? LIMIT 1", [String(key)]);
      if (rows[0]?.setting_value != null) {
        return parsePayload(rows[0].setting_value) ?? rows[0].setting_value;
      }
    } catch {}
  }
  return parsePayload(await kvGet(env, "settings:" + String(key)));
}

async function setDbSetting(env, key, value, updatedBy = "system") {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  if (hasTiDbConfig(env)) {
    await sql(env, "INSERT INTO senbet_settings (setting_key, setting_value, updated_by, updated_at) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value), updated_by=VALUES(updated_by), updated_at=VALUES(updated_at)", [
      String(key), serialized, String(updatedBy || "system"), now()
    ]);
  } else {
    await kvPut(env, "settings:" + String(key), serialized);
  }
}

async function deleteDbSetting(env, key) {
  if (hasTiDbConfig(env)) {
    await sql(env, "DELETE FROM senbet_settings WHERE setting_key = ?", [String(key)]).catch(() => {});
  }
  await kvDelete(env, "settings:" + String(key)).catch(() => {});
}

async function nextId(env, table) {
  const key = "seq:" + table;
  const n = Number((await kvGet(env, key)) || 0) + 1;
  await kvPut(env, key, String(n));
  return n;
}

// ---------------- HMAC Signing, Admin OTP/Email Config & Multi-Drive Routing ----------------
async function getOtpEmailConfig(env) {
  let saved = null;
  try {
    saved = await getDbSetting(env, "otp_email");
  } catch {}
  if (!saved) {
    try {
      saved = parsePayload(await kvGet(env, "meta:otp_email"));
    } catch {}
  }
  const adminResendKey = String(saved?.resendApiKey || "").trim();
  const envResendKey = String(env?.RESEND_API_KEY || "").trim();
  const adminFromEmail = String(saved?.resendFromEmail || "").trim();
  const envFromEmail = String(env?.RESEND_FROM_EMAIL || "").trim();
  const adminGasOtpUrl = String(saved?.gasOtpUrl || "").trim();
  const envGasOtpUrl = String(env?.GAS_OTP_URL || "").trim();
  const adminHmacSecret = String(saved?.gasHmacSecret || "").trim();
  const envHmacSecret = String(env?.GAS_HMAC_SECRET || "").trim();
  return {
    resendApiKey: adminResendKey || envResendKey,
    resendFromEmail: adminFromEmail || envFromEmail || "SENBET Portal <onboarding@resend.dev>",
    gasOtpUrl: adminGasOtpUrl || envGasOtpUrl,
    gasHmacSecret: adminHmacSecret || envHmacSecret,
    source: (adminResendKey || adminGasOtpUrl || adminHmacSecret) ? "admin" : (envResendKey || envGasOtpUrl || envHmacSecret) ? "env" : "none",
    updatedAt: saved?.updatedAt || null,
    updatedBy: saved?.updatedBy || null
  };
}

function parseDriveConfigs(env, defaultHmacSecret = "") {
  const raw = String(env?.GAS_DRIVES_JSON || "").trim();
  const defaultSecret = String(defaultHmacSecret || env?.GAS_HMAC_SECRET || "").trim();
  if (raw) {
    try {
      const list = JSON.parse(raw);
      if (Array.isArray(list) && list.length > 0) {
        const parsed = list
          .map((d, i) => ({
            driveId: String(d.driveId || `D${i + 1}`),
            label: String(d.label || `Drive #${i + 1} (${d.driveId || "D" + (i + 1)})`),
            scriptUrl: String(d.scriptUrl || d.url || "").trim(),
            hmacSecret: String(d.hmacSecret || defaultSecret || "").trim()
          }))
          .filter((d) => d.scriptUrl);
        if (parsed.length > 0) return parsed;
      }
    } catch {}
  }
  const single = String(env?.GOOGLE_DRIVE_SCRIPT_URL || "").trim();
  if (!single) return [];
  return [{ driveId: "D1", label: "Drive #1 (Primary)", scriptUrl: single, hmacSecret: defaultSecret }];
}

function isValidDriveScriptUrl(rawUrl) {
  const raw = String(rawUrl || "").trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" && (parsed.hostname === "script.google.com" || parsed.hostname.endsWith(".googleusercontent.com"));
  } catch {
    return false;
  }
}

async function resolveDriveConfigs(env) {
  const [tgCfg, otpCfg] = await Promise.all([
    getTelegramConfig(env).catch(() => null),
    getOtpEmailConfig(env).catch(() => null)
  ]);
  const defaultHmac = String(otpCfg?.gasHmacSecret || env?.GAS_HMAC_SECRET || "").trim();
  const envConfigs = parseDriveConfigs(env, defaultHmac);
  const out = [];
  if (tgCfg && tgCfg.driveScriptUrl && isValidDriveScriptUrl(tgCfg.driveScriptUrl)) {
    out.push({
      driveId: "D1",
      label: "Drive #1 (Admin Config)",
      scriptUrl: tgCfg.driveScriptUrl,
      hmacSecret: defaultHmac
    });
  }
  for (const c of envConfigs) {
    if (!out.some((x) => x.scriptUrl === c.scriptUrl)) out.push(c);
  }
  return out;
}

async function syncDriveAccountsRegistry(env) {
  if (!hasTiDbConfig(env)) return;
  const configs = await resolveDriveConfigs(env);
  for (const cfg of configs) {
    await sql(env, "INSERT INTO senbet_drive_accounts (drive_id, label, script_url, status) VALUES (?, ?, ?, 'ACTIVE') ON DUPLICATE KEY UPDATE label=VALUES(label), script_url=VALUES(script_url)", [cfg.driveId, cfg.label, cfg.scriptUrl]);
  }
}

async function signGasPayload(payload, secret) {
  if (!secret) return payload;
  const ts = Date.now();
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const action = String(payload.action || "");
  const canonical = `${ts}:${nonce}:${action}`;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sig = Array.from(new Uint8Array(sigBuf)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return { ...payload, ts, nonce, sig };
}

async function fetchGoogleAppsScript(url, init = {}) {
  return fetch(url, { ...init, redirect: "follow" });
}

async function callDriveScript(env, driveCfg, payload) {
  let secret = String(driveCfg?.hmacSecret || "").trim();
  if (!secret) {
    const otpCfg = await getOtpEmailConfig(env).catch(() => null);
    secret = String(otpCfg?.gasHmacSecret || env?.GAS_HMAC_SECRET || "").trim();
  }
  const signed = await signGasPayload(payload, secret);
  const res = await fetchGoogleAppsScript(driveCfg.scriptUrl, {
    method: "POST",
    headers: { "content-type": "text/plain;charset=utf-8" },
    body: JSON.stringify(signed)
  });
  const raw = await res.text();
  let parsed = null;
  try { parsed = raw ? JSON.parse(raw) : null; } catch {}
  if (!res.ok || !parsed) {
    throw new Error(`Drive ${driveCfg.driveId} HTTP ${res.status}: ${raw.slice(0, 200)}`);
  }
  return parsed;
}

async function refreshDriveQuota(env, driveCfg) {
  const data = await callDriveScript(env, driveCfg, { action: "quota" });
  if (!data.ok && data.error) throw new Error(data.error);
  const limitBytes = Number(data.limitBytes || 16106127360);
  const usageBytes = Number(data.usageBytes || 0);
  const availableBytes = Number(data.availableBytes ?? Math.max(0, limitBytes - usageBytes - 262144000));
  const mailRemaining = Number(data.mailRemainingQuota ?? 100);
  await sql(env, "UPDATE senbet_drive_accounts SET limit_bytes=?, usage_bytes=?, available_bytes=?, mail_remaining_quota=?, status='ACTIVE', updated_at=? WHERE drive_id=?", [
    limitBytes, usageBytes, availableBytes, mailRemaining, Date.now(), driveCfg.driveId
  ]);
  return { driveId: driveCfg.driveId, limitBytes, usageBytes, availableBytes, mailRemainingQuota: mailRemaining };
}

// Upload routing is intentionally configuration-only. Do not scan every Drive,
// refresh quotas, or reserve capacity inside an upload request: each TiDB query and
// Apps Script call consumes the Workers Free subrequest budget. The scheduled
// maintenance task refreshes quota telemetry separately. Prefer an existing group
// affinity, otherwise use the first configured Drive.
async function selectDriveForUpload(env, fileSize, preferredDriveId = null) {
  const configs = await resolveDriveConfigs(env);
  if (!configs.length) return { error: "የGoogle Drive ማገናኛ አልተዋቀረም።", status: 503 };
  const selected = preferredDriveId
    ? configs.find((cfg) => cfg.driveId === preferredDriveId)
    : null;
  return { drive: selected || configs[0] };
}

async function getDriveConfigForId(env, driveId) {
  const configs = await resolveDriveConfigs(env);
  if (!configs.length) return null;
  return configs.find((c) => c.driveId === driveId) || configs[0];
}

// ---------------- Auth, Security, Hashing & Permissions ----------------
const sortNewest = (a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")) || Number(b.id) - Number(a.id);
const sortName = (a, b) => String(a.fullName || "").localeCompare(String(b.fullName || ""));
const safeUser = (u) => {
  if (!u) return null;
  const { password, passwordHash, passwordSalt, ...rest } = u;
  return {
    ...rest,
    email: rest.email || null,
    status: rest.status || "ACTIVE",
    mustChangePassword: Boolean(rest.mustChangePassword),
    tokenVersion: Number(rest.tokenVersion || 1),
    subDeptId: rest.subDeptId || null
  };
};

function division(grade) { return grade >= 1 && grade <= 4 ? "wetani" : grade <= 6 ? "maekelawi" : "wetat"; }
function gradeByAge(age) { return age <= 10 ? 1 : age <= 14 ? 3 : age <= 17 ? 5 : 7; }

function constantTimeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function applyPepperToPassword(env, password, usePepper) {
  const raw = String(password || "");
  if (new TextEncoder().encode(raw).length > MAX_PASSWORD_UTF8_BYTES) {
    throw new Error("የይለፍ ቃሉ ከ512 ባይት መብለጥ አይችልም።");
  }
  const pepper = String(env.PASSWORD_PEPPER || "").trim();
  if (!usePepper || !pepper) return new TextEncoder().encode(raw);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pepper), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw));
  return new Uint8Array(sig);
}

async function hashPassword(env, password, saltBytes, usePepper = Boolean(env.PASSWORD_PEPPER)) {
  const inputBytes = await applyPepperToPassword(env, password, usePepper);
  const key = await crypto.subtle.importKey("raw", inputBytes, "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: saltBytes, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" }, key, 256);
  return Array.from(new Uint8Array(bits)).map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function verifyPassword(env, user, password) {
  if (new TextEncoder().encode(String(password || "")).length > MAX_PASSWORD_UTF8_BYTES) return false;
  if (user.passwordHash && user.passwordSalt) {
    const usePepper = Boolean(user.peppered && env.PASSWORD_PEPPER);
    const derived = await hashPassword(env, password, new Uint8Array(user.passwordSalt), usePepper);
    return constantTimeHexEqual(derived, user.passwordHash);
  }
  return constantTimeHexEqual(String(user.password || ""), String(password || ""));
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(value)));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function makeToken(env, user) {
  const token = Array.from(crypto.getRandomValues(new Uint8Array(24))).map((x) => x.toString(16).padStart(2, "0")).join("");
  await put(env, "sessions", { id: token, token, userId: user.id, tokenVersion: Number(user.tokenVersion || 1), createdAt: now() });
  return token;
}

async function invalidateUserSessions(env, userId) {
  const sessions = await all(env, "sessions");
  for (const s of sessions) {
    if (String(s.userId) === String(userId)) await remove(env, "sessions", s.token);
  }
}

async function auth(req, env) {
  const header = req.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return { error: "እባክዎ መጀመሪያ ወደ ስርዓቱ ይግቡ።", status: 401 };
  const s = await get(env, "sessions", token);
  const u = s ? await get(env, "users", s.userId) : null;
  if (!u) return { error: "የመግቢያ ጊዜዎ አብቅቷል፤ እባክዎ እንደገና ይግቡ።", status: 401 };
  if (u.status === "DISABLED") return { error: "ይህ መለያ በአስተዳደር ታግዷል።", status: 403 };
  if (s.tokenVersion && Number(u.tokenVersion || 1) !== Number(s.tokenVersion)) {
    await remove(env, "sessions", token);
    return { error: "የይለፍ ቃል ስለተቀየረ የመግቢያ ክፍለ ጊዜዎ ተቋርጧል። እባክዎ እንደገና ይግቡ።", status: 401 };
  }
  return { user: u, token };
}

function defaultSystemSettings() {
  return {
    ethiopian_calendar: true,
    absence_alerts: true,
    telegram_bridge_notifications: false,
    registration_approval_queue: true,
    universal_exports: true,
    updatedAt: now(),
    updatedBy: "system"
  };
}

async function getSystemSettings(env) {
  const dbVal = await getDbSetting(env, "portal").catch(() => null);
  if (dbVal && typeof dbVal === "object") {
    return { ...defaultSystemSettings(), ...dbVal };
  }
  const raw = await kvGet(env, "meta:system_settings");
  if (!raw) return defaultSystemSettings();
  return { ...defaultSystemSettings(), ...(parsePayload(raw) || {}) };
}

function defaultDeptPermission(deptId) {
  const isChoir = deptId === "choir";
  return {
    deptId,
    allowPdf: true,
    allowExcel: true,
    allowDoc: true,
    allowPpt: true,
    allowVideo: isChoir,
    allowAudio: isChoir,
    allowTelegram: true,
    allowGdriveTemp: true,
    updatedAt: now()
  };
}

async function getDeptPermission(env, deptId) {
  const existing = await get(env, "dept_permissions", deptId);
  if (existing) return existing;
  const dept = await get(env, "departments", deptId);
  const def = defaultDeptPermission(deptId);
  if (dept && dept.allowsMedia) {
    def.allowVideo = true;
    def.allowAudio = true;
  }
  return def;
}

// ---------------- Upload Validation, Magic Bytes & Mime ----------------
function preserveFileName(value) { return String(value || "file").split(/[\\/]/).pop().replace(/[\r\n\0]/g, "_").trim() || "file"; }
function safeName(s) { return preserveFileName(s).replace(/["<>|:*?]/g, "_"); }
function disposition(type, name) {
  const n = preserveFileName(name || "download");
  const ascii = n.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(n)}`;
}

function mimeFor(name) {
  const e = (String(name).split(".").pop() || "").toLowerCase();
  return ({
    pdf: "application/pdf",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ppt: "application/vnd.ms-powerpoint",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    txt: "text/plain",
    csv: "text/csv",
    mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", aac: "audio/mp4", flac: "audio/flac",
    mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", avi: "video/x-msvideo", mkv: "video/x-matroska",
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml"
  })[e] || "application/octet-stream";
}

function resourceType(name, mime, explicit) {
  const n = (name || "").toLowerCase(), m = (mime || "").toLowerCase();
  if (m === "application/pdf" || n.endsWith(".pdf")) return "pdf";
  if (m.startsWith("audio/") || /\.(mp3|wav|ogg|m4a|aac|flac)$/.test(n)) return "audio";
  if (m.startsWith("video/") || /\.(mp4|webm|mov|mkv|avi)$/.test(n)) return "video";
  if (DOC_EXT.has((n.split(".").pop() || "").toLowerCase())) return "doc";
  return ["pdf", "audio", "video", "doc"].includes(explicit) ? explicit : null;
}

function filePermissionCategory(name, mime = "") {
  const ext = (String(name || "").toLowerCase().split(".").pop() || "");
  if (ext === "pdf" || mime === "application/pdf") return "pdf";
  if (ext === "xls" || ext === "xlsx" || ext === "ods" || ext === "csv") return "excel";
  if (ext === "ppt" || ext === "pptx" || ext === "odp") return "ppt";
  if (AUDIO_EXT.has(ext) || mime.startsWith("audio/")) return "audio";
  if (VIDEO_EXT.has(ext) || mime.startsWith("video/")) return "video";
  return "doc";
}

function fileClass(name, mime = "") {
  const ext = String(name || "").toLowerCase().split(".").pop() || "";
  if (BLOCKED_EXT.has(ext)) return null;
  if (ext === "pdf" || mime === "application/pdf") return "pdf";
  if (AUDIO_EXT.has(ext) || mime.startsWith("audio/")) return "audio";
  if (VIDEO_EXT.has(ext) || mime.startsWith("video/")) return "video";
  if (DOC_EXT.has(ext) || mime.startsWith("image/") || mime === "text/plain" || mime === "text/csv") return "doc";
  return null;
}

function validateUpload(name, mime, size) {
  const ext = String(name || "").toLowerCase().split(".").pop() || "";
  if (BLOCKED_EXT.has(ext) || String(mime || "").toLowerCase().includes("text/html") || String(mime || "").toLowerCase().includes("javascript")) {
    return { error: "ይህ የፋይል ቅርጸት (.html, .js, .exe) ለደህንነት ሲባል የተከለከለ ነው።" };
  }
  const kind = fileClass(name, mime);
  if (!kind) return { error: "የተፈቀዱት የፋይል አይነቶች PDF፣ Word/Excel/PPT፣ ምስሎች፣ Audio እና Video ናቸው።" };
  const limit = kind === "audio" || kind === "video" ? MEDIA_LIMIT_BYTES : DOC_LIMIT_BYTES;
  if (size > limit) {
    return { error: kind === "audio" || kind === "video" ? "የሚዲያ ፋይሎች (Audio/Video) እስከ 250 MB ብቻ ናቸው።" : "ሰነዶች (PDF/Word/Excel/PPT) እስከ 70 MB ብቻ ናቸው።" };
  }
  return { kind, limit };
}

function isPdfMimeOrName(name, mime = "") { return String(mime).toLowerCase().includes("pdf") || String(name).toLowerCase().endsWith(".pdf"); }
function hasPdfSignature(bytes) {
  if (!bytes || bytes.length < 5) return false;
  let i0 = 0;
  while (i0 < Math.min(bytes.length, 64) && (bytes[i0] === 0x20 || bytes[i0] === 0x09 || bytes[i0] === 0x0a || bytes[i0] === 0x0d)) i0++;
  if (i0 < bytes.length && (bytes[i0] === 0x3c || bytes[i0] === 0x7b || bytes[i0] === 0x5b)) return false;
  for (let i = 0; i <= Math.min(bytes.length - 5, 1024); i++) {
    if (bytes[i] === 0x25 && bytes[i + 1] === 0x50 && bytes[i + 2] === 0x44 && bytes[i + 3] === 0x46 && bytes[i + 4] === 0x2d) return true;
  }
  return false;
}

function verifyUploadMagicBytes(name, mime, bytes) {
  if (!bytes || bytes.length < 2) return null;
  // Block executables (PE/MZ, ELF, Mach-O) and HTML/script payloads
  if (bytes[0] === 0x4d && bytes[1] === 0x5a) return "ተፈጻሚ (.exe/DLL) ፋይል መጫን የተከለከለ ነው።";
  if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return "ተፈጻሚ (ELF) ፋይል መጫን የተከለከለ ነው።";
  const headText = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 512))).toLowerCase();
  if (/^\s*(<!doctype\s+html|<html|<script|<iframe)/i.test(headText)) {
    return "HTML ወይም Script የያዘ ፋይል መጫን የተከለከለ ነው።";
  }
  if (isPdfMimeOrName(name, mime) && !hasPdfSignature(bytes)) {
    return "የተጫነው ፋይል ትክክለኛ የPDF ቅርጸት (%PDF-) የለውም።";
  }
  const ext = (String(name).toLowerCase().split(".").pop() || "");
  if (["docx", "xlsx", "pptx"].includes(ext)) {
    if (!(bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05))) {
      return `የተጫነው .${ext} ፋይል ትክክለኛ የOffice Open XML ቅርጸት የለውም።`;
    }
  }
  if (ext === "svg" || String(mime).toLowerCase().includes("svg")) {
    const svgText = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 65536)));
    if (/<script|<foreignObject|\son[a-z]+\s*=/i.test(svgText)) {
      return "SVG ፋይሉ ያልተፈቀደ Script ወይም Event Handler ስላለው ተከልክሏል።";
    }
  }
  return null;
}

function base64FromBytes(bytes) {
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 0x8000) chunks.push(String.fromCharCode(...bytes.subarray(i, Math.min(i + 0x8000, bytes.length))));
  return btoa(chunks.join(""));
}
function bytesFromBase64(b64) {
  const cleaned = String(b64 || "").includes(",") ? String(b64).split(",").pop() : String(b64 || "");
  const binary = atob(cleaned);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function isSafeGoogleDownloadUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl), host = parsed.hostname.toLowerCase();
    return parsed.protocol === "https:" && (host.endsWith(".googleusercontent.com") || host.endsWith(".google.com") || host.endsWith(".googleapis.com"));
  } catch { return false; }
}

// ---------------- Seed & Initial Catalog ----------------
async function ensureSeed(env) {
  if (await kvGet(env, "meta:initialized")) return;
  const depts = [
    ["education","ትምህርት ክፍል","የትምህርት ካሪኩለም፣ የመጽሐፍ ቅዱስና የቤተ ክርስቲያን ታሪክ ትምህርቶች አስተባባሪ",false],
    ["choir","መዝሙር ክፍል","የመዝሙር ልምምድ፣ የበገናና የከበሮ አገልግሎት (PDF፣ ኦዲዮ እና ቪዲዮ ግብአቶች)",true],
    ["property","ንብረት ክፍል","የሰንበት ትምህርት ቤቱ ንብረቶች፣ መጻሕፍትና ቁሳቁስ አስተዳደር",false],
    ["charity","በጎ አድራጎት ክፍል","የድጋፍ፣ የጉብኝት እና የበጎ አድራጎት አገልግሎት ማስተባበሪያ",false],
    ["member_admin","አባላት አስተዳደር ክፍል","የአባላት መረጃ፣ ስነ-ምግባርና ለሁሉም ክፍሎች መልእክት ማስተላለፊያ",false]
  ];
  for (const [id, label, description, allowsMedia] of depts) {
    await put(env, "departments", { id, label, description, allowsMedia, createdAt: now() });
    await put(env, "dept_permissions", defaultDeptPermission(id));
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const peppered = Boolean(env.PASSWORD_PEPPER);
  const hash = await hashPassword(env, "admin123", salt, peppered);
  await put(env, "users", {
    id: 1,
    username: "admin",
    email: "admin@senbet.local",
    passwordHash: hash,
    passwordSalt: Array.from(salt),
    peppered,
    fullName: "SENBET Administrator",
    role: "head",
    status: "ACTIVE",
    mustChangePassword: false,
    tokenVersion: 1,
    age: 32,
    educationLevel: "ዲግሪ",
    assignedGrade: null,
    department: null,
    subject: null,
    phone: null,
    createdAt: now()
  });
  await kvPut(env, "seq:users", "1");
  await kvPut(env, "meta:initialized", "1");
}

const DEFAULT_FINANCE_ACCOUNTS = [
  { id: "acc_cash", name: "የሰንበት ካዝና (Cash)", account_type: "cash", current_balance_cents: 0, is_active: 1 },
  { id: "acc_bank", name: "የባንክ ሂሳብ (Bank)", account_type: "bank", current_balance_cents: 0, is_active: 1 }
];

const DEFAULT_FINANCE_CATEGORIES = [
  { id: "cat_monthly", name: "ወርሃዊ መዋጮ (Monthly Dues)", tx_type: "income", dept_id: "member_admin" },
  { id: "cat_donation", name: "ልዩ ስጦታ / በጎ አድራጎት", tx_type: "income", dept_id: "charity" },
  { id: "cat_event", name: "የበዓልና መርሐ ግብር ገቢ", tx_type: "income", dept_id: null },
  { id: "cat_materials", name: "የትምህርትና ንብረት ወጪ", tx_type: "expense", dept_id: "property" },
  { id: "cat_choir", name: "የመዝሙር ክፍል ወጪ", tx_type: "expense", dept_id: "choir" },
  { id: "cat_other", name: "አጠቃላይ ገቢ/ወጪ", tx_type: "expense", dept_id: null }
];

async function ensureFinanceSeed(env) {
  if (!hasTiDbConfig(env)) {
    const existingAcc = parsePayload(await kvGet(env, "meta:finance_accounts"));
    if (!Array.isArray(existingAcc) || existingAcc.length === 0) {
      await kvPut(env, "meta:finance_accounts", JSON.stringify(DEFAULT_FINANCE_ACCOUNTS.map((a) => ({ ...a, created_at: now() }))));
    }
    const existingCat = parsePayload(await kvGet(env, "meta:finance_categories"));
    if (!Array.isArray(existingCat) || existingCat.length === 0) {
      await kvPut(env, "meta:finance_categories", JSON.stringify(DEFAULT_FINANCE_CATEGORIES.map((c) => ({ ...c, created_at: now() }))));
    }
    return;
  }
  const existing = await sql(env, "SELECT id FROM senbet_finance_accounts LIMIT 1");
  if (existing.length > 0) return;
  for (const a of DEFAULT_FINANCE_ACCOUNTS) {
    await sql(env, "INSERT IGNORE INTO senbet_finance_accounts (id, name, account_type, current_balance_cents, is_active, created_at) VALUES (?, ?, ?, 0, 1, ?)", [a.id, a.name, a.account_type, now()]);
  }
  for (const c of DEFAULT_FINANCE_CATEGORIES) {
    await sql(env, "INSERT IGNORE INTO senbet_finance_categories (id, name, tx_type, dept_id, created_at) VALUES (?, ?, ?, ?, ?)", [c.id, c.name, c.tx_type, c.dept_id, now()]);
  }
}

// ---------------- Notifications, Email OTP & Turnstile ----------------
async function verifyTurnstileToken(env, token, remoteIp = null) {
  const secret = String(env.TURNSTILE_SECRET_KEY || "").trim();
  if (!secret) return true;
  if (!token || typeof token !== "string") return false;
  try {
    const form = new URLSearchParams();
    form.set("secret", secret);
    form.set("response", token);
    if (remoteIp) form.set("remoteip", remoteIp);
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    const data = await res.json().catch(() => null);
    return Boolean(data?.success);
  } catch { return false; }
}

async function sendTelegramBridgeNotification(env, text) {
  const settings = await getSystemSettings(env);
  if (!settings.telegram_bridge_notifications) return;
  const { botToken: token, chatId } = await getTelegramConfig(env);
  if (!token || !chatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: String(text).slice(0, 3800) })
    });
  } catch {}
}

async function sendOtpEmail(env, { to, fullName, otpCode, traceId, useResend = false }) {
  const otpCfg = await getOtpEmailConfig(env).catch(() => ({
    resendApiKey: String(env?.RESEND_API_KEY || "").trim(),
    resendFromEmail: String(env?.RESEND_FROM_EMAIL || "SENBET Portal <onboarding@resend.dev>").trim(),
    gasOtpUrl: String(env?.GAS_OTP_URL || "").trim(),
    gasHmacSecret: String(env?.GAS_HMAC_SECRET || "").trim()
  }));

  if (useResend && otpCfg.resendApiKey) {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${otpCfg.resendApiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          from: otpCfg.resendFromEmail || "SENBET Portal <onboarding@resend.dev>",
          to: [to],
          subject: "ደቂቀ መዊዕ ሰንበት ትምህርት ቤት - የይለፍ ቃል መቀየሪያ ኮድ (OTP)",
          html: `<div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:24px;border:1px solid #e2e8f0;border-radius:12px;"><h2>የይለፍ ቃል መቀየሪያ ኮድ (OTP)</h2><p>ሰላም ${String(fullName).replace(/</g, "&lt;")}፣</p><p>የማረጋገጫ ኮድዎ (ከ10 ደቂቃ በኋላ ያልፋል)፦</p><div style="font-size:28px;font-weight:700;letter-spacing:6px;padding:12px;background:#f8fafc;text-align:center;border-radius:8px;">${otpCode}</div></div>`
        })
      });
      if (res.ok) return { ok: true, provider: "resend" };
      const errText = await res.text().catch(() => "");
      await logHealthEvent(env, { traceId, stage: "EMAIL_OTP", targetNode: "Resend API", message: "Resend OTP email delivery failed", details: errText, statusCode: res.status });
    } catch (e) {
      await logHealthEvent(env, { traceId, stage: "EMAIL_OTP", targetNode: "Resend API", message: String(e?.message || e), statusCode: 502 });
    }
  }

  // Fallback / primary for non-admin users: Google Apps Script MailApp via saved Admin URL or Drive Script URLs
  const candidates = [];
  if (otpCfg.gasOtpUrl && isValidDriveScriptUrl(otpCfg.gasOtpUrl)) {
    candidates.push({ driveId: "GAS_OTP", label: "Dedicated MailApp OTP", scriptUrl: otpCfg.gasOtpUrl, hmacSecret: otpCfg.gasHmacSecret });
  }
  for (const d of await resolveDriveConfigs(env)) {
    if (!candidates.some((c) => c.scriptUrl === d.scriptUrl)) candidates.push(d);
  }

  for (const cfg of candidates) {
    try {
      const result = await callDriveScript(env, cfg, { action: "sendOtp", to, fullName, otpCode });
      if (result?.ok) {
        if (result.remainingQuota != null && hasTiDbConfig(env)) {
          await sql(env, "UPDATE senbet_drive_accounts SET mail_remaining_quota = ? WHERE drive_id = ?", [Number(result.remainingQuota), cfg.driveId]).catch(() => {});
        }
        return { ok: true, provider: cfg.driveId };
      }
      if (Number(result?.remainingQuota) === 0) {
        await logHealthEvent(env, { traceId, stage: "EMAIL_OTP", targetNode: cfg.driveId, message: `ችግሩ በEmail OTP መላኪያ (${cfg.label} MailApp ቀሪ ኮታ 0 ደርሷል) ላይ ነው`, statusCode: 429 });
      }
    } catch (e) {
      await logHealthEvent(env, { traceId, stage: "EMAIL_OTP", targetNode: cfg.driveId, message: String(e?.message || e), statusCode: 502 });
    }
  }
  return { ok: false, error: "የEmail OTP መላኪያ አልተሳካም፤ በAdmin Settings ውስጥ Google Apps Script URL ወይም Resend API Key ያስገቡ።" };
}

// ---------------- File Storage, Telegram Relay & Telegram-to-Drive Re-hydration ----------------
class DriveFileDeletedError extends Error {
  constructor(message = "ፋይሉ ከGoogle Drive ተሰርዟል።") { super(message); this.name = "DriveFileDeletedError"; }
}
function isDriveMissingErrorText(text) {
  return /not found|deleted|trashed|no such file|does not exist|no item with the given id|ፋይሉ አልተገኘም|ተሰርዟል/i.test(String(text || ""));
}
function expirationTime(row) {
  if (Number.isFinite(Number(row?.expiresAt)) && Number(row.expiresAt) > 0) return Number(row.expiresAt);
  if (row?.createdAt) { const p = Date.parse(String(row.createdAt).replace(" ", "T") + "Z"); if (Number.isFinite(p)) return p + FILE_TTL_MS; }
  return null;
}
function isExpired(row, at = Date.now()) {
  if (!row || row.storageMode === "telegram_perm" || row.storageMode === "gdrive_perm" || (Array.isArray(row.telegramParts) && row.telegramParts.length > 0 && row.telegramPermanent)) {
    return false;
  }
  const expires = expirationTime(row);
  return expires !== null && expires <= at;
}
function extractGoogleDriveFileId(row) {
  const direct = String(row?.googleDriveFileId || "").trim().replace(/^gdrive:/i, "");
  if (direct) return direct;
  const arrId = Array.isArray(row?.googleDriveFileIds) ? row.googleDriveFileIds.find((x) => typeof x === "string" && x.trim()) : "";
  if (arrId) return String(arrId).trim();
  const value = String(row?.fileUrl || row?.pdfUrl || "").trim();
  if (!value) return "";
  if (/^gdrive:/i.test(value)) return value.slice(7).trim();
  return "";
}

async function getTelegramConfig(env) {
  let saved = null;
  try {
    saved = await getDbSetting(env, "drive_telegram");
  } catch {}
  if (!saved) {
    try {
      saved = parsePayload(await kvGet(env, "meta:telegram_config"));
    } catch {}
  }
  const adminScriptUrl = String(saved?.driveScriptUrl || "").trim();
  const envScriptUrl = String(env?.GOOGLE_DRIVE_SCRIPT_URL || "").trim();
  const driveScriptUrl = adminScriptUrl || envScriptUrl;
  const driveScriptSource = adminScriptUrl ? "admin" : envScriptUrl ? "env" : "none";
  const adminToken = String(saved?.botToken || "").trim();
  const adminChatId = String(saved?.chatId || "").trim();
  const envToken = String(env?.TELEGRAM_BOT_TOKEN || "").trim();
  const envChatId = String(env?.TELEGRAM_STORAGE_CHAT_ID || "").trim();
  const botToken = adminToken || envToken;
  const chatId = adminChatId || envChatId;
  const folderId = String(saved?.folderId || env?.GOOGLE_DRIVE_FOLDER_ID || "").trim();
  const autoRelayOnDriveUpload = saved?.autoRelayOnDriveUpload !== false;
  const source = adminToken && adminChatId ? "admin" : envToken && envChatId ? "env" : "none";
  return {
    driveScriptUrl,
    driveScriptSource,
    botToken,
    chatId,
    folderId,
    autoRelayOnDriveUpload,
    botUsername: saved?.botUsername || null,
    updatedAt: saved?.updatedAt || null,
    updatedBy: saved?.updatedBy || null,
    source
  };
}

function maskSecret(token) {
  const t = String(token || "").trim();
  if (!t) return "";
  if (t.length <= 10) return "****";
  return `${t.slice(0, 5)}...${t.slice(-4)}`;
}

async function telegramStoreChunk(env, { blob, fileName, mimeType }) {
  const { botToken: token, chatId } = await getTelegramConfig(env);
  if (!token || !chatId) throw new Error("Telegram storage is not configured.");
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const form = new FormData();
      form.append("chat_id", chatId);
      const docBlob = blob instanceof Blob ? blob : new Blob([blob], { type: mimeType || "application/octet-stream" });
      form.append("document", docBlob, fileName);
      const response = await fetch("https://api.telegram.org/bot" + encodeURIComponent(token) + "/sendDocument", { method: "POST", body: form });
      const raw = await response.text();
      let data = null; try { data = raw ? JSON.parse(raw) : null; } catch {}
      const fileId = data?.result?.document?.file_id || data?.result?.video?.file_id || data?.result?.audio?.file_id || data?.result?.voice?.file_id || data?.result?.animation?.file_id;
      if (response.ok && data?.ok && typeof fileId === "string" && fileId) return fileId;
      const message = data?.description || "Telegram sendDocument failed (HTTP " + response.status + ").";
      if (response.status < 500 && response.status !== 429) throw new Error(message);
      lastError = new Error(message);
    } catch (error) { lastError = error; if (attempt === 2) break; }
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
  }
  throw lastError || new Error("Telegram upload failed.");
}

async function telegramChunkBytes(env, fileId, expectPdf = false) {
  const { botToken: token } = await getTelegramConfig(env);
  if (!token) throw new Error("Telegram storage is not configured.");
  const metaResponse = await fetch("https://api.telegram.org/bot" + encodeURIComponent(token) + "/getFile?file_id=" + encodeURIComponent(fileId));
  const meta = await metaResponse.json().catch(() => null);
  const path = meta?.result?.file_path;
  if (!metaResponse.ok || !meta?.ok || !path) throw new Error(meta?.description || "Telegram getFile failed.");
  const response = await fetch("https://api.telegram.org/file/bot" + encodeURIComponent(token) + "/" + path);
  const ct = (response.headers.get("content-type") || "").toLowerCase();
  if (!response.ok || ct.includes("text/html") || ct.includes("application/json")) throw new Error("Telegram file download failed.");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length) throw new Error("Telegram returned an empty chunk.");
  if (expectPdf && !hasPdfSignature(bytes)) throw new Error("Telegram response is not a valid %PDF- file.");
  return bytes;
}

async function resolveDriveDownloadSource(env, fileId, driveId = null) {
  const cfg = await getDriveConfigForId(env, driveId);
  if (cfg) {
    try {
      const target = new URL(cfg.scriptUrl); target.searchParams.set("fileId", fileId);
      const upstream = await fetch(target.toString(), { redirect: "follow" });
      const ct = (upstream.headers.get("content-type") || "").toLowerCase();
      if (upstream.ok && !ct.includes("text/html")) {
        const rawBytes = new Uint8Array(await upstream.arrayBuffer());
        let startsJson = false;
        for (let i = 0; i < Math.min(rawBytes.length, 32); i++) { const c = rawBytes[i]; if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) continue; startsJson = c === 0x7b; break; }
        if (ct.includes("application/json") || startsJson) {
          let payload = null; try { payload = JSON.parse(new TextDecoder().decode(rawBytes)); } catch {}
          if (payload?.deleted === true || payload?.trashed === true) throw new DriveFileDeletedError(payload?.error || "ፋይሉ ከGoogle Drive ተሰርዟል።");
          if (payload?.error || payload?.status === "error") {
            const msg = String(payload?.error || payload?.message || "Google Drive error");
            if (isDriveMissingErrorText(msg)) throw new DriveFileDeletedError(msg);
            throw new Error(msg);
          }
          const dest = payload?.downloadUrl || payload?.url;
          if (dest && isSafeGoogleDownloadUrl(String(dest).trim())) {
            return { directUrl: String(dest).trim(), authHeader: (typeof payload?.authHeader === "string" && payload.authHeader.startsWith("Bearer ")) ? payload.authHeader : undefined };
          }
          const encoded = payload?.base64 || payload?.data;
          if (encoded) { const bytes = bytesFromBase64(encoded); if (bytes.byteLength > 0) return { bytes }; }
        } else if (rawBytes.byteLength > 0) return { bytes: rawBytes };
      }
    } catch (error) { if (error instanceof DriveFileDeletedError) throw error; }
  }
  return { directUrl: "https://drive.usercontent.google.com/download?id=" + encodeURIComponent(fileId) + "&export=download&confirm=t" };
}

async function driveChunkBytes(env, fileId, expectPdf = false, driveId = null) {
  const source = await resolveDriveDownloadSource(env, fileId, driveId);
  if (source.bytes) { if (expectPdf && !hasPdfSignature(source.bytes)) throw new Error("Google Drive PDF failed %PDF- validation."); return source.bytes; }
  const candidates = [source.directUrl, "https://drive.usercontent.google.com/download?id=" + encodeURIComponent(fileId) + "&export=download&confirm=t", "https://drive.google.com/uc?export=download&confirm=t&id=" + encodeURIComponent(fileId)].filter(Boolean);
  let lastErr = null;
  for (let i = 0; i < candidates.length; i++) {
    const headers = {}; if (i === 0 && source.authHeader) headers.Authorization = source.authHeader;
    const response = await fetch(candidates[i], { headers, redirect: "follow" });
    if (response.status === 404 || response.status === 410) throw new DriveFileDeletedError("Google Drive HTTP " + response.status);
    if (!response.ok) { lastErr = new Error("Google Drive HTTP " + response.status); continue; }
    const ct = (response.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("text/html") || ct.includes("application/json")) { lastErr = new Error("Google Drive invalid content type " + ct); continue; }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!bytes.byteLength) { lastErr = new Error("Google Drive returned empty bytes."); continue; }
    if (expectPdf && !hasPdfSignature(bytes)) throw new Error("Google Drive response is not a valid %PDF- file.");
    return bytes;
  }
  throw lastErr || new Error("Google Drive download failed.");
}

async function uploadBufferToDrive(env, { bytes, fileName, mimeType, deptId = "", grade = "", skipTelegram = false }) {
  const sel = await selectDriveForUpload(env, bytes.byteLength);
  if (sel.error || !sel.drive) throw new Error(sel.error || "Drive unavailable");
  const driveCfg = sel.drive;
  const tgCfg = await getTelegramConfig(env);
  const shouldRelayTg = Boolean(!skipTelegram && tgCfg.autoRelayOnDriveUpload && tgCfg.botToken && tgCfg.chatId && bytes.byteLength <= TELEGRAM_MAX_FILE_BYTES);
  // For files > 5 MiB, try binary resumable PUT first to stay well within Cloudflare Workers CPU/RAM budgets.
  if (bytes.byteLength > 5 * 1024 * 1024) {
    const sess = await callDriveScript(env, driveCfg, { action: "createUploadSession", fileName, mimeType, fileSize: bytes.byteLength, folderId: tgCfg.folderId || undefined, deptId, grade }).catch(() => null);
    if (sess?.uploadUrl) {
      const putRes = await fetch(sess.uploadUrl, { method: "PUT", headers: { "Content-Type": mimeType || "application/octet-stream", "Content-Length": String(bytes.byteLength) }, body: bytes });
      const data = await putRes.json().catch(() => null);
      if (putRes.ok && (data?.id || data?.fileId)) {
        const driveFileId = String(data.id || data.fileId);
        let telegramFileId = null;
        if (shouldRelayTg) {
          const relay = await callDriveScript(env, driveCfg, { action: "relayToTelegram", fileId: driveFileId, botToken: tgCfg.botToken, chatId: tgCfg.chatId, fileName }).catch(() => null);
          if (relay?.ok && relay.telegramFileId) telegramFileId = String(relay.telegramFileId);
        }
        return { driveId: driveCfg.driveId, driveFileId, telegramFileId };
      }
    }
  }
  if (bytes.byteLength <= TELEGRAM_MAX_FILE_BYTES) {
    const uploadedDirect = await callDriveScript(env, driveCfg, {
      action: "uploadBase64",
      fileName,
      mimeType,
      folderId: tgCfg.folderId || undefined,
      deptId,
      grade,
      botToken: shouldRelayTg ? tgCfg.botToken : undefined,
      chatId: shouldRelayTg ? tgCfg.chatId : undefined,
      autoRelayToTelegram: shouldRelayTg,
      base64: base64FromBytes(bytes)
    }).catch(() => null);
    const fidDirect = uploadedDirect?.fileId || uploadedDirect?.id;
    if (fidDirect) {
      return {
        driveId: driveCfg.driveId,
        driveFileId: String(fidDirect),
        telegramFileId: uploadedDirect?.telegramFileId ? String(uploadedDirect.telegramFileId) : null
      };
    }
  }
  const sess = await callDriveScript(env, driveCfg, { action: "createUploadSession", fileName, mimeType, fileSize: bytes.byteLength, folderId: tgCfg.folderId || undefined, deptId, grade }).catch(() => null);
  if (sess?.uploadUrl) {
    const putRes = await fetch(sess.uploadUrl, { method: "PUT", headers: { "Content-Type": mimeType || "application/octet-stream", "Content-Length": String(bytes.byteLength) }, body: bytes });
    const data = await putRes.json().catch(() => null);
    if (putRes.ok && (data?.id || data?.fileId)) {
      return { driveId: driveCfg.driveId, driveFileId: String(data.id || data.fileId), telegramFileId: null };
    }
  }
  const uploaded = await callDriveScript(env, driveCfg, {
    action: "uploadBase64",
    fileName,
    mimeType,
    folderId: tgCfg.folderId || undefined,
    deptId,
    grade,
    botToken: shouldRelayTg ? tgCfg.botToken : undefined,
    chatId: shouldRelayTg ? tgCfg.chatId : undefined,
    autoRelayToTelegram: shouldRelayTg,
    base64: base64FromBytes(bytes)
  });
  const fid = uploaded?.fileId || uploaded?.id;
  if (!fid) throw new Error(uploaded?.error || "Drive upload failed");
  return { driveId: driveCfg.driveId, driveFileId: String(fid), telegramFileId: uploaded?.telegramFileId ? String(uploaded.telegramFileId) : null };
}

async function trashGoogleDriveFile(env, row) {
  const ids = [...new Set([...(Array.isArray(row?.storageChunks) ? row.storageChunks.map((x) => x?.googleDriveFileId).filter(Boolean) : []), ...(Array.isArray(row?.googleDriveFileIds) ? row.googleDriveFileIds.filter(Boolean) : []), extractGoogleDriveFileId(row)].filter(Boolean))];
  const cfg = await getDriveConfigForId(env, row?.driveId || null);
  if (!cfg) return;
  const tgCfg = await getTelegramConfig(env).catch(() => null);
  for (const fileId of ids) {
    try { await callDriveScript(env, cfg, { action: "delete", fileId, folderId: tgCfg?.folderId || undefined }); } catch {}
  }
}

async function mirrorDriveToTelegramChunked(env, uploadId, googleDriveFileId, driveId, fileName, mimeType) {
  const tgCfg = await getTelegramConfig(env);
  const token = tgCfg.botToken, chatId = tgCfg.chatId;
  if (!token || !chatId || !tgCfg.autoRelayOnDriveUpload || !googleDriveFileId) return;
  try {
    await ensureSchema(env);
    // Always inspect the already-Drive-stored original before attempting Telegram.
    // Workers Free does not run FFmpeg/LibreOffice; never create misleading byte-split
    // "parts" for documents or media because those fragments are not independently usable.
    const stageRaw = await kvGet(env, "upload:" + uploadId);
    const uploadStage = parsePayload(stageRaw);
    const knownSize = Number(uploadStage?.fileSize || 0);
    // The upload pipeline records the original byte length before Drive mirroring.
    // Use it to avoid downloading oversized files into Workers Free memory.
    const bytes = knownSize > TELEGRAM_MAX_FILE_BYTES
      ? null
      : await driveChunkBytes(env, googleDriveFileId, isPdfMimeOrName(fileName, mimeType), driveId);
    const safe = preserveFileName(fileName);
    if (knownSize > TELEGRAM_MAX_FILE_BYTES || (bytes && bytes.byteLength > TELEGRAM_MAX_FILE_BYTES)) {
      const extension = String(fileName || "").split(".").pop().toLowerCase();
      const image = /^(png|jpe?g|gif|webp|svg|bmp|tiff?)$/.test(extension) || String(mimeType || "").startsWith("image/");
      const reason = image
        ? "Image exceeds the 20 MiB Telegram policy limit; original retained in Google Drive only."
        : "File exceeds the 20 MiB Telegram policy limit. Page/time-based splitting is unavailable on Workers Free; original retained in Google Drive only.";
      const key = "upload:" + uploadId, raw = await kvGet(env, key);
      const stage = parsePayload(raw);
      if (stage) {
        stage.storageMode = "gdrive_perm";
        stage.telegramStatus = "skipped_size_limit";
        stage.telegramStatusMessage = reason;
        stage.telegramPartCount = 0;
        stage.telegramParts = [];
        stage.telegramFileIds = [];
        await kvPut(env, key, JSON.stringify(stage), { expirationTtl: 86400 });
      }
      for (const table of ["resources", "materials", "reports"]) {
        const rows = await all(env, table), row = rows.find((item) => item.uploadId === uploadId);
        if (row) {
          row.storageMode = "gdrive_perm";
          row.telegramParts = [];
          row.telegramFileIds = [];
          row.telegramPermanent = false;
          row.telegramStatus = "skipped_size_limit";
          row.telegramStatusMessage = reason;
          await put(env, table, row);
        }
      }
      await logHealthEvent(env, { traceId: makeTraceId(), stage: "TELEGRAM_POLICY", targetNode: driveId || "Telegram", message: reason, details: "Original Google Drive upload is preserved; Telegram mirroring was intentionally skipped.", statusCode: 200 });
      return;
    }

    // Use Apps Script relay only after confirming the original is within our 20 MiB policy.
    const driveCfg = await getDriveConfigForId(env, driveId);
    if (driveCfg) {
      try {
        const relay = await callDriveScript(env, driveCfg, { action: "relayToTelegram", fileId: googleDriveFileId, botToken: token, chatId, fileName });
        if (relay?.ok && relay.telegramFileId) {
          const partsList = [{ partIndex: 0, partLabel: safe, partFilename: safe, telegramFileId: relay.telegramFileId }];
          await persistTelegramPartsOnStageAndRecords(env, uploadId, partsList);
          return;
        }
      } catch {}
    }

    const tgId = await telegramStoreChunk(env, { blob: new Blob([bytes], { type: mimeType || "application/octet-stream" }), fileName: safe, mimeType });
    await persistTelegramPartsOnStageAndRecords(env, uploadId, [{ partIndex: 0, partLabel: safe, partFilename: safe, telegramFileId: tgId }]);
  } catch (error) {
    // Telegram is secondary storage: retain the Drive original permanently if mirroring fails.
    const key = "upload:" + uploadId, stage = parsePayload(await kvGet(env, key));
    if (stage) {
      stage.storageMode = "gdrive_perm";
      stage.telegramStatus = "failed_drive_preserved";
      await kvPut(env, key, JSON.stringify(stage), { expirationTtl: 86400 });
    }
    for (const table of ["resources", "materials", "reports"]) {
      const rows = await all(env, table), row = rows.find((item) => item.uploadId === uploadId);
      if (row) {
        row.storageMode = "gdrive_perm";
        row.telegramStatus = "failed_drive_preserved";
        await put(env, table, row);
      }
    }
    await logHealthEvent(env, { traceId: makeTraceId(), stage: "TELEGRAM_API", targetNode: driveId || "Telegram", message: "Drive -> Telegram relay failed; original remains permanently in Google Drive", details: String(error?.message || error), statusCode: 502 });
  }
}

async function persistTelegramPartsOnStageAndRecords(env, uploadId, partsList) {
  const tgIds = partsList.map((p) => p.telegramFileId || null);
  const tgPermanent = partsList.length > 0 && partsList.every((p) => Boolean(p?.telegramFileId));
  const key = "upload:" + uploadId, raw = await kvGet(env, key);
  let stage = parsePayload(raw);
  if (stage) {
    stage.telegramParts = partsList;
    stage.telegramPartCount = partsList.length;
    stage.telegramFileIds = tgIds;
    await kvPut(env, key, JSON.stringify(stage), { expirationTtl: 86400 });
  }
  for (const table of ["resources", "materials", "reports"]) {
    const rows = await all(env, table), row = rows.find((item) => item.uploadId === uploadId);
    if (row) {
      row.telegramParts = partsList;
      row.telegramFileIds = tgIds;
      row.telegramPermanent = tgPermanent;
      await put(env, table, row);
    }
  }
}

// Re-hydrate from Telegram back to Drive when 3-week temp file expires on Drive
async function rehydrateTelegramToDrive(env, target, entityTable, filename, contentType) {
  const tgParts = Array.isArray(target.telegramParts) ? target.telegramParts : [];
  const tgIds = tgParts.length > 0 ? tgParts.map((p) => p.telegramFileId).filter(Boolean) : (Array.isArray(target.telegramFileIds) ? target.telegramFileIds.filter(Boolean) : []);
  if (!tgIds.length) return null;
  const buffers = [];
  for (const fid of tgIds) {
    buffers.push(await telegramChunkBytes(env, fid, false));
  }
  const totalLen = buffers.reduce((s, b) => s + b.byteLength, 0);
  const combined = new Uint8Array(totalLen);
  let offset = 0;
  for (const b of buffers) { combined.set(b, offset); offset += b.byteLength; }

  const reuploaded = await uploadBufferToDrive(env, {
    bytes: combined,
    fileName: filename,
    mimeType: contentType,
    deptId: target.department || "",
    grade: target.targetGrade ? String(target.targetGrade) : ""
  });
  if (entityTable && target.id != null) {
    target.driveId = reuploaded.driveId;
    target.googleDriveFileIds = [reuploaded.driveFileId];
    target.storageChunks = [{ chunkIndex: 0, byteLength: totalLen, driveId: reuploaded.driveId, googleDriveFileId: reuploaded.driveFileId, telegramFileId: tgIds[0] || null }];
    target.expiresAt = Date.now() + FILE_TTL_MS;
    await put(env, entityTable, target);
  }
  return combined;
}

async function purgeExpiredTable(env, table) {
  const rows = await all(env, table);
  const expired = rows.filter((row) => isExpired(row));
  for (const row of expired) {
    try { await trashGoogleDriveFile(env, row); } catch {}
    await remove(env, table, row.id);
  }
  return expired.length;
}

async function syncDeletedDriveRecords(env, tables = ["resources", "materials", "reports"], force = false) {
  const configs = await resolveDriveConfigs(env);
  if (!configs.length) return 0;
  if (!force) {
    const lastSync = Number((await kvGet(env, "meta:drive_sync_at")) || 0);
    if (Date.now() - lastSync < 20000) return 0;
  }
  await kvPut(env, "meta:drive_sync_at", String(Date.now()), { expirationTtl: 300 });
  const tracked = [];
  for (const table of tables) {
    const rows = await all(env, table);
    for (const row of rows) {
      // Never delete record if Telegram permanent parts are safely stored (supports re-hydration!)
      if (row.telegramPermanent || (Array.isArray(row.telegramParts) && row.telegramParts.some((p) => p.telegramFileId))) continue;
      const fid = extractGoogleDriveFileId(row);
      if (fid) tracked.push({ table, id: row.id, fileId: String(fid).trim(), driveId: row.driveId || configs[0].driveId });
    }
  }
  if (!tracked.length) return 0;
  let removed = 0;
  const byDrive = new Map();
  for (const t of tracked) {
    if (!byDrive.has(t.driveId)) byDrive.set(t.driveId, []);
    byDrive.get(t.driveId).push(t);
  }
  for (const [driveId, items] of byDrive.entries()) {
    const cfg = await getDriveConfigForId(env, driveId);
    if (!cfg) continue;
    const uniqueIds = [...new Set(items.map((x) => x.fileId))];
    for (let i = 0; i < uniqueIds.length; i += 60) {
      const batch = uniqueIds.slice(i, i + 60);
      try {
        const res = await callDriveScript(env, cfg, { action: "check", fileIds: batch.join(",") });
        const statuses = res?.statuses || res?.results;
        if (!statuses) continue;
        for (const item of items) {
          const st = statuses[item.fileId];
          if (st && (st.exists === false || st.trashed === true)) {
            await remove(env, item.table, item.id);
            removed++;
          }
        }
      } catch {}
    }
  }
  return removed;
}

async function cleanupExpiredFiles(env) {
  let count = 0;
  for (const table of ["resources", "materials", "reports"]) count += await purgeExpiredTable(env, table);
  count += await syncDeletedDriveRecords(env, ["resources", "materials", "reports"], true);
  if (hasTiDbConfig(env)) {
    try {
      await sql(env, "DELETE FROM senbet_password_reset_otps WHERE expires_at < ?", [Date.now() - 86400000]);
      await sql(env, "DELETE FROM senbet_system_health_logs WHERE created_at < ?", [Date.now() - 30 * 86400000]);
    } catch {}
  }
  return count;
}

function bytesRangeResponse(request, bytes, contentType, dispositionHeader) {
  const total = bytes.byteLength;
  const range = request.headers.get("range");
  const baseHeaders = {
    "content-type": contentType,
    "content-disposition": dispositionHeader,
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'",
    "accept-ranges": "bytes"
  };
  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    if (match) {
      const start = match[1] ? Number(match[1]) : 0, end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
      if (start >= 0 && start <= end && end < total) {
        const slice = bytes.subarray(start, end + 1);
        return new Response(slice, { status: 206, headers: { ...baseHeaders, "content-range": `bytes ${start}-${end}/${total}`, "content-length": String(slice.byteLength) } });
      }
    }
  }
  return new Response(bytes, { status: 200, headers: { ...baseHeaders, "content-length": String(total) } });
}

async function storedFileResponse(request, env, target, type, filename, entityTable = null) {
  const url = new URL(request.url);
  const rawTgPart = url.searchParams.get("tgPart");
  if (rawTgPart !== null && rawTgPart !== "") {
    const tgPartIdx = Number(rawTgPart);
    if (!Number.isInteger(tgPartIdx) || tgPartIdx < 0) return err("የTelegram ክፍል መለያ ትክክል አይደለም።", 400);
    const tgPartsMeta = Array.isArray(target.telegramParts) ? target.telegramParts : [];
    const partMeta = tgPartsMeta.find((p) => p.partIndex === tgPartIdx) || tgPartsMeta[tgPartIdx];
    const partTgId = partMeta?.telegramFileId || target.telegramFileIds?.[tgPartIdx] || null;
    if (!partTgId) return err("የTelegram ክፍሉ አልተገኘም።", 404);
    const partFilename = partMeta?.partFilename || filename;
    const partType = mimeFor(partFilename) || target.mimeType || "application/octet-stream";
    const expectPdf = isPdfMimeOrName(partFilename, partType);
    try {
      const bytes = await telegramChunkBytes(env, partTgId, expectPdf);
      return bytesRangeResponse(request, bytes, partType, disposition(type, partFilename));
    } catch {
      return err("የTelegram ክፍሉን ማውረድ አልተቻለም።", 502);
    }
  }

  const driveIds = [...new Set([...(Array.isArray(target.storageChunks) ? target.storageChunks.map((c) => c?.googleDriveFileId).filter(Boolean) : []), ...(Array.isArray(target.googleDriveFileIds) ? target.googleDriveFileIds.filter(Boolean) : []), extractGoogleDriveFileId(target)].filter(Boolean))];
  const contentType = target.mimeType || mimeFor(filename);
  const expectPdf = isPdfMimeOrName(filename, contentType);

  if (!driveIds.length) {
    // Attempt Telegram-to-Drive Re-hydration if permanent Telegram parts exist
    try {
      const rehydrated = await rehydrateTelegramToDrive(env, target, entityTable, filename, contentType);
      if (rehydrated) return bytesRangeResponse(request, rehydrated, contentType, disposition(type, filename));
    } catch {}
    return err("ይህ ፋይል በGoogle Drive ላይ አልተገኘም።", 404);
  }

  try {
    if (driveIds.length === 1) {
      const bytes = await driveChunkBytes(env, driveIds[0], expectPdf, target.driveId || null);
      return bytesRangeResponse(request, bytes, contentType, disposition(type, filename));
    }
    const parts = [];
    for (let i = 0; i < driveIds.length; i++) {
      parts.push(await driveChunkBytes(env, driveIds[i], expectPdf && i === 0, target.driveId || null));
    }
    const combined = new Uint8Array(parts.reduce((s, b) => s + b.byteLength, 0));
    let off = 0; for (const p of parts) { combined.set(p, off); off += p.byteLength; }
    return bytesRangeResponse(request, combined, contentType, disposition(type, filename));
  } catch (error) {
    if (error instanceof DriveFileDeletedError) {
      // Auto Re-hydrate from permanent Telegram storage if available!
      try {
        const rehydrated = await rehydrateTelegramToDrive(env, target, entityTable, filename, contentType);
        if (rehydrated) return bytesRangeResponse(request, rehydrated, contentType, disposition(type, filename));
      } catch {}
      if (entityTable && target?.id != null) await remove(env, entityTable, target.id);
      return err("ፋይሉ ከGoogle Drive ስለተሰረዘ ከስርዓቱም ተሰርዟል።", 404);
    }
    return err("ፋይሉን ከGoogle Drive ማውረድ አልተቻለም።", 502);
  }
}

function publicFileRecord(row, kind) {
  const { storageChunks, telegramFileIds, googleDriveFileIds, googleDriveFileId, telegramParts, ...safe } = row;
  const download = `/api/files/download?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(row.id)}`;
  if (kind === "report") return { ...safe, pdfUrl: row.pdfName ? download : null };
  const safeTelegramParts = Array.isArray(telegramParts) && telegramParts.length > 0
    ? telegramParts.slice().sort((a, b) => Number(a.partIndex) - Number(b.partIndex)).map((p) => ({
        partIndex: Number(p.partIndex),
        partLabel: String(p.partLabel || p.partFilename || `Part ${Number(p.partIndex) + 1}`),
        partFilename: preserveFileName(p.partFilename || row.fileName),
        previewUrl: `/api/files/preview?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(row.id)}&tgPart=${encodeURIComponent(p.partIndex)}`,
        downloadUrl: `/api/files/download?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(row.id)}&tgPart=${encodeURIComponent(p.partIndex)}`
      }))
    : undefined;
  return { ...safe, fileUrl: download, ...(safeTelegramParts ? { telegramParts: safeTelegramParts } : {}) };
}

async function createStoredFile(env, body, actor) {
  const uploadId = String(body.uploadId || "").trim();
  if (!uploadId) {
    const drive = String(body.googleDriveFileId || "").trim();
    const name = safeName(body.originalFileName || "");
    if (!name || !drive) return null;
    const mime = body.mimeType || mimeFor(name);
    return { fileUrl: "", fileName: name, resourceType: resourceType(name, mime, body.resourceType || body.fileType), storageChunks: [{ chunkIndex: 0, byteLength: 0, telegramFileId: null, googleDriveFileId: drive }], telegramParts: [], uploadId: null, driveId: body.driveId || "D1", storageMode: body.storageMode || "dual" };
  }
  const raw = await kvGet(env, "upload:" + uploadId);
  const stage = parsePayload(raw);
  if (!stage || !stage.finalized || stage.userId !== actor.id) return null;
  let telegramParts = Array.isArray(stage.telegramParts) ? stage.telegramParts : [];
  const expectedParts = Number(stage.telegramPartCount || 0);
  if (expectedParts > 0 && telegramParts.length < expectedParts) {
    const loaded = [];
    for (let idx = 0; idx < expectedParts; idx++) {
      const p = parsePayload(await kvGet(env, `upload:${uploadId}:tgpart:${idx}`));
      if (p) loaded.push(p);
    }
    if (loaded.length >= telegramParts.length) telegramParts = loaded.sort((a, b) => a.partIndex - b.partIndex);
  }
  const name = preserveFileName(stage.originalName), mime = stage.mimeType || mimeFor(name);
  return { fileUrl: "", fileName: name, resourceType: resourceType(name, mime, body.resourceType || body.fileType), storageChunks: stage.chunks, telegramParts, uploadId, driveId: stage.driveId || "D1", storageMode: stage.storageMode || body.storageMode || "dual" };
}

// ---------------- Upload Core Endpoints ----------------
async function registerDriveUpload(env, actor, body, ctx) {
  const uploadId = String(body.uploadId || crypto.randomUUID()).trim();
  const googleDriveFileId = String(body.googleDriveFileId || "").trim();
  const originalName = preserveFileName(body.originalFileName || body.originalName || body.fileName);
  const mimeType = String(body.mimeType || mimeFor(originalName) || "application/octet-stream").trim();
  const fileSize = Number(body.fileSize);
  const driveId = String(body.driveId || "D1");
  const storageMode = String(body.storageMode || "dual");

  if (!/^[A-Za-z0-9_-]{16,80}$/.test(uploadId) || !/^[A-Za-z0-9_-]{10,191}$/.test(googleDriveFileId)) return err("የGoogle Drive ፋይል መለያ ትክክል አይደለም።", 400);
  if (!originalName || !Number.isSafeInteger(fileSize) || fileSize <= 0) return err("የፋይል መረጃው ትክክል አይደለም።", 400);
  const validation = validateUpload(originalName, mimeType, fileSize);
  if (validation.error) return err(validation.error, 413);

  if (hasTiDbConfig(env)) {
    try {
      await sql(env, "INSERT INTO senbet_google_drive_sync (upload_id,chunk_index,file_name,sync_status,google_drive_file_id,error_message) VALUES (?,?,?,?,?,NULL) ON DUPLICATE KEY UPDATE sync_status='synced',google_drive_file_id=VALUES(google_drive_file_id)", [uploadId, 0, originalName, "synced", googleDriveFileId]);
    } catch {}
  }

  const stageKey = "upload:" + uploadId;
  const existingStage = parsePayload(await kvGet(env, stageKey));
  if (existingStage && existingStage.userId !== actor.id) return err("ይህ የመጫኛ መለያ ከዚህ ፋይል ጋር አይዛመድም።", 409);

  const chunkRecord = { chunkIndex: 0, byteLength: fileSize, driveId, telegramFileId: null, googleDriveFileId };
  await kvPut(env, stageKey + ":chunk:0", JSON.stringify(chunkRecord), { expirationTtl: 86400 });
  await kvPut(env, stageKey, JSON.stringify({
    uploadId, userId: actor.id, originalName, mimeType, fileSize, totalChunks: 1, driveId, storageMode,
    chunks: [chunkRecord], telegramSegmented: Boolean(body.telegramSegmented),
    telegramParts: Array.isArray(existingStage?.telegramParts) ? existingStage.telegramParts : [],
    finalized: true, finalizedAt: Date.now(), createdAt: existingStage?.createdAt || Date.now()
  }), { expirationTtl: 86400 });

  // Telegram relay is triggered by a separate browser request so it receives
  // a fresh Workers subrequest budget after Drive registration has completed.
  return json({ ok: true, uploadId, originalFileName: originalName, mimeType, fileSize, totalChunks: 1, fileId: uploadId + ":0", driveId, googleDriveFileId, telegramFileId: null }, 201);
}

async function uploadTelegramPart(env, actor, body) {
  let blob = body.file;
  if (!blob && typeof body.base64 === "string") {
    try { const bytes = bytesFromBase64(body.base64); blob = new Blob([bytes], { type: body.mimeType || "application/octet-stream" }); }
    catch { return err("Base64 ፋይሉ ትክክል አይደለም።", 400); }
  }
  const uploadId = String(body.uploadId || "").trim();
  const partIndex = Number(body.partIndex), totalParts = Number(body.totalParts);
  const partFilename = preserveFileName(body.partFilename || body.originalName || blob?.name);
  const partLabel = String(body.partLabel || partFilename).trim().slice(0, 127);
  const mimeType = String(body.mimeType || blob?.type || mimeFor(partFilename)).trim();
  if (!blob || typeof blob.arrayBuffer !== "function" || blob.size <= 0 || !/^[A-Za-z0-9_-]{16,80}$/.test(uploadId) || !partFilename || !Number.isInteger(partIndex) || !Number.isInteger(totalParts) || totalParts < 1 || totalParts > 64 || partIndex < 0 || partIndex >= totalParts) {
    return err("የTelegram ክፍሉ መረጃ ትክክል አይደለም።", 400);
  }
  if (blob.size > UPLOAD_CHUNK_SIZE) return err("እያንዳንዱ የTelegram ክፍል ≤18 MB መሆን አለበት።", 413);

  const stageKey = "upload:" + uploadId;
  const stage = parsePayload(await kvGet(env, stageKey));
  if (!stage) return err("የመጫኛ ክፍለ ጊዜ አልተገኘም።", 404);
  if (stage.userId !== actor.id) return err("ፈቃድ የለዎትም።", 403);

  const tgCfg = await getTelegramConfig(env);
  const hasTg = Boolean(tgCfg.botToken && tgCfg.chatId);
  if (!hasTg) return json({ ok: true, partIndex, telegramFileId: null, partFilename, partLabel, skipped: true }, 200);

  let tgFileId = null;
  try { tgFileId = await telegramStoreChunk(env, { blob, fileName: partFilename, mimeType }); }
  catch { return err("የፋይሉን ክፍል ወደ Telegram ማስቀመጥ አልተቻለም።", 502); }

  const partRecord = { partIndex, partLabel, partFilename, telegramFileId: tgFileId };
  await kvPut(env, `${stageKey}:tgpart:${partIndex}`, JSON.stringify(partRecord), { expirationTtl: 86400 });
  const partsList = [];
  for (let idx = 0; idx < totalParts; idx++) {
    if (idx === partIndex) { partsList.push(partRecord); continue; }
    const p = parsePayload(await kvGet(env, `${stageKey}:tgpart:${idx}`));
    if (p) partsList.push(p);
  }
  partsList.sort((a, b) => a.partIndex - b.partIndex);
  stage.telegramParts = partsList;
  stage.telegramPartCount = totalParts;
  stage.telegramSegmented = true;
  await kvPut(env, stageKey, JSON.stringify(stage), { expirationTtl: 86400 });

  const tgIds = partsList.map((p) => p.telegramFileId || null);
  const tgPermanent = partsList.length === totalParts && partsList.every((p) => Boolean(p?.telegramFileId));
  for (const table of ["resources", "materials", "reports"]) {
    const rows = await all(env, table), row = rows.find((item) => item.uploadId === uploadId);
    if (row) {
      row.telegramParts = partsList; row.telegramFileIds = tgIds; row.telegramPermanent = tgPermanent;
      await put(env, table, row);
    }
  }
  return json({ ok: true, partIndex, telegramFileId: tgFileId, partFilename, partLabel }, 201);
}

async function uploadChunkCore(env, actor, body) {
  const blob = body.file;
  const uploadId = String(body.uploadId || "").trim(), chunkIndex = Number(body.chunkIndex), totalChunks = Number(body.totalChunks), fileSize = Number(body.fileSize);
  const originalName = preserveFileName(body.originalName || body.originalFileName || blob?.name), mimeType = String(body.mimeType || blob?.type || mimeFor(originalName)).trim();
  const validation = validateUpload(originalName, mimeType, fileSize);
  if (validation.error) return err(validation.error, 413);
  if (!blob || typeof blob.arrayBuffer !== "function" || !/^[A-Za-z0-9_-]{16,80}$/.test(uploadId) || !Number.isInteger(chunkIndex) || !Number.isInteger(totalChunks) || !Number.isSafeInteger(fileSize) || fileSize <= 0 || totalChunks !== Math.ceil(fileSize / UPLOAD_CHUNK_SIZE) || chunkIndex < 0 || chunkIndex >= totalChunks) {
    return err("የፋይል ክፍሉ መረጃ ትክክል አይደለም።", 400);
  }
  if (blob.size > UPLOAD_CHUNK_SIZE) return err("Each upload chunk must be 18 MiB or smaller.", 413);
  const stageKey = "upload:" + uploadId;
  const stage = parsePayload(await kvGet(env, stageKey));
  if (stage && (stage.userId !== actor.id || stage.fileSize !== fileSize || stage.totalChunks !== totalChunks || stage.originalName !== originalName)) {
    return err("ይህ የመጫኛ መለያ ከዚህ ፋይል ጋር አይዛመድም።", 409);
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (chunkIndex === 0) {
    const magicErr = verifyUploadMagicBytes(originalName, mimeType, bytes);
    if (magicErr) return err(magicErr, 400);
  }

  let driveId = stage?.driveId || body.preferredDriveId || null;
  if (!driveId) {
    const sel = await selectDriveForUpload(env, fileSize);
    if (sel.error || !sel.drive) return err(sel.error || "Google Drive አልተዋቀረም።", sel.status || 503);
    driveId = sel.drive.driveId;
  }
  const driveCfg = await getDriveConfigForId(env, driveId);
  if (!driveCfg) return err("Google Drive አልተዋቀረም።", 503);

  let googleDriveFileId = null;
  if (totalChunks === 1) {
    const uploaded = await uploadBufferToDrive(env, {
      bytes,
      fileName: originalName,
      mimeType,
      deptId: body.deptId || actor.department || "",
      grade: body.grade || "",
      skipTelegram: body.storageMode === "gdrive_temp" || Boolean(body.skipTelegram)
    });
    googleDriveFileId = uploaded.driveFileId; driveId = uploaded.driveId;
    const tgId = uploaded.telegramFileId || null;
    const chunkRecord = { chunkIndex: 0, byteLength: fileSize, uploadedToDrive: true, driveId, telegramFileId: tgId, googleDriveFileId };
    await kvPut(env, `${stageKey}:chunk:0`, JSON.stringify(chunkRecord), { expirationTtl: 86400 });
    await kvPut(env, stageKey, JSON.stringify({
      uploadId,
      userId: actor.id,
      originalName,
      mimeType,
      fileSize,
      totalChunks: 1,
      driveId,
      googleDriveFileId,
      telegramFileIds: tgId ? [tgId] : [],
      telegramParts: tgId ? [{ partIndex: 0, partLabel: originalName, partFilename: originalName, telegramFileId: tgId }] : [],
      telegramPartCount: tgId ? 1 : 0,
      telegramStatus: tgId ? "sent" : undefined,
      chunks: [chunkRecord],
      createdAt: Date.now()
    }), { expirationTtl: 86400 });
    return json({ ok: true, chunkIndex: 0, fileId: googleDriveFileId, googleDriveFileId, driveId, telegramFileId: tgId });
  }

  let driveUploadUrl = stage?.driveUploadUrl || null;
  if (chunkIndex === 0 && !driveUploadUrl) {
    const tgCfgForSess = await getTelegramConfig(env);
    const sess = await callDriveScript(env, driveCfg, { action: "createUploadSession", fileName: originalName, mimeType, fileSize, folderId: tgCfgForSess.folderId || undefined, deptId: body.deptId || "", grade: body.grade || "" }).catch(() => null);
    if (sess?.uploadUrl) driveUploadUrl = sess.uploadUrl;
  }
  if (!driveUploadUrl) return err("ከ35 MB በላይ ለሆነ ፋይል የዘመነ Code.gs ያስፈልጋል።", 502);

  const start = chunkIndex * UPLOAD_CHUNK_SIZE;
  const end = start + bytes.byteLength - 1;
  const putRes = await fetch(driveUploadUrl, { method: "PUT", headers: { "Content-Type": mimeType || "application/octet-stream", "Content-Length": String(bytes.byteLength), "Content-Range": `bytes ${start}-${end}/${fileSize}` }, body: bytes });
  if (chunkIndex < totalChunks - 1) {
    if (putRes.status !== 308 && !putRes.ok) return err(`Google Drive chunked upload failed (HTTP ${putRes.status}).`, 502);
    await kvPut(env, `${stageKey}:chunk:${chunkIndex}`, JSON.stringify({ chunkIndex, byteLength: bytes.byteLength, uploadedToDrive: true, driveId }), { expirationTtl: 86400 });
    await kvPut(env, stageKey, JSON.stringify({ uploadId, userId: actor.id, originalName, mimeType, fileSize, totalChunks, driveId, driveUploadUrl, createdAt: stage?.createdAt || Date.now() }), { expirationTtl: 86400 });
    return json({ ok: true, chunkIndex, fileId: `${uploadId}:${chunkIndex}`, driveId });
  }
  const data = await putRes.json().catch(() => null);
  if (!putRes.ok || !(data?.id || data?.fileId)) return err(`Google Drive final chunk failed (HTTP ${putRes.status}).`, 502);
  googleDriveFileId = String(data.id || data.fileId);
  const chunkRecord = { chunkIndex, byteLength: bytes.byteLength, uploadedToDrive: true, driveId, googleDriveFileId };
  await kvPut(env, `${stageKey}:chunk:${chunkIndex}`, JSON.stringify(chunkRecord), { expirationTtl: 86400 });
  await kvPut(env, stageKey, JSON.stringify({ uploadId, userId: actor.id, originalName, mimeType, fileSize, totalChunks, driveId, googleDriveFileId, chunks: [{ chunkIndex: 0, byteLength: fileSize, driveId, googleDriveFileId, telegramFileId: null }], createdAt: stage?.createdAt || Date.now() }), { expirationTtl: 86400 });
  return json({ ok: true, chunkIndex, fileId: googleDriveFileId, googleDriveFileId, driveId });
}

async function finalizeUpload(env, actor, uploadId, body, ctx) {
  const key = "upload:" + String(uploadId || "").trim();
  const stage = parsePayload(await kvGet(env, key));
  if (!stage) return err("የመጫኛ ክፍለ ጊዜ አልተገኘም።", 404);
  if (stage.userId !== actor.id) return err("ፈቃድ የለዎትም።", 403);
  const driveId = stage.driveId || "D1";
  const driveFileId = stage.googleDriveFileId || null;
  if (!driveFileId) return err("ሁሉም የፋይል ክፍሎች ወደ Google Drive ገና አልተጫኑም።", 409);

  const existingTgId = Array.isArray(stage.telegramFileIds) && stage.telegramFileIds[0] ? stage.telegramFileIds[0] : null;
  stage.chunks = [{ chunkIndex: 0, byteLength: stage.fileSize, driveId, googleDriveFileId: driveFileId, telegramFileId: existingTgId }];
  stage.storageMode = String(body?.storageMode || stage.storageMode || "dual");
  stage.telegramSegmented = Boolean(body?.skipTelegram) || Boolean(stage.telegramSegmented);
  stage.finalized = true;
  stage.finalizedAt = Date.now();
  await kvPut(env, key, JSON.stringify(stage), { expirationTtl: 86400 });

  // Do not relay from this invocation. The browser calls /api/files/relay
  // after Drive upload/finalization, isolating Telegram from Drive subrequests.
  return json({ uploadId: stage.uploadId, originalFileName: stage.originalName, mimeType: stage.mimeType, fileSize: stage.fileSize, totalChunks: stage.totalChunks, driveId, googleDriveFileId: driveFileId, telegramFileId: existingTgId });
}

// ---------------- Finance Double-Entry Handlers ----------------
function financeAccess(actor, write = false) {
  if (!["head", "deputy", "accountant"].includes(actor?.role)) return "የፋይናንስ መረጃን ለማየት ፈቃድ የለዎትም።";
  if (write && !["accountant", "head"].includes(actor.role)) return "የሂሳብ መዝገብ ለመቀየር የሂሳብ ሹም ወይም የዋና ሀላፊ ፈቃድ ያስፈልጋል።";
  return null;
}

async function getFinanceKvStore(env) {
  const accounts = parsePayload(await kvGet(env, "meta:finance_accounts")) || DEFAULT_FINANCE_ACCOUNTS.map((a) => ({ ...a, created_at: now() }));
  const categories = parsePayload(await kvGet(env, "meta:finance_categories")) || DEFAULT_FINANCE_CATEGORIES.map((c) => ({ ...c, created_at: now() }));
  const transactions = parsePayload(await kvGet(env, "meta:finance_transactions")) || [];
  const contributions = parsePayload(await kvGet(env, "meta:finance_contributions")) || [];
  return { accounts, categories, transactions, contributions };
}

async function handleFinance(request, env, actor, body) {
  const denied = financeAccess(actor, false);
  if (denied) return err(denied, 403);
  await ensureFinanceSeed(env);
  const url = new URL(request.url), path = url.pathname, method = request.method;
  const useSql = hasTiDbConfig(env);

  if (path === "/api/finance" && method === "GET") {
    const month = url.searchParams.get("month") || new Date().toISOString().slice(0, 7);
    const from = url.searchParams.get("from"), to = url.searchParams.get("to"), type = url.searchParams.get("type"), category = url.searchParams.get("category");
    let accounts = [], categories = [], txRows = [], contribRows = [], auditLogs = [];
    if (useSql) {
      accounts = await sql(env, "SELECT * FROM senbet_finance_accounts ORDER BY created_at ASC");
      categories = await sql(env, "SELECT * FROM senbet_finance_categories ORDER BY name ASC");
      const where = [], params = [];
      if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) { where.push("transaction_date >= ?"); params.push(from); }
      if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) { where.push("transaction_date <= ?"); params.push(to); }
      if (["income", "expense"].includes(type)) { where.push("type = ?"); params.push(type); }
      if (category) { where.push("(category = ? OR category_id = ?)"); params.push(category, category); }
      txRows = await sql(env, "SELECT * FROM senbet_finance_transactions" + (where.length ? " WHERE " + where.join(" AND ") : "") + " ORDER BY transaction_date DESC, created_at DESC LIMIT 2000", params);
      contribRows = await sql(env, "SELECT * FROM senbet_member_contributions WHERE contribution_month = ?", [month]);
      auditLogs = await sql(env, "SELECT * FROM senbet_audit_logs WHERE entity_type LIKE 'finance%' ORDER BY created_at DESC LIMIT 100");
    } else {
      const store = await getFinanceKvStore(env);
      accounts = store.accounts;
      categories = store.categories;
      txRows = store.transactions.filter((r) => {
        const d = String(r.transaction_date || "").slice(0, 10);
        if (from && /^\d{4}-\d{2}-\d{2}$/.test(from) && d < from) return false;
        if (to && /^\d{4}-\d{2}-\d{2}$/.test(to) && d > to) return false;
        if (["income", "expense"].includes(type) && r.type !== type) return false;
        if (category && r.category !== category && r.category_id !== category) return false;
        return true;
      }).sort((a, b) => String(b.transaction_date || "").localeCompare(String(a.transaction_date || "")) || String(b.created_at || "").localeCompare(String(a.created_at || "")));
      contribRows = store.contributions.filter((c) => c.contribution_month === month);
      auditLogs = (parsePayload(await kvGet(env, "meta:audit_logs")) || []).filter((l) => String(l.entity_type || "").startsWith("finance")).slice(0, 100);
    }
    const users = await all(env, "users");
    const members = users.filter((u) => ["student", "dept_member"].includes(u.role) && u.status !== "PENDING");
    const contribById = new Map(contribRows.map((c) => [String(c.member_id), c]));
    const contributions = members.map((u) => {
      const c = contribById.get(String(u.id));
      return { memberId: u.id, memberName: u.fullName, role: u.role, grade: u.assignedGrade || null, status: c?.status || "unpaid", amount: Number(c?.amount || 0), expectedCents: Number(c?.expected_cents || 0), paidCents: Number(c?.paid_cents || 0), transactionId: c?.transaction_id || null, paidAt: c?.paid_at ? String(c.paid_at).slice(0, 10) : null };
    }).sort((a, b) => a.memberName.localeCompare(b.memberName));

    let totalIncomeCents = 0, totalExpenseCents = 0;
    for (const r of txRows) {
      if (r.status === "voided") continue;
      const c = Number(r.amount_cents || Math.round(Number(r.amount || 0) * 100));
      if (r.type === "income") totalIncomeCents += c;
      else if (r.type === "expense") totalExpenseCents += c;
    }

    return json({
      accounts: accounts.map((a) => ({ id: a.id, name: a.name, accountType: a.account_type, currentBalanceCents: Number(a.current_balance_cents || 0), isActive: Boolean(a.is_active) })),
      categories: categories.map((c) => ({ id: c.id, name: c.name, txType: c.tx_type, deptId: c.dept_id })),
      transactions: txRows.map((r) => ({
        id: r.id, txCode: r.tx_code || `TX-${r.id.slice(0, 6)}`, type: r.type, category: r.category,
        accountId: r.account_id || "acc_cash", categoryId: r.category_id || r.category,
        amount: Number(r.amount || 0), amountCents: Number(r.amount_cents || Math.round(Number(r.amount || 0) * 100)),
        description: r.description || "", partyName: r.party_name || "", memberId: r.member_id ? Number(r.member_id) : null,
        dateEt: r.date_et || "", transactionDate: String(r.transaction_date || "").slice(0, 10),
        status: r.status || "approved", reversalOfId: r.reversal_of_id || null,
        recordedBy: r.recorded_by, approvedBy: r.approved_by || null,
        receiptFileName: r.receipt_file_name || null, createdAt: r.created_at
      })),
      summary: { totalIncome: totalIncomeCents / 100, totalExpenses: totalExpenseCents / 100, balance: (totalIncomeCents - totalExpenseCents) / 100 },
      contributions,
      auditLogs,
      month,
      canWrite: ["accountant", "head"].includes(actor.role)
    });
  }

  if (path === "/api/finance/accounts" && method === "POST") {
    const wDenied = financeAccess(actor, true); if (wDenied) return err(wDenied, 403);
    const name = String(body.name || "").trim();
    const accountType = ["cash", "bank", "mobile"].includes(body.accountType) ? body.accountType : "cash";
    if (!name) return err("የሂሳብ መዝገብ ስም ያስገቡ።");
    const id = "acc_" + crypto.randomUUID().slice(0, 8);
    if (useSql) {
      await sql(env, "INSERT INTO senbet_finance_accounts (id, name, account_type, current_balance_cents, is_active, created_at) VALUES (?, ?, ?, 0, 1, ?)", [id, name, accountType, now()]);
    } else {
      const store = await getFinanceKvStore(env);
      store.accounts.push({ id, name, account_type: accountType, current_balance_cents: 0, is_active: 1, created_at: now() });
      await kvPut(env, "meta:finance_accounts", JSON.stringify(store.accounts));
    }
    await recordAuditLog(env, actor, "FINANCE_ACCOUNT_CREATE", "finance_account", id, name);
    return json({ account: { id, name, accountType, currentBalanceCents: 0, isActive: true } }, 201);
  }

  if (path === "/api/finance/transactions" && method === "POST") {
    const wDenied = financeAccess(actor, true); if (wDenied) return err(wDenied, 403);
    const type = body.type;
    const category = String(body.category || body.categoryId || "other");
    const accountId = String(body.accountId || "acc_cash");
    const amountCents = body.amountCents != null ? Math.round(Number(body.amountCents)) : Math.round(Number(body.amount || 0) * 100);
    const date = String(body.transactionDate || new Date().toISOString().slice(0, 10));
    if (!["income", "expense"].includes(type) || !Number.isInteger(amountCents) || amountCents <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return err("የገቢ/ወጪ መረጃውን በትክክል ያስገቡ።");
    }
    const status = body.requireApproval ? "pending" : "approved";
    const id = crypto.randomUUID().replace(/-/g, "");
    const txCode = `TX-${date.slice(0, 4)}-${id.slice(0, 5).toUpperCase()}`;
    const receiptStage = body.receiptUploadId ? parsePayload(await kvGet(env, "upload:" + String(body.receiptUploadId).trim())) : null;
    if (useSql) {
      await sql(env, "INSERT INTO senbet_finance_transactions (id, tx_code, type, category, account_id, category_id, amount, amount_cents, description, party_name, member_id, date_et, transaction_date, status, recorded_by, approved_by, receipt_upload_id, receipt_file_name, receipt_mime_type, receipt_chunks) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
        id, txCode, type, category, accountId, category, amountCents / 100, amountCents,
        String(body.description || "").trim(), String(body.partyName || "").trim(), body.memberId ? String(body.memberId) : null,
        String(body.dateEt || ""), date, status, String(actor.id), status === "approved" ? String(actor.id) : null,
        receiptStage?.uploadId || null, receiptStage?.originalName || null, receiptStage?.mimeType || null, receiptStage?.chunks ? JSON.stringify(receiptStage.chunks) : null
      ]);
      if (status === "approved") {
        const delta = type === "income" ? amountCents : -amountCents;
        await sql(env, "UPDATE senbet_finance_accounts SET current_balance_cents = current_balance_cents + ? WHERE id = ?", [delta, accountId]);
      }
    } else {
      const store = await getFinanceKvStore(env);
      store.transactions.unshift({
        id, tx_code: txCode, type, category, account_id: accountId, category_id: category,
        amount: amountCents / 100, amount_cents: amountCents,
        description: String(body.description || "").trim(), party_name: String(body.partyName || "").trim(),
        member_id: body.memberId ? String(body.memberId) : null, date_et: String(body.dateEt || ""),
        transaction_date: date, status, reversal_of_id: null,
        recorded_by: String(actor.id), approved_by: status === "approved" ? String(actor.id) : null,
        receipt_upload_id: receiptStage?.uploadId || null, receipt_file_name: receiptStage?.originalName || null,
        receipt_mime_type: receiptStage?.mimeType || null, receipt_chunks: receiptStage?.chunks ? JSON.stringify(receiptStage.chunks) : null,
        created_at: now()
      });
      await kvPut(env, "meta:finance_transactions", JSON.stringify(store.transactions));
      if (status === "approved") {
        const delta = type === "income" ? amountCents : -amountCents;
        const acc = store.accounts.find((a) => a.id === accountId);
        if (acc) acc.current_balance_cents = Number(acc.current_balance_cents || 0) + delta;
        await kvPut(env, "meta:finance_accounts", JSON.stringify(store.accounts));
      }
    }
    await recordAuditLog(env, actor, "FINANCE_TX_CREATE", "finance_transaction", id, `${txCode} ${type} ${(amountCents / 100).toFixed(2)} (${status})`);
    return json({ ok: true, id, txCode }, 201);
  }

  const approveMatch = path.match(/^\/api\/finance\/transactions\/([A-Za-z0-9_-]{8,64})\/approve$/);
  if (approveMatch && method === "POST") {
    const wDenied = financeAccess(actor, true); if (wDenied) return err(wDenied, 403);
    const id = approveMatch[1];
    if (useSql) {
      const rows = await sql(env, "SELECT * FROM senbet_finance_transactions WHERE id = ? LIMIT 1", [id]);
      const tx = rows[0];
      if (!tx) return err("ግብይቱ አልተገኘም።", 404);
      if (tx.status !== "pending") return err("ይህ ግብይት ቀድሞ ተወስኗል።", 409);
      await sql(env, "UPDATE senbet_finance_transactions SET status = 'approved', approved_by = ? WHERE id = ?", [String(actor.id), id]);
      const delta = tx.type === "income" ? Number(tx.amount_cents || 0) : -Number(tx.amount_cents || 0);
      await sql(env, "UPDATE senbet_finance_accounts SET current_balance_cents = current_balance_cents + ? WHERE id = ?", [delta, tx.account_id || "acc_cash"]);
      await recordAuditLog(env, actor, "FINANCE_TX_APPROVE", "finance_transaction", id, `Approved ${tx.tx_code || id}`);
    } else {
      const store = await getFinanceKvStore(env);
      const tx = store.transactions.find((t) => t.id === id);
      if (!tx) return err("ግብይቱ አልተገኘም።", 404);
      if (tx.status !== "pending") return err("ይህ ግብይት ቀድሞ ተወስኗል።", 409);
      tx.status = "approved";
      tx.approved_by = String(actor.id);
      const delta = tx.type === "income" ? Number(tx.amount_cents || 0) : -Number(tx.amount_cents || 0);
      const acc = store.accounts.find((a) => a.id === (tx.account_id || "acc_cash"));
      if (acc) acc.current_balance_cents = Number(acc.current_balance_cents || 0) + delta;
      await kvPut(env, "meta:finance_transactions", JSON.stringify(store.transactions));
      await kvPut(env, "meta:finance_accounts", JSON.stringify(store.accounts));
      await recordAuditLog(env, actor, "FINANCE_TX_APPROVE", "finance_transaction", id, `Approved ${tx.tx_code || id}`);
    }
    return json({ ok: true });
  }

  const reverseMatch = path.match(/^\/api\/finance\/transactions\/([A-Za-z0-9_-]{8,64})\/reverse$/);
  if (reverseMatch && method === "POST") {
    const wDenied = financeAccess(actor, true); if (wDenied) return err(wDenied, 403);
    const id = reverseMatch[1];
    const reason = String(body.reason || "ማስተካከያ (Reversal)").trim();
    const revId = crypto.randomUUID().replace(/-/g, "");
    let revCode = `REV-${id.slice(0, 6)}`;
    if (useSql) {
      const rows = await sql(env, "SELECT * FROM senbet_finance_transactions WHERE id = ? LIMIT 1", [id]);
      const tx = rows[0];
      if (!tx) return err("ግብይቱ አልተገኘም።", 404);
      if (tx.status === "voided") return err("ይህ ግብይት ቀድሞ ተሰርዟል (Voided)።", 409);
      revCode = `REV-${(tx.tx_code || id.slice(0, 6))}`;
      const origCents = Number(tx.amount_cents || Math.round(Number(tx.amount || 0) * 100));
      const oppType = tx.type === "income" ? "expense" : "income";
      await sql(env, "UPDATE senbet_finance_transactions SET status = 'voided' WHERE id = ?", [id]);
      await sql(env, "INSERT INTO senbet_finance_transactions (id, tx_code, type, category, account_id, category_id, amount, amount_cents, description, party_name, member_id, date_et, transaction_date, status, reversal_of_id, recorded_by, approved_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'approved',?,?,?)", [
        revId, revCode, oppType, tx.category, tx.account_id || "acc_cash", tx.category_id || tx.category, origCents / 100, origCents,
        `Reversal of ${tx.tx_code || id}: ${reason}`, tx.party_name || "", tx.member_id || null, tx.date_et || "",
        now().slice(0, 10), id, String(actor.id), String(actor.id)
      ]);
      if (tx.status === "approved") {
        const undoDelta = tx.type === "income" ? -origCents : origCents;
        await sql(env, "UPDATE senbet_finance_accounts SET current_balance_cents = current_balance_cents + ? WHERE id = ?", [undoDelta, tx.account_id || "acc_cash"]);
      }
      await recordAuditLog(env, actor, "FINANCE_TX_REVERSE", "finance_transaction", id, `Reversed ${tx.tx_code || id} -> ${revCode}: ${reason}`);
    } else {
      const store = await getFinanceKvStore(env);
      const tx = store.transactions.find((t) => t.id === id);
      if (!tx) return err("ግብይቱ አልተገኘም።", 404);
      if (tx.status === "voided") return err("ይህ ግብይት ቀድሞ ተሰርዟል (Voided)።", 409);
      revCode = `REV-${(tx.tx_code || id.slice(0, 6))}`;
      const origCents = Number(tx.amount_cents || Math.round(Number(tx.amount || 0) * 100));
      const oppType = tx.type === "income" ? "expense" : "income";
      tx.status = "voided";
      store.transactions.unshift({
        id: revId, tx_code: revCode, type: oppType, category: tx.category, account_id: tx.account_id || "acc_cash",
        category_id: tx.category_id || tx.category, amount: origCents / 100, amount_cents: origCents,
        description: `Reversal of ${tx.tx_code || id}: ${reason}`, party_name: tx.party_name || "",
        member_id: tx.member_id || null, date_et: tx.date_et || "", transaction_date: now().slice(0, 10),
        status: "approved", reversal_of_id: id, recorded_by: String(actor.id), approved_by: String(actor.id), created_at: now()
      });
      const acc = store.accounts.find((a) => a.id === (tx.account_id || "acc_cash"));
      if (acc) acc.current_balance_cents = Number(acc.current_balance_cents || 0) + (tx.type === "income" ? -origCents : origCents);
      await kvPut(env, "meta:finance_transactions", JSON.stringify(store.transactions));
      await kvPut(env, "meta:finance_accounts", JSON.stringify(store.accounts));
      await recordAuditLog(env, actor, "FINANCE_TX_REVERSE", "finance_transaction", id, `Reversed ${tx.tx_code || id} -> ${revCode}: ${reason}`);
    }
    return json({ ok: true, reversalId: revId, reversalCode: revCode });
  }

  if (path.startsWith("/api/finance/transactions/") && method === "DELETE") {
    return err("ግብይት በቀጥታ አይሰረዝም (Immutable Ledger)፤ እባክዎ በተቃራኒ ማስተካከያ (Reversal) ይጠቀሙ።", 405);
  }

  if (path === "/api/finance/contributions" && method === "POST") {
    const wDenied = financeAccess(actor, true); if (wDenied) return err(wDenied, 403);
    const memberId = String(body.memberId || ""), month = String(body.month || ""), status = body.status === "paid" ? "paid" : "unpaid", amount = Number(body.amount || 0);
    if (!/^\d+$/.test(memberId) || !/^\d{4}-\d{2}$/.test(month) || !Number.isFinite(amount) || amount < 0) return err("የወርሃዊ መዋጮ መረጃው ትክክል አይደለም።", 400);
    const user = await get(env, "users", Number(memberId));
    if (!user) return err("አባሉ አልተገኘም።", 404);
    const amountCents = Math.round(amount * 100);
    let txId = null;
    if (useSql) {
      const oldRows = await sql(env, "SELECT transaction_id FROM senbet_member_contributions WHERE member_id=? AND contribution_month=? LIMIT 1", [memberId, month]);
      txId = oldRows[0]?.transaction_id || null;
      if (status === "paid" && !txId && amountCents > 0) {
        txId = crypto.randomUUID().replace(/-/g, "");
        const txCode = `DUE-${month.replace("-", "")}-${memberId}`;
        await sql(env, "INSERT INTO senbet_finance_transactions (id, tx_code, type, category, account_id, category_id, amount, amount_cents, description, party_name, member_id, transaction_date, status, recorded_by, approved_by) VALUES (?, ?, 'income', 'monthly_contribution', 'acc_cash', 'cat_monthly', ?, ?, ?, ?, ?, ?, 'approved', ?, ?)", [
          txId, txCode, amount, amountCents, `ወርሃዊ መዋጮ (${month})`, user.fullName, memberId, `${month}-01`, String(actor.id), String(actor.id)
        ]);
        await sql(env, "UPDATE senbet_finance_accounts SET current_balance_cents = current_balance_cents + ? WHERE id = 'acc_cash'", [amountCents]);
      }
      await sql(env, "INSERT INTO senbet_member_contributions (member_id, contribution_month, status, amount, expected_cents, paid_cents, transaction_id, recorded_by, paid_at) VALUES (?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE status=VALUES(status), amount=VALUES(amount), paid_cents=VALUES(paid_cents), transaction_id=VALUES(transaction_id), recorded_by=VALUES(recorded_by), paid_at=VALUES(paid_at)", [
        memberId, month, status, amount, amountCents, status === "paid" ? amountCents : 0, txId, String(actor.id), status === "paid" ? now().slice(0, 10) : null
      ]);
    } else {
      const store = await getFinanceKvStore(env);
      const oldIdx = store.contributions.findIndex((c) => String(c.member_id) === memberId && c.contribution_month === month);
      txId = oldIdx >= 0 ? (store.contributions[oldIdx].transaction_id || null) : null;
      if (status === "paid" && !txId && amountCents > 0) {
        txId = crypto.randomUUID().replace(/-/g, "");
        const txCode = `DUE-${month.replace("-", "")}-${memberId}`;
        store.transactions.unshift({
          id: txId, tx_code: txCode, type: "income", category: "monthly_contribution", account_id: "acc_cash", category_id: "cat_monthly",
          amount, amount_cents: amountCents, description: `ወርሃዊ መዋጮ (${month})`, party_name: user.fullName, member_id: memberId,
          transaction_date: `${month}-01`, status: "approved", recorded_by: String(actor.id), approved_by: String(actor.id), created_at: now()
        });
        const acc = store.accounts.find((a) => a.id === "acc_cash");
        if (acc) acc.current_balance_cents = Number(acc.current_balance_cents || 0) + amountCents;
        await kvPut(env, "meta:finance_transactions", JSON.stringify(store.transactions));
        await kvPut(env, "meta:finance_accounts", JSON.stringify(store.accounts));
      }
      const nextContrib = { member_id: memberId, contribution_month: month, status, amount, expected_cents: amountCents, paid_cents: status === "paid" ? amountCents : 0, transaction_id: txId, recorded_by: String(actor.id), paid_at: status === "paid" ? now().slice(0, 10) : null };
      if (oldIdx >= 0) store.contributions[oldIdx] = nextContrib;
      else store.contributions.push(nextContrib);
      await kvPut(env, "meta:finance_contributions", JSON.stringify(store.contributions));
    }
    await recordAuditLog(env, actor, "FINANCE_DUES_UPDATE", "finance_dues", `${memberId}:${month}`, `${user.fullName}: ${status} ${amount}`);
    return json({ ok: true, memberId: Number(memberId), month, status, amount, transactionId: txId });
  }

  return null;
}

// ---------------- Attendance 3-Absence Alert Helper ----------------
function computeAbsenceAlerts(attendanceRows, users) {
  const byStudent = new Map();
  for (const row of attendanceRows) {
    if (!byStudent.has(row.studentId)) byStudent.set(row.studentId, []);
    byStudent.get(row.studentId).push(row);
  }
  const alerts = [];
  for (const [studentId, list] of byStudent.entries()) {
    const sorted = list.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
    let streak = 0;
    const recentDates = [];
    for (const item of sorted) {
      if (item.status === "absent") { streak++; recentDates.push(item.date); }
      else break;
    }
    if (streak >= 3) {
      const stu = users.find((u) => Number(u.id) === Number(studentId));
      alerts.push({ studentId, studentName: stu?.fullName || "", grade: stu?.assignedGrade || sorted[0]?.grade || 1, consecutiveAbsences: streak, recentDates: recentDates.slice(0, 5) });
    }
  }
  return alerts.sort((a, b) => b.consecutiveAbsences - a.consecutiveAbsences);
}

// ---------------- Main Router ----------------
async function handler(request, env, ctx) {
  const url = new URL(request.url), path = url.pathname, method = request.method;
  const traceId = makeTraceId();

  if (method === "GET" && path === "/googleba7f61ba454e7933.html") {
    return new Response("google-site-verification: googleba7f61ba454e7933.html", { status: 200, headers: { "content-type": "text/html; charset=utf-8", "x-content-type-options": "nosniff" } });
  }
  if (method === "GET" && path === "/og-image.png") {
    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(new Request(new URL("/og-image.png", request.url)));
      if (assetRes && assetRes.ok) {
        return new Response(assetRes.body, { status: 200, headers: { "content-type": "image/png", "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff" } });
      }
    }
    const upstream = await fetch("https://raw.githubusercontent.com/surapro25-sketch/senbet/main/src/assets/images/senbet-og-image.png", { cf: { cacheEverything: true, cacheTtl: 86400 } });
    if (!upstream.ok) return new Response("Not found.", { status: 404 });
    return new Response(upstream.body, { status: 200, headers: { "content-type": "image/png", "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff" } });
  }
  if (method === "GET" && path === "/robots.txt") {
    return new Response("User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: https://senbet.1surapro25.workers.dev/sitemap.xml\n", { headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  if (method === "GET" && path === "/sitemap.xml") {
    return new Response('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://senbet.1surapro25.workers.dev/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url></urlset>', { headers: { "content-type": "application/xml; charset=utf-8" } });
  }

  // Lightweight read-only migration status: do not run schema setup or KV migration here.
  // Those operations can exceed the per-invocation Cloudflare subrequest budget.
  if (path === "/api/public/tidb-migration" && method === "GET") {
    try {
      const st = await migrationState(env);
      return json({ database: "TiDB Cloud", complete: st.complete, processedCount: st.processedCount });
    } catch {
      return json({ database: "TiDB Cloud", complete: false, processedCount: 0, status: "schema_not_ready" }, 503);
    }
  }

  // Auto-bootstrap schema & initial admin/departments on first API request when needed.
  if (path.startsWith("/api/")) {
    await ensureBootstrapped(env);
  }

  if ((path === "/api/files/download" || path === "/api/files/preview") && method === "GET") {
    const mode = path === "/api/files/preview" ? "inline" : "attachment";
    const entityKind = url.searchParams.get("kind"), id = url.searchParams.get("id");
    if (!entityKind || !id) return err("የፋይል መለያ አልተሰጠም።", 400);
    if (entityKind === "finance") {
      let tx = null;
      if (hasTiDbConfig(env)) {
        const rows = await sql(env, "SELECT * FROM senbet_finance_transactions WHERE id = ? LIMIT 1", [String(id)]);
        tx = rows[0] || null;
      } else {
        const store = await getFinanceKvStore(env);
        tx = store.transactions.find((t) => String(t.id) === String(id)) || null;
      }
      if (!tx) return err("ፋይሉ አልተገኘም።", 404);
      const chunks = parsePayload(tx.receipt_chunks) || [];
      const target = {
        id: tx.id,
        fileName: tx.receipt_file_name || (mode === "inline" ? "receipt" : "download"),
        mimeType: tx.receipt_mime_type || mimeFor(tx.receipt_file_name || "receipt"),
        storageChunks: Array.isArray(chunks) ? chunks : [],
        driveId: Array.isArray(chunks) && chunks[0]?.driveId ? chunks[0].driveId : "D1"
      };
      return storedFileResponse(request, env, target, mode, target.fileName, null);
    }
    const table = entityKind === "resource" ? "resources" : entityKind === "material" ? "materials" : entityKind === "report" ? "reports" : null;
    if (table && mode === "attachment") await purgeExpiredTable(env, table);
    const target = await get(env, table || "resources", Number(id));
    if (!target) return err("ፋይሉ አልተገኘም።", 404);
    const fname = target.partFilename || target.fileName || target.pdfName || (mode === "inline" ? "preview" : "download");
    return storedFileResponse(request, env, target, mode, fname, table);
  }

  if (path === "/api/public/overview" && method === "GET") {
    await purgeExpiredTable(env, "resources");
    await syncDeletedDriveRecords(env, ["resources"]);
    const users = await all(env, "users"), resources = await all(env, "resources");
    const settings = await getSystemSettings(env);
    return json({
      stats: {
        studentCount: users.filter((x) => x.role === "student" && x.status !== "PENDING").length,
        teacherCount: users.filter((x) => x.role === "teacher").length,
        resourceCount: resources.length,
        memberCount: users.filter((x) => ["dept_head", "dept_member"].includes(x.role)).length
      },
      settings
    });
  }

  // Parse request body
  let body = {};
  if (["POST", "PATCH", "PUT"].includes(method)) {
    const ct = request.headers.get("content-type") || "";
    if (ct.includes("application/json")) body = await request.json().catch(() => ({}));
    else if (ct.includes("multipart/form-data")) {
      const f = await request.formData();
      for (const [k, v] of f.entries()) {
        if (typeof v === "string") body[k] = v;
        else if (v && typeof v.arrayBuffer === "function") {
          body.file = v;
          if (!body.originalFileName && v.name) body.originalFileName = v.name;
          if (!body.mimeType && v.type) body.mimeType = v.type;
        }
      }
    }
  }

  // Public Auth Routes
  if (path === "/api/auth/register-student" && method === "POST") {
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    if (!(await verifyTurnstileToken(env, body.turnstileToken || body["cf-turnstile-response"], ip))) {
      return err("እባክዎ የሰውነት ማረጋገጫውን (Turnstile) ያጠናቅቁ።", 403);
    }
    const fullName = String(body.fullName || "").trim();
    const age = Number(body.age);
    const username = String(body.username || "").trim();
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");
    if (fullName.split(/\s+/).filter(Boolean).length < 3) return err("እባክዎ ሙሉ ስምዎን እስከ አያት (3 ስሞች) ያስገቡ።");
    if (!Number.isInteger(age) || age < 5 || age > 100) return err("እድሜ ከ5 ዓመት በላይ ትክክለኛ ቁጥር መሆን አለበት።");
    if (!String(body.educationLevel || "").trim()) return err("እባክዎ አሁን ያሉበትን የትምህርት ደረጃ ያስገቡ።");
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return err("እባክዎ ትክክለኛ የኢሜይል አድራሻ ያስገቡ።");
    if (username.length < 3) return err("የመግቢያ ስም (Username) ቢያንስ 3 ፊደላት መሆን አለበት።");
    if (password.length < 10) return err("ለደህንነት ሲባል የይለፍ ቃል ቢያንስ 10 ቁምፊ መሆን አለበት።");

    const users = await all(env, "users");
    if (users.some((u) => u.username === username)) return err("ይህ የመግቢያ ስም (Username) አስቀድሞ ተይዟል፤ ሌላ ይምረጡ።", 409);
    if (users.some((u) => u.email && u.email.toLowerCase() === email)) return err("ይህ ኢሜይል አድራሻ አስቀድሞ ተመዝግቧል።", 409);

    const settings = await getSystemSettings(env);
    const isPending = Boolean(settings.registration_approval_queue);
    const id = await nextId(env, "users");
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const peppered = Boolean(env.PASSWORD_PEPPER);
    const calculatedGrade = gradeByAge(age);
    const user = {
      id, username, email,
      passwordHash: await hashPassword(env, password, salt, peppered),
      passwordSalt: Array.from(salt), peppered,
      fullName, role: "student", status: isPending ? "PENDING" : "ACTIVE",
      mustChangePassword: false, tokenVersion: 1,
      age, educationLevel: String(body.educationLevel).trim(),
      assignedGrade: calculatedGrade, department: null, subject: null,
      phone: body.phone ? String(body.phone).trim() : null, createdAt: now()
    };
    await put(env, "users", user);

    if (isPending) {
      const reqId = await nextId(env, "registration_requests");
      const reqRow = {
        id: reqId, userId: id, fullName, username, email, age,
        educationLevel: user.educationLevel, calculatedGrade, division: division(calculatedGrade),
        phone: user.phone, assignedRegistrarId: null, status: "PENDING", notes: "",
        verifiedFullName: true, verifiedGrade: false, verifiedEmail: false,
        createdAt: now(), updatedAt: now()
      };
      await put(env, "registration_requests", reqRow);
      await recordAuditLog(env, user, "STUDENT_REGISTER_PENDING", "registration_request", reqId, `${fullName} (${email})`);
      return json({ pending: true, message: "ምዝገባዎ በተሳካ ሁኔታ ተመዝግቧል! የአባላት አስተዳደር ክፍል መረጃዎን አረጋግጦ ሲያጸድቀው (ACTIVE) መግባት ይችላሉ።", request: reqRow }, 201);
    }

    const token = await makeToken(env, user);
    return json({ token, user: safeUser(user), settings }, 201);
  }

  // One-time, secret-gated recovery for the seeded administrator account.
  if (path === "/api/public/admin-recovery" && method === "POST") {
    const recoverySecret = String(env.ADMIN_RECOVERY_TOKEN || "").trim();
    const suppliedSecret = String(body.recoveryToken || "").trim();
    const newPassword = String(body.newPassword || "");
    if (!recoverySecret || recoverySecret.length < 32) return err("Admin recovery is not configured.", 503);
    if (!constantTimeHexEqual(recoverySecret, suppliedSecret)) return err("Invalid recovery authorization.", 401);
    if (await kvGet(env, "security:admin-recovery-used")) return err("Admin recovery has already been used.", 409);
    if (newPassword.length < 12 || new TextEncoder().encode(newPassword).length > MAX_PASSWORD_UTF8_BYTES) {
      return err("New password must be at least 12 characters and no more than 512 bytes.", 400);
    }
    // Ensure the initial catalog exists, then locate or safely create the administrator.
    // This recovery is secret-gated and one-time; existing user records are preserved.
    await ensureSeed(env);
    const users = await all(env, "users");
    let admin = users.find((u) => u && String(u.username || "").toLowerCase() === "admin");
    if (!admin) {
      const maxId = users.reduce((max, u) => Math.max(max, Number(u?.id) || 0), 0);
      const seq = Number((await kvGet(env, "seq:users")) || 0);
      const id = Math.max(maxId, seq) + 1;
      admin = {
        id, username: "admin", email: "admin@senbet.local",
        fullName: "SENBET Administrator", role: "head", status: "ACTIVE",
        mustChangePassword: true, tokenVersion: 1, age: 32,
        educationLevel: "ዲግሪ", assignedGrade: null, department: null,
        subject: null, phone: null, createdAt: now()
      };
      await kvPut(env, "seq:users", String(id));
    }
    admin.role = "head";
    admin.status = "ACTIVE";
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const peppered = Boolean(env.PASSWORD_PEPPER);
    admin.passwordHash = await hashPassword(env, newPassword, salt, peppered);
    admin.passwordSalt = Array.from(salt);
    admin.peppered = peppered;
    admin.mustChangePassword = true;
    admin.tokenVersion = Number(admin.tokenVersion || 1) + 1;
    delete admin.password;
    await put(env, "users", admin);
    await kvPut(env, "security:admin-recovery-used", "1");
    return json({ ok: true, message: "Admin password reset. Sign in and change it immediately." });
  }

  if (path === "/api/auth/login" && method === "POST") {
    if (!body.username || !body.password) return err("እባክዎ የመግቢያ ስም እና የይለፍ ቃል ያስገቡ።");
    const ident = String(body.username).trim().toLowerCase();
    const users = await all(env, "users");
    const u = users.find((x) => x.username.toLowerCase() === ident || (x.email && x.email.toLowerCase() === ident));
    if (!u || !(await verifyPassword(env, u, String(body.password)))) return err("የመግቢያ ስም ወይም የይለፍ ቃል ትክክል አይደለም።", 401);
    if (u.status === "PENDING") return err("መለያዎ በመጠባበቅ ላይ (PENDING) ነው፤ እባክዎ የአባላት አስተዳደር ክፍል እስኪያጸድቀው ይጠብቁ።", 403);
    if (u.status === "DISABLED") return err("ይህ መለያ በአስተዳደር ታግዷል።", 403);
    const [token, settings] = await Promise.all([makeToken(env, u), getSystemSettings(env)]);
    return json({ token, user: safeUser(u), settings });
  }

  if (path === "/api/auth/forgot-password" && method === "POST") {
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    if (!(await verifyTurnstileToken(env, body.turnstileToken || body["cf-turnstile-response"], ip))) {
      return err("እባክዎ የሰውነት ማረጋገጫውን (Turnstile) ያጠናቅቁ።", 403);
    }
    const identifier = String(body.identifier || body.email || body.username || "").trim().toLowerCase();
    if (!identifier) return err("እባክዎ የመግቢያ ስም ወይም ኢሜይል አድራሻ ያስገቡ።");

    const rateKey = `rl:otp:${ip}:${identifier}`;
    const rlCount = Number((await kvGet(env, rateKey)) || 0);
    if (rlCount >= 5) return err("በጣም ብዙ የOTP ጥያቄዎች ተልከዋል። እባክዎ ከ15 ደቂቃ በኋላ እንደገና ይሞክሩ።", 429);
    await kvPut(env, rateKey, String(rlCount + 1), { expirationTtl: 900 });

    const users = await all(env, "users");
    const user = users.find((u) => (u.email && u.email.toLowerCase() === identifier) || u.username.toLowerCase() === identifier);
    if (!user || !user.email) {
      return err("በዚህ መለያ የተመዘገበ ትክክለኛ የኢሜይል አድራሻ አልተገኘም፤ እባክዎ ዋና ሀላፊን ያነጋግሩ።", 404);
    }

    const digits = new Uint32Array(1);
    crypto.getRandomValues(digits);
    const otpCode = String(100000 + (digits[0] % 900000));
    const otpHash = await sha256Hex(`${otpCode}:${String(env.PASSWORD_PEPPER || "senbet-otp")}`);
    const otpId = crypto.randomUUID().replace(/-/g, "");
    const expiresAt = Date.now() + 10 * 60 * 1000;
    if (hasTiDbConfig(env)) {
      await sql(env, "INSERT INTO senbet_password_reset_otps (id, user_id, email, otp_hash, expires_at, attempts, used_at, created_at) VALUES (?, ?, ?, ?, ?, 0, NULL, ?)", [
        otpId, String(user.id), user.email, otpHash, expiresAt, Date.now()
      ]);
    } else {
      await kvPut(env, "otp:" + String(user.id), JSON.stringify({ id: otpId, user_id: String(user.id), email: user.email, otp_hash: otpHash, expires_at: expiresAt, attempts: 0, used_at: null, created_at: Date.now() }), { expirationTtl: 600 });
    }

    const isAdminOtp = String(user.role || "").toLowerCase() === "head";
    const delivery = await sendOtpEmail(env, { to: user.email, fullName: user.fullName, otpCode, traceId, useResend: isAdminOtp });
    if (!delivery.ok) {
      return err(delivery.error, 502, buildFaultEnvelope(traceId, "EMAIL_OTP", "MailApp/Resend", delivery.error));
    }
    await recordAuditLog(env, user, "AUTH_OTP_REQUEST", "user", user.id, `OTP sent via ${delivery.provider}`, traceId);
    const maskedEmail = user.email.replace(/^(.{2})(.*)(@.*)$/, (_, a, b, c) => `${a}${"*".repeat(Math.min(6, b.length))}${c}`);
    return json({ ok: true, maskedEmail, expiresInMinutes: 10, message: `ባለ 6-አሃዝ የማረጋገጫ ኮድ (OTP) ወደ ${maskedEmail} ተልኳል። ኢሜይሉ ካልታየ Spam/Junk folder ይፈትሹ።` });
  }

  if (path === "/api/auth/verify-otp-reset" && method === "POST") {
    const identifier = String(body.identifier || body.email || body.username || "").trim().toLowerCase();
    const otp = String(body.otp || "").trim();
    const newPassword = String(body.newPassword || "");
    if (!identifier || !/^\d{6}$/.test(otp)) return err("እባክዎ ትክክለኛ ባለ 6-አሃዝ ኮድ ያስገቡ።");
    if (newPassword.length < 10) return err("አዲሱ የይለፍ ቃል ቢያንስ 10 ቁምፊ መሆን አለበት።");

    const users = await all(env, "users");
    const user = users.find((u) => (u.email && u.email.toLowerCase() === identifier) || u.username.toLowerCase() === identifier);
    if (!user) return err("ተጠቃሚው አልተገኘም።", 404);

    let row = null;
    if (hasTiDbConfig(env)) {
      const rows = await sql(env, "SELECT * FROM senbet_password_reset_otps WHERE user_id = ? AND used_at IS NULL ORDER BY created_at DESC LIMIT 1", [String(user.id)]);
      row = rows[0] || null;
    } else {
      const kvRow = parsePayload(await kvGet(env, "otp:" + String(user.id)));
      row = kvRow && !kvRow.used_at ? kvRow : null;
    }
    if (!row) return err("የOTP ኮድ አልተገኘም ወይም ቀድሞ ጥቅም ላይ ውሏል።", 404);
    if (Date.now() > Number(row.expires_at)) return err("የOTP ኮዱ የ10 ደቂቃ ጊዜ አልፏል። እባክዎ አዲስ ኮድ ይጠይቁ።", 410);
    if (Number(row.attempts || 0) >= 5) return err("ከ5 ጊዜ በላይ የተሳሳተ ሙከራ ስለተደረገ ይህ ኮድ ተዘግቷል።", 429);

    const expectedHash = await sha256Hex(`${otp}:${String(env.PASSWORD_PEPPER || "senbet-otp")}`);
    if (!constantTimeHexEqual(expectedHash, String(row.otp_hash))) {
      if (hasTiDbConfig(env)) {
        await sql(env, "UPDATE senbet_password_reset_otps SET attempts = attempts + 1 WHERE id = ?", [row.id]);
      } else {
        row.attempts = Number(row.attempts || 0) + 1;
        await kvPut(env, "otp:" + String(user.id), JSON.stringify(row), { expirationTtl: 600 });
      }
      return err("ያስገቡት የOTP ኮድ ትክክል አይደለም።", 401);
    }

    if (hasTiDbConfig(env)) {
      await sql(env, "UPDATE senbet_password_reset_otps SET used_at = ? WHERE id = ?", [Date.now(), row.id]);
    } else {
      await kvDelete(env, "otp:" + String(user.id));
    }
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const peppered = Boolean(env.PASSWORD_PEPPER);
    user.passwordHash = await hashPassword(env, newPassword, salt, peppered);
    user.passwordSalt = Array.from(salt);
    user.peppered = peppered;
    user.mustChangePassword = false;
    user.tokenVersion = Number(user.tokenVersion || 1) + 1;
    delete user.password;
    await put(env, "users", user);
    await invalidateUserSessions(env, user.id);
    await recordAuditLog(env, user, "AUTH_PASSWORD_RESET_OTP", "user", user.id, "Password reset completed via Email OTP", traceId);
    return json({ ok: true, message: "የይለፍ ቃልዎ በተሳካ ሁኔታ ተቀይሯል! አሁን በአዲሱ የይለፍ ቃል መግባት ይችላሉ።" });
  }

  // Protected Endpoints
  const a = await auth(request, env);
  if (a.error) return err(a.error, a.status);
  const actor = a.user;

  if (path === "/api/auth/change-password" && method === "POST") {
    const cur = String(body.currentPassword || "");
    const nextPw = String(body.newPassword || "");
    if (!cur || !nextPw) return err("እባክዎ የአሁኑን እና አዲሱን የይለፍ ቃል ያስገቡ።");
    if (nextPw.length < 10) return err("አዲሱ የይለፍ ቃል ቢያንስ 10 ቁምፊ መሆን አለበት።");
    if (!(await verifyPassword(env, actor, cur))) return err("የአሁኑ የይለፍ ቃል ትክክል አይደለም።", 401);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const peppered = Boolean(env.PASSWORD_PEPPER);
    actor.passwordHash = await hashPassword(env, nextPw, salt, peppered);
    actor.passwordSalt = Array.from(salt);
    actor.peppered = peppered;
    actor.mustChangePassword = false;
    actor.tokenVersion = Number(actor.tokenVersion || 1) + 1;
    delete actor.password;
    await put(env, "users", actor);
    await invalidateUserSessions(env, actor.id);
    const newToken = await makeToken(env, actor);
    await recordAuditLog(env, actor, "AUTH_PASSWORD_CHANGE", "user", actor.id, "Self password change", traceId);
    return json({ ok: true, token: newToken, user: safeUser(actor) });
  }

  if (path === "/api/auth/logout" && method === "POST") { await remove(env, "sessions", a.token); return json({ ok: true }); }
  if (path === "/api/auth/me" && method === "GET") return json({ user: safeUser(actor), settings: await getSystemSettings(env) });

  // System Settings & Feature Toggles
  if (path === "/api/system-settings" && method === "GET") {
    return json({ settings: await getSystemSettings(env) });
  }
  if (path === "/api/system-settings" && (method === "PUT" || method === "PATCH")) {
    if (actor.role !== "head") return err("የስርዓት ማስተካከያዎችን መቀየር የሚችለው ዋና ሀላፊ ብቻ ነው።", 403);
    const current = await getSystemSettings(env);
    const next = {
      ...current,
      ...(body.ethiopian_calendar !== undefined ? { ethiopian_calendar: Boolean(body.ethiopian_calendar) } : {}),
      ...(body.absence_alerts !== undefined ? { absence_alerts: Boolean(body.absence_alerts) } : {}),
      ...(body.telegram_bridge_notifications !== undefined ? { telegram_bridge_notifications: Boolean(body.telegram_bridge_notifications) } : {}),
      ...(body.registration_approval_queue !== undefined ? { registration_approval_queue: Boolean(body.registration_approval_queue) } : {}),
      ...(body.universal_exports !== undefined ? { universal_exports: Boolean(body.universal_exports) } : {}),
      updatedAt: now(),
      updatedBy: actor.fullName
    };
    await setDbSetting(env, "portal", next, actor.fullName);
    await kvPut(env, "meta:system_settings", JSON.stringify(next));
    await recordAuditLog(env, actor, "SYSTEM_SETTINGS_UPDATE", "system_settings", "global", next, traceId);
    return json({ settings: next });
  }

  // Supreme Head Diagnostics & Fault Localization
  if (path === "/api/admin/diagnostics" && (method === "GET" || method === "POST")) {
    if (actor.role !== "head") return err("የስርዓት ጤና መመርመሪያን ለማየት የዋና ሀላፊ ፈቃድ ያስፈልጋል።", 403);
    const runProbe = method === "POST" || url.searchParams.get("probe") === "1";
    const shardList = parseTiDbShardsOptional(env);
    const shardResults = [];
    for (const s of shardList) {
      let status = "ACTIVE", usedBytes = 0, errorMsg = null, latencyMs = 0;
      if (runProbe) {
        const t0 = Date.now();
        try {
          const rows = await execShardSql(s, "SELECT COALESCE(SUM(data_length + index_length), 0) AS used_bytes FROM information_schema.tables WHERE table_schema = ?", [s.database]);
          latencyMs = Date.now() - t0;
          usedBytes = Number(rows[0]?.used_bytes || 0);
          status = usedBytes >= SHARD_SOFT_CAP_BYTES ? "FULL" : "ACTIVE";
          await sql(env, "UPDATE senbet_shard_registry SET used_bytes=?, status=?, last_checked_at=?, last_error=NULL WHERE shard_id=?", [usedBytes, status, now(), s.shardId]).catch(() => {});
        } catch (e) {
          latencyMs = Date.now() - t0;
          status = "ERROR";
          errorMsg = String(e?.message || e);
          await sql(env, "UPDATE senbet_shard_registry SET status='ERROR', last_checked_at=?, last_error=? WHERE shard_id=?", [now(), errorMsg, s.shardId]).catch(() => {});
          await logHealthEvent(env, { traceId, stage: "TIDB_SHARD_EXEC", targetNode: s.shardId, message: `ችግሩ በ${s.shardId} TiDB instance ላይ ነው`, details: errorMsg, statusCode: 502 });
        }
      } else {
        const reg = await sql(env, "SELECT * FROM senbet_shard_registry WHERE shard_id = ? LIMIT 1", [s.shardId]);
        usedBytes = Number(reg[0]?.used_bytes || 0);
        status = reg[0]?.status || "ACTIVE";
        errorMsg = reg[0]?.last_error || null;
      }
      shardResults.push({ shardId: s.shardId, orgIndex: s.orgIndex, starterIndex: s.starterIndex, database: s.database, usedBytes, maxBytes: SHARD_SOFT_CAP_BYTES, status, latencyMs, error: errorMsg });
    }

    const driveConfigs = await resolveDriveConfigs(env);
    const driveResults = [];
    for (const d of driveConfigs) {
      let status = "ACTIVE", limitBytes = 16106127360, usageBytes = 0, availableBytes = 15843983360, mailRemainingQuota = 100, errorMsg = null;
      if (runProbe) {
        try {
          const q = await refreshDriveQuota(env, d);
          limitBytes = q.limitBytes; usageBytes = q.usageBytes; availableBytes = q.availableBytes; mailRemainingQuota = q.mailRemainingQuota;
          if (availableBytes < 100 * 1024 * 1024) status = "LOW_SPACE";
        } catch (e) {
          status = "ERROR";
          errorMsg = String(e?.message || e);
          await logHealthEvent(env, { traceId, stage: "GAS_DRIVE_QUOTA", targetNode: d.driveId, message: `ችግሩ በ${d.label} (${d.driveId}) ላይ ነው`, details: errorMsg, statusCode: 502 });
        }
      } else if (hasTiDbConfig(env)) {
        const reg = await sql(env, "SELECT * FROM senbet_drive_accounts WHERE drive_id = ? LIMIT 1", [d.driveId]);
        if (reg[0]) {
          limitBytes = Number(reg[0].limit_bytes); usageBytes = Number(reg[0].usage_bytes); availableBytes = Number(reg[0].available_bytes);
          mailRemainingQuota = Number(reg[0].mail_remaining_quota); status = reg[0].status;
        }
      }
      driveResults.push({ driveId: d.driveId, label: d.label, limitBytes, usageBytes, availableBytes, mailRemainingQuota, status, error: errorMsg });
    }

    const [tgCfg, otpCfg] = await Promise.all([getTelegramConfig(env), getOtpEmailConfig(env)]);
    const tgToken = tgCfg.botToken;
    const tgChatId = tgCfg.chatId;
    let telegram = {
      configured: Boolean(tgToken && tgChatId),
      ok: false,
      botUsername: tgCfg.botUsername || null,
      error: null,
      source: tgCfg.source,
      chatId: tgChatId || null,
      autoRelayOnDriveUpload: tgCfg.autoRelayOnDriveUpload
    };
    if (tgToken && runProbe) {
      try {
        const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(tgToken)}/getMe`);
        const data = await res.json().catch(() => null);
        telegram.ok = Boolean(res.ok && data?.ok);
        telegram.botUsername = data?.result?.username || null;
        if (!telegram.ok) telegram.error = data?.description || `HTTP ${res.status}`;
      } catch (e) {
        telegram.error = String(e?.message || e);
      }
    }

    const healthLogs = hasTiDbConfig(env)
      ? await sql(env, "SELECT * FROM senbet_system_health_logs ORDER BY created_at DESC LIMIT 80")
      : (parsePayload(await kvGet(env, "meta:health_logs")) || []).slice(0, 80);
    const auditLogs = hasTiDbConfig(env)
      ? await sql(env, "SELECT * FROM senbet_audit_logs ORDER BY created_at DESC LIMIT 80")
      : (parsePayload(await kvGet(env, "meta:audit_logs")) || []).slice(0, 80);
    return json({
      shards: shardResults,
      drives: driveResults,
      telegram,
      resendConfigured: Boolean(otpCfg.resendApiKey),
      gasOtpConfigured: Boolean(otpCfg.gasOtpUrl || driveConfigs.length > 0),
      tidbConfigured: hasTiDbConfig(env),
      healthLogs,
      auditLogs,
      checkedAt: now()
    });
  }

  if (path === "/api/admin/telegram-config") {
    if (actor.role !== "head") return err("የTelegram ማስተካከያዎችን ማየት የሚችለው ዋና ሀላፊ ብቻ ነው።", 403);
    const serializeCfg = async (cfg, otpCfg = null) => {
      const resolvedOtp = otpCfg || (await getOtpEmailConfig(env));
      const effectiveDrives = await resolveDriveConfigs(env);
      return {
        configured: Boolean(cfg.botToken && cfg.chatId),
        driveScriptConfigured: effectiveDrives.length > 0,
        driveScriptUrl: cfg.driveScriptSource === "admin" ? cfg.driveScriptUrl : "",
        driveScriptSource: cfg.driveScriptSource,
        botTokenConfigured: Boolean(cfg.botToken),
        botTokenMask: maskSecret(cfg.botToken),
        chatId: cfg.chatId,
        folderId: cfg.folderId,
        autoRelayOnDriveUpload: cfg.autoRelayOnDriveUpload,
        botUsername: cfg.botUsername,
        source: cfg.source,
        resendConfigured: Boolean(resolvedOtp.resendApiKey),
        resendApiKeyMask: maskSecret(resolvedOtp.resendApiKey),
        resendFromEmail: resolvedOtp.resendFromEmail,
        gasOtpUrl: resolvedOtp.gasOtpUrl,
        gasHmacSecretConfigured: Boolean(resolvedOtp.gasHmacSecret),
        gasHmacSecretMask: maskSecret(resolvedOtp.gasHmacSecret),
        updatedAt: cfg.updatedAt,
        updatedBy: cfg.updatedBy
      };
    };

    if (method === "GET") {
      return json({ config: await serializeCfg(await getTelegramConfig(env)) });
    }
    if (method === "DELETE") {
      const driveConfigs = await resolveDriveConfigs(env);
      if (driveConfigs.length > 0) {
        await callDriveScript(env, driveConfigs[0], { action: "configureTelegram", clear: true }).catch(() => null);
      }
      await deleteDbSetting(env, "drive_telegram");
      await deleteDbSetting(env, "otp_email");
      await kvDelete(env, "meta:telegram_config");
      await kvDelete(env, "meta:otp_email");
      await recordAuditLog(env, actor, "TELEGRAM_CONFIG_CLEAR", "telegram_config", "global", "Cleared admin Drive/Telegram/OTP config", traceId);
      return json({ ok: true, config: await serializeCfg(await getTelegramConfig(env)) });
    }
    if (method === "POST" || method === "PUT") {
      const [existing, existingOtp] = await Promise.all([getTelegramConfig(env), getOtpEmailConfig(env)]);
      const driveScriptUrl = typeof body.driveScriptUrl === "string"
        ? body.driveScriptUrl.trim()
        : existing.driveScriptSource === "admin"
        ? existing.driveScriptUrl
        : "";
      const rawToken = typeof body.botToken === "string" ? body.botToken.trim() : "";
      const botToken = rawToken || (existing.source === "admin" ? existing.botToken : "");
      const chatId = typeof body.chatId === "string"
        ? body.chatId.trim()
        : existing.source === "admin"
        ? existing.chatId
        : "";
      const folderId = typeof body.folderId === "string" ? body.folderId.trim() : existing.folderId;
      const autoRelayOnDriveUpload = body.autoRelayOnDriveUpload !== undefined ? Boolean(body.autoRelayOnDriveUpload) : existing.autoRelayOnDriveUpload;
      const rawResendKey = typeof body.resendApiKey === "string" ? body.resendApiKey.trim() : "";
      const resendApiKey = rawResendKey || existingOtp.resendApiKey;
      const resendFromEmail = typeof body.resendFromEmail === "string" ? body.resendFromEmail.trim() : existingOtp.resendFromEmail;
      const gasOtpUrl = typeof body.gasOtpUrl === "string" ? body.gasOtpUrl.trim() : existingOtp.gasOtpUrl;
      const rawHmac = typeof body.gasHmacSecret === "string" ? body.gasHmacSecret.trim() : "";
      const gasHmacSecret = rawHmac || existingOtp.gasHmacSecret;

      if (driveScriptUrl && !isValidDriveScriptUrl(driveScriptUrl)) {
        return err("ትክክለኛ Google Apps Script Web App URL ያስገቡ (https://script.google.com/macros/s/.../exec)።", 400);
      }
      if (gasOtpUrl && !isValidDriveScriptUrl(gasOtpUrl)) {
        return err("ትክክለኛ Dedicated OTP Google Apps Script URL ያስገቡ (https://script.google.com/macros/s/.../exec)።", 400);
      }
      if (folderId && !/^[A-Za-z0-9_-]{10,128}$/.test(folderId)) {
        return err("የGoogle Drive Folder ID ቅርጸት ትክክል አይደለም።", 400);
      }
      if ((botToken && !chatId) || (!botToken && chatId)) {
        return err("Telegram Bot Token እና Telegram Chat ID ሁለቱንም ያስገቡ።", 400);
      }
      if (botToken && !/^\d{5,15}:[A-Za-z0-9_-]{20,80}$/.test(botToken)) {
        return err("ትክክለኛ Telegram Bot Token ያስገቡ (ለምሳሌ 123456789:AA...)።", 400);
      }
      if (chatId && !/^(-?\d{5,20}|@[A-Za-z0-9_]{5,32})$/.test(chatId)) {
        return err("ትክክለኛ Telegram Chat ID ያስገቡ (ለምሳሌ -1001234567890 ወይም @channel)።", 400);
      }
      let botUsername = null;
      let chatTitle = null;
      if (botToken && chatId) {
        const meRes = await fetch(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/getMe`);
        const meData = await meRes.json().catch(() => null);
        if (!meRes.ok || !meData?.ok) return err(meData?.description || "Telegram Bot verification failed.", 400);
        botUsername = meData?.result?.username || null;
        const chatRes = await fetch(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/getChat?chat_id=${encodeURIComponent(chatId)}`);
        const chatData = await chatRes.json().catch(() => null);
        if (!chatRes.ok || !chatData?.ok) return err(chatData?.description || `Telegram Chat ID (${chatId}) verification failed.`, 400);
        chatTitle = chatData?.result?.title || null;
      }

      const nextDriveTg = {
        driveScriptUrl, botToken, chatId, folderId, autoRelayOnDriveUpload, botUsername, updatedAt: now(), updatedBy: actor.fullName
      };
      const nextOtp = {
        resendApiKey, resendFromEmail, gasOtpUrl, gasHmacSecret, updatedAt: now(), updatedBy: actor.fullName
      };
      await Promise.all([
        setDbSetting(env, "drive_telegram", nextDriveTg, actor.fullName),
        setDbSetting(env, "otp_email", nextOtp, actor.fullName),
        kvPut(env, "meta:telegram_config", JSON.stringify(nextDriveTg)),
        kvPut(env, "meta:otp_email", JSON.stringify(nextOtp))
      ]);

      let gasSynced = false, gasError = null;
      const driveConfigs = await resolveDriveConfigs(env);
      const [activeCfg, activeOtp] = await Promise.all([getTelegramConfig(env), getOtpEmailConfig(env)]);
      if (driveConfigs.length > 0) {
        try {
          const gasRes = await callDriveScript(env, driveConfigs[0], {
            action: "configureTelegram", botToken: activeCfg.botToken, chatId: activeCfg.chatId, folderId, autoSyncEnabled: autoRelayOnDriveUpload
          });
          gasSynced = Boolean(gasRes?.ok);
          if (!gasSynced) gasError = String(gasRes?.error || "Drive Apps Script configureTelegram failed.");
        } catch (e) {
          gasError = String(e?.message || e);
        }
      }
      await recordAuditLog(env, actor, "TELEGRAM_CONFIG_UPDATE", "telegram_config", chatId || folderId || "drive", `Updated Drive/Telegram/OTP config (bot=@${botUsername || "none"})`, traceId);
      return json({ ok: true, config: await serializeCfg(activeCfg, activeOtp), botUsername, chatTitle, gasSynced, gasError });
    }
  }

  if (path === "/api/admin/drive-to-telegram/sync" && method === "POST") {
    if (actor.role !== "head") return err("የDrive ፋይሎችን ወደ Telegram ማመሳሰል የሚችለው ዋና ሀላፊ ብቻ ነው።", 403);
    const tgCfg = await getTelegramConfig(env);
    if (!tgCfg.botToken || !tgCfg.chatId) return err("መጀመሪያ Telegram Bot Token እና Telegram Chat ID ያስገቡ።", 400);
    const driveConfigs = await resolveDriveConfigs(env);
    if (!driveConfigs.length) return err("የGoogle Apps Script Web App URL ገና አልተዋቀረም።", 503);
    const folderId = typeof body.folderId === "string" && body.folderId.trim() ? body.folderId.trim() : tgCfg.folderId;
    if (folderId && !/^[A-Za-z0-9_-]{10,128}$/.test(folderId)) {
      return err("የGoogle Drive Folder ID ቅርጸት ትክክል አይደለም።", 400);
    }
    const driveFolderSync = await callDriveScript(env, driveConfigs[0], {
      action: "syncDriveFolderToTelegram",
      botToken: tgCfg.botToken,
      chatId: tgCfg.chatId,
      folderId,
      force: Boolean(body.force),
      limit: 25
    });
    await recordAuditLog(env, actor, "DRIVE_FOLDER_TELEGRAM_SYNC", "telegram_sync", folderId || "default", `Uploaded ${driveFolderSync?.uploadedCount || 0}`, traceId);
    return json({
      ok: true,
      driveScriptConfigured: true,
      driveFolderSync,
      uploadedCount: Number(driveFolderSync?.uploadedCount || 0),
      skippedCount: Number(driveFolderSync?.skippedCount || 0),
      failedCount: Number(driveFolderSync?.failedCount || 0),
      uploaded: Array.isArray(driveFolderSync?.uploaded) ? driveFolderSync.uploaded : [],
      skipped: Array.isArray(driveFolderSync?.skipped) ? driveFolderSync.skipped : [],
      failed: Array.isArray(driveFolderSync?.failed) ? driveFolderSync.failed : []
    });
  }

  if (path === "/api/audit-logs" && method === "GET") {
    if (!["head", "deputy", "accountant"].includes(actor.role)) return err("ፈቃድ የለዎትም።", 403);
    const logs = hasTiDbConfig(env)
      ? await sql(env, "SELECT * FROM senbet_audit_logs ORDER BY created_at DESC LIMIT 200")
      : (parsePayload(await kvGet(env, "meta:audit_logs")) || []).slice(0, 200);
    return json({ auditLogs: logs });
  }

  // Finance Routes
  if (path === "/api/finance" || path.startsWith("/api/finance/")) {
    const financeResponse = await handleFinance(request, env, actor, body);
    if (financeResponse) return financeResponse;
  }

  // Upload Endpoints (enforces dept_permissions when department upload)
  if ((path === "/api/files/upload-session" || path === "/api/files/create-upload-session") && method === "POST") {
    if (!UPLOADER_ROLES.includes(actor.role)) return err("ፈቃድ የለዎትም።", 403);
    const fileName = safeName(body.fileName || body.originalFileName || body.originalName);
    const mimeType = String(body.mimeType || mimeFor(fileName) || "application/octet-stream").trim();
    const fileSize = Number(body.fileSize);
    if (!fileName || !Number.isSafeInteger(fileSize) || fileSize <= 0) return err("የፋይል መረጃው ትክክል አይደለም።", 400);
    const validation = validateUpload(fileName, mimeType, fileSize);
    if (validation.error) return err(validation.error, 413);

    const targetDeptId = String(body.deptId || (actor.role === "dept_head" ? actor.department : "") || "").trim();
    if (targetDeptId) {
      const perms = await getDeptPermission(env, targetDeptId);
      const cat = filePermissionCategory(fileName, mimeType);
      const allowed = cat === "pdf" ? perms.allowPdf : cat === "excel" ? perms.allowExcel : cat === "ppt" ? perms.allowPpt : cat === "audio" ? perms.allowAudio : cat === "video" ? perms.allowVideo : perms.allowDoc;
      if (!allowed) return err(`ለዚህ ክፍል (${targetDeptId}) ይህ የፋይል ዓይነት (${cat}) በአስተዳደር አልተፈቀደም።`, 403);
    }

    const sel = await selectDriveForUpload(env, fileSize, body.preferredDriveId || null);
    if (sel.error || !sel.drive) return err(sel.error || "የGoogle Drive ማገናኛ አልተዋቀረም።", sel.status || 503);
    const tgCfgSess = await getTelegramConfig(env);
    try {
      const originHeader = String(request.headers.get("origin") || url.origin || "").trim();
      const res = await callDriveScript(env, sel.drive, {
        action: "createUploadSession",
        fileName,
        mimeType,
        fileSize,
        folderId: tgCfgSess.folderId || undefined,
        deptId: targetDeptId,
        grade: body.grade || "",
        origin: originHeader || undefined
      });
      const uploadUrl = String(res.uploadUrl || "").trim();
      if (!uploadUrl) return err("Google Drive የመጫኛ URL አልመለሰም።", 502, buildFaultEnvelope(traceId, "GAS_DRIVE_UPLOAD", sel.drive.driveId, "Missing uploadUrl"));
      return json({ uploadUrl, driveId: sel.drive.driveId });
    } catch (e) {
      await logHealthEvent(env, { traceId, stage: "GAS_DRIVE_UPLOAD", targetNode: sel.drive.driveId, message: `ችግሩ በ${sel.drive.driveId} Upload Session ላይ ነው`, details: String(e?.message || e), statusCode: 502 });
      return err(`ችግሩ በ${sel.drive.label} ላይ ነው፤ እንደገና ይሞክሩ።`, 502, buildFaultEnvelope(traceId, "GAS_DRIVE_UPLOAD", sel.drive.driveId, String(e?.message || e)));
    }
  }

  if (path === "/api/files/register-drive-upload" && method === "POST") {
    if (!UPLOADER_ROLES.includes(actor.role)) return err("ፈቃድ የለዎትም።", 403);
    return registerDriveUpload(env, actor, body, ctx);
  }
  if (path === "/api/files/relay" && method === "POST") {
    if (!UPLOADER_ROLES.includes(actor.role)) return err("ፈቃድ የለዎትም።", 403);
    const uploadId = String(body.uploadId || "").trim();
    if (!/^[A-Za-z0-9_-]{16,80}$/.test(uploadId)) return err("የመጫኛ መለያ ትክክል አይደለም።", 400);
    const stageKey = "upload:" + uploadId;
    const stage = parsePayload(await kvGet(env, stageKey));
    if (!stage || stage.userId !== actor.id) return err("የመጫኛ መለያ አልተገኘም።", 404);
    if (!stage.googleDriveFileId || !stage.driveId) return err("Google Drive ፋይሉ ገና አልተመዘገበም።", 409);
    if (Array.isArray(stage.telegramParts) && stage.telegramParts.some((p) => Boolean(p?.telegramFileId))) {
      return json({ ok: true, telegramFileId: stage.telegramParts[0]?.telegramFileId || null, alreadySent: true });
    }
    if (Number(stage.fileSize || 0) > TELEGRAM_MAX_FILE_BYTES) {
      stage.storageMode = "gdrive_perm";
      stage.telegramStatus = "skipped_size_limit";
      await kvPut(env, stageKey, JSON.stringify(stage), { expirationTtl: 86400 });
      return json({ ok: true, skipped: true, reason: "Telegram relay is limited to files no larger than 20 MiB; the Google Drive original is preserved." });
    }
    if (stage.telegramSegmented || stage.storageMode === "gdrive_temp" || body.skipTelegram) {
      return json({ ok: true, skipped: true });
    }
    const tgCfg = await getTelegramConfig(env);
    if (!tgCfg.autoRelayOnDriveUpload) {
      return json({ ok: true, skipped: true, reason: "Auto-relay is disabled by administrator." });
    }
    const token = tgCfg.botToken;
    const chatId = tgCfg.chatId;
    if (!token || !chatId) return err("Telegram storage is not configured; Google Drive original is preserved.", 503);
    const driveCfg = await getDriveConfigForId(env, stage.driveId);
    if (!driveCfg) return err("Google Drive configuration is missing; original remains in Drive.", 503);
    try {
      // Exactly one Worker-to-GAS fetch performs the Drive download + Telegram send.
      const relay = await callDriveScript(env, driveCfg, {
        action: "relayToTelegram",
        fileId: stage.googleDriveFileId,
        botToken: token,
        chatId,
        fileName: stage.originalName
      });
      if (!relay?.ok || !relay.telegramFileId) throw new Error(relay?.error || "Telegram did not return a file ID.");
      stage.telegramParts = [{ partIndex: 0, partLabel: stage.originalName, partFilename: stage.originalName, telegramFileId: relay.telegramFileId }];
      stage.telegramPartCount = 1;
      stage.telegramFileIds = [relay.telegramFileId];
      stage.telegramStatus = "sent";
      await kvPut(env, stageKey, JSON.stringify(stage), { expirationTtl: 86400 });
      return json({ ok: true, telegramFileId: relay.telegramFileId });
    } catch (error) {
      stage.storageMode = "gdrive_perm";
      stage.telegramStatus = "failed_drive_preserved";
      stage.telegramStatusMessage = String(error?.message || error).slice(0, 500);
      await kvPut(env, stageKey, JSON.stringify(stage), { expirationTtl: 86400 });
      return json({ ok: false, drivePreserved: true, warning: "Google Drive upload succeeded, but Telegram relay failed.", error: stage.telegramStatusMessage }, 502);
    }
  }
  if (path === "/api/files/upload-telegram-part" && method === "POST") {
    if (!UPLOADER_ROLES.includes(actor.role)) return err("ፈቃድ የለዎትም።", 403);
    return uploadTelegramPart(env, actor, body);
  }
  if (path === "/api/files/upload-chunk" && method === "POST") {
    if (!UPLOADER_ROLES.includes(actor.role)) return err("ፈቃድ የለዎትም።", 403);
    return uploadChunkCore(env, actor, body);
  }
  if (path === "/api/files/finalize" && method === "POST") {
    if (!UPLOADER_ROLES.includes(actor.role)) return err("ፈቃድ የለዎትም።", 403);
    return finalizeUpload(env, actor, body.uploadId, body, ctx);
  }
  if (path === "/api/files/upload" && method === "POST") {
    if (!UPLOADER_ROLES.includes(actor.role)) return err("ፈቃድ የለዎትም።", 403);
    let file = body.file;
    if (!file && typeof body.base64 === "string") {
      try { file = new Blob([bytesFromBase64(body.base64)], { type: body.mimeType || "application/octet-stream" }); } catch { return err("Base64 ፋይሉ ትክክል አይደለም።", 400); }
    }
    if (!file) return err("ፋይል አልተሰጠም።", 400);
    const uploadId = String(body.uploadId || crypto.randomUUID());
    const chunkRes = await uploadChunkCore(env, actor, { ...body, file, uploadId, chunkIndex: 0, totalChunks: 1, fileSize: file.size, originalName: body.originalName || body.originalFileName || file.name, mimeType: body.mimeType || file.type });
    if (!chunkRes.ok) return chunkRes;
    const chunkData = await chunkRes.json().catch(() => ({}));
    const finRes = await finalizeUpload(env, actor, uploadId, body, ctx);
    if (!finRes.ok) return finRes;
    return json({ ...(await finRes.json()), fileId: chunkData.fileId, googleDriveFileId: chunkData.googleDriveFileId, driveId: chunkData.driveId, telegramFileId: chunkData.telegramFileId || null, ok: true }, 201);
  }

  if (path === "/api/files/upload-config" && method === "GET") {
    if (!UPLOADER_ROLES.includes(actor.role)) return json({ enabled: false, directUpload: false, telegramEnabled: false, serverMediaSplit: false, drives: [] });
    const configs = await resolveDriveConfigs(env);
    const tgCfg = await getTelegramConfig(env);
    const hasTg = Boolean(tgCfg.botToken && tgCfg.chatId);
    return json({ enabled: configs.length > 0, directUpload: configs.length > 0, telegramEnabled: hasTg, serverMediaSplit: false, driveCount: configs.length });
  }

  if (path === "/api/admin/tidb-migration" && (method === "GET" || method === "POST")) {
    if (actor.role !== "head") return err("የዋና ሀላፊ ፈቃድ ያስፈልጋል።", 403);
    if (method === "POST") await migrateKvBatch(env, 1000);
    const st = await migrationState(env);
    return json({ database: "TiDB Cloud", ...st });
  }

  // Departments, Sub-Departments & Per-Dept Permissions
  if (path === "/api/departments" && method === "GET") {
    const rows = (await all(env, "departments")).sort((x, y) => String(x.createdAt).localeCompare(String(y.createdAt)));
    const perms = {};
    for (const d of rows) perms[d.id] = await getDeptPermission(env, d.id);
    const subDepartments = await all(env, "sub_departments");
    return json({ departments: rows.map((d) => ({ ...d, allowsMedia: Boolean(d.allowsMedia), permissions: perms[d.id] })), permissions: perms, subDepartments });
  }
  if (path === "/api/departments" && method === "POST") {
    if (!["head", "deputy"].includes(actor.role)) return err("አዲስ የስራ ክፍል ለመፍጠር የሀላፊ ፈቃድ ያስፈልጋል።", 403);
    const label = typeof body.label === "string" ? body.label.trim() : "";
    if (!label) return err("እባክዎ የአዲሱን የስራ ክፍል ስም ያስገቡ።");
    const rows = await all(env, "departments"), old = rows.find((d) => d.label.toLowerCase() === label.toLowerCase());
    if (old) return json({ department: old });
    const d = { id: "dept_" + Date.now().toString(36) + "_" + crypto.randomUUID().slice(0, 4), label, description: String(body.description || "").trim(), allowsMedia: Boolean(body.allowsMedia), createdAt: now() };
    await put(env, "departments", d);
    const p = { ...defaultDeptPermission(d.id), allowVideo: Boolean(d.allowsMedia), allowAudio: Boolean(d.allowsMedia) };
    await put(env, "dept_permissions", p);
    await recordAuditLog(env, actor, "DEPT_CREATE", "department", d.id, label);
    return json({ department: { ...d, permissions: p } }, 201);
  }

  if (path === "/api/sub-departments" && method === "GET") {
    return json({ subDepartments: await all(env, "sub_departments") });
  }
  if (path === "/api/sub-departments" && method === "POST") {
    if (!ADMIN_STAFF_ROLES.includes(actor.role) && actor.role !== "dept_head") return err("ፈቃድ የለዎትም።", 403);
    const parentDeptId = actor.role === "dept_head" ? actor.department : String(body.parentDeptId || "");
    const name = String(body.name || "").trim();
    if (!parentDeptId || !name) return err("ዋና ክፍል እና የንዑስ ክፍል ስም ያስገቡ።");
    const sub = { id: "sub_" + crypto.randomUUID().slice(0, 8), parentDeptId, name, description: String(body.description || "").trim(), leaderUserId: body.leaderUserId ? Number(body.leaderUserId) : null, createdAt: now() };
    await put(env, "sub_departments", sub);
    await recordAuditLog(env, actor, "SUBDEPT_CREATE", "sub_department", sub.id, `${parentDeptId}: ${name}`);
    return json({ subDepartment: sub }, 201);
  }
  const subDelMatch = path.match(/^\/api\/sub-departments\/([A-Za-z0-9_-]+)$/);
  if (subDelMatch && method === "DELETE") {
    if (!ADMIN_STAFF_ROLES.includes(actor.role) && actor.role !== "dept_head") return err("ፈቃድ የለዎትም።", 403);
    await remove(env, "sub_departments", subDelMatch[1]);
    return json({ ok: true });
  }

  const permMatch = path.match(/^\/api\/dept-permissions\/([A-Za-z0-9_-]+)$/);
  if (permMatch && method === "GET") {
    return json({ permission: await getDeptPermission(env, permMatch[1]) });
  }
  if (permMatch && (method === "PUT" || method === "PATCH")) {
    if (!["head", "deputy"].includes(actor.role)) return err("የክፍል ፈቃዶችን መቀየር የሚችለው ዋና ሀላፊ ወይም ምክትል ሀላፊ ብቻ ነው።", 403);
    const deptId = permMatch[1];
    const current = await getDeptPermission(env, deptId);
    const next = {
      ...current,
      deptId,
      allowPdf: body.allowPdf !== undefined ? Boolean(body.allowPdf) : current.allowPdf,
      allowExcel: body.allowExcel !== undefined ? Boolean(body.allowExcel) : current.allowExcel,
      allowDoc: body.allowDoc !== undefined ? Boolean(body.allowDoc) : current.allowDoc,
      allowPpt: body.allowPpt !== undefined ? Boolean(body.allowPpt) : current.allowPpt,
      allowVideo: body.allowVideo !== undefined ? Boolean(body.allowVideo) : current.allowVideo,
      allowAudio: body.allowAudio !== undefined ? Boolean(body.allowAudio) : current.allowAudio,
      allowTelegram: body.allowTelegram !== undefined ? Boolean(body.allowTelegram) : current.allowTelegram,
      allowGdriveTemp: body.allowGdriveTemp !== undefined ? Boolean(body.allowGdriveTemp) : current.allowGdriveTemp,
      updatedAt: now()
    };
    await put(env, "dept_permissions", next);
    const dept = await get(env, "departments", deptId);
    if (dept) { dept.allowsMedia = Boolean(next.allowVideo || next.allowAudio); await put(env, "departments", dept); }
    await recordAuditLog(env, actor, "DEPT_PERM_UPDATE", "dept_permissions", deptId, next);
    return json({ permission: next });
  }

  // Registration Vetting Queue & Registrar Assignment
  if (path === "/api/registrations" && method === "GET") {
    const isRegistrarAccess = ADMIN_STAFF_ROLES.includes(actor.role) || (actor.role === "dept_head" && actor.department === "member_admin");
    let rows = (await all(env, "registration_requests")).sort(sortNewest);
    if (!isRegistrarAccess) rows = rows.filter((r) => Number(r.assignedRegistrarId) === Number(actor.id));
    const users = await all(env, "users");
    const enrichedReqs = rows.map((r) => ({ ...r, assignedRegistrarName: users.find((u) => Number(u.id) === Number(r.assignedRegistrarId))?.fullName || null }));
    return json({ registrations: enrichedReqs });
  }
  const regAssignMatch = path.match(/^\/api\/registrations\/(\d+)\/assign$/);
  if (regAssignMatch && method === "PATCH") {
    if (!ADMIN_STAFF_ROLES.includes(actor.role) && !(actor.role === "dept_head" && actor.department === "member_admin")) return err("ፈቃድ የለዎትም።", 403);
    const reqRow = await get(env, "registration_requests", Number(regAssignMatch[1]));
    if (!reqRow) return err("የምዝገባ ጥያቄው አልተገኘም።", 404);
    reqRow.assignedRegistrarId = body.registrarId ? Number(body.registrarId) : null;
    reqRow.updatedAt = now();
    await put(env, "registration_requests", reqRow);
    await recordAuditLog(env, actor, "REGISTRATION_ASSIGN", "registration_request", reqRow.id, `Assigned to user ${reqRow.assignedRegistrarId}`);
    return json({ request: reqRow });
  }
  const regActMatch = path.match(/^\/api\/registrations\/(\d+)\/(approve|reject)$/);
  if (regActMatch && method === "POST") {
    const reqRow = await get(env, "registration_requests", Number(regActMatch[1]));
    if (!reqRow) return err("የምዝገባ ጥያቄው አልተገኘም።", 404);
    const isAuthorized = ADMIN_STAFF_ROLES.includes(actor.role) || (actor.role === "dept_head" && actor.department === "member_admin") || Number(reqRow.assignedRegistrarId) === Number(actor.id);
    if (!isAuthorized) return err("ይህን ምዝገባ ለማጽደቅ ፈቃድ የለዎትም።", 403);
    const actionType = regActMatch[2];
    const student = await get(env, "users", Number(reqRow.userId));
    if (actionType === "approve") {
      if (reqRow.fullName.split(/\s+/).filter(Boolean).length < 3) return err("ሙሉ ስም እስከ አያት (3 ስሞች) አልተሟላም።");
      const finalGrade = body.assignedGrade ? Number(body.assignedGrade) : reqRow.calculatedGrade;
      if (student) {
        student.status = "ACTIVE";
        student.assignedGrade = finalGrade;
        await put(env, "users", student);
      }
      reqRow.status = "APPROVED";
      reqRow.calculatedGrade = finalGrade;
      reqRow.division = division(finalGrade);
      reqRow.verifiedFullName = Boolean(body.verifiedFullName ?? true);
      reqRow.verifiedGrade = Boolean(body.verifiedGrade ?? true);
      reqRow.verifiedEmail = Boolean(body.verifiedEmail ?? true);
      reqRow.notes = String(body.notes || "").trim();
      reqRow.updatedAt = now();
      await put(env, "registration_requests", reqRow);
      await recordAuditLog(env, actor, "REGISTRATION_APPROVE", "registration_request", reqRow.id, `${reqRow.fullName} -> Grade ${finalGrade}`);
      await sendTelegramBridgeNotification(env, `አዲስ ተማሪ ጸድቋል (ACTIVE): ${reqRow.fullName} (${finalGrade}ኛ ክፍል)`);
      return json({ ok: true, request: reqRow });
    } else {
      if (student) await remove(env, "users", student.id);
      reqRow.status = "REJECTED";
      reqRow.notes = String(body.notes || "").trim();
      reqRow.updatedAt = now();
      await put(env, "registration_requests", reqRow);
      await recordAuditLog(env, actor, "REGISTRATION_REJECT", "registration_request", reqRow.id, `${reqRow.fullName}: ${reqRow.notes}`);
      return json({ ok: true, request: reqRow });
    }
  }

  // Teacher Assignments & Student Transfers
  if (path === "/api/teacher-assignments" && method === "GET") {
    const rows = (await all(env, "teacher_assignments")).sort(sortNewest);
    const users = await all(env, "users");
    return json({ assignments: rows.map((r) => ({ ...r, teacherName: users.find((u) => Number(u.id) === Number(r.teacherId))?.fullName || "" })) });
  }
  if (path === "/api/teacher-assignments" && method === "POST") {
    if (!ADMIN_STAFF_ROLES.includes(actor.role)) return err("ፈቃድ የለዎትም።", 403);
    const teacherId = Number(body.teacherId), grade = Number(body.grade), subject = String(body.subject || "").trim();
    if (!teacherId || !grade || !subject) return err("መምህር፣ ክፍል እና የትምህርት ዓይነት ያስገቡ።");
    const teacher = await get(env, "users", teacherId);
    if (!teacher || teacher.role !== "teacher") return err("መምህሩ አልተገኘም።", 404);
    const id = await nextId(env, "teacher_assignments");
    const row = { id, teacherId, grade, subject, term: String(body.term || "2018 ዓ.ም").trim(), division: division(grade), assignedBy: actor.id, createdAt: now() };
    await put(env, "teacher_assignments", row);
    teacher.assignedGrade = grade; teacher.subject = subject;
    await put(env, "users", teacher);
    await recordAuditLog(env, actor, "TEACHER_ASSIGN", "teacher_assignment", id, `${teacher.fullName} -> ${grade}ኛ ክፍል (${subject})`);
    await sendTelegramBridgeNotification(env, `የመምህር ምደባ: ${teacher.fullName} ለ${grade}ኛ ክፍል (${subject}) ተመድበዋል።`);
    return json({ assignment: { ...row, teacherName: teacher.fullName } }, 201);
  }
  const taDelMatch = path.match(/^\/api\/teacher-assignments\/(\d+)$/);
  if (taDelMatch && method === "DELETE") {
    if (!ADMIN_STAFF_ROLES.includes(actor.role)) return err("ፈቃድ የለዎትም።", 403);
    await remove(env, "teacher_assignments", Number(taDelMatch[1]));
    return json({ ok: true });
  }

  if (path === "/api/student-transfers" && method === "GET") {
    const rows = (await all(env, "student_transfers")).sort(sortNewest);
    const users = await all(env, "users");
    return json({ transfers: rows.map((r) => ({ ...r, studentName: users.find((u) => Number(u.id) === Number(r.studentId))?.fullName || "", transferredByName: users.find((u) => Number(u.id) === Number(r.transferredBy))?.fullName || "" })) });
  }
  if (path === "/api/student-transfers" && method === "POST") {
    if (!ADMIN_STAFF_ROLES.includes(actor.role) && actor.role !== "dept_head") return err("ፈቃድ የለዎትም።", 403);
    const studentId = Number(body.studentId), toGrade = Number(body.toGrade);
    if (!studentId || toGrade < 1 || toGrade > 12) return err("ትክክለኛ ተማሪና አዲስ ክፍል (1-12) ይምረጡ።");
    const student = await get(env, "users", studentId);
    if (!student || student.role !== "student") return err("ተማሪው አልተገኘም።", 404);
    const fromGrade = Number(student.assignedGrade || 1);
    const id = await nextId(env, "student_transfers");
    const row = { id, studentId, fromGrade, toGrade, reason: String(body.reason || "ዓመታዊ ዝውውር").trim(), transferredBy: actor.id, createdAt: now() };
    await put(env, "student_transfers", row);
    student.assignedGrade = toGrade;
    await put(env, "users", student);
    await recordAuditLog(env, actor, "STUDENT_TRANSFER", "student_transfer", id, `${student.fullName}: ${fromGrade}ኛ -> ${toGrade}ኛ`);
    return json({ transfer: { ...row, studentName: student.fullName, transferredByName: actor.fullName } }, 201);
  }

  // Admin Stats
  if (path === "/api/admin/stats" && method === "GET") {
    if (!ADMIN_STAFF_ROLES.includes(actor.role)) return err("የአስተዳደር ስታቲስቲክስን ለማየት ፈቃድ ያስፈልጋል።", 403);
    const users = await all(env, "users"), resources = await all(env, "resources"), reports = await all(env, "reports"), atts = await all(env, "attendance");
    const students = users.filter((u) => u.role === "student" && u.status !== "PENDING");
    const studentsPerGrade = Array.from({ length: 12 }, (_, i) => { const g = i + 1; return { grade: g, label: `${g}ኛ ክፍል`, division: division(g), count: students.filter((s) => s.assignedGrade === g).length }; });
    const divisionTotals = [["wetani", "ወጣኒ (1ኛ - 4ኛ)"], ["maekelawi", "ማእከላዊ (5ኛ - 6ኛ)"], ["wetat", "ወጣት (7ኛ - 12ኛ)"]].map(([d, label]) => ({ division: d, label, count: studentsPerGrade.filter((x) => x.division === d).reduce((n, x) => n + x.count, 0) }));
    const dates = [...new Set(atts.map((x) => x.date))].sort().slice(-30);
    const attendanceTrends = dates.map((date) => {
      const rows = atts.filter((x) => x.date === date), present = rows.filter((x) => x.status === "present").length, absent = rows.filter((x) => x.status === "absent").length, late = rows.filter((x) => x.status === "late").length, excused = rows.filter((x) => x.status === "excused").length, total = rows.length;
      return { date, present, absent, late, excused, total, rate: total ? Math.round(((present + late) / total) * 100) : 0 };
    });
    const total = atts.length, attended = atts.filter((x) => ["present", "late"].includes(x.status)).length;
    return json({
      summary: { totalStudents: students.length, totalTeachers: users.filter((x) => x.role === "teacher").length, totalDeptMembers: users.filter((x) => ["dept_head", "dept_member"].includes(x.role)).length, attendanceRate: total ? Math.round((attended / total) * 100) : 0, pendingReports: reports.filter((x) => x.status === "pending").length, totalResources: resources.length },
      studentsPerGrade, divisionTotals, attendanceTrends
    });
  }

  // Users CRUD
  const idMatch = path.match(/^\/api\/(users|resources|exams|reports|directives|dept-materials|departments\/materials|departments\/reports)\/(\d+)$/);
  if (path === "/api/users" && method === "GET") {
    const users = await all(env, "users");
    if (ADMIN_STAFF_ROLES.includes(actor.role)) return json({ users: users.sort((x, y) => String(x.role).localeCompare(String(y.role)) || (x.assignedGrade || 0) - (y.assignedGrade || 0) || y.id - x.id).map(safeUser) });
    if (actor.role === "teacher") return json({ users: actor.assignedGrade ? users.filter((u) => u.role === "student" && u.status !== "PENDING" && u.assignedGrade === actor.assignedGrade).sort(sortName).map(safeUser) : [] });
    if (actor.role === "dept_head") {
      if (actor.department === "member_admin") return json({ users: users.sort(sortName).map(safeUser) });
      return json({ users: actor.department ? users.filter((u) => u.department === actor.department && ["dept_head", "dept_member"].includes(u.role)).sort(sortName).map(safeUser) : [] });
    }
    return err("ይህን መረጃ ለማየት ፈቃድ የለዎትም።", 403);
  }
  if (path === "/api/users" && method === "POST") {
    if (!body.username || !body.password || !body.fullName) return err("ሙሉ ስም፣ የመግቢያ ስም እና የይለፍ ቃል ያስፈልጋሉ።");
    const users = await all(env, "users");
    const username = String(body.username).trim();
    const email = body.email ? String(body.email).trim().toLowerCase() : null;
    if (users.some((u) => u.username === username)) return err("ይህ የመግቢያ ስም (Username) አስቀድሞ አለ።", 409);
    if (email && users.some((u) => u.email && u.email.toLowerCase() === email)) return err("ይህ ኢሜይል አድራሻ አስቀድሞ አለ።", 409);
    let role, dept = body.department || null, grade = body.assignedGrade ? Number(body.assignedGrade) : null;
    if (ADMIN_STAFF_ROLES.includes(actor.role)) {
      if (!ALL_ROLES.includes(body.role)) return err("ትክክለኛ የስራ ድርሻ (Role) ይምረጡ።");
      if (body.role === "head" && actor.role !== "head") return err("ዋና ሀላፊ መፍጠር የሚችለው ዋና ሀላፊ ብቻ ነው።", 403);
      role = body.role;
      if (role === "student" && !grade && body.age) grade = gradeByAge(Number(body.age));
    } else if (actor.role === "dept_head" && actor.department) {
      role = "dept_member"; dept = actor.department; grade = null;
    } else return err("አዲስ አባል ወይም መምህር ለመመዝገብ ፈቃድ የለዎትም።", 403);

    const salt = crypto.getRandomValues(new Uint8Array(16)), peppered = Boolean(env.PASSWORD_PEPPER), id = await nextId(env, "users");
    const u = {
      id, username, email,
      passwordHash: await hashPassword(env, String(body.password), salt, peppered), passwordSalt: Array.from(salt), peppered,
      fullName: String(body.fullName).trim(), role, status: body.status || "ACTIVE",
      mustChangePassword: Boolean(body.mustChangePassword), tokenVersion: 1,
      age: body.age ? Number(body.age) : null, educationLevel: body.educationLevel ? String(body.educationLevel).trim() : null,
      assignedGrade: grade, department: dept, subDeptId: body.subDeptId || null,
      subject: role === "teacher" && body.subject ? String(body.subject).trim() : null,
      phone: body.phone ? String(body.phone).trim() : null, createdAt: now()
    };
    await put(env, "users", u);
    await recordAuditLog(env, actor, "USER_CREATE", "user", id, `${u.fullName} (${u.role})`);
    return json({ user: safeUser(u) }, 201);
  }
  if (idMatch && idMatch[1] === "users" && method === "PATCH") {
    const targetId = Number(idMatch[2]), u = await get(env, "users", targetId);
    if (!u) return err("ተጠቃሚው አልተገኘም።", 404);
    if (!ADMIN_STAFF_ROLES.includes(actor.role) && actor.id !== targetId) return err("ፈቃድ የለዎትም።", 403);
    if (ADMIN_STAFF_ROLES.includes(actor.role)) {
      if (body.role !== undefined && !ALL_ROLES.includes(body.role)) return err("ትክክለኛ የስራ ድርሻ (Role) ይምረጡ።");
      for (const k of ["fullName", "username", "email", "age", "educationLevel", "assignedGrade", "department", "subDeptId", "role", "status", "phone"]) {
        if (body[k] !== undefined) {
          if (["age", "assignedGrade"].includes(k)) u[k] = body[k] === "" || body[k] === null ? null : Number(body[k]);
          else if (k === "email") u[k] = body[k] ? String(body[k]).trim().toLowerCase() : null;
          else u[k] = body[k] ? String(body[k]).trim() : null;
        }
      }
      if (body.mustChangePassword !== undefined) u.mustChangePassword = Boolean(body.mustChangePassword);
      if (u.role === "teacher" && body.subject !== undefined) u.subject = body.subject ? String(body.subject).trim() : null;
      else if (u.role !== "teacher") u.subject = null;
    } else {
      for (const k of ["fullName", "educationLevel", "phone", "email"]) if (body[k] !== undefined) u[k] = body[k] ? String(body[k]).trim() : null;
    }
    if (body.password) {
      const salt = crypto.getRandomValues(new Uint8Array(16)), peppered = Boolean(env.PASSWORD_PEPPER);
      u.passwordHash = await hashPassword(env, String(body.password), salt, peppered); u.passwordSalt = Array.from(salt); u.peppered = peppered;
      u.tokenVersion = Number(u.tokenVersion || 1) + 1;
      delete u.password;
      await invalidateUserSessions(env, targetId);
    }
    await put(env, "users", u);
    return json({ user: safeUser(u) });
  }
  if (idMatch && idMatch[1] === "users" && method === "DELETE") {
    const targetId = Number(idMatch[2]);
    if (!["head", "deputy"].includes(actor.role)) return err("መለያ ለመሰረዝ የሀላፊ ፈቃድ ያስፈልጋል።", 403);
    if (actor.id === targetId) return err("የራስዎን መለያ መሰረዝ አይችሉም።");
    await remove(env, "users", targetId);
    await invalidateUserSessions(env, targetId);
    await recordAuditLog(env, actor, "USER_DELETE", "user", targetId, "User deleted");
    return json({ ok: true });
  }

  // Resources
  if (path === "/api/resources" && method === "GET") {
    await purgeExpiredTable(env, "resources");
    await syncDeletedDriveRecords(env, ["resources"]);
    let rows = [];
    const users = await all(env, "users");
    for (const r of await all(env, "resources")) {
      const u = users.find((x) => x.id === r.uploadedBy);
      rows.push({ ...r, uploaderName: u?.fullName || "", uploaderRole: u?.role || "" });
    }
    rows.sort(sortNewest);
    if (actor.role === "student" && actor.assignedGrade) {
      const d = division(actor.assignedGrade);
      rows = rows.filter((r) => (r.targetGrade == null && ["all", d].includes(r.targetDivision)) || r.targetGrade === actor.assignedGrade);
    }
    return json({ resources: rows.map((r) => publicFileRecord(r, "resource")) });
  }
  if (path === "/api/resources" && method === "POST") {
    if (!["head", "deputy", "secretary", "teacher", "dept_head"].includes(actor.role)) return err("የትምህርት ግብአት ለመጫን ፈቃድ የለዎትም።", 403);
    if (!String(body.title || "").trim()) return err("እባክዎ የትምህርት ግብአቱን ርዕስ ያስገቡ።");
    const file = await createStoredFile(env, body, actor);
    if (!file || !file.resourceType) return err("እባክዎ ፋይሉን በትክክል ይጫኑና ይጨርሱ።");
    let grade = body.targetGrade ? Number(body.targetGrade) : null, div = body.targetDivision || "all";
    if (actor.role === "teacher" && actor.assignedGrade && !grade && div === "all") grade = actor.assignedGrade;
    if (grade) div = division(grade);
    const groupId = body.groupId ? String(body.groupId).trim().slice(0, 80) : null;
    const partIndex = body.partIndex != null && body.partIndex !== "" ? Number(body.partIndex) : null;
    const partLabel = body.partLabel ? String(body.partLabel).trim().slice(0, 127) : null;
    const partFilename = body.partFilename ? preserveFileName(body.partFilename) : (groupId ? file.fileName : null);
    const tgParts = Array.isArray(file.telegramParts) ? file.telegramParts : [];
    const id = await nextId(env, "resources");
    const r = {
      id, title: String(body.title).trim(), description: String(body.description || "").trim(),
      resourceType: file.resourceType, fileUrl: "", fileName: file.fileName, storageChunks: file.storageChunks,
      uploadId: file.uploadId, driveId: file.driveId || "D1", storageMode: file.storageMode || "dual",
      googleDriveFileIds: file.storageChunks.map((c) => c.googleDriveFileId || null),
      telegramFileIds: tgParts.length ? tgParts.map((p) => p.telegramFileId || null) : [],
      telegramParts: tgParts, telegramPermanent: tgParts.length > 0 && tgParts.every((p) => Boolean(p?.telegramFileId)),
      targetGrade: grade, targetDivision: div, uploadedBy: actor.id, groupId, partIndex, partLabel, partFilename,
      createdAt: now(), expiresAt: Date.now() + FILE_TTL_MS
    };
    await put(env, "resources", r);
    return json({ resource: { ...publicFileRecord(r, "resource"), uploaderName: actor.fullName, uploaderRole: actor.role } }, 201);
  }
  if (idMatch && idMatch[1] === "resources" && method === "DELETE") {
    const id = Number(idMatch[2]), r = await get(env, "resources", id);
    if (!r) return err("ግብአቱ አልተገኘም።", 404);
    if (!["head", "deputy"].includes(actor.role) && r.uploadedBy !== actor.id) return err("ፈቃድ የለዎትም።", 403);
    try { await trashGoogleDriveFile(env, r); } catch {}
    await remove(env, "resources", id);
    return json({ ok: true });
  }

  // Exams
  if (path === "/api/exams" && method === "GET") {
    const grade = url.searchParams.get("grade"), users = await all(env, "users");
    let rows = await all(env, "exams");
    if (ADMIN_STAFF_ROLES.includes(actor.role)) { if (grade) rows = rows.filter((e) => e.grade === Number(grade)); }
    else if (actor.role === "teacher") rows = actor.assignedGrade ? rows.filter((e) => e.grade === actor.assignedGrade) : [];
    else if (actor.role === "student") rows = rows.filter((e) => e.studentId === actor.id);
    else rows = [];
    rows = rows.map((e) => ({ ...e, studentName: users.find((u) => u.id === e.studentId)?.fullName || "", recordedByName: users.find((u) => u.id === e.recordedBy)?.fullName || "" }));
    rows.sort((x, y) => (x.grade - y.grade) || String(x.studentName).localeCompare(String(y.studentName)) || y.id - x.id);
    return json({ exams: rows });
  }
  if (path === "/api/exams" && method === "POST") {
    if (!["head", "deputy", "teacher"].includes(actor.role)) return err("ፈቃድ የለዎትም።", 403);
    const student = await get(env, "users", Number(body.studentId));
    if (!student || student.role !== "student" || !student.assignedGrade) return err("ተማሪው አልተገኘም።", 404);
    if (actor.role === "teacher" && actor.assignedGrade !== student.assignedGrade) return err("ከተመደቡበት ክፍል ውጪ ውጤት ማስገባት አይችሉም።", 403);
    const score = Number(body.score), max = Number(body.maxScore || 100);
    if (Number.isNaN(score) || score < 0 || score > max) return err(`ውጤቱ ከ0 እስከ ${max} መካከል መሆን አለበት።`);
    const id = await nextId(env, "exams");
    const e = { id, studentId: student.id, grade: student.assignedGrade, subject: String(body.subject || "አጠቃላይ ትምህርት").trim(), examTitle: String(body.examTitle || "ፈተና").trim(), score, maxScore: max, term: String(body.term || "1ኛ መንፈቅ ዓመት").trim(), remarks: String(body.remarks || "").trim(), recordedBy: actor.id, updatedAt: now() };
    await put(env, "exams", e);
    return json({ exam: { ...e, studentName: student.fullName, recordedByName: actor.fullName } }, 201);
  }
  if (idMatch && idMatch[1] === "exams" && method === "PATCH") {
    const id = Number(idMatch[2]), e = await get(env, "exams", id);
    if (!e) return err("የፈተና ውጤቱ አልተገኘም።", 404);
    if (!["head", "deputy"].includes(actor.role) && !(actor.role === "teacher" && actor.assignedGrade === e.grade)) return err("ፈቃድ የለዎትም።", 403);
    const max = body.maxScore !== undefined ? Number(body.maxScore) : e.maxScore, score = body.score !== undefined ? Number(body.score) : e.score;
    if (Number.isNaN(score) || score < 0 || score > max) return err(`ውጤቱ ከ0 እስከ ${max} መካከል መሆን አለበት።`);
    for (const k of ["subject", "examTitle", "term", "remarks"]) if (body[k] !== undefined) e[k] = String(body[k]).trim();
    e.score = score; e.maxScore = max; e.updatedAt = now();
    await put(env, "exams", e);
    return json({ exam: e });
  }
  if (idMatch && idMatch[1] === "exams" && method === "DELETE") {
    const id = Number(idMatch[2]), e = await get(env, "exams", id);
    if (!e) return err("የፈተና ውጤቱ አልተገኘም።", 404);
    if (!["head", "deputy"].includes(actor.role) && !(actor.role === "teacher" && actor.assignedGrade === e.grade)) return err("ፈቃድ የለዎትም።", 403);
    await remove(env, "exams", id);
    return json({ ok: true });
  }

  // Attendance (Excel-like Batch Grid + 3 Consecutive Absences Alert)
  if (path === "/api/attendance" && method === "GET") {
    const date = url.searchParams.get("date"), grade = url.searchParams.get("grade"), users = await all(env, "users");
    const allAtt = await all(env, "attendance");
    let rows = allAtt.slice();
    if (ADMIN_STAFF_ROLES.includes(actor.role)) { if (grade) rows = rows.filter((x) => x.grade === Number(grade)); if (date) rows = rows.filter((x) => x.date === date); }
    else if (actor.role === "teacher") rows = actor.assignedGrade ? rows.filter((x) => x.grade === actor.assignedGrade && (!date || x.date === date)) : [];
    else if (actor.role === "student") rows = rows.filter((x) => x.studentId === actor.id);
    else rows = [];
    rows = rows.map((x) => ({ ...x, studentName: users.find((u) => u.id === x.studentId)?.fullName || "", recordedByName: users.find((u) => u.id === x.recordedBy)?.fullName || "" }));
    rows.sort((x, y) => String(y.date).localeCompare(String(x.date)) || (x.grade - y.grade) || String(x.studentName).localeCompare(String(y.studentName)));
    const settings = await getSystemSettings(env);
    const absenceAlerts = settings.absence_alerts && ["head", "deputy", "secretary", "teacher"].includes(actor.role)
      ? computeAbsenceAlerts(actor.role === "teacher" ? allAtt.filter((r) => r.grade === actor.assignedGrade) : allAtt, users)
      : [];
    return json({ attendance: rows, absenceAlerts });
  }
  if (path === "/api/attendance/bulk" && method === "POST") {
    if (!["head", "deputy", "secretary", "teacher"].includes(actor.role)) return err("አቴንዳንስ ለመመዝገብ ፈቃድ የለዎትም።", 403);
    if (!Array.isArray(body.entries) || !body.entries.length) return err("እባክዎ የተማሪዎችን አቴንዳንስ ያስገቡ።");
    const users = await all(env, "users");
    const existingAtt = await all(env, "attendance");
    let saved = 0;
    for (const item of body.entries) {
      const targetDate = String(item.date || body.date || "").trim();
      if (!targetDate) continue;
      const s = users.find((u) => Number(u.id) === Number(item.studentId) && u.role === "student");
      if (!s || !s.assignedGrade) continue;
      if (actor.role === "teacher" && actor.assignedGrade !== s.assignedGrade) return err("ከተመደቡበት ክፍል ውጪ አቴንዳንስ መመዝገብ አይችሉም።", 403);
      const old = existingAtt.find((x) => Number(x.studentId) === Number(s.id) && x.date === targetDate);
      const row = { ...(old || {}), id: old?.id || (await nextId(env, "attendance")), studentId: s.id, grade: s.assignedGrade, date: targetDate, status: item.status, note: item.note || "", recordedBy: actor.id, createdAt: old?.createdAt || now() };
      await put(env, "attendance", row);
      saved++;
    }
    await recordAuditLog(env, actor, "ATTENDANCE_BATCH_SAVE", "attendance", `${saved}_cells`, `Saved ${saved} attendance cells`);
    return json({ ok: true, saved });
  }

  // Reports
  if (path === "/api/reports" && method === "GET") {
    await purgeExpiredTable(env, "reports");
    await syncDeletedDriveRecords(env, ["reports"]);
    const users = await all(env, "users");
    let rows = (await all(env, "reports")).map((r) => ({ ...r, submitterName: users.find((u) => u.id === r.submittedBy)?.fullName || "" }));
    if (ADMIN_STAFF_ROLES.includes(actor.role)) {}
    else if (actor.role === "dept_head" && actor.department) rows = rows.filter((x) => x.department === actor.department);
    else rows = [];
    rows.sort(sortNewest);
    return json({ reports: rows.map((r) => publicFileRecord(r, "report")) });
  }
  if (path === "/api/reports" && method === "POST") {
    if (actor.role !== "dept_head" || !actor.department) return err("ሪፖርት ማቅረብ የሚችሉት የክፍል ተመዳቢ ሀላፊዎች ብቻ ናቸው።", 403);
    if (!body.title || !body.content) return err("እባክዎ የሪፖርቱን ርዕስና የፅሁፍ ዝርዝር ያስገቡ።");
    let pdfName = null, reportUpload = null;
    if (body.uploadId || body.googleDriveFileId) {
      reportUpload = await createStoredFile(env, { ...body, resourceType: "pdf" }, actor);
      if (!reportUpload || reportUpload.resourceType !== "pdf") return err("ለሪፖርት ማያያዣ የተፈቀደው PDF ፋይል ብቻ ነው።");
      pdfName = reportUpload.fileName;
    }
    const id = await nextId(env, "reports");
    const r = { id, department: actor.department, submittedBy: actor.id, title: String(body.title).trim(), content: String(body.content).trim(), pdfUrl: null, pdfName, storageChunks: reportUpload?.storageChunks || null, driveId: reportUpload?.driveId || "D1", googleDriveFileIds: reportUpload?.storageChunks?.map((c) => c.googleDriveFileId || null) || [], telegramFileIds: reportUpload?.telegramParts?.map((p) => p.telegramFileId || null) || [], telegramParts: reportUpload?.telegramParts || [], telegramPermanent: Array.isArray(reportUpload?.telegramParts) && reportUpload.telegramParts.length > 0 && reportUpload.telegramParts.every((p) => Boolean(p?.telegramFileId)), uploadId: reportUpload?.uploadId || null, storageMode: reportUpload?.storageMode || "gdrive_perm", status: "pending", createdAt: now(), expiresAt: Date.now() + FILE_TTL_MS };
    await put(env, "reports", r);
    await sendTelegramBridgeNotification(env, `አዲስ የክፍል ሪፖርት (${actor.department}): ${r.title}`);
    return json({ report: { ...publicFileRecord(r, "report"), submitterName: actor.fullName } }, 201);
  }
  if (idMatch && ["reports", "departments/reports"].includes(idMatch[1]) && method === "PATCH") {
    if (!ADMIN_STAFF_ROLES.includes(actor.role)) return err("ፈቃድ የለዎትም።", 403);
    const r = await get(env, "reports", Number(idMatch[2]));
    if (r) { r.status = body.status === "reviewed" ? "reviewed" : "pending"; await put(env, "reports", r); }
    return json({ ok: true });
  }
  if (idMatch && ["reports", "departments/reports"].includes(idMatch[1]) && method === "DELETE") {
    const id = Number(idMatch[2]), r = await get(env, "reports", id);
    if (!r) return err("ሪፖርቱ አልተገኘም።", 404);
    if (!["head", "deputy"].includes(actor.role) && !(actor.role === "dept_head" && r.submittedBy === actor.id)) return err("ፈቃድ የለዎትም።", 403);
    try { await trashGoogleDriveFile(env, r); } catch {}
    await remove(env, "reports", id);
    return json({ ok: true });
  }

  // Directives
  if (path === "/api/directives" && method === "GET") {
    const users = await all(env, "users");
    let rows = (await all(env, "directives")).map((d) => { const u = users.find((x) => x.id === d.senderId); return { ...d, senderName: u?.fullName || "", senderRole: u?.role || "" }; });
    if (ADMIN_STAFF_ROLES.includes(actor.role)) {}
    else if (actor.role === "dept_head" && actor.department) rows = rows.filter((d) => d.targetDepartment === actor.department);
    else if (actor.role === "dept_member" && actor.department) rows = rows.filter((d) => d.targetDepartment === actor.department && d.targetScope === "dept_members");
    else rows = [];
    rows.sort(sortNewest);
    return json({ directives: rows });
  }
  if (path === "/api/directives" && method === "POST") {
    if (!body.title || !body.body) return err("እባክዎ የትዕዛዙን ርዕስና ዝርዝር መልእክት ያስገቡ።");
    let target, scope;
    if (ADMIN_STAFF_ROLES.includes(actor.role)) { if (!body.targetDepartment) return err("ክፍል ይምረጡ።"); target = body.targetDepartment; scope = "dept_head"; }
    else if (actor.role === "dept_head" && actor.department) { target = actor.department; scope = "dept_members"; }
    else return err("ፈቃድ የለዎትም።", 403);
    const id = await nextId(env, "directives");
    const d = { id, senderId: actor.id, targetDepartment: target, targetScope: scope, title: String(body.title).trim(), body: String(body.body).trim(), status: "active", createdAt: now() };
    await put(env, "directives", d);
    await sendTelegramBridgeNotification(env, `አዲስ መመሪያ ለ${target}: ${d.title}`);
    return json({ directive: { ...d, senderName: actor.fullName, senderRole: actor.role } }, 201);
  }
  if (idMatch && idMatch[1] === "directives" && method === "PATCH") {
    const id = Number(idMatch[2]), d = await get(env, "directives", id);
    if (!d) return err("ትዕዛዙ አልተገኘም።", 404);
    d.status = "acknowledged"; await put(env, "directives", d);
    return json({ ok: true });
  }

  // Dept Materials
  if (path === "/api/dept-materials" && method === "GET") {
    await purgeExpiredTable(env, "materials");
    await syncDeletedDriveRecords(env, ["materials"]);
    const users = await all(env, "users");
    let rows = (await all(env, "materials")).map((m) => ({ ...m, uploaderName: users.find((u) => u.id === m.uploadedBy)?.fullName || "" }));
    if (ADMIN_STAFF_ROLES.includes(actor.role)) {}
    else if (["dept_head", "dept_member"].includes(actor.role) && actor.department) rows = rows.filter((m) => m.department === actor.department);
    else rows = [];
    rows.sort(sortNewest);
    return json({ materials: rows.map((m) => publicFileRecord(m, "material")) });
  }
  if (path === "/api/dept-materials" && method === "POST") {
    if (actor.role !== "dept_head" || !actor.department) return err("ለክፍል አባላት ፋይል መስጠት የሚችሉት የክፍሉ ተመዳቢ ሀላፊዎች ብቻ ናቸው።", 403);
    if (!body.title || !body.uploadId) return err("እባክዎ ርዕስና ፋይል ያስገቡ።");
    const f = await createStoredFile(env, body, actor);
    if (!f || !f.resourceType) return err("የማይታወቅ የፋይል አይነት ነው።");
    const perms = await getDeptPermission(env, actor.department);
    const cat = filePermissionCategory(f.fileName);
    const allowed = cat === "pdf" ? perms.allowPdf : cat === "excel" ? perms.allowExcel : cat === "ppt" ? perms.allowPpt : cat === "audio" ? perms.allowAudio : cat === "video" ? perms.allowVideo : perms.allowDoc;
    if (!allowed) return err(`ለዚህ ክፍል (${cat}) አይነት ፋይል መጫን አልተፈቀደም።`, 403);

    const groupId = body.groupId ? String(body.groupId).trim().slice(0, 80) : null;
    const partIndex = body.partIndex != null && body.partIndex !== "" ? Number(body.partIndex) : null;
    const partLabel = body.partLabel ? String(body.partLabel).trim().slice(0, 127) : null;
    const partFilename = body.partFilename ? preserveFileName(body.partFilename) : (groupId ? f.fileName : null);
    const tgParts = Array.isArray(f.telegramParts) ? f.telegramParts : [];
    const id = await nextId(env, "materials");
    const m = {
      id, department: actor.department, title: String(body.title).trim(), description: String(body.description || "").trim(),
      fileType: f.resourceType, fileUrl: "", fileName: f.fileName, storageChunks: f.storageChunks, uploadId: f.uploadId,
      driveId: f.driveId || "D1", storageMode: f.storageMode || "dual",
      googleDriveFileIds: f.storageChunks.map((c) => c.googleDriveFileId || null),
      telegramFileIds: tgParts.length ? tgParts.map((p) => p.telegramFileId || null) : [],
      telegramParts: tgParts, telegramPermanent: tgParts.length > 0 && tgParts.every((p) => Boolean(p?.telegramFileId)),
      uploadedBy: actor.id, groupId, partIndex, partLabel, partFilename, createdAt: now(), expiresAt: Date.now() + FILE_TTL_MS
    };
    await put(env, "materials", m);
    return json({ material: { ...publicFileRecord(m, "material"), uploaderName: actor.fullName } }, 201);
  }
  if (idMatch && ["dept-materials", "departments/materials"].includes(idMatch[1]) && method === "DELETE") {
    const id = Number(idMatch[2]), m = await get(env, "materials", id);
    if (!m) return err("ፋይሉ አልተገኘም።", 404);
    if (!["head", "deputy"].includes(actor.role) && m.uploadedBy !== actor.id) return err("ፈቃድ የለዎትም።", 403);
    try { await trashGoogleDriveFile(env, m); } catch {}
    await remove(env, "materials", id);
    return json({ ok: true });
  }

  // Targeted Messages
  if (path === "/api/messages" && method === "GET") {
    const users = await all(env, "users"), rows = await all(env, "messages");
    let enrichedRows = rows.map((m) => { const u = users.find((x) => x.id === m.senderId); return { ...m, senderName: u?.fullName || "", senderRole: u?.role || "", senderDepartment: u?.department || null }; }).sort(sortNewest);
    const can = ADMIN_STAFF_ROLES.includes(actor.role) || (["dept_head", "dept_member"].includes(actor.role) && actor.department === "member_admin");
    if (!can) {
      enrichedRows = enrichedRows.filter((m) => {
        if (m.targetType === "all") return true;
        if (actor.role === "student" && actor.assignedGrade) {
          if (m.targetType === "grade" && Number(m.targetValue) === actor.assignedGrade) return true;
          if (m.targetType === "division" && m.targetValue === division(actor.assignedGrade)) return true;
        }
        if (actor.role === "teacher") {
          if (m.targetType === "teachers") return true;
          if (actor.assignedGrade && m.targetType === "grade" && Number(m.targetValue) === actor.assignedGrade) return true;
          if (actor.assignedGrade && m.targetType === "division" && m.targetValue === division(actor.assignedGrade)) return true;
        }
        if (["dept_head", "dept_member"].includes(actor.role) && actor.department && m.targetType === "department" && m.targetValue === actor.department) return true;
        return false;
      });
    }
    return json({ messages: enrichedRows });
  }
  if (path === "/api/messages" && method === "POST") {
    const can = ADMIN_STAFF_ROLES.includes(actor.role) || (["dept_head", "dept_member"].includes(actor.role) && actor.department === "member_admin");
    if (!can) return err("ፈቃድ የለዎትም።", 403);
    if (!body.targetType || !body.targetValue || !body.title || !body.body) return err("እባክዎ ተቀባይ ክፍል፣ ርዕስ እና መልእክት ያስገቡ።");
    const id = await nextId(env, "messages");
    const m = { id, senderId: actor.id, targetType: String(body.targetType), targetValue: String(body.targetValue), title: String(body.title).trim(), body: String(body.body).trim(), createdAt: now() };
    await put(env, "messages", m);
    await sendTelegramBridgeNotification(env, `አዲስ መልእክት (${m.targetValue}): ${m.title}`);
    return json({ message: { ...m, senderName: actor.fullName, senderRole: actor.role, senderDepartment: actor.department || null } }, 201);
  }

  if (path.startsWith("/api/")) return err("API endpoint not found.", 404);
  if (env.ASSETS) {
    const asset = await env.ASSETS.fetch(request);
    if (asset.status !== 404) return enhanceHtml(asset);
    const index = await env.ASSETS.fetch(new Request(new URL("/index.html", request.url), request));
    if (index.ok) return enhanceHtml(index);
    return asset;
  }
  return new Response("Frontend assets binding ASSETS is unavailable.", { status: 500 });
}

export async function scheduled(event, env, ctx) {
  ctx.waitUntil((async () => {
    await ensureSchema(env);
    await ensureSeed(env);
    try { await migrateKvBatch(env, 1000); } catch {}
    await cleanupExpiredFiles(env);
    // Refresh TiDB shard usage & Drive quotas in background
    for (const s of parseTiDbShardsOptional(env)) {
      try {
        const rows = await execShardSql(s, "SELECT COALESCE(SUM(data_length + index_length), 0) AS used_bytes FROM information_schema.tables WHERE table_schema = ?", [s.database]);
        const used = Number(rows[0]?.used_bytes || 0);
        await sql(env, "UPDATE senbet_shard_registry SET used_bytes=?, status=?, last_checked_at=? WHERE shard_id=?", [used, used >= SHARD_SOFT_CAP_BYTES ? "FULL" : "ACTIVE", now(), s.shardId]);
      } catch {}
    }
    for (const d of await resolveDriveConfigs(env)) {
      try { await refreshDriveQuota(env, d); } catch {}
    }
  })());
}

export default {
  async fetch(request, env, ctx) {
    const traceId = makeTraceId();
    try {
      return await handler(request, env, ctx);
    } catch (e) {
      const msg = String(e?.message || e);
      if (new URL(request.url).pathname.startsWith("/api/")) {
        return err("የአገልጋይ ስህተት ተከስቷል።", 500, buildFaultEnvelope(traceId, "CLOUDFLARE_EDGE", "worker", msg));
      }
      return new Response("Internal Server Error", { status: 500 });
    }
  },
  scheduled
};
