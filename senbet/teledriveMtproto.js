/**
 * Shared Telegram MTProto engine for SENBET TeleDrive (Node Express & Cloudflare Workers).
 * Supports automatic OTP login (api_id + api_hash + phone -> StringSession),
 * automatic private channel provisioning, 2 GiB chunked SaveBigFilePart uploads,
 * HTTP Range streaming downloads, and uploader-controlled remote deletion.
 */
import telegramPkg from "telegram";
import sessionsPkg from "telegram/sessions/index.js";
import connPkg from "telegram/network/connection/index.js";
import helpersPkg from "telegram/Helpers.js";

const { TelegramClient, Api } = telegramPkg;
const { StringSession } = sessionsPkg;
const { ConnectionTCPObfuscated } = connPkg;
const { returnBigInt, readBigIntFromBuffer, generateRandomBytes } = helpersPkg;

export const TELEDRIVE_MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const TELEDRIVE_TG_PART_BYTES = 512 * 1024; // 512 KiB (valid up to 2 GiB on Telegram MTProto)
export const TELEDRIVE_HTTP_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB = 8 * 512 KiB MTProto parts (Node / direct)
export const TELEDRIVE_WORKER_HTTP_CHUNK_BYTES = 512 * 1024; // 512 KiB = 1 * 512 KiB MTProto part (Cloudflare Workers CPU-safe)
export const TELEDRIVE_BIG_FILE_THRESHOLD = 10 * 1024 * 1024; // > 10 MiB uses upload.SaveBigFilePart

const WEB_DC_HOSTS = {
  1: "pluto.web.telegram.org",
  2: "venus.web.telegram.org",
  3: "aurora.web.telegram.org",
  4: "vesta.web.telegram.org",
  5: "flora.web.telegram.org",
};

export function isCloudflareWorker() {
  return (
    typeof WebSocketPair !== "undefined" ||
    (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers")
  );
}

class WorkerTelegramWebSocket {
  constructor() {
    this.client = undefined;
    this.stream = Buffer.alloc(0);
    this.closed = true;
    this.canRead = undefined;
    this.resolveRead = undefined;
  }

  getWebSocketLink(ip, port, testServers) {
    return `${port === 443 ? "wss" : "ws"}://${ip}:${port}/apiws${testServers ? "_test" : ""}`;
  }

  async connect(port, ip, testServers = false) {
    this.stream = Buffer.alloc(0);
    this.closed = false;
    this.canRead = undefined;
    this.resolveRead = undefined;
    const wsUrl = this.getWebSocketLink(ip, port, testServers);
    const ws = new globalThis.WebSocket(wsUrl, "binary");
    ws.binaryType = "arraybuffer";
    this.client = ws;

    return new Promise((resolve, reject) => {
      let settled = false;
      ws.onopen = () => {
        settled = true;
        resolve(this);
      };
      ws.onmessage = async (event) => {
        try {
          const raw = event.data;
          let chunk;
          if (raw instanceof ArrayBuffer) {
            chunk = Buffer.from(raw);
          } else if (ArrayBuffer.isView(raw)) {
            chunk = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
          } else if (raw && typeof raw.arrayBuffer === "function") {
            chunk = Buffer.from(await raw.arrayBuffer());
          } else {
            chunk = Buffer.from(raw || []);
          }
          if (chunk.length > 0) {
            this.stream = Buffer.concat([this.stream, chunk]);
            if (this.resolveRead) {
              const fn = this.resolveRead;
              this.resolveRead = undefined;
              fn(true);
            }
          }
        } catch {
          // ignore malformed frame
        }
      };
      ws.onerror = (err) => {
        if (!settled) {
          settled = true;
          reject(err instanceof Error ? err : new Error("Telegram WebSocket connection failed"));
        }
      };
      ws.onclose = () => {
        this.closed = true;
        if (this.resolveRead) {
          const fn = this.resolveRead;
          this.resolveRead = undefined;
          fn(false);
        }
        if (!settled) {
          settled = true;
          reject(new Error("Telegram WebSocket closed before connecting"));
        }
      };
    });
  }

  async read(number) {
    if (this.closed && this.stream.length === 0) {
      throw new Error("WebSocket was closed");
    }
    while (this.stream.length === 0) {
      if (this.closed) {
        throw new Error("WebSocket was closed");
      }
      if (!this.canRead) {
        this.canRead = new Promise((resolve) => {
          this.resolveRead = resolve;
        });
      }
      await this.canRead;
      this.canRead = undefined;
    }
    const toReturn = this.stream.subarray(0, number);
    this.stream = this.stream.subarray(number);
    return Buffer.from(toReturn);
  }

  async readExactly(number) {
    let readData = Buffer.alloc(0);
    while (readData.length < number) {
      const needed = number - readData.length;
      const chunk = await this.read(needed);
      if (!chunk || chunk.length === 0) {
        throw new Error("WebSocket closed before reading requested bytes");
      }
      readData = Buffer.concat([readData, chunk]);
    }
    return readData;
  }

  async readAll() {
    if (this.stream.length === 0) {
      return this.read(65536);
    }
    const out = this.stream;
    this.stream = Buffer.alloc(0);
    return Buffer.from(out);
  }

  write(data) {
    if (this.closed || !this.client) {
      throw new Error("WebSocket was closed");
    }
    this.client.send(data);
  }

  async close() {
    this.closed = true;
    if (this.resolveRead) {
      const fn = this.resolveRead;
      this.resolveRead = undefined;
      fn(false);
    }
    if (this.client) {
      try {
        this.client.close();
      } catch {
        // ignore
      }
    }
  }

  toString() {
    return "WorkerTelegramWebSocket";
  }
}

// Node.js client pool to reuse open MTProto TCP sockets across 4 MB chunks.
const nodeClientPool = new Map();

export function normalizePhoneNumber(raw) {
  const cleaned = String(raw || "").trim().replace(/[\s()-]+/g, "");
  if (!cleaned) return "";
  return cleaned.startsWith("+") ? cleaned : `+${cleaned}`;
}

export function randomTelegramFileIdString() {
  const buf = generateRandomBytes(8);
  // Force positive 63-bit signed integer compatibility
  buf[7] &= 0x7f;
  const bi = readBigIntFromBuffer(buf, true, false);
  return bi.toString();
}

function randomSignedInt64BigInt() {
  return readBigIntFromBuffer(generateRandomBytes(8), true, true);
}

const MTPROTO_AUTH_ERROR_RE =
  /AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|AUTH_KEY_DUPLICATED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED/i;

export function isMtprotoAuthError(err) {
  if (!err) return false;
  if (err.authExpired === true || err.code === "MTPROTO_AUTH_UNREGISTERED") return true;
  const msg = String(err?.errorMessage || err?.message || err || "");
  return MTPROTO_AUTH_ERROR_RE.test(msg);
}

export function normalizeMtprotoRpcError(err) {
  if (!err) return new Error("የTeleDrive MTProto ስህተት ተከስቷል።");
  const rawMsg = String(err?.errorMessage || err?.message || err || "");
  if (isMtprotoAuthError(err)) {
    const wrapped = new Error(
      `የTeleDrive Telegram ክፍለ-ጊዜ (Session) ጊዜው አልፏል ወይም ተሰርዟል (${rawMsg.includes("AUTH_KEY") ? "AUTH_KEY_UNREGISTERED" : "SESSION_REVOKED"})። እባክዎ በTeleDrive ቅንብሮች እንደገና ይግቡ።`
    );
    wrapped.code = "MTPROTO_AUTH_UNREGISTERED";
    wrapped.authExpired = true;
    wrapped.retryable = false;
    wrapped.originalMessage = rawMsg;
    return wrapped;
  }
  return err instanceof Error ? err : new Error(rawMsg);
}

export function validateMtprotoSessionString(sessionStr) {
  const cleaned = String(sessionStr || "").trim();
  if (!cleaned) {
    const e = new Error("የTeleDrive Telegram Session ባዶ ነው። እባክዎ በTeleDrive ክፍል እንደገና ይግቡ።");
    e.code = "MTPROTO_AUTH_UNREGISTERED";
    e.authExpired = true;
    e.retryable = false;
    return { ok: false, error: e };
  }
  try {
    const parsed = new StringSession(cleaned);
    const dcId = Number(parsed.dcId || 0);
    const authKeyObj = typeof parsed.getAuthKey === "function" ? parsed.getAuthKey() : parsed.authKey;
    const keyBytes =
      (authKeyObj && typeof authKeyObj.getKey === "function" ? authKeyObj.getKey() : null) ||
      parsed._key ||
      null;
    if (!dcId || dcId < 1 || dcId > 5 || !keyBytes || keyBytes.length < 128) {
      const e = new Error("የTeleDrive Telegram Session መረጃ የተበላሸ ወይም ያልተጠናቀቀ ነው (AUTH_KEY_UNREGISTERED)።");
      e.code = "MTPROTO_AUTH_UNREGISTERED";
      e.authExpired = true;
      e.retryable = false;
      return { ok: false, error: e };
    }
    return { ok: true, session: parsed, dcId };
  } catch (parseErr) {
    const e = new Error(`የTeleDrive Telegram Session ማንበብ አልተቻለም: ${String(parseErr?.message || parseErr)}`);
    e.code = "MTPROTO_AUTH_UNREGISTERED";
    e.authExpired = true;
    e.retryable = false;
    return { ok: false, error: e };
  }
}

function createTelegramClientInstance(apiId, apiHash, sessionStr = "") {
  const numApiId = Number(apiId);
  const cleanHash = String(apiHash || "").trim();
  if (!Number.isInteger(numApiId) || numApiId <= 0) {
    throw new Error("ትክክለኛ Telegram API ID ያስገቡ።");
  }
  if (!/^[a-fA-F0-9]{16,64}$/.test(cleanHash)) {
    throw new Error("ትክክለኛ Telegram API Hash ያስገቡ።");
  }

  const trimmedSession = String(sessionStr || "").trim();
  if (trimmedSession) {
    const check = validateMtprotoSessionString(trimmedSession);
    if (!check.ok) {
      throw check.error;
    }
  }

  const session = new StringSession(trimmedSession);
  const useWorkerWss = isCloudflareWorker();

  if (useWorkerWss) {
    const rawDc = Number(session.dcId || 4);
    const dcId = rawDc >= 1 && rawDc <= 5 ? rawDc : 4;
    const addr = String(session.serverAddress || "");
    if (!addr || /^\d+\.\d+\.\d+\.\d+$/.test(addr) || addr.includes(":")) {
      session.setDC(dcId, WEB_DC_HOSTS[dcId] || WEB_DC_HOSTS[4], 443);
    }
  }

  const client = new TelegramClient(session, numApiId, cleanHash, {
    connectionRetries: 3,
    requestRetries: 2,
    retryDelay: 500,
    autoReconnect: !useWorkerWss,
    ...(useWorkerWss
      ? {
          networkSocket: WorkerTelegramWebSocket,
          connection: ConnectionTCPObfuscated,
          useWSS: true,
        }
      : {}),
  });
  client.setLogLevel("error");
  if (useWorkerWss) {
    client.getDC = (dcId, downloadDC = false) =>
      TelegramClient.prototype.getDC.call(client, dcId, downloadDC, true);
  }
  return client;
}

async function withTimeout(promise, ms, message) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function withPooledOrTempClient({ apiId, apiHash, sessionString }, fn) {
  if (isCloudflareWorker()) {
    const client = createTelegramClientInstance(apiId, apiHash, sessionString);
    try {
      await withTimeout(client.connect(), 15000, "የTelegram MTProto ግንኙነት ጊዜው አልፏል።");
      return await withTimeout(fn(client), 22000, "የTelegram MTProto ጥያቄ ጊዜው አልፏል።");
    } catch (err) {
      throw normalizeMtprotoRpcError(err);
    } finally {
      await client.disconnect().catch(() => {});
    }
  }

  const poolKey = `${apiId}:${String(sessionString || "").slice(0, 64)}:${String(sessionString || "").slice(-24)}`;
  let entry = nodeClientPool.get(poolKey);
  if (!entry) {
    const client = createTelegramClientInstance(apiId, apiHash, sessionString);
    const readyPromise = client.connect().then(() => client);
    entry = { client, readyPromise };
    nodeClientPool.set(poolKey, entry);
  }
  try {
    const client = await entry.readyPromise;
    if (!client.connected) {
      await client.connect();
    }
    return await fn(client);
  } catch (err) {
    const msg = String(err?.message || "");
    if (isMtprotoAuthError(err) || msg.includes("disconnected") || msg.includes("CONNECTION")) {
      nodeClientPool.delete(poolKey);
      try {
        await entry?.client?.disconnect?.();
      } catch {}
    }
    throw normalizeMtprotoRpcError(err);
  }
}

export async function mtprotoSendLoginCode({ apiId, apiHash, phoneNumber }) {
  const phone = normalizePhoneNumber(phoneNumber);
  if (!/^\+\d{7,16}$/.test(phone)) {
    throw new Error("እባክዎ ትክክለኛ የTelegram ስልክ ቁጥር ከሀገር ኮድ ጋር ያስገቡ (ምሳሌ፦ +251911223344)።");
  }
  const client = createTelegramClientInstance(apiId, apiHash, "");
  try {
    await client.connect();
    const res = await client.invoke(
      new Api.auth.SendCode({
        phoneNumber: phone,
        apiId: Number(apiId),
        apiHash: String(apiHash).trim(),
        settings: new Api.CodeSettings({}),
      })
    );
    const tempSession = String(client.session.save() || "");
    return {
      phoneNumber: phone,
      phoneCodeHash: String(res.phoneCodeHash || ""),
      tempSession,
    };
  } finally {
    await client.disconnect().catch(() => {});
  }
}

export const TELEDRIVE_CATALOG_MARKER = "#SENBET_TELEDRIVE_CATALOG_V3";

export function parseFloodWaitSeconds(err) {
  if (!err) return 0;
  if (typeof err.seconds === "number" && err.seconds > 0) return Math.ceil(err.seconds);
  const msg = String(err?.errorMessage || err?.message || err || "");
  const m = msg.match(/FLOOD_WAIT[_\s:]*(\d+)/i) || msg.match(/wait\s+of\s+(\d+)\s+seconds/i);
  return m ? Math.max(1, Number(m[1])) : 0;
}

function formatChannelIdFromEntity(entity) {
  if (!entity || entity.id == null) return null;
  const raw = String(entity.id).replace(/^-?100/, "");
  if (entity.className === "Channel" || entity.broadcast || entity.megagroup) {
    return `-100${raw}`;
  }
  return raw;
}

async function resolveOrCreateStorageChannel(client, preferredChannelId) {
  const pref = String(preferredChannelId || "").trim();
  if (pref === "me") return "me";
  if (pref) {
    try {
      await client.getInputEntity(pref);
      return pref;
    } catch {
      await client.getDialogs({ limit: 50 }).catch(() => []);
      try {
        await client.getInputEntity(pref);
        return pref;
      } catch {
        // Fall through to find/create vault channel
      }
    }
  }

  try {
    const dialogs = await client.getDialogs({ limit: 50 });
    for (const d of dialogs) {
      const ent = d?.entity;
      if (!ent || ent.className !== "Channel") continue;
      const title = String(ent.title || "").trim();
      const topMsgText = String(d?.message?.message || "");
      if (title === "Senbet TeleDrive Vault" || topMsgText.includes(TELEDRIVE_CATALOG_MARKER)) {
        const formatted = formatChannelIdFromEntity(ent);
        if (formatted) return formatted;
      }
    }
    for (const d of dialogs) {
      const ent = d?.entity;
      if (!ent || ent.className !== "Channel" || !ent.creator) continue;
      try {
        const pinned = await client.getMessages(ent, { ids: ent.pinnedMsgId ? [ent.pinnedMsgId] : undefined, limit: 1 });
        const pinnedText = String(pinned?.[0]?.message || "");
        if (pinnedText.includes(TELEDRIVE_CATALOG_MARKER)) {
          const formatted = formatChannelIdFromEntity(ent);
          if (formatted) return formatted;
        }
      } catch {
        // ignore dialog inspection error
      }
    }
  } catch {
    // ignore dialog lookup failure
  }

  try {
    const created = await client.invoke(
      new Api.channels.CreateChannel({
        title: "Senbet TeleDrive Vault",
        about: "SENBET Permanent File Storage (up to 2GB per file)",
        broadcast: true,
        megagroup: false,
      })
    );
    const chats = Array.isArray(created?.chats) ? created.chats : [];
    if (chats[0]?.id != null) {
      const channelId = `-100${String(chats[0].id)}`;
      try {
        const peer = await client.getInputEntity(channelId);
        const anchorPayload = JSON.stringify({
          schema: 3,
          marker: TELEDRIVE_CATALOG_MARKER,
          app: "senbet",
          createdAt: new Date().toISOString(),
        });
        const sent = await client.sendMessage(peer, {
          message: `${TELEDRIVE_CATALOG_MARKER}\n${anchorPayload}`,
        });
        if (sent?.id) {
          await client.pinMessage(peer, sent.id, { notify: false }).catch(() => {});
        }
      } catch {
        // Non-fatal if pinning anchor fails
      }
      return channelId;
    }
  } catch {
    // Fallback safely to Saved Messages ("me") if channel creation hits account limit
  }
  return "me";
}

export async function mtprotoVerifyLoginCode({
  apiId,
  apiHash,
  phoneNumber,
  phoneCodeHash,
  phoneCode,
  password,
  tempSession,
  preferredChannelId,
}) {
  const phone = normalizePhoneNumber(phoneNumber);
  const code = String(phoneCode || "").trim();
  const pwd = String(password || "");
  if (!tempSession || !phoneCodeHash) {
    throw new Error("የማረጋገጫ ጊዜው አልፏል። እባክዎ ኮዱን እንደገና ይላኩ።");
  }
  if (!code && !pwd) {
    throw new Error("እባክዎ ወደ Telegram የተላከውን የማረጋገጫ ኮድ ያስገቡ።");
  }

  const client = createTelegramClientInstance(apiId, apiHash, tempSession);
  try {
    await client.connect();
    let signedIn = false;
    if (code) {
      try {
        await client.invoke(
          new Api.auth.SignIn({
            phoneNumber: phone,
            phoneCodeHash: String(phoneCodeHash),
            phoneCode: code,
          })
        );
        signedIn = true;
      } catch (err) {
        const errText = String(err?.errorMessage || err?.message || err || "");
        if (/SESSION_PASSWORD_NEEDED/i.test(errText)) {
          if (!pwd) {
            return {
              ok: false,
              needsPassword: true,
              tempSession: String(client.session.save() || tempSession),
            };
          }
        } else {
          throw err;
        }
      }
    }

    if (!signedIn) {
      await client.signInWithPassword(
        { apiId: Number(apiId), apiHash: String(apiHash).trim() },
        {
          password: async () => pwd,
          onError: async (err) => {
            throw err;
          },
        }
      );
    }

    const me = await client.getMe();
    const channelId = await resolveOrCreateStorageChannel(client, preferredChannelId);
    const sessionString = String(client.session.save() || "");
    const fullName = [me?.firstName, me?.lastName].filter(Boolean).join(" ").trim() || me?.username || phone;

    return {
      ok: true,
      needsPassword: false,
      sessionString,
      channelId,
      account: {
        id: me?.id != null ? String(me.id) : "",
        phone: me?.phone ? `+${String(me.phone).replace(/^\+/, "")}` : phone,
        username: me?.username || null,
        name: fullName,
        premium: Boolean(me?.premium),
      },
    };
  } finally {
    await client.disconnect().catch(() => {});
  }
}

async function resolveStoragePeer(client, channelId) {
  const target = String(channelId || "me").trim() || "me";
  if (target === "me") return "me";
  try {
    return await client.getInputEntity(target);
  } catch {
    await client.getDialogs({ limit: 50 }).catch(() => []);
    return await client.getInputEntity(target);
  }
}

export async function mtprotoGetStatus({ apiId, apiHash, sessionString, channelId }) {
  return withPooledOrTempClient({ apiId, apiHash, sessionString }, async (client) => {
    const me = await client.getMe();
    let resolvedChannel = String(channelId || "me").trim() || "me";
    if (resolvedChannel !== "me") {
      try {
        await resolveStoragePeer(client, resolvedChannel);
      } catch {
        resolvedChannel = "me";
      }
    }
    const fullName = [me?.firstName, me?.lastName].filter(Boolean).join(" ").trim() || me?.username || "Telegram";
    return {
      ok: true,
      channelId: resolvedChannel,
      account: {
        id: me?.id != null ? String(me.id) : "",
        phone: me?.phone ? `+${String(me.phone).replace(/^\+/, "")}` : "",
        username: me?.username || null,
        name: fullName,
        premium: Boolean(me?.premium),
      },
    };
  });
}

export async function mtprotoSaveFileChunkParts({
  apiId,
  apiHash,
  sessionString,
  tgFileId,
  chunkIndex,
  httpChunkSize = TELEDRIVE_HTTP_CHUNK_BYTES,
  totalTgParts,
  isBig,
  bytes,
}) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const partsPerChunk = Math.max(1, Math.floor(httpChunkSize / TELEDRIVE_TG_PART_BYTES));
  const basePart = Number(chunkIndex) * partsPerChunk;
  const tgIdBig = returnBigInt(String(tgFileId));

  const tasks = [];
  for (let offset = 0, sub = 0; offset < buf.length; offset += TELEDRIVE_TG_PART_BYTES, sub += 1) {
    const end = Math.min(offset + TELEDRIVE_TG_PART_BYTES, buf.length);
    const slice = Buffer.from(buf.subarray(offset, end));
    const filePart = basePart + sub;
    tasks.push({ filePart, slice });
  }

  return withPooledOrTempClient({ apiId, apiHash, sessionString }, async (client) => {
    const invokePart = (filePart, slice) =>
      isBig
        ? client.invoke(
            new Api.upload.SaveBigFilePart({
              fileId: tgIdBig,
              filePart,
              fileTotalParts: Number(totalTgParts),
              bytes: slice,
            })
          )
        : client.invoke(
            new Api.upload.SaveFilePart({
              fileId: tgIdBig,
              filePart,
              bytes: slice,
            })
          );

    const concurrency = isCloudflareWorker() ? 1 : 3;
    for (let i = 0; i < tasks.length; i += concurrency) {
      const batch = tasks.slice(i, i + concurrency);
      await Promise.all(
        batch.map(async ({ filePart, slice }) => {
          try {
            await invokePart(filePart, slice);
          } catch (err) {
            const floodSec = parseFloodWaitSeconds(err);
            if (floodSec > 0 && floodSec <= 4) {
              await new Promise((r) => setTimeout(r, floodSec * 1000 + 150));
              await invokePart(filePart, slice);
              return;
            }
            throw err;
          }
        })
      );
    }
    return { ok: true, savedParts: tasks.length };
  });
}

function extractMessageIdFromUpdates(res) {
  if (!res) return null;
  if (typeof res.id === "number") return res.id;
  if (Array.isArray(res.updates)) {
    for (const upd of res.updates) {
      if (upd?.message?.id != null) return Number(upd.message.id);
      if (upd?.id != null) return Number(upd.id);
    }
  }
  return null;
}

export async function mtprotoCompleteFileUpload({
  apiId,
  apiHash,
  sessionString,
  channelId,
  tgFileId,
  totalTgParts,
  isBig,
  fileName,
  mimeType,
  caption,
}) {
  return withPooledOrTempClient({ apiId, apiHash, sessionString }, async (client) => {
    const peer = await resolveStoragePeer(client, channelId);
    const tgIdBig = returnBigInt(String(tgFileId));
    const cleanName = String(fileName || "file.bin").slice(0, 240);
    const inputFile = isBig
      ? new Api.InputFileBig({
          id: tgIdBig,
          parts: Number(totalTgParts),
          name: cleanName,
        })
      : new Api.InputFile({
          id: tgIdBig,
          parts: Number(totalTgParts),
          name: cleanName,
          md5Checksum: "",
        });

    const updates = await client.invoke(
      new Api.messages.SendMedia({
        peer,
        media: new Api.InputMediaUploadedDocument({
          file: inputFile,
          mimeType: String(mimeType || "application/octet-stream"),
          attributes: [new Api.DocumentAttributeFilename({ fileName: cleanName })],
          forceFile: true,
        }),
        message: String(caption || cleanName).slice(0, 1000),
        randomId: randomSignedInt64BigInt(),
      })
    );

    const msgId = extractMessageIdFromUpdates(updates);
    if (!msgId) {
      throw new Error("Telegram የፋይሉን መለያ መልእክት ቁጥር አልመለሰም።");
    }
    const ch = String(channelId || "me").trim() || "me";
    return {
      teledriveFileId: `mtproto:${ch}:${msgId}`,
      remoteChannelId: ch,
      remoteMsgId: msgId,
    };
  });
}

export async function mtprotoUploadSingleBuffer({
  apiId,
  apiHash,
  sessionString,
  channelId,
  buffer,
  fileName,
  mimeType,
  caption,
}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const tgFileId = randomTelegramFileIdString();
  const totalTgParts = Math.max(1, Math.ceil(buf.length / TELEDRIVE_TG_PART_BYTES));
  const isBig = buf.length > TELEDRIVE_BIG_FILE_THRESHOLD;

  const chunkStep = isCloudflareWorker() ? TELEDRIVE_WORKER_HTTP_CHUNK_BYTES : TELEDRIVE_HTTP_CHUNK_BYTES;
  for (let offset = 0, chunkIdx = 0; offset < buf.length; offset += chunkStep, chunkIdx += 1) {
    const slice = buf.subarray(offset, Math.min(offset + chunkStep, buf.length));
    await mtprotoSaveFileChunkParts({
      apiId,
      apiHash,
      sessionString,
      tgFileId,
      chunkIndex: chunkIdx,
      httpChunkSize: chunkStep,
      totalTgParts,
      isBig,
      bytes: slice,
    });
  }

  return mtprotoCompleteFileUpload({
    apiId,
    apiHash,
    sessionString,
    channelId,
    tgFileId,
    totalTgParts,
    isBig,
    fileName,
    mimeType,
    caption,
  });
}

export async function mtprotoDeleteMessage({ apiId, apiHash, sessionString, channelId, msgId }) {
  if (msgId == null) return false;
  return withPooledOrTempClient({ apiId, apiHash, sessionString }, async (client) => {
    const peer = await resolveStoragePeer(client, channelId);
    await client.deleteMessages(peer, [Number(msgId)], { revoke: true });
    return true;
  });
}

export async function mtprotoOpenDownloadStream({
  apiId,
  apiHash,
  sessionString,
  channelId,
  msgId,
  rangeStart = null,
  rangeEnd = null,
}) {
  const client = createTelegramClientInstance(apiId, apiHash, sessionString);
  await client.connect();
  let ownedClient = client;

  try {
    const peer = await resolveStoragePeer(client, channelId);
    const msgs = await client.getMessages(peer, { ids: [Number(msgId)] });
    const msg = msgs?.[0];
    const doc = msg?.media?.document || msg?.document || null;
    if (!msg || !msg.media || !doc) {
      throw new Error("ፋይሉ በTeleDrive Telegram ቻናል ውስጥ አልተገኘም።");
    }

    const totalSize = Number(doc.size || 0);
    const mimeType = String(doc.mimeType || "application/octet-stream");
    if (!Number.isFinite(totalSize) || totalSize <= 0) {
      throw new Error("የፋይሉ መጠን ዜሮ ነው።");
    }

    const start = rangeStart != null ? Math.max(0, Math.min(totalSize - 1, Number(rangeStart))) : 0;
    const end = rangeEnd != null ? Math.max(start, Math.min(totalSize - 1, Number(rangeEnd))) : totalSize - 1;
    const expectedBytes = end - start + 1;

    // Upload.getFile requires offset aligned to 4096 bytes; aligning to 512 KiB is fastest.
    const alignedOffset = Math.floor(start / TELEDRIVE_TG_PART_BYTES) * TELEDRIVE_TG_PART_BYTES;
    let skipRemaining = start - alignedOffset;
    let bytesRemaining = expectedBytes;

    const iterator = client.iterDownload({
      file: msg.media,
      offset: returnBigInt(alignedOffset),
      requestSize: TELEDRIVE_TG_PART_BYTES,
      fileSize: returnBigInt(totalSize),
    });
    const asyncIter = iterator[Symbol.asyncIterator]();

    const closeClientOnce = async () => {
      const c = ownedClient;
      ownedClient = null;
      if (c) {
        await c.disconnect().catch(() => {});
      }
    };

    const stream = new ReadableStream({
      async pull(controller) {
        try {
          while (bytesRemaining > 0) {
            const { value, done } = await asyncIter.next();
            if (done || !value) {
              controller.close();
              await closeClientOnce();
              return;
            }
            let chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
            if (skipRemaining > 0) {
              if (chunk.length <= skipRemaining) {
                skipRemaining -= chunk.length;
                continue;
              }
              chunk = chunk.subarray(skipRemaining);
              skipRemaining = 0;
            }
            if (chunk.length > bytesRemaining) {
              chunk = chunk.subarray(0, bytesRemaining);
            }
            if (chunk.length > 0) {
              bytesRemaining -= chunk.length;
              controller.enqueue(new Uint8Array(chunk));
              if (bytesRemaining <= 0) {
                controller.close();
                await closeClientOnce();
              }
              return;
            }
          }
          controller.close();
          await closeClientOnce();
        } catch (err) {
          controller.error(err);
          await closeClientOnce();
        }
      },
      async cancel() {
        if (typeof asyncIter.return === "function") {
          await asyncIter.return().catch(() => {});
        }
        await closeClientOnce();
      },
    });

    return {
      totalSize,
      mimeType,
      start,
      end,
      isPartial: rangeStart != null || rangeEnd != null,
      stream,
    };
  } catch (err) {
    if (ownedClient) {
      await ownedClient.disconnect().catch(() => {});
    }
    throw err;
  }
}

export function parseMtprotoFileRef(teledriveFileId) {
  const raw = String(teledriveFileId || "").trim();
  if (!raw.startsWith("mtproto:")) return null;
  const parts = raw.split(":");
  if (parts.length < 3) return null;
  const msgId = Number(parts.pop());
  const channelId = parts.slice(1).join(":");
  if (!channelId || !Number.isFinite(msgId) || msgId <= 0) return null;
  return { channelId, msgId };
}
