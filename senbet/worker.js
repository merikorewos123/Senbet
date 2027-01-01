/**
 * SENBET Cloudflare Worker API + Static Assets
 * Multi-Shard TiDB Cloud (up to 50 Starter instances / 250 GiB) + Dynamic Unlimited Multi-Drive Pool
 * + Telegram Permanent Storage & Re-hydration + Unified Named-Recipient Messaging & Orders
 */
import { connect } from "@tidbcloud/serverless";
import {
  TELEDRIVE_MAX_FILE_BYTES,
  TELEDRIVE_TG_PART_BYTES,
  TELEDRIVE_HTTP_CHUNK_BYTES,
  TELEDRIVE_WORKER_HTTP_CHUNK_BYTES,
  TELEDRIVE_BIG_FILE_THRESHOLD,
  randomTelegramFileIdString,
  parseMtprotoFileRef,
  mtprotoSendLoginCode,
  mtprotoVerifyLoginCode,
  mtprotoGetStatus,
  mtprotoSaveFileChunkParts,
  mtprotoCompleteFileUpload,
  mtprotoUploadSingleBuffer,
  mtprotoDeleteMessage,
  mtprotoOpenDownloadStream,
  isMtprotoAuthError,
  validateMtprotoSessionString
} from "./teledriveMtproto.js";

const TABLES = [
  "users", "sessions", "departments", "resources", "exams", "attendance",
  "reports", "directives", "materials", "messages",
  "sub_departments", "dept_permissions", "teacher_assignments",
  "student_transfers", "registration_requests"
];

const ALL_ROLES = ["admin", "head", "deputy", "secretary", "dept_head", "dept_member", "teacher", "timihirt_teacher", "mezmur_teacher", "accountant", "student"];
const UPLOADER_ROLES = ["admin", "head", "deputy", "secretary", "teacher", "timihirt_teacher", "mezmur_teacher", "dept_head", "accountant"];
const ADMIN_STAFF_ROLES = ["admin", "head", "deputy", "secretary"];
const TEACHER_ROLES = ["teacher", "timihirt_teacher", "mezmur_teacher"];
const isTeacherRole = (role) => TEACHER_ROLES.includes(String(role || ""));
const isAdminRole = (role) => ADMIN_STAFF_ROLES.includes(String(role || ""));
const isUserActive = (u) => Boolean(u && u.is_active !== false && u.status !== "DISABLED");
const hasMemberAdminAttendanceAccess = (u) => Boolean(u && isUserActive(u) && (isAdminRole(u.role) || u.member_admin_attendance_access === true));
const normalizeRbacDepartment = (raw, role) => {
  if (isAdminRole(role)) return "all";
  if (role === "timihirt_teacher") return "timihirt";
  if (role === "mezmur_teacher") return "mezmur";
  const v = String(raw || "").trim().toLowerCase();
  if (v === "timihirt" || v === "education") return "timihirt";
  if (v === "mezmur" || v === "choir") return "mezmur";
  if (v === "member_admin") return "member_admin";
  if (v === "all" && isAdminRole(role)) return "all";
  if (role === "teacher") return "timihirt";
  return null;
};
const parseRecordDepartment = (raw) => {
  const v = String(raw || "").trim().toLowerCase();
  if (v === "timihirt" || v === "education") return "timihirt";
  if (v === "mezmur" || v === "choir") return "mezmur";
  if (v === "member_admin") return "member_admin";
  return null;
};
const getUserClassId = (u) => {
  if (!u) return null;
  const raw = u.assigned_class_id != null && String(u.assigned_class_id).trim() !== ""
    ? String(u.assigned_class_id).trim()
    : u.assignedGrade != null && Number(u.assignedGrade) > 0
    ? String(u.assignedGrade)
    : "";
  return raw || null;
};
const getRecordClassId = (r) => {
  if (!r) return "";
  const raw = r.class_id != null && String(r.class_id).trim() !== ""
    ? String(r.class_id).trim()
    : r.grade != null && Number(r.grade) > 0
    ? String(r.grade)
    : "";
  return raw;
};
const getRecordOwnerId = (r) => Number(r?.created_by ?? r?.recordedBy ?? 0);
const getRecordDepartment = (r, usersList = null) => {
  const direct = parseRecordDepartment(r?.department);
  if (direct) return direct;
  const ownerId = getRecordOwnerId(r);
  if (ownerId && Array.isArray(usersList)) {
    const owner = usersList.find((u) => Number(u.id) === ownerId);
    const ownerDept = owner ? normalizeRbacDepartment(owner.department, owner.role) : null;
    if (ownerDept === "mezmur") return "mezmur";
    if (ownerDept === "member_admin") return "member_admin";
  }
  return "timihirt";
};
const canTeacherAccessRecord = (actor, record, usersList = null) => {
  if (!isTeacherRole(actor?.role)) return false;
  const actorDept = normalizeRbacDepartment(actor.department, actor.role);
  const actorClassId = getUserClassId(actor);
  if (!actorDept || actorDept === "all" || !actorClassId) return false;
  return (
    getRecordDepartment(record, usersList) === actorDept &&
    getRecordClassId(record) === actorClassId &&
    getRecordOwnerId(record) === Number(actor.id)
  );
};
const normalizeClassFields = (rawClassId, rawGrade) => {
  const clsStr = rawClassId !== undefined && rawClassId !== null && String(rawClassId).trim() !== ""
    ? String(rawClassId).trim()
    : rawGrade !== undefined && rawGrade !== null && String(rawGrade).trim() !== ""
    ? String(rawGrade).trim()
    : "";
  if (!clsStr) return { assigned_class_id: null, assignedGrade: null };
  const n = Number(clsStr);
  return {
    assigned_class_id: clsStr,
    assignedGrade: Number.isInteger(n) && n > 0 ? n : null,
  };
};
const DELEGATED_PERMISSION_KEYS = ["stats", "finance", "accounts", "exams", "resources"];
const DELEGATED_PERMS_SET = new Set(DELEGATED_PERMISSION_KEYS);

const PBKDF2_ITERATIONS = 100000;
const MAX_PASSWORD_UTF8_BYTES = 512;
const UPLOAD_CHUNK_SIZE = 18_874_368; // 72 * 256 KiB (< 20 MB Telegram getFile limit)
const DRIVE_SINGLE_BASE64_LIMIT = 35_000_000;
const TELEGRAM_CHUNK_BYTES = 18_000_000; // legacy constant retained for backward compatibility
const TELEGRAM_MAX_FILE_BYTES = 20 * 1024 * 1024; // SENBET Free-tier Telegram mirroring policy
const FILE_TTL_MS = 21 * 24 * 60 * 60 * 1000;
const SHARD_SOFT_CAP_BYTES = Math.floor(4.5 * 1024 * 1024 * 1024); // 4.5 GiB (90% of 5 GiB Starter limit)
const RESERVATION_LOCK_MS = 15 * 60 * 1000;

const DOC_LIMIT_BYTES = 250 * 1024 * 1024; // 250 MiB (PDF & Office documents)
const MEDIA_LIMIT_BYTES = 2000 * 1024 * 1024; // 2,000 MiB (2 GB Audio & Video media)
const BATCH_MAX_BYTES = 2000 * 1024 * 1024; // 2,000 MiB (4,000 x 512 KiB Telegram MTProto parts)
const TELECLOUD_MAX_FILE_BYTES = BATCH_MAX_BYTES;
const BLOCKED_EXT = new Set(["html", "htm", "xhtml", "js", "mjs", "cjs", "exe", "bat", "cmd", "msi", "ps1", "vbs", "com", "scr", "pif"]);
const DOC_EXT = new Set(["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "csv", "tsv", "md", "markdown", "log", "json", "xml", "yml", "yaml", "rtf", "odt", "ods", "odp", "epub", "zip", "rar", "7z", "tar", "gz", "apk", "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "tiff", "tif", "avif", "heic"]);
const AUDIO_EXT = new Set(["mp3", "wav", "m4a", "ogg", "oga", "aac", "flac", "opus", "weba", "wma", "amr", "mid", "midi", "mka"]);
const VIDEO_EXT = new Set(["mp4", "webm", "mov", "mkv", "avi", "m4v", "3gp", "3g2", "flv", "f4v", "wmv", "ogv", "mpeg", "mpg", "ts", "mts", "m2ts", "vob", "rmvb", "asf", "mxf", "divx"]);

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers }
  });

const err = (error, status = 400, meta = null) =>
  json(meta ? { error, ...meta } : { error }, status);

const now = () => new Date().toISOString().replace("T", " ").slice(0, 19);

const ET_MONTHS_SERVER = [
  "መስከረም", "ጥቅምት", "ኅዳር", "ታኅሣሥ", "ጥር", "የካቲት",
  "መጋቢት", "ሚያዝያ", "ግንቦት", "ሰኔ", "ሐምሌ", "ነሐሴ", "ጳጉሜ"
];
const ET_EPOCH_JDN = 1724221;
const ET_OFFSET_MS = 3 * 60 * 60 * 1000;
function isEtLeapServer(y) { return ((y % 4) + 4) % 4 === 3; }
function etMaxDaysServer(y, m) { return m === 13 ? (isEtLeapServer(y) ? 6 : 5) : 30; }
function gToJdnServer(y, m, d) {
  const a = Math.floor((14 - m) / 12), yr = y + 4800 - a, mo = m + 12 * a - 3;
  return d + Math.floor((153 * mo + 2) / 5) + 365 * yr + Math.floor(yr / 4) - Math.floor(yr / 100) + Math.floor(yr / 400) - 32045;
}
function jdnToGServer(jdn) {
  const f = jdn + 1401 + Math.floor((Math.floor((4 * jdn + 274277) / 146097) * 3) / 4) - 38;
  const e = 4 * f + 3, h = Math.floor((e % 1461) / 4) * 5 + 2;
  const day = Math.floor((h % 153) / 5) + 1;
  const month = ((Math.floor(h / 153) + 2) % 12) + 1;
  const year = Math.floor(e / 1461) - 4716 + Math.floor((12 - month) / 12);
  return { year, month, day };
}
function etToIsoServer(etYear, etMonth, etDay) {
  const m = Math.max(1, Math.min(13, Math.trunc(etMonth)));
  const d = Math.max(1, Math.min(etMaxDaysServer(etYear, m), Math.trunc(etDay)));
  const jdn = ET_EPOCH_JDN + 365 * (etYear - 1) + Math.floor(etYear / 4) + 30 * (m - 1) + (d - 1);
  const g = jdnToGServer(jdn);
  return `${g.year}-${String(g.month).padStart(2, "0")}-${String(g.day).padStart(2, "0")}`;
}
function isoToEtPartsServer(input) {
  let d;
  const raw = String(input || "").trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
    const [y, m, day] = raw.slice(0, 10).split("-").map(Number);
    d = new Date(Date.UTC(y, m - 1, day, 12, 0, 0));
  } else {
    const eat = new Date(Date.now() + ET_OFFSET_MS);
    d = new Date(Date.UTC(eat.getUTCFullYear(), eat.getUTCMonth(), eat.getUTCDate(), 12, 0, 0));
  }
  const jdn = gToJdnServer(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  const etYear = Math.floor((4 * (jdn - ET_EPOCH_JDN) + 1463) / 1461);
  const startOfYear = ET_EPOCH_JDN + 365 * (etYear - 1) + Math.floor(etYear / 4);
  const doy = jdn - startOfYear;
  const etMonth = Math.min(13, Math.floor(doy / 30) + 1);
  const etDay = (doy % 30) + 1;
  return {
    year: etYear,
    month: etMonth,
    day: etDay,
    monthName: ET_MONTHS_SERVER[etMonth - 1] || "መስከረም",
    numeric: `${String(etDay).padStart(2, "0")}/${String(etMonth).padStart(2, "0")}/${String(etYear).padStart(4, "0")}`,
    monthKey: `${String(etYear).padStart(4, "0")}-${String(etMonth).padStart(2, "0")}`
  };
}
function normalizeDateFilterToIso(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const etm = s.match(/^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4})$/);
  if (etm) {
    const dd = Number(etm[1]), mm = Number(etm[2]), yyyy = Number(etm[3]);
    if (mm >= 1 && mm <= 13 && dd >= 1 && dd <= etMaxDaysServer(yyyy, mm) && yyyy >= 1900 && yyyy <= 2300) {
      return etToIsoServer(yyyy, mm, dd);
    }
  }
  return "";
}

// SEO Preservation
const SEO_TERMS = ["ደቂቀ መዊዕ","ቅዱስ መርቆሬዎስ","መጥምቀ መለኮት ቅዱስ ዮሐንስ","ደቂቀ መዊዕ ቅዱስ መርቆሬዎስ እና መጥምቀ መለኮት ቅዱስ ዮሐንስ","ሰንበት ትምህርት ቤት","ሰንበት","የሰንበት ትምህርት ቤት መምህራን እና ተማሪዎች","የኢትዮጵያ ኦርቶዶክስ ተዋሕዶ ሰንበት ትምህርት ቤት","Dekike Mewi","Dekike Mewie","Dekike Mewi Kidus Merkorios","Kidus Merkorios","St. Mercurius","Saint Mercurius","Metmike Melekot Kidus Yohannes","Kidus Yohannes","St. John the Baptist","Dekike Mewi Kidus Merkorios and Metmike Melekot Kidus Yohannes Sunday School","Senbet","Senbet Timhirt Bet","Senbet Temari","Sunday School","Ethiopian Orthodox Sunday School Portal","Addis Ababa Sunday School"];
const SEO_TITLE = "ደቂቀ መዊዕ ቅዱስ መርቆሬዎስ እና መጥምቀ መለኮት ቅዱስ ዮሐንስ | Dekike Mewie | " + SEO_TERMS.join(" | ");
const SEO_DESCRIPTION = SEO_TERMS.join(" | ") + ". Ethiopian Orthodox Tewahedo Sunday School in Addis Ababa, Ethiopia. Official learning portal for teachers and students, lessons, educational resources, announcements, registration and school administration.";
function buildSeoSchema(siteOrigin) {
  const origin = String(siteOrigin || "https://kidus-merikorewos25.kidusmerikorewos.workers.dev").replace(/\/+$/, "");
  return {"@context":"https://schema.org","@type":"EducationalOrganization","name":"ደቂቀ መዊዕ ቅዱስ መርቆሬዎስ እና መጥምቀ መለኮት ቅዱስ ዮሐንስ","alternateName":SEO_TERMS,"description":SEO_DESCRIPTION,"url":origin + "/","inLanguage":["am","en"],"areaServed":[{"@type":"Country","name":"Ethiopia"},{"@type":"City","name":"Addis Ababa"}],"keywords":SEO_TERMS.join(", "),"audience":{"@type":"EducationalAudience","educationalRole":["teacher","student"]}};
}

function enhanceHtml(response, request) {
  if (!(response.headers.get("content-type") || "").includes("text/html")) return response;
  const reqUrl = request ? new URL(request.url) : new URL("https://kidus-merikorewos25.kidusmerikorewos.workers.dev/");
  const origin = reqUrl.origin;
  const cleanPath = reqUrl.pathname !== "/" ? (reqUrl.pathname.replace(/\/+$/, "") || "/") : "/";
  const canonicalUrl = origin + cleanPath;
  const isSaveData = request?.headers?.get("Save-Data") === "on";

  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "SAMEORIGIN");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.append("Vary", "Save-Data");
  const baseRes = new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  if (typeof HTMLRewriter === "undefined") return baseRes;

  return new HTMLRewriter()
    .on("title", { element(e) { e.setInnerContent(SEO_TITLE); } })
    .on('meta[name="description"]', { element(e) { e.setAttribute("content", SEO_DESCRIPTION); } })
    .on('meta[name="keywords"]', { element(e) { e.setAttribute("content", SEO_TERMS.join(", ")); } })
    .on('meta[property="og:title"]', { element(e) { e.setAttribute("content", SEO_TITLE); } })
    .on('meta[property="og:description"]', { element(e) { e.setAttribute("content", SEO_DESCRIPTION); } })
    .on('meta[property="og:url"]', { element(e) { e.setAttribute("content", canonicalUrl); } })
    .on('meta[property="og:site_name"]', { element(e) { e.setAttribute("content", SEO_TERMS[3]); } })
    .on('link[rel="canonical"]', { element(e) { e.setAttribute("href", canonicalUrl); } })
    .on('meta[property^="og:image"], meta[name^="twitter:image"]', { element(e) { e.remove(); } })
    .on('meta[name="twitter:card"]', { element(e) { e.setAttribute("content", "summary"); } })
    .on('script[type="application/ld+json"]', { element(e) { e.remove(); } })
    .on("head", {
      element(e) {
        if (isSaveData) {
          e.append('<meta name="save-data" content="on">', { html: true });
        }
        e.append('<script type="application/ld+json">' + JSON.stringify(buildSeoSchema(origin)) + '</script>', { html: true });
      }
    })
    .transform(baseRes);
}

// ---------------- Multi-Shard TiDB Engine & Optional KV Fallback ----------------
const schemaReady = new WeakMap();
const migrationComplete = new WeakSet();
const bootstrappedEnvs = new WeakSet();
const resolvedTiDbShardsCache = new WeakMap();
const resolvedDriveAccountsCache = new WeakMap();
const MEMORY_KV = new Map();

function sanitizeTiDbHost(rawHost) {
  return String(rawHost || "").trim().toLowerCase().replace(/^https?:\/\//i, "").split("/")[0].split("?")[0].replace(/:\d+$/, "");
}

function isValidTiDbHost(rawHost) {
  const host = sanitizeTiDbHost(rawHost);
  if (!host || host.length > 253 || !host.includes(".")) return false;
  if (!/^[a-z0-9.-]+$/.test(host)) return false;
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost")) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
  if (host.includes(":")) return false;
  return true;
}

function isValidShardId(rawId) {
  return /^[a-z0-9][a-z0-9_-]{1,62}$/i.test(String(rawId || "").trim());
}

function parseTiDbConnectionUrl(rawUrl) {
  const str = String(rawUrl || "").trim();
  if (!str) return null;
  let normalized = str;
  if (/^mysqls?:\/\//i.test(str)) normalized = "http://" + str.replace(/^mysqls?:\/\//i, "");
  else if (/^tidb:\/\//i.test(str)) normalized = "http://" + str.replace(/^tidb:\/\//i, "");
  else return { error: "Connection String በmysql://user:pass@host:4000/db ቅርጸት መጀመር አለበት።" };
  try {
    const parsed = new URL(normalized);
    const host = sanitizeTiDbHost(parsed.hostname);
    const portNum = parsed.port ? Number(parsed.port) : 4000;
    const username = decodeURIComponent(parsed.username || "").trim();
    const password = decodeURIComponent(parsed.password || "");
    const database = decodeURIComponent(parsed.pathname || "").replace(/^\/+/, "").trim();
    if (!isValidTiDbHost(host)) {
      return { error: "በConnection String ውስጥ ያለው TiDB Hostname ትክክል አይደለም።" };
    }
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { error: "የTiDB Port ቁጥር ከ1 እስከ 65535 መሆን አለበት።" };
    }
    if (!username || !database) {
      return { error: "Connection String Username እና Database Name መያዝ አለበት።" };
    }
    return { host, port: portNum, username, password, database };
  } catch {
    return { error: "የConnection String ቅርጸት ትክክል አይደለም።" };
  }
}

function shardNumericOrder(item, fallbackIdx = 0) {
  const explicit = Number(item?.shardIndex ?? item?.shard_index);
  if (Number.isInteger(explicit) && explicit > 0) return explicit;
  const legacyMatch = String(item?.shardId || "").trim().match(/^org(\d{2})_s(\d+)$/i);
  if (legacyMatch) return (Number(legacyMatch[1]) - 1) * 5 + Number(legacyMatch[2]);
  const sMatch = String(item?.shardId || "").trim().match(/(\d+)$/);
  if (sMatch && Number(sMatch[1]) > 0) return Number(sMatch[1]);
  return fallbackIdx + 1;
}

function normalizeShardSlot(item, fallbackIdx = 0) {
  const connParsed = item?.connectionUrl ? parseTiDbConnectionUrl(item.connectionUrl) : null;
  const fromUrl = connParsed && !connParsed.error ? connParsed : {};

  let orgIndex = Number(item?.orgIndex);
  let starterIndex = Number(item?.starterIndex);
  const rawId = String(item?.shardId || "").trim().toLowerCase();
  const legacyMatch = rawId.match(/^org(\d{2})_s([1-5])$/i);
  if (legacyMatch) {
    if (!Number.isInteger(orgIndex) || orgIndex < 1) orgIndex = Number(legacyMatch[1]);
    if (!Number.isInteger(starterIndex) || starterIndex < 1) starterIndex = Number(legacyMatch[2]);
  }
  const shardIndex = shardNumericOrder(item, fallbackIdx);
  if (!Number.isInteger(orgIndex) || orgIndex < 1) orgIndex = Math.floor((shardIndex - 1) / 5) + 1;
  if (!Number.isInteger(starterIndex) || starterIndex < 1) starterIndex = ((shardIndex - 1) % 5) + 1;

  let shardId = "";
  if (rawId && isValidShardId(rawId)) {
    shardId = rawId;
  } else if (Number.isInteger(Number(item?.orgIndex)) && Number(item?.orgIndex) >= 1 && Number(item?.orgIndex) <= 99 && Number.isInteger(Number(item?.starterIndex)) && Number(item?.starterIndex) >= 1 && Number(item?.starterIndex) <= 5) {
    shardId = `org${String(Number(item.orgIndex)).padStart(2, "0")}_s${Number(item.starterIndex)}`;
  } else {
    shardId = `shard_${String(shardIndex).padStart(2, "0")}`;
  }

  const maxBytes = Number(item?.maxBytes) > 0 ? Number(item.maxBytes) : SHARD_SOFT_CAP_BYTES;
  const portNum = Number(item?.port || fromUrl.port || 4000);
  const port = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : 4000;
  return {
    shardId,
    shardIndex,
    label: String(item?.label || `TiDB Shard #${shardIndex}`).trim().slice(0, 128),
    orgEmailOrNote: String(item?.orgEmailOrNote || item?.org_email_or_note || "").trim().slice(0, 255),
    orgIndex,
    starterIndex,
    host: sanitizeTiDbHost(item?.host || fromUrl.host),
    port,
    username: String(item?.username || item?.user || fromUrl.username || "").trim(),
    password: String(item?.password || fromUrl.password || ""),
    database: String(item?.database || fromUrl.database || "").trim(),
    maxBytes,
    enabled: item?.enabled !== false,
    createdAt: item?.createdAt || item?.updatedAt || null,
    updatedAt: item?.updatedAt || null,
    updatedBy: item?.updatedBy || null
  };
}

function sortShards(list) {
  return list.slice().sort((a, b) => {
    const ia = Number(a.shardIndex || 999999);
    const ib = Number(b.shardIndex || 999999);
    if (ia !== ib) return ia - ib;
    return String(a.shardId || "").localeCompare(String(b.shardId || ""));
  });
}

function parseEnvTiDbShardsOptional(env) {
  const rawJson = String(env?.TIDB_SHARDS_JSON || "").trim();
  if (rawJson) {
    try {
      const list = JSON.parse(rawJson);
      if (Array.isArray(list) && list.length > 0) {
        const valid = list
          .map((item, idx) => ({ ...normalizeShardSlot(item, idx), source: "env" }))
          .filter((s) => s.host && s.username && s.password && s.database);
        if (valid.length > 0) return sortShards(valid);
      }
    } catch {}
  }
  const host = sanitizeTiDbHost(env?.TIDB_HOST);
  const username = String(env?.TIDB_USER || "").trim();
  const password = String(env?.TIDB_PASSWORD || "");
  const database = String(env?.TIDB_DATABASE || "").trim();
  if (!host || !username || !password || !database) return [];
  return [{ shardId: "org01_s1", shardIndex: 1, label: "TiDB Shard #1 (Primary)", orgEmailOrNote: "", orgIndex: 1, starterIndex: 1, host, port: 4000, username, password, database, maxBytes: SHARD_SOFT_CAP_BYTES, enabled: true, source: "env" }];
}

function getAllConfiguredTiDbShards(env) {
  const adminList = resolvedTiDbShardsCache.get(env) || [];
  const envList = parseEnvTiDbShardsOptional(env);
  const byId = new Map();
  for (const s of envList) byId.set(s.shardId, s);
  for (const s of adminList) byId.set(s.shardId, { ...s, source: "admin" });
  return sortShards([...byId.values()]);
}

function parseTiDbShardsOptional(env) {
  return getAllConfiguredTiDbShards(env).filter((s) => s.enabled !== false && s.host && s.username && s.password && s.database);
}

async function hydrateDynamicInfraCache(env, forceRefresh = false) {
  if (!env) return;
  if (forceRefresh || !resolvedTiDbShardsCache.has(env)) {
    const rawShards = parsePayload(await rawKvGet(env, "meta:tidb_shards"));
    const adminShards = Array.isArray(rawShards)
      ? sortShards(rawShards.map((item, idx) => ({ ...normalizeShardSlot(item, idx), source: "admin" })).filter((s) => s.host && s.username && s.password && s.database))
      : [];
    resolvedTiDbShardsCache.set(env, adminShards);
  }
  if (forceRefresh || !resolvedDriveAccountsCache.has(env)) {
    const rawDrives = parsePayload(await rawKvGet(env, "meta:drive_accounts"));
    const adminDrives = Array.isArray(rawDrives)
      ? rawDrives.filter((d) => d && String(d.driveId || "").trim() && String(d.scriptUrl || "").trim())
      : [];
    resolvedDriveAccountsCache.set(env, adminDrives);
  }
}

function invalidateInfraCache(env) {
  if (!env) return;
  resolvedTiDbShardsCache.delete(env);
  resolvedDriveAccountsCache.delete(env);
  schemaReady.delete(env);
  bootstrappedEnvs.delete(env);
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
  const shards = parseTiDbShards(env);
  return shards.find((s) => s.shardId === "org01_s1") || shards[0];
}

function getShardConfigById(env, shardId) {
  const shards = parseTiDbShards(env);
  return shards.find((s) => s.shardId === shardId) || getCatalogShardConfig(env);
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
  users: { table: "senbet_users", columns: ["id","username","role","department","assigned_grade","assigned_class_id","is_active","full_name","created_at","payload"], values: row => [String(row.id), row.username ?? null, row.role ?? null, row.department ?? null, row.assignedGrade ?? null, getUserClassId(row), isUserActive(row) ? 1 : 0, row.fullName ?? null, sqlDateTime(row.createdAt), JSON.stringify(row)] },
  resources: { table: "senbet_resources", columns: ["id","title","resource_type","target_grade","target_division","uploaded_by","group_id","part_index","part_label","part_filename","telegram_file_id","telegram_message_id","telegram_backed_up_at","telecloud_bucket","telecloud_object_key","telecloud_etag","telecloud_size_bytes","teledrive_file_id","provider_id","provider_edition","retention_policy","remote_channel_id","remote_msg_id","preview_msg_id","sha256_hash","backup_status","created_at","expires_at","payload"], values: row => [String(row.id), row.title ?? null, row.resourceType ?? null, row.targetGrade ?? null, row.targetDivision ?? null, row.uploadedBy == null ? null : String(row.uploadedBy), row.groupId ?? null, row.partIndex == null ? null : Number(row.partIndex), row.partLabel ?? null, row.partFilename ?? null, row.telegramFileId ?? null, row.telegramMessageId == null ? null : Number(row.telegramMessageId), sqlDateTime(row.telegramBackedUpAt), row.telecloudBucket ?? null, row.telecloudObjectKey ?? null, row.telecloudEtag ?? null, row.telecloudSizeBytes == null ? null : Number(row.telecloudSizeBytes), row.teledriveFileId ?? null, row.providerId ?? null, row.providerEdition ?? null, row.retentionPolicy ?? null, row.remoteChannelId ?? null, row.remoteMsgId == null ? null : Number(row.remoteMsgId), row.previewMsgId == null ? null : Number(row.previewMsgId), row.sha256Hash ?? null, row.backupStatus ?? null, sqlDateTime(row.createdAt), row.expiresAt == null ? null : Number(row.expiresAt), JSON.stringify(row)] },
  materials: { table: "senbet_materials", columns: ["id","department","title","file_type","uploaded_by","group_id","part_index","part_label","part_filename","telegram_file_id","telegram_message_id","telegram_backed_up_at","telecloud_bucket","telecloud_object_key","telecloud_etag","telecloud_size_bytes","teledrive_file_id","provider_id","provider_edition","retention_policy","remote_channel_id","remote_msg_id","preview_msg_id","sha256_hash","backup_status","created_at","expires_at","payload"], values: row => [String(row.id), row.department ?? null, row.title ?? null, row.fileType ?? null, row.uploadedBy == null ? null : String(row.uploadedBy), row.groupId ?? null, row.partIndex == null ? null : Number(row.partIndex), row.partLabel ?? null, row.partFilename ?? null, row.telegramFileId ?? null, row.telegramMessageId == null ? null : Number(row.telegramMessageId), sqlDateTime(row.telegramBackedUpAt), row.telecloudBucket ?? null, row.telecloudObjectKey ?? null, row.telecloudEtag ?? null, row.telecloudSizeBytes == null ? null : Number(row.telecloudSizeBytes), row.teledriveFileId ?? null, row.providerId ?? null, row.providerEdition ?? null, row.retentionPolicy ?? null, row.remoteChannelId ?? null, row.remoteMsgId == null ? null : Number(row.remoteMsgId), row.previewMsgId == null ? null : Number(row.previewMsgId), row.sha256Hash ?? null, row.backupStatus ?? null, sqlDateTime(row.createdAt), row.expiresAt == null ? null : Number(row.expiresAt), JSON.stringify(row)] },
  reports: { table: "senbet_reports", columns: ["id","department","submitted_by","status","title","telegram_file_id","telegram_message_id","telegram_backed_up_at","telecloud_bucket","telecloud_object_key","telecloud_etag","telecloud_size_bytes","teledrive_file_id","provider_id","provider_edition","retention_policy","remote_channel_id","remote_msg_id","preview_msg_id","sha256_hash","backup_status","created_at","expires_at","payload"], values: row => [String(row.id), row.department ?? null, row.submittedBy == null ? null : String(row.submittedBy), row.status ?? null, row.title ?? null, row.telegramFileId ?? null, row.telegramMessageId == null ? null : Number(row.telegramMessageId), sqlDateTime(row.telegramBackedUpAt), row.telecloudBucket ?? null, row.telecloudObjectKey ?? null, row.telecloudEtag ?? null, row.telecloudSizeBytes == null ? null : Number(row.telecloudSizeBytes), row.teledriveFileId ?? null, row.providerId ?? null, row.providerEdition ?? null, row.retentionPolicy ?? null, row.remoteChannelId ?? null, row.remoteMsgId == null ? null : Number(row.remoteMsgId), row.previewMsgId == null ? null : Number(row.previewMsgId), row.sha256Hash ?? null, row.backupStatus ?? null, sqlDateTime(row.createdAt), row.expiresAt == null ? null : Number(row.expiresAt), JSON.stringify(row)] }
};

const DDL = [
  "CREATE TABLE IF NOT EXISTS senbet_users (id VARCHAR(191) NOT NULL PRIMARY KEY, username VARCHAR(191) NULL, role VARCHAR(32) NULL, department VARCHAR(191) NULL, assigned_grade INT NULL, assigned_class_id VARCHAR(64) NULL, is_active TINYINT(1) NOT NULL DEFAULT 1, full_name VARCHAR(255) NULL, created_at DATETIME NULL, payload LONGTEXT NOT NULL, KEY idx_su_username (username), KEY idx_su_role_grade (role, assigned_grade), KEY idx_su_department (department)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_resources (id VARCHAR(191) NOT NULL PRIMARY KEY, title VARCHAR(255) NULL, resource_type VARCHAR(32) NULL, target_grade INT NULL, target_division VARCHAR(32) NULL, uploaded_by VARCHAR(191) NULL, group_id VARCHAR(80) NULL, part_index INT NULL, part_label VARCHAR(127) NULL, part_filename VARCHAR(255) NULL, telegram_file_id VARCHAR(191) NULL, telegram_message_id BIGINT NULL, telegram_backed_up_at DATETIME NULL, telecloud_bucket VARCHAR(128) NULL, telecloud_object_key VARCHAR(512) NULL, telecloud_etag VARCHAR(128) NULL, telecloud_size_bytes BIGINT NULL, teledrive_file_id VARCHAR(191) NULL, provider_id VARCHAR(32) NULL, provider_edition VARCHAR(32) NULL, retention_policy VARCHAR(32) NULL, remote_channel_id VARCHAR(128) NULL, remote_msg_id BIGINT NULL, preview_msg_id BIGINT NULL, sha256_hash VARCHAR(64) NULL, backup_status VARCHAR(32) NULL, created_at DATETIME NULL, expires_at BIGINT NULL, payload LONGTEXT NOT NULL, KEY idx_sr_grade_division (target_grade, target_division), KEY idx_sr_uploaded_by (uploaded_by), KEY idx_sr_group_id (group_id, part_index), KEY idx_sr_created_at (created_at), KEY idx_sr_expires_at (expires_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_materials (id VARCHAR(191) NOT NULL PRIMARY KEY, department VARCHAR(191) NULL, title VARCHAR(255) NULL, file_type VARCHAR(32) NULL, uploaded_by VARCHAR(191) NULL, group_id VARCHAR(80) NULL, part_index INT NULL, part_label VARCHAR(127) NULL, part_filename VARCHAR(255) NULL, telegram_file_id VARCHAR(191) NULL, telegram_message_id BIGINT NULL, telegram_backed_up_at DATETIME NULL, telecloud_bucket VARCHAR(128) NULL, telecloud_object_key VARCHAR(512) NULL, telecloud_etag VARCHAR(128) NULL, telecloud_size_bytes BIGINT NULL, teledrive_file_id VARCHAR(191) NULL, provider_id VARCHAR(32) NULL, provider_edition VARCHAR(32) NULL, retention_policy VARCHAR(32) NULL, remote_channel_id VARCHAR(128) NULL, remote_msg_id BIGINT NULL, preview_msg_id BIGINT NULL, sha256_hash VARCHAR(64) NULL, backup_status VARCHAR(32) NULL, created_at DATETIME NULL, expires_at BIGINT NULL, payload LONGTEXT NOT NULL, KEY idx_sm_department (department), KEY idx_sm_uploaded_by (uploaded_by), KEY idx_sm_group_id (group_id, part_index), KEY idx_sm_created_at (created_at), KEY idx_sm_expires_at (expires_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_reports (id VARCHAR(191) NOT NULL PRIMARY KEY, department VARCHAR(191) NULL, submitted_by VARCHAR(191) NULL, status VARCHAR(32) NULL, title VARCHAR(255) NULL, telegram_file_id VARCHAR(191) NULL, telegram_message_id BIGINT NULL, telegram_backed_up_at DATETIME NULL, telecloud_bucket VARCHAR(128) NULL, telecloud_object_key VARCHAR(512) NULL, telecloud_etag VARCHAR(128) NULL, telecloud_size_bytes BIGINT NULL, teledrive_file_id VARCHAR(191) NULL, provider_id VARCHAR(32) NULL, provider_edition VARCHAR(32) NULL, retention_policy VARCHAR(32) NULL, remote_channel_id VARCHAR(128) NULL, remote_msg_id BIGINT NULL, preview_msg_id BIGINT NULL, sha256_hash VARCHAR(64) NULL, backup_status VARCHAR(32) NULL, created_at DATETIME NULL, expires_at BIGINT NULL, payload LONGTEXT NOT NULL, KEY idx_sp_department_status (department, status), KEY idx_sp_submitted_by (submitted_by), KEY idx_sp_created_at (created_at), KEY idx_sp_expires_at (expires_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_records (table_name VARCHAR(64) NOT NULL, record_id VARCHAR(191) NOT NULL, created_at DATETIME NULL, payload LONGTEXT NOT NULL, PRIMARY KEY (table_name, record_id), KEY idx_srec_record_id (record_id), KEY idx_srec_created_at (created_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_kv (key_name VARCHAR(512) NOT NULL PRIMARY KEY, value LONGTEXT NULL, expires_at BIGINT NULL, KEY idx_skv_expires_at (expires_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_settings (setting_key VARCHAR(128) NOT NULL PRIMARY KEY, setting_value LONGTEXT NOT NULL, updated_by VARCHAR(255) NULL, updated_at DATETIME NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_migrations (migration_key VARCHAR(64) NOT NULL PRIMARY KEY, cursor_value LONGTEXT NULL, completed TINYINT NOT NULL DEFAULT 0, processed_count BIGINT NOT NULL DEFAULT 0, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_shard_registry (shard_id VARCHAR(64) NOT NULL PRIMARY KEY, shard_index INT NOT NULL DEFAULT 1, label VARCHAR(128) NULL, org_email_or_note VARCHAR(255) NULL, org_index INT NOT NULL DEFAULT 1, starter_index INT NOT NULL DEFAULT 1, port INT NOT NULL DEFAULT 4000, used_bytes BIGINT NOT NULL DEFAULT 0, max_bytes BIGINT NOT NULL DEFAULT 4831838208, status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE', last_checked_at DATETIME NULL, created_at DATETIME NULL, last_error TEXT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_entity_locator (entity_type VARCHAR(48) NOT NULL, entity_id VARCHAR(191) NOT NULL, shard_id VARCHAR(64) NOT NULL, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY (entity_type, entity_id), KEY idx_sel_shard (shard_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_drive_accounts (drive_id VARCHAR(64) NOT NULL PRIMARY KEY, account_index INT NOT NULL DEFAULT 1, label VARCHAR(64) NOT NULL, owner_email VARCHAR(255) NULL, folder_id VARCHAR(191) NULL, script_url TEXT NOT NULL, gas_secret_token VARCHAR(255) NULL, limit_bytes BIGINT NOT NULL DEFAULT 16106127360, usage_bytes BIGINT NOT NULL DEFAULT 0, available_bytes BIGINT NOT NULL DEFAULT 15843983360, pending_reserved_bytes BIGINT NOT NULL DEFAULT 0, pending_reserved_until BIGINT NOT NULL DEFAULT 0, mail_remaining_quota INT NOT NULL DEFAULT 100, status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE', last_checked_at DATETIME NULL, created_at DATETIME NULL, updated_at BIGINT NOT NULL DEFAULT 0) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_material_parts (parent_kind VARCHAR(24) NOT NULL, parent_id VARCHAR(80) NOT NULL, part_index INT NOT NULL, range_unit VARCHAR(24) NULL, range_start VARCHAR(64) NULL, range_end VARCHAR(64) NULL, part_label VARCHAR(127) NULL, part_filename VARCHAR(255) NULL, byte_length BIGINT NOT NULL DEFAULT 0, provider_id VARCHAR(32) NULL, part_ref_json LONGTEXT NULL, drive_id VARCHAR(64) NULL, drive_file_id VARCHAR(191) NULL, telegram_file_id VARCHAR(191) NULL, telecloud_bucket VARCHAR(128) NULL, telecloud_object_key VARCHAR(512) NULL, telecloud_etag VARCHAR(128) NULL, telecloud_size_bytes BIGINT NULL, storage_mode VARCHAR(24) NOT NULL DEFAULT 'dual', created_at DATETIME NULL, PRIMARY KEY (parent_kind, parent_id, part_index), KEY idx_smp_drive (drive_id, drive_file_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_password_reset_otps (id VARCHAR(64) NOT NULL PRIMARY KEY, user_id VARCHAR(191) NOT NULL, email VARCHAR(255) NOT NULL, otp_hash VARCHAR(64) NOT NULL, expires_at BIGINT NOT NULL, attempts INT NOT NULL DEFAULT 0, used_at BIGINT NULL, created_at BIGINT NOT NULL, KEY idx_spro_user (user_id), KEY idx_spro_expires (expires_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_finance_accounts (id VARCHAR(64) NOT NULL PRIMARY KEY, name VARCHAR(191) NOT NULL, account_type VARCHAR(32) NOT NULL DEFAULT 'cash', current_balance_cents BIGINT NOT NULL DEFAULT 0, is_active TINYINT NOT NULL DEFAULT 1, created_at DATETIME NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_finance_categories (id VARCHAR(64) NOT NULL PRIMARY KEY, name VARCHAR(191) NOT NULL, tx_type VARCHAR(16) NOT NULL, dept_id VARCHAR(64) NULL, created_at DATETIME NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_finance_transactions (id VARCHAR(64) NOT NULL PRIMARY KEY, tx_code VARCHAR(48) NULL, type VARCHAR(16) NOT NULL, category VARCHAR(64) NOT NULL, account_id VARCHAR(64) NULL, category_id VARCHAR(64) NULL, amount DECIMAL(14,2) NOT NULL, amount_cents BIGINT NOT NULL DEFAULT 0, description TEXT NULL, party_name VARCHAR(191) NULL, member_id VARCHAR(191) NULL, date_et VARCHAR(32) NULL, transaction_date DATE NOT NULL, status VARCHAR(16) NOT NULL DEFAULT 'approved', reversal_of_id VARCHAR(64) NULL, recorded_by VARCHAR(191) NOT NULL, approved_by VARCHAR(191) NULL, receipt_upload_id VARCHAR(80) NULL, receipt_file_name VARCHAR(255) NULL, receipt_mime_type VARCHAR(127) NULL, receipt_chunks LONGTEXT NULL, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, KEY idx_sft_date (transaction_date), KEY idx_sft_type (type), KEY idx_sft_category (category), KEY idx_sft_member (member_id), KEY idx_sft_date_type (transaction_date,type)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_google_drive_sync (upload_id VARCHAR(80) NOT NULL, chunk_index INT NOT NULL, file_name VARCHAR(255) NOT NULL, sync_status VARCHAR(16) NOT NULL DEFAULT 'pending', google_drive_file_id VARCHAR(191) NULL, error_message TEXT NULL, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY (upload_id,chunk_index), KEY idx_sgds_status_updated (sync_status,updated_at), KEY idx_sgds_file_id (google_drive_file_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_member_contributions (member_id VARCHAR(191) NOT NULL, contribution_month CHAR(7) NOT NULL, status VARCHAR(16) NOT NULL DEFAULT 'unpaid', amount DECIMAL(14,2) NOT NULL DEFAULT 0, expected_cents BIGINT NOT NULL DEFAULT 0, paid_cents BIGINT NOT NULL DEFAULT 0, transaction_id VARCHAR(64) NULL, recorded_by VARCHAR(191) NULL, paid_at DATE NULL, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY (member_id,contribution_month), KEY idx_smc_month_status (contribution_month,status), KEY idx_smc_member (member_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_audit_logs (id VARCHAR(64) NOT NULL PRIMARY KEY, actor_id VARCHAR(191) NULL, actor_name VARCHAR(255) NULL, actor_role VARCHAR(32) NULL, action VARCHAR(80) NOT NULL, entity_type VARCHAR(64) NULL, entity_id VARCHAR(191) NULL, details LONGTEXT NULL, trace_id VARCHAR(64) NULL, created_at DATETIME NOT NULL, KEY idx_sal_created (created_at), KEY idx_sal_action (action)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS senbet_system_health_logs (id VARCHAR(64) NOT NULL PRIMARY KEY, trace_id VARCHAR(64) NOT NULL, stage VARCHAR(48) NOT NULL, target_node VARCHAR(64) NOT NULL, message TEXT NOT NULL, details TEXT NULL, status_code INT NOT NULL DEFAULT 500, created_at BIGINT NOT NULL, KEY idx_sshl_created (created_at), KEY idx_sshl_stage (stage)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS messages (id VARCHAR(64) NOT NULL PRIMARY KEY, shard_id VARCHAR(64) NOT NULL, msg_kind VARCHAR(16) NOT NULL DEFAULT 'MESSAGE', target_mode VARCHAR(24) NOT NULL DEFAULT 'DIRECT_USERS', target_value VARCHAR(255) NULL, sender_id VARCHAR(64) NOT NULL, sender_role VARCHAR(32) NOT NULL, title VARCHAR(255) NOT NULL, body TEXT NOT NULL, attachment_material_id BIGINT NULL, attachment_json LONGTEXT NULL, sender_deleted_at DATETIME NULL, created_at DATETIME NOT NULL, INDEX idx_sender_created (sender_id, created_at DESC)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS message_recipients (id VARCHAR(64) NOT NULL PRIMARY KEY, message_id VARCHAR(64) NOT NULL, recipient_id VARCHAR(64) NOT NULL, recipient_role_snapshot VARCHAR(32) NOT NULL, delivery_status VARCHAR(20) NOT NULL DEFAULT 'UNREAD', read_at DATETIME NULL, acknowledged_at DATETIME NULL, recipient_deleted_at DATETIME NULL, created_at DATETIME NOT NULL, UNIQUE KEY uq_msg_recip (message_id, recipient_id), INDEX idx_recip_inbox (recipient_id, recipient_deleted_at, created_at DESC)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS recipient_inbox_index (recipient_id VARCHAR(64) NOT NULL, message_id VARCHAR(64) NOT NULL, message_shard_id VARCHAR(64) NOT NULL, msg_kind VARCHAR(16) NOT NULL DEFAULT 'MESSAGE', target_mode VARCHAR(24) NOT NULL DEFAULT 'DIRECT_USERS', target_value VARCHAR(255) NULL, sender_id VARCHAR(64) NOT NULL, is_unread TINYINT(1) NOT NULL DEFAULT 1, recipient_deleted_at DATETIME NULL, created_at DATETIME NOT NULL, PRIMARY KEY (recipient_id, message_id), INDEX idx_rii_inbox (recipient_id, recipient_deleted_at, created_at DESC)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS storage_providers (id VARCHAR(32) NOT NULL PRIMARY KEY, display_name VARCHAR(128) NOT NULL, is_enabled TINYINT(1) NOT NULL DEFAULT 1, is_default TINYINT(1) NOT NULL DEFAULT 0, priority_order INT NOT NULL DEFAULT 10, max_file_bytes BIGINT NOT NULL DEFAULT 73400320, retention_policy VARCHAR(32) NOT NULL DEFAULT 'TEMP_21_DAYS', endpoint_url VARCHAR(512) NULL, config_enc LONGTEXT NULL, updated_by VARCHAR(191) NULL, updated_at DATETIME NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS dept_storage_permissions (dept_id VARCHAR(64) NOT NULL, provider_id VARCHAR(32) NOT NULL, allowed TINYINT(1) NOT NULL DEFAULT 1, updated_at DATETIME NULL, PRIMARY KEY (dept_id, provider_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
  "CREATE TABLE IF NOT EXISTS user_sessions (id VARCHAR(64) NOT NULL PRIMARY KEY, user_id VARCHAR(191) NOT NULL, device_name VARCHAR(120) NOT NULL, device_type VARCHAR(20) NOT NULL, browser_name VARCHAR(60) NOT NULL, ip_address VARCHAR(45) NOT NULL, location VARCHAR(100) NOT NULL, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, last_active_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, revoked_at TIMESTAMP NULL, KEY idx_us_user_revoked (user_id, revoked_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
];

const SHARD_DDL = [DDL[0], DDL[1], DDL[2], DDL[3], DDL[4], DDL[20], DDL[21]];

const DRIVE_ACCOUNT_COLUMN_MIGRATIONS = [
  "account_index INT NOT NULL DEFAULT 1",
  "owner_email VARCHAR(255) NULL",
  "folder_id VARCHAR(191) NULL",
  "gas_secret_token VARCHAR(255) NULL",
  "last_checked_at DATETIME NULL",
  "created_at DATETIME NULL"
];

const SHARD_REGISTRY_COLUMN_MIGRATIONS = [
  "shard_index INT NOT NULL DEFAULT 1",
  "label VARCHAR(128) NULL",
  "org_email_or_note VARCHAR(255) NULL",
  "port INT NOT NULL DEFAULT 4000",
  "created_at DATETIME NULL"
];

const BACKUP_COLUMN_MIGRATIONS = [
  "telegram_file_id VARCHAR(191) NULL",
  "telegram_message_id BIGINT NULL",
  "telegram_backed_up_at DATETIME NULL",
  "telecloud_bucket VARCHAR(128) NULL",
  "telecloud_object_key VARCHAR(512) NULL",
  "telecloud_etag VARCHAR(128) NULL",
  "telecloud_size_bytes BIGINT NULL",
  "teledrive_file_id VARCHAR(191) NULL",
  "provider_id VARCHAR(32) NULL",
  "provider_edition VARCHAR(32) NULL",
  "retention_policy VARCHAR(32) NULL",
  "remote_channel_id VARCHAR(128) NULL",
  "remote_msg_id BIGINT NULL",
  "preview_msg_id BIGINT NULL",
  "sha256_hash VARCHAR(64) NULL",
  "backup_status VARCHAR(32) NULL"
];

async function initDataShardSchema(shardCfg) {
  for (const stmt of SHARD_DDL) {
    await execShardSql(shardCfg, stmt);
  }
  await execShardSql(shardCfg, "ALTER TABLE messages MODIFY COLUMN shard_id VARCHAR(64) NOT NULL").catch(() => {});
  await execShardSql(shardCfg, "ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachment_json LONGTEXT NULL").catch(() => {});
  for (const tbl of ["senbet_resources", "senbet_materials", "senbet_reports"]) {
    for (const colDef of BACKUP_COLUMN_MIGRATIONS) {
      await execShardSql(shardCfg, `ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS ${colDef}`).catch(() => {});
    }
  }
}

async function ensureSchema(env) {
  if (!hasTiDbConfig(env)) return;
  let ready = schemaReady.get(env);
  if (!ready) {
    ready = (async () => {
      for (const statement of DDL) await sql(env, statement);
      for (const colDef of DRIVE_ACCOUNT_COLUMN_MIGRATIONS) {
        await sql(env, `ALTER TABLE senbet_drive_accounts ADD COLUMN IF NOT EXISTS ${colDef}`).catch(() => {});
      }
      for (const colDef of SHARD_REGISTRY_COLUMN_MIGRATIONS) {
        await sql(env, `ALTER TABLE senbet_shard_registry ADD COLUMN IF NOT EXISTS ${colDef}`).catch(() => {});
      }
      for (const colDef of ["provider_id VARCHAR(32) NULL", "part_ref_json LONGTEXT NULL", "telecloud_bucket VARCHAR(128) NULL", "telecloud_object_key VARCHAR(512) NULL", "telecloud_etag VARCHAR(128) NULL", "telecloud_size_bytes BIGINT NULL"]) {
        await sql(env, `ALTER TABLE senbet_material_parts ADD COLUMN IF NOT EXISTS ${colDef}`).catch(() => {});
      }
      await sql(env, "ALTER TABLE senbet_drive_accounts MODIFY COLUMN drive_id VARCHAR(64) NOT NULL").catch(() => {});
      await sql(env, "ALTER TABLE senbet_material_parts MODIFY COLUMN drive_id VARCHAR(64) NULL").catch(() => {});
      await sql(env, "ALTER TABLE senbet_shard_registry MODIFY COLUMN shard_id VARCHAR(64) NOT NULL").catch(() => {});
      await sql(env, "ALTER TABLE senbet_entity_locator MODIFY COLUMN shard_id VARCHAR(64) NOT NULL").catch(() => {});
      await sql(env, "ALTER TABLE messages MODIFY COLUMN shard_id VARCHAR(64) NOT NULL").catch(() => {});
      await sql(env, "ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachment_json LONGTEXT NULL").catch(() => {});
      for (const colDef of ["assigned_class_id VARCHAR(64) NULL", "is_active TINYINT(1) NOT NULL DEFAULT 1"]) {
        await sql(env, `ALTER TABLE senbet_users ADD COLUMN IF NOT EXISTS ${colDef}`).catch(() => {});
      }
      await sql(env, "ALTER TABLE recipient_inbox_index MODIFY COLUMN message_shard_id VARCHAR(64) NOT NULL").catch(() => {});
      for (const seed of [
        ["DRIVE", "Google Drive (21-Day Temp)", 1, 1, 10, 73400320, "TEMP_21_DAYS"],
        ["TELEGRAM_BOT", "Telegram Bot Permanent Vault", 1, 0, 20, 20971520, "UNTIL_UPLOADER_DELETED"],
        ["TELECLOUD", "Ethio telecom TeleCloud S3", 0, 0, 30, 2147483648, "UNTIL_UPLOADER_DELETED"],
        ["TELEDRIVE", "TeleDrive (Permanent Uploader-Owned)", 0, 0, 40, 2147483648, "UNTIL_UPLOADER_DELETED"]
      ]) {
        await sql(env, "INSERT IGNORE INTO storage_providers (id, display_name, is_enabled, is_default, priority_order, max_file_bytes, retention_policy, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'system', ?)", [...seed, now()]).catch(() => {});
      }
      const shards = parseTiDbShards(env);
      const catalog = getCatalogShardConfig(env);
      for (const s of shards) {
        if (s.shardId !== catalog.shardId) {
          await initDataShardSchema(s).catch(() => {});
        } else {
          for (const tbl of ["senbet_resources", "senbet_materials", "senbet_reports"]) {
            for (const colDef of BACKUP_COLUMN_MIGRATIONS) {
              await execShardSql(s, `ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS ${colDef}`).catch(() => {});
            }
          }
        }
      }
      await sql(env, "INSERT IGNORE INTO senbet_migrations (migration_key, cursor_value, completed, processed_count) VALUES (?, NULL, 0, 0)", ["kv_to_tidb_v1"]);
      await sql(env, "INSERT IGNORE INTO senbet_migrations (migration_key, cursor_value, completed, processed_count) VALUES (?, NULL, 0, 0)", ["unified_messaging_v1"]);
      for (const s of shards) {
        await sql(env, "INSERT IGNORE INTO senbet_shard_registry (shard_id, shard_index, label, org_email_or_note, org_index, starter_index, port, used_bytes, max_bytes, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 'ACTIVE', ?)", [
          s.shardId, s.shardIndex || 1, s.label || s.shardId, s.orgEmailOrNote || null, s.orgIndex || 1, s.starterIndex || 1, s.port || 4000, s.maxBytes || SHARD_SOFT_CAP_BYTES, sqlDateTime(s.createdAt) || now()
        ]).catch(() => {});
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
    const regRows = await sql(env, "SELECT shard_id, used_bytes, max_bytes, status FROM senbet_shard_registry ORDER BY shard_index ASC, org_index ASC, starter_index ASC");
    const byId = new Map(regRows.map((r) => [String(r.shard_id), r]));
    for (const s of shards) {
      const r = byId.get(s.shardId);
      const maxCap = Number(r?.max_bytes || s.maxBytes || SHARD_SOFT_CAP_BYTES);
      if (!r || (r.status === "ACTIVE" && Number(r.used_bytes || 0) < maxCap)) {
        return s;
      }
    }
  } catch {}
  return getCatalogShardConfig(env);
}

async function locateEntityShardRecord(env, entityType, entityId) {
  const shards = parseTiDbShards(env);
  if (shards.length === 1) return { shard: shards[0], indexed: true };
  try {
    const rows = await sql(env, "SELECT shard_id FROM senbet_entity_locator WHERE entity_type = ? AND entity_id = ? LIMIT 1", [entityType, String(entityId)]);
    if (rows[0]?.shard_id) {
      return { shard: getShardConfigById(env, String(rows[0].shard_id)), indexed: true };
    }
  } catch {}
  return { shard: getCatalogShardConfig(env), indexed: false };
}

async function locateEntityShard(env, entityType, entityId) {
  return (await locateEntityShardRecord(env, entityType, entityId)).shard;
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
  const shards = parseTiDbShards(env);
  const catalog = getCatalogShardConfig(env);
  const targetShards = [catalog];
  if (shards.length > 1) {
    try {
      const locRows = await sql(env, "SELECT DISTINCT shard_id FROM senbet_entity_locator WHERE entity_type = ?", [table]);
      for (const loc of locRows) {
        const sid = String(loc?.shard_id || "");
        if (sid && !targetShards.some((s) => s.shardId === sid)) {
          const found = shards.find((s) => s.shardId === sid);
          if (found) targetShards.push(found);
        }
      }
    } catch {}
  }

  const mergedById = new Map();
  for (const shard of targetShards) {
    try {
      const result = config
        ? await execShardSql(shard, "SELECT payload FROM " + config.table)
        : await execShardSql(shard, "SELECT payload FROM senbet_records WHERE table_name = ?", [table]);
      for (const r of result) {
        const parsed = parsePayload(r.payload);
        if (parsed && parsed.id != null) mergedById.set(String(parsed.id), parsed);
      }
    } catch {}
  }
  if (await migrationDone(env) || !env?.SENBET_DB) return [...mergedById.values()];
  for (const r of await listKvTable(env, table)) if (!mergedById.has(String(r.id))) mergedById.set(String(r.id), r);
  return [...mergedById.values()];
}

async function get(env, table, id) {
  if (!hasTiDbConfig(env)) {
    return parsePayload(await rawKvGet(env, idKey(table, id)));
  }
  const config = CORE_TABLES[table];
  const { shard, indexed } = await locateEntityShardRecord(env, table, id);
  const catalog = getCatalogShardConfig(env);
  let row = null;
  try {
    const result = config
      ? await execShardSql(shard, "SELECT payload FROM " + config.table + " WHERE id = ? LIMIT 1", [String(id)])
      : await execShardSql(shard, "SELECT payload FROM senbet_records WHERE table_name = ? AND record_id = ? LIMIT 1", [table, String(id)]);
    row = result[0] ? parsePayload(result[0].payload) : null;
  } catch {}
  if (!row && indexed && shard.shardId !== catalog.shardId) {
    try {
      const fallbackRes = config
        ? await execShardSql(catalog, "SELECT payload FROM " + config.table + " WHERE id = ? LIMIT 1", [String(id)])
        : await execShardSql(catalog, "SELECT payload FROM senbet_records WHERE table_name = ? AND record_id = ? LIMIT 1", [table, String(id)]);
      row = fallbackRes[0] ? parsePayload(fallbackRes[0].payload) : null;
    } catch {}
  }
  if (row || await migrationDone(env) || !env?.SENBET_DB) return row;
  return parsePayload(await env.SENBET_DB.get(idKey(table, id)));
}

async function put(env, table, row) {
  if (!hasTiDbConfig(env)) {
    await rawKvPut(env, idKey(table, row.id), JSON.stringify(row));
    return row;
  }
  const config = CORE_TABLES[table];
  const catalog = getCatalogShardConfig(env);
  let targetShard = catalog;
  let existingShardId = null;
  if (parseTiDbShards(env).length > 1) {
    try {
      const locRows = await sql(env, "SELECT shard_id FROM senbet_entity_locator WHERE entity_type = ? AND entity_id = ? LIMIT 1", [table, String(row.id)]);
      if (locRows[0]?.shard_id) existingShardId = String(locRows[0].shard_id);
    } catch {}
    if (existingShardId) {
      targetShard = getShardConfigById(env, existingShardId);
    } else if (table === "sessions") {
      targetShard = catalog;
    } else {
      targetShard = await selectActiveShardForInsert(env);
    }
  }

  const writeToShard = async (shardCfg) => {
    if (config) {
      const values = config.values(row);
      const placeholders = "(" + config.columns.map(() => "?").join(",") + ")";
      const updates = config.columns.slice(1).map((c) => c + "=VALUES(" + c + ")").join(",");
      await execShardSql(shardCfg, "INSERT INTO " + config.table + " (" + config.columns.join(",") + ") VALUES " + placeholders + " ON DUPLICATE KEY UPDATE " + updates, values);
    } else {
      await execShardSql(shardCfg, "INSERT INTO senbet_records (table_name,record_id,created_at,payload) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE created_at=VALUES(created_at), payload=VALUES(payload)", [table, String(row.id), sqlDateTime(row.createdAt), JSON.stringify(row)]);
    }
  };

  try {
    await writeToShard(targetShard);
  } catch (writeErr) {
    if (targetShard.shardId !== catalog.shardId) {
      targetShard = catalog;
      await writeToShard(catalog);
    } else {
      throw writeErr;
    }
  }

  try {
    await sql(env, "INSERT INTO senbet_entity_locator (entity_type,entity_id,shard_id) VALUES (?,?,?) ON DUPLICATE KEY UPDATE shard_id=VALUES(shard_id)", [table, String(row.id), targetShard.shardId]);
  } catch {}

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
  const catalog = getCatalogShardConfig(env);
  const targets = shard.shardId === catalog.shardId ? [catalog] : [shard, catalog];
  for (const target of targets) {
    try {
      if (config) {
        await execShardSql(target, "DELETE FROM " + config.table + " WHERE id = ?", [String(id)]);
      } else {
        await execShardSql(target, "DELETE FROM senbet_records WHERE table_name = ? AND record_id = ?", [table, String(id)]);
      }
    } catch {}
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

async function kvListKeysByPrefix(env, prefix) {
  const keys = new Set();
  if (hasTiDbConfig(env)) {
    const escaped = String(prefix || "").replace(/[\\%_]/g, "\\$&");
    const rows = await sql(
      env,
      "SELECT key_name FROM senbet_kv WHERE key_name LIKE ? AND (expires_at IS NULL OR expires_at > ?)",
      [`${escaped}%`, Date.now()]
    );
    for (const r of rows) {
      if (r?.key_name) keys.add(String(r.key_name));
    }
    if (!(await migrationDone(env)) && env?.SENBET_DB) {
      let cursor = undefined;
      for (let page = 0; page < 5; page++) {
        const listed = await env.SENBET_DB.list({ prefix, ...(cursor ? { cursor } : {}) });
        for (const k of listed?.keys || []) {
          if (k?.name) keys.add(String(k.name));
        }
        if (listed?.list_complete || !listed?.cursor) break;
        cursor = listed.cursor;
      }
    }
    return [...keys];
  }
  if (env?.SENBET_DB) {
    let cursor = undefined;
    for (let page = 0; page < 5; page++) {
      const listed = await env.SENBET_DB.list({ prefix, ...(cursor ? { cursor } : {}) });
      for (const k of listed?.keys || []) {
        if (k?.name) keys.add(String(k.name));
      }
      if (listed?.list_complete || !listed?.cursor) break;
      cursor = listed.cursor;
    }
    return [...keys];
  }
  const nowMs = Date.now();
  for (const [k, entry] of MEMORY_KV.entries()) {
    if (!k.startsWith(prefix)) continue;
    if (entry?.expiresAt && entry.expiresAt <= nowMs) {
      MEMORY_KV.delete(k);
      continue;
    }
    keys.add(k);
  }
  return [...keys];
}

const MEMORY_BLOB_KV = new Map();
const KV_TEXT_SLICE_BYTES = 1024 * 1024; // 1 MiB raw -> ~1.33 MiB base64

async function kvPutChunkBytes(env, key, bytes, options = {}) {
  const ttl = Number(options.expirationTtl || 0);
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (env?.SENBET_DB) {
    const ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
    if (ttl > 0) await env.SENBET_DB.put(key, ab, { expirationTtl: ttl });
    else await env.SENBET_DB.put(key, ab);
    return;
  }
  if (!hasTiDbConfig(env)) {
    MEMORY_BLOB_KV.set(key, { bytes: u8, expiresAt: ttl > 0 ? Date.now() + ttl * 1000 : null });
    return;
  }
  const partCount = Math.max(1, Math.ceil(u8.byteLength / KV_TEXT_SLICE_BYTES));
  for (let i = 0; i < partCount; i++) {
    const slice = u8.subarray(i * KV_TEXT_SLICE_BYTES, Math.min(u8.byteLength, (i + 1) * KV_TEXT_SLICE_BYTES));
    await kvPut(env, `${key}:p:${i}`, base64FromBytes(slice), options);
  }
  await kvPut(env, `${key}:meta`, JSON.stringify({ parts: partCount, totalBytes: u8.byteLength }), options);
}

async function kvGetChunkBytes(env, key) {
  if (env?.SENBET_DB) {
    const ab = await env.SENBET_DB.get(key, "arrayBuffer");
    return ab ? new Uint8Array(ab) : null;
  }
  if (!hasTiDbConfig(env)) {
    const entry = MEMORY_BLOB_KV.get(key);
    if (!entry) return null;
    if (entry.expiresAt && entry.expiresAt <= Date.now()) {
      MEMORY_BLOB_KV.delete(key);
      return null;
    }
    return entry.bytes;
  }
  const meta = parsePayload(await kvGet(env, `${key}:meta`));
  if (!meta || !Number.isInteger(meta.parts) || meta.parts <= 0) return null;
  const parts = [];
  let total = 0;
  for (let i = 0; i < meta.parts; i++) {
    const b64 = await kvGet(env, `${key}:p:${i}`);
    if (!b64) return null;
    const chunk = bytesFromBase64(b64);
    parts.push(chunk);
    total += chunk.byteLength;
  }
  const combined = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { combined.set(p, off); off += p.byteLength; }
  return combined;
}

async function kvDeleteChunkBytes(env, key) {
  if (!key) return;
  if (env?.SENBET_DB) {
    await env.SENBET_DB.delete(key).catch(() => {});
    return;
  }
  if (!hasTiDbConfig(env)) {
    MEMORY_BLOB_KV.delete(key);
    return;
  }
  const meta = parsePayload(await kvGet(env, `${key}:meta`));
  if (meta && Number.isInteger(meta.parts)) {
    for (let i = 0; i < meta.parts; i++) {
      await kvDelete(env, `${key}:p:${i}`).catch(() => {});
    }
  }
  await kvDelete(env, `${key}:meta`).catch(() => {});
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

function driveNumericSuffix(driveId) {
  const m = String(driveId || "").match(/(\d+)$/);
  return m ? Number(m[1]) : 999999;
}

function isValidDriveId(driveId) {
  return /^[A-Z0-9_-]{2,32}$/.test(String(driveId || "").trim().toUpperCase());
}

function sortDriveConfigs(list) {
  return list.slice().sort((a, b) => {
    const ia = Number.isFinite(Number(a.accountIndex)) && Number(a.accountIndex) > 0 ? Number(a.accountIndex) : 999999;
    const ib = Number.isFinite(Number(b.accountIndex)) && Number(b.accountIndex) > 0 ? Number(b.accountIndex) : 999999;
    if (ia !== ib) return ia - ib;
    const na = driveNumericSuffix(a.driveId);
    const nb = driveNumericSuffix(b.driveId);
    if (na !== nb) return na - nb;
    return String(a.driveId || "").localeCompare(String(b.driveId || ""));
  });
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
            driveId: String(d.driveId || `D${i + 1}`).toUpperCase(),
            accountIndex: Number(d.accountIndex || i + 1),
            label: String(d.label || `Drive #${i + 1} (${d.driveId || "D" + (i + 1)})`),
            ownerEmail: String(d.ownerEmail || "").trim(),
            scriptUrl: String(d.scriptUrl || d.url || "").trim(),
            folderId: String(d.folderId || "").trim(),
            hmacSecret: String(d.hmacSecret || d.gasSecretToken || defaultSecret || "").trim(),
            enabled: d.enabled !== false,
            source: "env"
          }))
          .filter((d) => d.scriptUrl);
        if (parsed.length > 0) return sortDriveConfigs(parsed);
      }
    } catch {}
  }
  const single = String(env?.GOOGLE_DRIVE_SCRIPT_URL || "").trim();
  if (!single) return [];
  return [{ driveId: "D1", accountIndex: 1, label: "Drive #1 (Primary)", ownerEmail: "", scriptUrl: single, folderId: "", hmacSecret: defaultSecret, enabled: true, source: "env" }];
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

async function getAllDriveAccountEntries(env) {
  const [tgCfg, otpCfg] = await Promise.all([
    getTelegramConfig(env).catch(() => null),
    getOtpEmailConfig(env).catch(() => null)
  ]);
  const defaultHmac = String(otpCfg?.gasHmacSecret || env?.GAS_HMAC_SECRET || "").trim();
  const envConfigs = parseDriveConfigs(env, defaultHmac);
  let adminDrives = resolvedDriveAccountsCache.get(env);
  if (!Array.isArray(adminDrives)) {
    const fromKv = parsePayload(await rawKvGet(env, "meta:drive_accounts"));
    adminDrives = Array.isArray(fromKv) ? fromKv : [];
    resolvedDriveAccountsCache.set(env, adminDrives);
  }
  const byId = new Map();
  for (const c of envConfigs) {
    byId.set(c.driveId, c);
  }
  for (let i = 0; i < adminDrives.length; i++) {
    const d = adminDrives[i];
    const driveId = String(d.driveId || "").trim().toUpperCase();
    const scriptUrl = String(d.scriptUrl || "").trim();
    if (!driveId || !isValidDriveScriptUrl(scriptUrl)) continue;
    const ownSecret = String(d.hmacSecret || d.gasSecretToken || "").trim();
    const accountIndex = Number(d.accountIndex || driveNumericSuffix(driveId) || i + 1);
    byId.set(driveId, {
      driveId,
      accountIndex: Number.isFinite(accountIndex) && accountIndex > 0 ? accountIndex : i + 1,
      label: String(d.label || `Drive #${driveId.replace(/^D/, "")}`).trim(),
      ownerEmail: String(d.ownerEmail || "").trim(),
      scriptUrl,
      folderId: String(d.folderId || "").trim(),
      hmacSecret: ownSecret || defaultHmac,
      hasOwnHmacSecret: Boolean(ownSecret),
      enabled: d.enabled !== false,
      source: "admin",
      lastCheckedAt: d.lastCheckedAt || null,
      createdAt: d.createdAt || d.updatedAt || null,
      updatedAt: d.updatedAt || null,
      updatedBy: d.updatedBy || null
    });
  }
  if (tgCfg && tgCfg.driveScriptUrl && isValidDriveScriptUrl(tgCfg.driveScriptUrl)) {
    const existingD1 = byId.get("D1");
    if (!existingD1 || existingD1.source !== "admin" || tgCfg.driveScriptSource === "admin") {
      byId.set("D1", {
        driveId: "D1",
        accountIndex: existingD1?.accountIndex || 1,
        label: existingD1?.label || "Drive #1 (Primary)",
        ownerEmail: existingD1?.ownerEmail || "",
        scriptUrl: tgCfg.driveScriptUrl,
        folderId: existingD1?.folderId || tgCfg.folderId || "",
        hmacSecret: existingD1?.hmacSecret || defaultHmac,
        hasOwnHmacSecret: Boolean(existingD1?.hasOwnHmacSecret),
        enabled: existingD1 ? existingD1.enabled !== false : true,
        source: tgCfg.driveScriptSource === "admin" ? "admin" : "env",
        lastCheckedAt: existingD1?.lastCheckedAt || null,
        createdAt: existingD1?.createdAt || tgCfg.updatedAt || null,
        updatedAt: existingD1?.updatedAt || tgCfg.updatedAt || null,
        updatedBy: existingD1?.updatedBy || tgCfg.updatedBy || null
      });
    }
  }
  return sortDriveConfigs([...byId.values()]);
}

async function resolveDriveConfigs(env) {
  const allEntries = await getAllDriveAccountEntries(env);
  return allEntries.filter((d) => d.enabled !== false && isValidDriveScriptUrl(d.scriptUrl));
}

async function getDriveQuotaMap(env) {
  const fromKv = parsePayload(await rawKvGet(env, "meta:drive_quotas")) || {};
  const map = { ...fromKv };
  if (hasTiDbConfig(env)) {
    try {
      const rows = await sql(env, "SELECT * FROM senbet_drive_accounts");
      for (const r of rows) {
        const id = String(r.drive_id || "");
        if (!id) continue;
        map[id] = {
          driveId: id,
          accountIndex: Number(r.account_index || map[id]?.accountIndex || 1),
          ownerEmail: String(r.owner_email || map[id]?.ownerEmail || ""),
          limitBytes: Number(r.limit_bytes || 16106127360),
          usageBytes: Number(r.usage_bytes || 0),
          availableBytes: Number(r.available_bytes ?? 15843983360),
          pendingReservedBytes: Number(r.pending_reserved_bytes || 0),
          pendingReservedUntil: Number(r.pending_reserved_until || 0),
          mailRemainingQuota: Number(r.mail_remaining_quota ?? 100),
          status: String(r.status || "ACTIVE"),
          lastCheckedAt: r.last_checked_at ? String(r.last_checked_at) : (map[id]?.lastCheckedAt || null),
          updatedAt: Number(r.updated_at || 0),
          error: map[id]?.error || null
        };
      }
    } catch {}
  }
  return map;
}

async function saveDriveQuotaRecord(env, driveId, quotaPatch) {
  const existingMap = parsePayload(await rawKvGet(env, "meta:drive_quotas")) || {};
  const current = existingMap[driveId] || {
    driveId,
    limitBytes: 16106127360,
    usageBytes: 0,
    availableBytes: 15843983360,
    pendingReservedBytes: 0,
    pendingReservedUntil: 0,
    mailRemainingQuota: 100,
    status: "ACTIVE",
    lastCheckedAt: null,
    updatedAt: 0,
    error: null
  };
  const checkedAt = quotaPatch.lastCheckedAt !== undefined ? quotaPatch.lastCheckedAt : now();
  const next = { ...current, ...quotaPatch, driveId, lastCheckedAt: checkedAt, updatedAt: Date.now() };
  existingMap[driveId] = next;
  await rawKvPut(env, "meta:drive_quotas", JSON.stringify(existingMap));
  if (hasTiDbConfig(env)) {
    await sql(
      env,
      "UPDATE senbet_drive_accounts SET limit_bytes=?, usage_bytes=?, available_bytes=?, pending_reserved_bytes=?, pending_reserved_until=?, mail_remaining_quota=?, status=?, last_checked_at=?, updated_at=? WHERE drive_id=?",
      [
        Number(next.limitBytes),
        Number(next.usageBytes),
        Number(next.availableBytes),
        Number(next.pendingReservedBytes || 0),
        Number(next.pendingReservedUntil || 0),
        Number(next.mailRemainingQuota ?? 100),
        String(next.status || "ACTIVE"),
        sqlDateTime(checkedAt) || now(),
        Number(next.updatedAt || Date.now()),
        driveId
      ]
    ).catch(() => {});
  }
  return next;
}

async function reserveDriveBytes(env, driveId, bytes) {
  const addBytes = Math.max(0, Number(bytes || 0));
  if (!addBytes) return;
  const map = await getDriveQuotaMap(env);
  const cur = map[driveId] || {
    limitBytes: 16106127360,
    usageBytes: 0,
    availableBytes: 15843983360,
    pendingReservedBytes: 0,
    pendingReservedUntil: 0,
    mailRemainingQuota: 100,
    status: "ACTIVE"
  };
  const nowMs = Date.now();
  const activeReserved = cur.pendingReservedUntil > nowMs ? Number(cur.pendingReservedBytes || 0) : 0;
  await saveDriveQuotaRecord(env, driveId, {
    ...cur,
    pendingReservedBytes: activeReserved + addBytes,
    pendingReservedUntil: nowMs + RESERVATION_LOCK_MS
  });
}

async function syncDriveAccountsRegistry(env) {
  if (!hasTiDbConfig(env)) return;
  const entries = await getAllDriveAccountEntries(env);
  for (const cfg of entries) {
    await sql(
      env,
      "INSERT INTO senbet_drive_accounts (drive_id, account_index, label, owner_email, folder_id, script_url, gas_secret_token, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE account_index=VALUES(account_index), label=VALUES(label), owner_email=VALUES(owner_email), folder_id=VALUES(folder_id), script_url=VALUES(script_url), gas_secret_token=VALUES(gas_secret_token)",
      [
        cfg.driveId,
        Number(cfg.accountIndex || 1),
        cfg.label,
        cfg.ownerEmail || null,
        cfg.folderId || null,
        cfg.scriptUrl,
        cfg.hasOwnHmacSecret ? maskSecret(cfg.hmacSecret) : null,
        cfg.enabled === false ? "DISABLED" : "ACTIVE",
        sqlDateTime(cfg.createdAt) || now()
      ]
    ).catch(() => {});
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
  return { ...payload, token: secret, ts, nonce, sig };
}

async function fetchGoogleAppsScript(url, init = {}) {
  return fetch(url, { ...init, redirect: "follow" });
}

async function callDriveScript(env, driveCfg, payload) {
  let secret = String(driveCfg?.hmacSecret || driveCfg?.gasSecretToken || "").trim();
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
  const data = await callDriveScript(env, driveCfg, {
    action: "quota",
    ...(driveCfg.folderId ? { folderId: driveCfg.folderId } : {})
  });
  if (!data.ok && data.error) throw new Error(data.error);
  const limitBytes = Number(data.limitBytes || 16106127360);
  const usageBytes = Number(data.usageBytes || 0);
  const availableBytes = Number(data.availableBytes ?? Math.max(0, limitBytes - usageBytes - 262144000));
  const mailRemaining = Number(data.mailRemainingQuota ?? 100);
  const status = availableBytes < 100 * 1024 * 1024 ? "LOW_SPACE" : "ACTIVE";
  const checkedAt = now();
  if (hasTiDbConfig(env)) {
    await sql(
      env,
      "INSERT INTO senbet_drive_accounts (drive_id, account_index, label, owner_email, folder_id, script_url, status, last_checked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE account_index=VALUES(account_index), label=VALUES(label), owner_email=VALUES(owner_email), folder_id=VALUES(folder_id), script_url=VALUES(script_url), last_checked_at=VALUES(last_checked_at)",
      [
        driveCfg.driveId,
        Number(driveCfg.accountIndex || 1),
        driveCfg.label,
        driveCfg.ownerEmail || null,
        driveCfg.folderId || null,
        driveCfg.scriptUrl,
        status,
        checkedAt,
        sqlDateTime(driveCfg.createdAt) || checkedAt
      ]
    ).catch(() => {});
  }
  await saveDriveQuotaRecord(env, driveCfg.driveId, {
    limitBytes,
    usageBytes,
    availableBytes,
    pendingReservedBytes: 0,
    pendingReservedUntil: 0,
    mailRemainingQuota: mailRemaining,
    status,
    lastCheckedAt: checkedAt,
    error: null
  });
  return { driveId: driveCfg.driveId, limitBytes, usageBytes, availableBytes, mailRemainingQuota: mailRemaining, status, lastCheckedAt: checkedAt };
}

// Smart First-Fit + Gap Backfill + Group Affinity using cached quota telemetry (zero extra HTTP probes inside uploads).
async function selectDriveForUpload(env, fileSize, preferredDriveId = null, excludeDriveIds = []) {
  const configs = await resolveDriveConfigs(env);
  if (!configs.length) return { error: "የGoogle Drive ማገናኛ አልተዋቀረም።", status: 503 };
  const excluded = new Set(Array.isArray(excludeDriveIds) ? excludeDriveIds : []);
  const eligible = configs.filter((c) => !excluded.has(c.driveId));
  if (!eligible.length) return { error: "ሁሉም የGoogle Drive አካውንቶች ቦታ የላቸውም ወይም አልተሳኩም።", status: 503 };

  const quotaMap = await getDriveQuotaMap(env);
  const nowMs = Date.now();
  const effectiveFree = (cfg) => {
    const q = quotaMap[cfg.driveId];
    if (!q) return 15843983360;
    const reserved = q.pendingReservedUntil > nowMs ? Number(q.pendingReservedBytes || 0) : 0;
    return Math.max(0, Number(q.availableBytes || 0) - reserved);
  };

  if (preferredDriveId) {
    const pref = eligible.find((c) => c.driveId === String(preferredDriveId).toUpperCase());
    if (pref) {
      const q = quotaMap[pref.driveId];
      if (q?.status !== "ERROR" && effectiveFree(pref) >= Number(fileSize || 0)) {
        await reserveDriveBytes(env, pref.driveId, fileSize);
        return { drive: pref };
      }
    }
  }

  for (const cfg of eligible) {
    const q = quotaMap[cfg.driveId];
    if (q?.status === "ERROR") continue;
    if (effectiveFree(cfg) >= Number(fileSize || 0)) {
      await reserveDriveBytes(env, cfg.driveId, fileSize);
      return { drive: cfg };
    }
  }

  const fallback = eligible[0];
  await reserveDriveBytes(env, fallback.driveId, fileSize);
  return { drive: fallback };
}

async function getDriveConfigForId(env, driveId) {
  const configs = await getAllDriveAccountEntries(env);
  if (!configs.length) return null;
  const normalized = driveId ? String(driveId).toUpperCase() : "";
  return configs.find((c) => c.driveId === normalized) || configs[0];
}

// ---------------- Auth, Security, Hashing & Permissions ----------------
const sortNewest = (a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")) || Number(b.id) - Number(a.id);
const sortName = (a, b) => String(a.fullName || "").localeCompare(String(b.fullName || ""));
const sanitizeDelegatedPermissions = (raw) => {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const key = String(item || "").trim();
    if (DELEGATED_PERMS_SET.has(key) && !out.includes(key)) out.push(key);
  }
  return out;
};

const computeEffectiveDelegatedPermissions = (user, usersList = null) => {
  if (!user) return [];
  if (ADMIN_STAFF_ROLES.includes(user.role)) return [...DELEGATED_PERMISSION_KEYS];
  if (user.role !== "dept_head" && user.role !== "dept_member") return [];
  const own = sanitizeDelegatedPermissions(user.delegatedPermissions);
  if (user.role === "dept_head") return own;
  if (!Array.isArray(usersList) || !user.department) return own;
  const headAllowed = new Set();
  for (const h of usersList) {
    if (h.role === "dept_head" && h.status !== "DISABLED" && h.department === user.department) {
      for (const p of sanitizeDelegatedPermissions(h.delegatedPermissions)) headAllowed.add(p);
    }
  }
  return own.filter((p) => headAllowed.has(p));
};

async function reconcileDeptMemberPermissions(env, deptId, usersList) {
  if (!deptId || !Array.isArray(usersList)) return;
  const headAllowed = new Set();
  for (const h of usersList) {
    if (h.role === "dept_head" && h.status !== "DISABLED" && h.department === deptId) {
      for (const p of sanitizeDelegatedPermissions(h.delegatedPermissions)) headAllowed.add(p);
    }
  }
  for (const m of usersList) {
    if (m.role !== "dept_member" || m.department !== deptId) continue;
    const cur = sanitizeDelegatedPermissions(m.delegatedPermissions);
    const next = cur.filter((p) => headAllowed.has(p));
    if (next.length !== cur.length) {
      m.delegatedPermissions = next;
      await put(env, "users", m);
    }
  }
}

const SAFE_PROFILE_IMAGE_RE = /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/;
const MAX_PROFILE_IMAGE_CHARS = 21 * 1024 * 1024;
const sanitizeProfileImage = (value) => {
  if (value === null || value === "") return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false, error: "የመገለጫ ምስል ቅርጸት ትክክል አይደለም።" };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  if (trimmed.length > MAX_PROFILE_IMAGE_CHARS) {
    return { ok: false, error: "የመገለጫ ምስሉ መጠን ከተፈቀደው ገደብ (15 MB) በልጧል። እባክዎ አነስ ያለ ምስል ይምረጡ።" };
  }
  if (!SAFE_PROFILE_IMAGE_RE.test(trimmed)) {
    return { ok: false, error: "የሚፈቀዱ የመገለጫ ምስል አይነቶች WebP፣ JPEG እና PNG ብቻ ናቸው።" };
  }
  return { ok: true, value: trimmed };
};

const safeUser = (u, presenceMap = null, usersList = null) => {
  if (!u) return null;
  const { password, passwordHash, passwordSalt, ...rest } = u;
  const delegatedPermissions = (u.role === "dept_head" || u.role === "dept_member")
    ? (usersList ? computeEffectiveDelegatedPermissions(u, usersList) : sanitizeDelegatedPermissions(u.delegatedPermissions))
    : [];
  const profileImage = (typeof rest.profileImage === "string" && rest.profileImage.length <= MAX_PROFILE_IMAGE_CHARS && SAFE_PROFILE_IMAGE_RE.test(rest.profileImage))
    ? rest.profileImage
    : null;
  const active = rest.is_active !== false && (rest.status || "ACTIVE") !== "DISABLED";
  const normalizedDept = isAdminRole(rest.role)
    ? "all"
    : isTeacherRole(rest.role)
    ? normalizeRbacDepartment(rest.department, rest.role)
    : (rest.department || null);
  const classId = getUserClassId(rest);
  return {
    ...rest,
    email: rest.email || null,
    status: active ? (rest.status || "ACTIVE") : "DISABLED",
    is_active: active,
    department: normalizedDept,
    assigned_class_id: classId,
    member_admin_attendance_access: Boolean(rest.member_admin_attendance_access),
    mustChangePassword: Boolean(rest.mustChangePassword),
    tokenVersion: Number(rest.tokenVersion || 1),
    subDeptId: rest.subDeptId || null,
    delegatedPermissions,
    profileImage,
    sessionExpireDays: [30, 90, 180].includes(Number(rest.sessionExpireDays)) ? Number(rest.sessionExpireDays) : 90,
    lastSeenAt: presenceMap?.[String(u.id)] || rest.lastSeenAt || null
  };
};

async function getPresenceMap(env) {
  return parsePayload(await kvGet(env, "meta:user_presence")) || {};
}

async function touchUserPresence(env, user, force = false) {
  if (!user || user.id == null) return {};
  const uid = String(user.id);
  const map = await getPresenceMap(env);
  const prevRaw = map[uid] || user.lastSeenAt || null;
  const prevMs = prevRaw ? new Date(prevRaw).getTime() : 0;
  const nowMs = Date.now();
  if (!force && Number.isFinite(prevMs) && nowMs - prevMs < 60_000) {
    return map;
  }
  const nowIso = new Date(nowMs).toISOString();
  map[uid] = nowIso;
  await kvPut(env, "meta:user_presence", JSON.stringify(map)).catch(() => {});
  const userLastMs = user.lastSeenAt ? new Date(user.lastSeenAt).getTime() : 0;
  if (force || !Number.isFinite(userLastMs) || nowMs - userLastMs >= 15 * 60_000) {
    user.lastSeenAt = nowIso;
    await put(env, "users", user).catch(() => {});
  }
  return map;
}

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

const SESSION_EXPIRE_OPTIONS = [30, 90, 180];
const DEFAULT_SESSION_EXPIRE_DAYS = 90;
const SESSION_LAST_ACTIVE_THROTTLE_MS = 5 * 60 * 1000;

function sanitizeSessionExpireDays(val) {
  const n = Number(val);
  return SESSION_EXPIRE_OPTIONS.includes(n) ? n : DEFAULT_SESSION_EXPIRE_DAYS;
}

function parseClientDeviceMeta(req) {
  const ua = String(req?.headers?.get?.("user-agent") || "").slice(0, 512);
  let deviceType = "desktop";
  if (/iPad|Tablet|PlayBook|Silk|(Android(?!.*Mobile))/i.test(ua)) deviceType = "tablet";
  else if (/Mobile|iPhone|iPod|Android|webOS|BlackBerry|IEMobile|Opera Mini/i.test(ua)) deviceType = "mobile";

  let osName = "Unknown OS";
  if (/iPhone/i.test(ua)) osName = "iPhone";
  else if (/iPad/i.test(ua)) osName = "iPad";
  else if (/Android/i.test(ua)) osName = deviceType === "tablet" ? "Android Tablet" : "Android Phone";
  else if (/Windows NT/i.test(ua)) osName = "Windows PC";
  else if (/Macintosh|Mac OS X/i.test(ua)) osName = "Mac";
  else if (/CrOS/i.test(ua)) osName = "Chromebook";
  else if (/Linux/i.test(ua)) osName = "Linux PC";

  let browserName = "Browser";
  if (/Telegram/i.test(ua)) browserName = "Telegram";
  else if (/EdgA?|Edge\//i.test(ua)) browserName = "Edge";
  else if (/OPR\/|Opera/i.test(ua)) browserName = "Opera";
  else if (/SamsungBrowser/i.test(ua)) browserName = "Samsung Internet";
  else if (/Firefox|FxiOS/i.test(ua)) browserName = "Firefox";
  else if (/CriOS|Chrome\//i.test(ua)) browserName = "Chrome";
  else if (/Safari\//i.test(ua)) browserName = "Safari";

  const deviceName = `${osName} · ${browserName}`.slice(0, 120);
  const rawIp = req?.headers?.get?.("cf-connecting-ip")
    || String(req?.headers?.get?.("x-forwarded-for") || "").split(",")[0].trim()
    || "Unknown";
  const ipAddress = String(rawIp || "Unknown").slice(0, 45);

  const cf = req?.cf || null;
  const city = String(cf?.city || req?.headers?.get?.("cf-ipcity") || "").trim();
  const country = String(cf?.country || req?.headers?.get?.("cf-ipcountry") || "").trim();
  let location = "Unknown";
  if (city && country && country !== "XX") location = `${city}, ${country}`;
  else if (country && country !== "XX") location = country;
  else if (city) location = city;
  location = location.slice(0, 100);

  return { deviceName, deviceType, browserName: browserName.slice(0, 60), ipAddress, location };
}

function makeSessionId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16))).map((x) => x.toString(16).padStart(2, "0")).join("");
}

function sqlDateToIso(val) {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  const s = String(val).trim();
  if (!s) return null;
  if (s.includes("T")) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(s.replace(" ", "T") + "Z");
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

async function createUserSessionRow(env, user, req) {
  const sessionId = makeSessionId();
  const meta = parseClientDeviceMeta(req);
  const tsIso = now();
  const tsSql = sqlDateTime(tsIso);
  if (hasTiDbConfig(env)) {
    try {
      await sql(
        env,
        "INSERT INTO user_sessions (id, user_id, device_name, device_type, browser_name, ip_address, location, created_at, last_active_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
        [sessionId, String(user.id), meta.deviceName, meta.deviceType, meta.browserName, meta.ipAddress, meta.location, tsSql, tsSql]
      );
      return { id: sessionId, user_id: String(user.id), ...meta, created_at: tsIso, last_active_at: tsIso, revoked_at: null };
    } catch {}
  }
  const row = {
    id: sessionId,
    user_id: String(user.id),
    device_name: meta.deviceName,
    device_type: meta.deviceType,
    browser_name: meta.browserName,
    ip_address: meta.ipAddress,
    location: meta.location,
    created_at: tsIso,
    last_active_at: tsIso,
    revoked_at: null
  };
  await kvPut(env, `user_session:${sessionId}`, JSON.stringify(row)).catch(() => {});
  const listKey = `user_sessions_idx:${user.id}`;
  const existingIds = parsePayload(await kvGet(env, listKey)) || [];
  if (Array.isArray(existingIds) && !existingIds.includes(sessionId)) {
    await kvPut(env, listKey, JSON.stringify([sessionId, ...existingIds].slice(0, 100))).catch(() => {});
  }
  return row;
}

async function getUserSessionRow(env, sessionId) {
  if (!sessionId) return null;
  if (hasTiDbConfig(env)) {
    try {
      const rows = await sql(
        env,
        "SELECT id, user_id, device_name, device_type, browser_name, ip_address, location, created_at, last_active_at, revoked_at FROM user_sessions WHERE id = ? LIMIT 1",
        [String(sessionId)]
      );
      if (rows[0]) {
        return {
          ...rows[0],
          created_at: sqlDateToIso(rows[0].created_at),
          last_active_at: sqlDateToIso(rows[0].last_active_at),
          revoked_at: sqlDateToIso(rows[0].revoked_at)
        };
      }
      return null;
    } catch {}
  }
  return parsePayload(await kvGet(env, `user_session:${sessionId}`));
}

async function listActiveUserSessionRows(env, userId, expireDays) {
  const cutoffMs = Date.now() - sanitizeSessionExpireDays(expireDays) * 86400_000;
  let rows = [];
  if (hasTiDbConfig(env)) {
    try {
      const dbRows = await sql(
        env,
        "SELECT id, user_id, device_name, device_type, browser_name, ip_address, location, created_at, last_active_at, revoked_at FROM user_sessions WHERE user_id = ? AND revoked_at IS NULL ORDER BY last_active_at DESC",
        [String(userId)]
      );
      rows = dbRows.map((r) => ({
        ...r,
        created_at: sqlDateToIso(r.created_at),
        last_active_at: sqlDateToIso(r.last_active_at),
        revoked_at: sqlDateToIso(r.revoked_at)
      }));
    } catch {}
  } else {
    const ids = parsePayload(await kvGet(env, `user_sessions_idx:${userId}`)) || [];
    if (Array.isArray(ids)) {
      const fetched = await Promise.all(ids.map((id) => kvGet(env, `user_session:${id}`).then(parsePayload).catch(() => null)));
      rows = fetched.filter((r) => r && String(r.user_id) === String(userId) && !r.revoked_at);
    }
  }
  return rows.filter((r) => {
    const t = new Date(r.last_active_at || r.created_at || 0).getTime();
    return Number.isFinite(t) && t >= cutoffMs;
  });
}

async function touchUserSessionRow(env, sessionRow) {
  if (!sessionRow?.id) return;
  const prevMs = new Date(sessionRow.last_active_at || 0).getTime() || 0;
  const nowMs = Date.now();
  if (nowMs - prevMs < SESSION_LAST_ACTIVE_THROTTLE_MS) return;
  const tsIso = now();
  const tsSql = sqlDateTime(tsIso);
  if (hasTiDbConfig(env)) {
    await sql(env, "UPDATE user_sessions SET last_active_at = ? WHERE id = ? AND revoked_at IS NULL", [tsSql, String(sessionRow.id)]).catch(() => {});
  } else {
    await kvPut(env, `user_session:${sessionRow.id}`, JSON.stringify({ ...sessionRow, last_active_at: tsIso })).catch(() => {});
  }
}

async function revokeUserSessionRow(env, sessionId, userId = null) {
  if (!sessionId) return false;
  const tsIso = now();
  const tsSql = sqlDateTime(tsIso);
  if (hasTiDbConfig(env)) {
    try {
      if (userId != null) {
        await sql(env, "UPDATE user_sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL", [tsSql, String(sessionId), String(userId)]);
      } else {
        await sql(env, "UPDATE user_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [tsSql, String(sessionId)]);
      }
    } catch {}
  } else {
    const existing = parsePayload(await kvGet(env, `user_session:${sessionId}`));
    if (existing && (userId == null || String(existing.user_id) === String(userId))) {
      await kvPut(env, `user_session:${sessionId}`, JSON.stringify({ ...existing, revoked_at: tsIso })).catch(() => {});
    }
  }
  const allSessions = await all(env, "sessions").catch(() => []);
  for (const s of allSessions) {
    if (s && s.sessionId === sessionId && (userId == null || String(s.userId) === String(userId))) {
      await remove(env, "sessions", s.token);
    }
  }
  return true;
}

async function makeToken(env, user, req = null) {
  const token = Array.from(crypto.getRandomValues(new Uint8Array(24))).map((x) => x.toString(16).padStart(2, "0")).join("");
  const userSess = await createUserSessionRow(env, user, req);
  await put(env, "sessions", {
    id: token,
    token,
    sessionId: userSess.id,
    userId: user.id,
    tokenVersion: Number(user.tokenVersion || 1),
    lastActiveMs: Date.now(),
    createdAt: now()
  });
  return token;
}

async function invalidateUserSessions(env, userId) {
  const sessions = await all(env, "sessions");
  for (const s of sessions) {
    if (String(s.userId) === String(userId)) await remove(env, "sessions", s.token);
  }
  const tsIso = now();
  const tsSql = sqlDateTime(tsIso);
  if (hasTiDbConfig(env)) {
    await sql(env, "UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", [tsSql, String(userId)]).catch(() => {});
  } else {
    const ids = parsePayload(await kvGet(env, `user_sessions_idx:${userId}`)) || [];
    if (Array.isArray(ids)) {
      for (const id of ids) {
        const existing = parsePayload(await kvGet(env, `user_session:${id}`));
        if (existing && !existing.revoked_at) {
          await kvPut(env, `user_session:${id}`, JSON.stringify({ ...existing, revoked_at: tsIso })).catch(() => {});
        }
      }
    }
  }
}

async function auth(req, env) {
  const header = req.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return { error: "እባክዎ መጀመሪያ ወደ ስርዓቱ ይግቡ።", status: 401 };
  const s = await get(env, "sessions", token);
  const u = s ? await get(env, "users", s.userId) : null;
  if (!u) return { error: "የመግቢያ ጊዜዎ አብቅቷል፤ እባክዎ እንደገና ይግቡ።", status: 401 };
  if (!isUserActive(u)) {
    await remove(env, "sessions", token);
    if (s.sessionId) await revokeUserSessionRow(env, s.sessionId, u.id);
    return { error: "ይህ መለያ በአስተዳደር ታግዷል።", status: 403 };
  }
  if (s.tokenVersion && Number(u.tokenVersion || 1) !== Number(s.tokenVersion)) {
    await remove(env, "sessions", token);
    if (s.sessionId) await revokeUserSessionRow(env, s.sessionId, u.id);
    return { error: "የይለፍ ቃል ስለተቀየረ የመግቢያ ክፍለ ጊዜዎ ተቋርጧል። እባክዎ እንደገና ይግቡ።", status: 401 };
  }
  const expireDays = sanitizeSessionExpireDays(u.sessionExpireDays);
  let sessionId = s.sessionId || null;
  let userSess = null;
  if (sessionId) {
    userSess = await getUserSessionRow(env, sessionId);
    if (!userSess || String(userSess.user_id) !== String(u.id)) {
      await remove(env, "sessions", token);
      return { error: "የመግቢያ ክፍለ ጊዜዎ ተቋርጧል፤ እባክዎ እንደገና ይግቡ።", status: 401 };
    }
    if (userSess.revoked_at) {
      await remove(env, "sessions", token);
      return { error: "ይህ መሣሪያ ከመለያዎ ወጥቷል (Session revoked)። እባክዎ እንደገና ይግቡ።", status: 401 };
    }
    const lastMs = new Date(userSess.last_active_at || userSess.created_at || 0).getTime() || 0;
    if (lastMs && Date.now() - lastMs > expireDays * 86400_000) {
      await revokeUserSessionRow(env, sessionId, u.id);
      return { error: "የመግቢያ ክፍለ ጊዜዎ ጊዜው አልፏል። እባክዎ እንደገና ይግቡ።", status: 401 };
    }
    await touchUserSessionRow(env, userSess);
  } else {
    // Gracefully bind legacy pre-upgrade tokens once without disrupting active users
    const createdMs = new Date(s.createdAt || 0).getTime() || Date.now();
    if (Date.now() - createdMs > expireDays * 86400_000) {
      await remove(env, "sessions", token);
      return { error: "የመግቢያ ክፍለ ጊዜዎ ጊዜው አልፏል። እባክዎ እንደገና ይግቡ።", status: 401 };
    }
    userSess = await createUserSessionRow(env, u, req);
    sessionId = userSess.id;
    await put(env, "sessions", { ...s, sessionId, lastActiveMs: Date.now() });
  }
  return { user: u, token, sessionId };
}

function defaultSystemSettings() {
  return {
    ethiopian_calendar: true,
    absence_alerts: true,
    telegram_bridge_notifications: false,
    registration_approval_queue: true,
    universal_exports: true,
    student_can_message_head: false,
    student_can_message_members: false,
    restrict_order_to_leadership: false,
    message_rate_limit_per_min: 20,
    permanent_storage_provider: "TELEGRAM",
    telecloud_enabled: false,
    teledrive_enabled: false,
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
  return {
    deptId,
    allowPdf: true,
    allowExcel: true,
    allowDoc: true,
    allowPpt: true,
    allowVideo: true,
    allowAudio: true,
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
    odt: "application/vnd.oasis.opendocument.text",
    ods: "application/vnd.oasis.opendocument.spreadsheet",
    odp: "application/vnd.oasis.opendocument.presentation",
    rtf: "application/rtf",
    txt: "text/plain; charset=utf-8",
    md: "text/markdown; charset=utf-8",
    log: "text/plain; charset=utf-8",
    csv: "text/csv; charset=utf-8",
    tsv: "text/tab-separated-values; charset=utf-8",
    json: "application/json",
    xml: "application/xml",
    yml: "text/yaml; charset=utf-8",
    yaml: "text/yaml; charset=utf-8",
    html: "text/plain; charset=utf-8",
    htm: "text/plain; charset=utf-8",
    zip: "application/zip",
    rar: "application/vnd.rar",
    "7z": "application/x-7z-compressed",
    gz: "application/gzip",
    tar: "application/x-tar",
    epub: "application/epub+zip",
    apk: "application/vnd.android.package-archive",
    mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", weba: "audio/webm", m4a: "audio/mp4", aac: "audio/mp4", flac: "audio/flac",
    mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", avi: "video/x-msvideo", mkv: "video/x-matroska", m4v: "video/mp4", "3gp": "video/3gpp", "3g2": "video/3gpp2", flv: "video/x-flv", f4v: "video/mp4", wmv: "video/x-ms-wmv", ogv: "video/ogg", mpeg: "video/mpeg", mpg: "video/mpeg", ts: "video/mp2t", mts: "video/mp2t", m2ts: "video/mp2t",
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp", ico: "image/x-icon", avif: "image/avif"
  })[e] || "application/octet-stream";
}

function resourceType(name, mime, explicit) {
  const n = (name || "").toLowerCase(), m = (mime || "").toLowerCase();
  const ext = (n.split(".").pop() || "").toLowerCase();
  if (m === "application/pdf" || ext === "pdf") return "pdf";
  if (m.startsWith("audio/") || AUDIO_EXT.has(ext)) return "audio";
  if (m.startsWith("video/") || VIDEO_EXT.has(ext)) return "video";
  return ["pdf", "audio", "video", "doc"].includes(explicit) ? explicit : "doc";
}

function filePermissionCategory(name, mime = "") {
  const ext = (String(name || "").toLowerCase().split(".").pop() || "");
  if (ext === "pdf" || mime === "application/pdf") return "pdf";
  if (ext === "xls" || ext === "xlsx" || ext === "ods" || ext === "csv" || ext === "tsv") return "excel";
  if (ext === "ppt" || ext === "pptx" || ext === "odp") return "ppt";
  if (AUDIO_EXT.has(ext) || mime.startsWith("audio/")) return "audio";
  if (VIDEO_EXT.has(ext) || mime.startsWith("video/")) return "video";
  return "doc";
}

function fileClass(name, mime = "") {
  const ext = String(name || "").toLowerCase().split(".").pop() || "";
  const lowerMime = String(mime || "").toLowerCase();
  if (ext === "pdf" || lowerMime === "application/pdf") return "pdf";
  if (AUDIO_EXT.has(ext) || lowerMime.startsWith("audio/")) return "audio";
  if (VIDEO_EXT.has(ext) || lowerMime.startsWith("video/")) return "video";
  return "doc";
}

function getFileExtLower(name) {
  const parts = String(name || "").trim().toLowerCase().split(".");
  return parts.length > 1 ? parts.pop() || "" : "";
}

function validateUpload(name, mime, size, options = {}) {
  const ext = getFileExtLower(name);
  if (ext && BLOCKED_EXT.has(ext)) {
    return {
      error: `ለደህንነት ሲባል (.${ext}) አይነት ተፈጻሚ/ስክሪፕት ፋይሎችን መጫን የተከለከለ ነው።`,
      status: 415
    };
  }
  const kind = fileClass(name, mime);
  const perFileLimit = kind === "audio" || kind === "video" ? MEDIA_LIMIT_BYTES : DOC_LIMIT_BYTES;
  const limit = options?.strictLegacyCap
    ? perFileLimit
    : (options?.allowLargeTeledrive || options?.allowLargeTelecloud || options?.allowRawTelecloud)
    ? TELEDRIVE_MAX_FILE_BYTES
    : perFileLimit;
  if (size > limit) {
    if (limit >= TELEDRIVE_MAX_FILE_BYTES) {
      return {
        error: "ነጠላ ፋይል ከፍተኛ ገደብ 2 GB (2,000 MB) ነው።",
        status: 413
      };
    }
    if (kind === "audio" || kind === "video") {
      return {
        error: "የኦዲዮ እና የቪዲዮ ፋይሎች (Audio/Video) ነጠላ ከፍተኛ ገደብ 2 GB (2,000 MB) ነው።",
        status: 413
      };
    }
    return {
      error: "የPDF እና የOffice ሰነዶች ነጠላ ከፍተኛ ገደብ 250 MB ነው።",
      status: 413
    };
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
function hasZipSignature(bytes) {
  return Boolean(bytes && bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) && (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08));
}
function hasOle2Signature(bytes) {
  return Boolean(
    bytes && bytes.length >= 8 &&
    bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 && bytes[5] === 0xb1 && bytes[6] === 0x1a && bytes[7] === 0xe1
  );
}
function hasExecutableOrHtmlSignature(bytes) {
  if (!bytes || bytes.length < 2) return null;
  if (bytes[0] === 0x4d && bytes[1] === 0x5a) return "Executable binary (MZ/PE) ተከልክሏል።";
  if (bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return "Executable binary (ELF) ተከልክሏል።";
  const prefix = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 256))).trimStart().toLowerCase();
  if (prefix.startsWith("<!doctype html") || prefix.startsWith("<html") || prefix.startsWith("<script")) {
    return "HTML/Script ቅርጸት ያለው ፋይል መጫን አይፈቀድም።";
  }
  return null;
}

function verifyUploadMagicBytes(name, mime, bytes) {
  const ext = getFileExtLower(name);
  if (ext && BLOCKED_EXT.has(ext)) {
    return `ለደህንነት ሲባል (.${ext}) አይነት ፋይሎች ተከልክለዋል።`;
  }
  if (!bytes || bytes.length === 0) return null;
  const dangerous = hasExecutableOrHtmlSignature(bytes);
  if (dangerous && ext !== "xml" && ext !== "svg") return dangerous;
  if (isPdfMimeOrName(name, mime) && !hasPdfSignature(bytes)) {
    return "የተጫነው ፋይል ትክክለኛ የPDF ቅርጸት (%PDF-) የለውም።";
  }
  if (["docx", "xlsx", "pptx"].includes(ext) && !hasZipSignature(bytes)) {
    return `የ.${ext} ፋይል ትክክለኛ የOOXML ZIP ፊርማ (PK) የለውም።`;
  }
  if (["doc", "xls", "ppt"].includes(ext)) {
    const isRtf = bytes.length >= 5 && bytes[0] === 0x7b && bytes[1] === 0x5c && bytes[2] === 0x72 && bytes[3] === 0x74 && bytes[4] === 0x66;
    if (!hasOle2Signature(bytes) && !isRtf && !hasZipSignature(bytes)) {
      return `የ.${ext} ፋይል ትክክለኛ የOLE2 ሰነድ ፊርማ የለውም።`;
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
    ["education","ትምህርት ክፍል","የትምህርት ካሪኩለም፣ የመጽሐፍ ቅዱስና የቤተ ክርስቲያን ታሪክ ትምህርቶች አስተባባሪ",true],
    ["choir","መዝሙር ክፍል","የመዝሙር ልምምድ፣ የበገናና የከበሮ አገልግሎት (PDF፣ ኦዲዮ እና ቪዲዮ ግብአቶች)",true],
    ["property","ንብረት ክፍል","የሰንበት ትምህርት ቤቱ ንብረቶች፣ መጻሕፍትና ቁሳቁስ አስተዳደር",true],
    ["charity","በጎ አድራጎት ክፍል","የድጋፍ፣ የጉብኝት እና የበጎ አድራጎት አገልግሎት ማስተባበሪያ",true],
    ["member_admin","አባላት አስተዳደር ክፍል","የአባላት መረጃ፣ ስነ-ምግባርና ለሁሉም ክፍሎች መልእክት ማስተላለፊያ",true]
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
  if (
    !row ||
    row.expiresAt === null ||
    row.retentionPolicy === "UNTIL_UPLOADER_DELETED" ||
    row.providerId === "TELEDRIVE" ||
    row.storageMode === "teledrive" ||
    row.storageMode === "telegram_perm" ||
    row.storageMode === "gdrive_perm" ||
    row.storageMode === "telecloud" ||
    row.storageMode === "both_redundant" ||
    Boolean(row.telecloudObjectKey) ||
    Boolean(row.teledriveFileId) ||
    (Array.isArray(row.telegramParts) && row.telegramParts.length > 0 && row.telegramPermanent)
  ) {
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
  const adminToken = String(saved?.botToken || saved?.telegram_bot_token || "").trim();
  const adminChatId = String(saved?.chatId || saved?.telegram_chat_id || "").trim();
  const envToken = String(env?.TELEGRAM_BOT_TOKEN || "").trim();
  const envChatId = String(env?.TELEGRAM_STORAGE_CHAT_ID || "").trim();
  const botToken = adminToken || envToken;
  const chatId = adminChatId || envChatId;
  const folderId = String(saved?.folderId || env?.GOOGLE_DRIVE_FOLDER_ID || "").trim();
  const telegramBackupEnabled = saved?.telegramBackupEnabled !== undefined
    ? Boolean(saved.telegramBackupEnabled)
    : saved?.telegram_backup_enabled !== undefined
    ? Boolean(saved.telegram_backup_enabled)
    : saved?.autoRelayOnDriveUpload !== false;
  const autoRelayOnDriveUpload = telegramBackupEnabled;
  const source = adminToken && adminChatId ? "admin" : envToken && envChatId ? "env" : "none";

  return {
    driveScriptUrl,
    driveScriptSource,
    botToken,
    chatId,
    folderId,
    autoRelayOnDriveUpload,
    telegramBackupEnabled,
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

function detectTelegramUploadMethod(fileName, mimeType, sizeBytes) {
  const lowerName = String(fileName || "").toLowerCase();
  const lowerMime = String(mimeType || "").toLowerCase();
  if ((/^image\/(jpeg|jpg|png|webp)$/.test(lowerMime) || /\.(jpe?g|png|webp)$/.test(lowerName)) && Number(sizeBytes || 0) <= 10 * 1024 * 1024) {
    return { endpoint: "sendPhoto", field: "photo" };
  }
  if (/^audio\//.test(lowerMime) || /\.(mp3|m4a|ogg|wav|aac|flac)$/.test(lowerName)) {
    return { endpoint: "sendAudio", field: "audio" };
  }
  if (/^video\//.test(lowerMime) || /\.(mp4|mov|webm|mkv)$/.test(lowerName)) {
    return { endpoint: "sendVideo", field: "video" };
  }
  return { endpoint: "sendDocument", field: "document" };
}

function extractTelegramFileId(result) {
  if (!result) return null;
  if (result.document?.file_id) return result.document.file_id;
  if (result.video?.file_id) return result.video.file_id;
  if (result.audio?.file_id) return result.audio.file_id;
  if (result.voice?.file_id) return result.voice.file_id;
  if (result.animation?.file_id) return result.animation.file_id;
  if (Array.isArray(result.photo) && result.photo.length > 0) {
    return result.photo[result.photo.length - 1]?.file_id || null;
  }
  return null;
}

async function telegramStoreChunkWithMeta(env, { blob, fileName, mimeType }) {
  const { botToken: token, chatId } = await getTelegramConfig(env);
  if (!token || !chatId) throw new Error("Telegram storage is not configured.");
  const docBlob = blob instanceof Blob ? blob : new Blob([blob], { type: mimeType || "application/octet-stream" });
  const primaryMethod = detectTelegramUploadMethod(fileName, mimeType || docBlob.type, docBlob.size);
  const methods = primaryMethod.endpoint === "sendDocument" ? [primaryMethod] : [primaryMethod, { endpoint: "sendDocument", field: "document" }];
  let lastError;
  for (const methodCfg of methods) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const form = new FormData();
        form.append("chat_id", chatId);
        form.append("caption", String(fileName || "").slice(0, 1000));
        form.append(methodCfg.field, docBlob, fileName);
        const response = await fetch("https://api.telegram.org/bot" + encodeURIComponent(token) + "/" + methodCfg.endpoint, { method: "POST", body: form });
        const raw = await response.text();
        let data = null; try { data = raw ? JSON.parse(raw) : null; } catch {}
        const fileId = extractTelegramFileId(data?.result);
        const messageId = data?.result?.message_id != null ? Number(data.result.message_id) : null;
        if (response.ok && data?.ok && typeof fileId === "string" && fileId) {
          return { fileId, messageId, backedUpAt: now() };
        }
        const message = data?.description || `Telegram ${methodCfg.endpoint} failed (HTTP ${response.status}).`;
        lastError = new Error(message);
        if (response.status < 500 && response.status !== 429) break;
      } catch (error) { lastError = error; if (attempt === 2) break; }
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
  throw lastError || new Error("Telegram upload failed.");
}

async function telegramStoreChunk(env, { blob, fileName, mimeType }) {
  const res = await telegramStoreChunkWithMeta(env, { blob, fileName, mimeType });
  return res.fileId;
}

function rowTelegramFileId(row) {
  if (typeof row?.telegramFileId === "string" && row.telegramFileId.trim()) return row.telegramFileId.trim();
  if (Array.isArray(row?.telegramFileIds)) {
    const first = row.telegramFileIds.find((x) => typeof x === "string" && x.trim());
    if (first) return String(first).trim();
  }
  if (Array.isArray(row?.telegramParts)) {
    const firstPart = row.telegramParts.find((p) => typeof p?.telegramFileId === "string" && p.telegramFileId.trim());
    if (firstPart) return String(firstPart.telegramFileId).trim();
  }
  return null;
}

function computeBackupStatus(row) {
  const hasDrive = Boolean(
    extractGoogleDriveFileId(row) ||
    (Array.isArray(row?.storageChunks) && row.storageChunks.some((c) => Boolean(c?.googleDriveFileId)))
  );
  const hasTg = Boolean(rowTelegramFileId(row));
  const hasTc = Boolean(typeof row?.telecloudObjectKey === "string" && row.telecloudObjectKey.trim());
  const hasTd = Boolean(row?.teledriveFileId || row?.providerId === "TELEDRIVE" || row?.storageMode === "teledrive");
  if (hasTc && hasTg) return "both_redundant";
  if (hasTd) return "teledrive_backed_up";
  if (hasTc) return "telecloud_backed_up";
  if (hasTg) return "telegram_backed_up";
  if (hasDrive) return "drive_only";
  return "pending";
}

// ---------------- Ethio telecom TeleCloud S3-Compatible Permanent Storage (AWS SigV4 Web Crypto) ----------------
function isValidTeleCloudEndpoint(rawUrl) {
  const str = String(rawUrl || "").trim();
  if (!str) return false;
  try {
    const parsed = new URL(str);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (!host || !host.includes(".")) return false;
    if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost")) return false;
    if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)) return false;
    const m172 = host.match(/^172\.(\d+)\./);
    if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return false;
    if (host.startsWith("[") && /^\[(fc|fd|fe80|::1)/i.test(host)) return false;
    return true;
  } catch {
    return false;
  }
}

function isValidTeleCloudBucketName(bucket) {
  return /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(String(bucket || "").trim());
}

function normalizeTeleCloudPrefix(rawPrefix) {
  const clean = String(rawPrefix || "").trim().replace(/^\/+/, "").replace(/\.\.+/g, "");
  if (!clean) return "senbet/";
  return clean.endsWith("/") ? clean : `${clean}/`;
}

async function getTeleCloudConfig(env) {
  let saved = null;
  try { saved = await getDbSetting(env, "telecloud_config"); } catch {}
  if (!saved) {
    try { saved = parsePayload(await kvGet(env, "meta:telecloud_config")); } catch {}
  }
  const settings = await getSystemSettings(env).catch(() => defaultSystemSettings());
  const endpointUrl = String(saved?.endpointUrl || env?.TELECLOUD_ENDPOINT_URL || "").trim().replace(/\/+$/, "");
  const region = String(saved?.region || env?.TELECLOUD_REGION || "af-east-1").trim();
  const bucketName = String(saved?.bucketName || env?.TELECLOUD_BUCKET || "").trim();
  const accessKeyId = String(saved?.accessKeyId || env?.TELECLOUD_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = String(saved?.secretAccessKey || env?.TELECLOUD_SECRET_ACCESS_KEY || "").trim();
  const keyPrefix = normalizeTeleCloudPrefix(saved?.keyPrefix ?? env?.TELECLOUD_KEY_PREFIX ?? "senbet/");
  const enabled = saved?.enabled !== undefined
    ? Boolean(saved.enabled)
    : Boolean(settings.telecloud_enabled || (endpointUrl && bucketName && accessKeyId && secretAccessKey));
  const configured = Boolean(isValidTeleCloudEndpoint(endpointUrl) && isValidTeleCloudBucketName(bucketName) && accessKeyId && secretAccessKey);
  const providerRaw = String(saved?.permanentStorageProvider || settings.permanent_storage_provider || "TELEGRAM").toUpperCase();
  const permanentStorageProvider = ["TELEGRAM", "TELECLOUD", "TELEDRIVE", "BOTH_REDUNDANT"].includes(providerRaw) ? providerRaw : "TELEGRAM";
  const source = saved && (saved.endpointUrl || saved.bucketName || saved.accessKeyId)
    ? "admin"
    : (env?.TELECLOUD_ENDPOINT_URL && env?.TELECLOUD_BUCKET ? "env" : "none");
  return {
    enabled,
    configured,
    endpointUrl,
    region: region || "af-east-1",
    bucketName,
    accessKeyId,
    secretAccessKey,
    keyPrefix,
    permanentStorageProvider,
    source,
    updatedAt: saved?.updatedAt || null,
    updatedBy: saved?.updatedBy || null
  };
}

function rfc3986Encode(str) {
  return encodeURIComponent(String(str)).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

function encodeS3ObjectKey(key) {
  return String(key || "").split("/").map((seg) => rfc3986Encode(seg)).join("/");
}

async function hmacSha256RawBytes(keyBytes, message) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const msgBytes = typeof message === "string" ? new TextEncoder().encode(message) : message;
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, msgBytes));
}

async function sha256HexBytes(data) {
  const buf = data == null
    ? new Uint8Array(0)
    : (typeof data === "string" ? new TextEncoder().encode(data) : data);
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function formatAmzDates(date = new Date()) {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

async function deriveSigV4Key(secretKey, dateStamp, region, service = "s3") {
  const kSecret = new TextEncoder().encode("AWS4" + String(secretKey));
  const kDate = await hmacSha256RawBytes(kSecret, dateStamp);
  const kRegion = await hmacSha256RawBytes(kDate, region);
  const kService = await hmacSha256RawBytes(kRegion, service);
  return hmacSha256RawBytes(kService, "aws4_request");
}

function buildTeleCloudTarget(cfg, objectKey) {
  const endpoint = new URL(cfg.endpointUrl);
  const basePath = endpoint.pathname.replace(/\/+$/, "");
  const encodedKey = encodeS3ObjectKey(objectKey.replace(/^\/+/, ""));
  const canonicalUri = `${basePath}/${rfc3986Encode(cfg.bucketName)}/${encodedKey}`;
  return { origin: endpoint.origin, host: endpoint.host, canonicalUri };
}

async function presignTeleCloudS3Url(cfg, { method = "GET", objectKey, queryParams = {}, expiresSeconds = 900 }) {
  const { amzDate, dateStamp } = formatAmzDates();
  const region = cfg.region || "af-east-1";
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const target = buildTeleCloudTarget(cfg, objectKey);

  const allParams = new Map();
  for (const [k, v] of Object.entries(queryParams || {})) {
    if (v !== undefined && v !== null && v !== "") allParams.set(String(k), String(v));
  }
  allParams.set("X-Amz-Algorithm", "AWS4-HMAC-SHA256");
  allParams.set("X-Amz-Credential", `${cfg.accessKeyId}/${scope}`);
  allParams.set("X-Amz-Date", amzDate);
  allParams.set("X-Amz-Expires", String(Math.min(604800, Math.max(30, Number(expiresSeconds || 900)))));
  allParams.set("X-Amz-SignedHeaders", "host");

  const canonicalQuery = [...allParams.entries()]
    .map(([k, v]) => [rfc3986Encode(k), rfc3986Encode(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

  const canonicalHeaders = `host:${target.host}\n`;
  const canonicalRequest = `${String(method).toUpperCase()}\n${target.canonicalUri}\n${canonicalQuery}\n${canonicalHeaders}\nhost\nUNSIGNED-PAYLOAD`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${await sha256HexBytes(canonicalRequest)}`;
  const signingKey = await deriveSigV4Key(cfg.secretAccessKey, dateStamp, region, "s3");
  const sigBytes = await hmacSha256RawBytes(signingKey, stringToSign);
  const signature = Array.from(sigBytes).map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${target.origin}${target.canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

async function teleCloudSignedFetch(cfg, { method = "GET", objectKey, queryParams = {}, bodyBytes = null, contentType = "" }) {
  const { amzDate, dateStamp } = formatAmzDates();
  const region = cfg.region || "af-east-1";
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const target = buildTeleCloudTarget(cfg, objectKey);
  const payloadHash = await sha256HexBytes(bodyBytes);

  const canonicalQuery = Object.entries(queryParams || {})
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => [rfc3986Encode(k), rfc3986Encode(v == null ? "" : String(v))])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

  const canonicalHeaders = `host:${target.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = `${String(method).toUpperCase()}\n${target.canonicalUri}\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${await sha256HexBytes(canonicalRequest)}`;
  const signingKey = await deriveSigV4Key(cfg.secretAccessKey, dateStamp, region, "s3");
  const sigBytes = await hmacSha256RawBytes(signingKey, stringToSign);
  const signature = Array.from(sigBytes).map((b) => b.toString(16).padStart(2, "0")).join("");

  const headers = {
    "x-amz-date": amzDate,
    "x-amz-content-sha256": payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  };
  if (contentType) headers["content-type"] = contentType;
  const fullUrl = `${target.origin}${target.canonicalUri}${canonicalQuery ? "?" + canonicalQuery : ""}`;
  return fetch(fullUrl, {
    method: String(method).toUpperCase(),
    headers,
    ...(bodyBytes != null && !["GET", "HEAD"].includes(String(method).toUpperCase()) ? { body: bodyBytes } : {})
  });
}

async function probeTeleCloudConnection(cfg) {
  if (!cfg || !cfg.configured) {
    return {
      ok: false,
      status: "NOT_CONFIGURED",
      latencyMs: 0,
      error: "የTeleCloud Endpoint URL፣ Bucket፣ Access Key እና Secret Key አልተሟሉም።"
    };
  }
  const t0 = Date.now();
  const probeKey = `${cfg.keyPrefix}__senbet_probe_${crypto.randomUUID()}.txt`;
  try {
    const putRes = await teleCloudSignedFetch(cfg, {
      method: "PUT",
      objectKey: probeKey,
      bodyBytes: new TextEncoder().encode("senbet-telecloud-health-probe"),
      contentType: "text/plain; charset=utf-8"
    });
    if (!putRes.ok) {
      const txt = await putRes.text().catch(() => "");
      return {
        ok: false,
        status: putRes.status === 403 || putRes.status === 401 ? "AUTH_ERROR" : "ERROR",
        latencyMs: Date.now() - t0,
        error: `TeleCloud PUT probe HTTP ${putRes.status}: ${txt.slice(0, 180) || putRes.statusText}`
      };
    }
    const headRes = await teleCloudSignedFetch(cfg, { method: "HEAD", objectKey: probeKey });
    const delRes = await teleCloudSignedFetch(cfg, { method: "DELETE", objectKey: probeKey }).catch(() => null);
    const latencyMs = Date.now() - t0;
    if (!headRes.ok) {
      return {
        ok: false,
        status: "DEGRADED",
        latencyMs,
        error: `TeleCloud PUT ሰርቷል ግን HEAD probe HTTP ${headRes.status} መልሷል።`
      };
    }
    if (!delRes || !delRes.ok) {
      return {
        ok: true,
        status: "DEGRADED",
        latencyMs,
        error: "PUT/HEAD ተሳክቷል፤ የሙከራ ፋይል DELETE ማረጋገጫ ማስጠንቀቂያ አለው።"
      };
    }
    return { ok: true, status: "HEALTHY", latencyMs, error: null };
  } catch (e) {
    return {
      ok: false,
      status: "UNREACHABLE",
      latencyMs: Date.now() - t0,
      error: `ከTeleCloud Endpoint ጋር መገናኘት አልተቻለም: ${String(e?.message || e)}`
    };
  }
}

async function deleteTeleCloudObject(env, row) {
  const objectKey = String(row?.telecloudObjectKey || "").trim();
  if (!objectKey) return;
  const cfg = await getTeleCloudConfig(env).catch(() => null);
  if (!cfg || !cfg.configured) return;
  const targetCfg = row?.telecloudBucket ? { ...cfg, bucketName: String(row.telecloudBucket) } : cfg;
  await teleCloudSignedFetch(targetCfg, { method: "DELETE", objectKey }).catch(() => null);
}

// ---------------- TeleDrive (Permanent Uploader-Owned Storage Alongside Google Drive) ----------------
function generateTeleDriveBearerToken() {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const hex = Array.from(raw, (b) => b.toString(16).padStart(2, "0")).join("");
  return `td_live_${hex}`;
}

function constantTimeStringEqual(a, b) {
  const strA = String(a || "");
  const strB = String(b || "");
  if (!strA || strA.length !== strB.length) return false;
  let diff = 0;
  for (let i = 0; i < strA.length; i++) {
    diff |= strA.charCodeAt(i) ^ strB.charCodeAt(i);
  }
  return diff === 0;
}

function isBuiltInTeleDriveEndpoint(endpointUrl, requestOrigin = "") {
  const clean = String(endpointUrl || "").trim().replace(/\/+$/, "");
  if (!clean) return false;
  if (clean === "/api/teledrive" || clean.startsWith("/api/teledrive/")) return true;
  try {
    const parsed = new URL(clean);
    const sameOrigin = requestOrigin && parsed.origin === requestOrigin;
    return Boolean(sameOrigin && parsed.pathname.startsWith("/api/teledrive"));
  } catch {
    return false;
  }
}

function isValidTeleDriveEndpointOrBuiltIn(endpointUrl, requestOrigin = "") {
  const clean = String(endpointUrl || "").trim();
  if (!clean) return true;
  if (isBuiltInTeleDriveEndpoint(clean, requestOrigin)) return true;
  return isValidTeleCloudEndpoint(clean);
}

async function getConfigSealCryptoKey(env) {
  const secret = String(env?.TELEDRIVE_ENC_KEY || env?.PASSWORD_PEPPER || env?.JWT_SECRET || env?.TIDB_PASSWORD || "senbet-teledrive-seal-v1").trim();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function encryptProviderConfigJson(env, obj) {
  try {
    const key = await getConfigSealCryptoKey(env);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = new TextEncoder().encode(JSON.stringify(obj));
    const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
    return `enc:v1:${base64FromBytes(iv)}:${base64FromBytes(new Uint8Array(cipherBuf))}`;
  } catch {
    return null;
  }
}

async function decryptProviderConfigJson(env, raw) {
  const str = String(raw || "").trim();
  if (!str) return null;
  if (!str.startsWith("enc:v1:")) return parsePayload(str);
  try {
    const parts = str.split(":");
    if (parts.length < 4) return null;
    const iv = bytesFromBase64(parts[2]);
    const cipher = bytesFromBase64(parts.slice(3).join(":"));
    const key = await getConfigSealCryptoKey(env);
    const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipher);
    return parsePayload(new TextDecoder().decode(plainBuf));
  } catch {
    return null;
  }
}

async function getTeleDriveConfig(env) {
  let dbSaved = null;
  let kvSaved = null;
  try { dbSaved = await getDbSetting(env, "teledrive_config"); } catch {}
  try { kvSaved = parsePayload(await kvGet(env, "meta:teledrive_config")); } catch {}
  let saved = dbSaved || kvSaved;
  if (dbSaved && kvSaved) {
    const dbHasSess = Boolean(dbSaved.apiId && dbSaved.apiHash && dbSaved.sessionString);
    const kvHasSess = Boolean(kvSaved.apiId && kvSaved.apiHash && kvSaved.sessionString);
    const dbTs = new Date(dbSaved.updatedAt || 0).getTime() || 0;
    const kvTs = new Date(kvSaved.updatedAt || 0).getTime() || 0;
    if (!dbHasSess && kvHasSess) {
      saved = kvSaved;
    } else if (kvHasSess && dbHasSess && kvTs > dbTs) {
      saved = kvSaved;
    }
  }
  if (!saved && hasTiDbConfig(env)) {
    try {
      const spRows = await sql(env, "SELECT config_enc FROM storage_providers WHERE id = 'TELEDRIVE' LIMIT 1");
      if (spRows[0]?.config_enc) saved = await decryptProviderConfigJson(env, spRows[0].config_enc);
    } catch {}
  }
  const settings = await getSystemSettings(env).catch(() => defaultSystemSettings());
  const tgCfg = await getTelegramConfig(env).catch(() => ({ botToken: "", chatId: "" }));
  const editionRaw = String(saved?.edition || env?.TELEDRIVE_EDITION || "senapati484").toLowerCase();
  const edition = editionRaw === "teldrive" ? "teldrive" : "senapati484";
  const endpointUrl = String(saved?.endpointUrl || env?.TELEDRIVE_ENDPOINT_URL || "").trim().replace(/\/+$/, "");
  const apiToken = String(saved?.apiToken || env?.TELEDRIVE_API_TOKEN || "").trim();
  const botToken = String(saved?.botToken || env?.TELEDRIVE_BOT_TOKEN || tgCfg.botToken || "").trim();
  const channelId = String(saved?.channelId || env?.TELEDRIVE_CHANNEL_ID || tgCfg.chatId || "").trim();
  const apiId = String(saved?.apiId || env?.TELEDRIVE_API_ID || "").trim();
  const apiHash = String(saved?.apiHash || env?.TELEDRIVE_API_HASH || "").trim();
  const phoneNumber = String(saved?.phoneNumber || env?.TELEDRIVE_PHONE || "").trim();
  const sessionString = String(saved?.sessionString || env?.TELEDRIVE_SESSION || "").trim();
  const accountName = saved?.accountName ? String(saved.accountName) : null;
  const accountUsername = saved?.accountUsername ? String(saved.accountUsername) : null;
  const isPremiumTelegram = Boolean(saved?.isPremiumTelegram);
  const hasMtproto = Boolean(apiId && apiHash && sessionString);
  const hasApi = Boolean(endpointUrl && apiToken);
  const hasChannel = Boolean(botToken && channelId);
  const enabled = saved?.enabled !== undefined
    ? Boolean(saved.enabled)
    : Boolean(settings.teledrive_enabled || settings.permanent_storage_provider === "TELEDRIVE");
  const configured = hasMtproto || hasApi || hasChannel;
  const providerRaw = String(saved?.permanentStorageProvider || settings.permanent_storage_provider || "TELEGRAM").toUpperCase();
  const permanentStorageProvider = ["TELEGRAM", "TELECLOUD", "TELEDRIVE", "BOTH_REDUNDANT"].includes(providerRaw) ? providerRaw : "TELEGRAM";
  const source = saved && (saved.sessionString || saved.endpointUrl || saved.channelId || saved.apiToken || saved.botToken)
    ? "admin"
    : (env?.TELEDRIVE_SESSION || env?.TELEDRIVE_ENDPOINT_URL || env?.TELEDRIVE_CHANNEL_ID ? "env" : "none");
  return {
    enabled,
    configured,
    edition,
    endpointUrl,
    apiToken,
    botToken,
    channelId,
    apiId,
    apiHash,
    phoneNumber,
    sessionString,
    accountName,
    accountUsername,
    isPremiumTelegram,
    hasMtproto,
    permanentStorageProvider,
    source,
    updatedAt: saved?.updatedAt || null,
    updatedBy: saved?.updatedBy || null
  };
}

function isTeleDriveOwnedRecord(row) {
  return Boolean(
    row &&
      (row.providerId === "TELEDRIVE" ||
        row.storageMode === "teledrive" ||
        (typeof row.teledriveFileId === "string" && row.teledriveFileId.trim()))
  );
}

async function getMtprotoSessionInvalidKey(sessionString) {
  const clean = String(sessionString || "").trim();
  if (!clean) return "";
  const hash = await sha256HexBytes(new TextEncoder().encode(clean));
  return `meta:td_invalid_mtproto:${hash.slice(0, 24)}`;
}

async function isMtprotoSessionInvalid(env, sessionString) {
  const structural = validateMtprotoSessionString(sessionString);
  if (!structural.ok) {
    return { invalid: true, reason: String(structural.error?.message || "AUTH_KEY_UNREGISTERED") };
  }
  const key = await getMtprotoSessionInvalidKey(sessionString);
  if (!key) return { invalid: true, reason: "AUTH_KEY_UNREGISTERED" };
  const cached = parsePayload(await kvGet(env, key).catch(() => null));
  if (cached && cached.invalid) {
    return { invalid: true, reason: String(cached.reason || "AUTH_KEY_UNREGISTERED") };
  }
  return { invalid: false, reason: "" };
}

async function markMtprotoSessionInvalid(env, sessionString, reason) {
  const key = await getMtprotoSessionInvalidKey(sessionString);
  if (!key) return;
  await kvPut(env, key, JSON.stringify({ invalid: true, reason: String(reason || "AUTH_KEY_UNREGISTERED"), at: Date.now() }), { expirationTtl: 300 }).catch(() => {});
}

async function clearMtprotoSessionInvalid(env, sessionString) {
  const key = await getMtprotoSessionInvalidKey(sessionString);
  if (!key) return;
  await kvDelete(env, key).catch(() => {});
}

async function probeTeleDriveConnection(env, cfg, requestOrigin = "") {
  const t0 = Date.now();
  if (!cfg || !cfg.configured) {
    return {
      ok: false,
      status: "NOT_CONFIGURED",
      latencyMs: 0,
      error: "የTelegram API ID + API Hash + ስልክ ቁጥር በመጠቀም TeleDriveን ያገናኙ ወይም የBot/Endpoint መረጃ ያስገቡ።"
    };
  }

  let mtprotoOk = false;
  let mtprotoErr = "";
  if (cfg.apiId && cfg.apiHash && cfg.sessionString) {
    try {
      const st = await mtprotoGetStatus({
        apiId: cfg.apiId,
        apiHash: cfg.apiHash,
        sessionString: cfg.sessionString,
        channelId: cfg.channelId || "me"
      });
      mtprotoOk = Boolean(st?.ok);
      if (mtprotoOk) {
        await clearMtprotoSessionInvalid(env, cfg.sessionString);
      }
    } catch (e) {
      mtprotoErr = String(e?.message || e);
      if (isMtprotoAuthError(e)) {
        await markMtprotoSessionInvalid(env, cfg.sessionString, mtprotoErr);
      }
    }
  }

  let apiOk = false;
  let apiErr = "";
  const isBuiltIn = isBuiltInTeleDriveEndpoint(cfg.endpointUrl, requestOrigin);
  if (cfg.endpointUrl && cfg.apiToken) {
    if (isBuiltIn) {
      apiOk = Boolean(cfg.apiToken && mtprotoOk);
      if (!mtprotoOk && !apiErr) apiErr = mtprotoErr || "MTProto session is not connected.";
    } else if (!isValidTeleCloudEndpoint(cfg.endpointUrl)) {
      return { ok: false, status: "INVALID_URL", latencyMs: 0, error: "የTeleDrive Endpoint URL ትክክለኛ HTTPS መሆን አለበት።" };
    } else {
      const probePath = cfg.edition === "teldrive" ? "/api/auth/session" : "/api/v1/users/me";
      try {
        const res = await fetch(`${cfg.endpointUrl}${probePath}`, {
          headers: { Authorization: `Bearer ${cfg.apiToken}`, Accept: "application/json" }
        });
        if (res.ok) apiOk = true;
        else apiErr = `TeleDrive API HTTP ${res.status}`;
      } catch (e) {
        apiErr = String(e?.message || e);
      }
    }
  }

  let channelOk = false;
  let channelErr = "";
  if (cfg.botToken && cfg.channelId && cfg.channelId !== "me") {
    try {
      const chatRes = await fetch(`https://api.telegram.org/bot${encodeURIComponent(cfg.botToken)}/getChat?chat_id=${encodeURIComponent(cfg.channelId)}`);
      const chatData = await chatRes.json().catch(() => null);
      if (chatRes.ok && chatData?.ok) channelOk = true;
      else channelErr = chatData?.description || `Telegram Chat HTTP ${chatRes.status}`;
    } catch (e) {
      channelErr = String(e?.message || e);
    }
  }

  const ok = Boolean(mtprotoOk || apiOk || channelOk);
  return {
    ok,
    status: ok ? "HEALTHY" : "ERROR",
    latencyMs: Date.now() - t0,
    error: ok ? null : [mtprotoErr, apiErr, channelErr].filter(Boolean).join(" · ") || "TeleDrive verification failed."
  };
}

async function telegramDeleteChannelMessage(botToken, chatId, messageId) {
  if (!botToken || !chatId || messageId == null) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/deleteMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, message_id: Number(messageId) })
    });
    const data = await res.json().catch(() => null);
    return Boolean(res.ok && data?.ok);
  } catch {
    return false;
  }
}

async function deleteTeleDriveRemoteObject(env, row) {
  if (!row) return;
  const tdCfg = await getTeleDriveConfig(env).catch(() => null);
  const tgCfg = await getTelegramConfig(env).catch(() => null);
  const remoteFileId = String(row.teledriveFileId || "").trim();
  const mtRef = parseMtprotoFileRef(remoteFileId);
  if (mtRef && tdCfg?.hasMtproto) {
    await mtprotoDeleteMessage({
      apiId: tdCfg.apiId,
      apiHash: tdCfg.apiHash,
      sessionString: tdCfg.sessionString,
      channelId: mtRef.channelId,
      msgId: mtRef.msgId
    }).catch(() => false);
    if (row.previewMsgId != null && Number(row.previewMsgId) > 0 && Number(row.previewMsgId) !== Number(mtRef.msgId)) {
      await mtprotoDeleteMessage({
        apiId: tdCfg.apiId,
        apiHash: tdCfg.apiHash,
        sessionString: tdCfg.sessionString,
        channelId: row.remoteChannelId || mtRef.channelId,
        msgId: Number(row.previewMsgId)
      }).catch(() => false);
    }
    return;
  }
  if (remoteFileId && !remoteFileId.startsWith("tgmsg:") && tdCfg?.endpointUrl && tdCfg?.apiToken && !isBuiltInTeleDriveEndpoint(tdCfg.endpointUrl) && isValidTeleCloudEndpoint(tdCfg.endpointUrl)) {
    const delUrl = tdCfg.edition === "teldrive"
      ? `${tdCfg.endpointUrl}/api/files/delete`
      : `${tdCfg.endpointUrl}/api/v1/files/${encodeURIComponent(remoteFileId)}`;
    try {
      await fetch(delUrl, {
        method: tdCfg.edition === "teldrive" ? "POST" : "DELETE",
        headers: {
          Authorization: `Bearer ${tdCfg.apiToken}`,
          ...(tdCfg.edition === "teldrive" ? { "content-type": "application/json" } : {})
        },
        ...(tdCfg.edition === "teldrive" ? { body: JSON.stringify({ ids: [remoteFileId] }) } : {})
      });
    } catch {}
  }
  const msgId = row.remoteMsgId ?? row.telegramMessageId;
  const chId = row.remoteChannelId || tdCfg?.channelId || tgCfg?.chatId;
  const token = tdCfg?.botToken || tgCfg?.botToken;
  if (token && chId && msgId != null) {
    await telegramDeleteChannelMessage(token, chId, msgId);
  }
  if (token && chId && row.previewMsgId != null && Number(row.previewMsgId) > 0) {
    await telegramDeleteChannelMessage(token, chId, Number(row.previewMsgId));
  }
}

async function uploadBlobToTelegramBotApi(env, tdCfg, { blob, fileName, mimeType, sha256Hash = "" }) {
  const tgCfg = await getTelegramConfig(env).catch(() => ({ botToken: "", chatId: "" }));
  const botToken = String(tdCfg?.botToken || tgCfg.botToken || env?.TELEGRAM_BOT_TOKEN || "").trim();
  const rawTdChat = String(tdCfg?.channelId || "").trim();
  const rawTgChat = String(tgCfg.chatId || env?.TELEGRAM_STORAGE_CHAT_ID || "").trim();
  // Telegram Bot API cannot post to "me" (Saved Messages); prefer a real numeric/channel chat ID.
  const chatId = rawTdChat && rawTdChat !== "me" ? rawTdChat : rawTgChat && rawTgChat !== "me" ? rawTgChat : "";
  if (!botToken || !chatId) {
    throw new Error("የTelegram Bot Token እና የማከማቻ Channel/Chat ID አልተዋቀሩም። እባክዎ በAdmin Settings → Telegram Vault ውስጥ ያዋቅሩ (ለ20 MB በላይ Browser-Direct OTP ይጠቀሙ)።");
  }
  const docBlob = blob instanceof Blob ? blob : new Blob([blob], { type: mimeType || "application/octet-stream" });
  const primaryMethod = detectTelegramUploadMethod(fileName, mimeType || docBlob.type, docBlob.size);
  const methods = primaryMethod.endpoint === "sendDocument" ? [primaryMethod] : [primaryMethod, { endpoint: "sendDocument", field: "document" }];
  const caption = `${String(fileName || "").slice(0, 900)}${sha256Hash ? ` | sha256:${String(sha256Hash).slice(0, 16)}` : ""}`;
  let lastError = null;
  for (const methodCfg of methods) {
    try {
      const form = new FormData();
      form.append("chat_id", chatId);
      form.append("caption", caption);
      form.append(methodCfg.field, docBlob, fileName);
      const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/${methodCfg.endpoint}`, {
        method: "POST",
        body: form
      });
      const raw = await res.text().catch(() => "");
      let data = null;
      try { data = raw ? JSON.parse(raw) : null; } catch {}
      const fid = extractTelegramFileId(data?.result);
      if (res.ok && data?.ok && fid) {
        const telegramFileId = String(fid);
        const remoteMsgId = data?.result?.message_id != null ? Number(data.result.message_id) : null;
        return {
          teledriveFileId: `tgmsg:${remoteMsgId || telegramFileId}`,
          telegramFileId,
          remoteChannelId: chatId,
          remoteMsgId,
          sha256Hash: sha256Hash || null
        };
      }
      const desc = data?.description || `HTTP ${res.status}`;
      lastError = new Error(`Telegram (${methodCfg.endpoint}) ስህተት: ${desc}`);
      // Don't retry sendDocument if chat/token itself is invalid
      if (res.status === 401 || res.status === 404 || /chat not found|unauthorized|not a member|forbidden|FILE_TOO_BIG|too big/i.test(desc)) {
        break;
      }
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error("ወደ Telegram መጫን አልተሳካም።");
}

async function uploadToTeleDriveStorage(env, tdCfg, { blob, fileName, mimeType, sha256Hash }, _requestOrigin = "") {
  return uploadBlobToTelegramBotApi(env, tdCfg, { blob, fileName, mimeType, sha256Hash });
}

async function streamTeleDriveResponse(request, env, target, type, filename, requestOrigin = "") {
  const fileId = String(target?.teledriveFileId || "").trim();
  const tdCfg = await getTeleDriveConfig(env).catch(() => null);
  const contentType = target?.mimeType || mimeFor(filename);

  const mtRef = parseMtprotoFileRef(fileId) ||
    (tdCfg?.hasMtproto && target?.remoteMsgId && (target?.remoteChannelId || tdCfg.channelId)
      ? { channelId: String(target.remoteChannelId || tdCfg.channelId), msgId: Number(target.remoteMsgId) }
      : null);

  if (mtRef && tdCfg?.hasMtproto) {
    const rangeHeader = request.headers.get("range");
    let rangeStart = null;
    let rangeEnd = null;
    if (rangeHeader) {
      const m = rangeHeader.match(/bytes=(\d*)-(\d*)/);
      if (m) {
        rangeStart = m[1] ? Number(m[1]) : 0;
        rangeEnd = m[2] ? Number(m[2]) : null;
      }
    }
    const mtStream = await mtprotoOpenDownloadStream({
      apiId: tdCfg.apiId,
      apiHash: tdCfg.apiHash,
      sessionString: tdCfg.sessionString,
      channelId: mtRef.channelId,
      msgId: mtRef.msgId,
      rangeStart,
      rangeEnd
    });
    const headers = new Headers();
    headers.set("content-type", contentType || mtStream.mimeType);
    headers.set("content-disposition", disposition(type, filename));
    headers.set("cache-control", "private, no-store");
    headers.set("x-content-type-options", "nosniff");
    headers.set("content-security-policy", "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'");
    headers.set("accept-ranges", "bytes");
    headers.set("content-length", String(mtStream.end - mtStream.start + 1));
    if (mtStream.isPartial) {
      headers.set("content-range", `bytes ${mtStream.start}-${mtStream.end}/${mtStream.totalSize}`);
    }
    return new Response(mtStream.stream, { status: mtStream.isPartial ? 206 : 200, headers });
  }

  if (fileId && !fileId.startsWith("tgmsg:") && !fileId.startsWith("mtproto:") && tdCfg?.endpointUrl && tdCfg?.apiToken && !isBuiltInTeleDriveEndpoint(tdCfg.endpointUrl, requestOrigin) && isValidTeleCloudEndpoint(tdCfg.endpointUrl)) {
    const dlUrl = tdCfg.edition === "teldrive"
      ? `${tdCfg.endpointUrl}/api/files/${encodeURIComponent(fileId)}/stream/${encodeURIComponent(filename)}`
      : `${tdCfg.endpointUrl}/api/v1/files/download/${encodeURIComponent(fileId)}`;
    const rangeHeader = request.headers.get("range");
    const upstream = await fetch(dlUrl, {
      headers: {
        Authorization: `Bearer ${tdCfg.apiToken}`,
        ...(rangeHeader ? { Range: rangeHeader } : {})
      }
    }).catch(() => null);
    if (upstream && (upstream.ok || upstream.status === 206) && upstream.body) {
      const headers = new Headers();
      headers.set("content-type", upstream.headers.get("content-type") || contentType);
      headers.set("content-disposition", disposition(type, filename));
      headers.set("cache-control", "private, no-store");
      headers.set("x-content-type-options", "nosniff");
      headers.set("content-security-policy", "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'");
      headers.set("accept-ranges", upstream.headers.get("accept-ranges") || "bytes");
      const len = upstream.headers.get("content-length");
      if (len) headers.set("content-length", len);
      const cr = upstream.headers.get("content-range");
      if (cr) headers.set("content-range", cr);
      return new Response(upstream.body, { status: upstream.status, headers });
    }
  }
  const tgId = rowTelegramFileId(target);
  if (tgId) {
    const bytes = await telegramChunkBytes(env, tgId, isPdfMimeOrName(filename, contentType));
    return bytesRangeResponse(request, bytes, contentType, disposition(type, filename));
  }
  return null;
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

async function uploadBufferToDrive(env, { bytes, fileName, mimeType, deptId = "", grade = "", skipTelegram = false, preferredDriveId = null }) {
  const configs = await resolveDriveConfigs(env);
  if (!configs.length) throw new Error("የGoogle Drive ማገናኛ አልተዋቀረም።");
  const tgCfg = await getTelegramConfig(env);
  const shouldRelayTg = Boolean(!skipTelegram && tgCfg.telegramBackupEnabled && tgCfg.botToken && tgCfg.chatId && bytes.byteLength <= TELEGRAM_MAX_FILE_BYTES);
  const triedDriveIds = [];
  let lastError = null;

  for (let attempt = 0; attempt < configs.length; attempt++) {
    const sel = await selectDriveForUpload(env, bytes.byteLength, attempt === 0 ? preferredDriveId : null, triedDriveIds);
    if (sel.error || !sel.drive) break;
    const driveCfg = sel.drive;
    triedDriveIds.push(driveCfg.driveId);
    const targetFolderId = driveCfg.folderId || tgCfg.folderId || undefined;

    try {
      if (bytes.byteLength > 5 * 1024 * 1024) {
        const sess = await callDriveScript(env, driveCfg, { action: "createUploadSession", fileName, mimeType, fileSize: bytes.byteLength, folderId: targetFolderId, deptId, grade }).catch(() => null);
        if (sess?.uploadUrl) {
          const putRes = await fetch(sess.uploadUrl, { method: "PUT", headers: { "Content-Type": mimeType || "application/octet-stream", "Content-Length": String(bytes.byteLength) }, body: bytes });
          const data = await putRes.json().catch(() => null);
          if (putRes.ok && (data?.id || data?.fileId)) {
            const driveFileId = String(data.id || data.fileId);
            let telegramFileId = null, telegramMessageId = null, telegramBackedUpAt = null;
            if (shouldRelayTg) {
              const relay = await callDriveScript(env, driveCfg, { action: "relayToTelegram", fileId: driveFileId, botToken: tgCfg.botToken, chatId: tgCfg.chatId, fileName, mimeType }).catch(() => null);
              if (relay?.ok && relay.telegramFileId) {
                telegramFileId = String(relay.telegramFileId);
                telegramMessageId = relay.telegramMessageId != null ? Number(relay.telegramMessageId) : null;
                telegramBackedUpAt = relay.telegramBackedUpAt ? sqlDateTime(relay.telegramBackedUpAt) || now() : now();
              }
            }
            return { driveId: driveCfg.driveId, driveFileId, telegramFileId, telegramMessageId, telegramBackedUpAt };
          }
        }
      }
      if (bytes.byteLength <= TELEGRAM_MAX_FILE_BYTES) {
        const uploadedDirect = await callDriveScript(env, driveCfg, {
          action: "uploadBase64",
          fileName,
          mimeType,
          folderId: targetFolderId,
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
            telegramFileId: uploadedDirect?.telegramFileId ? String(uploadedDirect.telegramFileId) : null,
            telegramMessageId: uploadedDirect?.telegramMessageId != null ? Number(uploadedDirect.telegramMessageId) : null,
            telegramBackedUpAt: uploadedDirect?.telegramFileId ? (uploadedDirect.telegramBackedUpAt ? sqlDateTime(uploadedDirect.telegramBackedUpAt) || now() : now()) : null
          };
        }
      }
      const sess = await callDriveScript(env, driveCfg, { action: "createUploadSession", fileName, mimeType, fileSize: bytes.byteLength, folderId: targetFolderId, deptId, grade }).catch(() => null);
      if (sess?.uploadUrl) {
        const putRes = await fetch(sess.uploadUrl, { method: "PUT", headers: { "Content-Type": mimeType || "application/octet-stream", "Content-Length": String(bytes.byteLength) }, body: bytes });
        const data = await putRes.json().catch(() => null);
        if (putRes.ok && (data?.id || data?.fileId)) {
          return { driveId: driveCfg.driveId, driveFileId: String(data.id || data.fileId), telegramFileId: null, telegramMessageId: null, telegramBackedUpAt: null };
        }
      }
      const uploaded = await callDriveScript(env, driveCfg, {
        action: "uploadBase64",
        fileName,
        mimeType,
        folderId: targetFolderId,
        deptId,
        grade,
        botToken: shouldRelayTg ? tgCfg.botToken : undefined,
        chatId: shouldRelayTg ? tgCfg.chatId : undefined,
        autoRelayToTelegram: shouldRelayTg,
        base64: base64FromBytes(bytes)
      });
      const fid = uploaded?.fileId || uploaded?.id;
      if (!fid) throw new Error(uploaded?.error || "Drive upload failed");
      return {
        driveId: driveCfg.driveId,
        driveFileId: String(fid),
        telegramFileId: uploaded?.telegramFileId ? String(uploaded.telegramFileId) : null,
        telegramMessageId: uploaded?.telegramMessageId != null ? Number(uploaded.telegramMessageId) : null,
        telegramBackedUpAt: uploaded?.telegramFileId ? (uploaded.telegramBackedUpAt ? sqlDateTime(uploaded.telegramBackedUpAt) || now() : now()) : null
      };
    } catch (e) {
      lastError = e;
      await logHealthEvent(env, { stage: "GAS_DRIVE_UPLOAD", targetNode: driveCfg.driveId, message: `ችግሩ በ${driveCfg.label} (${driveCfg.driveId}) Upload ላይ ነው`, details: String(e?.message || e), statusCode: 502 });
    }
  }
  throw lastError || new Error("Drive upload failed across all configured Drive accounts.");
}

async function trashGoogleDriveFile(env, row) {
  await deleteTeleCloudObject(env, row).catch(() => {});
  if (Array.isArray(row?.storageChunks)) {
    for (const c of row.storageChunks) {
      if (c?.kvBlobKey) await kvDeleteChunkBytes(env, c.kvBlobKey).catch(() => {});
    }
  }
  const ids = [...new Set([...(Array.isArray(row?.storageChunks) ? row.storageChunks.map((x) => x?.googleDriveFileId).filter(Boolean) : []), ...(Array.isArray(row?.googleDriveFileIds) ? row.googleDriveFileIds.filter(Boolean) : []), extractGoogleDriveFileId(row)].filter(Boolean))];
  const cfg = await getDriveConfigForId(env, row?.driveId || null);
  if (!cfg) return;
  const tgCfg = await getTelegramConfig(env).catch(() => null);
  for (const fileId of ids) {
    try { await callDriveScript(env, cfg, { action: "delete", fileId, folderId: tgCfg?.folderId || undefined }); } catch {}
  }
}

async function persistTelegramPartsOnStageAndRecords(env, uploadId, partsList, meta = {}) {
  const tgIds = partsList.map((p) => p.telegramFileId || null);
  const primaryTgId = tgIds.find(Boolean) || meta.telegramFileId || null;
  const tgPermanent = partsList.length > 0 && partsList.every((p) => Boolean(p?.telegramFileId));
  const msgId = meta.telegramMessageId != null ? Number(meta.telegramMessageId) : null;
  const backedAt = meta.telegramBackedUpAt || (primaryTgId ? now() : null);
  const key = "upload:" + uploadId, raw = await kvGet(env, key);
  let stage = parsePayload(raw);
  if (stage) {
    stage.telegramParts = partsList;
    stage.telegramPartCount = partsList.length;
    stage.telegramFileIds = tgIds;
    if (primaryTgId) stage.telegramFileId = primaryTgId;
    if (msgId != null) stage.telegramMessageId = msgId;
    if (backedAt) stage.telegramBackedUpAt = backedAt;
    stage.backupStatus = meta.backupStatus || computeBackupStatus(stage);
    await kvPut(env, key, JSON.stringify(stage), { expirationTtl: 86400 });
  }
  for (const table of ["resources", "materials", "reports"]) {
    const rows = await all(env, table), row = rows.find((item) => item.uploadId === uploadId);
    if (row) {
      row.telegramParts = partsList;
      row.telegramFileIds = tgIds;
      row.telegramPermanent = tgPermanent;
      if (primaryTgId) row.telegramFileId = primaryTgId;
      if (msgId != null) row.telegramMessageId = msgId;
      if (backedAt) row.telegramBackedUpAt = backedAt;
      row.backupStatus = meta.backupStatus || computeBackupStatus(row);
      await put(env, table, row);
    }
  }
}

async function rehydrateTelegramToDrive(env, target, entityTable, filename, contentType) {
  const tgParts = Array.isArray(target.telegramParts) ? target.telegramParts : [];
  let tgIds = tgParts.length > 0 ? tgParts.map((p) => p.telegramFileId).filter(Boolean) : (Array.isArray(target.telegramFileIds) ? target.telegramFileIds.filter(Boolean) : []);
  if (!tgIds.length && target.telegramFileId) tgIds = [String(target.telegramFileId)];
  if (!tgIds.length && Array.isArray(target.storageChunks)) {
    tgIds = target.storageChunks
      .slice()
      .sort((a, b) => Number(a?.chunkIndex || 0) - Number(b?.chunkIndex || 0))
      .map((c) => c?.telegramFileId)
      .filter(Boolean);
  }
  if (!tgIds.length) return null;
  const buffers = [];
  for (const fid of tgIds) {
    buffers.push(await telegramChunkBytes(env, fid, false));
  }
  const totalLen = buffers.reduce((s, b) => s + b.byteLength, 0);
  const combined = new Uint8Array(totalLen);
  let offset = 0;
  for (const b of buffers) { combined.set(b, offset); offset += b.byteLength; }

  const driveConfigs = await resolveDriveConfigs(env).catch(() => []);
  if (driveConfigs.length > 0) {
    try {
      const reuploaded = await uploadBufferToDrive(env, {
        bytes: combined,
        fileName: filename,
        mimeType: contentType,
        deptId: target.department || "",
        grade: target.targetGrade ? String(target.targetGrade) : "",
        skipTelegram: true
      });
      if (entityTable && target.id != null) {
        target.driveId = reuploaded.driveId;
        target.googleDriveFileIds = [reuploaded.driveFileId];
        target.storageChunks = [{ chunkIndex: 0, byteLength: totalLen, driveId: reuploaded.driveId, googleDriveFileId: reuploaded.driveFileId, telegramFileId: tgIds[0] || null }];
        target.expiresAt = Date.now() + FILE_TTL_MS;
        await put(env, entityTable, target);
      }
    } catch {}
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

async function streamTeleCloudResponse(request, env, target, type, filename) {
  const objectKey = String(target?.telecloudObjectKey || "").trim();
  if (!objectKey) return null;
  const cfg = await getTeleCloudConfig(env).catch(() => null);
  if (!cfg || !cfg.configured) return null;
  const targetCfg = target?.telecloudBucket ? { ...cfg, bucketName: String(target.telecloudBucket) } : cfg;
  const contentType = target?.mimeType || mimeFor(filename);
  const presignedGet = await presignTeleCloudS3Url(targetCfg, {
    method: "GET",
    objectKey,
    expiresSeconds: 900,
    queryParams: { "response-content-disposition": disposition(type, filename) }
  });
  const rangeHeader = request.headers.get("range");
  const upstream = await fetch(presignedGet, {
    method: "GET",
    ...(rangeHeader ? { headers: { Range: rangeHeader } } : {})
  });
  if (!upstream.ok && upstream.status !== 206) return null;
  const headers = new Headers();
  headers.set("content-type", upstream.headers.get("content-type") || contentType);
  headers.set("content-disposition", disposition(type, filename));
  headers.set("cache-control", "private, no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("content-security-policy", "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'");
  headers.set("accept-ranges", upstream.headers.get("accept-ranges") || "bytes");
  const len = upstream.headers.get("content-length");
  if (len) headers.set("content-length", len);
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) headers.set("content-range", contentRange);
  return new Response(upstream.body, { status: upstream.status, headers });
}

async function storedFileResponse(request, env, target, type, filename, entityTable = null) {
  const url = new URL(request.url);
  if (url.searchParams.get("companion") === "1" && target?.previewMsgId) {
    const tdCfg = await getTeleDriveConfig(env).catch(() => null);
    const chId = String(target.remoteChannelId || tdCfg?.channelId || "me");
    const isMediaCompanion = fileClass(filename, target.mimeType) === "video" || fileClass(filename, target.mimeType) === "audio";
    const companionName = isMediaCompanion ? `${filename}.preview.mp4` : `${filename}.preview.pdf`;
    const companionMime = isMediaCompanion ? "video/mp4" : "application/pdf";
    try {
      const tdRes = await streamTeleDriveResponse(
        request,
        env,
        {
          ...target,
          teledriveFileId: `mtproto:${chId}:${Number(target.previewMsgId)}`,
          remoteChannelId: chId,
          remoteMsgId: Number(target.previewMsgId),
          mimeType: companionMime
        },
        type,
        companionName,
        url.origin
      );
      if (tdRes) return tdRes;
    } catch {}
  }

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

  const preferTeleDrive = isTeleDriveOwnedRecord(target) || url.searchParams.get("source") === "teledrive";
  const preferTeleCloud = url.searchParams.get("source") === "telecloud" || Boolean(target.telecloudObjectKey);
  const driveIds = [...new Set([...(Array.isArray(target.storageChunks) ? target.storageChunks.map((c) => c?.googleDriveFileId).filter(Boolean) : []), ...(Array.isArray(target.googleDriveFileIds) ? target.googleDriveFileIds.filter(Boolean) : []), extractGoogleDriveFileId(target)].filter(Boolean))];
  const contentType = target.mimeType || mimeFor(filename);
  const expectPdf = isPdfMimeOrName(filename, contentType);

  if (preferTeleDrive) {
    try {
      const tdRes = await streamTeleDriveResponse(request, env, target, type, filename, url.origin);
      if (tdRes) return tdRes;
    } catch {}
  }

  if (preferTeleCloud && (!driveIds.length || url.searchParams.get("source") === "telecloud")) {
    try {
      const tcRes = await streamTeleCloudResponse(request, env, target, type, filename);
      if (tcRes) return tcRes;
    } catch {}
  }

  if (!driveIds.length) {
    if (target.telecloudObjectKey) {
      try {
        const tcRes = await streamTeleCloudResponse(request, env, target, type, filename);
        if (tcRes) return tcRes;
      } catch {}
    }
    if (isTeleDriveOwnedRecord(target)) {
      return err("ይህ TeleDrive ፋይል አልተገኘም።", 404);
    }
    // Serve Portal KV + Telegram stored fallback chunks (supports mixed KV/Telegram multi-chunk streaming & Range)
    const portalChunks = Array.isArray(target.storageChunks)
      ? target.storageChunks
          .filter((c) => Boolean(c?.kvBlobKey || c?.telegramFileId))
          .sort((a, b) => Number(a.chunkIndex) - Number(b.chunkIndex))
      : [];
    if (portalChunks.length > 0) {
      const readPortalChunkBytes = async (chunkMeta, checkPdf = false) => {
        if (chunkMeta?.kvBlobKey) {
          const kvBytes = await kvGetChunkBytes(env, chunkMeta.kvBlobKey).catch(() => null);
          if (kvBytes) {
            if (checkPdf && !hasPdfSignature(kvBytes)) throw new Error("INVALID_PDF_SIGNATURE");
            return kvBytes;
          }
        }
        if (chunkMeta?.telegramFileId) {
          return telegramChunkBytes(env, chunkMeta.telegramFileId, checkPdf);
        }
        return null;
      };
      if (portalChunks.length === 1) {
        let bytes = null;
        try {
          bytes = await readPortalChunkBytes(portalChunks[0], expectPdf);
        } catch (e) {
          if (String(e?.message || "") === "INVALID_PDF_SIGNATURE") {
            return err("ፋይሉ ትክክለኛ የPDF ቅርጸት የለውም።", 502);
          }
          bytes = null;
        }
        if (bytes) {
          return bytesRangeResponse(request, bytes, contentType, disposition(type, filename));
        }
      } else {
        const totalSize = portalChunks.reduce((s, c) => s + Number(c.byteLength || 0), 0);
        const range = request.headers.get("range");
        let start = 0;
        let end = totalSize > 0 ? totalSize - 1 : 0;
        let isPartial = false;
        if (range && totalSize > 0) {
          const match = range.match(/bytes=(\d*)-(\d*)/);
          if (match) {
            start = match[1] ? Number(match[1]) : 0;
            end = match[2] ? Math.min(totalSize - 1, Number(match[2])) : totalSize - 1;
            isPartial = start >= 0 && start <= end && end < totalSize;
          }
        }
        let streamIdx = 0;
        let streamOffset = 0;
        const stream = new ReadableStream({
          async pull(controller) {
            try {
              while (streamIdx < portalChunks.length) {
                const c = portalChunks[streamIdx++];
                const chunkLen = Number(c.byteLength || 0);
                const chunkEnd = streamOffset + chunkLen - 1;
                if (totalSize > 0 && chunkLen > 0 && chunkEnd < start) {
                  streamOffset += chunkLen;
                  continue;
                }
                if (totalSize > 0 && streamOffset > end) {
                  controller.close();
                  return;
                }
                const bytes = await readPortalChunkBytes(c, false);
                if (!bytes) throw new Error("Missing portal storage chunk");
                const sliceStart = Math.max(0, start - streamOffset);
                const sliceEnd = totalSize > 0 ? Math.min(bytes.byteLength, end - streamOffset + 1) : bytes.byteLength;
                streamOffset += bytes.byteLength;
                if (sliceEnd > sliceStart) {
                  controller.enqueue(bytes.subarray(sliceStart, sliceEnd));
                  return;
                }
              }
              controller.close();
            } catch (e) {
              controller.error(e);
            }
          }
        });
        const headers = {
          "content-type": contentType,
          "content-disposition": disposition(type, filename),
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'",
          "accept-ranges": "bytes",
          ...(totalSize > 0 ? { "content-length": String(isPartial ? end - start + 1 : totalSize) } : {}),
          ...(isPartial ? { "content-range": `bytes ${start}-${end}/${totalSize}` } : {})
        };
        return new Response(stream, { status: isPartial ? 206 : 200, headers });
      }
    }
    // Attempt Telegram-to-Drive Re-hydration (or direct Telegram stream) if permanent Telegram parts exist
    try {
      const rehydrated = await rehydrateTelegramToDrive(env, target, entityTable, filename, contentType);
      if (rehydrated) return bytesRangeResponse(request, rehydrated, contentType, disposition(type, filename));
    } catch {}
    return err("ይህ ፋይል በማከማቻ ውስጥ አልተገኘም።", 404);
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
    // Fallback to TeleCloud full unsplit object if present!
    if (target.telecloudObjectKey) {
      try {
        const tcRes = await streamTeleCloudResponse(request, env, target, type, filename);
        if (tcRes) return tcRes;
      } catch {}
    }
    // Auto Re-hydrate / serve from permanent Telegram Vault whenever Drive fails or expires!
    try {
      const rehydrated = await rehydrateTelegramToDrive(env, target, entityTable, filename, contentType);
      if (rehydrated) return bytesRangeResponse(request, rehydrated, contentType, disposition(type, filename));
    } catch {}
    if (error instanceof DriveFileDeletedError) {
      if (entityTable && target?.id != null) await remove(env, entityTable, target.id);
      return err("ፋይሉ ከGoogle Drive ስለተሰረዘ ከስርዓቱም ተሰርዟል።", 404);
    }
    return err("ፋይሉን ማውረድ አልተቻለም።", 502);
  }
}

function publicFileRecord(row, kind) {
  const { storageChunks, telegramFileIds, telegramFileId, googleDriveFileIds, googleDriveFileId, telegramParts, ...safe } = row;
  const download = `/api/files/download?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(row.id)}`;
  const hasDrive = Boolean(
    extractGoogleDriveFileId(row) ||
    (Array.isArray(storageChunks) && storageChunks.some((c) => Boolean(c?.googleDriveFileId)))
  );
  const resolvedTgId = rowTelegramFileId(row);
  const hasTelegram = Boolean(resolvedTgId);
  const hasTeleCloud = Boolean(typeof row.telecloudObjectKey === "string" && row.telecloudObjectKey.trim());
  const hasTeleDrive = isTeleDriveOwnedRecord(row);
  const providerId = row.providerId || (hasTeleDrive ? "TELEDRIVE" : hasTeleCloud ? "TELECLOUD" : hasDrive ? "DRIVE" : hasTelegram ? "TELEGRAM_BOT" : "DRIVE");
  const retentionPolicy = row.retentionPolicy || (hasTeleDrive || hasTeleCloud || row.storageMode === "telegram_perm" || row.storageMode === "both_redundant" || row.expiresAt === null ? "UNTIL_UPLOADER_DELETED" : "TEMP_21_DAYS");
  const backupMeta = {
    driveBackedUp: hasDrive,
    telegramBackedUp: hasTelegram,
    telegramMessageId: row.telegramMessageId != null ? Number(row.telegramMessageId) : null,
    telegramBackedUpAt: row.telegramBackedUpAt || null,
    telecloudBackedUp: hasTeleCloud,
    telecloudBucket: row.telecloudBucket || null,
    telecloudObjectKey: row.telecloudObjectKey || null,
    telecloudEtag: row.telecloudEtag || null,
    telecloudSizeBytes: row.telecloudSizeBytes != null ? Number(row.telecloudSizeBytes) : null,
    teledriveBackedUp: hasTeleDrive,
    teledriveFileId: row.teledriveFileId || null,
    providerId,
    providerEdition: row.providerEdition || null,
    storageMode: row.storageMode || null,
    retentionPolicy,
    expiresAt: retentionPolicy === "UNTIL_UPLOADER_DELETED" ? null : (row.expiresAt ?? null),
    remoteChannelId: row.remoteChannelId || null,
    remoteMsgId: row.remoteMsgId != null ? Number(row.remoteMsgId) : null,
    previewMsgId: row.previewMsgId != null ? Number(row.previewMsgId) : null,
    previewCompanionUrl: row.previewMsgId ? `/api/files/preview?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(row.id)}&companion=1` : null,
    sha256Hash: row.sha256Hash || null,
    backupStatus: computeBackupStatus(row),
    restoreUrl: hasTelegram ? `/api/files/telegram-restore?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(row.id)}` : null
  };
  if (kind === "report") return { ...safe, ...backupMeta, pdfUrl: row.pdfName ? download : null };
  const safeTelegramParts = Array.isArray(telegramParts) && telegramParts.length > 0
    ? telegramParts.slice().sort((a, b) => Number(a.partIndex) - Number(b.partIndex)).map((p) => ({
        partIndex: Number(p.partIndex),
        partLabel: String(p.partLabel || p.partFilename || `Part ${Number(p.partIndex) + 1}`),
        partFilename: preserveFileName(p.partFilename || row.fileName),
        previewUrl: `/api/files/preview?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(row.id)}&tgPart=${encodeURIComponent(p.partIndex)}`,
        downloadUrl: `/api/files/download?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(row.id)}&tgPart=${encodeURIComponent(p.partIndex)}`
      }))
    : undefined;
  return { ...safe, ...backupMeta, fileUrl: download, ...(safeTelegramParts ? { telegramParts: safeTelegramParts } : {}) };
}

async function createStoredFile(env, body, actor) {
  const uploadId = String(body.uploadId || "").trim();
  if (!uploadId) {
    const drive = String(body.googleDriveFileId || "").trim();
    const name = safeName(body.originalFileName || "");
    if (!name || !drive) return null;
    const mime = body.mimeType || mimeFor(name);
    return { fileUrl: "", fileName: name, resourceType: resourceType(name, mime, body.resourceType || body.fileType), storageChunks: [{ chunkIndex: 0, byteLength: 0, telegramFileId: null, googleDriveFileId: drive }], telegramParts: [], telegramFileId: null, telegramMessageId: null, telegramBackedUpAt: null, telecloudBucket: null, telecloudObjectKey: null, telecloudEtag: null, telecloudSizeBytes: null, teledriveFileId: null, providerId: "DRIVE", providerEdition: null, retentionPolicy: "TEMP_21_DAYS", remoteChannelId: null, remoteMsgId: null, previewMsgId: null, sha256Hash: null, backupStatus: "drive_only", uploadId: null, driveId: body.driveId || "D1", storageMode: body.storageMode || "dual" };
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
  const primaryTgId = stage.telegramFileId || telegramParts.find((p) => p?.telegramFileId)?.telegramFileId || null;
  const resolvedMode = stage.storageMode || body.storageMode || "dual";
  const resolvedProviderId = stage.providerId || (resolvedMode === "teledrive" ? "TELEDRIVE" : stage.telecloudObjectKey ? "TELECLOUD" : "DRIVE");
  const resolvedRetention = stage.retentionPolicy || (resolvedProviderId === "TELEDRIVE" || resolvedMode === "teledrive" || resolvedMode === "telecloud" || resolvedMode === "both_redundant" || resolvedMode === "telegram_perm" || Boolean(stage.telecloudObjectKey) ? "UNTIL_UPLOADER_DELETED" : "TEMP_21_DAYS");
  return {
    fileUrl: "",
    fileName: name,
    fileSize: Number(stage.fileSize || 0),
    mimeType: mime,
    resourceType: resourceType(name, mime, body.resourceType || body.fileType),
    storageChunks: Array.isArray(stage.chunks) ? stage.chunks : [],
    telegramParts,
    telegramFileId: primaryTgId,
    telegramMessageId: stage.telegramMessageId ?? null,
    telegramBackedUpAt: stage.telegramBackedUpAt ?? (primaryTgId ? now() : null),
    telecloudBucket: stage.telecloudBucket ?? null,
    telecloudObjectKey: stage.telecloudObjectKey ?? null,
    telecloudEtag: stage.telecloudEtag ?? null,
    telecloudSizeBytes: stage.telecloudSizeBytes != null ? Number(stage.telecloudSizeBytes) : null,
    teledriveFileId: stage.teledriveFileId ?? null,
    providerId: resolvedProviderId,
    providerEdition: stage.providerEdition ?? null,
    retentionPolicy: resolvedRetention,
    remoteChannelId: stage.remoteChannelId ?? null,
    remoteMsgId: stage.remoteMsgId ?? null,
    previewMsgId: stage.previewMsgId ?? null,
    sha256Hash: stage.sha256Hash ?? null,
    backupStatus: computeBackupStatus({ ...stage, telegramFileId: primaryTgId }),
    uploadId,
    driveId: stage.driveId || (resolvedProviderId === "TELEDRIVE" ? "TELEDRIVE" : stage.telecloudObjectKey ? "TELECLOUD" : "D1"),
    storageMode: resolvedMode
  };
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

async function savePortalOrTelegramChunk(env, actor, {
  uploadId,
  chunkIndex,
  totalChunks,
  effectiveChunkSize,
  fileSize,
  originalName,
  mimeType,
  bytes,
  stage,
  body,
  fallbackUsed = false
}) {
  const stageKey = "upload:" + uploadId;
  const tgCfg = await getTelegramConfig(env).catch(() => ({ botToken: "", chatId: "" }));
  const useTelegram = Boolean(
    tgCfg.botToken &&
      tgCfg.chatId &&
      body?.storageMode !== "gdrive_temp" &&
      !body?.skipTelegram &&
      totalChunks === 1 &&
      bytes.byteLength <= TELEGRAM_MAX_FILE_BYTES
  );
  let tgFileId = null;
  let tgMsgId = null;
  let tgBackedAt = null;
  if (useTelegram) {
    try {
      const storedTg = await telegramStoreChunkWithMeta(env, { blob: new Blob([bytes], { type: mimeType }), fileName: originalName, mimeType });
      tgFileId = storedTg.fileId;
      tgMsgId = storedTg.messageId ?? null;
      tgBackedAt = storedTg.backedUpAt ?? now();
    } catch {}
  }

  let kvBlobKey = null;
  if (!tgFileId) {
    kvBlobKey = `${stageKey}:blob:${chunkIndex}`;
    await kvPutChunkBytes(env, kvBlobKey, bytes);
  }

  const chunkRecord = {
    chunkIndex,
    byteLength: bytes.byteLength,
    driveId: tgFileId ? "TELEGRAM" : "KV",
    googleDriveFileId: null,
    telegramFileId: tgFileId,
    kvBlobKey
  };
  await kvPut(env, `${stageKey}:chunk:${chunkIndex}`, JSON.stringify(chunkRecord), { expirationTtl: 86400 });

  const existingChunks = Array.isArray(stage?.chunks) ? stage.chunks.filter((c) => c && c.chunkIndex !== chunkIndex) : [];
  const nextChunks = [...existingChunks, chunkRecord].sort((a, b) => a.chunkIndex - b.chunkIndex);
  const allTgIds = nextChunks.map((c) => c.telegramFileId || null).filter(Boolean);
  const providerId = allTgIds.length > 0 ? "TELEGRAM_BOT" : "PORTAL_KV";
  const storageMode = allTgIds.length > 0 ? "telegram_perm" : "kv_local";
  const backupStatus = allTgIds.length > 0 ? "telegram_backed_up" : "portal_saved";
  const nextStage = {
    ...(stage || {}),
    uploadId,
    userId: actor.id,
    originalName,
    mimeType,
    fileSize,
    totalChunks,
    chunkSizeBytes: effectiveChunkSize,
    driveId: providerId,
    providerId,
    storageMode,
    retentionPolicy: "UNTIL_UPLOADER_DELETED",
    googleDriveFileId: null,
    telegramFileId: allTgIds[0] || stage?.telegramFileId || null,
    telegramMessageId: tgMsgId ?? stage?.telegramMessageId ?? null,
    telegramBackedUpAt: tgBackedAt ?? stage?.telegramBackedUpAt ?? null,
    telegramFileIds: nextChunks.map((c) => c.telegramFileId || null),
    telegramParts: totalChunks === 1 && allTgIds[0]
      ? [{ partIndex: 0, partLabel: originalName, partFilename: originalName, telegramFileId: allTgIds[0] }]
      : (stage?.telegramParts || []),
    telegramPartCount: totalChunks === 1 && allTgIds[0] ? 1 : (stage?.telegramPartCount || 0),
    telegramPermanent: totalChunks === 1 && Boolean(allTgIds[0]),
    backupStatus,
    chunks: nextChunks,
    createdAt: stage?.createdAt || Date.now()
  };
  await kvPut(env, stageKey, JSON.stringify(nextStage), { expirationTtl: 86400 });
  return json({
    ok: true,
    chunkIndex,
    fileId: `${uploadId}:${chunkIndex}`,
    googleDriveFileId: null,
    driveId: providerId,
    providerId,
    storageMode,
    telegramFileId: tgFileId,
    telegramMessageId: tgMsgId,
    backupStatus,
    fallbackUsed
  });
}

async function uploadChunkCore(env, actor, body, options = {}) {
  const blob = body.file;
  const uploadId = String(body.uploadId || "").trim(), chunkIndex = Number(body.chunkIndex), totalChunks = Number(body.totalChunks), fileSize = Number(body.fileSize);
  const requestedChunkSize = body.chunkSize != null && body.chunkSize !== "" ? Number(body.chunkSize) : UPLOAD_CHUNK_SIZE;
  const originalName = preserveFileName(body.originalName || body.originalFileName || blob?.name), mimeType = String(body.mimeType || blob?.type || mimeFor(originalName)).trim();
  const allowLargeTd = Boolean(
    body?.allowLargeTeledrive === "1" ||
      body?.allowLargeTeledrive === true ||
      options?.fallbackToPortal ||
      body?.fallback === "portal" ||
      body?.storageMode === "teledrive"
  );
  const validation = validateUpload(originalName, mimeType, fileSize, { allowLargeTeledrive: allowLargeTd });
  if (validation.error) return err(validation.error, 413);
  if (
    !blob ||
    typeof blob.arrayBuffer !== "function" ||
    !/^[A-Za-z0-9_-]{16,80}$/.test(uploadId) ||
    !Number.isInteger(chunkIndex) ||
    !Number.isInteger(totalChunks) ||
    !Number.isSafeInteger(fileSize) ||
    !Number.isInteger(requestedChunkSize) ||
    requestedChunkSize < 65536 ||
    requestedChunkSize > UPLOAD_CHUNK_SIZE ||
    fileSize <= 0 ||
    totalChunks !== Math.ceil(fileSize / requestedChunkSize) ||
    chunkIndex < 0 ||
    chunkIndex >= totalChunks
  ) {
    return err("የፋይል ክፍሉ መረጃ ትክክል አይደለም።", 400);
  }
  const effectiveChunkSize = requestedChunkSize;
  if (blob.size > effectiveChunkSize) return err("Upload chunk exceeds negotiated chunk size limit.", 413);
  const stageKey = "upload:" + uploadId;
  const stage = parsePayload(await kvGet(env, stageKey));
  if (
    stage &&
    (stage.userId !== actor.id ||
      stage.fileSize !== fileSize ||
      stage.totalChunks !== totalChunks ||
      (stage.chunkSizeBytes || UPLOAD_CHUNK_SIZE) !== effectiveChunkSize ||
      stage.originalName !== originalName)
  ) {
    return err("ይህ የመጫኛ መለያ ከዚህ ፋይል ጋር አይዛመድም።", 409);
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (chunkIndex === 0) {
    const magicErr = verifyUploadMagicBytes(originalName, mimeType, bytes);
    if (magicErr) return err(magicErr, 400);
  }

  const driveConfigs = await resolveDriveConfigs(env);
  const forcePortalFallback = Boolean(
    options?.fallbackToPortal ||
      body?.fallback === "portal" ||
      body?.storageMode === "kv_local" ||
      body?.storageMode === "telegram_perm" ||
      stage?.driveId === "TELEGRAM_BOT" ||
      stage?.driveId === "PORTAL_KV"
  );
  if (!driveConfigs.length || forcePortalFallback) {
    return savePortalOrTelegramChunk(env, actor, {
      uploadId,
      chunkIndex,
      totalChunks,
      effectiveChunkSize,
      fileSize,
      originalName,
      mimeType,
      bytes,
      stage,
      body,
      fallbackUsed: forcePortalFallback && driveConfigs.length > 0
    });
  }

  try {
    let driveId = stage?.driveId || body.preferredDriveId || null;
    if (!driveId || driveId === "TELEGRAM_BOT" || driveId === "PORTAL_KV") {
      const sel = await selectDriveForUpload(env, fileSize);
      if (sel.error || !sel.drive) {
        throw new Error(sel.error || "Google Drive አልተዋቀረም።");
      }
      driveId = sel.drive.driveId;
    }
    const driveCfg = await getDriveConfigForId(env, driveId);
    if (!driveCfg) throw new Error("Google Drive አልተዋቀረም።");

    let googleDriveFileId = null;
    if (totalChunks === 1) {
      const uploaded = await uploadBufferToDrive(env, {
        bytes,
        fileName: originalName,
        mimeType,
        deptId: body.deptId || actor.department || "",
        grade: body.grade || "",
        skipTelegram: body.storageMode === "gdrive_temp" || Boolean(body.skipTelegram),
        preferredDriveId: driveId
      });
      googleDriveFileId = uploaded.driveFileId; driveId = uploaded.driveId;
      const tgId = uploaded.telegramFileId || null;
      const tgMsgId = uploaded.telegramMessageId ?? null;
      const tgBackedAt = uploaded.telegramBackedUpAt ?? (tgId ? now() : null);
      const backupStatus = computeBackupStatus({ googleDriveFileIds: [googleDriveFileId], telegramFileId: tgId });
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
        telegramFileId: tgId,
        telegramMessageId: tgMsgId,
        telegramBackedUpAt: tgBackedAt,
        telegramFileIds: tgId ? [tgId] : [],
        telegramParts: tgId ? [{ partIndex: 0, partLabel: originalName, partFilename: originalName, telegramFileId: tgId }] : [],
        telegramPartCount: tgId ? 1 : 0,
        telegramStatus: tgId ? "sent" : undefined,
        backupStatus,
        chunks: [chunkRecord],
        createdAt: Date.now()
      }), { expirationTtl: 86400 });
      return json({ ok: true, chunkIndex: 0, fileId: googleDriveFileId, googleDriveFileId, driveId, telegramFileId: tgId, telegramMessageId: tgMsgId, backupStatus });
    }

    let driveUploadUrl = stage?.driveUploadUrl || null;
    if (chunkIndex === 0 && !driveUploadUrl) {
      const tgCfgForSess = await getTelegramConfig(env);
      const sess = await callDriveScript(env, driveCfg, { action: "createUploadSession", fileName: originalName, mimeType, fileSize, folderId: tgCfgForSess.folderId || undefined, deptId: body.deptId || "", grade: body.grade || "" }).catch(() => null);
      if (sess?.uploadUrl) driveUploadUrl = sess.uploadUrl;
    }
    if (!driveUploadUrl) throw new Error("የGoogle Drive መጫኛ ክፍለ-ጊዜ መፍጠር አልተቻለም።");

    const start = chunkIndex * effectiveChunkSize;
    const end = start + bytes.byteLength - 1;
    const putRes = await fetch(driveUploadUrl, { method: "PUT", headers: { "Content-Type": mimeType || "application/octet-stream", "Content-Length": String(bytes.byteLength), "Content-Range": `bytes ${start}-${end}/${fileSize}` }, body: bytes });
    if (chunkIndex < totalChunks - 1) {
      if (putRes.status !== 308 && !putRes.ok) throw new Error(`Google Drive chunked upload failed (HTTP ${putRes.status}).`);
      await kvPut(env, `${stageKey}:chunk:${chunkIndex}`, JSON.stringify({ chunkIndex, byteLength: bytes.byteLength, uploadedToDrive: true, driveId }), { expirationTtl: 86400 });
      await kvPut(env, stageKey, JSON.stringify({ uploadId, userId: actor.id, originalName, mimeType, fileSize, totalChunks, chunkSizeBytes: effectiveChunkSize, driveId, driveUploadUrl, createdAt: stage?.createdAt || Date.now() }), { expirationTtl: 86400 });
      return json({ ok: true, chunkIndex, fileId: `${uploadId}:${chunkIndex}`, driveId });
    }
    const data = await putRes.json().catch(() => null);
    if (!putRes.ok || !(data?.id || data?.fileId)) throw new Error(`Google Drive final chunk failed (HTTP ${putRes.status}).`);
    googleDriveFileId = String(data.id || data.fileId);
    const chunkRecord = { chunkIndex, byteLength: bytes.byteLength, uploadedToDrive: true, driveId, googleDriveFileId };
    await kvPut(env, `${stageKey}:chunk:${chunkIndex}`, JSON.stringify(chunkRecord), { expirationTtl: 86400 });
    await kvPut(env, stageKey, JSON.stringify({ uploadId, userId: actor.id, originalName, mimeType, fileSize, totalChunks, driveId, googleDriveFileId, chunks: [{ chunkIndex: 0, byteLength: fileSize, driveId, googleDriveFileId, telegramFileId: null }], createdAt: stage?.createdAt || Date.now() }), { expirationTtl: 86400 });
    return json({ ok: true, chunkIndex, fileId: googleDriveFileId, googleDriveFileId, driveId });
  } catch (driveErr) {
    if (chunkIndex === 0 || totalChunks === 1) {
      return savePortalOrTelegramChunk(env, actor, {
        uploadId,
        chunkIndex,
        totalChunks,
        effectiveChunkSize,
        fileSize,
        originalName,
        mimeType,
        bytes,
        stage,
        body,
        fallbackUsed: true
      });
    }
    return err(String(driveErr?.message || "Google Drive upload failed."), 502, { retryable: true, suggestPortalRestart: true });
  }
}

async function finalizeUpload(env, actor, uploadId, body, ctx) {
  const key = "upload:" + String(uploadId || "").trim();
  const stage = parsePayload(await kvGet(env, key));
  if (!stage) return err("የመጫኛ ክፍለ ጊዜ አልተገኘም።", 404);
  if (stage.userId !== actor.id) return err("ፈቃድ የለዎትም።", 403);
  const driveId = stage.driveId || "D1";
  const driveFileId = stage.googleDriveFileId || null;
  let fallbackChunks = Array.isArray(stage.chunks) ? stage.chunks.filter((c) => Boolean(c?.kvBlobKey || c?.telegramFileId)) : [];
  const totalExpected = Number(stage.totalChunks || 1);
  if (!driveFileId && fallbackChunks.length < totalExpected) {
    const chunkKeys = await kvListKeysByPrefix(env, `${key}:chunk:`).catch(() => []);
    if (chunkKeys.length >= totalExpected) {
      const recovered = [];
      for (const ck of chunkKeys) {
        const rec = parsePayload(await kvGet(env, ck));
        if (rec && (rec.kvBlobKey || rec.telegramFileId)) recovered.push(rec);
      }
      recovered.sort((a, b) => Number(a.chunkIndex) - Number(b.chunkIndex));
      if (recovered.length >= totalExpected) {
        fallbackChunks = recovered;
        stage.chunks = recovered;
      }
    }
  }
  const hasCompleteFallback = fallbackChunks.length >= totalExpected;
  if (!driveFileId && !hasCompleteFallback) {
    return err("ሁሉም የፋይል ክፍሎች ገና አልተጫኑም።", 409);
  }

  let existingTgId = stage.telegramFileId || (Array.isArray(stage.telegramFileIds) && stage.telegramFileIds[0] ? stage.telegramFileIds[0] : null);
  if (driveFileId) {
    stage.chunks = [{ chunkIndex: 0, byteLength: stage.fileSize, driveId, googleDriveFileId: driveFileId, telegramFileId: existingTgId }];
    stage.storageMode = String(body?.storageMode || stage.storageMode || "dual");
  } else {
    stage.chunks = fallbackChunks;
    const chunkTgIds = fallbackChunks.map((c) => c?.telegramFileId || null).filter(Boolean);
    if (!existingTgId && chunkTgIds.length > 0) existingTgId = chunkTgIds[0];
    if (chunkTgIds.length > 0) {
      stage.telegramFileId = existingTgId;
      stage.telegramFileIds = fallbackChunks.map((c) => c?.telegramFileId || null);
      if (fallbackChunks.length === 1 && (!Array.isArray(stage.telegramParts) || !stage.telegramParts.length)) {
        stage.telegramParts = [{ partIndex: 0, partLabel: stage.originalName, partFilename: stage.originalName, telegramFileId: chunkTgIds[0] }];
        stage.telegramPartCount = 1;
        stage.telegramPermanent = true;
      }
      stage.providerId = stage.providerId || "TELEGRAM_BOT";
      stage.driveId = stage.driveId || "TELEGRAM_BOT";
    } else {
      stage.providerId = stage.providerId || "PORTAL_KV";
      stage.driveId = stage.driveId || "PORTAL_KV";
    }
    stage.retentionPolicy = stage.retentionPolicy || "UNTIL_UPLOADER_DELETED";
    stage.storageMode = stage.storageMode || (existingTgId ? "telegram_perm" : "kv_local");
  }
  stage.telegramSegmented = Boolean(body?.skipTelegram) || Boolean(stage.telegramSegmented);
  stage.finalized = true;
  stage.finalizedAt = Date.now();
  stage.backupStatus = stage.backupStatus || computeBackupStatus(stage);
  await kvPut(env, key, JSON.stringify(stage), { expirationTtl: 86400 });

  // Do not relay from this invocation. The browser calls /api/files/relay
  // after Drive upload/finalization, isolating Telegram from Drive subrequests.
  return json({
    uploadId: stage.uploadId,
    originalFileName: stage.originalName,
    mimeType: stage.mimeType,
    fileSize: stage.fileSize,
    totalChunks: stage.totalChunks,
    driveId: stage.driveId || driveId,
    providerId: stage.providerId || (driveFileId ? "DRIVE" : existingTgId ? "TELEGRAM_BOT" : "PORTAL_KV"),
    storageMode: stage.storageMode,
    retentionPolicy: stage.retentionPolicy || "TEMP_21_DAYS",
    googleDriveFileId: driveFileId,
    telegramFileId: existingTgId,
    telegramMessageId: stage.telegramMessageId ?? null,
    backupStatus: stage.backupStatus
  });
}

// ---------------- Finance Double-Entry Handlers ----------------
function financeAccess(actor, write = false, actorPerms = []) {
  const hasFinancePerm = Array.isArray(actorPerms) && actorPerms.includes("finance");
  if (!["admin", "head", "deputy", "accountant"].includes(actor?.role) && !hasFinancePerm) return "የፋይናንስ መረጃን ለማየት ፈቃድ የለዎትም።";
  if (write && !["accountant", "head"].includes(actor.role) && !hasFinancePerm) return "የሂሳብ መዝገብ ለመቀየር የሂሳብ ሹም ወይም የዋና ሀላፊ ፈቃድ ያስፈልጋል።";
  return null;
}

async function getFinanceKvStore(env) {
  const accounts = parsePayload(await kvGet(env, "meta:finance_accounts")) || DEFAULT_FINANCE_ACCOUNTS.map((a) => ({ ...a, created_at: now() }));
  const categories = parsePayload(await kvGet(env, "meta:finance_categories")) || DEFAULT_FINANCE_CATEGORIES.map((c) => ({ ...c, created_at: now() }));
  const transactions = parsePayload(await kvGet(env, "meta:finance_transactions")) || [];
  const contributions = parsePayload(await kvGet(env, "meta:finance_contributions")) || [];
  return { accounts, categories, transactions, contributions };
}

async function handleFinance(request, env, actor, body, actorPerms = []) {
  const denied = financeAccess(actor, false, actorPerms);
  if (denied) return err(denied, 403);
  await ensureFinanceSeed(env);
  const url = new URL(request.url), path = url.pathname, method = request.method;
  const useSql = hasTiDbConfig(env);

  if (path === "/api/finance" && method === "GET") {
    const monthParam = String(url.searchParams.get("month") || "").trim();
    const month = /^\d{4}-(0[1-9]|1[0-3])$/.test(monthParam) ? monthParam : isoToEtPartsServer().monthKey;
    const from = normalizeDateFilterToIso(url.searchParams.get("from"));
    const to = normalizeDateFilterToIso(url.searchParams.get("to"));
    const type = url.searchParams.get("type"), category = url.searchParams.get("category");
    let accounts = [], categories = [], txRows = [], contribRows = [], auditLogs = [];
    if (useSql) {
      accounts = await sql(env, "SELECT * FROM senbet_finance_accounts ORDER BY created_at ASC");
      categories = await sql(env, "SELECT * FROM senbet_finance_categories ORDER BY name ASC");
      const where = [], params = [];
      if (from) { where.push("transaction_date >= ?"); params.push(from); }
      if (to) { where.push("transaction_date <= ?"); params.push(to); }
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
        if (from && d < from) return false;
        if (to && d > to) return false;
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
        dateEt: isoToEtPartsServer(String(r.transaction_date || "").slice(0, 10)).numeric, transactionDate: String(r.transaction_date || "").slice(0, 10),
        status: r.status || "approved", reversalOfId: r.reversal_of_id || null,
        recordedBy: r.recorded_by, approvedBy: r.approved_by || null,
        receiptFileName: r.receipt_file_name || null, createdAt: r.created_at
      })),
      summary: { totalIncome: totalIncomeCents / 100, totalExpenses: totalExpenseCents / 100, balance: (totalIncomeCents - totalExpenseCents) / 100 },
      contributions,
      auditLogs,
      month,
      canWrite: ["accountant", "head"].includes(actor.role) || (Array.isArray(actorPerms) && actorPerms.includes("finance"))
    });
  }

  if (path === "/api/finance/accounts" && method === "POST") {
    const wDenied = financeAccess(actor, true, actorPerms); if (wDenied) return err(wDenied, 403);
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
    const wDenied = financeAccess(actor, true, actorPerms); if (wDenied) return err(wDenied, 403);
    const type = body.type;
    const category = String(body.category || body.categoryId || "other");
    const accountId = String(body.accountId || "acc_cash");
    const amountCents = body.amountCents != null ? Math.round(Number(body.amountCents)) : Math.round(Number(body.amount || 0) * 100);
    const rawDate = body.transactionDate ? normalizeDateFilterToIso(body.transactionDate) : isoToEtPartsServer().numeric;
    const date = body.transactionDate ? normalizeDateFilterToIso(body.transactionDate) : new Date(Date.now() + ET_OFFSET_MS).toISOString().slice(0, 10);
    if (!["income", "expense"].includes(type) || !Number.isInteger(amountCents) || amountCents <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return err("የገቢ/ወጪ መረጃውን በትክክል ያስገቡ።");
    }
    const etParts = isoToEtPartsServer(date);
    const status = body.requireApproval ? "pending" : "approved";
    const id = crypto.randomUUID().replace(/-/g, "");
    const txCode = `TX-${etParts.year}-${id.slice(0, 5).toUpperCase()}`;
    const receiptStage = body.receiptUploadId ? parsePayload(await kvGet(env, "upload:" + String(body.receiptUploadId).trim())) : null;
    if (useSql) {
      await sql(env, "INSERT INTO senbet_finance_transactions (id, tx_code, type, category, account_id, category_id, amount, amount_cents, description, party_name, member_id, date_et, transaction_date, status, recorded_by, approved_by, receipt_upload_id, receipt_file_name, receipt_mime_type, receipt_chunks) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
        id, txCode, type, category, accountId, category, amountCents / 100, amountCents,
        String(body.description || "").trim(), String(body.partyName || "").trim(), body.memberId ? String(body.memberId) : null,
        etParts.numeric, date, status, String(actor.id), status === "approved" ? String(actor.id) : null,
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
        member_id: body.memberId ? String(body.memberId) : null, date_et: etParts.numeric,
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
    const wDenied = financeAccess(actor, true, actorPerms); if (wDenied) return err(wDenied, 403);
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
    const wDenied = financeAccess(actor, true, actorPerms); if (wDenied) return err(wDenied, 403);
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
    const wDenied = financeAccess(actor, true, actorPerms); if (wDenied) return err(wDenied, 403);
    const memberId = String(body.memberId || ""), month = String(body.month || ""), status = body.status === "paid" ? "paid" : "unpaid", amount = Number(body.amount || 0);
    if (!/^\d+$/.test(memberId) || !/^\d{4}-(0[1-9]|1[0-3])$/.test(month) || !Number.isFinite(amount) || amount < 0) return err("የወርሃዊ መዋጮ መረጃው ትክክል አይደለም።", 400);
    const user = await get(env, "users", Number(memberId));
    if (!user) return err("አባሉ አልተገኘም።", 404);
    const [etY, etM] = month.split("-").map(Number);
    const dueIsoDate = etToIsoServer(etY, etM, 1);
    const dueEtNumeric = `01/${String(etM).padStart(2, "0")}/${String(etY).padStart(4, "0")}`;
    const dueMonthLabel = `${ET_MONTHS_SERVER[etM - 1] || "መስከረም"} ${etY} ዓ.ም`;
    const amountCents = Math.round(amount * 100);
    let txId = null;
    if (useSql) {
      const oldRows = await sql(env, "SELECT transaction_id FROM senbet_member_contributions WHERE member_id=? AND contribution_month=? LIMIT 1", [memberId, month]);
      txId = oldRows[0]?.transaction_id || null;
      if (status === "paid" && !txId && amountCents > 0) {
        txId = crypto.randomUUID().replace(/-/g, "");
        const txCode = `DUE-${month.replace("-", "")}-${memberId}`;
        await sql(env, "INSERT INTO senbet_finance_transactions (id, tx_code, type, category, account_id, category_id, amount, amount_cents, description, party_name, member_id, date_et, transaction_date, status, recorded_by, approved_by) VALUES (?, ?, 'income', 'monthly_contribution', 'acc_cash', 'cat_monthly', ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?)", [
          txId, txCode, amount, amountCents, `ወርሃዊ መዋጮ (${dueMonthLabel})`, user.fullName, memberId, dueEtNumeric, dueIsoDate, String(actor.id), String(actor.id)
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
          amount, amount_cents: amountCents, description: `ወርሃዊ መዋጮ (${dueMonthLabel})`, party_name: user.fullName, member_id: memberId,
          date_et: dueEtNumeric, transaction_date: dueIsoDate, status: "approved", recorded_by: String(actor.id), approved_by: String(actor.id), created_at: now()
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
    await recordAuditLog(env, actor, "FINANCE_DUES_UPDATE", "finance_dues", `${memberId}:${month}`, `${user.fullName} (${dueMonthLabel}): ${status} ${amount}`);
    return json({ ok: true, memberId: Number(memberId), month, status, amount, transactionId: txId });
  }

  return null;
}

// ---------------- Attendance 3-Absence Alert Helper ----------------
function computeAbsenceAlerts(attendanceRows, users) {
  const byStudent = new Map();
  for (const row of attendanceRows) {
    const dept = getRecordDepartment(row, users);
    const key = `${row.studentId}|${dept}`;
    if (!byStudent.has(key)) byStudent.set(key, []);
    byStudent.get(key).push(row);
  }
  const alerts = [];
  for (const list of byStudent.values()) {
    const sorted = list.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
    let streak = 0;
    const recentDates = [];
    for (const item of sorted) {
      if (item.status === "absent") { streak++; recentDates.push(item.date); }
      else break;
    }
    if (streak >= 3) {
      const studentId = sorted[0]?.studentId;
      const stu = users.find((u) => Number(u.id) === Number(studentId));
      alerts.push({ studentId, studentName: stu?.fullName || "", grade: stu?.assignedGrade || sorted[0]?.grade || 1, department: getRecordDepartment(sorted[0], users), consecutiveAbsences: streak, recentDates: recentDates.slice(0, 5) });
    }
  }
  return alerts.sort((a, b) => b.consecutiveAbsences - a.consecutiveAbsences);
}

// ---------------- Unified Messaging RBAC & Role-Split KV Directory Cache ----------------
async function rebuildDirectoryCache(env) {
  const users = await all(env, "users");
  const active = users.filter((u) => u && u.status !== "PENDING" && u.status !== "DISABLED");
  const slim = (u) => ({
    id: String(u.id),
    fullName: String(u.fullName || ""),
    role: String(u.role || ""),
    department: u.department || null,
    assignedGrade: u.assignedGrade ?? null,
    lastSeenAt: u.lastSeenAt || null
  });
  const staff = [];
  const forStudent = [];
  const wetani = [];
  const maekelawi = [];
  const wetat = [];
  for (const u of active) {
    const s = slim(u);
    if (u.role === "student") {
      const div = division(Number(u.assignedGrade || 1));
      if (div === "wetani") wetani.push(s);
      else if (div === "maekelawi") maekelawi.push(s);
      else wetat.push(s);
    } else {
      staff.push(s);
      if (["teacher", "dept_head", "head"].includes(u.role)) {
        forStudent.push(s);
      }
    }
  }
  const byName = (a, b) => String(a.fullName).localeCompare(String(b.fullName));
  staff.sort(byName);
  forStudent.sort(byName);
  wetani.sort(byName);
  maekelawi.sort(byName);
  wetat.sort(byName);
  await rawKvPut(env, "dir:staff", JSON.stringify(staff));
  await rawKvPut(env, "dir:staff:for_student", JSON.stringify(forStudent));
  await rawKvPut(env, "dir:students:wetani", JSON.stringify(wetani));
  await rawKvPut(env, "dir:students:maekelawi", JSON.stringify(maekelawi));
  await rawKvPut(env, "dir:students:wetat", JSON.stringify(wetat));
}

function canMessageTarget(actor, recipientRows, settings, msgKind = "MESSAGE", targetMode = "DIRECT_USERS") {
  if (!actor || actor.status === "PENDING" || !isUserActive(actor)) {
    return { ok: false, status: 403, error: "ንቁ (ACTIVE) መለያ ያላቸው ተጠቃሚዎች ብቻ መልእክት መላክ ይችላሉ።" };
  }
  if (msgKind === "ORDER" && settings?.restrict_order_to_leadership) {
    if (!ADMIN_STAFF_ROLES.includes(actor.role) && actor.role !== "dept_head") {
      return { ok: false, status: 403, error: "ትእዛዝ (ORDER) መላክ የተፈቀደው ለአመራሮችና ለክፍል ሀላፊዎች ብቻ ነው።" };
    }
  }
  if (actor.role === "student") {
    if (targetMode !== "DIRECT_USERS") {
      return { ok: false, status: 403, error: "ተማሪዎች ለቡድን ወይም ለሁሉም መልእክት መላክ አይችሉም።" };
    }
    for (const r of recipientRows) {
      if (!r || r.status === "PENDING" || r.status === "DISABLED") {
        return { ok: false, status: 403, error: "ንቁ (ACTIVE) ያልሆነ ተቀባይ መምረጥ አይቻልም።" };
      }
      if (r.role === "student") {
        return { ok: false, status: 403, error: "ተማሪ ለተማሪ መልእክት መላክ በጥብቅ የተከለከለ ነው (403 Forbidden)።" };
      }
      if (r.role === "head" && !settings?.student_can_message_head) {
        return { ok: false, status: 403, error: "ተማሪዎች ለዋና ሀላፊ መልእክት መላክ አሁን በSystem Settings ተዘግቷል።" };
      }
      if (["deputy", "secretary", "dept_member", "accountant"].includes(r.role) && !settings?.student_can_message_members) {
        return { ok: false, status: 403, error: "ተማሪዎች ለመምህራን እና ለየትኛውም የስራ ክፍል ሀላፊ ብቻ መላክ ይችላሉ።" };
      }
    }
    return { ok: true };
  }
  if (["dept_member", "accountant"].includes(actor.role)) {
    if (!["DIRECT_USERS", "DEPARTMENT"].includes(targetMode)) {
      return { ok: false, status: 403, error: "በስም ተቀባይ መርጠው ብቻ መላክ ይችላሉ።" };
    }
  } else if (isTeacherRole(actor.role)) {
    if (!["DIRECT_USERS", "GRADE", "DIVISION"].includes(targetMode)) {
      return { ok: false, status: 403, error: "ለተመረጡ ሰዎች ወይም ለክፍል ብቻ መላክ ይችላሉ።" };
    }
  } else if (actor.role === "dept_head") {
    if (!["DIRECT_USERS", "DEPARTMENT", "GRADE", "DIVISION"].includes(targetMode)) {
      return { ok: false, status: 403, error: "ይህን የቡድን መላኪያ ዘዴ ለመጠቀም ፈቃድ የለዎትም።" };
    }
  }
  return { ok: true };
}

function formatMessageAttachmentSummary(messageId, attJson) {
  if (!attJson) return null;
  const att = typeof attJson === "string" ? parsePayload(attJson) : attJson;
  if (!att || !att.fileName) return null;
  return {
    fileName: att.fileName,
    resourceType: att.resourceType || "doc",
    fileSize: att.fileSize ?? null,
    mimeType: att.mimeType || null,
    downloadUrl: `/api/files/download?kind=message&id=${encodeURIComponent(messageId)}`,
    previewUrl: `/api/files/preview?kind=message&id=${encodeURIComponent(messageId)}`,
    backupStatus: att.backupStatus || computeBackupStatus(att),
    driveBackedUp: Boolean((Array.isArray(att.googleDriveFileIds) && att.googleDriveFileIds.some(Boolean)) || (Array.isArray(att.storageChunks) && att.storageChunks.some((c) => Boolean(c?.googleDriveFileId)))),
    telegramBackedUp: Boolean(att.telegramFileId || (Array.isArray(att.telegramParts) && att.telegramParts.some((p) => Boolean(p?.telegramFileId)))),
    telecloudBackedUp: Boolean(att.telecloudObjectKey),
    teledriveBackedUp: Boolean(att.teledriveFileId || att.providerId === "TELEDRIVE" || att.storageMode === "teledrive"),
    teledriveFileId: att.teledriveFileId || null,
    providerId: att.providerId || null,
    providerEdition: att.providerEdition || null,
    storageMode: att.storageMode || null,
    retentionPolicy: att.retentionPolicy || null,
    remoteChannelId: att.remoteChannelId || null,
    remoteMsgId: att.remoteMsgId ?? null,
    previewMsgId: att.previewMsgId ?? null,
    sha256Hash: att.sha256Hash || null
  };
}

async function migrateLegacyMessagingToUnifiedTables(env) {
  if (!hasTiDbConfig(env)) return;
  const stateRows = await sql(env, "SELECT completed FROM senbet_migrations WHERE migration_key = ? LIMIT 1", ["unified_messaging_v1"]).catch(() => []);
  if (Number(stateRows[0]?.completed || 0) === 1) return;

  const users = await all(env, "users");
  const activeUsers = users.filter((u) => u && u.status !== "PENDING" && u.status !== "DISABLED");
  const legacyMessages = await all(env, "messages").catch(() => []);
  const legacyDirectives = await all(env, "directives").catch(() => []);
  const catalogShard = getCatalogShardConfig(env);

  for (const m of legacyMessages) {
    const messageId = `legmsg_${m.id}`;
    const existing = await execShardSql(catalogShard, "SELECT id FROM messages WHERE id = ? LIMIT 1", [messageId]).catch(() => []);
    if (existing.length) continue;
    const sender = users.find((u) => String(u.id) === String(m.senderId));
    const targetModeMap = { all: "ALL", division: "DIVISION", grade: "GRADE", department: "DEPARTMENT", teachers: "TEACHERS" };
    const targetMode = targetModeMap[String(m.targetType || "").toLowerCase()] || "ALL";
    const targetValue = m.targetValue != null ? String(m.targetValue) : null;
    const createdAt = sqlDateTime(m.createdAt) || now();
    await execShardSql(
      catalogShard,
      "INSERT IGNORE INTO messages (id, shard_id, msg_kind, target_mode, target_value, sender_id, sender_role, title, body, attachment_material_id, attachment_json, sender_deleted_at, created_at) VALUES (?, ?, 'MESSAGE', ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)",
      [messageId, catalogShard.shardId, targetMode, targetValue, String(m.senderId || "1"), sender?.role || "head", String(m.title || "").slice(0, 250), String(m.body || ""), createdAt]
    );
    const recips = activeUsers.filter((u) => {
      if (String(u.id) === String(m.senderId)) return false;
      if (targetMode === "ALL") return true;
      if (targetMode === "TEACHERS") return isTeacherRole(u.role);
      if (targetMode === "DIVISION") return u.assignedGrade && division(u.assignedGrade) === targetValue;
      if (targetMode === "GRADE") return Number(u.assignedGrade) === Number(targetValue);
      if (targetMode === "DEPARTMENT") return u.department === targetValue;
      return false;
    });
    if (recips.length) {
      const rv = [], rp = [], iv = [], ip = [];
      for (const r of recips) {
        rv.push("(?, ?, ?, ?, 'READ', ?, NULL, NULL, ?)");
        rp.push("mr_" + crypto.randomUUID().replace(/-/g, "").slice(0, 18), messageId, String(r.id), String(r.role), createdAt, createdAt);
        iv.push("(?, ?, ?, 'MESSAGE', ?, ?, ?, 0, NULL, ?)");
        ip.push(String(r.id), messageId, catalogShard.shardId, targetMode, targetValue, String(m.senderId || "1"), createdAt);
      }
      await execShardSql(catalogShard, `INSERT IGNORE INTO message_recipients (id, message_id, recipient_id, recipient_role_snapshot, delivery_status, read_at, acknowledged_at, recipient_deleted_at, created_at) VALUES ${rv.join(",")}`, rp);
      await execShardSql(catalogShard, `INSERT IGNORE INTO recipient_inbox_index (recipient_id, message_id, message_shard_id, msg_kind, target_mode, target_value, sender_id, is_unread, recipient_deleted_at, created_at) VALUES ${iv.join(",")}`, ip);
    }
  }

  for (const d of legacyDirectives) {
    const messageId = `legdir_${d.id}`;
    const existing = await execShardSql(catalogShard, "SELECT id FROM messages WHERE id = ? LIMIT 1", [messageId]).catch(() => []);
    if (existing.length) continue;
    const sender = users.find((u) => String(u.id) === String(d.senderId));
    const createdAt = sqlDateTime(d.createdAt) || now();
    await execShardSql(
      catalogShard,
      "INSERT IGNORE INTO messages (id, shard_id, msg_kind, target_mode, target_value, sender_id, sender_role, title, body, attachment_material_id, attachment_json, sender_deleted_at, created_at) VALUES (?, ?, 'ORDER', 'DEPARTMENT', ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)",
      [messageId, catalogShard.shardId, String(d.targetDepartment || ""), String(d.senderId || "1"), sender?.role || "head", String(d.title || "").slice(0, 250), String(d.body || ""), createdAt]
    );
    const recips = activeUsers.filter((u) => {
      if (String(u.id) === String(d.senderId)) return false;
      if (u.department !== d.targetDepartment) return false;
      if (d.targetScope === "dept_head") return u.role === "dept_head";
      return ["dept_head", "dept_member"].includes(u.role);
    });
    if (recips.length) {
      const ack = d.status === "acknowledged";
      const rv = [], rp = [], iv = [], ip = [];
      for (const r of recips) {
        rv.push("(?, ?, ?, ?, ?, ?, ?, NULL, ?)");
        rp.push("mr_" + crypto.randomUUID().replace(/-/g, "").slice(0, 18), messageId, String(r.id), String(r.role), ack ? "ACKNOWLEDGED" : "UNREAD", ack ? createdAt : null, ack ? createdAt : null, createdAt);
        iv.push("(?, ?, ?, 'ORDER', 'DEPARTMENT', ?, ?, ?, NULL, ?)");
        ip.push(String(r.id), messageId, catalogShard.shardId, String(d.targetDepartment || ""), String(d.senderId || "1"), ack ? 0 : 1, createdAt);
      }
      await execShardSql(catalogShard, `INSERT IGNORE INTO message_recipients (id, message_id, recipient_id, recipient_role_snapshot, delivery_status, read_at, acknowledged_at, recipient_deleted_at, created_at) VALUES ${rv.join(",")}`, rp);
      await execShardSql(catalogShard, `INSERT IGNORE INTO recipient_inbox_index (recipient_id, message_id, message_shard_id, msg_kind, target_mode, target_value, sender_id, is_unread, recipient_deleted_at, created_at) VALUES ${iv.join(",")}`, ip);
    }
  }

  await sql(env, "INSERT INTO senbet_migrations (migration_key, cursor_value, completed, processed_count) VALUES ('unified_messaging_v1', NULL, 1, ?) ON DUPLICATE KEY UPDATE completed=1, processed_count=VALUES(processed_count)", [legacyMessages.length + legacyDirectives.length]).catch(() => {});
}

async function findUnifiedMessageForActor(env, msgId, actor) {
  if (hasTiDbConfig(env)) {
    const loc = await locateEntityShardRecord(env, "message", msgId);
    const rows = await execShardSql(loc.shard, "SELECT * FROM messages WHERE id = ? LIMIT 1", [msgId]).catch(() => []);
    const m = rows[0];
    if (!m) return null;
    const isSender = String(m.sender_id) === String(actor.id);
    const recipRows = await execShardSql(loc.shard, "SELECT recipient_id FROM message_recipients WHERE message_id = ? AND recipient_id = ? AND recipient_deleted_at IS NULL LIMIT 1", [msgId, String(actor.id)]).catch(() => []);
    if (!isSender && !recipRows[0] && !ADMIN_STAFF_ROLES.includes(actor.role)) {
      return { forbidden: true };
    }
    return { id: m.id, attachment: parsePayload(m.attachment_json) };
  }
  const kvMsg = parsePayload(await kvGet(env, `umsg:${msgId}`));
  if (!kvMsg) return null;
  const isSender = String(kvMsg.senderId) === String(actor.id);
  const isRecip = (kvMsg.recipients || []).some((r) => String(r.recipientId) === String(actor.id) && !r.recipientDeletedAt);
  if (!isSender && !isRecip && !ADMIN_STAFF_ROLES.includes(actor.role)) return { forbidden: true };
  return { id: kvMsg.id, attachment: kvMsg.attachment };
}

async function fetchUnifiedInbox(env, actor, { limit = 50, offset = 0, kindFilter = "" } = {}) {
  const [users, presenceMap] = await Promise.all([
    all(env, "users"),
    touchUserPresence(env, actor, false).catch(() => getPresenceMap(env))
  ]);
  const userById = new Map(users.map((u) => [String(u.id), u]));

  if (!hasTiDbConfig(env)) {
    const idList = parsePayload(await kvGet(env, "meta:umsg_ids")) || [];
    const items = [];
    let totalUnreadAll = 0;
    for (const msgId of idList) {
      const m = parsePayload(await kvGet(env, `umsg:${msgId}`));
      if (!m) continue;
      const rec = (m.recipients || []).find((r) => String(r.recipientId) === String(actor.id) && !r.recipientDeletedAt);
      if (!rec) continue;
      if ((rec.deliveryStatus || "UNREAD") === "UNREAD") totalUnreadAll++;
      if (kindFilter && kindFilter !== "ALL" && m.msgKind !== kindFilter) continue;
      const sender = userById.get(String(m.senderId));
      items.push({
        id: m.id,
        shardId: m.shardId,
        msgKind: m.msgKind,
        targetMode: m.targetMode,
        targetValue: m.targetValue,
        senderId: String(m.senderId),
        senderName: sender?.fullName || "",
        senderRole: sender?.role || m.senderRole || "",
        senderDepartment: sender?.department || null,
        senderLastSeenAt: presenceMap?.[String(m.senderId)] || sender?.lastSeenAt || null,
        title: m.title,
        body: m.body,
        attachmentMaterialId: m.attachmentMaterialId ?? null,
        attachment: formatMessageAttachmentSummary(m.id, m.attachment),
        deliveryStatus: rec.deliveryStatus || "UNREAD",
        readAt: rec.readAt || null,
        acknowledgedAt: rec.acknowledgedAt || null,
        createdAt: m.createdAt
      });
    }
    const paged = items.slice(offset, offset + limit);
    return { messages: paged, unreadCount: totalUnreadAll, total: items.length };
  }

  const countRows = await sql(
    env,
    "SELECT COUNT(*) AS cnt, SUM(CASE WHEN is_unread = 1 THEN 1 ELSE 0 END) AS unread_cnt FROM recipient_inbox_index WHERE recipient_id = ? AND recipient_deleted_at IS NULL",
    [String(actor.id)]
  ).catch(() => [{ cnt: 0, unread_cnt: 0 }]);

  const idxSql = kindFilter && ["MESSAGE", "ORDER"].includes(kindFilter)
    ? "SELECT recipient_id, message_id, message_shard_id, msg_kind, is_unread FROM recipient_inbox_index WHERE recipient_id = ? AND recipient_deleted_at IS NULL AND msg_kind = ? ORDER BY created_at DESC LIMIT ? OFFSET ?"
    : "SELECT recipient_id, message_id, message_shard_id, msg_kind, is_unread FROM recipient_inbox_index WHERE recipient_id = ? AND recipient_deleted_at IS NULL ORDER BY created_at DESC LIMIT ? OFFSET ?";
  const idxParams = kindFilter && ["MESSAGE", "ORDER"].includes(kindFilter)
    ? [String(actor.id), kindFilter, limit, offset]
    : [String(actor.id), limit, offset];
  const idxRows = await sql(env, idxSql, idxParams).catch(() => []);
  if (!idxRows.length) {
    return { messages: [], unreadCount: Number(countRows[0]?.unread_cnt || 0), total: Number(countRows[0]?.cnt || 0) };
  }

  const byShard = new Map();
  for (const r of idxRows) {
    const sid = String(r.message_shard_id || "org01_s1");
    if (!byShard.has(sid)) byShard.set(sid, []);
    byShard.get(sid).push(String(r.message_id));
  }

  const rowByMsgId = new Map();
  for (const [sid, msgIds] of byShard.entries()) {
    const shard = getShardConfigById(env, sid);
    const ph = msgIds.map(() => "?").join(",");
    const joined = await execShardSql(
      shard,
      `SELECT m.id, m.shard_id, m.msg_kind, m.target_mode, m.target_value, m.sender_id, m.sender_role, m.title, m.body, m.attachment_material_id, m.attachment_json, m.created_at, r.delivery_status, r.read_at, r.acknowledged_at
       FROM messages m
       INNER JOIN message_recipients r ON r.message_id = m.id AND r.recipient_id = ?
       WHERE m.id IN (${ph}) AND r.recipient_deleted_at IS NULL`,
      [String(actor.id), ...msgIds]
    ).catch(() => []);
    for (const item of joined) rowByMsgId.set(String(item.id), item);
  }

  const messages = [];
  for (const idx of idxRows) {
    const m = rowByMsgId.get(String(idx.message_id));
    if (!m) continue;
    const sender = userById.get(String(m.sender_id));
    messages.push({
      id: m.id,
      shardId: m.shard_id,
      msgKind: m.msg_kind,
      targetMode: m.target_mode,
      targetValue: m.target_value,
      senderId: String(m.sender_id),
      senderName: sender?.fullName || "",
      senderRole: sender?.role || m.sender_role || "",
      senderDepartment: sender?.department || null,
      senderLastSeenAt: presenceMap?.[String(m.sender_id)] || sender?.lastSeenAt || null,
      title: m.title,
      body: m.body,
      attachmentMaterialId: m.attachment_material_id != null ? Number(m.attachment_material_id) : null,
      attachment: formatMessageAttachmentSummary(m.id, m.attachment_json),
      deliveryStatus: m.delivery_status || (Number(idx.is_unread) === 1 ? "UNREAD" : "READ"),
      readAt: m.read_at || null,
      acknowledgedAt: m.acknowledged_at || null,
      createdAt: m.created_at
    });
  }

  return {
    messages,
    unreadCount: Number(countRows[0]?.unread_cnt || 0),
    total: Number(countRows[0]?.cnt || 0)
  };
}

async function fetchUnifiedSentMessages(env, actor, { limit = 50, offset = 0 } = {}) {
  const [users, presenceMap] = await Promise.all([
    all(env, "users"),
    touchUserPresence(env, actor, false).catch(() => getPresenceMap(env))
  ]);
  const userById = new Map(users.map((u) => [String(u.id), u]));

  if (!hasTiDbConfig(env)) {
    const idList = parsePayload(await kvGet(env, "meta:umsg_ids")) || [];
    const sent = [];
    for (const msgId of idList) {
      const m = parsePayload(await kvGet(env, `umsg:${msgId}`));
      if (!m || m.senderDeletedAt || String(m.senderId) !== String(actor.id)) continue;
      const recipients = (m.recipients || []).map((r) => {
        const recUser = userById.get(String(r.recipientId));
        return {
          recipientId: String(r.recipientId),
          recipientName: recUser?.fullName || r.recipientName || "",
          recipientRoleSnapshot: r.recipientRoleSnapshot || "",
          recipientLastSeenAt: presenceMap?.[String(r.recipientId)] || recUser?.lastSeenAt || null,
          deliveryStatus: r.deliveryStatus || "UNREAD",
          readAt: r.readAt || null,
          acknowledgedAt: r.acknowledgedAt || null
        };
      });
      sent.push({
        id: m.id,
        shardId: m.shardId,
        msgKind: m.msgKind,
        targetMode: m.targetMode,
        targetValue: m.targetValue,
        senderId: String(m.senderId),
        senderName: actor.fullName,
        senderRole: actor.role,
        senderDepartment: actor.department || null,
        title: m.title,
        body: m.body,
        attachmentMaterialId: m.attachmentMaterialId ?? null,
        attachment: formatMessageAttachmentSummary(m.id, m.attachment),
        createdAt: m.createdAt,
        recipients,
        recipientCount: recipients.length,
        readCount: recipients.filter((x) => x.deliveryStatus === "READ" || x.deliveryStatus === "ACKNOWLEDGED").length,
        acknowledgedCount: recipients.filter((x) => x.deliveryStatus === "ACKNOWLEDGED").length
      });
    }
    return { messages: sent.slice(offset, offset + limit), total: sent.length };
  }

  const shards = parseTiDbShards(env);
  const sentHeaders = [];
  for (const s of shards) {
    const rows = await execShardSql(
      s,
      "SELECT id, shard_id, msg_kind, target_mode, target_value, sender_id, sender_role, title, body, attachment_material_id, attachment_json, created_at FROM messages WHERE sender_id = ? AND sender_deleted_at IS NULL ORDER BY created_at DESC LIMIT ?",
      [String(actor.id), limit + offset]
    ).catch(() => []);
    for (const r of rows) sentHeaders.push({ ...r, _shard: s });
  }
  sentHeaders.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const paged = sentHeaders.slice(offset, offset + limit);
  if (!paged.length) return { messages: [], total: sentHeaders.length };

  const byShard = new Map();
  for (const m of paged) {
    const sid = String(m.shard_id || m._shard.shardId);
    if (!byShard.has(sid)) byShard.set(sid, { shard: m._shard, ids: [] });
    byShard.get(sid).ids.push(String(m.id));
  }

  const recipByMsg = new Map();
  for (const { shard, ids } of byShard.values()) {
    const ph = ids.map(() => "?").join(",");
    const recRows = await execShardSql(
      shard,
      `SELECT message_id, recipient_id, recipient_role_snapshot, delivery_status, read_at, acknowledged_at FROM message_recipients WHERE message_id IN (${ph})`,
      ids
    ).catch(() => []);
    for (const rr of recRows) {
      const k = String(rr.message_id);
      const recUser = userById.get(String(rr.recipient_id));
      if (!recipByMsg.has(k)) recipByMsg.set(k, []);
      recipByMsg.get(k).push({
        recipientId: String(rr.recipient_id),
        recipientName: recUser?.fullName || "",
        recipientRoleSnapshot: rr.recipient_role_snapshot || "",
        recipientLastSeenAt: presenceMap?.[String(rr.recipient_id)] || recUser?.lastSeenAt || null,
        deliveryStatus: rr.delivery_status || "UNREAD",
        readAt: rr.read_at || null,
        acknowledgedAt: rr.acknowledged_at || null
      });
    }
  }

  const messages = paged.map((m) => {
    const recipients = recipByMsg.get(String(m.id)) || [];
    return {
      id: m.id,
      shardId: m.shard_id,
      msgKind: m.msg_kind,
      targetMode: m.target_mode,
      targetValue: m.target_value,
      senderId: String(m.sender_id),
      senderName: actor.fullName,
      senderRole: actor.role,
      senderDepartment: actor.department || null,
      title: m.title,
      body: m.body,
      attachmentMaterialId: m.attachment_material_id != null ? Number(m.attachment_material_id) : null,
      attachment: formatMessageAttachmentSummary(m.id, m.attachment_json),
      createdAt: m.created_at,
      recipients,
      recipientCount: recipients.length,
      readCount: recipients.filter((x) => x.deliveryStatus === "READ" || x.deliveryStatus === "ACKNOWLEDGED").length,
      acknowledgedCount: recipients.filter((x) => x.deliveryStatus === "ACKNOWLEDGED").length
    };
  });
  return { messages, total: sentHeaders.length };
}

// ---------------- Main Router ----------------
async function handler(request, env, ctx) {
  const url = new URL(request.url), path = url.pathname, method = request.method;
  const traceId = makeTraceId();

  if (method === "GET" && path === "/googleba7f61ba454e7933.html") {
    return new Response("google-site-verification: googleba7f61ba454e7933.html", { status: 200, headers: { "content-type": "text/html; charset=utf-8", "x-content-type-options": "nosniff" } });
  }
  if (method === "GET" && path === "/google8ff405c9549570c6.html") {
    return new Response("google-site-verification: google8ff405c9549570c6.html", { status: 200, headers: { "content-type": "text/html; charset=utf-8", "x-content-type-options": "nosniff" } });
  }
  if (method === "GET" && path === "/robots.txt") {
    return new Response(`User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${url.origin}/sitemap.xml\n`, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" } });
  }
  if (method === "GET" && path === "/sitemap.xml") {
    return new Response(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${url.origin}/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url></urlset>`, { headers: { "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=3600" } });
  }

  if (!path.startsWith("/api/")) {
    if (env.ASSETS) {
      const asset = await env.ASSETS.fetch(request);
      if (asset.status !== 404) return enhanceHtml(asset, request);
      const index = await env.ASSETS.fetch(new Request(new URL("/index.html", request.url), request));
      if (index.ok) return enhanceHtml(index, request);
      return asset;
    }
    return new Response("Frontend assets binding ASSETS is unavailable.", { status: 500 });
  }

  await hydrateDynamicInfraCache(env);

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
    if (entityKind === "message") {
      const a = await auth(request, env);
      if (a.error) return err(a.error, a.status);
      const actor = a.user;
      if (actor.status === "PENDING") return err("ፈቃድ የለዎትም።", 403);
      const msgRow = await findUnifiedMessageForActor(env, String(id), actor);
      if (msgRow?.forbidden) return err("ይህን አባሪ ለማየት ፈቃድ የለዎትም።", 403);
      if (!msgRow || !msgRow.attachment) return err("ፋይሉ አልተገኘም።", 404);
      const att = msgRow.attachment;
      const fname = preserveFileName(att.fileName || (mode === "inline" ? "attachment" : "download"));
      return storedFileResponse(request, env, { ...att, id: msgRow.id, fileName: fname }, mode, fname, null);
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
        teacherCount: users.filter((x) => isTeacherRole(x.role)).length,
        resourceCount: resources.length,
        memberCount: users.filter((x) => ["dept_head", "dept_member"].includes(x.role)).length
      },
      settings
    });
  }

  // Parse request body
  let body = {};
  let rawJsonBodySize = 0;
  if (["POST", "PATCH", "PUT"].includes(method)) {
    const ct = request.headers.get("content-type") || "";
    if (ct.includes("application/json")) {
      const rawText = await request.text().catch(() => "");
      rawJsonBodySize = rawText.length;
      if (path === "/api/messages" && rawJsonBodySize > 65536) {
        return err("የመልእክቱ የJSON መጠን ከ64 KB መብለጥ የለበትም።", 413);
      }
      try { body = rawText ? JSON.parse(rawText) : {}; } catch { body = {}; }
    } else if (ct.includes("multipart/form-data")) {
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

  // Built-in TeleDrive Bearer API routes (/api/teledrive/...)
  if (path.startsWith("/api/teledrive/")) {
    const tdCfg = await getTeleDriveConfig(env);
    const authHdr = request.headers.get("authorization") || "";
    const bearer = authHdr.toLowerCase().startsWith("bearer ") ? authHdr.slice(7).trim() : "";
    if (!tdCfg.apiToken || !bearer || !constantTimeStringEqual(bearer, tdCfg.apiToken)) {
      return err("Invalid or missing TeleDrive Bearer Token.", 401);
    }
    const subPath = path.slice("/api/teledrive".length);
    if ((subPath === "/api/v1/users/me" || subPath === "/v1/users/me" || subPath === "/api/auth/session") && method === "GET") {
      if (!tdCfg.hasMtproto) {
        return err("Telegram MTProto session is not connected yet.", 503);
      }
      try {
        const st = await mtprotoGetStatus({
          apiId: tdCfg.apiId,
          apiHash: tdCfg.apiHash,
          sessionString: tdCfg.sessionString,
          channelId: tdCfg.channelId || "me"
        });
        return json({ ok: true, id: st.account.id, phone: st.account.phone, username: st.account.username, name: st.account.name, channelId: st.channelId, maxFileBytes: TELEDRIVE_MAX_FILE_BYTES, edition: tdCfg.edition });
      } catch (e) {
        return err(String(e?.message || "TeleDrive MTProto check failed."), 502);
      }
    }
    if ((subPath === "/api/v1/files/upload" || subPath === "/v1/files/upload") && method === "POST") {
      const blob = body.file;
      if (!blob || typeof blob.arrayBuffer !== "function" || blob.size <= 0) return err("File is required.", 400);
      if (blob.size > TELEGRAM_MAX_FILE_BYTES) {
        return err("Files larger than 20 MB (up to 2 GB) must be uploaded via Browser-Direct Telegram Vault (OTP).", 422, { code: "BROWSER_DIRECT_REQUIRED", retryable: false });
      }
      const fileName = preserveFileName(body.name || body.originalFileName || blob.name || "file.bin");
      const mimeType = String(body.mimeType || blob.type || mimeFor(fileName) || "application/octet-stream");
      try {
        const storedTd = await uploadBlobToTelegramBotApi(env, tdCfg, { blob, fileName, mimeType, sha256Hash: String(body.sha256Hash || "").trim() || "" });
        return json({ id: storedTd.teledriveFileId, file: { id: storedTd.teledriveFileId, name: fileName, size: blob.size, mimeType } }, 201);
      } catch (e) {
        return err(String(e?.message || "TeleDrive upload failed."), 502);
      }
    }
    if ((subPath.startsWith("/api/v1/files/download/") || subPath.startsWith("/v1/files/download/")) && method === "GET") {
      if (!tdCfg.hasMtproto) return err("Telegram MTProto session is not connected yet.", 503);
      const fid = decodeURIComponent(subPath.split("/download/")[1] || "");
      const mtRef = parseMtprotoFileRef(fid);
      if (!mtRef) return err("Invalid TeleDrive file ID.", 400);
      try {
        const tdRes = await streamTeleDriveResponse(request, env, { teledriveFileId: fid, remoteChannelId: mtRef.channelId, remoteMsgId: mtRef.msgId }, "inline", "file", url.origin);
        return tdRes || err("File not found.", 404);
      } catch (e) {
        return err(String(e?.message || "Download failed."), 502);
      }
    }
    if ((subPath.startsWith("/api/v1/files/") || subPath.startsWith("/v1/files/")) && method === "DELETE") {
      if (!tdCfg.hasMtproto) return err("Telegram MTProto session is not connected yet.", 503);
      const fid = decodeURIComponent(subPath.split("/files/")[1] || "");
      const mtRef = parseMtprotoFileRef(fid);
      if (!mtRef) return err("Invalid TeleDrive file ID.", 400);
      await mtprotoDeleteMessage({
        apiId: tdCfg.apiId,
        apiHash: tdCfg.apiHash,
        sessionString: tdCfg.sessionString,
        channelId: mtRef.channelId,
        msgId: mtRef.msgId
      }).catch(() => false);
      return json({ ok: true, deleted: fid });
    }
    return err("Unsupported TeleDrive API route.", 404);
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
    let regProfileImage = null;
    if (body.profileImage !== undefined) {
      const imgCheck = sanitizeProfileImage(body.profileImage);
      if (!imgCheck.ok) return err(imgCheck.error, 400);
      regProfileImage = imgCheck.value;
    }
    const user = {
      id, username, email,
      passwordHash: await hashPassword(env, password, salt, peppered),
      passwordSalt: Array.from(salt), peppered,
      fullName, role: "student", status: isPending ? "PENDING" : "ACTIVE",
      mustChangePassword: false, tokenVersion: 1,
      age, educationLevel: String(body.educationLevel).trim(),
      assignedGrade: calculatedGrade, department: null, subject: null,
      phone: body.phone ? String(body.phone).trim() : null,
      profileImage: regProfileImage,
      createdAt: now()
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

    const token = await makeToken(env, user, request);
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
    if (!isUserActive(u)) return err("ይህ መለያ በአስተዳደር ታግዷል።", 403);
    const [token, settings, presenceMap] = await Promise.all([
      makeToken(env, u, request),
      getSystemSettings(env),
      touchUserPresence(env, u, true).catch(() => ({}))
    ]);
    return json({ token, user: safeUser(u, presenceMap, users), settings });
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
  const actorUsersForPerms = (actor.role === "dept_head" || actor.role === "dept_member") ? await all(env, "users") : null;
  const actorPerms = actorUsersForPerms ? computeEffectiveDelegatedPermissions(actor, actorUsersForPerms) : [];
  const hasPerm = (perm) => ADMIN_STAFF_ROLES.includes(actor.role) || actorPerms.includes(perm);
  const canUploadActor = UPLOADER_ROLES.includes(actor.role) || actorPerms.includes("resources") || actorPerms.includes("finance");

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
    const newToken = await makeToken(env, actor, request);
    await recordAuditLog(env, actor, "AUTH_PASSWORD_CHANGE", "user", actor.id, "Self password change", traceId);
    return json({ ok: true, token: newToken, user: safeUser(actor) });
  }

  if (path === "/api/auth/logout" && method === "POST") {
    if (a.sessionId) await revokeUserSessionRow(env, a.sessionId, actor.id);
    await remove(env, "sessions", a.token);
    return json({ ok: true });
  }

  // Multi-Device Active Sessions Management
  if (path === "/api/sessions" && method === "GET") {
    const expireDays = sanitizeSessionExpireDays(actor.sessionExpireDays);
    const rows = await listActiveUserSessionRows(env, actor.id, expireDays);
    const sessions = rows
      .map((r) => ({
        id: String(r.id),
        device_name: r.device_name || "Unknown Device",
        device_type: r.device_type || "desktop",
        browser_name: r.browser_name || "Browser",
        ip_address: r.ip_address || "Unknown",
        location: r.location || "Unknown",
        created_at: r.created_at,
        last_active_at: r.last_active_at,
        is_current: Boolean(a.sessionId && String(r.id) === String(a.sessionId))
      }))
      .sort((x, y) => (x.is_current === y.is_current ? new Date(y.last_active_at || 0).getTime() - new Date(x.last_active_at || 0).getTime() : x.is_current ? -1 : 1));
    return json({ sessions, expireDays, currentSessionId: a.sessionId || null });
  }
  if (path === "/api/sessions/settings" && (method === "PATCH" || method === "PUT")) {
    const reqDays = Number(body.expireDays);
    if (!SESSION_EXPIRE_OPTIONS.includes(reqDays)) {
      return err("ትክክለኛ የመግቢያ ጊዜ ገደብ ይምረጡ (30፣ 90 ወይም 180 ቀን)።", 400);
    }
    actor.sessionExpireDays = reqDays;
    await put(env, "users", actor);
    return json({ ok: true, expireDays: reqDays, user: safeUser(actor, null, actorUsersForPerms) });
  }
  if (path === "/api/sessions/others" && method === "DELETE") {
    const expireDays = sanitizeSessionExpireDays(actor.sessionExpireDays);
    const rows = await listActiveUserSessionRows(env, actor.id, expireDays);
    let revokedCount = 0;
    const tsIso = now();
    const tsSql = sqlDateTime(tsIso);
    if (hasTiDbConfig(env)) {
      try {
        await sql(
          env,
          "UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND id <> ? AND revoked_at IS NULL",
          [tsSql, String(actor.id), String(a.sessionId || "")]
        );
      } catch {}
    }
    for (const r of rows) {
      if (String(r.id) === String(a.sessionId)) continue;
      if (!hasTiDbConfig(env)) {
        await kvPut(env, `user_session:${r.id}`, JSON.stringify({ ...r, revoked_at: tsIso })).catch(() => {});
      }
      revokedCount++;
    }
    const allTokens = await all(env, "sessions").catch(() => []);
    for (const s of allTokens) {
      if (String(s.userId) === String(actor.id) && s.token !== a.token && (!a.sessionId || s.sessionId !== a.sessionId)) {
        await remove(env, "sessions", s.token);
      }
    }
    await recordAuditLog(env, actor, "SESSION_REVOKE_OTHERS", "user", actor.id, `Revoked ${revokedCount} other sessions`, traceId);
    return json({ ok: true, revokedCount });
  }
  const sessionDelMatch = path.match(/^\/api\/sessions\/([A-Za-z0-9_-]{8,64})$/);
  if (sessionDelMatch && method === "DELETE") {
    const targetSessionId = sessionDelMatch[1];
    const targetRow = await getUserSessionRow(env, targetSessionId);
    if (!targetRow || String(targetRow.user_id) !== String(actor.id) || targetRow.revoked_at) {
      return err("የመግቢያ ክፍለ-ጊዜው አልተገኘም።", 404);
    }
    await revokeUserSessionRow(env, targetSessionId, actor.id);
    const currentRevoked = Boolean(a.sessionId && String(targetSessionId) === String(a.sessionId));
    await recordAuditLog(env, actor, "SESSION_REVOKE", "user_session", targetSessionId, currentRevoked ? "Revoked current session" : "Revoked other device session", traceId);
    return json({ ok: true, revokedId: targetSessionId, currentRevoked });
  }

  if (path === "/api/auth/me" && method === "GET") {
    const [settings, presenceMap] = await Promise.all([
      getSystemSettings(env),
      touchUserPresence(env, actor, false).catch(() => ({}))
    ]);
    return json({ user: safeUser(actor, presenceMap, actorUsersForPerms), settings });
  }

  // System Settings & Feature Toggles
  if (path === "/api/system-settings" && method === "GET") {
    return json({ settings: await getSystemSettings(env) });
  }
  if (path === "/api/system-settings" && (method === "PUT" || method === "PATCH")) {
    if (actor.role !== "head") return err("የስርዓት ማስተካከያዎችን መቀየር የሚችለው ዋና ሀላፊ ብቻ ነው።", 403);
    const current = await getSystemSettings(env);
    const providerRaw = body.permanent_storage_provider !== undefined ? String(body.permanent_storage_provider).toUpperCase() : current.permanent_storage_provider;
    const permanent_storage_provider = ["TELEGRAM", "TELECLOUD", "TELEDRIVE", "BOTH_REDUNDANT"].includes(providerRaw) ? providerRaw : "TELEGRAM";
    const rateLimitRaw = body.message_rate_limit_per_min !== undefined ? Number(body.message_rate_limit_per_min) : Number(current.message_rate_limit_per_min || 20);
    const message_rate_limit_per_min = Number.isFinite(rateLimitRaw) ? Math.max(1, Math.min(120, Math.round(rateLimitRaw))) : 20;
    const effectiveTdEnabled = body.teledrive_enabled !== undefined
      ? Boolean(body.teledrive_enabled)
      : (body.permanent_storage_provider !== undefined && permanent_storage_provider === "TELEDRIVE" ? true : current.teledrive_enabled);
    const effectiveTcEnabled = body.telecloud_enabled !== undefined
      ? Boolean(body.telecloud_enabled)
      : (body.permanent_storage_provider !== undefined && (permanent_storage_provider === "TELECLOUD" || permanent_storage_provider === "BOTH_REDUNDANT") ? true : current.telecloud_enabled);
    const next = {
      ...current,
      ...(body.ethiopian_calendar !== undefined ? { ethiopian_calendar: Boolean(body.ethiopian_calendar) } : {}),
      ...(body.absence_alerts !== undefined ? { absence_alerts: Boolean(body.absence_alerts) } : {}),
      ...(body.telegram_bridge_notifications !== undefined ? { telegram_bridge_notifications: Boolean(body.telegram_bridge_notifications) } : {}),
      ...(body.registration_approval_queue !== undefined ? { registration_approval_queue: Boolean(body.registration_approval_queue) } : {}),
      ...(body.universal_exports !== undefined ? { universal_exports: Boolean(body.universal_exports) } : {}),
      ...(body.student_can_message_head !== undefined ? { student_can_message_head: Boolean(body.student_can_message_head) } : {}),
      ...(body.student_can_message_members !== undefined ? { student_can_message_members: Boolean(body.student_can_message_members) } : {}),
      ...(body.restrict_order_to_leadership !== undefined ? { restrict_order_to_leadership: Boolean(body.restrict_order_to_leadership) } : {}),
      message_rate_limit_per_min,
      permanent_storage_provider,
      ...(effectiveTcEnabled !== undefined ? { telecloud_enabled: Boolean(effectiveTcEnabled) } : {}),
      ...(effectiveTdEnabled !== undefined ? { teledrive_enabled: Boolean(effectiveTdEnabled) } : {}),
      updatedAt: now(),
      updatedBy: actor.fullName
    };
    await setDbSetting(env, "portal", next, actor.fullName);
    await kvPut(env, "meta:system_settings", JSON.stringify(next));
    if (hasTiDbConfig(env) && body.permanent_storage_provider !== undefined) {
      const defaultProviderId = permanent_storage_provider === "TELEDRIVE" ? "TELEDRIVE" : permanent_storage_provider === "TELECLOUD" ? "TELECLOUD" : "DRIVE";
      await sql(env, "UPDATE storage_providers SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END, is_enabled = CASE WHEN id = ? THEN 1 ELSE is_enabled END, updated_by = ?, updated_at = ?", [defaultProviderId, defaultProviderId, actor.fullName, now()]).catch(() => {});
    }
    if (body.telecloud_enabled !== undefined || body.permanent_storage_provider !== undefined) {
      const savedTc = (await getDbSetting(env, "telecloud_config").catch(() => null)) || parsePayload(await kvGet(env, "meta:telecloud_config")) || {};
      if (savedTc && typeof savedTc === "object") {
        const syncedTc = {
          ...savedTc,
          ...(effectiveTcEnabled !== undefined ? { enabled: Boolean(effectiveTcEnabled) } : {}),
          ...(body.permanent_storage_provider !== undefined ? { permanentStorageProvider: permanent_storage_provider } : {}),
          updatedAt: now(),
          updatedBy: actor.fullName
        };
        await setDbSetting(env, "telecloud_config", syncedTc, actor.fullName).catch(() => {});
        await kvPut(env, "meta:telecloud_config", JSON.stringify(syncedTc)).catch(() => {});
      }
    }
    if (body.teledrive_enabled !== undefined || body.permanent_storage_provider !== undefined) {
      const savedTd = (await getDbSetting(env, "teledrive_config").catch(() => null)) || parsePayload(await kvGet(env, "meta:teledrive_config")) || {};
      if (savedTd && typeof savedTd === "object") {
        const syncedTd = {
          ...savedTd,
          ...(effectiveTdEnabled !== undefined ? { enabled: Boolean(effectiveTdEnabled) } : {}),
          ...(body.permanent_storage_provider !== undefined ? { permanentStorageProvider: permanent_storage_provider } : {}),
          updatedAt: now(),
          updatedBy: actor.fullName
        };
        await setDbSetting(env, "teledrive_config", syncedTd, actor.fullName).catch(() => {});
        await kvPut(env, "meta:teledrive_config", JSON.stringify(syncedTd)).catch(() => {});
      }
    }
    if (body.student_can_message_head !== undefined || body.student_can_message_members !== undefined) {
      await rebuildDirectoryCache(env).catch(() => {});
    }
    await recordAuditLog(env, actor, "SYSTEM_SETTINGS_UPDATE", "system_settings", "global", next, traceId);
    return json({ settings: next });
  }

  // ---------------- Multi-TiDB (up to 50 Shards / 250 GiB) & Multi-Drive (D1..Dn) Infrastructure Pool ----------------
  const collectInfrastructureSnapshot = async (runProbe = false) => {
    const allShards = getAllConfiguredTiDbShards(env);
    const kvShardMeta = parsePayload(await rawKvGet(env, "meta:tidb_shard_status")) || {};
    let regRowsMap = new Map();
    if (hasTiDbConfig(env) && !runProbe) {
      try {
        const regRows = await sql(env, "SELECT * FROM senbet_shard_registry");
        regRowsMap = new Map(regRows.map((r) => [String(r.shard_id), r]));
      } catch {}
    }

    const shardResults = [];
    for (const s of allShards) {
      const reg = regRowsMap.get(s.shardId);
      const cached = kvShardMeta[s.shardId] || {};
      let status = s.enabled === false ? "DISABLED" : (reg?.status || cached.status || "ACTIVE");
      let usedBytes = Number(reg?.used_bytes ?? cached.usedBytes ?? 0);
      let errorMsg = reg?.last_error ?? cached.lastError ?? null;
      let latencyMs = Number(cached.latencyMs || 0);
      let lastCheckedAt = reg?.last_checked_at ?? cached.lastCheckedAt ?? null;
      const maxBytes = Number(reg?.max_bytes || s.maxBytes || SHARD_SOFT_CAP_BYTES);

      if (runProbe && s.enabled !== false) {
        const t0 = Date.now();
        try {
          const rows = await execShardSql(s, "SELECT COALESCE(SUM(data_length + index_length), 0) AS used_bytes FROM information_schema.tables WHERE table_schema = ?", [s.database]);
          latencyMs = Date.now() - t0;
          usedBytes = Number(rows[0]?.used_bytes || 0);
          status = usedBytes >= maxBytes ? "FULL" : "ACTIVE";
          errorMsg = null;
          lastCheckedAt = now();
          if (hasTiDbConfig(env)) {
            await sql(env, "INSERT INTO senbet_shard_registry (shard_id, shard_index, label, org_email_or_note, org_index, starter_index, port, used_bytes, max_bytes, status, last_checked_at, created_at, last_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL) ON DUPLICATE KEY UPDATE shard_index=VALUES(shard_index), label=VALUES(label), org_email_or_note=VALUES(org_email_or_note), port=VALUES(port), used_bytes=VALUES(used_bytes), max_bytes=VALUES(max_bytes), status=VALUES(status), last_checked_at=VALUES(last_checked_at), last_error=NULL", [
              s.shardId, s.shardIndex || 1, s.label || s.shardId, s.orgEmailOrNote || null, s.orgIndex || 1, s.starterIndex || 1, s.port || 4000, usedBytes, maxBytes, status, lastCheckedAt, sqlDateTime(s.createdAt) || lastCheckedAt
            ]).catch(() => {});
          }
        } catch (e) {
          latencyMs = Date.now() - t0;
          status = "ERROR";
          errorMsg = String(e?.message || e);
          lastCheckedAt = now();
          if (hasTiDbConfig(env)) {
            await sql(env, "UPDATE senbet_shard_registry SET status='ERROR', last_checked_at=?, last_error=? WHERE shard_id=?", [lastCheckedAt, errorMsg, s.shardId]).catch(() => {});
          }
          await logHealthEvent(env, { traceId, stage: "TIDB_SHARD_EXEC", targetNode: s.shardId, message: `ችግሩ በ${s.shardId} TiDB instance ላይ ነው`, details: errorMsg, statusCode: 502 });
        }
        kvShardMeta[s.shardId] = { usedBytes, status, latencyMs, lastCheckedAt, lastError: errorMsg };
      }

      shardResults.push({
        shardId: s.shardId,
        shardIndex: s.shardIndex || 1,
        label: s.label || `TiDB Shard #${s.shardIndex || 1}`,
        orgEmailOrNote: s.orgEmailOrNote || "",
        orgIndex: s.orgIndex,
        starterIndex: s.starterIndex,
        host: s.host,
        port: s.port || 4000,
        username: s.username,
        database: s.database,
        usedBytes,
        maxBytes,
        physicalCapacityBytes: 5 * 1024 * 1024 * 1024,
        enabled: s.enabled !== false,
        source: s.source || "admin",
        passwordConfigured: Boolean(s.password),
        passwordMask: maskSecret(s.password),
        connectionUrlConfigured: Boolean(s.password),
        status,
        latencyMs,
        lastCheckedAt,
        createdAt: s.createdAt || null,
        error: errorMsg
      });
    }
    if (runProbe) {
      await rawKvPut(env, "meta:tidb_shard_status", JSON.stringify(kvShardMeta)).catch(() => {});
    }

    const driveEntries = await getAllDriveAccountEntries(env);
    const quotaMap = await getDriveQuotaMap(env);
    const nowMs = Date.now();
    const driveResults = [];
    for (const d of driveEntries) {
      const q = quotaMap[d.driveId];
      let status = d.enabled === false ? "DISABLED" : (q?.status || "ACTIVE");
      let limitBytes = Number(q?.limitBytes || 16106127360);
      let usageBytes = Number(q?.usageBytes || 0);
      let availableBytes = Number(q?.availableBytes ?? 15843983360);
      let pendingReservedBytes = q && q.pendingReservedUntil > nowMs ? Number(q.pendingReservedBytes || 0) : 0;
      let pendingReservedUntil = Number(q?.pendingReservedUntil || 0);
      let mailRemainingQuota = Number(q?.mailRemainingQuota ?? 100);
      let errorMsg = q?.error || null;

      if (runProbe && d.enabled !== false) {
        try {
          const fresh = await refreshDriveQuota(env, d);
          limitBytes = fresh.limitBytes;
          usageBytes = fresh.usageBytes;
          availableBytes = fresh.availableBytes;
          mailRemainingQuota = fresh.mailRemainingQuota;
          status = fresh.status;
          pendingReservedBytes = 0;
          pendingReservedUntil = 0;
          errorMsg = null;
        } catch (e) {
          status = "ERROR";
          errorMsg = String(e?.message || e);
          await saveDriveQuotaRecord(env, d.driveId, { status: "ERROR", error: errorMsg }).catch(() => {});
          await logHealthEvent(env, { traceId, stage: "GAS_DRIVE_QUOTA", targetNode: d.driveId, message: `ችግሩ በ${d.label} (${d.driveId}) ላይ ነው`, details: errorMsg, statusCode: 502 });
        }
      }

      driveResults.push({
        driveId: d.driveId,
        accountIndex: Number(d.accountIndex || driveNumericSuffix(d.driveId) || 1),
        label: d.label,
        ownerEmail: d.ownerEmail || q?.ownerEmail || "",
        scriptUrl: d.scriptUrl,
        folderId: d.folderId || "",
        enabled: d.enabled !== false,
        source: d.source || "admin",
        hmacSecretConfigured: Boolean(d.hasOwnHmacSecret || d.hmacSecret),
        hmacSecretMask: d.hasOwnHmacSecret ? maskSecret(d.hmacSecret) : "",
        limitBytes,
        usageBytes,
        availableBytes,
        pendingReservedBytes,
        pendingReservedUntil,
        mailRemainingQuota,
        status,
        lastCheckedAt: q?.lastCheckedAt || d.lastCheckedAt || null,
        updatedAt: d.updatedAt || null,
        error: errorMsg
      });
    }

    const enabledShards = shardResults.filter((s) => s.enabled);
    const activeWriteShard = enabledShards.find((s) => s.status === "ACTIVE" && s.usedBytes < s.maxBytes) || enabledShards[0] || null;
    const enabledDrives = driveResults.filter((d) => d.enabled);
    const activeWriteDrive = enabledDrives.find((d) => d.status !== "ERROR" && Math.max(0, d.availableBytes - d.pendingReservedBytes) > 50 * 1024 * 1024) || enabledDrives[0] || null;

    const pool = {
      tidb: {
        configuredCount: shardResults.length,
        activeCount: enabledShards.length,
        unlimited: true,
        maxShards: null,
        physicalCapacityBytes: enabledShards.length * 5 * 1024 * 1024 * 1024,
        maxPossibleBytes: null,
        softCapTotalBytes: enabledShards.reduce((sum, s) => sum + s.maxBytes, 0),
        totalUsedBytes: enabledShards.reduce((sum, s) => sum + s.usedBytes, 0),
        activeWriteShardId: activeWriteShard?.shardId || null
      },
      drive: {
        configuredCount: driveResults.length,
        activeCount: enabledDrives.length,
        totalLimitBytes: enabledDrives.reduce((sum, d) => sum + d.limitBytes, 0),
        totalUsageBytes: enabledDrives.reduce((sum, d) => sum + d.usageBytes, 0),
        totalAvailableBytes: enabledDrives.reduce((sum, d) => sum + Math.max(0, d.availableBytes - d.pendingReservedBytes), 0),
        totalMailRemainingQuota: enabledDrives.reduce((sum, d) => sum + d.mailRemainingQuota, 0),
        activeWriteDriveId: activeWriteDrive?.driveId || null
      }
    };
    return { shards: shardResults, drives: driveResults, pool };
  };

  if (path === "/api/admin/infrastructure" && method === "GET") {
    if (actor.role !== "head") return err("የመሠረተ ልማት አስተዳደር ለዋና ሀላፊ ብቻ ነው።", 403);
    const runProbe = url.searchParams.get("probe") === "1";
    const snap = await collectInfrastructureSnapshot(runProbe);
    return json({ ...snap, checkedAt: now() });
  }

  if (path === "/api/admin/tidb-shards/test" && method === "POST") {
    if (actor.role !== "head") return err("ፈቃድ የለዎትም።", 403);
    if (body.connectionUrl) {
      const parsedConn = parseTiDbConnectionUrl(body.connectionUrl);
      if (parsedConn?.error) return err(parsedConn.error, 400);
    }
    const existingAll = getAllConfiguredTiDbShards(env);
    const slot = normalizeShardSlot(body, existingAll.length);
    let password = slot.password;
    if (!password) {
      const existing = existingAll.find((s) => s.shardId === slot.shardId);
      password = existing?.password || "";
    }
    if (!isValidTiDbHost(slot.host)) {
      return err("ትክክለኛ የTiDB Cloud Hostname ያስገቡ (ለምሳሌ gateway01.us-west-2.prod.aws.tidbcloud.com)።", 400);
    }
    if (!slot.username || !password || !slot.database) {
      return err("Username፣ Password እና Database Name (ወይም Connection String) መሙላት አለባቸው።", 400);
    }
    const t0 = Date.now();
    try {
      const testCfg = { ...slot, password };
      const rows = await execShardSql(testCfg, "SELECT COALESCE(SUM(data_length + index_length), 0) AS used_bytes FROM information_schema.tables WHERE table_schema = ?", [slot.database]);
      const latencyMs = Date.now() - t0;
      const usedBytes = Number(rows[0]?.used_bytes || 0);
      return json({ ok: true, shardId: slot.shardId, shardIndex: slot.shardIndex, usedBytes, maxBytes: slot.maxBytes, status: usedBytes >= slot.maxBytes ? "FULL" : "ACTIVE", latencyMs });
    } catch (e) {
      return err(`የTiDB ግንኙነት (${slot.shardId}) አልተሳካም: ${String(e?.message || e)}`, 502);
    }
  }

  if (path === "/api/admin/tidb-shards/rebalance" && method === "POST") {
    if (actor.role !== "head") return err("ፈቃድ የለዎትም።", 403);
    let reclaimedRecords = 0;
    if (body.reclaim !== false) {
      try { reclaimedRecords = await cleanupExpiredFiles(env); } catch {}
    }
    const snap = await collectInfrastructureSnapshot(true);
    await recordAuditLog(env, actor, "TIDB_SHARDS_REBALANCE", "tidb_pool", `${snap.shards.length}_shards`, `Refreshed ${snap.shards.length} shards; reclaimed ${reclaimedRecords} expired items; write target=${snap.pool.tidb.activeWriteShardId || "none"}`, traceId);
    return json({ ok: true, reclaimedRecords, ...snap, checkedAt: now() });
  }

  if (path === "/api/admin/tidb-shards/reorder" && method === "PATCH") {
    if (actor.role !== "head") return err("ፈቃድ የለዎትም።", 403);
    const rawIds = Array.isArray(body.shardIds) ? body.shardIds : Array.isArray(body.orderedIds) ? body.orderedIds : [];
    const orderedIds = rawIds.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
    if (!orderedIds.length) return err("የShards ቅደም ተከተል አልተላከም።", 400);
    const rawSaved = parsePayload(await rawKvGet(env, "meta:tidb_shards"));
    const adminList = Array.isArray(rawSaved) ? rawSaved.map((s, idx) => normalizeShardSlot(s, idx)) : [];
    const orderMap = new Map(orderedIds.map((id, i) => [id, i + 1]));
    let fallbackOrd = orderedIds.length + 1;
    const updated = adminList.map((s) => ({
      ...s,
      shardIndex: orderMap.get(s.shardId.toLowerCase()) || fallbackOrd++,
      updatedAt: now(),
      updatedBy: actor.fullName
    }));
    const sorted = sortShards(updated);
    await rawKvPut(env, "meta:tidb_shards", JSON.stringify(sorted));
    if (hasTiDbConfig(env)) {
      for (const s of sorted) {
        await sql(env, "UPDATE senbet_shard_registry SET shard_index = ? WHERE shard_id = ?", [s.shardIndex, s.shardId]).catch(() => {});
      }
    }
    invalidateInfraCache(env);
    await hydrateDynamicInfraCache(env, true);
    await recordAuditLog(env, actor, "TIDB_SHARDS_REORDER", "tidb_pool", sorted.map((s) => s.shardId).join(","), "Reordered TiDB shard routing priority", traceId);
    const snap = await collectInfrastructureSnapshot(false);
    return json({ ok: true, ...snap });
  }

  if (path === "/api/admin/tidb-shards" && method === "POST") {
    if (actor.role !== "head") return err("የTiDB Shard ማከል ወይም መቀየር የሚችለው ዋና ሀላፊ ብቻ ነው።", 403);
    if (body.connectionUrl) {
      const parsedConn = parseTiDbConnectionUrl(body.connectionUrl);
      if (parsedConn?.error) return err(parsedConn.error, 400);
    }
    const existingAll = getAllConfiguredTiDbShards(env);
    const maxIdx = existingAll.reduce((m, s) => Math.max(m, Number(s.shardIndex || 0)), 0);
    let candidate = normalizeShardSlot(body, maxIdx);
    if (!body.shardId && !body.orgIndex && !body.starterIndex) {
      let nextNum = maxIdx + 1;
      let autoId = `shard_${String(nextNum).padStart(2, "0")}`;
      while (existingAll.some((s) => s.shardId.toLowerCase() === autoId.toLowerCase())) {
        nextNum += 1;
        autoId = `shard_${String(nextNum).padStart(2, "0")}`;
      }
      candidate = { ...candidate, shardId: autoId, shardIndex: Number(body.shardIndex) > 0 ? Number(body.shardIndex) : nextNum };
    }
    const existingShard = existingAll.find((s) => s.shardId.toLowerCase() === candidate.shardId.toLowerCase());
    const password = candidate.password || (existingShard?.password || "");

    if (!isValidShardId(candidate.shardId)) {
      return err("የShard መለያ ስም 2–64 ፊደላት/ቁጥሮች ወይም _ / - ብቻ መሆን አለበት።", 400);
    }
    if (!isValidTiDbHost(candidate.host)) {
      return err("ትክክለኛ የTiDB Cloud Hostname ያስገቡ (ለምሳሌ gateway01.us-west-2.prod.aws.tidbcloud.com)።", 400);
    }
    if (!candidate.username || !password || !candidate.database) {
      return err("Username፣ Password እና Database Name (ወይም Connection String) መሙላት አለባቸው።", 400);
    }

    const newShard = {
      ...candidate,
      shardId: existingShard ? existingShard.shardId : candidate.shardId,
      password,
      source: "admin",
      createdAt: existingShard?.createdAt || now(),
      updatedAt: now(),
      updatedBy: actor.fullName
    };

    // Test connectivity first before persisting
    const t0 = Date.now();
    let usedBytes = 0;
    let latencyMs = 0;
    try {
      const rows = await execShardSql(newShard, "SELECT COALESCE(SUM(data_length + index_length), 0) AS used_bytes FROM information_schema.tables WHERE table_schema = ?", [newShard.database]);
      latencyMs = Date.now() - t0;
      usedBytes = Number(rows[0]?.used_bytes || 0);
    } catch (e) {
      return err(`ከ${newShard.shardId} ጋር መገናኘት አልተቻለም: ${String(e?.message || e)}`, 502);
    }

    // Initialize required tables on the newly saved shard
    try {
      if (newShard.shardId === "org01_s1" || existingAll.length === 0) {
        for (const stmt of DDL) await execShardSql(newShard, stmt);
        for (const tbl of ["senbet_resources", "senbet_materials", "senbet_reports"]) {
          for (const colDef of BACKUP_COLUMN_MIGRATIONS) {
            await execShardSql(newShard, `ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS ${colDef}`).catch(() => {});
          }
        }
      } else {
        await initDataShardSchema(newShard);
      }
    } catch (e) {
      return err(`የ${newShard.shardId} ሰንጠረዦችን ማዘጋጀት አልተቻለም: ${String(e?.message || e)}`, 502);
    }

    const rawSaved = parsePayload(await rawKvGet(env, "meta:tidb_shards"));
    const nextAdminList = Array.isArray(rawSaved) ? rawSaved.filter((s) => normalizeShardSlot(s).shardId.toLowerCase() !== newShard.shardId.toLowerCase()) : [];
    nextAdminList.push(newShard);
    await rawKvPut(env, "meta:tidb_shards", JSON.stringify(sortShards(nextAdminList)));

    const kvShardMeta = parsePayload(await rawKvGet(env, "meta:tidb_shard_status")) || {};
    const status = newShard.enabled === false ? "DISABLED" : (usedBytes >= newShard.maxBytes ? "FULL" : "ACTIVE");
    kvShardMeta[newShard.shardId] = { usedBytes, status, latencyMs, lastCheckedAt: now(), lastError: null };
    await rawKvPut(env, "meta:tidb_shard_status", JSON.stringify(kvShardMeta));

    invalidateInfraCache(env);
    await hydrateDynamicInfraCache(env, true);
    if (hasTiDbConfig(env)) {
      await ensureBootstrapped(env).catch(() => {});
      await ensureFinanceSeed(env).catch(() => {});
      await sql(env, "INSERT INTO senbet_shard_registry (shard_id, shard_index, label, org_email_or_note, org_index, starter_index, port, used_bytes, max_bytes, status, last_checked_at, created_at, last_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL) ON DUPLICATE KEY UPDATE shard_index=VALUES(shard_index), label=VALUES(label), org_email_or_note=VALUES(org_email_or_note), port=VALUES(port), used_bytes=VALUES(used_bytes), max_bytes=VALUES(max_bytes), status=VALUES(status), last_checked_at=VALUES(last_checked_at), last_error=NULL", [
        newShard.shardId, newShard.shardIndex, newShard.label, newShard.orgEmailOrNote || null, newShard.orgIndex, newShard.starterIndex, newShard.port, usedBytes, newShard.maxBytes, status, now(), sqlDateTime(newShard.createdAt) || now()
      ]).catch(() => {});
    }

    await recordAuditLog(env, actor, "TIDB_SHARD_SAVE", "tidb_shard", newShard.shardId, `Saved ${newShard.shardId} (#${newShard.shardIndex}, ${newShard.database})`, traceId);
    const snap = await collectInfrastructureSnapshot(false);
    return json({ ok: true, shardId: newShard.shardId, latencyMs, ...snap }, 201);
  }

  const shardDelMatch = path.match(/^\/api\/admin\/tidb-shards\/([a-z0-9_-]{2,64})$/i);
  if (shardDelMatch && method === "DELETE") {
    if (actor.role !== "head") return err("ፈቃድ የለዎትም።", 403);
    const shardId = shardDelMatch[1].toLowerCase();
    const existingAll = getAllConfiguredTiDbShards(env);
    const targetShard = existingAll.find((s) => s.shardId.toLowerCase() === shardId);
    const targetKey = targetShard?.shardId || shardId;
    if (hasTiDbConfig(env)) {
      try {
        const locCountRows = await sql(env, "SELECT COUNT(*) AS cnt FROM senbet_entity_locator WHERE shard_id = ?", [targetKey]);
        const locCount = Number(locCountRows[0]?.cnt || 0);
        const msgCountRows = await sql(env, "SELECT COUNT(*) AS cnt FROM recipient_inbox_index WHERE message_shard_id = ?", [targetKey]).catch(() => [{ cnt: 0 }]);
        const msgCount = Number(msgCountRows[0]?.cnt || 0);
        if (locCount > 0 || msgCount > 0) {
          return err(`በዚህ TiDB Shard (${targetKey}) ውስጥ ንቁ መረጃዎች (${locCount + msgCount} መዝገቦች) ስላሉ መሰረዝ አይቻልም። መጀመሪያ የማሰናከያ (Disable) ቁልፍን ይጠቀሙ።`, 409);
        }
      } catch {}
    }
    const rawSaved = parsePayload(await rawKvGet(env, "meta:tidb_shards"));
    const nextAdminList = Array.isArray(rawSaved) ? rawSaved.filter((s) => normalizeShardSlot(s).shardId.toLowerCase() !== shardId) : [];
    await rawKvPut(env, "meta:tidb_shards", JSON.stringify(nextAdminList));
    const kvShardMeta = parsePayload(await rawKvGet(env, "meta:tidb_shard_status")) || {};
    delete kvShardMeta[targetKey];
    delete kvShardMeta[shardId];
    await rawKvPut(env, "meta:tidb_shard_status", JSON.stringify(kvShardMeta));

    invalidateInfraCache(env);
    await hydrateDynamicInfraCache(env, true);
    if (hasTiDbConfig(env)) {
      await sql(env, "DELETE FROM senbet_shard_registry WHERE shard_id = ?", [targetKey]).catch(() => {});
    }
    await recordAuditLog(env, actor, "TIDB_SHARD_DELETE", "tidb_shard", targetKey, `Removed TiDB shard ${targetKey}`, traceId);
    const snap = await collectInfrastructureSnapshot(false);
    return json({ ok: true, ...snap });
  }

  if (path === "/api/admin/drive-accounts/test" && method === "POST") {
    if (actor.role !== "head") return err("ፈቃድ የለዎትም።", 403);
    const scriptUrl = String(body.scriptUrl || "").trim();
    const driveId = String(body.driveId || "D_TEST").trim().toUpperCase();
    const folderId = typeof body.folderId === "string" ? body.folderId.trim() : "";
    if (!isValidDriveScriptUrl(scriptUrl)) {
      return err("ትክክለኛ Google Apps Script Web App URL ያስገቡ (https://script.google.com/macros/s/.../exec)።", 400);
    }
    if (folderId && !/^[A-Za-z0-9_-]{10,128}$/.test(folderId)) {
      return err("የGoogle Drive Folder ID ቅርጸት ትክክል አይደለም።", 400);
    }
    let hmacSecret = typeof (body.hmacSecret ?? body.gasSecretToken) === "string" ? String(body.hmacSecret ?? body.gasSecretToken).trim() : "";
    if (!hmacSecret && body.driveId) {
      const existingDrive = (await getAllDriveAccountEntries(env)).find((d) => d.driveId === driveId);
      hmacSecret = existingDrive?.hmacSecret || "";
    }
    try {
      const quota = await callDriveScript(env, { driveId, label: driveId, scriptUrl, folderId, hmacSecret }, {
        action: "quota",
        ...(folderId ? { folderId } : {})
      });
      if (!quota?.ok && quota?.error) throw new Error(quota.error);
      const limitBytes = Number(quota.limitBytes || 16106127360);
      const usageBytes = Number(quota.usageBytes || 0);
      const availableBytes = Number(quota.availableBytes ?? Math.max(0, limitBytes - usageBytes - 262144000));
      const mailRemainingQuota = Number(quota.mailRemainingQuota ?? 100);
      return json({
        ok: true,
        driveId,
        folderId: quota.folderId || folderId || null,
        tempFolderId: quota.tempFolderId || null,
        limitBytes,
        usageBytes,
        availableBytes,
        mailRemainingQuota
      });
    } catch (e) {
      return err(`የGoogle Drive (${driveId}) ሙከራ አልተሳካም: ${String(e?.message || e)}`, 502);
    }
  }

  if (path === "/api/admin/drive-accounts" && method === "POST") {
    if (actor.role !== "head") return err("የGoogle Drive አካውንት ማከል የሚችለው ዋና ሀላፊ ብቻ ነው።", 403);
    const currentEntries = await getAllDriveAccountEntries(env);
    let driveId = String(body.driveId || "").trim().toUpperCase();
    if (!driveId) {
      let idx = 1;
      while (currentEntries.some((d) => d.driveId === `D${idx}`)) idx++;
      driveId = `D${idx}`;
    }
    if (!isValidDriveId(driveId)) {
      return err("የDrive መለያ ቅርጸት ትክክል አይደለም (ለምሳሌ D1, D2, D5, MEDIA_1)።", 400);
    }
    const scriptUrl = String(body.scriptUrl || "").trim();
    if (!isValidDriveScriptUrl(scriptUrl)) {
      return err("ትክክለኛ Google Apps Script Web App URL ያስገቡ (https://script.google.com/macros/s/.../exec)።", 400);
    }
    const folderId = typeof body.folderId === "string" ? body.folderId.trim() : "";
    if (folderId && !/^[A-Za-z0-9_-]{10,128}$/.test(folderId)) {
      return err("የGoogle Drive Folder ID ቅርጸት ትክክል አይደለም።", 400);
    }
    const ownerEmail = typeof body.ownerEmail === "string" ? body.ownerEmail.trim().slice(0, 255) : "";
    if (ownerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ownerEmail)) {
      return err("የGoogle Drive ባለቤት ኢሜይል ቅርጸት ትክክል አይደለም።", 400);
    }
    const existingEntry = currentEntries.find((d) => d.driveId === driveId);
    const rawSecretInput = typeof (body.hmacSecret ?? body.gasSecretToken) === "string" ? String(body.hmacSecret ?? body.gasSecretToken).trim() : "";
    const hmacSecret = rawSecretInput || (existingEntry?.hasOwnHmacSecret ? existingEntry.hmacSecret : "");
    const maxIndex = currentEntries.reduce((m, d) => Math.max(m, Number(d.accountIndex || 0)), 0);
    const parsedAccountIndex = Number(body.accountIndex);
    const accountIndex = Number.isInteger(parsedAccountIndex) && parsedAccountIndex > 0
      ? parsedAccountIndex
      : (existingEntry?.accountIndex || (maxIndex + 1));
    const label = String(body.label || existingEntry?.label || `Drive #${driveId.replace(/^D/, "") || accountIndex}`).trim().slice(0, 64);
    const enabled = body.enabled !== undefined ? Boolean(body.enabled) : true;

    let quotaRes = null;
    try {
      quotaRes = await refreshDriveQuota(env, {
        driveId,
        accountIndex,
        label,
        ownerEmail: ownerEmail || existingEntry?.ownerEmail || "",
        folderId,
        scriptUrl,
        hmacSecret,
        createdAt: existingEntry?.createdAt || now()
      });
    } catch (e) {
      return err(`የGoogle Drive (${driveId}) ኮታ ማረጋገጫ አልተሳካም: ${String(e?.message || e)}`, 502);
    }

    const rawSaved = parsePayload(await rawKvGet(env, "meta:drive_accounts"));
    const nextAdminDrives = Array.isArray(rawSaved) ? rawSaved.filter((d) => String(d.driveId || "").toUpperCase() !== driveId) : [];
    if (driveId !== "D1" && !nextAdminDrives.some((d) => String(d.driveId || "").toUpperCase() === "D1")) {
      const curD1 = currentEntries.find((d) => d.driveId === "D1");
      if (curD1 && curD1.source === "admin") {
        nextAdminDrives.push({
          driveId: "D1",
          accountIndex: curD1.accountIndex || 1,
          label: curD1.label,
          ownerEmail: curD1.ownerEmail || "",
          scriptUrl: curD1.scriptUrl,
          folderId: curD1.folderId || "",
          hmacSecret: curD1.hasOwnHmacSecret ? curD1.hmacSecret : "",
          enabled: curD1.enabled !== false,
          lastCheckedAt: curD1.lastCheckedAt || now(),
          createdAt: curD1.createdAt || curD1.updatedAt || now(),
          updatedAt: curD1.updatedAt || now(),
          updatedBy: curD1.updatedBy || actor.fullName
        });
      }
    }
    nextAdminDrives.push({
      driveId,
      accountIndex,
      label,
      ownerEmail: ownerEmail || existingEntry?.ownerEmail || "",
      scriptUrl,
      folderId,
      hmacSecret,
      enabled,
      lastCheckedAt: quotaRes.lastCheckedAt || now(),
      createdAt: existingEntry?.createdAt || now(),
      updatedAt: now(),
      updatedBy: actor.fullName
    });
    const sortedAdminDrives = sortDriveConfigs(nextAdminDrives);
    await rawKvPut(env, "meta:drive_accounts", JSON.stringify(sortedAdminDrives));

    if (driveId === "D1") {
      const curTg = (await getDbSetting(env, "drive_telegram")) || parsePayload(await rawKvGet(env, "meta:telegram_config")) || {};
      const nextTg = {
        ...curTg,
        driveScriptUrl: scriptUrl,
        ...(folderId ? { folderId } : {}),
        updatedAt: now(),
        updatedBy: actor.fullName
      };
      await Promise.all([
        setDbSetting(env, "drive_telegram", nextTg, actor.fullName),
        kvPut(env, "meta:telegram_config", JSON.stringify(nextTg))
      ]).catch(() => {});
    }

    const tgCfg = await getTelegramConfig(env).catch(() => null);
    let gasSynced = false;
    if (tgCfg?.botToken && tgCfg?.chatId && enabled) {
      const syncRes = await callDriveScript(env, { driveId, label, scriptUrl, hmacSecret }, {
        action: "configureTelegram",
        botToken: tgCfg.botToken,
        chatId: tgCfg.chatId,
        folderId: folderId || tgCfg.folderId || undefined,
        autoSyncEnabled: tgCfg.autoRelayOnDriveUpload
      }).catch(() => null);
      gasSynced = Boolean(syncRes?.ok);
    }

    invalidateInfraCache(env);
    await hydrateDynamicInfraCache(env, true);
    await syncDriveAccountsRegistry(env).catch(() => {});
    await recordAuditLog(env, actor, "DRIVE_ACCOUNT_SAVE", "drive_account", driveId, `Saved ${driveId} (#${accountIndex}, ${label})`, traceId);
    const snap = await collectInfrastructureSnapshot(false);
    return json({ ok: true, driveId, quota: quotaRes, gasSynced, ...snap }, 201);
  }

  if (path === "/api/admin/drive-accounts/reorder" && method === "PATCH") {
    if (actor.role !== "head") return err("ፈቃድ የለዎትም።", 403);
    const rawIds = Array.isArray(body.orderedDriveIds) ? body.orderedDriveIds : Array.isArray(body.orderedIds) ? body.orderedIds : [];
    const orderedIds = rawIds.map((x) => String(x || "").trim().toUpperCase()).filter(Boolean);
    if (!orderedIds.length) return err("የቅደም ተከተል ዝርዝር (orderedDriveIds) ያስፈልጋል።", 400);

    const currentEntries = await getAllDriveAccountEntries(env);
    const rawSaved = parsePayload(await rawKvGet(env, "meta:drive_accounts"));
    const byId = new Map((Array.isArray(rawSaved) ? rawSaved : []).map((d) => [String(d.driveId || "").toUpperCase(), d]));
    for (const e of currentEntries) {
      if (!byId.has(e.driveId)) {
        byId.set(e.driveId, {
          driveId: e.driveId,
          accountIndex: e.accountIndex || 1,
          label: e.label,
          ownerEmail: e.ownerEmail || "",
          scriptUrl: e.scriptUrl,
          folderId: e.folderId || "",
          hmacSecret: e.hasOwnHmacSecret ? e.hmacSecret : "",
          enabled: e.enabled !== false,
          lastCheckedAt: e.lastCheckedAt || null,
          createdAt: e.createdAt || now(),
          updatedAt: now(),
          updatedBy: actor.fullName
        });
      }
    }

    const seen = new Set();
    let idx = 1;
    const updatedList = [];
    for (const id of orderedIds) {
      const entry = byId.get(id);
      if (!entry || seen.has(id)) continue;
      seen.add(id);
      updatedList.push({ ...entry, accountIndex: idx++, updatedAt: now(), updatedBy: actor.fullName });
    }
    for (const entry of sortDriveConfigs([...byId.values()])) {
      const id = String(entry.driveId || "").toUpperCase();
      if (seen.has(id)) continue;
      seen.add(id);
      updatedList.push({ ...entry, accountIndex: idx++ });
    }
    await rawKvPut(env, "meta:drive_accounts", JSON.stringify(updatedList));
    invalidateInfraCache(env);
    await hydrateDynamicInfraCache(env, true);
    await syncDriveAccountsRegistry(env).catch(() => {});
    await recordAuditLog(env, actor, "DRIVE_ACCOUNT_REORDER", "drive_pool", "priority", `Reordered drives: ${updatedList.map((d) => d.driveId).join(", ")}`, traceId);
    const snap = await collectInfrastructureSnapshot(false);
    return json({ ok: true, ...snap });
  }

  const driveDelMatch = path.match(/^\/api\/admin\/drive-accounts\/([A-Za-z0-9_-]{2,32})$/i);
  if (driveDelMatch && method === "DELETE") {
    if (actor.role !== "head") return err("ፈቃድ የለዎትም።", 403);
    const driveId = driveDelMatch[1].toUpperCase();

    let activeRefCount = 0;
    for (const tbl of ["resources", "materials", "reports"]) {
      const rows = await all(env, tbl).catch(() => []);
      for (const r of rows) {
        if (String(r?.driveId || "").toUpperCase() === driveId) activeRefCount++;
        else if (Array.isArray(r?.storageChunks) && r.storageChunks.some((c) => String(c?.driveId || "").toUpperCase() === driveId)) activeRefCount++;
      }
    }
    if (hasTiDbConfig(env)) {
      const partRows = await sql(env, "SELECT COUNT(*) AS cnt FROM senbet_material_parts WHERE UPPER(drive_id) = ?", [driveId]).catch(() => []);
      activeRefCount += Number(partRows[0]?.cnt || 0);
    }
    if (activeRefCount > 0) {
      return err(`ይህ Google Drive አካውንት (${driveId}) ${activeRefCount} ንቁ ፋይሎችን ስለያዘ መሰረዝ አይችልም፤ መጀመሪያ ፋይሎቹን ይሰርዙ ወይም አካውንቱን DISABLE ያድርጉት።`, 409);
    }

    const rawSaved = parsePayload(await rawKvGet(env, "meta:drive_accounts"));
    const nextAdminDrives = Array.isArray(rawSaved) ? rawSaved.filter((d) => String(d.driveId || "").toUpperCase() !== driveId) : [];
    await rawKvPut(env, "meta:drive_accounts", JSON.stringify(nextAdminDrives));

    const quotaMap = parsePayload(await rawKvGet(env, "meta:drive_quotas")) || {};
    delete quotaMap[driveId];
    await rawKvPut(env, "meta:drive_quotas", JSON.stringify(quotaMap));

    if (driveId === "D1") {
      const curTg = (await getDbSetting(env, "drive_telegram")) || parsePayload(await rawKvGet(env, "meta:telegram_config")) || null;
      if (curTg && curTg.driveScriptUrl) {
        const nextTg = { ...curTg, driveScriptUrl: "", updatedAt: now(), updatedBy: actor.fullName };
        await Promise.all([
          setDbSetting(env, "drive_telegram", nextTg, actor.fullName),
          kvPut(env, "meta:telegram_config", JSON.stringify(nextTg))
        ]).catch(() => {});
      }
    }

    if (hasTiDbConfig(env)) {
      await sql(env, "DELETE FROM senbet_drive_accounts WHERE drive_id = ?", [driveId]).catch(() => {});
    }
    invalidateInfraCache(env);
    await hydrateDynamicInfraCache(env, true);
    await recordAuditLog(env, actor, "DRIVE_ACCOUNT_DELETE", "drive_account", driveId, `Removed Drive account ${driveId}`, traceId);
    const snap = await collectInfrastructureSnapshot(false);
    return json({ ok: true, ...snap });
  }

  // TeleCloud (Ethio telecom S3-Compatible Object Storage) Admin Config & Live Test
  if (path === "/api/admin/telecloud-config/test" && method === "POST") {
    if (actor.role !== "head") return err("የTeleCloud ግንኙነት መሞከር የሚችለው ዋና ሀላፊ ብቻ ነው።", 403);
    const existing = await getTeleCloudConfig(env);
    const endpointUrl = String(body.endpointUrl ?? existing.endpointUrl ?? "").trim().replace(/\/+$/, "");
    const region = String(body.region ?? existing.region ?? "af-east-1").trim() || "af-east-1";
    const bucketName = String(body.bucketName ?? existing.bucketName ?? "").trim();
    const accessKeyId = String(body.accessKeyId ?? "").trim() || existing.accessKeyId;
    const secretAccessKey = String(body.secretAccessKey ?? "").trim() || existing.secretAccessKey;
    const keyPrefix = normalizeTeleCloudPrefix(body.keyPrefix ?? existing.keyPrefix ?? "senbet/");

    if (endpointUrl && !isValidTeleCloudEndpoint(endpointUrl)) {
      return err("ትክክለኛ HTTPS የTeleCloud Endpoint URL ያስገቡ (ለምሳሌ https://obs.ethiotelecom.et)።", 400);
    }
    if (bucketName && !isValidTeleCloudBucketName(bucketName)) {
      return err("የTeleCloud Bucket ስም 3–63 አነስተኛ ፊደላት/ቁጥሮች/ነጥብ/ሰረዝ ብቻ መሆን አለበት።", 400);
    }

    const probeCfg = {
      enabled: true,
      configured: Boolean(isValidTeleCloudEndpoint(endpointUrl) && isValidTeleCloudBucketName(bucketName) && accessKeyId && secretAccessKey),
      endpointUrl,
      region,
      bucketName,
      accessKeyId,
      secretAccessKey,
      keyPrefix
    };
    const probe = await probeTeleCloudConnection(probeCfg);
    if (!probe.ok) {
      await logHealthEvent(env, {
        traceId,
        stage: "TELECLOUD_API",
        targetNode: bucketName || endpointUrl || "telecloud",
        message: "TeleCloud connectivity test failed",
        details: probe.error || probe.status,
        statusCode: 502
      });
    }
    await recordAuditLog(env, actor, "TELECLOUD_CONNECTION_TEST", "telecloud_config", bucketName || "telecloud", `ok=${probe.ok} status=${probe.status} latency=${probe.latencyMs}ms`, traceId);
    return json({ ...probe, endpointUrl, bucketName, region, checkedAt: now() }, probe.ok ? 200 : 502);
  }

  if (path === "/api/admin/telecloud-config") {
    if (actor.role !== "head") return err("የTeleCloud ማስተካከያዎችን ማየት የሚችለው ዋና ሀላፊ ብቻ ነው።", 403);
    const serializeTeleCloud = (cfg) => ({
      enabled: Boolean(cfg.enabled),
      configured: Boolean(cfg.configured),
      endpointUrl: cfg.endpointUrl || "",
      region: cfg.region || "af-east-1",
      bucketName: cfg.bucketName || "",
      accessKeyIdMask: maskSecret(cfg.accessKeyId),
      secretAccessKeyConfigured: Boolean(cfg.secretAccessKey),
      secretAccessKeyMask: maskSecret(cfg.secretAccessKey),
      keyPrefix: cfg.keyPrefix || "senbet/",
      permanentStorageProvider: cfg.permanentStorageProvider || "TELEGRAM",
      source: cfg.source || "none",
      updatedAt: cfg.updatedAt,
      updatedBy: cfg.updatedBy
    });

    if (method === "GET") {
      return json({ config: serializeTeleCloud(await getTeleCloudConfig(env)) });
    }
    if (method === "DELETE") {
      await deleteDbSetting(env, "telecloud_config");
      await kvDelete(env, "meta:telecloud_config");
      const curSettings = await getSystemSettings(env);
      const nextSettings = {
        ...curSettings,
        telecloud_enabled: false,
        permanent_storage_provider: curSettings.permanent_storage_provider === "TELECLOUD" ? "TELEGRAM" : curSettings.permanent_storage_provider,
        updatedAt: now(),
        updatedBy: actor.fullName
      };
      await setDbSetting(env, "portal", nextSettings, actor.fullName);
      await kvPut(env, "meta:system_settings", JSON.stringify(nextSettings));
      await recordAuditLog(env, actor, "TELECLOUD_CONFIG_CLEAR", "telecloud_config", "global", "Cleared admin TeleCloud config", traceId);
      return json({ ok: true, config: serializeTeleCloud(await getTeleCloudConfig(env)), settings: nextSettings });
    }
    if (method === "POST" || method === "PUT") {
      const existing = await getTeleCloudConfig(env);
      const enabled = body.enabled !== undefined ? Boolean(body.enabled) : existing.enabled;
      const endpointUrl = typeof body.endpointUrl === "string" ? body.endpointUrl.trim().replace(/\/+$/, "") : existing.endpointUrl;
      const region = typeof body.region === "string" ? (body.region.trim() || "af-east-1") : existing.region;
      const bucketName = typeof body.bucketName === "string" ? body.bucketName.trim() : existing.bucketName;
      const rawKeyId = typeof body.accessKeyId === "string" ? body.accessKeyId.trim() : "";
      const accessKeyId = rawKeyId || existing.accessKeyId;
      const rawSecret = typeof body.secretAccessKey === "string" ? body.secretAccessKey.trim() : "";
      const secretAccessKey = rawSecret || existing.secretAccessKey;
      const keyPrefix = body.keyPrefix !== undefined ? normalizeTeleCloudPrefix(body.keyPrefix) : existing.keyPrefix;
      const curSettings = await getSystemSettings(env);
      const providerRaw = body.permanentStorageProvider ?? body.permanent_storage_provider ?? curSettings.permanent_storage_provider ?? "TELEGRAM";
      const permanentStorageProvider = ["TELEGRAM", "TELECLOUD", "BOTH_REDUNDANT"].includes(String(providerRaw).toUpperCase())
        ? String(providerRaw).toUpperCase()
        : "TELEGRAM";

      if (endpointUrl && !isValidTeleCloudEndpoint(endpointUrl)) {
        return err("ትክክለኛ HTTPS የTeleCloud Endpoint URL ያስገቡ (ለምሳሌ https://obs.ethiotelecom.et)።", 400);
      }
      if (bucketName && !isValidTeleCloudBucketName(bucketName)) {
        return err("የTeleCloud Bucket ስም ትክክል አይደለም (3–63 lowercase alphanumeric/dot/hyphen)።", 400);
      }
      if (enabled && (!endpointUrl || !bucketName || !accessKeyId || !secretAccessKey)) {
        return err("TeleCloud ለማንቃት Endpoint URL፣ Bucket Name፣ Access Key ID እና Secret Access Key መሞላት አለባቸው።", 400);
      }

      const nextCfg = {
        enabled,
        endpointUrl,
        region,
        bucketName,
        accessKeyId,
        secretAccessKey,
        keyPrefix,
        permanentStorageProvider,
        updatedAt: now(),
        updatedBy: actor.fullName
      };
      await Promise.all([
        setDbSetting(env, "telecloud_config", nextCfg, actor.fullName),
        kvPut(env, "meta:telecloud_config", JSON.stringify(nextCfg))
      ]);
      const nextSettings = {
        ...curSettings,
        telecloud_enabled: enabled,
        permanent_storage_provider: permanentStorageProvider,
        updatedAt: now(),
        updatedBy: actor.fullName
      };
      await setDbSetting(env, "portal", nextSettings, actor.fullName);
      await kvPut(env, "meta:system_settings", JSON.stringify(nextSettings));

      await recordAuditLog(env, actor, "TELECLOUD_CONFIG_UPDATE", "telecloud_config", bucketName || "telecloud", `enabled=${enabled} provider=${permanentStorageProvider}`, traceId);
      return json({ ok: true, config: serializeTeleCloud(await getTeleCloudConfig(env)), settings: nextSettings });
    }
  }

  // TeleDrive Automatic MTProto Login (api_id + api_hash + phone -> OTP -> auto Bearer Token & URL)
  if (path === "/api/admin/teledrive/auth/send-code" && method === "POST") {
    if (actor.role !== "head") return err("የTeleDrive MTProto ማረጋገጫ የሚችለው ዋና ሀላፊ ብቻ ነው።", 403);
    const existing = await getTeleDriveConfig(env);
    const apiId = String(body.apiId ?? existing.apiId ?? "").trim();
    const apiHash = String(body.apiHash ?? "").trim() || existing.apiHash;
    const phoneNumber = String(body.phoneNumber ?? existing.phoneNumber ?? "").trim();
    const preferredChannelId = String(body.channelId ?? existing.channelId ?? "").trim();
    if (!apiId || !apiHash || !phoneNumber) {
      return err("እባክዎ Telegram API ID፣ API Hash እና የስልክ ቁጥር ያስገቡ።", 400);
    }
    try {
      const sent = await mtprotoSendLoginCode({ apiId, apiHash, phoneNumber });
      const authSessionId = crypto.randomUUID();
      await kvPut(
        env,
        `meta:td_auth:${authSessionId}`,
        JSON.stringify({
          apiId,
          apiHash,
          phoneNumber: sent.phoneNumber,
          phoneCodeHash: sent.phoneCodeHash,
          tempSession: sent.tempSession,
          preferredChannelId,
          actorId: actor.id,
          createdAt: Date.now()
        }),
        { expirationTtl: 600 }
      );
      return json({
        ok: true,
        authSessionId,
        phoneNumber: sent.phoneNumber,
        message: "የማረጋገጫ ኮድ ወደ Telegram መተግበሪያዎ ተልኳል። እባክዎ ኮዱን ያስገቡ።"
      });
    } catch (e) {
      return err(String(e?.message || "ወደ Telegram የማረጋገጫ ኮድ መላክ አልተቻለም።"), 502);
    }
  }

  if (path === "/api/admin/teledrive/auth/verify-code" && method === "POST") {
    if (actor.role !== "head") return err("ፈቃድ የለዎትም።", 403);
    const authSessionId = String(body.authSessionId || "").trim();
    const pending = authSessionId ? parsePayload(await kvGet(env, `meta:td_auth:${authSessionId}`)) : null;
    if (!pending || pending.actorId !== actor.id) {
      return err("የማረጋገጫ ክፍለ-ጊዜው አልፏል ወይም አልተገኘም። እባክዎ ኮዱን እንደገና ይላኩ።", 400);
    }
    try {
      const result = await mtprotoVerifyLoginCode({
        apiId: pending.apiId,
        apiHash: pending.apiHash,
        phoneNumber: pending.phoneNumber,
        phoneCodeHash: pending.phoneCodeHash,
        phoneCode: String(body.phoneCode || "").trim(),
        password: String(body.password || ""),
        tempSession: pending.tempSession,
        preferredChannelId: String(body.channelId ?? pending.preferredChannelId ?? "").trim()
      });

      if (result.needsPassword) {
        await kvPut(
          env,
          `meta:td_auth:${authSessionId}`,
          JSON.stringify({ ...pending, tempSession: result.tempSession }),
          { expirationTtl: 600 }
        );
        return json({ ok: false, needsPassword: true, authSessionId });
      }

      await kvDelete(env, `meta:td_auth:${authSessionId}`).catch(() => {});
      const existing = await getTeleDriveConfig(env);
      const generatedApiToken = generateTeleDriveBearerToken();
      const autoEndpointUrl = `${url.origin}/api/teledrive`;
      const finalEndpointUrl =
        existing.endpointUrl && !isBuiltInTeleDriveEndpoint(existing.endpointUrl, url.origin)
          ? existing.endpointUrl
          : autoEndpointUrl;

      const curSettings = await getSystemSettings(env);
      const nextCfg = {
        enabled: true,
        edition: existing.edition || "senapati484",
        endpointUrl: finalEndpointUrl,
        apiToken: generatedApiToken,
        botToken: existing.botToken || "",
        channelId: result.channelId || existing.channelId || "me",
        apiId: String(pending.apiId),
        apiHash: String(pending.apiHash),
        phoneNumber: result.account.phone || pending.phoneNumber,
        sessionString: result.sessionString,
        accountName: result.account.name,
        accountUsername: result.account.username,
        isPremiumTelegram: Boolean(result.account.premium),
        permanentStorageProvider: "TELEDRIVE",
        updatedAt: now(),
        updatedBy: actor.fullName
      };

      await Promise.all([
        setDbSetting(env, "teledrive_config", nextCfg, actor.fullName),
        kvPut(env, "meta:teledrive_config", JSON.stringify(nextCfg)),
        clearMtprotoSessionInvalid(env, result.sessionString),
        ...(existing.sessionString ? [clearMtprotoSessionInvalid(env, existing.sessionString)] : [])
      ]);

      const nextSettings = {
        ...curSettings,
        teledrive_enabled: true,
        permanent_storage_provider: "TELEDRIVE",
        updatedAt: now(),
        updatedBy: actor.fullName
      };
      await setDbSetting(env, "portal", nextSettings, actor.fullName);
      await kvPut(env, "meta:system_settings", JSON.stringify(nextSettings));
      if (hasTiDbConfig(env)) {
        const encryptedCfg = await encryptProviderConfigJson(env, nextCfg);
        await sql(env, "UPDATE storage_providers SET is_enabled = 1, is_default = 1, max_file_bytes = ?, endpoint_url = ?, config_enc = ?, updated_by = ?, updated_at = ? WHERE id = 'TELEDRIVE'", [
          BATCH_MAX_BYTES, finalEndpointUrl, encryptedCfg, actor.fullName, now()
        ]).catch(() => {});
      }
      await recordAuditLog(env, actor, "TELEDRIVE_MTPROTO_CONNECT", "teledrive_config", result.channelId, `Connected Telegram (${result.account.phone}) and auto-generated TeleDrive Bearer token`, traceId);

      const fresh = await getTeleDriveConfig(env);
      return json({
        ok: true,
        needsPassword: false,
        generatedApiToken,
        endpointUrl: finalEndpointUrl,
        channelId: fresh.channelId,
        account: result.account,
        config: {
          enabled: Boolean(fresh.enabled),
          configured: Boolean(fresh.configured),
          edition: fresh.edition,
          endpointUrl: fresh.endpointUrl,
          apiTokenConfigured: Boolean(fresh.apiToken),
          apiTokenMask: maskSecret(fresh.apiToken),
          botTokenConfigured: Boolean(fresh.botToken),
          botTokenMask: maskSecret(fresh.botToken),
          channelId: fresh.channelId,
          apiIdConfigured: Boolean(fresh.apiId),
          apiId: fresh.apiId,
          apiHashConfigured: Boolean(fresh.apiHash),
          apiHashMask: maskSecret(fresh.apiHash),
          phoneNumber: fresh.phoneNumber,
          mtprotoConnected: Boolean(fresh.hasMtproto),
          accountName: fresh.accountName,
          accountUsername: fresh.accountUsername,
          isPremiumTelegram: fresh.isPremiumTelegram,
          maxFileBytes: TELEDRIVE_MAX_FILE_BYTES,
          maxFileLabel: "2 GB",
          permanentStorageProvider: fresh.permanentStorageProvider,
          source: fresh.source,
          updatedAt: fresh.updatedAt,
          updatedBy: fresh.updatedBy
        },
        settings: nextSettings
      });
    } catch (e) {
      return err(String(e?.message || "የTelegram ማረጋገጫ አልተሳካም።"), 400);
    }
  }

  if (path === "/api/admin/teledrive/token/rotate" && method === "POST") {
    if (actor.role !== "head") return err("ፈቃድ የለዎትም።", 403);
    const existing = await getTeleDriveConfig(env);
    const generatedApiToken = generateTeleDriveBearerToken();
    const autoEndpointUrl = `${url.origin}/api/teledrive`;
    const finalEndpointUrl = existing.endpointUrl || autoEndpointUrl;
    const nextCfg = {
      enabled: existing.enabled,
      edition: existing.edition || "senapati484",
      endpointUrl: finalEndpointUrl,
      apiToken: generatedApiToken,
      botToken: existing.botToken || "",
      channelId: existing.channelId || "me",
      apiId: existing.apiId || "",
      apiHash: existing.apiHash || "",
      phoneNumber: existing.phoneNumber || "",
      sessionString: existing.sessionString || "",
      accountName: existing.accountName || null,
      accountUsername: existing.accountUsername || null,
      isPremiumTelegram: Boolean(existing.isPremiumTelegram),
      permanentStorageProvider: existing.permanentStorageProvider || "TELEDRIVE",
      updatedAt: now(),
      updatedBy: actor.fullName
    };
    await Promise.all([
      setDbSetting(env, "teledrive_config", nextCfg, actor.fullName),
      kvPut(env, "meta:teledrive_config", JSON.stringify(nextCfg))
    ]);
    await recordAuditLog(env, actor, "TELEDRIVE_TOKEN_ROTATE", "teledrive_config", "token", "Generated new TeleDrive API Bearer Token", traceId);
    const fresh = await getTeleDriveConfig(env);
    return json({
      ok: true,
      generatedApiToken,
      endpointUrl: finalEndpointUrl,
      config: {
        enabled: Boolean(fresh.enabled),
        configured: Boolean(fresh.configured),
        edition: fresh.edition,
        endpointUrl: fresh.endpointUrl,
        apiTokenConfigured: Boolean(fresh.apiToken),
        apiTokenMask: maskSecret(fresh.apiToken),
        botTokenConfigured: Boolean(fresh.botToken),
        botTokenMask: maskSecret(fresh.botToken),
        channelId: fresh.channelId,
        apiIdConfigured: Boolean(fresh.apiId),
        apiId: fresh.apiId,
        apiHashConfigured: Boolean(fresh.apiHash),
        apiHashMask: maskSecret(fresh.apiHash),
        phoneNumber: fresh.phoneNumber,
        mtprotoConnected: Boolean(fresh.hasMtproto),
        accountName: fresh.accountName,
        accountUsername: fresh.accountUsername,
        isPremiumTelegram: fresh.isPremiumTelegram,
        maxFileBytes: TELEDRIVE_MAX_FILE_BYTES,
        maxFileLabel: "2 GB",
        permanentStorageProvider: fresh.permanentStorageProvider,
        source: fresh.source,
        updatedAt: fresh.updatedAt,
        updatedBy: fresh.updatedBy
      }
    });
  }

  // TeleDrive (senapati484/teledrive & tgdrive/teldrive) Permanent Storage Admin Config & Test
  if (path === "/api/admin/teledrive-config/test" && method === "POST") {
    if (actor.role !== "head") return err("የTeleDrive ግንኙነት መሞከር የሚችለው ዋና ሀላፊ ብቻ ነው።", 403);
    const existing = await getTeleDriveConfig(env);
    const edition = String(body.edition ?? existing.edition ?? "senapati484").toLowerCase() === "teldrive" ? "teldrive" : "senapati484";
    const endpointUrl = String(body.endpointUrl ?? existing.endpointUrl ?? "").trim().replace(/\/+$/, "");
    const apiToken = String(body.apiToken ?? "").trim() || existing.apiToken;
    const botToken = String(body.botToken ?? "").trim() || existing.botToken;
    const channelId = String(body.channelId ?? existing.channelId ?? "").trim();
    const probeCfg = {
      ...existing,
      enabled: true,
      configured: Boolean(existing.hasMtproto || (endpointUrl && apiToken) || (botToken && channelId)),
      edition,
      endpointUrl,
      apiToken,
      botToken,
      channelId
    };
    const probe = await probeTeleDriveConnection(env, probeCfg, url.origin);
    return json({ ...probe, edition, endpointUrl, channelId, mtprotoConnected: Boolean(existing.hasMtproto), maxFileBytes: TELEDRIVE_MAX_FILE_BYTES, checkedAt: now() }, probe.ok ? 200 : 502);
  }

  if (path === "/api/admin/teledrive-config") {
    if (actor.role !== "head") return err("የTeleDrive ማስተካከያዎችን ማየት የሚችለው ዋና ሀላፊ ብቻ ነው።", 403);
    const serializeTeleDrive = (cfg) => ({
      enabled: Boolean(cfg.enabled),
      configured: Boolean(cfg.configured),
      edition: cfg.edition || "senapati484",
      endpointUrl: cfg.endpointUrl || "",
      apiTokenConfigured: Boolean(cfg.apiToken),
      apiTokenMask: maskSecret(cfg.apiToken),
      botTokenConfigured: Boolean(cfg.botToken),
      botTokenMask: maskSecret(cfg.botToken),
      channelId: cfg.channelId || "",
      apiIdConfigured: Boolean(cfg.apiId),
      apiId: cfg.apiId || "",
      apiHashConfigured: Boolean(cfg.apiHash),
      apiHashMask: maskSecret(cfg.apiHash),
      phoneNumber: cfg.phoneNumber || "",
      mtprotoConnected: Boolean(cfg.hasMtproto),
      accountName: cfg.accountName || null,
      accountUsername: cfg.accountUsername || null,
      isPremiumTelegram: Boolean(cfg.isPremiumTelegram),
      maxFileBytes: TELEDRIVE_MAX_FILE_BYTES,
      maxFileLabel: "2 GB",
      permanentStorageProvider: cfg.permanentStorageProvider || "TELEGRAM",
      source: cfg.source || "none",
      updatedAt: cfg.updatedAt,
      updatedBy: cfg.updatedBy
    });

    if (method === "GET") {
      const curTd = await getTeleDriveConfig(env);
      const mtInvalid = curTd.hasMtproto ? (await isMtprotoSessionInvalid(env, curTd.sessionString)).invalid : false;
      return json({ config: { ...serializeTeleDrive(curTd), mtprotoConnected: Boolean(curTd.hasMtproto && !mtInvalid), mtprotoExpired: Boolean(curTd.hasMtproto && mtInvalid) } });
    }
    if (method === "DELETE") {
      await deleteDbSetting(env, "teledrive_config");
      await kvDelete(env, "meta:teledrive_config");
      const curSettings = await getSystemSettings(env);
      const nextSettings = {
        ...curSettings,
        teledrive_enabled: false,
        permanent_storage_provider: curSettings.permanent_storage_provider === "TELEDRIVE" ? "TELEGRAM" : curSettings.permanent_storage_provider,
        updatedAt: now(),
        updatedBy: actor.fullName
      };
      await setDbSetting(env, "portal", nextSettings, actor.fullName);
      await kvPut(env, "meta:system_settings", JSON.stringify(nextSettings));
      await recordAuditLog(env, actor, "TELEDRIVE_CONFIG_CLEAR", "teledrive_config", "global", "Cleared admin TeleDrive config", traceId);
      return json({ ok: true, config: serializeTeleDrive(await getTeleDriveConfig(env)), settings: nextSettings });
    }
    if (method === "POST" || method === "PUT") {
      const existing = await getTeleDriveConfig(env);
      const enabled = body.enabled !== undefined ? Boolean(body.enabled) : existing.enabled;
      const edition = String(body.edition ?? existing.edition ?? "senapati484").toLowerCase() === "teldrive" ? "teldrive" : "senapati484";
      let endpointUrl = typeof body.endpointUrl === "string" ? body.endpointUrl.trim().replace(/\/+$/, "") : existing.endpointUrl;
      let apiToken = (typeof body.apiToken === "string" ? body.apiToken.trim() : "") || existing.apiToken;
      const botToken = (typeof body.botToken === "string" ? body.botToken.trim() : "") || existing.botToken;
      const channelId = typeof body.channelId === "string" ? body.channelId.trim() : existing.channelId;
      const apiId = typeof body.apiId === "string" && body.apiId.trim() ? body.apiId.trim() : existing.apiId;
      const apiHash = typeof body.apiHash === "string" && body.apiHash.trim() ? body.apiHash.trim() : existing.apiHash;
      const phoneNumber = typeof body.phoneNumber === "string" && body.phoneNumber.trim() ? body.phoneNumber.trim() : existing.phoneNumber;
      const rawSession = typeof body.sessionString === "string" ? body.sessionString.trim() : "";
      let nextSessionString = existing.sessionString || "";
      let nextAccountName = existing.accountName || null;
      let nextAccountUsername = existing.accountUsername || null;
      let nextIsPremium = Boolean(existing.isPremiumTelegram);
      let newlyConnectedSession = false;
      if (rawSession) {
        const sessCheck = validateMtprotoSessionString(rawSession);
        if (!sessCheck.ok) {
          return err(String(sessCheck.error?.message || "Invalid Telegram MTProto session string."), 400, {
            code: "MTPROTO_AUTH_UNREGISTERED",
            authExpired: true,
            retryable: false
          });
        }
        nextSessionString = rawSession;
        nextAccountName = typeof body.accountName === "string" && body.accountName.trim() ? body.accountName.trim().slice(0, 120) : nextAccountName;
        nextAccountUsername = typeof body.accountUsername === "string" && body.accountUsername.trim() ? body.accountUsername.trim().slice(0, 80) : nextAccountUsername;
        if (body.isPremiumTelegram !== undefined) nextIsPremium = Boolean(body.isPremiumTelegram);
        newlyConnectedSession = true;
      }
      const nextHasMtproto = Boolean(apiId && apiHash && nextSessionString);
      const curSettings = await getSystemSettings(env);
      const providerRaw = body.permanentStorageProvider ?? body.permanent_storage_provider ?? curSettings.permanent_storage_provider ?? "TELEGRAM";
      const permanentStorageProvider = ["TELEGRAM", "TELECLOUD", "TELEDRIVE", "BOTH_REDUNDANT"].includes(String(providerRaw).toUpperCase())
        ? String(providerRaw).toUpperCase()
        : "TELEGRAM";

      let generatedApiToken = "";
      if (nextHasMtproto && !endpointUrl) {
        endpointUrl = `${url.origin}/api/teledrive`;
      }
      if (nextHasMtproto && !apiToken) {
        apiToken = generateTeleDriveBearerToken();
        generatedApiToken = apiToken;
      }
      if (!isValidTeleDriveEndpointOrBuiltIn(endpointUrl, url.origin)) {
        return err("ትክክለኛ HTTPS የTeleDrive Endpoint URL (ወይም የስርዓቱን /api/teledrive) ያስገቡ።", 400);
      }
      if (enabled && !nextHasMtproto && !(endpointUrl && apiToken) && !(botToken && channelId)) {
        return err("TeleDrive ለማንቃት Telegram MTProto (OTP) ወይም Endpoint + Token ወይም Bot Token + Channel ID ያስፈልጋል።", 400);
      }

      const nextCfg = {
        enabled,
        edition,
        endpointUrl,
        apiToken,
        botToken,
        channelId,
        apiId,
        apiHash,
        phoneNumber,
        sessionString: nextSessionString,
        accountName: nextAccountName,
        accountUsername: nextAccountUsername,
        isPremiumTelegram: nextIsPremium,
        permanentStorageProvider,
        updatedAt: now(),
        updatedBy: actor.fullName
      };
      await Promise.all([
        setDbSetting(env, "teledrive_config", nextCfg, actor.fullName),
        kvPut(env, "meta:teledrive_config", JSON.stringify(nextCfg)),
        ...(newlyConnectedSession ? [clearMtprotoSessionInvalid(env, nextSessionString)] : []),
        ...(newlyConnectedSession && existing.sessionString ? [clearMtprotoSessionInvalid(env, existing.sessionString)] : [])
      ]);
      const nextSettings = {
        ...curSettings,
        teledrive_enabled: enabled,
        permanent_storage_provider: permanentStorageProvider,
        updatedAt: now(),
        updatedBy: actor.fullName
      };
      await setDbSetting(env, "portal", nextSettings, actor.fullName);
      await kvPut(env, "meta:system_settings", JSON.stringify(nextSettings));
      if (hasTiDbConfig(env)) {
        const encryptedCfg = await encryptProviderConfigJson(env, nextCfg);
        await sql(env, "UPDATE storage_providers SET is_enabled = ?, is_default = ?, max_file_bytes = ?, endpoint_url = ?, config_enc = ?, updated_by = ?, updated_at = ? WHERE id = 'TELEDRIVE'", [
          enabled ? 1 : 0, permanentStorageProvider === "TELEDRIVE" ? 1 : 0, BATCH_MAX_BYTES, endpointUrl || null, encryptedCfg, actor.fullName, now()
        ]).catch(() => {});
      }
      await recordAuditLog(env, actor, newlyConnectedSession ? "TELEDRIVE_MTPROTO_CONNECT" : "TELEDRIVE_CONFIG_UPDATE", "teledrive_config", edition, `enabled=${enabled} provider=${permanentStorageProvider}${newlyConnectedSession ? " browser_mtproto=1" : ""}`, traceId);
      return json({
        ok: true,
        config: { ...serializeTeleDrive(await getTeleDriveConfig(env)), mtprotoConnected: nextHasMtproto, mtprotoExpired: false },
        settings: nextSettings,
        ...(endpointUrl ? { endpointUrl } : {}),
        ...(generatedApiToken ? { generatedApiToken } : {})
      });
    }
  }

  // Supreme Head Diagnostics & Fault Localization
  if (path === "/api/admin/diagnostics" && (method === "GET" || method === "POST")) {
    if (actor.role !== "head") return err("የስርዓት ጤና መመርመሪያን ለማየት የዋና ሀላፊ ፈቃድ ያስፈልጋል።", 403);
    const runProbe = method === "POST" || url.searchParams.get("probe") === "1";
    const infraSnap = await collectInfrastructureSnapshot(runProbe);
    const shardResults = infraSnap.shards;
    const driveResults = infraSnap.drives;
    const driveConfigs = await resolveDriveConfigs(env);

    const [tgCfg, tcCfg, tdCfg, otpCfg, allResources, allMaterials, allReports] = await Promise.all([
      getTelegramConfig(env),
      getTeleCloudConfig(env),
      getTeleDriveConfig(env),
      getOtpEmailConfig(env),
      all(env, "resources").catch(() => []),
      all(env, "materials").catch(() => []),
      all(env, "reports").catch(() => [])
    ]);
    const trackedRows = [...allResources, ...allMaterials, ...allReports];
    const telegramBackedUpCount = trackedRows.filter((r) => Boolean(rowTelegramFileId(r))).length;
    const telecloudBackedUpCount = trackedRows.filter((r) => Boolean(typeof r?.telecloudObjectKey === "string" && r.telecloudObjectKey.trim())).length;
    const teledriveBackedUpCount = trackedRows.filter((r) => isTeleDriveOwnedRecord(r)).length;
    const tgToken = tgCfg.botToken;
    const tgChatId = tgCfg.chatId;
    let telegram = {
      configured: Boolean(tgToken && tgChatId),
      ok: false,
      botUsername: tgCfg.botUsername || null,
      error: null,
      source: tgCfg.source,
      chatId: tgChatId || null,
      autoRelayOnDriveUpload: tgCfg.autoRelayOnDriveUpload,
      backupEnabled: tgCfg.telegramBackupEnabled,
      backedUpCount: telegramBackedUpCount,
      pendingCount: Math.max(0, trackedRows.length - telegramBackedUpCount)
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

    let telecloud = {
      enabled: Boolean(tcCfg.enabled),
      configured: Boolean(tcCfg.configured),
      ok: false,
      endpointUrl: tcCfg.endpointUrl || "",
      bucketName: tcCfg.bucketName || "",
      region: tcCfg.region || "af-east-1",
      latencyMs: 0,
      status: tcCfg.configured ? (tcCfg.enabled ? "CONFIGURED" : "DISABLED") : "NOT_CONFIGURED",
      error: null,
      backedUpCount: telecloudBackedUpCount,
      pendingCount: Math.max(0, trackedRows.length - telecloudBackedUpCount)
    };
    if (tcCfg.configured && runProbe) {
      const tcProbe = await probeTeleCloudConnection(tcCfg);
      telecloud = { ...telecloud, ...tcProbe };
      if (!tcProbe.ok) {
        await logHealthEvent(env, {
          traceId,
          stage: "TELECLOUD_API",
          targetNode: tcCfg.bucketName || "telecloud",
          message: "TeleCloud diagnostics check failed",
          details: tcProbe.error || tcProbe.status,
          statusCode: 502
        });
      }
    }

    let teledrive = {
      enabled: Boolean(tdCfg.enabled),
      configured: Boolean(tdCfg.configured),
      ok: false,
      edition: tdCfg.edition || "senapati484",
      endpointUrl: tdCfg.endpointUrl || "",
      channelId: tdCfg.channelId || "",
      mtprotoConnected: Boolean(tdCfg.hasMtproto),
      accountLabel: tdCfg.accountName ? `${tdCfg.accountName}${tdCfg.phoneNumber ? ` (${tdCfg.phoneNumber})` : ""}` : (tdCfg.phoneNumber || null),
      maxFileBytes: TELEDRIVE_MAX_FILE_BYTES,
      latencyMs: 0,
      status: tdCfg.configured ? (tdCfg.enabled ? "CONFIGURED" : "DISABLED") : "NOT_CONFIGURED",
      error: null,
      backedUpCount: teledriveBackedUpCount
    };
    if (tdCfg.configured && runProbe) {
      const tdProbe = await probeTeleDriveConnection(env, tdCfg, url.origin);
      teledrive = { ...teledrive, ...tdProbe };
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
      pool: infraSnap.pool,
      telegram,
      telecloud,
      teledrive,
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
      const tdCfg = await getTeleDriveConfig(env);
      const mtInvalid = tdCfg.hasMtproto ? (await isMtprotoSessionInvalid(env, tdCfg.sessionString)).invalid : false;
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
        telegramBackupEnabled: cfg.telegramBackupEnabled,
        botUsername: cfg.botUsername,
        source: cfg.source,
        apiId: tdCfg.apiId || "",
        apiIdConfigured: Boolean(tdCfg.apiId),
        apiHashConfigured: Boolean(tdCfg.apiHash),
        apiHashMask: maskSecret(tdCfg.apiHash),
        phoneNumber: tdCfg.phoneNumber || "",
        mtprotoConnected: Boolean(tdCfg.hasMtproto && !mtInvalid),
        mtprotoExpired: Boolean(tdCfg.hasMtproto && mtInvalid),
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
      const rawDrives = parsePayload(await rawKvGet(env, "meta:drive_accounts"));
      if (Array.isArray(rawDrives)) {
        await rawKvPut(env, "meta:drive_accounts", JSON.stringify(rawDrives.filter((d) => String(d.driveId || "").toUpperCase() !== "D1")));
        invalidateInfraCache(env);
        await hydrateDynamicInfraCache(env, true);
      }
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
      const rawToken = typeof (body.botToken ?? body.telegram_bot_token) === "string" ? String(body.botToken ?? body.telegram_bot_token).trim() : "";
      const botToken = rawToken || (existing.source === "admin" ? existing.botToken : "");
      const rawChat = body.chatId ?? body.telegram_chat_id;
      const chatId = typeof rawChat === "string"
        ? rawChat.trim()
        : existing.source === "admin"
        ? existing.chatId
        : "";
      const folderId = typeof body.folderId === "string" ? body.folderId.trim() : existing.folderId;
      const rawTgEnabled = body.telegramBackupEnabled ?? body.telegram_backup_enabled ?? body.autoRelayOnDriveUpload;
      const telegramBackupEnabled = rawTgEnabled !== undefined ? Boolean(rawTgEnabled) : existing.telegramBackupEnabled;
      const autoRelayOnDriveUpload = telegramBackupEnabled;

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

      const rawApiId = typeof body.apiId === "string" ? body.apiId.trim() : body.apiId != null ? String(body.apiId).trim() : "";
      const rawApiHash = typeof body.apiHash === "string" ? body.apiHash.trim() : "";
      const rawPhoneNumber = typeof body.phoneNumber === "string" ? body.phoneNumber.trim() : "";
      if (rawApiId && !/^\d{4,15}$/.test(rawApiId)) {
        return err("ትክክለኛ Telegram API ID ያስገቡ (ቁጥር ብቻ)።", 400);
      }
      if (rawApiHash && !/^[a-fA-F0-9]{16,64}$/.test(rawApiHash)) {
        return err("ትክክለኛ Telegram API Hash ያስገቡ (32-character hex)።", 400);
      }
      if (rawPhoneNumber && !/^\+?\d{7,20}$/.test(rawPhoneNumber.replace(/[\s()-]/g, ""))) {
        return err("ትክክለኛ የስልክ ቁጥር ያስገቡ (ለምሳሌ +251911223344)።", 400);
      }

      const nextDriveTg = {
        driveScriptUrl, botToken, chatId, folderId, autoRelayOnDriveUpload, telegramBackupEnabled, botUsername,
        updatedAt: now(), updatedBy: actor.fullName
      };
      const nextOtp = {
        resendApiKey, resendFromEmail, gasOtpUrl, gasHmacSecret, updatedAt: now(), updatedBy: actor.fullName
      };
      const writes = [
        setDbSetting(env, "drive_telegram", nextDriveTg, actor.fullName),
        setDbSetting(env, "otp_email", nextOtp, actor.fullName),
        kvPut(env, "meta:telegram_config", JSON.stringify(nextDriveTg)),
        kvPut(env, "meta:otp_email", JSON.stringify(nextOtp))
      ];
      if (rawApiId || rawApiHash || rawPhoneNumber || chatId) {
        const curTd = await getTeleDriveConfig(env);
        const normApiId = (v) => String(v || "").trim().replace(/^0+/, "");
        const normApiHash = (v) => String(v || "").trim().toLowerCase();
        const credsChanged =
          (rawApiId && normApiId(rawApiId) !== normApiId(curTd.apiId)) ||
          (rawApiHash && normApiHash(rawApiHash) !== normApiHash(curTd.apiHash));
        const syncedTd = {
          enabled: curTd.enabled,
          edition: curTd.edition || "senapati484",
          endpointUrl: curTd.endpointUrl || "",
          apiToken: curTd.apiToken || "",
          botToken: botToken || curTd.botToken || "",
          channelId: curTd.channelId && curTd.channelId !== "me" ? curTd.channelId : (chatId || curTd.channelId || ""),
          apiId: rawApiId || curTd.apiId || "",
          apiHash: rawApiHash || curTd.apiHash || "",
          phoneNumber: rawPhoneNumber || curTd.phoneNumber || "",
          sessionString: credsChanged ? "" : (curTd.sessionString || ""),
          accountName: credsChanged ? null : (curTd.accountName || null),
          accountUsername: credsChanged ? null : (curTd.accountUsername || null),
          isPremiumTelegram: credsChanged ? false : Boolean(curTd.isPremiumTelegram),
          permanentStorageProvider: curTd.permanentStorageProvider || "TELEGRAM",
          updatedAt: now(),
          updatedBy: actor.fullName
        };
        writes.push(setDbSetting(env, "teledrive_config", syncedTd, actor.fullName));
        writes.push(kvPut(env, "meta:teledrive_config", JSON.stringify(syncedTd)));
      }
      await Promise.all(writes);

      // Sync D1 inside meta:drive_accounts as well
      const rawDrives = parsePayload(await rawKvGet(env, "meta:drive_accounts"));
      const nextDrives = Array.isArray(rawDrives) ? rawDrives.filter((d) => String(d.driveId || "").toUpperCase() !== "D1") : [];
      if (driveScriptUrl) {
        nextDrives.unshift({
          driveId: "D1",
          label: "Drive #1 (Primary)",
          scriptUrl: driveScriptUrl,
          folderId: folderId || "",
          hmacSecret: "",
          enabled: true,
          updatedAt: now(),
          updatedBy: actor.fullName
        });
      }
      await rawKvPut(env, "meta:drive_accounts", JSON.stringify(sortDriveConfigs(nextDrives)));
      invalidateInfraCache(env);
      await hydrateDynamicInfraCache(env, true);

      let gasSynced = false, gasError = null;
      const driveConfigs = await resolveDriveConfigs(env);
      const [activeCfg, activeOtp] = await Promise.all([getTelegramConfig(env), getOtpEmailConfig(env)]);
      for (const drv of driveConfigs) {
        try {
          const gasRes = await callDriveScript(env, drv, {
            action: "configureTelegram", botToken: activeCfg.botToken, chatId: activeCfg.chatId, folderId: drv.folderId || folderId, autoSyncEnabled: autoRelayOnDriveUpload
          });
          if (gasRes?.ok) gasSynced = true;
          else if (!gasError) gasError = String(gasRes?.error || "Drive Apps Script configureTelegram failed.");
        } catch (e) {
          if (!gasError) gasError = String(e?.message || e);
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
    const force = Boolean(body.force);
    const folderId = typeof body.folderId === "string" && body.folderId.trim() ? body.folderId.trim() : tgCfg.folderId;
    if (folderId && !/^[A-Za-z0-9_-]{10,128}$/.test(folderId)) {
      return err("የGoogle Drive Folder ID ቅርጸት ትክክል አይደለም።", 400);
    }

    const uploaded = [];
    const skipped = [];
    const failed = [];
    let driveFolderSync = null;

    if (driveConfigs.length > 0) {
      try {
        driveFolderSync = await callDriveScript(env, driveConfigs[0], {
          action: "syncDriveFolderToTelegram",
          botToken: tgCfg.botToken,
          chatId: tgCfg.chatId,
          folderId,
          force,
          limit: 25
        });
        for (const item of (Array.isArray(driveFolderSync?.uploaded) ? driveFolderSync.uploaded : [])) {
          uploaded.push({
            source: "google_drive_folder",
            fileName: String(item.fileName || "file"),
            fileId: item.fileId ? String(item.fileId) : undefined,
            telegramFileId: String(item.telegramFileId || ""),
            telegramMessageId: item.telegramMessageId != null ? Number(item.telegramMessageId) : null
          });
        }
        for (const item of (Array.isArray(driveFolderSync?.skipped) ? driveFolderSync.skipped : [])) {
          skipped.push({ source: "google_drive_folder", fileName: String(item.fileName || "file"), reason: String(item.reason || "skipped") });
        }
        for (const item of (Array.isArray(driveFolderSync?.failed) ? driveFolderSync.failed : [])) {
          failed.push({ source: "google_drive_folder", fileName: String(item.fileName || "file"), error: String(item.error || "Sync failed") });
        }
      } catch (e) {
        failed.push({ source: "google_drive_folder", fileName: folderId || "Drive Folder", error: String(e?.message || e) });
      }
    }

    const driveSyncByFileId = new Map();
    for (const item of uploaded) {
      if (item.fileId && item.telegramFileId) driveSyncByFileId.set(item.fileId, item);
    }

    // Reconcile DB rows & upload any pending DB files missing a telegramFileId
    let dbSyncedCount = 0;
    for (const [kind, table] of [["resource", "resources"], ["material", "materials"], ["report", "reports"]]) {
      const rows = await all(env, table);
      for (const row of rows) {
        const fid = extractGoogleDriveFileId(row);
        const existingTg = rowTelegramFileId(row);
        if (fid && driveSyncByFileId.has(fid)) {
          const synced = driveSyncByFileId.get(fid);
          const safeName = preserveFileName(row.fileName || row.pdfName || synced.fileName || `${kind}-${row.id}`);
          row.telegramFileId = synced.telegramFileId;
          row.telegramFileIds = [synced.telegramFileId];
          row.telegramParts = [{ partIndex: 0, partLabel: safeName, partFilename: safeName, telegramFileId: synced.telegramFileId }];
          row.telegramPermanent = true;
          row.telegramMessageId = synced.telegramMessageId ?? row.telegramMessageId ?? null;
          row.telegramBackedUpAt = now();
          row.backupStatus = computeBackupStatus(row, tgCfg);
          await put(env, table, row);
          continue;
        }
        if ((!force && existingTg) || !fid || dbSyncedCount >= 10) continue;
        const fileName = preserveFileName(row.fileName || row.pdfName || row.title || `${kind}-${row.id}`);
        const mimeType = row.mimeType || mimeFor(fileName);
        try {
          if (driveConfigs.length > 0) {
            const driveCfg = await getDriveConfigForId(env, row.driveId || null);
            if (driveCfg) {
              const relay = await callDriveScript(env, driveCfg, { action: "relayToTelegram", fileId: fid, botToken: tgCfg.botToken, chatId: tgCfg.chatId, fileName, mimeType });
              if (relay?.ok && relay.telegramFileId) {
                row.telegramFileId = String(relay.telegramFileId);
                row.telegramFileIds = [row.telegramFileId];
                row.telegramParts = [{ partIndex: 0, partLabel: fileName, partFilename: fileName, telegramFileId: row.telegramFileId }];
                row.telegramPermanent = true;
                row.telegramMessageId = relay.telegramMessageId != null ? Number(relay.telegramMessageId) : null;
                row.telegramBackedUpAt = relay.telegramBackedUpAt ? sqlDateTime(relay.telegramBackedUpAt) || now() : now();
                row.backupStatus = computeBackupStatus(row, tgCfg);
                await put(env, table, row);
                uploaded.push({ source: `db_${kind}`, fileName, fileId: fid, telegramFileId: row.telegramFileId, telegramMessageId: row.telegramMessageId });
                dbSyncedCount++;
                continue;
              }
            }
          }
          const bytes = await driveChunkBytes(env, fid, isPdfMimeOrName(fileName, mimeType), row.driveId || null);
          if (bytes.byteLength > TELEGRAM_MAX_FILE_BYTES) {
            skipped.push({ source: `db_${kind}`, fileName, reason: "exceeds_20mb_limit" });
            continue;
          }
          const stored = await telegramStoreChunkWithMeta(env, { blob: new Blob([bytes], { type: mimeType }), fileName, mimeType });
          row.telegramFileId = stored.fileId;
          row.telegramFileIds = [stored.fileId];
          row.telegramParts = [{ partIndex: 0, partLabel: fileName, partFilename: fileName, telegramFileId: stored.fileId }];
          row.telegramPermanent = true;
          row.telegramMessageId = stored.messageId;
          row.telegramBackedUpAt = stored.backedUpAt;
          row.backupStatus = computeBackupStatus(row, tgCfg);
          await put(env, table, row);
          uploaded.push({ source: `db_${kind}`, fileName, fileId: fid, telegramFileId: stored.fileId, telegramMessageId: stored.messageId });
          dbSyncedCount++;
        } catch (e) {
          failed.push({ source: `db_${kind}`, fileName, error: String(e?.message || e) });
        }
      }
    }

    await recordAuditLog(env, actor, "DRIVE_FOLDER_TELEGRAM_SYNC", "telegram_sync", folderId || "default", `Uploaded ${uploaded.length}, skipped ${skipped.length}, failed ${failed.length}`, traceId);
    return json({
      ok: true,
      driveScriptConfigured: driveConfigs.length > 0,
      driveFolderSync,
      uploadedCount: uploaded.length,
      skippedCount: skipped.length,
      failedCount: failed.length,
      uploaded,
      skipped,
      failed
    });
  }

  if (path === "/api/admin/backup-queue" && method === "GET") {
    if (actor.role !== "head") return err("ፈቃድ የለዎትም።", 403);
    const items = [];
    let driveBackedUpCount = 0, telegramBackedUpCount = 0, telecloudBackedUpCount = 0;
    for (const [kind, table] of [["resource", "resources"], ["material", "materials"], ["report", "reports"]]) {
      const rows = await all(env, table);
      for (const r of rows) {
        const fileName = preserveFileName(r.partFilename || r.fileName || r.pdfName || r.title || `${kind}-${r.id}`);
        if (kind === "report" && !r.pdfName && !extractGoogleDriveFileId(r) && !rowTelegramFileId(r) && !r.telecloudObjectKey) continue;
        const pub = publicFileRecord(r, kind);
        const backupStatus = computeBackupStatus(r);
        if (pub.driveBackedUp) driveBackedUpCount++;
        if (pub.telegramBackedUp) telegramBackedUpCount++;
        if (pub.telecloudBackedUp) telecloudBackedUpCount++;
        items.push({
          kind,
          id: r.id,
          title: r.title || fileName,
          fileName,
          createdAt: r.createdAt || "",
          downloadUrl: `/api/files/download?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(r.id)}`,
          ...pub,
          backupStatus
        });
      }
    }
    items.sort(sortNewest);
    return json({
      summary: {
        totalFiles: items.length,
        driveBackedUpCount,
        telegramBackedUpCount,
        telegramPendingCount: Math.max(0, items.length - telegramBackedUpCount),
        telecloudBackedUpCount
      },
      items
    });
  }

  if (path === "/api/files/telegram-restore" && method === "GET") {
    const entityKind = url.searchParams.get("kind"), id = url.searchParams.get("id");
    const shouldRehydrate = url.searchParams.get("rehydrate") === "1";
    const table = entityKind === "resource" ? "resources" : entityKind === "material" ? "materials" : entityKind === "report" ? "reports" : null;
    if (!table || !id) return err("የፋይል መለያ አልተሰጠም።", 400);
    const target = await get(env, table, Number(id));
    if (!target) return err("ፋይሉ አልተገኘም።", 404);
    if (entityKind === "resource" && actor.role === "student" && actor.assignedGrade) {
      const d = division(actor.assignedGrade);
      if (!((target.targetGrade == null && ["all", d].includes(target.targetDivision)) || target.targetGrade === actor.assignedGrade)) {
        return err("ይህን ፋይል ለማውረድ ፈቃድ የለዎትም።", 403);
      }
    } else if (entityKind === "material" && !ADMIN_STAFF_ROLES.includes(actor.role) && target.department !== actor.department) {
      return err("ፈቃድ የለዎትም።", 403);
    } else if (entityKind === "report" && !ADMIN_STAFF_ROLES.includes(actor.role) && target.department !== actor.department) {
      return err("ፈቃድ የለዎትም።", 403);
    }

    const fname = preserveFileName(target.partFilename || target.fileName || target.pdfName || "restored-file");
    const contentType = target.mimeType || mimeFor(fname);
    const expectPdf = isPdfMimeOrName(fname, contentType);
    const tgParts = Array.isArray(target.telegramParts) ? target.telegramParts : [];
    let tgIds = tgParts.length > 0 ? tgParts.map((p) => p.telegramFileId).filter(Boolean) : (Array.isArray(target.telegramFileIds) ? target.telegramFileIds.filter(Boolean) : []);
    if (!tgIds.length && target.telegramFileId) tgIds = [String(target.telegramFileId)];
    if (!tgIds.length) return err("ለዚህ ፋይል የተቀመጠ የTelegram ቅጂ አልተገኘም።", 404);

    try {
      const buffers = [];
      for (let i = 0; i < tgIds.length; i++) {
        buffers.push(await telegramChunkBytes(env, tgIds[i], expectPdf && i === 0));
      }
      const totalLen = buffers.reduce((s, b) => s + b.byteLength, 0);
      const combined = new Uint8Array(totalLen);
      let off = 0;
      for (const b of buffers) { combined.set(b, off); off += b.byteLength; }

      if (shouldRehydrate && (ADMIN_STAFF_ROLES.includes(actor.role) || target.uploadedBy === actor.id || target.submittedBy === actor.id)) {
        try {
          const reup = await uploadBufferToDrive(env, {
            bytes: combined,
            fileName: fname,
            mimeType: contentType,
            deptId: target.department || "",
            grade: target.targetGrade ? String(target.targetGrade) : "",
            skipTelegram: true
          });
          target.driveId = reup.driveId;
          target.googleDriveFileIds = [reup.driveFileId];
          target.storageChunks = [{ chunkIndex: 0, byteLength: totalLen, driveId: reup.driveId, googleDriveFileId: reup.driveFileId, telegramFileId: tgIds[0] }];
          target.expiresAt = Date.now() + FILE_TTL_MS;
          target.backupStatus = computeBackupStatus(target, await getTelegramConfig(env).catch(() => null));
          await put(env, table, target);
        } catch {}
      }
      return bytesRangeResponse(request, combined, contentType, disposition("attachment", fname));
    } catch (e) {
      return err(`ከTelegram ፋይሉን መመለስ አልተቻለም: ${String(e?.message || e)}`, 502);
    }
  }

  if (path === "/api/audit-logs" && method === "GET") {
    if (!["admin", "head", "deputy", "accountant"].includes(actor.role)) return err("ፈቃድ የለዎትም።", 403);
    const logs = hasTiDbConfig(env)
      ? await sql(env, "SELECT * FROM senbet_audit_logs ORDER BY created_at DESC LIMIT 200")
      : (parsePayload(await kvGet(env, "meta:audit_logs")) || []).slice(0, 200);
    return json({ auditLogs: logs });
  }

  // Finance Routes
  if (path === "/api/finance" || path.startsWith("/api/finance/")) {
    const financeResponse = await handleFinance(request, env, actor, body, actorPerms);
    if (financeResponse) return financeResponse;
  }

  // Upload Endpoints (enforces dept_permissions when department upload)
  if ((path === "/api/files/upload-session" || path === "/api/files/create-upload-session") && method === "POST") {
    const isMsgUpload = actor.status === "ACTIVE" && (body.forMessage || url.searchParams.get("forMessage") === "1");
    if (!canUploadActor && !isMsgUpload) return err("ፈቃድ የለዎትም።", 403);
    const fileName = safeName(body.fileName || body.originalFileName || body.originalName);
    const mimeType = String(body.mimeType || mimeFor(fileName) || "application/octet-stream").trim();
    const fileSize = Number(body.fileSize);
    if (!fileName || !Number.isSafeInteger(fileSize) || fileSize <= 0) return err("የፋይል መረጃው ትክክል አይደለም።", 400);
    if (!canUploadActor && fileSize > 25 * 1024 * 1024) return err("ለመልእክት ማያያዣ የሚፈቀደው ፋይል መጠን እስከ 25 MB ነው።", 413);
    const validation = validateUpload(fileName, mimeType, fileSize);
    if (validation.error) return err(validation.error, 413);

    const targetDeptId = String(body.deptId || (actor.role === "dept_head" ? actor.department : "") || "").trim();
    if (targetDeptId) {
      const perms = await getDeptPermission(env, targetDeptId);
      const cat = filePermissionCategory(fileName, mimeType);
      const allowed = cat === "pdf" ? perms.allowPdf : cat === "excel" ? perms.allowExcel : cat === "ppt" ? perms.allowPpt : cat === "audio" ? perms.allowAudio : cat === "video" ? perms.allowVideo : perms.allowDoc;
      if (!allowed) return err(`ለዚህ ክፍል (${targetDeptId}) ይህ የፋይል ዓይነት (${cat}) በአስተዳደር አልተፈቀደም።`, 403);
    }

    const configs = await resolveDriveConfigs(env);
    if (!configs.length) return err("የGoogle Drive ማገናኛ አልተዋቀረም።", 503);
    const tgCfgSess = await getTelegramConfig(env);
    const originHeader = String(request.headers.get("origin") || url.origin || "").trim();
    const triedDriveIds = [];
    let lastDriveErr = null;

    for (let attempt = 0; attempt < configs.length; attempt++) {
      const sel = await selectDriveForUpload(env, fileSize, attempt === 0 ? (body.preferredDriveId || null) : null, triedDriveIds);
      if (sel.error || !sel.drive) break;
      triedDriveIds.push(sel.drive.driveId);
      try {
        const res = await callDriveScript(env, sel.drive, {
          action: "createUploadSession",
          fileName,
          mimeType,
          fileSize,
          folderId: sel.drive.folderId || tgCfgSess.folderId || undefined,
          deptId: targetDeptId,
          grade: body.grade || "",
          origin: originHeader || undefined
        });
        const uploadUrl = String(res.uploadUrl || "").trim();
        if (!uploadUrl) throw new Error(String(res?.error || "Missing uploadUrl"));
        return json({ uploadUrl, driveId: sel.drive.driveId });
      } catch (e) {
        lastDriveErr = { drive: sel.drive, message: String(e?.message || e) };
        await saveDriveQuotaRecord(env, sel.drive.driveId, { status: "ERROR", error: lastDriveErr.message }).catch(() => {});
        await logHealthEvent(env, { traceId, stage: "GAS_DRIVE_UPLOAD", targetNode: sel.drive.driveId, message: `ችግሩ በ${sel.drive.driveId} Upload Session ላይ ነው`, details: lastDriveErr.message, statusCode: 502 });
      }
    }
    const failNode = lastDriveErr?.drive?.driveId || "D1";
    const failLabel = lastDriveErr?.drive?.label || "Google Drive";
    const failMsg = lastDriveErr?.message || "Google Drive የመጫኛ URL አልመለሰም።";
    return err(`ችግሩ በ${failLabel} ላይ ነው፤ እንደገና ይሞክሩ።`, 502, buildFaultEnvelope(traceId, "GAS_DRIVE_UPLOAD", failNode, failMsg));
  }

  if (path === "/api/files/register-drive-upload" && method === "POST") {
    if (!canUploadActor && !(actor.status === "ACTIVE" && (body.forMessage || url.searchParams.get("forMessage") === "1"))) return err("ፈቃድ የለዎትም።", 403);
    return registerDriveUpload(env, actor, body, ctx);
  }
  if (path === "/api/files/relay" && method === "POST") {
    if (!canUploadActor && !(actor.status === "ACTIVE" && body.forMessage)) return err("ፈቃድ የለዎትም።", 403);
    const uploadId = String(body.uploadId || "").trim();
    if (!/^[A-Za-z0-9_-]{16,80}$/.test(uploadId)) return err("የመጫኛ መለያ ትክክል አይደለም።", 400);
    const stageKey = "upload:" + uploadId;
    const stage = parsePayload(await kvGet(env, stageKey));
    if (!stage || stage.userId !== actor.id) return err("የመጫኛ መለያ አልተገኘም።", 404);
    const hasDriveSource = Boolean(stage.googleDriveFileId && stage.driveId);
    const hasTeleCloudSource = Boolean(stage.telecloudObjectKey);
    if (!hasDriveSource && !hasTeleCloudSource) return err("የፋይሉ መነሻ (Google Drive ወይም TeleCloud) ገና አልተመዘገበም።", 409);

    const tgCfg = await getTelegramConfig(env);
    const driveCfg = hasDriveSource ? await getDriveConfigForId(env, stage.driveId) : null;
    let tgFileId = stage.telegramFileId || (Array.isArray(stage.telegramParts) && stage.telegramParts[0]?.telegramFileId) || null;
    let tgMessageId = stage.telegramMessageId ?? null;
    let tgBackedUpAt = stage.telegramBackedUpAt ?? null;
    let telegramWarning = null;

    if (!tgFileId && !(stage.telegramSegmented || stage.storageMode === "gdrive_temp" || body.skipTelegram) && tgCfg.telegramBackupEnabled && tgCfg.botToken && tgCfg.chatId) {
      if (Number(stage.fileSize || 0) <= TELEGRAM_MAX_FILE_BYTES) {
        try {
          if (hasDriveSource) {
            if (!driveCfg) throw new Error("Google Drive configuration is missing.");
            const relay = await callDriveScript(env, driveCfg, {
              action: "relayToTelegram",
              fileId: stage.googleDriveFileId,
              botToken: tgCfg.botToken,
              chatId: tgCfg.chatId,
              fileName: stage.originalName,
              mimeType: stage.mimeType
            });
            if (!relay?.ok || !relay.telegramFileId) throw new Error(relay?.error || "Telegram did not return a file ID.");
            tgFileId = String(relay.telegramFileId);
            tgMessageId = relay.telegramMessageId != null ? Number(relay.telegramMessageId) : null;
            tgBackedUpAt = relay.telegramBackedUpAt ? (sqlDateTime(relay.telegramBackedUpAt) || now()) : now();
          } else if (hasTeleCloudSource) {
            const tcCfg = await getTeleCloudConfig(env);
            if (!tcCfg.configured) throw new Error("TeleCloud configuration is missing.");
            const tcRes = await teleCloudSignedFetch(tcCfg, { method: "GET", objectKey: stage.telecloudObjectKey });
            if (!tcRes.ok) throw new Error(`TeleCloud GET failed (HTTP ${tcRes.status})`);
            const buf = await tcRes.arrayBuffer();
            const blob = new Blob([buf], { type: stage.mimeType || mimeFor(stage.originalName) });
            tgFileId = await telegramStoreChunk(env, { blob, fileName: stage.originalName, mimeType: stage.mimeType });
            tgBackedUpAt = now();
          }
          stage.telegramParts = [{ partIndex: 0, partLabel: stage.originalName, partFilename: stage.originalName, telegramFileId: tgFileId }];
          stage.telegramPartCount = 1;
          stage.telegramFileId = tgFileId;
          stage.telegramMessageId = tgMessageId;
          stage.telegramBackedUpAt = tgBackedUpAt;
          stage.telegramFileIds = [tgFileId];
          stage.telegramStatus = "sent";
        } catch (error) {
          telegramWarning = String(error?.message || error).slice(0, 500);
          stage.telegramStatus = hasTeleCloudSource ? "failed_telecloud_preserved" : "failed_drive_preserved";
          stage.telegramStatusMessage = telegramWarning;
        }
      } else {
        stage.telegramStatus = "skipped_size_limit";
      }
    }

    const backupStatus = computeBackupStatus({ ...stage, telegramFileId: tgFileId });
    stage.backupStatus = backupStatus;
    await kvPut(env, stageKey, JSON.stringify(stage), { expirationTtl: 86400 });

    if (tgFileId || backupStatus) {
      const partsList = Array.isArray(stage.telegramParts) ? stage.telegramParts : [];
      await persistTelegramPartsOnStageAndRecords(env, uploadId, partsList, {
        telegramFileId: tgFileId,
        telegramMessageId: tgMessageId,
        telegramBackedUpAt: tgBackedUpAt,
        backupStatus
      });
    }

    if (telegramWarning && !tgFileId) {
      return json({
        ok: false,
        drivePreserved: hasDriveSource,
        telecloudPreserved: hasTeleCloudSource,
        warning: "Source file succeeded, but Telegram relay failed.",
        error: telegramWarning,
        backupStatus
      }, 502);
    }

    return json({
      ok: true,
      telegramFileId: tgFileId,
      telegramMessageId: tgMessageId,
      telegramBackedUpAt: tgBackedUpAt,
      backupStatus
    });
  }
  if (path === "/api/files/upload-telegram-part" && method === "POST") {
    if (!canUploadActor && !(actor.status === "ACTIVE" && (body.forMessage || url.searchParams.get("forMessage") === "1"))) return err("ፈቃድ የለዎትም።", 403);
    return uploadTelegramPart(env, actor, body);
  }
  if (path === "/api/files/upload-chunk" && method === "POST") {
    return err("ሁሉም ፋይሎች በTelegram ብቻ ይጫናሉ። ≤ 20 MB በTelegram Bot API (/api/files/teledrive/upload)፣ ከ20 MB በላይ እስከ 2 GB በBrowser-Direct Telegram Vault (OTP) ይጫኑ።", 422, { code: "BROWSER_DIRECT_REQUIRED", retryable: false });
  }
  if (path === "/api/files/finalize" && method === "POST") {
    if (!canUploadActor && !(actor.status === "ACTIVE" && (body.forMessage || url.searchParams.get("forMessage") === "1"))) return err("ፈቃድ የለዎትም።", 403);
    return finalizeUpload(env, actor, body.uploadId, body, ctx);
  }
  if (path === "/api/files/upload" && method === "POST") {
    if (!canUploadActor && !(actor.status === "ACTIVE" && (body.forMessage || url.searchParams.get("forMessage") === "1"))) return err("ፈቃድ የለዎትም።", 403);
    let blob = body.file;
    if (!blob && typeof body.base64 === "string") {
      try { blob = new Blob([bytesFromBase64(body.base64)], { type: body.mimeType || "application/octet-stream" }); } catch { return err("Base64 ፋይሉ ትክክል አይደለም።", 400); }
    }
    if (!blob || typeof blob.arrayBuffer !== "function" || blob.size <= 0) return err("ፋይል አልተሰጠም።", 400);
    const uploadId = String(body.uploadId || crypto.randomUUID()).trim();
    if (!/^[A-Za-z0-9_-]{16,80}$/.test(uploadId)) return err("የመጫኛ መለያ ትክክል አይደለም።", 400);
    const originalName = preserveFileName(body.originalName || body.originalFileName || body.fileName || blob.name);
    const mimeType = String(body.mimeType || blob.type || mimeFor(originalName) || "application/octet-stream").trim();
    const fileSize = blob.size;
    if (fileSize > TELEGRAM_MAX_FILE_BYTES) {
      return err("ከ20 MB በላይ የሆኑ ፋይሎች (እስከ 2 GB) በBrowser-Direct Telegram Vault (OTP) መጫን አለባቸው።", 422, { code: "BROWSER_DIRECT_REQUIRED", retryable: false });
    }
    const headerBytes = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
    const magicErr = verifyUploadMagicBytes(originalName, mimeType, headerBytes);
    if (magicErr) return err(magicErr, 400);

    const tdCfg = await getTeleDriveConfig(env);
    try {
      const sha256Hash = String(body.sha256Hash || "").trim() || "";
      const storedTd = await uploadBlobToTelegramBotApi(env, tdCfg, { blob, fileName: originalName, mimeType, sha256Hash });
      const stageData = {
        uploadId,
        userId: actor.id,
        originalName,
        mimeType,
        fileSize,
        totalChunks: 1,
        driveId: "TELEDRIVE",
        providerId: "TELEDRIVE",
        providerEdition: tdCfg.edition,
        storageMode: "teledrive",
        retentionPolicy: "UNTIL_UPLOADER_DELETED",
        teledriveFileId: storedTd.teledriveFileId,
        telegramFileId: storedTd.telegramFileId,
        telegramMessageId: storedTd.remoteMsgId,
        telegramBackedUpAt: storedTd.telegramFileId ? now() : null,
        remoteChannelId: storedTd.remoteChannelId,
        remoteMsgId: storedTd.remoteMsgId,
        sha256Hash: storedTd.sha256Hash,
        chunks: [{ chunkIndex: 0, byteLength: fileSize, driveId: "TELEDRIVE", googleDriveFileId: null, telegramFileId: storedTd.telegramFileId, teledriveFileId: storedTd.teledriveFileId }],
        telegramParts: storedTd.telegramFileId ? [{ partIndex: 0, partLabel: originalName, partFilename: originalName, telegramFileId: storedTd.telegramFileId }] : [],
        telegramPartCount: storedTd.telegramFileId ? 1 : 0,
        telegramPermanent: true,
        finalized: true,
        finalizedAt: Date.now(),
        backupStatus: "teledrive_backed_up",
        createdAt: Date.now()
      };
      await kvPut(env, "upload:" + uploadId, JSON.stringify(stageData), { expirationTtl: 86400 });
      return json({
        ok: true,
        uploadId,
        originalFileName: originalName,
        mimeType,
        fileSize,
        fileId: storedTd.teledriveFileId,
        driveId: "TELEDRIVE",
        providerId: "TELEDRIVE",
        retentionPolicy: "UNTIL_UPLOADER_DELETED",
        teledriveFileId: storedTd.teledriveFileId,
        telegramFileId: storedTd.telegramFileId,
        remoteChannelId: storedTd.remoteChannelId,
        remoteMsgId: storedTd.remoteMsgId,
        backupStatus: "teledrive_backed_up"
      }, 201);
    } catch (e) {
      return err(String(e?.message || "ወደ Telegram መጫን አልተሳካም።"), 502, { retryable: false });
    }
  }

  // TeleCloud S3 Direct Full-File Upload Endpoints (Single PUT <= 256 MiB / Multipart > 256 MiB)
  if (path === "/api/files/telecloud/upload-init" && method === "POST") {
    return err("TeleCloud upload ተሰናክሏል — ሁሉም ፋይሎች በTelegram ቋሚ ማከማቻ ብቻ ይጫናሉ።", 422, { code: "TELEGRAM_ONLY", retryable: false });
  }
  if (path === "/api/files/telecloud/upload-init-disabled" && method === "POST") {
    if (!canUploadActor && !(actor.status === "ACTIVE" && body.forMessage)) return err("ፈቃድ የለዎትም።", 403);
    const tcCfg = await getTeleCloudConfig(env);
    if (!tcCfg.enabled || !tcCfg.configured) {
      return err("የEthio telecom TeleCloud ማከማቻ አልነቃም ወይም አልተዋቀረም።", 503);
    }
    const uploadId = String(body.uploadId || crypto.randomUUID()).trim();
    if (!/^[A-Za-z0-9_-]{16,80}$/.test(uploadId)) return err("የመጫኛ መለያ ትክክል አይደለም።", 400);
    const originalName = preserveFileName(body.originalFileName || body.originalName || body.fileName);
    const mimeType = String(body.mimeType || mimeFor(originalName) || "application/octet-stream").trim();
    const fileSize = Number(body.fileSize);
    if (!originalName || !Number.isSafeInteger(fileSize) || fileSize <= 0) return err("የፋይል መረጃው ትክክል አይደለም።", 400);
    const validation = validateUpload(originalName, mimeType, fileSize, { allowLargeTelecloud: true });
    if (validation.error) return err(validation.error, 413);

    const targetDeptId = String(body.deptId || (actor.role === "dept_head" ? actor.department : "") || "").trim();
    if (targetDeptId) {
      const perms = await getDeptPermission(env, targetDeptId);
      const cat = filePermissionCategory(originalName, mimeType);
      const allowed = cat === "pdf" ? perms.allowPdf : cat === "excel" ? perms.allowExcel : cat === "ppt" ? perms.allowPpt : cat === "audio" ? perms.allowAudio : cat === "video" ? perms.allowVideo : perms.allowDoc;
      if (!allowed) return err(`ለዚህ ክፍል (${targetDeptId}) ይህ የፋይል ዓይነት (${cat}) በአስተዳደር አልተፈቀደም።`, 403);
    }

    const safeFilePart = originalName.replace(/[^A-Za-z0-9._-]/g, "_").slice(-100) || "file";
    const ym = new Date().toISOString().slice(0, 7);
    const objectKey = `${tcCfg.keyPrefix}${ym}/${uploadId}_${safeFilePart}`;
    const MULTIPART_THRESHOLD = 256 * 1024 * 1024;
    const PART_SIZE = 64 * 1024 * 1024;
    const stageKey = "upload:" + uploadId;
    const stageBase = {
      uploadId,
      userId: actor.id,
      originalName,
      mimeType,
      fileSize,
      totalChunks: 1,
      driveId: "TELECLOUD",
      storageMode: String(body.storageMode || "telecloud"),
      telecloudBucket: tcCfg.bucketName,
      telecloudObjectKey: objectKey,
      chunks: [{ chunkIndex: 0, byteLength: fileSize, driveId: "TELECLOUD", googleDriveFileId: null, telegramFileId: null, telecloudBucket: tcCfg.bucketName, telecloudObjectKey: objectKey }],
      telegramSegmented: Boolean(body.telegramSegmented),
      telegramParts: [],
      finalized: false,
      createdAt: Date.now()
    };

    if (fileSize <= MULTIPART_THRESHOLD) {
      const presignedUrl = await presignTeleCloudS3Url(tcCfg, { method: "PUT", objectKey, expiresSeconds: 3600 });
      await kvPut(env, stageKey, JSON.stringify(stageBase), { expirationTtl: 86400 });
      return json({ ok: true, mode: "single", uploadId, bucketName: tcCfg.bucketName, objectKey, presignedUrl, contentType: mimeType, expiresIn: 3600 });
    }

    const initRes = await teleCloudSignedFetch(tcCfg, { method: "POST", objectKey, queryParams: { uploads: "" }, contentType: mimeType });
    if (!initRes.ok) {
      const txt = await initRes.text().catch(() => "");
      await logHealthEvent(env, { traceId, stage: "TELECLOUD_API", targetNode: "telecloud", message: "TeleCloud Multipart Init failed", details: txt.slice(0, 400), statusCode: initRes.status });
      return err(`የTeleCloud Multipart Upload ማስጀመር አልተቻለም (HTTP ${initRes.status})።`, 502);
    }
    const xml = await initRes.text().catch(() => "");
    const uidMatch = xml.match(/<UploadId>([^<]+)<\/UploadId>/i);
    if (!uidMatch || !uidMatch[1]) {
      return err("TeleCloud UploadId አልመለሰም።", 502);
    }
    const s3UploadId = uidMatch[1].trim();
    const totalParts = Math.ceil(fileSize / PART_SIZE);
    await kvPut(env, stageKey, JSON.stringify({ ...stageBase, s3UploadId, partSize: PART_SIZE, totalParts }), { expirationTtl: 86400 });
    return json({ ok: true, mode: "multipart", uploadId, s3UploadId, bucketName: tcCfg.bucketName, objectKey, partSize: PART_SIZE, totalParts, contentType: mimeType });
  }

  if (path === "/api/files/telecloud/sign-part" && method === "POST") {
    if (!canUploadActor && !(actor.status === "ACTIVE" && body.forMessage)) return err("ፈቃድ የለዎትም።", 403);
    const uploadId = String(body.uploadId || "").trim();
    const partNumber = Number(body.partNumber);
    if (!/^[A-Za-z0-9_-]{16,80}$/.test(uploadId) || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
      return err("የክፍል መረጃ ትክክል አይደለም።", 400);
    }
    const stage = parsePayload(await kvGet(env, "upload:" + uploadId));
    if (!stage || stage.userId !== actor.id || !stage.s3UploadId || !stage.telecloudObjectKey) {
      return err("የMultipart መጫኛ ክፍለ ጊዜ አልተገኘም።", 404);
    }
    const tcCfg = await getTeleCloudConfig(env);
    if (!tcCfg.enabled || !tcCfg.configured) return err("TeleCloud አልተዋቀረም።", 503);
    const presignedUrl = await presignTeleCloudS3Url(tcCfg, {
      method: "PUT",
      objectKey: stage.telecloudObjectKey,
      queryParams: { partNumber: String(partNumber), uploadId: stage.s3UploadId },
      expiresSeconds: 3600
    });
    return json({ ok: true, uploadId, partNumber, presignedUrl });
  }

  if (path === "/api/files/telecloud/complete" && method === "POST") {
    if (!canUploadActor && !(actor.status === "ACTIVE" && body.forMessage)) return err("ፈቃድ የለዎትም።", 403);
    const uploadId = String(body.uploadId || "").trim();
    if (!/^[A-Za-z0-9_-]{16,80}$/.test(uploadId)) return err("የመጫኛ መለያ ትክክል አይደለም።", 400);
    const stageKey = "upload:" + uploadId;
    const stage = parsePayload(await kvGet(env, stageKey));
    if (!stage || stage.userId !== actor.id || !stage.telecloudObjectKey) {
      return err("የTeleCloud መጫኛ ክፍለ ጊዜ አልተገኘም።", 404);
    }
    const tcCfg = await getTeleCloudConfig(env);
    if (!tcCfg.configured) return err("TeleCloud አልተዋቀረም።", 503);

    let etag = body.etag ? String(body.etag).replace(/^"+|"+$/g, "").trim() : null;
    if (stage.s3UploadId) {
      const rawParts = Array.isArray(body.parts) ? body.parts : [];
      if (!rawParts.length) return err("የMultipart ክፍሎች ETag ዝርዝር አልተሰጠም።", 400);
      const sortedParts = rawParts
        .map((p) => ({ partNumber: Number(p.partNumber), etag: String(p.etag || "").replace(/^"+|"+$/g, "").trim() }))
        .filter((p) => Number.isInteger(p.partNumber) && p.partNumber >= 1 && p.etag)
        .sort((a, b) => a.partNumber - b.partNumber);
      if (!sortedParts.length) return err("ትክክለኛ የMultipart ETag ዝርዝር አልተገኘም።", 400);
      const xmlBody = `<CompleteMultipartUpload>${sortedParts.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>"${p.etag.replace(/[<>&"]/g, "")}"</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
      const compRes = await teleCloudSignedFetch(tcCfg, {
        method: "POST",
        objectKey: stage.telecloudObjectKey,
        queryParams: { uploadId: stage.s3UploadId },
        bodyBytes: new TextEncoder().encode(xmlBody),
        contentType: "application/xml"
      });
      if (!compRes.ok) {
        const errTxt = await compRes.text().catch(() => "");
        return err(`የTeleCloud Multipart ማጠናቀቅ አልተቻለም (HTTP ${compRes.status}): ${errTxt.slice(0, 180)}`, 502);
      }
      const compXml = await compRes.text().catch(() => "");
      const m = compXml.match(/<ETag>([^<]+)<\/ETag>/i);
      if (m && m[1]) etag = m[1].replace(/^"+|"+$/g, "").trim();
    }

    const headRes = await teleCloudSignedFetch(tcCfg, { method: "HEAD", objectKey: stage.telecloudObjectKey }).catch(() => null);
    if (!headRes || !headRes.ok) {
      return err("ፋይሉ በTeleCloud Bucket ውስጥ መኖሩን ማረጋገጥ አልተቻለም።", 502);
    }
    const headEtag = headRes.headers.get("etag");
    if (headEtag) etag = headEtag.replace(/^"+|"+$/g, "").trim();
    const headLen = Number(headRes.headers.get("content-length") || stage.fileSize || 0);

    stage.telecloudBucket = tcCfg.bucketName;
    stage.telecloudEtag = etag;
    stage.telecloudSizeBytes = headLen > 0 ? headLen : Number(stage.fileSize || 0);
    stage.finalized = true;
    stage.finalizedAt = Date.now();
    stage.backupStatus = computeBackupStatus(stage);
    await kvPut(env, stageKey, JSON.stringify(stage), { expirationTtl: 86400 });

    if (hasTiDbConfig(env)) {
      await sql(env, `INSERT INTO senbet_material_parts (parent_kind, parent_id, part_index, part_label, part_filename, byte_length, drive_id, telecloud_bucket, telecloud_object_key, telecloud_etag, telecloud_size_bytes, storage_mode, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE telecloud_bucket=VALUES(telecloud_bucket), telecloud_object_key=VALUES(telecloud_object_key), telecloud_etag=VALUES(telecloud_etag), telecloud_size_bytes=VALUES(telecloud_size_bytes), storage_mode=VALUES(storage_mode)`, [
        "upload", uploadId, 0, stage.originalName, stage.originalName, stage.telecloudSizeBytes, "TELECLOUD", stage.telecloudBucket, stage.telecloudObjectKey, stage.telecloudEtag, stage.telecloudSizeBytes, stage.storageMode || "telecloud", now()
      ]).catch(() => {});
    }

    return json({
      ok: true,
      uploadId,
      originalFileName: stage.originalName,
      mimeType: stage.mimeType,
      fileSize: stage.telecloudSizeBytes,
      telecloudBucket: stage.telecloudBucket,
      telecloudObjectKey: stage.telecloudObjectKey,
      telecloudEtag: stage.telecloudEtag,
      telecloudSizeBytes: stage.telecloudSizeBytes,
      backupStatus: stage.backupStatus
    }, 201);
  }

  if (path === "/api/files/teledrive/upload-init" && method === "POST") {
    return err("ከ20 MB በላይ የሆኑ ፋይሎች በCloudflare Worker MTProto አይጫኑም (Error 1102 ለመከላከል)። እባክዎ በAdmin Settings → Telegram Vault በBrowser-Direct OTP ይግቡ።", 422, {
      code: "BROWSER_DIRECT_REQUIRED",
      retryable: false
    });
  }

  if (path === "/api/files/teledrive/upload-chunk" && method === "POST") {
    return err("ከ20 MB በላይ የሆኑ ፋይሎች በBrowser-Direct Telegram Vault (OTP) ብቻ መጫን አለባቸው።", 422, {
      code: "BROWSER_DIRECT_REQUIRED",
      retryable: false
    });
  }

  if (path === "/api/files/teledrive/upload-complete" && method === "POST") {
    return err("ከ20 MB በላይ የሆኑ ፋይሎች በBrowser-Direct Telegram Vault (OTP) ብቻ መጫን አለባቸው።", 422, {
      code: "BROWSER_DIRECT_REQUIRED",
      retryable: false
    });
  }

  if (path === "/api/files/teledrive/upload" && method === "POST") {
    if (!canUploadActor && !(actor.status === "ACTIVE" && (body.forMessage || url.searchParams.get("forMessage") === "1"))) {
      return err("ፈቃድ የለዎትም።", 403);
    }
    const tdCfg = await getTeleDriveConfig(env);
    let blob = body.file;
    if (!blob && typeof body.base64 === "string") {
      try { blob = new Blob([bytesFromBase64(body.base64)], { type: body.mimeType || "application/octet-stream" }); } catch { return err("Base64 ፋይሉ ትክክል አይደለም።", 400); }
    }
    if (!blob || typeof blob.arrayBuffer !== "function" || blob.size <= 0) {
      return err("እባክዎ ባዶ ያልሆነ ፋይል ያስገቡ።", 400);
    }
    const uploadId = String(body.uploadId || crypto.randomUUID()).trim();
    if (!/^[A-Za-z0-9_-]{16,80}$/.test(uploadId)) return err("የመጫኛ መለያ ትክክል አይደለም።", 400);
    const originalName = preserveFileName(body.originalFileName || body.originalName || body.fileName || blob.name);
    const mimeType = String(body.mimeType || blob.type || mimeFor(originalName) || "application/octet-stream").trim();
    const fileSize = blob.size;
    if (fileSize > TELEGRAM_MAX_FILE_BYTES) {
      return err("ከ20 MB በላይ እስከ 2 GB ያሉ ፋይሎችን ለመጫን በAdmin Settings → Telegram Vault በBrowser-Direct OTP ይግቡ (Error 1102 ለመከላከል)።", 422, {
        code: "BROWSER_DIRECT_REQUIRED",
        retryable: false
      });
    }
    const validation = validateUpload(originalName, mimeType, fileSize, { allowLargeTeledrive: true });
    if (validation.error) return err(validation.error, 413);

    const targetDeptId = String(body.deptId || (actor.role === "dept_head" ? actor.department : "") || "").trim();
    if (targetDeptId) {
      const perms = await getDeptPermission(env, targetDeptId);
      const cat = filePermissionCategory(originalName, mimeType);
      const allowed = cat === "pdf" ? perms.allowPdf : cat === "excel" ? perms.allowExcel : cat === "ppt" ? perms.allowPpt : cat === "audio" ? perms.allowAudio : cat === "video" ? perms.allowVideo : perms.allowDoc;
      if (!allowed) return err(`ለዚህ ክፍል (${targetDeptId}) ይህ የፋይል ዓይነት (${cat}) በአስተዳደር አልተፈቀደም።`, 403);
    }

    // Zero-copy 64-byte header check only (keeps Cloudflare Worker CPU < 2 ms)
    const headerBytes = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
    const magicErr = verifyUploadMagicBytes(originalName, mimeType, headerBytes);
    if (magicErr) return err(magicErr, 400);

    const sha256Hash = String(body.sha256Hash || "").trim() || "";
    let storedTd;
    try {
      storedTd = await uploadBlobToTelegramBotApi(env, tdCfg, { blob, fileName: originalName, mimeType, sha256Hash });
    } catch (e) {
      return err(String(e?.message || "ወደ Telegram መጫን አልተሳካም።"), 502, { retryable: false });
    }

    const stageKey = "upload:" + uploadId;
    const stageData = {
      uploadId,
      userId: actor.id,
      originalName,
      mimeType,
      fileSize,
      totalChunks: 1,
      driveId: "TELEDRIVE",
      providerId: "TELEDRIVE",
      providerEdition: tdCfg.edition,
      storageMode: "teledrive",
      retentionPolicy: "UNTIL_UPLOADER_DELETED",
      teledriveFileId: storedTd.teledriveFileId,
      telegramFileId: storedTd.telegramFileId,
      telegramMessageId: storedTd.remoteMsgId,
      telegramBackedUpAt: storedTd.telegramFileId ? now() : null,
      remoteChannelId: storedTd.remoteChannelId,
      remoteMsgId: storedTd.remoteMsgId,
      sha256Hash,
      chunks: [{ chunkIndex: 0, byteLength: fileSize, driveId: "TELEDRIVE", googleDriveFileId: null, telegramFileId: storedTd.telegramFileId, teledriveFileId: storedTd.teledriveFileId }],
      telegramParts: storedTd.telegramFileId ? [{ partIndex: 0, partLabel: originalName, partFilename: originalName, telegramFileId: storedTd.telegramFileId }] : [],
      telegramPartCount: storedTd.telegramFileId ? 1 : 0,
      telegramPermanent: true,
      finalized: true,
      finalizedAt: Date.now(),
      backupStatus: "teledrive_backed_up",
      createdAt: Date.now()
    };
    await kvPut(env, stageKey, JSON.stringify(stageData), { expirationTtl: 86400 });

    return json({
      ok: true,
      uploadId,
      originalFileName: originalName,
      mimeType,
      fileSize,
      providerId: "TELEDRIVE",
      providerEdition: tdCfg.edition,
      retentionPolicy: "UNTIL_UPLOADER_DELETED",
      teledriveFileId: storedTd.teledriveFileId,
      telegramFileId: storedTd.telegramFileId,
      remoteChannelId: storedTd.remoteChannelId,
      remoteMsgId: storedTd.remoteMsgId,
      sha256Hash,
      backupStatus: "teledrive_backed_up"
    }, 201);
  }

  if (path === "/api/teledrive/status" && method === "GET") {
    const tdCfg = await getTeleDriveConfig(env);
    return json({
      enabled: Boolean(tdCfg.enabled),
      configured: Boolean(tdCfg.configured),
      mtprotoConnected: Boolean(tdCfg.hasMtproto),
      edition: tdCfg.edition,
      channelId: tdCfg.channelId || null,
      accountName: tdCfg.accountName || null,
      accountUsername: tdCfg.accountUsername || null,
      docLimitBytes: DOC_LIMIT_BYTES,
      mediaLimitBytes: MEDIA_LIMIT_BYTES,
      batchMaxBytes: BATCH_MAX_BYTES,
      retentionPolicy: "UNTIL_UPLOADER_DELETED"
    });
  }

  if (path === "/api/files/dedup-check" && method === "POST") {
    const allowedCaller = canUploadActor || (actor.status === "ACTIVE" && body.forMessage);
    if (!allowedCaller) return err("ፈቃድ የለዎትም።", 403);
    const reqList = Array.isArray(body.hashes) ? body.hashes : [];
    const wanted = new Set(
      reqList
        .map((x) => String(typeof x === "string" ? x : x?.sha256Hash || "").trim().toLowerCase())
        .filter((h) => /^[a-f0-9]{64}$/.test(h))
    );
    const matches = {};
    if (wanted.size > 0) {
      const scanTables = ["resources", "materials"];
      for (const tbl of scanTables) {
        const rows = await all(env, tbl);
        for (const r of rows) {
          const h = String(r?.sha256Hash || "").trim().toLowerCase();
          if (h && wanted.has(h) && isTeleDriveOwnedRecord(r) && !matches[h] && Number(r.fileSize || r.telecloudSizeBytes || 0) <= BATCH_MAX_BYTES) {
            matches[h] = {
              teledriveFileId: r.teledriveFileId || null,
              remoteChannelId: r.remoteChannelId || null,
              remoteMsgId: r.remoteMsgId != null ? Number(r.remoteMsgId) : null,
              previewMsgId: r.previewMsgId != null ? Number(r.previewMsgId) : null,
              providerEdition: r.providerEdition || "senapati484",
              fileName: r.fileName || r.partFilename || null
            };
          }
        }
      }
    }
    return json({ ok: true, matches });
  }

  if (path === "/api/files/teledrive/register-direct" && method === "POST") {
    if (!canUploadActor && !(actor.status === "ACTIVE" && body.forMessage)) {
      return err("ፈቃድ የለዎትም።", 403);
    }
    const uploadId = String(body.uploadId || crypto.randomUUID()).trim();
    if (!/^[A-Za-z0-9_-]{16,80}$/.test(uploadId)) return err("የመጫኛ መለያ ትክክል አይደለም።", 400);
    const originalName = preserveFileName(body.originalFileName || body.originalName || body.fileName);
    const mimeType = String(body.mimeType || mimeFor(originalName) || "application/octet-stream").trim();
    const fileSize = Number(body.fileSize || 0);
    if (!originalName || !Number.isFinite(fileSize) || fileSize <= 0) {
      return err("የፋይሉ መረጃ እና መጠን ከ 0 በላይ መሆን አለበት።", 400);
    }
    const validation = validateUpload(originalName, mimeType, fileSize, { allowLargeTeledrive: true });
    if (validation.error) return err(validation.error, validation.status || 413);

    const targetDeptId = String(body.deptId || (actor.role === "dept_head" ? actor.department : "") || "").trim();
    if (targetDeptId) {
      const perms = await getDeptPermission(env, targetDeptId);
      const cat = filePermissionCategory(originalName, mimeType);
      const allowed = cat === "pdf" ? perms.allowPdf : cat === "excel" ? perms.allowExcel : cat === "ppt" ? perms.allowPpt : cat === "audio" ? perms.allowAudio : cat === "video" ? perms.allowVideo : perms.allowDoc;
      if (!allowed) return err(`ለዚህ ክፍል (${targetDeptId}) ይህ የፋይል ዓይነት (${cat}) በአስተዳደር አልተፈቀደም።`, 403);
    }

    const remoteChannelId = String(body.remoteChannelId || "me").trim() || "me";
    const remoteMsgId = body.remoteMsgId != null && Number(body.remoteMsgId) > 0 ? Number(body.remoteMsgId) : null;
    const previewMsgId = body.previewMsgId != null && Number(body.previewMsgId) > 0 ? Number(body.previewMsgId) : null;
    const teledriveFileId = String(body.teledriveFileId || (remoteMsgId ? `mtproto:${remoteChannelId}:${remoteMsgId}` : "")).trim();
    if (!teledriveFileId) {
      return err("የTeleDrive ፋይል መለያ (teledriveFileId / remoteMsgId) ያስፈልጋል።", 400);
    }
    const sha256Hash = body.sha256Hash ? String(body.sha256Hash).trim().toLowerCase().slice(0, 64) : null;
    const totalTgParts = Math.max(1, Math.ceil(fileSize / TELEDRIVE_TG_PART_BYTES));

    const stageData = {
      uploadId,
      userId: actor.id,
      originalName,
      mimeType,
      fileSize,
      totalChunks: 1,
      totalTgParts,
      driveId: "TELEDRIVE",
      providerId: "TELEDRIVE",
      providerEdition: "senapati484",
      storageMode: "teledrive",
      retentionPolicy: "UNTIL_UPLOADER_DELETED",
      remoteChannelId,
      remoteMsgId,
      previewMsgId,
      teledriveFileId,
      telegramFileId: null,
      sha256Hash,
      chunks: [{ chunkIndex: 0, byteLength: fileSize, driveId: "TELEDRIVE", googleDriveFileId: null, telegramFileId: null, teledriveFileId }],
      finalized: true,
      finalizedAt: Date.now(),
      backupStatus: "teledrive_backed_up",
      createdAt: Date.now()
    };
    await kvPut(env, "upload:" + uploadId, JSON.stringify(stageData), { expirationTtl: 86400 });
    return json({
      ok: true,
      uploadId,
      originalFileName: originalName,
      mimeType,
      fileSize,
      providerId: "TELEDRIVE",
      providerEdition: "senapati484",
      retentionPolicy: "UNTIL_UPLOADER_DELETED",
      teledriveFileId,
      remoteChannelId,
      remoteMsgId,
      previewMsgId,
      sha256Hash,
      backupStatus: "teledrive_backed_up"
    }, 201);
  }

  if (path === "/api/files/teledrive/browser-session" && method === "GET") {
    const allowedCaller = canUploadActor || (actor.status === "ACTIVE" && url.searchParams.get("forMessage") === "1");
    if (!allowedCaller) return err("ፈቃድ የለዎትም።", 403);
    const tdCfg = await getTeleDriveConfig(env);
    if (!tdCfg.hasMtproto) {
      const missing = [];
      if (!tdCfg.apiId) missing.push("API ID");
      if (!tdCfg.apiHash) missing.push("API Hash");
      if (!tdCfg.sessionString) missing.push("OTP Session");
      const reason = !tdCfg.apiId
        ? "MISSING_API_ID"
        : !tdCfg.apiHash
        ? "MISSING_API_HASH"
        : "MISSING_SESSION";
      return json({
        ok: true,
        connected: false,
        authExpired: false,
        reason,
        message: `የTelegram Vault መረጃ በአገልጋዩ ላይ አልተሟላም (${missing.join("፣ ")})። እባክዎ በAdmin Settings → Telegram Vault OTP አረጋግጠው ያስቀምጡ።`
      });
    }
    const mtInvalidCheck = await isMtprotoSessionInvalid(env, tdCfg.sessionString);
    if (mtInvalidCheck.invalid) {
      return json({
        ok: true,
        connected: false,
        authExpired: true,
        reason: "SESSION_INVALID",
        message: "የTelegram Vault (OTP) ክፍለ-ጊዜ ጊዜው አልፏል ወይም ተሰርዟል። እባክዎ በAdmin Settings → Telegram Vault እንደገና በOTP ይግቡ።"
      });
    }
    return json({
      ok: true,
      connected: true,
      authExpired: false,
      reason: "OK",
      apiId: Number(tdCfg.apiId),
      apiHash: tdCfg.apiHash,
      sessionString: tdCfg.sessionString,
      channelId: tdCfg.channelId || "me",
      phoneNumber: tdCfg.phoneNumber || "",
      accountName: tdCfg.accountName || null,
      accountUsername: tdCfg.accountUsername || null,
      isPremium: Boolean(tdCfg.isPremiumTelegram),
      savedAt: tdCfg.updatedAt || Date.now()
    });
  }

  if (path === "/api/files/upload-config" && method === "GET") {
    const allowedCaller = canUploadActor || (actor.status === "ACTIVE" && url.searchParams.get("purpose") === "message");
    if (!allowedCaller) return json({ enabled: false, directUpload: false, driveEnabled: false, telegramEnabled: false, telecloudEnabled: false, teledriveEnabled: false, teledriveMtprotoConnected: false, teledriveMaxFileBytes: BATCH_MAX_BYTES, docLimitBytes: DOC_LIMIT_BYTES, mediaLimitBytes: MEDIA_LIMIT_BYTES, batchMaxBytes: BATCH_MAX_BYTES, permanentStorageProvider: "TELEDRIVE", telecloudMaxFileBytes: TELECLOUD_MAX_FILE_BYTES, serverMediaSplit: false, runtime: "cloudflare-worker", workerSafeChunkBytes: TELEDRIVE_WORKER_HTTP_CHUNK_BYTES, recommendedChunkConcurrency: 1, drives: [] });
    const tgCfg = await getTelegramConfig(env);
    const tdCfg = await getTeleDriveConfig(env);
    const telegramBotConfigured = Boolean((tdCfg.botToken || tgCfg.botToken) && ((tdCfg.channelId && tdCfg.channelId !== "me") || (tgCfg.chatId && tgCfg.chatId !== "me")));
    const mtInvalid = tdCfg.hasMtproto ? (await isMtprotoSessionInvalid(env, tdCfg.sessionString)).invalid : false;
    const teledriveMtprotoConnected = Boolean(tdCfg.hasMtproto && !mtInvalid);
    const telegramEnabled = telegramBotConfigured;
    const teledriveEnabled = Boolean(telegramBotConfigured || teledriveMtprotoConnected || tdCfg.configured);
    return json({
      enabled: teledriveEnabled,
      directUpload: false,
      driveEnabled: false,
      telegramEnabled,
      telecloudEnabled: false,
      teledriveEnabled,
      teledriveMtprotoConnected,
      teledriveMtprotoExpired: Boolean(tdCfg.hasMtproto && mtInvalid),
      teledriveMaxFileBytes: BATCH_MAX_BYTES,
      docLimitBytes: DOC_LIMIT_BYTES,
      mediaLimitBytes: MEDIA_LIMIT_BYTES,
      batchMaxBytes: BATCH_MAX_BYTES,
      teledriveEdition: tdCfg.edition,
      permanentStorageProvider: "TELEDRIVE",
      telecloudMaxFileBytes: TELECLOUD_MAX_FILE_BYTES,
      serverMediaSplit: false,
      runtime: "cloudflare-worker",
      workerSafeChunkBytes: TELEDRIVE_WORKER_HTTP_CHUNK_BYTES,
      recommendedChunkConcurrency: 1,
      driveCount: 0
    });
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
    if (!["admin", "head", "deputy"].includes(actor.role)) return err("አዲስ የስራ ክፍል ለመፍጠር የሀላፊ ፈቃድ ያስፈልጋል።", 403);
    const label = typeof body.label === "string" ? body.label.trim() : "";
    if (!label) return err("እባክዎ የአዲሱን የስራ ክፍል ስም ያስገቡ።");
    const rows = await all(env, "departments"), old = rows.find((d) => d.label.toLowerCase() === label.toLowerCase());
    if (old) return json({ department: old });
    const d = { id: "dept_" + Date.now().toString(36) + "_" + crypto.randomUUID().slice(0, 4), label, description: String(body.description || "").trim(), allowsMedia: body.allowsMedia !== undefined ? Boolean(body.allowsMedia) : true, createdAt: now() };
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
    if (!["admin", "head", "deputy"].includes(actor.role)) return err("የክፍል ፈቃዶችን መቀየር የሚችለው ዋና ሀላፊ ወይም ምክትል ሀላፊ ብቻ ነው።", 403);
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
    const isRegistrarAccess = hasPerm("accounts") || (actor.role === "dept_head" && actor.department === "member_admin");
    let rows = (await all(env, "registration_requests")).sort(sortNewest);
    if (!isRegistrarAccess) rows = rows.filter((r) => Number(r.assignedRegistrarId) === Number(actor.id));
    const users = await all(env, "users");
    const enrichedReqs = rows.map((r) => ({ ...r, assignedRegistrarName: users.find((u) => Number(u.id) === Number(r.assignedRegistrarId))?.fullName || null }));
    return json({ registrations: enrichedReqs });
  }
  const regAssignMatch = path.match(/^\/api\/registrations\/(\d+)\/assign$/);
  if (regAssignMatch && method === "PATCH") {
    if (!hasPerm("accounts") && !(actor.role === "dept_head" && actor.department === "member_admin")) return err("ፈቃድ የለዎትም።", 403);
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
    const isAuthorized = hasPerm("accounts") || (actor.role === "dept_head" && actor.department === "member_admin") || Number(reqRow.assignedRegistrarId) === Number(actor.id);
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
      await rebuildDirectoryCache(env).catch(() => {});
      await sendTelegramBridgeNotification(env, `አዲስ ተማሪ ጸድቋል (ACTIVE): ${reqRow.fullName} (${finalGrade}ኛ ክፍል)`);
      return json({ ok: true, request: reqRow });
    } else {
      if (student) await remove(env, "users", student.id);
      reqRow.status = "REJECTED";
      reqRow.notes = String(body.notes || "").trim();
      reqRow.updatedAt = now();
      await put(env, "registration_requests", reqRow);
      await recordAuditLog(env, actor, "REGISTRATION_REJECT", "registration_request", reqRow.id, `${reqRow.fullName}: ${reqRow.notes}`);
      await rebuildDirectoryCache(env).catch(() => {});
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
    if (!hasPerm("accounts")) return err("ፈቃድ የለዎትም።", 403);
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
    await rebuildDirectoryCache(env).catch(() => {});
    await sendTelegramBridgeNotification(env, `የመምህር ምደባ: ${teacher.fullName} ለ${grade}ኛ ክፍል (${subject}) ተመድበዋል።`);
    return json({ assignment: { ...row, teacherName: teacher.fullName } }, 201);
  }
  const taDelMatch = path.match(/^\/api\/teacher-assignments\/(\d+)$/);
  if (taDelMatch && method === "DELETE") {
    if (!hasPerm("accounts")) return err("ፈቃድ የለዎትም።", 403);
    await remove(env, "teacher_assignments", Number(taDelMatch[1]));
    return json({ ok: true });
  }

  if (path === "/api/student-transfers" && method === "GET") {
    const rows = (await all(env, "student_transfers")).sort(sortNewest);
    const users = await all(env, "users");
    return json({ transfers: rows.map((r) => ({ ...r, studentName: users.find((u) => Number(u.id) === Number(r.studentId))?.fullName || "", transferredByName: users.find((u) => Number(u.id) === Number(r.transferredBy))?.fullName || "" })) });
  }
  if (path === "/api/student-transfers" && method === "POST") {
    if (!hasPerm("accounts") && actor.role !== "dept_head") return err("ፈቃድ የለዎትም።", 403);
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
    await rebuildDirectoryCache(env).catch(() => {});
    return json({ transfer: { ...row, studentName: student.fullName, transferredByName: actor.fullName } }, 201);
  }

  // Admin Stats
  if (path === "/api/admin/stats" && method === "GET") {
    if (!hasPerm("stats")) return err("የአስተዳደር ስታቲስቲክስን ለማየት ፈቃድ ያስፈልጋል።", 403);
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
      summary: { totalStudents: students.length, totalTeachers: users.filter((x) => isTeacherRole(x.role)).length, totalDeptMembers: users.filter((x) => ["dept_head", "dept_member"].includes(x.role)).length, attendanceRate: total ? Math.round((attended / total) * 100) : 0, pendingReports: reports.filter((x) => x.status === "pending").length, totalResources: resources.length },
      studentsPerGrade, divisionTotals, attendanceTrends
    });
  }

  // Users CRUD & Delegated Permissions
  const userPermMatch = path.match(/^\/api\/users\/(\d+)\/permissions$/);
  if (userPermMatch && (method === "PUT" || method === "PATCH")) {
    const targetId = Number(userPermMatch[1]);
    const users = await all(env, "users");
    const target = users.find((x) => Number(x.id) === targetId);
    if (!target) return err("ተጠቃሚው አልተገኘም።", 404);
    const requested = sanitizeDelegatedPermissions(body.delegatedPermissions ?? body.permissions);

    if (ADMIN_STAFF_ROLES.includes(actor.role)) {
      if (target.role !== "dept_head" && target.role !== "dept_member") {
        return err("የውክልና ፈቃድ መስጠት የሚቻለው ለየክፍል ሀላፊ (ተመዳቢ) ወይም የክፍል አባል ብቻ ነው።", 400);
      }
      if (target.role === "dept_member") {
        const headAllowed = new Set();
        for (const h of users) {
          if (h.role === "dept_head" && h.status !== "DISABLED" && h.department === target.department) {
            for (const p of sanitizeDelegatedPermissions(h.delegatedPermissions)) headAllowed.add(p);
          }
        }
        const invalid = requested.filter((p) => !headAllowed.has(p));
        if (invalid.length > 0) {
          return err("ለክፍል አባል የሚሰጥ ፈቃድ መጀመሪያ ለክፍሉ ሀላፊ (ተመዳቢ) መሰጠት አለበት።", 400);
        }
      }
      target.delegatedPermissions = requested;
      await put(env, "users", target);
      const updatedUsers = users.map((x) => (Number(x.id) === targetId ? target : x));
      if (target.role === "dept_head" && target.department) {
        await reconcileDeptMemberPermissions(env, target.department, updatedUsers);
      }
      await recordAuditLog(env, actor, "USER_DELEGATED_PERMS_UPDATE", "user", targetId, `${target.fullName} (${target.role}): [${requested.join(", ")}]`);
      return json({ user: safeUser(target, null, updatedUsers), delegatedPermissions: computeEffectiveDelegatedPermissions(target, updatedUsers) });
    }

    if (actor.role === "dept_head") {
      if (!actor.department || target.department !== actor.department || target.role !== "dept_member") {
        return err("ፈቃድ ማስተላለፍ የሚችሉት በራስዎ የስራ ክፍል ላሉ የክፍል አባላት ብቻ ነው።", 403);
      }
      const actorAllowed = new Set(actorPerms);
      const disallowed = requested.filter((p) => !actorAllowed.has(p));
      if (disallowed.length > 0) {
        return err("ለእርስዎ ያልተሰጠዎትን ፈቃድ ለክፍል አባል መስጠት አይችሉም።", 403);
      }
      target.delegatedPermissions = requested;
      await put(env, "users", target);
      const updatedUsers = users.map((x) => (Number(x.id) === targetId ? target : x));
      await recordAuditLog(env, actor, "USER_DELEGATED_PERMS_UPDATE", "user", targetId, `DeptHead ${actor.fullName} -> ${target.fullName}: [${requested.join(", ")}]`);
      return json({ user: safeUser(target, null, updatedUsers), delegatedPermissions: computeEffectiveDelegatedPermissions(target, updatedUsers) });
    }

    return err("የውክልና ፈቃድ የመቀየር ፈቃድ የለዎትም።", 403);
  }

  const idMatch = path.match(/^\/api\/(users|resources|exams|reports|directives|materials|dept-materials|departments\/materials|departments\/reports)\/(\d+)$/);
  if (path === "/api/users" && method === "GET") {
    const [users, presenceMap] = await Promise.all([
      all(env, "users"),
      touchUserPresence(env, actor, false).catch(() => getPresenceMap(env))
    ]);
    const mapSafe = (u) => safeUser(u, presenceMap, users);
    const deptFilter = String(url.searchParams.get("department") || "").trim().toLowerCase();
    const roleFilter = String(url.searchParams.get("role") || "").trim();
    if (hasPerm("accounts")) {
      let list = users;
      if (deptFilter && deptFilter !== "all") {
        list = list.filter((u) => {
          const d = normalizeRbacDepartment(u.department, u.role);
          return d === deptFilter || String(u.department || "").toLowerCase() === deptFilter;
        });
      }
      if (roleFilter && roleFilter !== "all") list = list.filter((u) => u.role === roleFilter);
      return json({ users: list.sort((x, y) => String(x.role).localeCompare(String(y.role)) || (x.assignedGrade || 0) - (y.assignedGrade || 0) || y.id - x.id).map(mapSafe) });
    }
    if (isTeacherRole(actor.role)) {
      const teacherClassId = getUserClassId(actor);
      const allowAllForMemberAdmin = hasMemberAdminAttendanceAccess(actor);
      const list = allowAllForMemberAdmin
        ? users.filter((u) => u.role === "student" && isUserActive(u) && u.status !== "PENDING")
        : teacherClassId
        ? users.filter((u) => u.role === "student" && isUserActive(u) && u.status !== "PENDING" && getUserClassId(u) === teacherClassId)
        : [];
      return json({ users: list.sort(sortName).map(mapSafe) });
    }
    if (actor.role === "dept_head") {
      if (actor.department === "member_admin") return json({ users: users.sort(sortName).map(mapSafe) });
      const allowMemberAdminStudents = hasMemberAdminAttendanceAccess(actor);
      const filtered = users.filter((u) => {
        if (actor.department && u.department === actor.department && ["dept_head", "dept_member"].includes(u.role)) return true;
        if ((actorPerms.includes("exams") || allowMemberAdminStudents) && u.role === "student" && isUserActive(u) && u.status !== "PENDING") return true;
        return false;
      });
      return json({ users: filtered.sort(sortName).map(mapSafe) });
    }
    if (actorPerms.includes("exams") || hasMemberAdminAttendanceAccess(actor)) {
      return json({ users: users.filter((u) => u.role === "student" && isUserActive(u) && u.status !== "PENDING").sort(sortName).map(mapSafe) });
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
    const clsNorm = normalizeClassFields(body.assigned_class_id, body.assignedGrade);
    let role, dept = body.department || null, grade = clsNorm.assignedGrade, assignedClassId = clsNorm.assigned_class_id;
    let delegatedPermissions = [];
    if (ADMIN_STAFF_ROLES.includes(actor.role)) {
      if (!ALL_ROLES.includes(body.role)) return err("ትክክለኛ የስራ ድርሻ (Role) ይምረጡ።");
      if (body.role === "head" && actor.role !== "head") return err("ዋና ሀላፊ መፍጠር የሚችለው ዋና ሀላፊ ብቻ ነው።", 403);
      role = body.role;
      if (isAdminRole(role)) dept = "all";
      else if (role === "timihirt_teacher") dept = "timihirt";
      else if (role === "mezmur_teacher") dept = "mezmur";
      else if (role === "teacher") dept = normalizeRbacDepartment(body.department, role);
      if (role === "student" && !grade && body.age) { grade = gradeByAge(Number(body.age)); assignedClassId = String(grade); }
      if (role === "dept_head" && body.delegatedPermissions !== undefined) {
        delegatedPermissions = sanitizeDelegatedPermissions(body.delegatedPermissions);
      }
    } else if (actorPerms.includes("accounts") && body.role && body.role !== "dept_member") {
      const allowedDelegatedRoles = ["student", "teacher", "timihirt_teacher", "mezmur_teacher", "accountant"];
      if (!allowedDelegatedRoles.includes(body.role)) {
        return err("የአስተዳደር ወይም የክፍል ሀላፊ መለያ መፍጠር የሚችለው አስተዳደር ብቻ ነው።", 403);
      }
      role = body.role;
      if (role === "student" && !grade && body.age) { grade = gradeByAge(Number(body.age)); assignedClassId = String(grade); }
      dept = isTeacherRole(role) ? normalizeRbacDepartment(body.department, role) : null;
    } else if (actor.role === "dept_head" && actor.department) {
      role = "dept_member"; dept = actor.department; grade = null; assignedClassId = null;
      if (body.delegatedPermissions !== undefined) {
        const reqPerms = sanitizeDelegatedPermissions(body.delegatedPermissions);
        const disallowed = reqPerms.filter((p) => !actorPerms.includes(p));
        if (disallowed.length > 0) return err("ለእርስዎ ያልተሰጠዎትን ፈቃድ ለክፍል አባል መስጠት አይችሉም።", 403);
        delegatedPermissions = reqPerms;
      }
    } else if (actorPerms.includes("accounts") && body.role === "dept_member") {
      role = "dept_member"; grade = null; assignedClassId = null; dept = body.department || actor.department || null;
    } else return err("አዲስ አባል ወይም መምህር ለመመዝገብ ፈቃድ የለዎትም።", 403);

    const salt = crypto.getRandomValues(new Uint8Array(16)), peppered = Boolean(env.PASSWORD_PEPPER), id = await nextId(env, "users");
    let newProfileImage = null;
    if (body.profileImage !== undefined) {
      const imgCheck = sanitizeProfileImage(body.profileImage);
      if (!imgCheck.ok) return err(imgCheck.error, 400);
      newProfileImage = imgCheck.value;
    }
    const activeFlag = body.is_active !== undefined ? Boolean(body.is_active) : (body.status || "ACTIVE") !== "DISABLED";
    const resolvedStatus = activeFlag ? (body.status === "PENDING" ? "PENDING" : "ACTIVE") : "DISABLED";
    const u = {
      id, username, email,
      passwordHash: await hashPassword(env, String(body.password), salt, peppered), passwordSalt: Array.from(salt), peppered,
      fullName: String(body.fullName).trim(), role, status: resolvedStatus, is_active: activeFlag,
      mustChangePassword: Boolean(body.mustChangePassword), tokenVersion: 1,
      age: body.age ? Number(body.age) : null, educationLevel: body.educationLevel ? String(body.educationLevel).trim() : null,
      assignedGrade: grade, assigned_class_id: assignedClassId, department: dept, subDeptId: body.subDeptId || null,
      subject: isTeacherRole(role) && body.subject ? String(body.subject).trim() : null,
      phone: body.phone ? String(body.phone).trim() : null,
      delegatedPermissions,
      member_admin_attendance_access: ADMIN_STAFF_ROLES.includes(actor.role) ? Boolean(body.member_admin_attendance_access) : false,
      profileImage: newProfileImage,
      createdAt: now()
    };
    await put(env, "users", u);
    await recordAuditLog(env, actor, "USER_CREATE", "user", id, `${u.fullName} (${u.role}, dept=${u.department || "none"}, class=${u.assigned_class_id || "none"})`);
    await rebuildDirectoryCache(env).catch(() => {});
    return json({ user: safeUser(u, null, [...users, u]) }, 201);
  }
  if (idMatch && idMatch[1] === "users" && method === "PATCH") {
    const targetId = Number(idMatch[2]), users = await all(env, "users"), u = users.find((x) => Number(x.id) === targetId);
    if (!u) return err("ተጠቃሚው አልተገኘም።", 404);
    const isAdminActor = ADMIN_STAFF_ROLES.includes(actor.role);
    const isDelegatedAccountsActor = !isAdminActor && actorPerms.includes("accounts");
    if (!isAdminActor && !isDelegatedAccountsActor && actor.id !== targetId) return err("ፈቃድ የለዎትም።", 403);
    const prevRole = u.role, prevDept = u.department, prevActive = isUserActive(u);
    if (isAdminActor) {
      if (body.role !== undefined && !ALL_ROLES.includes(body.role)) return err("ትክክለኛ የስራ ድርሻ (Role) ይምረጡ።");
      if (body.role === "head" && actor.role !== "head") return err("ዋና ሀላፊ ማድረግ የሚችለው ዋና ሀላፊ ብቻ ነው።", 403);
      for (const k of ["fullName", "username", "email", "age", "educationLevel", "assignedGrade", "department", "subDeptId", "role", "status", "phone"]) {
        if (body[k] !== undefined) {
          if (["age", "assignedGrade"].includes(k)) u[k] = body[k] === "" || body[k] === null ? null : Number(body[k]);
          else if (k === "email") u[k] = body[k] ? String(body[k]).trim().toLowerCase() : null;
          else u[k] = body[k] ? String(body[k]).trim() : null;
        }
      }
      if (body.assigned_class_id !== undefined || body.assignedGrade !== undefined) {
        const cls = normalizeClassFields(body.assigned_class_id !== undefined ? body.assigned_class_id : u.assigned_class_id, body.assignedGrade !== undefined ? body.assignedGrade : u.assignedGrade);
        u.assigned_class_id = cls.assigned_class_id; u.assignedGrade = cls.assignedGrade;
      }
      if (isAdminRole(u.role)) u.department = "all";
      else if (u.role === "timihirt_teacher") u.department = "timihirt";
      else if (u.role === "mezmur_teacher") u.department = "mezmur";
      else if (u.role === "teacher") u.department = normalizeRbacDepartment(u.department, u.role);
      if (body.is_active !== undefined) {
        u.is_active = Boolean(body.is_active);
        u.status = u.is_active ? (u.status === "PENDING" ? "PENDING" : "ACTIVE") : "DISABLED";
      } else if (body.status !== undefined) {
        u.is_active = body.status !== "DISABLED";
      }
      if (body.mustChangePassword !== undefined) u.mustChangePassword = Boolean(body.mustChangePassword);
      if (body.member_admin_attendance_access !== undefined) u.member_admin_attendance_access = Boolean(body.member_admin_attendance_access);
      if (isTeacherRole(u.role) && body.subject !== undefined) u.subject = body.subject ? String(body.subject).trim() : null;
      else if (!isTeacherRole(u.role)) u.subject = null;
      if (u.role !== "dept_head" && u.role !== "dept_member") {
        u.delegatedPermissions = [];
      } else if (body.delegatedPermissions !== undefined && u.role === "dept_head") {
        u.delegatedPermissions = sanitizeDelegatedPermissions(body.delegatedPermissions);
      } else if (u.role === "dept_member" && body.delegatedPermissions !== undefined) {
        const reqPerms = sanitizeDelegatedPermissions(body.delegatedPermissions);
        const headAllowed = new Set();
        for (const h of users) {
          if (h.role === "dept_head" && isUserActive(h) && h.department === u.department) {
            for (const p of sanitizeDelegatedPermissions(h.delegatedPermissions)) headAllowed.add(p);
          }
        }
        u.delegatedPermissions = reqPerms.filter((p) => headAllowed.has(p));
      }
    } else if (isDelegatedAccountsActor && actor.id !== targetId) {
      if (ADMIN_STAFF_ROLES.includes(u.role) || u.role === "dept_head") {
        return err("የአስተዳደር ወይም የክፍል ሀላፊ መለያ ማስተካከል የሚችለው አስተዳደር ብቻ ነው።", 403);
      }
      if (body.role !== undefined && !["student", "teacher", "timihirt_teacher", "mezmur_teacher", "dept_member", "accountant"].includes(body.role)) {
        return err("ወደ አስተዳደር ወይም የክፍል ሀላፊ ድርሻ መቀየር አይችሉም።", 403);
      }
      for (const k of ["fullName", "username", "email", "age", "educationLevel", "assignedGrade", "department", "subDeptId", "role", "status", "phone"]) {
        if (body[k] !== undefined) {
          if (["age", "assignedGrade"].includes(k)) u[k] = body[k] === "" || body[k] === null ? null : Number(body[k]);
          else if (k === "email") u[k] = body[k] ? String(body[k]).trim().toLowerCase() : null;
          else u[k] = body[k] ? String(body[k]).trim() : null;
        }
      }
      if (body.assigned_class_id !== undefined || body.assignedGrade !== undefined) {
        const cls = normalizeClassFields(body.assigned_class_id !== undefined ? body.assigned_class_id : u.assigned_class_id, body.assignedGrade !== undefined ? body.assignedGrade : u.assignedGrade);
        u.assigned_class_id = cls.assigned_class_id; u.assignedGrade = cls.assignedGrade;
      }
      if (u.role === "timihirt_teacher") u.department = "timihirt";
      else if (u.role === "mezmur_teacher") u.department = "mezmur";
      else if (u.role === "teacher") u.department = normalizeRbacDepartment(u.department, u.role);
      if (body.is_active !== undefined) {
        u.is_active = Boolean(body.is_active);
        u.status = u.is_active ? (u.status === "PENDING" ? "PENDING" : "ACTIVE") : "DISABLED";
      } else if (body.status !== undefined) {
        u.is_active = body.status !== "DISABLED";
      }
      if (isTeacherRole(u.role) && body.subject !== undefined) u.subject = body.subject ? String(body.subject).trim() : null;
      else if (!isTeacherRole(u.role)) u.subject = null;
      if (u.role !== "dept_head" && u.role !== "dept_member") u.delegatedPermissions = [];
    } else {
      for (const k of ["fullName", "educationLevel", "phone", "email"]) if (body[k] !== undefined) u[k] = body[k] ? String(body[k]).trim() : null;
    }
    if (body.profileImage !== undefined) {
      const imgCheck = sanitizeProfileImage(body.profileImage);
      if (!imgCheck.ok) return err(imgCheck.error, 400);
      u.profileImage = imgCheck.value;
    }
    if (body.password) {
      const salt = crypto.getRandomValues(new Uint8Array(16)), peppered = Boolean(env.PASSWORD_PEPPER);
      u.passwordHash = await hashPassword(env, String(body.password), salt, peppered); u.passwordSalt = Array.from(salt); u.peppered = peppered;
      u.tokenVersion = Number(u.tokenVersion || 1) + 1;
      delete u.password;
      await invalidateUserSessions(env, targetId);
    }
    if (prevActive && !isUserActive(u)) {
      u.tokenVersion = Number(u.tokenVersion || 1) + 1;
      await invalidateUserSessions(env, targetId);
    }
    await put(env, "users", u);
    const updatedUsers = users.map((x) => (Number(x.id) === targetId ? u : x));
    if (prevRole === "dept_head" && prevDept) await reconcileDeptMemberPermissions(env, prevDept, updatedUsers);
    if (u.role === "dept_head" && u.department && u.department !== prevDept) await reconcileDeptMemberPermissions(env, u.department, updatedUsers);
    await recordAuditLog(env, actor, "USER_UPDATE", "user", targetId, `${u.fullName} (role=${u.role}, dept=${u.department || "none"}, class=${u.assigned_class_id || "none"}, active=${isUserActive(u)})`);
    await rebuildDirectoryCache(env).catch(() => {});
    return json({ user: safeUser(u, null, updatedUsers) });
  }
  if (idMatch && idMatch[1] === "users" && method === "DELETE") {
    const targetId = Number(idMatch[2]);
    if (!["admin", "head", "deputy"].includes(actor.role)) return err("መለያ ለመሰረዝ የሀላፊ ፈቃድ ያስፈልጋል።", 403);
    if (actor.id === targetId) return err("የራስዎን መለያ መሰረዝ አይችሉም።");
    const targetUser = await get(env, "users", targetId);
    await remove(env, "users", targetId);
    await invalidateUserSessions(env, targetId);
    if (targetUser?.role === "dept_head" && targetUser.department) {
      const remUsers = await all(env, "users");
      await reconcileDeptMemberPermissions(env, targetUser.department, remUsers);
    }
    await recordAuditLog(env, actor, "USER_DELETE", "user", targetId, "User deleted");
    await rebuildDirectoryCache(env).catch(() => {});
    return json({ ok: true });
  }

  // Resources
  if (path === "/api/resources" && method === "GET") {
    if (["dept_head", "dept_member"].includes(actor.role) && !actorPerms.includes("resources")) return err("የትምህርት ግብአቶችን ለማየት ፈቃድ የለዎትም።", 403);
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
    if (!ADMIN_STAFF_ROLES.includes(actor.role) && !isTeacherRole(actor.role) && !actorPerms.includes("resources")) return err("የትምህርት ግብአት ለመጫን ፈቃድ የለዎትም።", 403);
    if (!String(body.title || "").trim()) return err("እባክዎ የትምህርት ግብአቱን ርዕስ ያስገቡ።");
    const file = await createStoredFile(env, body, actor);
    if (!file || !file.resourceType) return err("እባክዎ ፋይሉን በትክክል ይጫኑና ይጨርሱ።");
    let grade = body.targetGrade ? Number(body.targetGrade) : null, div = body.targetDivision || "all";
    if (isTeacherRole(actor.role) && actor.assignedGrade && !grade && div === "all") grade = actor.assignedGrade;
    if (grade) div = division(grade);
    const groupId = body.groupId ? String(body.groupId).trim().slice(0, 80) : null;
    const partIndex = body.partIndex != null && body.partIndex !== "" ? Number(body.partIndex) : null;
    const partLabel = body.partLabel ? String(body.partLabel).trim().slice(0, 127) : null;
    const partFilename = body.partFilename ? preserveFileName(body.partFilename) : (groupId ? file.fileName : null);
    const tgParts = Array.isArray(file.telegramParts) ? file.telegramParts : [];
    const primaryTgId = file.telegramFileId || tgParts.find((p) => p?.telegramFileId)?.telegramFileId || null;
    const id = await nextId(env, "resources");
    const isPermanentNoExpiry = Boolean(
      file.retentionPolicy === "UNTIL_UPLOADER_DELETED" ||
      file.providerId === "TELEDRIVE" ||
      file.storageMode === "teledrive" ||
      file.storageMode === "telecloud" ||
      file.storageMode === "both_redundant" ||
      file.storageMode === "telegram_perm" ||
      file.telecloudObjectKey ||
      file.teledriveFileId
    );
    const r = {
      id, title: String(body.title).trim(), description: String(body.description || "").trim(),
      resourceType: file.resourceType, fileUrl: "", fileName: file.fileName, storageChunks: file.storageChunks,
      uploadId: file.uploadId, driveId: file.driveId || "D1", storageMode: file.storageMode || "dual",
      providerId: file.providerId || "DRIVE",
      providerEdition: file.providerEdition || null,
      retentionPolicy: isPermanentNoExpiry ? "UNTIL_UPLOADER_DELETED" : "TEMP_21_DAYS",
      googleDriveFileIds: file.storageChunks.map((c) => c.googleDriveFileId || null),
      telegramFileId: primaryTgId,
      telegramMessageId: file.telegramMessageId ?? null,
      telegramBackedUpAt: file.telegramBackedUpAt ?? (primaryTgId ? now() : null),
      telegramFileIds: tgParts.length ? tgParts.map((p) => p.telegramFileId || null) : (primaryTgId ? [primaryTgId] : []),
      telegramParts: tgParts, telegramPermanent: (tgParts.length > 0 && tgParts.every((p) => Boolean(p?.telegramFileId))) || Boolean(primaryTgId),
      telecloudBucket: file.telecloudBucket ?? null,
      telecloudObjectKey: file.telecloudObjectKey ?? null,
      telecloudEtag: file.telecloudEtag ?? null,
      telecloudSizeBytes: file.telecloudSizeBytes != null ? Number(file.telecloudSizeBytes) : null,
      teledriveFileId: file.teledriveFileId ?? null,
      remoteChannelId: file.remoteChannelId ?? null,
      remoteMsgId: file.remoteMsgId ?? null,
      sha256Hash: file.sha256Hash ?? null,
      backupStatus: file.backupStatus || computeBackupStatus({ ...file, telegramFileId: primaryTgId }),
      targetGrade: grade, targetDivision: div, uploadedBy: actor.id, groupId, partIndex, partLabel, partFilename,
      createdAt: now(), expiresAt: isPermanentNoExpiry ? null : Date.now() + FILE_TTL_MS
    };
    await put(env, "resources", r);
    return json({ resource: { ...publicFileRecord(r, "resource"), uploaderName: actor.fullName, uploaderRole: actor.role } }, 201);
  }
  if (path === "/api/resources/batch" && method === "POST") {
    if (!ADMIN_STAFF_ROLES.includes(actor.role) && !isTeacherRole(actor.role) && !actorPerms.includes("resources")) return err("የትምህርት ግብአት ለመጫን ፈቃድ የለዎትም።", 403);
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length) return err("ቢያንስ አንድ ፋይል በBatch ውስጥ መካተት አለበት።", 400);
    const batchTitle = String(body.title || "").trim();
    const sharedDesc = String(body.description || "").trim();
    let grade = body.targetGrade ? Number(body.targetGrade) : null, div = body.targetDivision || "all";
    if (isTeacherRole(actor.role) && actor.assignedGrade && !grade && div === "all") grade = actor.assignedGrade;
    if (grade) div = division(grade);
    const groupId = body.groupId ? String(body.groupId).trim().slice(0, 80) : (items.length > 1 ? `batch_${crypto.randomUUID().slice(0, 12)}` : null);

    let cumulativeBytes = 0;
    const preparedRows = [];
    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx] || {};
      let storedFile = null;
      if (it.uploadId) storedFile = await createStoredFile(env, it, actor);
      if (!storedFile && (it.teledriveFileId || it.remoteMsgId)) {
        const fname = preserveFileName(it.originalFileName || it.fileName || `file_${idx + 1}`);
        const mime = String(it.mimeType || mimeFor(fname));
        const fsize = Number(it.fileSize || 0);
        const remoteChannelId = String(it.remoteChannelId || "me").trim() || "me";
        const remoteMsgId = it.remoteMsgId != null ? Number(it.remoteMsgId) : null;
        const previewMsgId = it.previewMsgId != null ? Number(it.previewMsgId) : null;
        const teledriveFileId = String(it.teledriveFileId || `mtproto:${remoteChannelId}:${remoteMsgId}`).trim();
        storedFile = {
          fileUrl: "", fileName: fname, fileSize: fsize, mimeType: mime,
          resourceType: resourceType(fname, mime, it.resourceType || it.fileType),
          storageChunks: [{ chunkIndex: 0, byteLength: fsize, driveId: "TELEDRIVE", teledriveFileId }],
          telegramParts: [], telegramFileId: null, telegramMessageId: null, telegramBackedUpAt: null,
          telecloudBucket: null, telecloudObjectKey: null, telecloudEtag: null, telecloudSizeBytes: null,
          teledriveFileId, providerId: "TELEDRIVE", providerEdition: it.providerEdition || "senapati484",
          retentionPolicy: "UNTIL_UPLOADER_DELETED", remoteChannelId, remoteMsgId, previewMsgId,
          sha256Hash: it.sha256Hash ? String(it.sha256Hash).trim().toLowerCase().slice(0, 64) : null,
          backupStatus: "teledrive_backed_up", uploadId: it.uploadId || null, driveId: "TELEDRIVE", storageMode: "teledrive"
        };
      }
      if (!storedFile || !storedFile.fileName) {
        return err(`በረድፍ #${idx + 1} ላይ ያለው ፋይል በትክክል አልተጠናቀቀም።`, 400);
      }
      const fSize = Number(it.fileSize || storedFile.fileSize || storedFile.storageChunks?.reduce((s, c) => s + Number(c?.byteLength || 0), 0) || 1);
      const val = validateUpload(storedFile.fileName, storedFile.mimeType || mimeFor(storedFile.fileName), fSize, { allowLargeTeledrive: true });
      if (val.error) return err(val.error, val.status || 413);
      cumulativeBytes += fSize;
      if (cumulativeBytes > BATCH_MAX_BYTES) {
        return err("የተመረጡት ፋይሎች ድምር ከ 2 GB (2,000 MiB) Batch ገደብ በላይ ነው።", 413);
      }
      const id = await nextId(env, "resources");
      const tgParts = Array.isArray(storedFile.telegramParts) ? storedFile.telegramParts : [];
      const primaryTgId = storedFile.telegramFileId || tgParts.find((p) => p?.telegramFileId)?.telegramFileId || null;
      const hasTeleDrive = storedFile.providerId === "TELEDRIVE" || storedFile.storageMode === "teledrive" || Boolean(storedFile.teledriveFileId);
      const hasDriveIds = Array.isArray(storedFile.storageChunks) && storedFile.storageChunks.some((c) => Boolean(c?.googleDriveFileId));
      const inferredProviderId = hasTeleDrive
        ? "TELEDRIVE"
        : storedFile.providerId ||
          (storedFile.telecloudObjectKey
            ? "TELECLOUD"
            : hasDriveIds
            ? "DRIVE"
            : primaryTgId
            ? "TELEGRAM_BOT"
            : "PORTAL_KV");
      const inferredStorageMode =
        storedFile.storageMode ||
        (inferredProviderId === "TELEDRIVE"
          ? "teledrive"
          : inferredProviderId === "TELECLOUD"
          ? "telecloud"
          : inferredProviderId === "DRIVE"
          ? "drive_temp"
          : inferredProviderId === "TELEGRAM_BOT"
          ? "telegram_perm"
          : "portal_kv");
      const isPerm = Boolean(storedFile.retentionPolicy === "UNTIL_UPLOADER_DELETED" || hasTeleDrive || storedFile.telecloudObjectKey || inferredStorageMode === "telegram_perm" || inferredStorageMode === "both_redundant");
      const itemTitle = String(it.title || (batchTitle ? (items.length > 1 ? `${batchTitle} — ${storedFile.fileName}` : batchTitle) : storedFile.fileName)).trim();
      preparedRows.push({
        id,
        title: itemTitle,
        description: String(it.description || sharedDesc || "").trim(),
        resourceType: storedFile.resourceType,
        fileUrl: "",
        fileName: storedFile.fileName,
        fileSize: fSize,
        storageChunks: storedFile.storageChunks,
        uploadId: storedFile.uploadId,
        driveId: storedFile.driveId || inferredProviderId,
        storageMode: inferredStorageMode,
        providerId: inferredProviderId,
        providerEdition: storedFile.providerEdition ?? (hasTeleDrive ? "senapati484" : null),
        retentionPolicy: isPerm ? "UNTIL_UPLOADER_DELETED" : "TEMP_21_DAYS",
        googleDriveFileIds: storedFile.storageChunks.map((c) => c.googleDriveFileId || null),
        telegramFileId: primaryTgId,
        telegramMessageId: storedFile.telegramMessageId ?? null,
        telegramBackedUpAt: storedFile.telegramBackedUpAt ?? (primaryTgId ? now() : null),
        telegramFileIds: tgParts.length ? tgParts.map((p) => p.telegramFileId || null) : (primaryTgId ? [primaryTgId] : []),
        telegramParts: tgParts,
        telegramPermanent: (tgParts.length > 0 && tgParts.every((p) => Boolean(p?.telegramFileId))) || Boolean(primaryTgId),
        telecloudBucket: storedFile.telecloudBucket ?? null,
        telecloudObjectKey: storedFile.telecloudObjectKey ?? null,
        telecloudEtag: storedFile.telecloudEtag ?? null,
        telecloudSizeBytes: storedFile.telecloudSizeBytes != null ? Number(storedFile.telecloudSizeBytes) : null,
        teledriveFileId: storedFile.teledriveFileId ?? null,
        remoteChannelId: storedFile.remoteChannelId ?? null,
        remoteMsgId: storedFile.remoteMsgId ?? null,
        previewMsgId: storedFile.previewMsgId ?? null,
        sha256Hash: storedFile.sha256Hash ?? null,
        backupStatus: storedFile.backupStatus || computeBackupStatus({ ...storedFile, telegramFileId: primaryTgId }),
        targetGrade: grade,
        targetDivision: div,
        uploadedBy: actor.id,
        groupId,
        partIndex: groupId ? idx : null,
        partLabel: it.partLabel ? String(it.partLabel).trim().slice(0, 127) : (groupId ? `Part ${idx + 1}` : null),
        partFilename: groupId ? storedFile.fileName : null,
        createdAt: now(),
        expiresAt: isPerm ? null : Date.now() + FILE_TTL_MS
      });
    }

    if (hasTiDbConfig(env)) {
      const cfg = CORE_TABLES.resources;
      const catalog = getCatalogShardConfig(env);
      const targetShard = parseTiDbShards(env).length > 1 ? await selectActiveShardForInsert(env) : catalog;
      const singlePh = "(" + cfg.columns.map(() => "?").join(",") + ")";
      const allPh = preparedRows.map(() => singlePh).join(",");
      const flatParams = [];
      for (const r of preparedRows) flatParams.push(...cfg.values(r));
      const updates = cfg.columns.slice(1).map((c) => c + "=VALUES(" + c + ")").join(",");
      await execShardSql(targetShard, "INSERT INTO " + cfg.table + " (" + cfg.columns.join(",") + ") VALUES " + allPh + " ON DUPLICATE KEY UPDATE " + updates, flatParams);
      const locPh = preparedRows.map(() => "(?,?,?)").join(",");
      const locParams = [];
      for (const r of preparedRows) locParams.push("resources", String(r.id), targetShard.shardId);
      await sql(env, "INSERT INTO senbet_entity_locator (entity_type,entity_id,shard_id) VALUES " + locPh + " ON DUPLICATE KEY UPDATE shard_id=VALUES(shard_id)", locParams).catch(() => {});
      const partPh = preparedRows.map(() => "(?,?,?,?,?,?,?,?,?,?,?,?,?)").join(",");
      const partParams = [];
      for (const r of preparedRows) {
        partParams.push("resource", String(r.id), Number(r.partIndex ?? 0), r.partLabel || r.title, r.fileName, Number(r.fileSize || 0), r.providerId || "PORTAL_KV", JSON.stringify({ teledriveFileId: r.teledriveFileId, remoteChannelId: r.remoteChannelId, remoteMsgId: r.remoteMsgId, previewMsgId: r.previewMsgId, sha256Hash: r.sha256Hash }), r.driveId || r.providerId || "PORTAL_KV", r.teledriveFileId || null, r.storageMode || "portal_kv", sqlDateTime(r.createdAt), null);
      }
      await sql(env, "INSERT INTO senbet_material_parts (parent_kind,parent_id,part_index,part_label,part_filename,byte_length,provider_id,part_ref_json,drive_id,telegram_file_id,storage_mode,created_at,range_unit) VALUES " + partPh + " ON DUPLICATE KEY UPDATE part_ref_json=VALUES(part_ref_json), provider_id=VALUES(provider_id)", partParams).catch(() => {});
    } else {
      for (const r of preparedRows) {
        await put(env, "resources", r);
      }
    }

    return json({
      ok: true,
      groupId,
      resources: preparedRows.map((r) => ({ ...publicFileRecord(r, "resource"), uploaderName: actor.fullName, uploaderRole: actor.role }))
    }, 201);
  }
  if (idMatch && idMatch[1] === "resources" && method === "DELETE") {
    const id = Number(idMatch[2]), r = await get(env, "resources", id);
    if (!r) return err("ግብአቱ አልተገኘም።", 404);
    if (isTeleDriveOwnedRecord(r)) {
      if (Number(r.uploadedBy) !== Number(actor.id)) {
        return err("ይህ TeleDrive ፋይል እስኪሰረዝ ድረስ የሚቆይ ሲሆን መሰረዝ የሚችለው የጫነው ተጠቃሚ ብቻ ነው።", 403);
      }
      await deleteTeleDriveRemoteObject(env, r).catch(() => {});
    } else if (!["admin", "head", "deputy"].includes(actor.role) && r.uploadedBy !== actor.id) {
      return err("ፈቃድ የለዎትም።", 403);
    }
    try { await trashGoogleDriveFile(env, r); } catch {}
    await remove(env, "resources", id);
    return json({ ok: true });
  }

  // Exams
  if (path === "/api/exams" && method === "GET") {
    const grade = url.searchParams.get("grade"), classIdFilter = url.searchParams.get("class_id"), deptFilter = parseRecordDepartment(url.searchParams.get("department"));
    const users = await all(env, "users");
    let rows = await all(env, "exams");
    if (hasPerm("exams")) {
      if (deptFilter) rows = rows.filter((e) => getRecordDepartment(e, users) === deptFilter);
      if (classIdFilter) rows = rows.filter((e) => getRecordClassId(e) === String(classIdFilter).trim());
      else if (grade) rows = rows.filter((e) => Number(e.grade) === Number(grade));
    } else if (isTeacherRole(actor.role)) {
      rows = rows.filter((e) => canTeacherAccessRecord(actor, e, users));
    } else if (actor.role === "student") {
      rows = rows.filter((e) => e.studentId === actor.id);
    } else rows = [];
    rows = rows.map((e) => {
      const ownerId = getRecordOwnerId(e);
      return {
        ...e,
        department: getRecordDepartment(e, users),
        class_id: getRecordClassId(e),
        created_by: ownerId,
        recordedBy: ownerId,
        studentName: users.find((u) => u.id === e.studentId)?.fullName || "",
        recordedByName: users.find((u) => u.id === ownerId)?.fullName || ""
      };
    });
    rows.sort((x, y) => (x.grade - y.grade) || String(x.studentName).localeCompare(String(y.studentName)) || y.id - x.id);
    return json({ exams: rows });
  }
  if (path === "/api/exams" && method === "POST") {
    const actorCanExams = isAdminRole(actor.role) || actorPerms.includes("exams");
    const actorIsTeacher = isTeacherRole(actor.role);
    if (!actorCanExams && !actorIsTeacher) return err("ፈቃድ የለዎትም።", 403);
    const student = await get(env, "users", Number(body.studentId));
    const studentClassId = getUserClassId(student);
    if (!student || student.role !== "student" || !studentClassId) return err("ተማሪው አልተገኘም።", 404);
    let recordDept;
    if (actorIsTeacher && !actorCanExams) {
      const teacherDept = normalizeRbacDepartment(actor.department, actor.role);
      const teacherClassId = getUserClassId(actor);
      if (!teacherDept || (teacherDept !== "timihirt" && teacherDept !== "mezmur") || !teacherClassId) return err("የተመደቡበት ክፍል ወይም የስራ ክፍል አልተወቀም።", 403);
      if (teacherClassId !== studentClassId) return err("ከተመደቡበት ክፍል ውጪ ውጤት ማስገባት አይችሉም።", 403);
      recordDept = teacherDept;
    } else {
      if (body.department !== undefined && body.department !== null && String(body.department).trim() !== "") {
        const parsed = parseRecordDepartment(body.department);
        if (parsed !== "timihirt" && parsed !== "mezmur") return err("ትክክለኛ የክፍል አይነት (timihirt ወይም mezmur) ይምረጡ።", 400);
        recordDept = parsed;
      } else recordDept = "timihirt";
    }
    const score = Number(body.score), max = Number(body.maxScore || 100);
    if (Number.isNaN(score) || score < 0 || score > max) return err(`ውጤቱ ከ0 እስከ ${max} መካከል መሆን አለበት።`);
    const id = await nextId(env, "exams");
    const e = { id, studentId: student.id, grade: Number(student.assignedGrade || studentClassId) || 1, class_id: studentClassId, department: recordDept, subject: String(body.subject || (recordDept === "mezmur" ? "መዝሙር" : "አጠቃላይ ትምህርት")).trim(), examTitle: String(body.examTitle || "ፈተና").trim(), score, maxScore: max, term: String(body.term || "1ኛ መንፈቅ ዓመት").trim(), remarks: String(body.remarks || "").trim(), recordedBy: actor.id, created_by: actor.id, updatedAt: now() };
    await put(env, "exams", e);
    return json({ exam: { ...e, studentName: student.fullName, recordedByName: actor.fullName } }, 201);
  }
  if (idMatch && idMatch[1] === "exams" && method === "PATCH") {
    const id = Number(idMatch[2]), e = await get(env, "exams", id);
    if (!e) return err("የፈተና ውጤቱ አልተገኘም።", 404);
    const actorCanExams = isAdminRole(actor.role) || actorPerms.includes("exams");
    if (!actorCanExams) {
      const users = await all(env, "users");
      if (!canTeacherAccessRecord(actor, e, users)) return err("ፈቃድ የለዎትም።", 403);
    }
    const max = body.maxScore !== undefined ? Number(body.maxScore) : e.maxScore, score = body.score !== undefined ? Number(body.score) : e.score;
    if (Number.isNaN(score) || score < 0 || score > max) return err(`ውጤቱ ከ0 እስከ ${max} መካከል መሆን አለበት።`);
    for (const k of ["subject", "examTitle", "term", "remarks"]) if (body[k] !== undefined) e[k] = String(body[k]).trim();
    if (actorCanExams && body.department !== undefined) {
      const parsed = parseRecordDepartment(body.department);
      if (parsed !== "timihirt" && parsed !== "mezmur") return err("ትክክለኛ የክፍል አይነት (timihirt ወይም mezmur) ይምረጡ።", 400);
      e.department = parsed;
    }
    e.department = getRecordDepartment(e); e.class_id = getRecordClassId(e); e.created_by = getRecordOwnerId(e); e.recordedBy = e.created_by;
    e.score = score; e.maxScore = max; e.updatedAt = now();
    await put(env, "exams", e);
    return json({ exam: e });
  }
  if (idMatch && idMatch[1] === "exams" && method === "DELETE") {
    const id = Number(idMatch[2]), e = await get(env, "exams", id);
    if (!e) return err("የፈተና ውጤቱ አልተገኘም።", 404);
    const actorCanExams = isAdminRole(actor.role) || actorPerms.includes("exams");
    if (!actorCanExams) {
      const users = await all(env, "users");
      if (!canTeacherAccessRecord(actor, e, users)) return err("ፈቃድ የለዎትም።", 403);
    }
    await remove(env, "exams", id);
    return json({ ok: true });
  }

  // Attendance (Excel-like Batch Grid + 3 Consecutive Absences Alert)
  if (path === "/api/attendance" && method === "GET") {
    const date = url.searchParams.get("date"), grade = url.searchParams.get("grade"), classIdFilter = url.searchParams.get("class_id"), deptFilter = parseRecordDepartment(url.searchParams.get("department"));
    const users = await all(env, "users");
    const allAtt = await all(env, "attendance");
    let scopedAtt = [];
    const canMemberAdminAtt = hasMemberAdminAttendanceAccess(actor);
    if (hasPerm("exams")) {
      scopedAtt = allAtt.slice();
      if (deptFilter) scopedAtt = scopedAtt.filter((x) => getRecordDepartment(x, users) === deptFilter);
      if (classIdFilter) scopedAtt = scopedAtt.filter((x) => getRecordClassId(x) === String(classIdFilter).trim());
      else if (grade) scopedAtt = scopedAtt.filter((x) => Number(x.grade) === Number(grade));
    } else {
      scopedAtt = allAtt.filter((x) => {
        const recDept = getRecordDepartment(x, users);
        if (canMemberAdminAtt && recDept === "member_admin" && getRecordOwnerId(x) === Number(actor.id)) return true;
        if (isTeacherRole(actor.role) && canTeacherAccessRecord(actor, x, users)) return true;
        if (actor.role === "student" && x.studentId === actor.id && recDept !== "member_admin") return true;
        return false;
      });
      if (deptFilter) scopedAtt = scopedAtt.filter((x) => getRecordDepartment(x, users) === deptFilter);
      if (classIdFilter) scopedAtt = scopedAtt.filter((x) => getRecordClassId(x) === String(classIdFilter).trim());
      else if (grade) scopedAtt = scopedAtt.filter((x) => Number(x.grade) === Number(grade));
    }
    let rows = date ? scopedAtt.filter((x) => x.date === date) : scopedAtt.slice();
    rows = rows.map((x) => {
      const ownerId = getRecordOwnerId(x);
      return {
        ...x,
        department: getRecordDepartment(x, users),
        class_id: getRecordClassId(x),
        created_by: ownerId,
        recordedBy: ownerId,
        studentName: users.find((u) => u.id === x.studentId)?.fullName || "",
        recordedByName: users.find((u) => u.id === ownerId)?.fullName || ""
      };
    });
    rows.sort((x, y) => String(y.date).localeCompare(String(x.date)) || (x.grade - y.grade) || String(x.studentName).localeCompare(String(y.studentName)));
    const settings = await getSystemSettings(env);
    const absenceAlerts = settings.absence_alerts && (ADMIN_STAFF_ROLES.includes(actor.role) || isTeacherRole(actor.role) || actorPerms.includes("exams") || canMemberAdminAtt)
      ? computeAbsenceAlerts(scopedAtt, users)
      : [];
    const allColOrdersRaw = await kvGet(env, "meta:att_col_orders");
    let allColOrders = {};
    try { allColOrders = allColOrdersRaw ? JSON.parse(allColOrdersRaw) : {}; } catch { allColOrders = {}; }
    const columnOrders = {};
    const actorIsAdminRole = isAdminRole(actor.role);
    const teacherDeptForOrders = isTeacherRole(actor.role) ? normalizeRbacDepartment(actor.department, actor.role) : null;
    const teacherClassForOrders = isTeacherRole(actor.role) ? getUserClassId(actor) : null;
    if (allColOrders && typeof allColOrders === "object") {
      for (const [k, v] of Object.entries(allColOrders)) {
        if (!Array.isArray(v)) continue;
        if (actorIsAdminRole) {
          columnOrders[k] = v;
        } else if (hasPerm("exams")) {
          if (!k.startsWith("member_admin:")) columnOrders[k] = v;
          else if (canMemberAdminAtt && k.endsWith(`:u${Number(actor.id)}`)) columnOrders[k] = v;
        } else {
          if (canMemberAdminAtt && k.startsWith("member_admin:") && k.endsWith(`:u${Number(actor.id)}`)) {
            columnOrders[k] = v;
          } else if (teacherDeptForOrders && teacherClassForOrders && k === `${teacherDeptForOrders}:${teacherClassForOrders}`) {
            columnOrders[k] = v;
          }
        }
      }
    }
    return json({ attendance: rows, absenceAlerts, columnOrders });
  }
  const VALID_ATT_STATUSES = new Set(["present", "absent", "late", "excused"]);
  const isValidIsoAttDate = (val) => {
    const s = String(val || "").trim();
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return false;
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    const dt = new Date(Date.UTC(y, mo - 1, d, 12, 0, 0));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === mo && dt.getUTCDate() === d;
  };
  const sanitizeAttDateOrder = (raw) => {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      const d = String(item || "").trim();
      if (isValidIsoAttDate(d) && !seen.has(d)) {
        seen.add(d);
        out.push(d);
        if (out.length >= 400) break;
      }
    }
    return out;
  };
  const getAttColOrderKey = (department, classId, ownerId, isAdmin) =>
    department === "member_admin"
      ? (isAdmin ? `member_admin:${classId}:admin` : `member_admin:${classId}:u${Number(ownerId)}`)
      : `${department}:${classId}`;
  const loadAttColOrders = async () => {
    const raw = await kvGet(env, "meta:att_col_orders");
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  const saveAttColOrder = async (key, dates) => {
    const allOrders = await loadAttColOrders();
    allOrders[key] = dates;
    await kvPut(env, "meta:att_col_orders", JSON.stringify(allOrders));
  };
  const resolveAttScope = (payload) => {
    const rawDept = payload?.department;
    const hasExplicitDept = rawDept !== undefined && rawDept !== null && String(rawDept).trim() !== "";
    const requestedDept = hasExplicitDept ? parseRecordDepartment(rawDept) : null;
    if (isAdminRole(actor.role)) {
      const dept = hasExplicitDept ? requestedDept : "timihirt";
      if (!dept) return { error: "ትክክለኛ የክፍል አይነት (timihirt፣ mezmur ወይም member_admin) ይምረጡ።", status: 400 };
      const rawCls = payload?.class_id ?? payload?.grade;
      const g = Number(rawCls || 0);
      if (!rawCls || !Number.isInteger(g) || g <= 0) return { error: "እባክዎ ትክክለኛ ክፍል ይምረጡ።", status: 400 };
      return { isAdmin: true, department: dept, classId: String(g), grade: g };
    }
    const canMemberAdmin = hasMemberAdminAttendanceAccess(actor);
    if (requestedDept === "member_admin" || (!isTeacherRole(actor.role) && canMemberAdmin && !hasExplicitDept)) {
      if (!canMemberAdmin) {
        return { error: "የአባላት አስተዳደር ክፍል አቴንዳንስ ለመመዝገብ የአስተዳዳሪ ፈቃድ ያስፈልጋል።", status: 403 };
      }
      const rawCls = payload?.class_id ?? payload?.grade;
      const g = Number(rawCls || 0);
      if (!rawCls || !Number.isInteger(g) || g <= 0) return { error: "እባክዎ ትክክለኛ ክፍል ይምረጡ።", status: 400 };
      return { isAdmin: false, department: "member_admin", classId: String(g), grade: g };
    }
    if (!isTeacherRole(actor.role)) {
      return { error: "አቴንዳንስ መጨመር፣ ማስተካከል እና መሰረዝ የሚችለው የክፍሉ መምህር፣ አስተዳዳሪ ወይም በአስተዳዳሪ የተመረጠ ተጠቃሚ ብቻ ነው።", status: 403 };
    }
    const teacherDept = normalizeRbacDepartment(actor.department, actor.role);
    const teacherClassId = getUserClassId(actor);
    if (!teacherDept || teacherDept === "all" || !teacherClassId) {
      return { error: "የተመደቡበት ክፍል ወይም የስራ ክፍል አልተወቀም። እባክዎ አስተዳዳሪን ያነጋግሩ።", status: 403 };
    }
    const reqCls = payload?.class_id ?? payload?.grade;
    if (reqCls !== undefined && reqCls !== null && String(reqCls).trim() !== "" && String(reqCls).trim() !== teacherClassId) {
      return { error: "ከተመደቡበት ክፍል ውጪ አቴንዳንስ መቀየር አይችሉም።", status: 403 };
    }
    if (hasExplicitDept && requestedDept !== teacherDept) {
      return { error: "ከተመደቡበት የስራ ክፍል ውጪ አቴንዳንስ መቀየር አይችሉም።", status: 403 };
    }
    return { isAdmin: false, department: teacherDept, classId: teacherClassId, grade: Number(actor.assignedGrade || teacherClassId) || 1 };
  };

  if (path === "/api/attendance/date" && method === "POST") {
    const scope = resolveAttScope(body);
    if (scope.error) return err(scope.error, scope.status);
    const targetDate = String(body.date || "").trim();
    if (!isValidIsoAttDate(targetDate)) return err("እባክዎ ትክክለኛ ቀን (YYYY-MM-DD) ያስገቡ።", 400);

    const [existingAtt, users] = await Promise.all([all(env, "attendance"), all(env, "users")]);
    const alreadyExists = existingAtt.some((x) => String(x.date) === targetDate && getRecordDepartment(x, users) === scope.department && getRecordClassId(x) === scope.classId && (scope.isAdmin || getRecordOwnerId(x) === Number(actor.id)));
    if (alreadyExists) {
      return err("ይህ ቀን በዚህ ክፍል ውስጥ አስቀድሞ ተመዝግቧል። ለማስተካከል ቀኑን ጠቅ ያድርጉ።", 409);
    }

    const classStudents = users.filter((u) => u.role === "student" && u.status !== "PENDING" && getUserClassId(u) === scope.classId);
    if (!classStudents.length) return err("በዚህ ክፍል ውስጥ የተመዘገበ ተማሪ የለም።", 400);

    const defaultStatus = String(body.defaultStatus || "present").trim().toLowerCase();
    if (!VALID_ATT_STATUSES.has(defaultStatus)) return err("የአቴንዳንስ ሁኔታ ትክክል አይደለም (present / absent / late / excused)።", 400);

    let entriesToSave = [];
    if (Array.isArray(body.entries) && body.entries.length > 0) {
      const seen = new Map();
      for (const item of body.entries) {
        const s = users.find((u) => Number(u.id) === Number(item.studentId) && u.role === "student");
        if (!s || getUserClassId(s) !== scope.classId) return err("ከተመደቡበት ክፍል ውጪ አቴንዳንስ መመዝገብ አይችሉም።", 403);
        const st = String(item.status || defaultStatus).trim().toLowerCase();
        if (!VALID_ATT_STATUSES.has(st)) return err("የአቴንዳንስ ሁኔታ ትክክል አይደለም።", 400);
        seen.set(s.id, { studentId: s.id, status: st, note: String(item.note || "").trim().slice(0, 250) });
      }
      entriesToSave = Array.from(seen.values());
    } else {
      entriesToSave = classStudents.map((s) => ({ studentId: s.id, status: defaultStatus, note: "" }));
    }

    for (const entry of entriesToSave) {
      const row = {
        id: await nextId(env, "attendance"),
        studentId: entry.studentId,
        grade: scope.grade,
        class_id: scope.classId,
        department: scope.department,
        date: targetDate,
        status: entry.status,
        note: entry.note,
        recordedBy: actor.id,
        created_by: actor.id,
        createdAt: now()
      };
      await put(env, "attendance", row);
    }
    const orderKey = getAttColOrderKey(scope.department, scope.classId, actor.id, scope.isAdmin);
    if (Array.isArray(body.columnOrder)) {
      const sanitized = sanitizeAttDateOrder(body.columnOrder);
      if (!sanitized.includes(targetDate)) sanitized.push(targetDate);
      await saveAttColOrder(orderKey, sanitized);
    } else {
      const allOrders = await loadAttColOrders();
      if (Array.isArray(allOrders[orderKey]) && !allOrders[orderKey].includes(targetDate)) {
        await saveAttColOrder(orderKey, [...allOrders[orderKey], targetDate].slice(0, 400));
      }
    }
    await recordAuditLog(env, actor, "ATTENDANCE_DATE_ADD", "attendance", `${scope.department}:${scope.classId}:${targetDate}`, `Added attendance date ${targetDate} (${entriesToSave.length} students)`);
    return json({ ok: true, date: targetDate, grade: scope.grade, class_id: scope.classId, department: scope.department, createdCount: entriesToSave.length }, 201);
  }

  const attDateMatch = path.match(/^\/api\/attendance\/date\/([0-9]{4}-[0-9]{2}-[0-9]{2})$/);
  if (attDateMatch && (method === "PUT" || method === "PATCH")) {
    const scope = resolveAttScope(body);
    if (scope.error) return err(scope.error, scope.status);
    const targetDate = attDateMatch[1];
    if (!isValidIsoAttDate(targetDate)) return err("ትክክለኛ ቀን (YYYY-MM-DD) አይደለም።", 400);
    if (!Array.isArray(body.entries) || !body.entries.length) return err("እባክዎ የተማሪዎችን አቴንዳንስ ያስገቡ።", 400);

    const [users, existingAtt] = await Promise.all([all(env, "users"), all(env, "attendance")]);
    const dedup = new Map();
    for (const item of body.entries) {
      const s = users.find((u) => Number(u.id) === Number(item.studentId) && u.role === "student");
      if (!s || getUserClassId(s) !== scope.classId) return err("ከተመደቡበት ክፍል ውጪ አቴንዳንስ ማስተካከል አይችሉም።", 403);
      const st = String(item.status || "").trim().toLowerCase();
      if (!VALID_ATT_STATUSES.has(st)) return err("የአቴንዳንስ ሁኔታ ትክክል አይደለም።", 400);
      dedup.set(s.id, { studentId: s.id, status: st, note: String(item.note || "").trim().slice(0, 250) });
    }

    let saved = 0;
    for (const entry of dedup.values()) {
      const old = existingAtt.find((x) => Number(x.studentId) === Number(entry.studentId) && String(x.date) === targetDate && getRecordDepartment(x, users) === scope.department && getRecordClassId(x) === scope.classId && (scope.isAdmin || getRecordOwnerId(x) === Number(actor.id)));
      const ownerId = old ? getRecordOwnerId(old) : actor.id;
      const row = {
        ...(old || {}),
        id: old?.id || (await nextId(env, "attendance")),
        studentId: entry.studentId,
        grade: scope.grade,
        class_id: scope.classId,
        department: scope.department,
        date: targetDate,
        status: entry.status,
        note: entry.note,
        recordedBy: ownerId,
        created_by: ownerId,
        createdAt: old?.createdAt || now(),
        updatedAt: now()
      };
      await put(env, "attendance", row);
      saved++;
    }
    if (Array.isArray(body.columnOrder)) {
      const orderKey = getAttColOrderKey(scope.department, scope.classId, actor.id, scope.isAdmin);
      await saveAttColOrder(orderKey, sanitizeAttDateOrder(body.columnOrder));
    }
    await recordAuditLog(env, actor, "ATTENDANCE_DATE_UPDATE", "attendance", `${scope.department}:${scope.classId}:${targetDate}`, `Updated ${saved} attendance cells for ${targetDate}`);
    return json({ ok: true, date: targetDate, grade: scope.grade, class_id: scope.classId, department: scope.department, saved });
  }

  if ((attDateMatch || path === "/api/attendance/date") && method === "DELETE") {
    const scope = resolveAttScope({ ...body, grade: url.searchParams.get("grade") ?? body.grade, class_id: url.searchParams.get("class_id") ?? body.class_id, department: url.searchParams.get("department") ?? body.department });
    if (scope.error) return err(scope.error, scope.status);
    const targetDate = String(attDateMatch ? attDateMatch[1] : (url.searchParams.get("date") || body.date || "")).trim();
    if (!isValidIsoAttDate(targetDate)) return err("ትክክለኛ ቀን (YYYY-MM-DD) አይደለም።", 400);

    const [existingAtt, users] = await Promise.all([all(env, "attendance"), all(env, "users")]);
    const matches = existingAtt.filter((x) => String(x.date) === targetDate && getRecordDepartment(x, users) === scope.department && getRecordClassId(x) === scope.classId && (scope.isAdmin || getRecordOwnerId(x) === Number(actor.id)));
    if (!matches.length) return err("ለዚህ ቀን የተመዘገበ የአቴንዳንስ መዝገብ አልተገኘም።", 404);
    for (const r of matches) await remove(env, "attendance", r.id);
    const orderKey = getAttColOrderKey(scope.department, scope.classId, actor.id, scope.isAdmin);
    const allOrders = await loadAttColOrders();
    if (Array.isArray(allOrders[orderKey])) {
      await saveAttColOrder(orderKey, allOrders[orderKey].filter((d) => d !== targetDate));
    }
    await recordAuditLog(env, actor, "ATTENDANCE_DATE_DELETE", "attendance", `${scope.department}:${scope.classId}:${targetDate}`, `Deleted ${matches.length} attendance records for ${targetDate}`);
    return json({ ok: true, date: targetDate, grade: scope.grade, class_id: scope.classId, department: scope.department, deletedCount: matches.length });
  }

  if (path === "/api/attendance/bulk" && method === "POST") {
    const scope = resolveAttScope(body);
    if (scope.error) return err(scope.error, scope.status);
    const hasEntries = Array.isArray(body.entries) && body.entries.length > 0;
    const hasOrder = Array.isArray(body.columnOrder);
    if (!hasEntries && !hasOrder) {
      return err("እባክዎ የተማሪዎችን አቴንዳንስ ወይም የቀን ቅደም ተከተል ያስገቡ።", 400);
    }
    const [users, existingAtt] = hasEntries
      ? await Promise.all([all(env, "users"), all(env, "attendance")])
      : [[], []];
    const dedup = new Map();
    if (hasEntries) {
      if (body.entries.length > 5000) {
        return err("በአንድ ጊዜ ከ5000 በላይ መዝገቦችን ማስቀመጥ አይቻልም።", 400);
      }
      for (const item of body.entries) {
        const targetDate = String(item.date || body.date || "").trim();
        if (!isValidIsoAttDate(targetDate)) return err("እባክዎ ትክክለኛ ቀን (YYYY-MM-DD) ያስገቡ።", 400);
        const s = users.find((u) => Number(u.id) === Number(item.studentId) && u.role === "student");
        if (!s || getUserClassId(s) !== scope.classId) return err("ከተመደቡበት ክፍል ውጪ አቴንዳንስ መመዝገብ አይችሉም።", 403);
        const st = String(item.status || "").trim().toLowerCase();
        if (!VALID_ATT_STATUSES.has(st)) return err("የአቴንዳንስ ሁኔታ ትክክል አይደለም።", 400);
        dedup.set(`${s.id}|${targetDate}`, { studentId: s.id, date: targetDate, status: st, note: String(item.note || "").trim().slice(0, 250) });
      }
    }
    const orderKey = getAttColOrderKey(scope.department, scope.classId, actor.id, scope.isAdmin);
    const sanitizedOrder = hasOrder ? sanitizeAttDateOrder(body.columnOrder) : null;
    if (sanitizedOrder) {
      const seenDates = new Set(sanitizedOrder);
      for (const entry of dedup.values()) {
        if (!seenDates.has(entry.date) && sanitizedOrder.length < 400) {
          sanitizedOrder.push(entry.date);
          seenDates.add(entry.date);
        }
      }
    }
    const prevOrders = await loadAttColOrders();
    const prevOrder = prevOrders[orderKey];
    const stamp = now();
    const appliedWrites = [];
    try {
      for (const entry of dedup.values()) {
        const old = existingAtt.find((x) => Number(x.studentId) === Number(entry.studentId) && String(x.date) === entry.date && getRecordDepartment(x, users) === scope.department && getRecordClassId(x) === scope.classId && (scope.isAdmin || getRecordOwnerId(x) === Number(actor.id)));
        const ownerId = old ? getRecordOwnerId(old) : actor.id;
        const id = old?.id || (await nextId(env, "attendance"));
        const row = {
          ...(old || {}),
          id,
          studentId: entry.studentId,
          grade: scope.grade,
          class_id: scope.classId,
          department: scope.department,
          date: entry.date,
          status: entry.status,
          note: entry.note,
          recordedBy: ownerId,
          created_by: ownerId,
          createdAt: old?.createdAt || stamp,
          ...(old ? { updatedAt: stamp } : {})
        };
        await put(env, "attendance", row);
        appliedWrites.push({ id, prev: old || null });
      }
      if (sanitizedOrder !== null) {
        await saveAttColOrder(orderKey, sanitizedOrder);
      }
    } catch (writeErr) {
      for (let i = appliedWrites.length - 1; i >= 0; i--) {
        const w = appliedWrites[i];
        try {
          if (w.prev) await put(env, "attendance", w.prev);
          else await remove(env, "attendance", w.id);
        } catch {}
      }
      try {
        if (prevOrder !== undefined) await saveAttColOrder(orderKey, prevOrder);
      } catch {}
      throw writeErr;
    }
    const saved = appliedWrites.length;
    const finalOrder = sanitizedOrder !== null ? sanitizedOrder : (prevOrder || []);
    await recordAuditLog(env, actor, "ATTENDANCE_BATCH_SAVE", "attendance", `${scope.department}:${scope.classId}:${saved}_cells`, `Atomic batch saved ${saved} attendance cells${sanitizedOrder !== null ? ` and ${finalOrder.length} ordered date columns` : ""}`);
    return json({ ok: true, saved, key: orderKey, columnOrder: finalOrder });
  }

  if (path === "/api/attendance/column-order" && method === "PUT") {
    const scope = resolveAttScope(body);
    if (scope.error) return err(scope.error, scope.status);
    if (!Array.isArray(body.dates)) return err("እባክዎ ትክክለኛ የቀናት ዝርዝር ያስገቡ።", 400);
    const dates = sanitizeAttDateOrder(body.dates);
    const orderKey = getAttColOrderKey(scope.department, scope.classId, actor.id, scope.isAdmin);
    await saveAttColOrder(orderKey, dates);
    return json({ ok: true, key: orderKey, department: scope.department, class_id: scope.classId, dates });
  }

  // Reports
  if (path === "/api/reports" && method === "GET") {
    await purgeExpiredTable(env, "reports");
    await syncDeletedDriveRecords(env, ["reports"]);
    const deptFilter = parseRecordDepartment(url.searchParams.get("department"));
    const users = await all(env, "users");
    let rows = (await all(env, "reports")).map((r) => ({ ...r, submitterName: users.find((u) => u.id === r.submittedBy)?.fullName || "" }));
    if (ADMIN_STAFF_ROLES.includes(actor.role)) {
      if (deptFilter) rows = rows.filter((x) => parseRecordDepartment(x.department) === deptFilter);
    } else if (actor.role === "dept_head" && actor.department) rows = rows.filter((x) => x.department === actor.department);
    else rows = [];
    rows.sort(sortNewest);
    return json({ reports: rows.map((r) => publicFileRecord(r, "report")) });
  }
  if (path === "/api/reports" && method === "POST") {
    if (actor.role !== "dept_head" || !actor.department) return err("ሪፖርት ማቅረብ የሚችሉት የክፍል ተመዳቢ ሀላፊዎች ብቻ ናቸው።", 403);
    if (!body.title || !body.content) return err("እባክዎ የሪፖርቱን ርዕስና የፅሁፍ ዝርዝር ያስገቡ።");
    let pdfName = null, reportUpload = null;
    if (body.uploadId || body.googleDriveFileId) {
      reportUpload = await createStoredFile(env, { ...body }, actor);
      if (!reportUpload) return err("የሪፖርት ማያያዣ ፋይሉን መመዝገብ አልተቻለም።");
      pdfName = reportUpload.fileName;
    }
    const id = await nextId(env, "reports");
    const tgPartsRep = reportUpload?.telegramParts || [];
    const primaryTgRep = reportUpload?.telegramFileId || tgPartsRep.find((p) => p?.telegramFileId)?.telegramFileId || null;
    const isPermanentRep = Boolean(
      !reportUpload ||
      reportUpload.retentionPolicy === "UNTIL_UPLOADER_DELETED" ||
      reportUpload.providerId === "TELEDRIVE" ||
      reportUpload.storageMode === "teledrive" ||
      reportUpload.storageMode === "telecloud" ||
      reportUpload.storageMode === "both_redundant" ||
      reportUpload.storageMode === "telegram_perm" ||
      reportUpload.telecloudObjectKey ||
      reportUpload.teledriveFileId
    );
    const r = {
      id, department: actor.department, submittedBy: actor.id, title: String(body.title).trim(), content: String(body.content).trim(),
      pdfUrl: null, pdfName, resourceType: reportUpload?.resourceType || (pdfName ? "pdf" : null),
      fileSize: reportUpload?.fileSize ?? null, mimeType: reportUpload?.mimeType || null,
      storageChunks: reportUpload?.storageChunks || null, driveId: reportUpload?.driveId || "D1",
      providerId: reportUpload?.providerId || "DRIVE",
      providerEdition: reportUpload?.providerEdition || null,
      retentionPolicy: isPermanentRep ? "UNTIL_UPLOADER_DELETED" : "TEMP_21_DAYS",
      googleDriveFileIds: reportUpload?.storageChunks?.map((c) => c.googleDriveFileId || null) || [],
      telegramFileId: primaryTgRep,
      telegramMessageId: reportUpload?.telegramMessageId ?? null,
      telegramBackedUpAt: reportUpload?.telegramBackedUpAt ?? (primaryTgRep ? now() : null),
      telegramFileIds: tgPartsRep.map((p) => p.telegramFileId || null), telegramParts: tgPartsRep,
      telegramPermanent: (tgPartsRep.length > 0 && tgPartsRep.every((p) => Boolean(p?.telegramFileId))) || Boolean(primaryTgRep),
      telecloudBucket: reportUpload?.telecloudBucket ?? null,
      telecloudObjectKey: reportUpload?.telecloudObjectKey ?? null,
      telecloudEtag: reportUpload?.telecloudEtag ?? null,
      telecloudSizeBytes: reportUpload?.telecloudSizeBytes != null ? Number(reportUpload.telecloudSizeBytes) : null,
      teledriveFileId: reportUpload?.teledriveFileId ?? null,
      remoteChannelId: reportUpload?.remoteChannelId ?? null,
      remoteMsgId: reportUpload?.remoteMsgId ?? null,
      previewMsgId: reportUpload?.previewMsgId ?? null,
      sha256Hash: reportUpload?.sha256Hash ?? null,
      backupStatus: reportUpload ? (reportUpload.backupStatus || computeBackupStatus({ ...reportUpload, telegramFileId: primaryTgRep })) : "pending",
      uploadId: reportUpload?.uploadId || null, storageMode: reportUpload?.storageMode || "gdrive_perm", status: "pending", createdAt: now(), expiresAt: isPermanentRep ? null : Date.now() + FILE_TTL_MS
    };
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
    if (isTeleDriveOwnedRecord(r)) {
      if (Number(r.submittedBy ?? r.uploadedBy) !== Number(actor.id)) {
        return err("ይህ TeleDrive ፋይል እስኪሰረዝ ድረስ የሚቆይ ሲሆን መሰረዝ የሚችለው የጫነው ተጠቃሚ ብቻ ነው።", 403);
      }
      await deleteTeleDriveRemoteObject(env, r).catch(() => {});
    } else if (!["admin", "head", "deputy"].includes(actor.role) && !(actor.role === "dept_head" && r.submittedBy === actor.id)) {
      return err("ፈቃድ የለዎትም።", 403);
    }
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
    const isTargetDept = Boolean(actor.department && actor.department === d.targetDepartment && (d.targetScope === "dept_members" || actor.role === "dept_head"));
    if (!ADMIN_STAFF_ROLES.includes(actor.role) && !isTargetDept) {
      return err("ይህን ትዕዛዝ ለማረጋገጥ ፈቃድ የለዎትም።", 403);
    }
    d.status = "acknowledged"; await put(env, "directives", d);
    return json({ ok: true });
  }

  // Dept Materials
  if ((path === "/api/dept-materials" || path === "/api/materials") && method === "GET") {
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
  if ((path === "/api/dept-materials" || path === "/api/materials") && method === "POST") {
    const targetDept = String(body.department || body.deptId || actor.department || "").trim();
    if ((actor.role !== "dept_head" && !["admin", "head", "deputy"].includes(actor.role)) || !targetDept) return err("ለክፍል አባላት ፋይል መስጠት የሚችሉት የክፍሉ ተመዳቢ ሀላፊዎች ብቻ ናቸው።", 403);
    if (!body.title || !body.uploadId) return err("እባክዎ ርዕስና ፋይል ያስገቡ።");
    const f = await createStoredFile(env, body, actor);
    if (!f || !f.resourceType) return err("የማይታወቅ የፋይል አይነት ነው።");
    const perms = await getDeptPermission(env, targetDept);
    const cat = filePermissionCategory(f.fileName);
    const allowed = cat === "pdf" ? perms.allowPdf : cat === "excel" ? perms.allowExcel : cat === "ppt" ? perms.allowPpt : cat === "audio" ? perms.allowAudio : cat === "video" ? perms.allowVideo : perms.allowDoc;
    if (!allowed) return err(`ለዚህ ክፍል (${cat}) አይነት ፋይል መጫን አልተፈቀደም።`, 403);

    const groupId = body.groupId ? String(body.groupId).trim().slice(0, 80) : null;
    const partIndex = body.partIndex != null && body.partIndex !== "" ? Number(body.partIndex) : null;
    const partLabel = body.partLabel ? String(body.partLabel).trim().slice(0, 127) : null;
    const partFilename = body.partFilename ? preserveFileName(body.partFilename) : (groupId ? f.fileName : null);
    const tgParts = Array.isArray(f.telegramParts) ? f.telegramParts : [];
    const primaryTgMat = f.telegramFileId || tgParts.find((p) => p?.telegramFileId)?.telegramFileId || null;
    const id = await nextId(env, "materials");
    const isPermanentMat = Boolean(
      f.retentionPolicy === "UNTIL_UPLOADER_DELETED" ||
      f.providerId === "TELEDRIVE" ||
      f.storageMode === "teledrive" ||
      f.storageMode === "telecloud" ||
      f.storageMode === "both_redundant" ||
      f.storageMode === "telegram_perm" ||
      f.telecloudObjectKey ||
      f.teledriveFileId
    );
    const m = {
      id, department: targetDept, title: String(body.title).trim(), description: String(body.description || "").trim(),
      fileType: f.resourceType, fileUrl: "", fileName: f.fileName, storageChunks: f.storageChunks, uploadId: f.uploadId,
      driveId: f.driveId || "D1", storageMode: f.storageMode || "dual",
      providerId: f.providerId || "DRIVE",
      providerEdition: f.providerEdition || null,
      retentionPolicy: isPermanentMat ? "UNTIL_UPLOADER_DELETED" : "TEMP_21_DAYS",
      googleDriveFileIds: f.storageChunks.map((c) => c.googleDriveFileId || null),
      telegramFileId: primaryTgMat,
      telegramMessageId: f.telegramMessageId ?? null,
      telegramBackedUpAt: f.telegramBackedUpAt ?? (primaryTgMat ? now() : null),
      telegramFileIds: tgParts.length ? tgParts.map((p) => p.telegramFileId || null) : (primaryTgMat ? [primaryTgMat] : []),
      telegramParts: tgParts, telegramPermanent: (tgParts.length > 0 && tgParts.every((p) => Boolean(p?.telegramFileId))) || Boolean(primaryTgMat),
      telecloudBucket: f.telecloudBucket ?? null,
      telecloudObjectKey: f.telecloudObjectKey ?? null,
      telecloudEtag: f.telecloudEtag ?? null,
      telecloudSizeBytes: f.telecloudSizeBytes != null ? Number(f.telecloudSizeBytes) : null,
      teledriveFileId: f.teledriveFileId ?? null,
      remoteChannelId: f.remoteChannelId ?? null,
      remoteMsgId: f.remoteMsgId ?? null,
      previewMsgId: f.previewMsgId ?? null,
      sha256Hash: f.sha256Hash ?? null,
      backupStatus: f.backupStatus || computeBackupStatus({ ...f, telegramFileId: primaryTgMat }),
      uploadedBy: actor.id, groupId, partIndex, partLabel, partFilename, createdAt: now(), expiresAt: isPermanentMat ? null : Date.now() + FILE_TTL_MS
    };
    await put(env, "materials", m);
    return json({ material: { ...publicFileRecord(m, "material"), uploaderName: actor.fullName } }, 201);
  }
  if ((path === "/api/materials/batch" || path === "/api/dept-materials/batch" || path === "/api/departments/materials/batch") && method === "POST") {
    const targetDept = String(body.department || body.deptId || actor.department || "").trim();
    if ((actor.role !== "dept_head" && !["admin", "head", "deputy"].includes(actor.role)) || !targetDept) {
      return err("ለክፍል አባላት ፋይል መስጠት የሚችሉት የክፍሉ ተመዳቢ ሀላፊዎች ብቻ ናቸው።", 403);
    }
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length) return err("ቢያንስ አንድ ፋይል በBatch ውስጥ መካተት አለበት።", 400);
    const batchTitle = String(body.title || "").trim();
    const sharedDesc = String(body.description || "").trim();
    const groupId = body.groupId ? String(body.groupId).trim().slice(0, 80) : (items.length > 1 ? `batch_${crypto.randomUUID().slice(0, 12)}` : null);
    const perms = await getDeptPermission(env, targetDept);

    let cumulativeBytes = 0;
    const preparedRows = [];
    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx] || {};
      let storedFile = null;
      if (it.uploadId) storedFile = await createStoredFile(env, it, actor);
      if (!storedFile && (it.teledriveFileId || it.remoteMsgId)) {
        const fname = preserveFileName(it.originalFileName || it.fileName || `file_${idx + 1}`);
        const mime = String(it.mimeType || mimeFor(fname));
        const fsize = Number(it.fileSize || 0);
        const remoteChannelId = String(it.remoteChannelId || "me").trim() || "me";
        const remoteMsgId = it.remoteMsgId != null ? Number(it.remoteMsgId) : null;
        const previewMsgId = it.previewMsgId != null ? Number(it.previewMsgId) : null;
        const teledriveFileId = String(it.teledriveFileId || `mtproto:${remoteChannelId}:${remoteMsgId}`).trim();
        storedFile = {
          fileUrl: "", fileName: fname, fileSize: fsize, mimeType: mime,
          resourceType: resourceType(fname, mime, it.fileType || it.resourceType),
          storageChunks: [{ chunkIndex: 0, byteLength: fsize, driveId: "TELEDRIVE", teledriveFileId }],
          telegramParts: [], telegramFileId: null, telegramMessageId: null, telegramBackedUpAt: null,
          telecloudBucket: null, telecloudObjectKey: null, telecloudEtag: null, telecloudSizeBytes: null,
          teledriveFileId, providerId: "TELEDRIVE", providerEdition: it.providerEdition || "senapati484",
          retentionPolicy: "UNTIL_UPLOADER_DELETED", remoteChannelId, remoteMsgId, previewMsgId,
          sha256Hash: it.sha256Hash ? String(it.sha256Hash).trim().toLowerCase().slice(0, 64) : null,
          backupStatus: "teledrive_backed_up", uploadId: it.uploadId || null, driveId: "TELEDRIVE", storageMode: "teledrive"
        };
      }
      if (!storedFile || !storedFile.fileName) {
        return err(`በረድፍ #${idx + 1} ላይ ያለው ፋይል በትክክል አልተጠናቀቀም።`, 400);
      }
      const fSize = Number(it.fileSize || storedFile.fileSize || storedFile.storageChunks?.reduce((s, c) => s + Number(c?.byteLength || 0), 0) || 1);
      const val = validateUpload(storedFile.fileName, storedFile.mimeType || mimeFor(storedFile.fileName), fSize, { allowLargeTeledrive: true });
      if (val.error) return err(val.error, val.status || 413);
      const cat = filePermissionCategory(storedFile.fileName, storedFile.mimeType || "");
      const allowed = cat === "pdf" ? perms.allowPdf : cat === "excel" ? perms.allowExcel : cat === "ppt" ? perms.allowPpt : cat === "audio" ? perms.allowAudio : cat === "video" ? perms.allowVideo : perms.allowDoc;
      if (!allowed) return err(`ለዚህ ክፍል (${cat}) አይነት ፋይል መጫን አልተፈቀደም።`, 403);
      cumulativeBytes += fSize;
      if (cumulativeBytes > BATCH_MAX_BYTES) {
        return err("የተመረጡት ፋይሎች ድምር ከ 2 GB (2,000 MiB) Batch ገደብ በላይ ነው።", 413);
      }

      const id = await nextId(env, "materials");
      const tgParts = Array.isArray(storedFile.telegramParts) ? storedFile.telegramParts : [];
      const primaryTgMat = storedFile.telegramFileId || tgParts.find((p) => p?.telegramFileId)?.telegramFileId || null;
      const hasTeleDrive = storedFile.providerId === "TELEDRIVE" || storedFile.storageMode === "teledrive" || Boolean(storedFile.teledriveFileId);
      const hasDriveIds = Array.isArray(storedFile.storageChunks) && storedFile.storageChunks.some((c) => Boolean(c?.googleDriveFileId));
      const inferredProviderId = hasTeleDrive
        ? "TELEDRIVE"
        : storedFile.providerId ||
          (storedFile.telecloudObjectKey
            ? "TELECLOUD"
            : hasDriveIds
            ? "DRIVE"
            : primaryTgMat
            ? "TELEGRAM_BOT"
            : "PORTAL_KV");
      const inferredStorageMode =
        storedFile.storageMode ||
        (inferredProviderId === "TELEDRIVE"
          ? "teledrive"
          : inferredProviderId === "TELECLOUD"
          ? "telecloud"
          : inferredProviderId === "DRIVE"
          ? "drive_temp"
          : inferredProviderId === "TELEGRAM_BOT"
          ? "telegram_perm"
          : "portal_kv");
      const isPerm = Boolean(storedFile.retentionPolicy === "UNTIL_UPLOADER_DELETED" || hasTeleDrive || storedFile.telecloudObjectKey || inferredStorageMode === "telegram_perm" || inferredStorageMode === "both_redundant");
      const itemTitle = String(it.title || (batchTitle ? (items.length > 1 ? `${batchTitle} — ${storedFile.fileName}` : batchTitle) : storedFile.fileName)).trim();
      preparedRows.push({
        id,
        department: targetDept,
        title: itemTitle,
        description: String(it.description || sharedDesc || "").trim(),
        fileType: storedFile.resourceType,
        fileUrl: "",
        fileName: storedFile.fileName,
        fileSize: fSize,
        storageChunks: storedFile.storageChunks,
        uploadId: storedFile.uploadId,
        driveId: storedFile.driveId || inferredProviderId,
        storageMode: inferredStorageMode,
        providerId: inferredProviderId,
        providerEdition: storedFile.providerEdition ?? (hasTeleDrive ? "senapati484" : null),
        retentionPolicy: isPerm ? "UNTIL_UPLOADER_DELETED" : "TEMP_21_DAYS",
        googleDriveFileIds: storedFile.storageChunks.map((c) => c.googleDriveFileId || null),
        telegramFileId: primaryTgMat,
        telegramMessageId: storedFile.telegramMessageId ?? null,
        telegramBackedUpAt: storedFile.telegramBackedUpAt ?? (primaryTgMat ? now() : null),
        telegramFileIds: tgParts.length ? tgParts.map((p) => p.telegramFileId || null) : (primaryTgMat ? [primaryTgMat] : []),
        telegramParts: tgParts,
        telegramPermanent: (tgParts.length > 0 && tgParts.every((p) => Boolean(p?.telegramFileId))) || Boolean(primaryTgMat),
        telecloudBucket: storedFile.telecloudBucket ?? null,
        telecloudObjectKey: storedFile.telecloudObjectKey ?? null,
        telecloudEtag: storedFile.telecloudEtag ?? null,
        telecloudSizeBytes: storedFile.telecloudSizeBytes != null ? Number(storedFile.telecloudSizeBytes) : null,
        teledriveFileId: storedFile.teledriveFileId ?? null,
        remoteChannelId: storedFile.remoteChannelId ?? null,
        remoteMsgId: storedFile.remoteMsgId ?? null,
        previewMsgId: storedFile.previewMsgId ?? null,
        sha256Hash: storedFile.sha256Hash ?? null,
        backupStatus: storedFile.backupStatus || computeBackupStatus({ ...storedFile, telegramFileId: primaryTgMat }),
        uploadedBy: actor.id,
        groupId,
        partIndex: groupId ? idx : null,
        partLabel: it.partLabel ? String(it.partLabel).trim().slice(0, 127) : (groupId ? `Part ${idx + 1}` : null),
        partFilename: groupId ? storedFile.fileName : null,
        createdAt: now(),
        expiresAt: isPerm ? null : Date.now() + FILE_TTL_MS
      });
    }

    if (hasTiDbConfig(env)) {
      const cfg = CORE_TABLES.materials;
      const catalog = getCatalogShardConfig(env);
      const targetShard = parseTiDbShards(env).length > 1 ? await selectActiveShardForInsert(env) : catalog;
      const singlePh = "(" + cfg.columns.map(() => "?").join(",") + ")";
      const allPh = preparedRows.map(() => singlePh).join(",");
      const flatParams = [];
      for (const m of preparedRows) flatParams.push(...cfg.values(m));
      const updates = cfg.columns.slice(1).map((c) => c + "=VALUES(" + c + ")").join(",");
      await execShardSql(targetShard, "INSERT INTO " + cfg.table + " (" + cfg.columns.join(",") + ") VALUES " + allPh + " ON DUPLICATE KEY UPDATE " + updates, flatParams);
      const locPh = preparedRows.map(() => "(?,?,?)").join(",");
      const locParams = [];
      for (const m of preparedRows) locParams.push("materials", String(m.id), targetShard.shardId);
      await sql(env, "INSERT INTO senbet_entity_locator (entity_type,entity_id,shard_id) VALUES " + locPh + " ON DUPLICATE KEY UPDATE shard_id=VALUES(shard_id)", locParams).catch(() => {});
      const partPh = preparedRows.map(() => "(?,?,?,?,?,?,?,?,?,?,?,?,?)").join(",");
      const partParams = [];
      for (const m of preparedRows) {
        partParams.push("material", String(m.id), Number(m.partIndex ?? 0), m.partLabel || m.title, m.fileName, Number(m.fileSize || 0), m.providerId || "PORTAL_KV", JSON.stringify({ teledriveFileId: m.teledriveFileId, remoteChannelId: m.remoteChannelId, remoteMsgId: m.remoteMsgId, previewMsgId: m.previewMsgId, sha256Hash: m.sha256Hash }), m.driveId || m.providerId || "PORTAL_KV", m.teledriveFileId || null, m.storageMode || "portal_kv", sqlDateTime(m.createdAt), null);
      }
      await sql(env, "INSERT INTO senbet_material_parts (parent_kind,parent_id,part_index,part_label,part_filename,byte_length,provider_id,part_ref_json,drive_id,telegram_file_id,storage_mode,created_at,range_unit) VALUES " + partPh + " ON DUPLICATE KEY UPDATE part_ref_json=VALUES(part_ref_json), provider_id=VALUES(provider_id)", partParams).catch(() => {});
    } else {
      for (const m of preparedRows) {
        await put(env, "materials", m);
      }
    }

    return json({
      ok: true,
      groupId,
      materials: preparedRows.map((m) => ({ ...publicFileRecord(m, "material"), uploaderName: actor.fullName }))
    }, 201);
  }
  if (idMatch && ["materials", "dept-materials", "departments/materials"].includes(idMatch[1]) && method === "DELETE") {
    const id = Number(idMatch[2]), m = await get(env, "materials", id);
    if (!m) return err("ፋይሉ አልተገኘም።", 404);
    if (isTeleDriveOwnedRecord(m)) {
      if (Number(m.uploadedBy) !== Number(actor.id)) {
        return err("ይህ TeleDrive ፋይል እስኪሰረዝ ድረስ የሚቆይ ሲሆን መሰረዝ የሚችለው የጫነው ተጠቃሚ ብቻ ነው።", 403);
      }
      await deleteTeleDriveRemoteObject(env, m).catch(() => {});
    } else if (!["admin", "head", "deputy"].includes(actor.role) && m.uploadedBy !== actor.id) {
      return err("ፈቃድ የለዎትም።", 403);
    }
    try { await trashGoogleDriveFile(env, m); } catch {}
    await remove(env, "materials", id);
    return json({ ok: true });
  }

  // Unified Named-Recipient Messaging & Orders + Role-Split KV Directory Cache
  if (path === "/api/messaging/recipients" && method === "GET") {
    if (actor.status === "PENDING") return err("መለያዎ ገና አልጸደቀም።", 403);
    const [settings, presenceMap] = await Promise.all([
      getSystemSettings(env),
      touchUserPresence(env, actor, false).catch(() => getPresenceMap(env))
    ]);
    const withLastSeen = (u) => ({
      ...u,
      lastSeenAt: presenceMap?.[String(u.id)] || u.lastSeenAt || null
    });
    const q = String(url.searchParams.get("q") || "").trim();
    const scope = String(url.searchParams.get("scope") || "").trim().toLowerCase();

    // Ensure KV directory cache exists on first call (1 build, cached in KV until user approval/role change/03:00 cron)
    let staffJson = await rawKvGet(env, "dir:staff");
    if (!staffJson) {
      await rebuildDirectoryCache(env);
      staffJson = await rawKvGet(env, "dir:staff");
    }

    if (actor.role === "student") {
      // Strictly exclude ALL students from directory responses for student callers.
      // Return only teacher, dept_head, and optionally head/dept_member/accountant per system settings toggles.
      const forStudentRaw = await rawKvGet(env, "dir:staff:for_student");
      const staffAll = parsePayload(staffJson) || [];
      const baseList = parsePayload(forStudentRaw) || staffAll.filter((u) => ["teacher", "dept_head", "head"].includes(u.role));
      const allowedRoles = new Set(["teacher", "dept_head"]);
      if (settings.student_can_message_head) allowedRoles.add("head");
      if (settings.student_can_message_members) {
        allowedRoles.add("dept_member");
        allowedRoles.add("accountant");
        allowedRoles.add("deputy");
        allowedRoles.add("secretary");
      }
      const source = settings.student_can_message_members ? staffAll : baseList;
      let filtered = source.filter((u) => allowedRoles.has(u.role) && String(u.id) !== String(actor.id));
      if (q) {
        const needle = q.toLowerCase();
        filtered = filtered.filter((u) => String(u.fullName || "").toLowerCase().includes(needle));
      }
      return json({
        recipients: filtered.map(withLastSeen),
        restrictedToStaff: true,
        canMessageHead: Boolean(settings.student_can_message_head),
        canMessageMembers: Boolean(settings.student_can_message_members)
      });
    }

    if (q.length >= 2 && hasTiDbConfig(env)) {
      const rows = await sql(
        env,
        "SELECT id, full_name, role, department, assigned_grade, payload FROM senbet_users WHERE full_name LIKE ? LIMIT 30",
        [`%${q}%`]
      ).catch(() => []);
      const activeMatches = [];
      for (const r of rows) {
        const p = parsePayload(r.payload) || {};
        if (p.status === "PENDING" || !isUserActive(p)) continue;
        if (String(r.id) === String(actor.id)) continue;
        activeMatches.push({
          id: String(r.id),
          fullName: r.full_name || p.fullName || "",
          role: r.role || p.role || "",
          department: r.department || p.department || null,
          assignedGrade: r.assigned_grade ?? p.assignedGrade ?? null,
          lastSeenAt: presenceMap?.[String(r.id)] || p.lastSeenAt || null
        });
      }
      if (activeMatches.length > 0 || scope === "search") {
        return json({ recipients: activeMatches, restrictedToStaff: false });
      }
    }

    const staffList = parsePayload(staffJson) || [];
    const wetani = parsePayload(await rawKvGet(env, "dir:students:wetani")) || [];
    const maekelawi = parsePayload(await rawKvGet(env, "dir:students:maekelawi")) || [];
    const wetat = parsePayload(await rawKvGet(env, "dir:students:wetat")) || [];
    let combined = [...staffList, ...wetani, ...maekelawi, ...wetat].filter((u) => String(u.id) !== String(actor.id));
    if (q) {
      const needle = q.toLowerCase();
      combined = combined.filter((u) => String(u.fullName || "").toLowerCase().includes(needle));
    }
    return json({ recipients: combined.map(withLastSeen), restrictedToStaff: false });
  }

  if (path === "/api/messages/inbox" && method === "GET") {
    if (actor.status === "PENDING") return err("መለያዎ ገና አልጸደቀም።", 403);
    await migrateLegacyMessagingToUnifiedTables(env).catch(() => {});
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") || 50)));
    const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));
    const kindFilter = String(url.searchParams.get("kind") || "").toUpperCase();
    const peek = url.searchParams.get("peek") === "1";
    const result = await fetchUnifiedInbox(env, actor, { limit, offset, kindFilter, peek });
    return json(result);
  }

  if (path === "/api/messages/sent" && method === "GET") {
    if (actor.status === "PENDING") return err("መለያዎ ገና አልጸደቀም።", 403);
    await migrateLegacyMessagingToUnifiedTables(env).catch(() => {});
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") || 50)));
    const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));
    const result = await fetchUnifiedSentMessages(env, actor, { limit, offset });
    return json(result);
  }

  if (path === "/api/messages" && method === "GET") {
    if (actor.status === "PENDING") return err("መለያዎ ገና አልጸደቀም።", 403);
    await migrateLegacyMessagingToUnifiedTables(env).catch(() => {});
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") || 50)));
    const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));
    const result = await fetchUnifiedInbox(env, actor, { limit, offset, peek: url.searchParams.get("peek") === "1" });
    return json(result);
  }

  if (path === "/api/messages" && method === "POST") {
    if (actor.status === "PENDING" || !isUserActive(actor)) {
      return err("ንቁ (ACTIVE) መለያ ያላቸው ተጠቃሚዎች ብቻ መልእክት መላክ ይችላሉ።", 403);
    }
    const settings = await getSystemSettings(env);
    // Per-user rate limiting
    const rateLimit = Math.max(1, Math.min(120, Number(settings.message_rate_limit_per_min || 20)));
    const rlKey = `rl:msg:${actor.id}`;
    const curMinute = Math.floor(Date.now() / 60000);
    const rlRec = parsePayload(await kvGet(env, rlKey));
    if (rlRec && rlRec.minute === curMinute && Number(rlRec.count || 0) >= rateLimit) {
      return err("በደቂቃ ከተፈቀደው የመልእክት መላኪያ ገደብ በላይ ደርሰዋል። እባክዎ ትንሽ ቆይተው ይሞክሩ።", 429);
    }

    const msgKind = String(body.msgKind || "MESSAGE").toUpperCase() === "ORDER" ? "ORDER" : "MESSAGE";
    let targetMode = String(body.targetMode || "").toUpperCase();
    let targetValue = body.targetValue != null ? String(body.targetValue).trim() : null;
    if (!targetMode && body.targetType) {
      const legacyMap = { all: "ALL", division: "DIVISION", grade: "GRADE", department: "DEPARTMENT", teachers: "TEACHERS", direct: "DIRECT_USERS" };
      targetMode = legacyMap[String(body.targetType).toLowerCase()] || "DIRECT_USERS";
    }
    if (!["DIRECT_USERS", "ALL", "DIVISION", "GRADE", "DEPARTMENT", "TEACHERS"].includes(targetMode)) {
      targetMode = Array.isArray(body.recipientIds) && body.recipientIds.length > 0 ? "DIRECT_USERS" : "ALL";
    }

    const title = String(body.title || "").trim();
    const msgBody = String(body.body || "").trim();
    if (!title || !msgBody) return err("እባክዎ የመልእክቱን ርዕስ እና ዝርዝር ይዘት ያስገቡ።", 400);
    if (title.length > 250 || msgBody.length > 20000) return err("የመልእክቱ ርዕስ ወይም ጽሑፍ ከተፈቀደው ርዝመት በላይ ነው።", 400);

    const allUsers = await all(env, "users");
    const activeUsers = allUsers.filter((u) => u.status === "ACTIVE" || (!u.status && u.role !== "student") || (u.status !== "PENDING" && u.status !== "DISABLED"));
    const byId = new Map(activeUsers.map((u) => [String(u.id), u]));

    let resolvedRecipients = [];
    if (targetMode === "DIRECT_USERS") {
      const ids = [...new Set((Array.isArray(body.recipientIds) ? body.recipientIds : []).map((x) => String(x).trim()).filter(Boolean))];
      if (!ids.length) return err("እባክዎ ቢያንስ አንድ ተቀባይ ይምረጡ።", 400);
      if (ids.length > 500) return err("በአንድ ጊዜ ከ500 በላይ ተቀባዮችን መምረጥ አይቻልም።", 400);
      for (const rid of ids) {
        if (rid === String(actor.id)) continue;
        const u = allUsers.find((x) => String(x.id) === rid);
        if (!u) return err("ከተመረጡት ተቀባዮች መካከል ያልተገኘ ተጠቃሚ አለ።", 404);
        if (u.status === "PENDING" || !isUserActive(u)) {
          return err("ንቁ (ACTIVE) ያልሆነ ተጠቃሚ መምረጥ አይቻልም።", 403);
        }
        resolvedRecipients.push(u);
      }
      if (!resolvedRecipients.length) return err("እባክዎ ቢያንስ አንድ ሌላ ተቀባይ ይምረጡ።", 400);
      targetValue = resolvedRecipients.map((u) => u.fullName).slice(0, 3).join("፣ ") + (resolvedRecipients.length > 3 ? ` (+${resolvedRecipients.length - 3})` : "");
    } else {
      if (targetMode === "ALL") {
        resolvedRecipients = activeUsers.filter((u) => String(u.id) !== String(actor.id));
        targetValue = targetValue || "all";
      } else if (targetMode === "TEACHERS") {
        resolvedRecipients = activeUsers.filter((u) => isTeacherRole(u.role) && String(u.id) !== String(actor.id));
        targetValue = targetValue || "teachers";
      } else if (targetMode === "DIVISION") {
        if (!targetValue) return err("ክፍለ-ደረጃ ይምረጡ።", 400);
        resolvedRecipients = activeUsers.filter((u) => u.assignedGrade && division(u.assignedGrade) === targetValue && String(u.id) !== String(actor.id));
      } else if (targetMode === "GRADE") {
        const gNum = Number(targetValue);
        if (!gNum) return err("ክፍል ይምረጡ።", 400);
        resolvedRecipients = activeUsers.filter((u) => Number(u.assignedGrade) === gNum && String(u.id) !== String(actor.id));
      } else if (targetMode === "DEPARTMENT") {
        if (!targetValue) return err("የስራ ክፍል ይምረጡ።", 400);
        resolvedRecipients = activeUsers.filter((u) => u.department === targetValue && String(u.id) !== String(actor.id));
      }
    }

    const rbac = canMessageTarget(actor, resolvedRecipients, settings, msgKind, targetMode);
    if (!rbac.ok) return err(rbac.error, rbac.status || 403);

    // Resolve optional attachment (existing material/resource OR newly uploaded file via uploadId)
    let attachmentMaterialId = body.attachmentMaterialId ? Number(body.attachmentMaterialId) : null;
    let attachmentJson = null;
    if (body.uploadId) {
      const storedAtt = await createStoredFile(env, { ...body, uploadId: String(body.uploadId).trim() }, actor);
      if (storedAtt) {
        attachmentJson = {
          fileName: storedAtt.fileName,
          resourceType: storedAtt.resourceType,
          fileSize: storedAtt.fileSize ?? null,
          mimeType: storedAtt.mimeType || null,
          uploadId: storedAtt.uploadId,
          driveId: storedAtt.driveId,
          storageChunks: storedAtt.storageChunks,
          googleDriveFileIds: storedAtt.storageChunks.map((c) => c.googleDriveFileId || null),
          telegramFileId: storedAtt.telegramFileId,
          telegramMessageId: storedAtt.telegramMessageId,
          telegramBackedUpAt: storedAtt.telegramBackedUpAt,
          telegramParts: storedAtt.telegramParts,
          telegramFileIds: (storedAtt.telegramParts || []).map((p) => p.telegramFileId || null),
          telecloudBucket: storedAtt.telecloudBucket,
          telecloudObjectKey: storedAtt.telecloudObjectKey,
          telecloudEtag: storedAtt.telecloudEtag,
          telecloudSizeBytes: storedAtt.telecloudSizeBytes,
          teledriveFileId: storedAtt.teledriveFileId || null,
          providerId: storedAtt.providerId || null,
          providerEdition: storedAtt.providerEdition || null,
          storageMode: storedAtt.storageMode || null,
          retentionPolicy: storedAtt.retentionPolicy || null,
          remoteChannelId: storedAtt.remoteChannelId || null,
          remoteMsgId: storedAtt.remoteMsgId ?? null,
          previewMsgId: storedAtt.previewMsgId ?? null,
          sha256Hash: storedAtt.sha256Hash || null,
          backupStatus: storedAtt.backupStatus
        };
      }
    } else if (attachmentMaterialId) {
      const mat = (await get(env, "materials", attachmentMaterialId)) || (await get(env, "resources", attachmentMaterialId));
      if (mat) {
        attachmentJson = {
          fileName: mat.fileName,
          resourceType: mat.fileType || mat.resourceType || "doc",
          fileSize: mat.fileSize ?? null,
          mimeType: mat.mimeType || null,
          uploadId: mat.uploadId || null,
          driveId: mat.driveId || "D1",
          storageChunks: mat.storageChunks || [],
          googleDriveFileIds: mat.googleDriveFileIds || [],
          telegramFileId: mat.telegramFileId || null,
          telegramMessageId: mat.telegramMessageId || null,
          telegramBackedUpAt: mat.telegramBackedUpAt || null,
          telegramParts: mat.telegramParts || [],
          telegramFileIds: mat.telegramFileIds || [],
          telecloudBucket: mat.telecloudBucket || null,
          telecloudObjectKey: mat.telecloudObjectKey || null,
          telecloudEtag: mat.telecloudEtag || null,
          telecloudSizeBytes: mat.telecloudSizeBytes ?? null,
          teledriveFileId: mat.teledriveFileId || null,
          providerId: mat.providerId || null,
          providerEdition: mat.providerEdition || null,
          storageMode: mat.storageMode || null,
          retentionPolicy: mat.retentionPolicy || null,
          remoteChannelId: mat.remoteChannelId || null,
          remoteMsgId: mat.remoteMsgId ?? null,
          previewMsgId: mat.previewMsgId ?? null,
          sha256Hash: mat.sha256Hash || null,
          backupStatus: mat.backupStatus || computeBackupStatus(mat)
        };
      }
    }

    const messageId = "msg_" + crypto.randomUUID().replace(/-/g, "").slice(0, 18);
    const createdAt = now();
    let shardId = "org01_s1";

    if (hasTiDbConfig(env)) {
      const activeShard = await selectActiveShardForInsert(env);
      const catalogShard = getCatalogShardConfig(env);
      shardId = activeShard.shardId;
      await execShardSql(
        activeShard,
        "INSERT INTO messages (id, shard_id, msg_kind, target_mode, target_value, sender_id, sender_role, title, body, attachment_material_id, attachment_json, sender_deleted_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)",
        [messageId, shardId, msgKind, targetMode, targetValue, String(actor.id), actor.role, title, msgBody, attachmentMaterialId, attachmentJson ? JSON.stringify(attachmentJson) : null, createdAt]
      );

      if (resolvedRecipients.length > 0) {
        const recipValues = [];
        const recipParams = [];
        const idxValues = [];
        const idxParams = [];
        for (const r of resolvedRecipients) {
          recipValues.push("(?, ?, ?, ?, 'UNREAD', NULL, NULL, NULL, ?)");
          recipParams.push("mr_" + crypto.randomUUID().replace(/-/g, "").slice(0, 18), messageId, String(r.id), String(r.role), createdAt);
          idxValues.push("(?, ?, ?, ?, ?, ?, ?, 1, NULL, ?)");
          idxParams.push(String(r.id), messageId, shardId, msgKind, targetMode, targetValue, String(actor.id), createdAt);
        }
        await execShardSql(
          activeShard,
          `INSERT INTO message_recipients (id, message_id, recipient_id, recipient_role_snapshot, delivery_status, read_at, acknowledged_at, recipient_deleted_at, created_at) VALUES ${recipValues.join(",")}`,
          recipParams
        );
        await execShardSql(
          catalogShard,
          `INSERT INTO recipient_inbox_index (recipient_id, message_id, message_shard_id, msg_kind, target_mode, target_value, sender_id, is_unread, recipient_deleted_at, created_at) VALUES ${idxValues.join(",")} ON DUPLICATE KEY UPDATE is_unread=VALUES(is_unread)`,
          idxParams
        );
      }
      await sql(env, "INSERT INTO senbet_entity_locator (entity_type, entity_id, shard_id) VALUES ('message', ?, ?) ON DUPLICATE KEY UPDATE shard_id=VALUES(shard_id)", [messageId, shardId]).catch(() => {});
    } else {
      const kvMsg = {
        id: messageId,
        shardId,
        msgKind,
        targetMode,
        targetValue,
        senderId: String(actor.id),
        senderRole: actor.role,
        title,
        body: msgBody,
        attachmentMaterialId,
        attachment: attachmentJson,
        senderDeletedAt: null,
        createdAt,
        recipients: resolvedRecipients.map((r) => ({
          recipientId: String(r.id),
          recipientName: r.fullName,
          recipientRoleSnapshot: r.role,
          deliveryStatus: "UNREAD",
          readAt: null,
          acknowledgedAt: null,
          recipientDeletedAt: null
        }))
      };
      await kvPut(env, `umsg:${messageId}`, JSON.stringify(kvMsg));
      const idxList = parsePayload(await kvGet(env, "meta:umsg_ids")) || [];
      idxList.unshift(messageId);
      await kvPut(env, "meta:umsg_ids", JSON.stringify(idxList.slice(0, 2000)));
    }

    await kvPut(env, rlKey, JSON.stringify({ minute: curMinute, count: (rlRec && rlRec.minute === curMinute ? Number(rlRec.count || 0) : 0) + 1 }), { expirationTtl: 120 }).catch(() => {});

    if (msgKind === "ORDER") {
      await recordAuditLog(env, actor, "ORDER_SEND", "message", messageId, `${title} -> ${resolvedRecipients.length} recipients (${targetMode})`, traceId);
    }

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(sendTelegramBridgeNotification(env, `${msgKind === "ORDER" ? "አዲስ ትእዛዝ" : "አዲስ መልእክት"} (${targetValue || resolvedRecipients.length}): ${title}`).catch(() => {}));
    }

    return json({
      message: {
        id: messageId,
        shardId,
        msgKind,
        targetMode,
        targetValue,
        senderId: String(actor.id),
        senderName: actor.fullName,
        senderRole: actor.role,
        senderDepartment: actor.department || null,
        title,
        body: msgBody,
        attachmentMaterialId,
        attachment: formatMessageAttachmentSummary(messageId, attachmentJson),
        recipientCount: resolvedRecipients.length,
        createdAt
      }
    }, 201);
  }

  const msgAckMatch = path.match(/^\/api\/messages\/([A-Za-z0-9_-]+)\/ack$/);
  if (msgAckMatch && method === "PATCH") {
    if (actor.status === "PENDING") return err("ፈቃድ የለዎትም።", 403);
    const msgId = msgAckMatch[1];
    const action = String(body.action || "ACKNOWLEDGED").toUpperCase() === "READ" ? "READ" : "ACKNOWLEDGED";
    const ts = now();

    if (hasTiDbConfig(env)) {
      const loc = await locateEntityShardRecord(env, "message", msgId);
      const shard = loc.shard;
      const recipRows = await execShardSql(shard, "SELECT r.delivery_status, r.read_at, r.acknowledged_at, m.msg_kind, m.title FROM message_recipients r INNER JOIN messages m ON m.id = r.message_id WHERE r.message_id = ? AND r.recipient_id = ? AND r.recipient_deleted_at IS NULL LIMIT 1", [msgId, String(actor.id)]);
      if (!recipRows[0]) {
        return err("የዚህ መልእክት ተቀባይ ስላልሆኑ ሁኔታውን መቀየር አይችሉም።", 403);
      }
      const nextStatus = action === "READ" && recipRows[0].delivery_status === "ACKNOWLEDGED" ? "ACKNOWLEDGED" : action;
      const readAtVal = recipRows[0].read_at ? sqlDateTime(recipRows[0].read_at) : ts;
      const ackAtVal = recipRows[0].acknowledged_at ? sqlDateTime(recipRows[0].acknowledged_at) : (nextStatus === "ACKNOWLEDGED" ? ts : null);
      await execShardSql(
        shard,
        "UPDATE message_recipients SET delivery_status = ?, read_at = COALESCE(read_at, ?), acknowledged_at = CASE WHEN ? = 'ACKNOWLEDGED' THEN COALESCE(acknowledged_at, ?) ELSE acknowledged_at END WHERE message_id = ? AND recipient_id = ? AND recipient_deleted_at IS NULL",
        [nextStatus, readAtVal, nextStatus, ts, msgId, String(actor.id)]
      );
      await sql(env, "UPDATE recipient_inbox_index SET is_unread = 0 WHERE recipient_id = ? AND message_id = ?", [String(actor.id), msgId]).catch(() => {});
      if (String(recipRows[0].msg_kind) === "ORDER" && nextStatus === "ACKNOWLEDGED") {
        await recordAuditLog(env, actor, "ORDER_ACKNOWLEDGE", "message", msgId, `Acknowledged order: ${recipRows[0].title || msgId}`, traceId);
      }
      return json({ ok: true, messageId: msgId, deliveryStatus: nextStatus, readAt: readAtVal, acknowledgedAt: ackAtVal });
    }

    const kvMsg = parsePayload(await kvGet(env, `umsg:${msgId}`));
    if (!kvMsg) return err("መልእክቱ አልተገኘም።", 404);
    const rec = (kvMsg.recipients || []).find((r) => String(r.recipientId) === String(actor.id) && !r.recipientDeletedAt);
    if (!rec) return err("የዚህ መልእክት ተቀባይ ስላልሆኑ ሁኔታውን መቀየር አይችሉም።", 403);
    const nextStatus = action === "READ" && rec.deliveryStatus === "ACKNOWLEDGED" ? "ACKNOWLEDGED" : action;
    rec.deliveryStatus = nextStatus;
    if (!rec.readAt) rec.readAt = ts;
    if (nextStatus === "ACKNOWLEDGED" && !rec.acknowledgedAt) rec.acknowledgedAt = ts;
    await kvPut(env, `umsg:${msgId}`, JSON.stringify(kvMsg));
    if (kvMsg.msgKind === "ORDER" && nextStatus === "ACKNOWLEDGED") {
      await recordAuditLog(env, actor, "ORDER_ACKNOWLEDGE", "message", msgId, `Acknowledged order: ${kvMsg.title}`, traceId);
    }
    return json({ ok: true, messageId: msgId, deliveryStatus: nextStatus, readAt: rec.readAt, acknowledgedAt: rec.acknowledgedAt || null });
  }

  const msgDelMatch = path.match(/^\/api\/messages\/([A-Za-z0-9_-]+)$/);
  if (msgDelMatch && method === "DELETE") {
    if (actor.status === "PENDING") return err("ፈቃድ የለዎትም።", 403);
    const msgId = msgDelMatch[1];
    const ts = now();

    if (hasTiDbConfig(env)) {
      const loc = await locateEntityShardRecord(env, "message", msgId);
      const shard = loc.shard;
      const msgRows = await execShardSql(shard, "SELECT id, sender_id FROM messages WHERE id = ? LIMIT 1", [msgId]);
      if (!msgRows[0]) return err("መልእክቱ አልተገኘም።", 404);
      let updated = false;
      if (String(msgRows[0].sender_id) === String(actor.id)) {
        await execShardSql(shard, "UPDATE messages SET sender_deleted_at = COALESCE(sender_deleted_at, ?) WHERE id = ? AND sender_id = ?", [ts, msgId, String(actor.id)]);
        updated = true;
      }
      const recipRows = await execShardSql(shard, "SELECT id FROM message_recipients WHERE message_id = ? AND recipient_id = ? LIMIT 1", [msgId, String(actor.id)]);
      if (recipRows[0]) {
        await execShardSql(shard, "UPDATE message_recipients SET recipient_deleted_at = COALESCE(recipient_deleted_at, ?) WHERE message_id = ? AND recipient_id = ?", [ts, msgId, String(actor.id)]);
        await sql(env, "UPDATE recipient_inbox_index SET recipient_deleted_at = COALESCE(recipient_deleted_at, ?) WHERE recipient_id = ? AND message_id = ?", [ts, String(actor.id), msgId]).catch(() => {});
        updated = true;
      }
      if (!updated) return err("መልእክቱን ለማጥፋት ፈቃድ የለዎትም።", 403);
      return json({ ok: true, softDeleted: true });
    }

    const kvMsg = parsePayload(await kvGet(env, `umsg:${msgId}`));
    if (!kvMsg) return err("መልእክቱ አልተገኘም።", 404);
    let updated = false;
    if (String(kvMsg.senderId) === String(actor.id)) { kvMsg.senderDeletedAt = kvMsg.senderDeletedAt || ts; updated = true; }
    const rec = (kvMsg.recipients || []).find((r) => String(r.recipientId) === String(actor.id));
    if (rec) { rec.recipientDeletedAt = rec.recipientDeletedAt || ts; updated = true; }
    if (!updated) return err("መልእክቱን ለማጥፋት ፈቃድ የለዎትም።", 403);
    await kvPut(env, `umsg:${msgId}`, JSON.stringify(kvMsg));
    return json({ ok: true, softDeleted: true });
  }

  return err("API endpoint not found.", 404);
}

export async function scheduled(event, env, ctx) {
  ctx.waitUntil((async () => {
    await hydrateDynamicInfraCache(env, true);
    await ensureSchema(env);
    await ensureSeed(env);
    try { await migrateKvBatch(env, 1000); } catch {}
    await cleanupExpiredFiles(env);
    // Refresh TiDB shard usage & Drive quotas in background
    for (const s of parseTiDbShardsOptional(env)) {
      try {
        const rows = await execShardSql(s, "SELECT COALESCE(SUM(data_length + index_length), 0) AS used_bytes FROM information_schema.tables WHERE table_schema = ?", [s.database]);
        const used = Number(rows[0]?.used_bytes || 0);
        const cap = Number(s.maxBytes || SHARD_SOFT_CAP_BYTES);
        await sql(env, "UPDATE senbet_shard_registry SET used_bytes=?, status=?, last_checked_at=? WHERE shard_id=?", [used, used >= cap ? "FULL" : "ACTIVE", now(), s.shardId]);
      } catch {}
    }
    for (const d of await resolveDriveConfigs(env)) {
      try { await refreshDriveQuota(env, d); } catch {}
    }
    await rebuildDirectoryCache(env).catch(() => {});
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
        const authErr = isMtprotoAuthError(e);
        const rawStatus = Number(e?.status || (authErr ? 401 : 500));
        const status = rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
        const userMsg = authErr
          ? msg
          : status === 503
            ? msg || "የአገልጋይ ጊዜያዊ መጨናነቅ (HTTP 503) ተከስቷል።"
            : "የአገልጋይ ስህተት ተከስቷል።";
        return err(userMsg, status, {
          ...buildFaultEnvelope(traceId, "CLOUDFLARE_EDGE", "worker", msg),
          ...(authErr ? { code: "MTPROTO_AUTH_UNREGISTERED", authExpired: true, retryable: false } : {})
        });
      }
      return new Response("Internal Server Error", { status: 500 });
    }
  },
  scheduled
};
