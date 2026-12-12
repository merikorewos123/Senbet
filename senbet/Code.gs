/**
 * SENBET Google Drive & MailApp OTP Web App integration.
 * Supports:
 * - Optional HMAC-SHA256 body signature + timestamp + CacheService/LockService nonce replay guard
 *   (Configure Script Property: GAS_HMAC_SECRET)
 * - Resumable Upload URL generation inside Senbet_Temp_3Weeks/{deptId}/{grade}/
 * - Base64 small-file upload & file status inspection / trashing
 * - Drive-to-Telegram server-side relay (<= 50 MB)
 * - StorageQuota + MailApp.getRemainingDailyQuota() diagnostics
 * - MailApp-only Email OTP delivery (no Gmail inbox scope) with header & HTML sanitization
 * - 21-day expiration cleanup via DriveApp.continueFileIterator within the 6-minute execution limit
 *
 * Required Apps Script scopes:
 *   https://www.googleapis.com/auth/drive
 *   https://www.googleapis.com/auth/script.external_request
 *   https://www.googleapis.com/auth/script.send_mail
 */
const UPLOAD_FOLDER_ID = '1aKs4RBZXbibeaVinx-0zMkCXaM8o5zqb';
const EXPIRATION_DAYS = 21;
const SAFETY_BUFFER_BYTES = 250 * 1024 * 1024;
const HMAC_MAX_SKEW_MS = 180 * 1000;
const EXECUTION_BUDGET_MS = 280 * 1000;
const CONTINUATION_PROP_KEY = 'SENBET_CLEANUP_CONTINUATION_TOKEN';

function verifySignedPostRequest(payload) {
  var props = PropertiesService.getScriptProperties();
  var secret = props.getProperty('GAS_HMAC_SECRET');
  if (!secret || !String(secret).trim()) {
    var staticToken = props.getProperty('GAS_SECRET_TOKEN');
    if (staticToken && String(staticToken).trim()) {
      var supplied = String((payload && (payload.token || payload.gasSecretToken)) || '').trim();
      if (!constantTimeEquals(supplied, String(staticToken).trim())) {
        return { ok: false, error: 'GAS_SECRET_TOKEN verification failed.' };
      }
      return { ok: true, signed: true };
    }
    return { ok: true, signed: false };
  }
  var ts = Number(payload && payload.ts);
  var nonce = String((payload && payload.nonce) || '').trim();
  var sig = String((payload && payload.sig) || '').trim().toLowerCase();
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > HMAC_MAX_SKEW_MS) {
    return { ok: false, error: 'Request timestamp expired or invalid.' };
  }
  if (!nonce || nonce.length < 8 || nonce.length > 128) {
    return { ok: false, error: 'Invalid request nonce.' };
  }
  if (!/^[a-f0-9]{64}$/.test(sig)) {
    return { ok: false, error: 'Invalid HMAC signature format.' };
  }

  var action = String((payload && payload.action) || '');
  var canonical = ts + ':' + nonce + ':' + action;
  var rawMac = Utilities.computeHmacSha256Signature(canonical, String(secret).trim(), Utilities.Charset.UTF_8);
  var hexParts = [];
  for (var i = 0; i < rawMac.length; i++) {
    var b = rawMac[i] & 0xFF;
    hexParts.push((b < 16 ? '0' : '') + b.toString(16));
  }
  var expectedHex = hexParts.join('');
  if (!constantTimeEquals(sig, expectedHex)) {
    return { ok: false, error: 'HMAC signature verification failed.' };
  }

  var lock = LockService.getScriptLock();
  lock.waitLock(8000);
  try {
    var cache = CacheService.getScriptCache();
    var cacheKey = 'senbet_nonce_' + nonce.slice(0, 96);
    if (cache.get(cacheKey)) {
      return { ok: false, error: 'Replay detected: nonce already used.' };
    }
    cache.put(cacheKey, '1', 360);
  } finally {
    lock.releaseLock();
  }
  return { ok: true, signed: true };
}

function constantTimeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function doPost(e) {
  try {
    var rawContents = (e && e.postData && e.postData.contents) || '{}';
    var payload = JSON.parse(rawContents);
    var authCheck = verifySignedPostRequest(payload);
    if (!authCheck.ok) {
      return jsonOutput({ ok: false, error: authCheck.error });
    }

    var action = String((e && e.parameter && e.parameter.action) || payload.action || '');
    if (action === 'quota') {
      return jsonOutput(getDriveAndMailQuota(payload));
    }
    if (action === 'sendOtp') {
      return jsonOutput(sendOtpEmail(payload));
    }
    if (action === 'relayToTelegram') {
      return jsonOutput(relayDriveFileToTelegram(payload));
    }
    if (action === 'configureTelegram') {
      return jsonOutput(configureTelegram(payload));
    }
    if (action === 'syncDriveFolderToTelegram') {
      return jsonOutput(syncDriveFolderToTelegram(payload));
    }
    if (action === 'check') {
      return jsonOutput(handleBatchOrSingleCheck(payload));
    }
    if (action === 'delete') {
      var delId = String(payload.fileId || '').trim();
      if (!delId) return jsonOutput({ ok: false, error: 'fileId is required.' });
      trashUploadedFile(delId, payload.folderId);
      return jsonOutput({ ok: true, fileId: delId });
    }
    if (action === 'createUploadSession' || (!payload.base64 && payload.fileName && payload.fileSize)) {
      return jsonOutput(createUploadSession(payload));
    }
    if (action === 'uploadBase64' || payload.base64) {
      return jsonOutput(uploadBase64(payload));
    }
    return jsonOutput({ ok: false, error: 'Unsupported POST action.' });
  } catch (error) {
    return jsonOutput({ ok: false, error: String((error && error.message) || error) });
  }
}

function handleBatchOrSingleCheck(payload) {
  var rawIds = String((payload && (payload.fileIds || payload.fileId)) || '').trim();
  if (!rawIds) return { ok: false, error: 'fileId or fileIds is required.' };
  if (payload.fileIds) {
    var ids = rawIds.split(',').map(function(s) { return s.trim(); }).filter(Boolean).slice(0, 60);
    var results = {};
    for (var i = 0; i < ids.length; i++) {
      results[ids[i]] = inspectDriveFileStatus(ids[i]);
    }
    return { ok: true, statuses: results, results: results };
  }
  return inspectDriveFileStatus(rawIds);
}

function isDriveNotFoundError(error) {
  var msg = String((error && error.message) || error || '').toLowerCase();
  return (
    msg.indexOf('no item with the given id') >= 0 ||
    msg.indexOf('not found') >= 0 ||
    msg.indexOf('does not exist') >= 0 ||
    msg.indexOf('deleted') >= 0
  );
}

function inspectDriveFileStatus(fileId) {
  try {
    var file = DriveApp.getFileById(fileId);
    var trashed = Boolean(file.isTrashed());
    return {
      fileId: fileId,
      exists: !trashed,
      trashed: trashed,
      deleted: trashed
    };
  } catch (error) {
    if (isDriveNotFoundError(error)) {
      return {
        fileId: fileId,
        exists: false,
        trashed: true,
        deleted: true
      };
    }
    return {
      fileId: fileId,
      exists: true,
      trashed: false,
      deleted: false,
      error: String((error && error.message) || error)
    };
  }
}

function doGet(e) {
  try {
    var params = (e && e.parameter) || {};
    var secret = PropertiesService.getScriptProperties().getProperty('GAS_HMAC_SECRET');

    if (params.action === 'quota') {
      if (secret && String(secret).trim()) {
        return jsonOutput({ ok: false, error: 'Use signed POST for quota checks when GAS_HMAC_SECRET is set.' });
      }
      return jsonOutput(getDriveAndMailQuota(params));
    }

    if (params.action === 'delete') {
      if (secret && String(secret).trim()) {
        return jsonOutput({ ok: false, error: 'Use signed POST for delete when GAS_HMAC_SECRET is set.' });
      }
      var delFileId = String(params.fileId || '').trim();
      if (!delFileId) return jsonOutput({ error: 'fileId is required.' });
      trashUploadedFile(delFileId);
      return jsonOutput({ ok: true, fileId: delFileId });
    }

    if (params.action === 'check') {
      var rawIds = String(params.fileIds || params.fileId || '').trim();
      if (!rawIds) return jsonOutput({ error: 'fileId or fileIds is required.' });
      if (params.fileIds) {
        var ids = rawIds.split(',').map(function(s) { return s.trim(); }).filter(Boolean).slice(0, 60);
        var results = {};
        for (var i = 0; i < ids.length; i++) {
          results[ids[i]] = inspectDriveFileStatus(ids[i]);
        }
        return jsonOutput({ statuses: results, results: results });
      }
      return jsonOutput(inspectDriveFileStatus(rawIds));
    }

    var fileId = String(params.fileId || '').trim();
    if (!fileId) return jsonOutput({ error: 'fileId is required.' });
    var file;
    try {
      file = DriveApp.getFileById(fileId);
    } catch (lookupErr) {
      return jsonOutput({
        error: String((lookupErr && lookupErr.message) || lookupErr),
        deleted: isDriveNotFoundError(lookupErr)
      });
    }
    if (file.isTrashed()) {
      return jsonOutput({
        error: 'File has been deleted from Google Drive.',
        deleted: true,
        trashed: true,
        fileId: fileId
      });
    }
    var size = Number(file.getSize() || 0);
    if (size > 25 * 1024 * 1024) {
      return jsonOutput({
        fileId: fileId,
        fileName: file.getName(),
        mimeType: file.getMimeType(),
        size: size,
        downloadUrl: 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId) + '?alt=media',
        authHeader: 'Bearer ' + ScriptApp.getOAuthToken()
      });
    }
    var blob = file.getBlob();
    return jsonOutput({
      fileId: fileId,
      fileName: file.getName(),
      mimeType: blob.getContentType() || file.getMimeType(),
      base64: Utilities.base64Encode(blob.getBytes())
    });
  } catch (error) {
    return jsonOutput({ error: String((error && error.message) || error) });
  }
}

function getDriveAndMailQuota(payload) {
  var limitBytes = 15 * 1024 * 1024 * 1024;
  var usageBytes = 0;
  try {
    if (typeof Drive !== 'undefined' && Drive.About && typeof Drive.About.get === 'function') {
      var about = Drive.About.get({ fields: 'storageQuota' });
      if (about && about.storageQuota) {
        limitBytes = Number(about.storageQuota.limit || limitBytes);
        usageBytes = Number(about.storageQuota.usage || 0);
      }
    } else {
      var res = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/about?fields=storageQuota', {
        method: 'get',
        headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
        muteHttpExceptions: true
      });
      if (res.getResponseCode() >= 200 && res.getResponseCode() < 300) {
        var parsed = JSON.parse(res.getContentText() || '{}');
        if (parsed.storageQuota) {
          limitBytes = Number(parsed.storageQuota.limit || limitBytes);
          usageBytes = Number(parsed.storageQuota.usage || 0);
        }
      } else {
        limitBytes = Number(DriveApp.getStorageLimit() || limitBytes);
        usageBytes = Number(DriveApp.getStorageUsed() || 0);
      }
    }
  } catch (e) {
    try {
      limitBytes = Number(DriveApp.getStorageLimit() || limitBytes);
      usageBytes = Number(DriveApp.getStorageUsed() || 0);
    } catch (_) {}
  }

  var rootId = null;
  var tempFolderId = null;
  try {
    rootId = getUploadFolderId(payload && payload.folderId);
    var rootFolder = DriveApp.getFolderById(rootId);
    var tempFolder = rootFolder.getName() === 'Senbet_Temp_3Weeks'
      ? rootFolder
      : getOrCreateChildFolder(rootFolder, 'Senbet_Temp_3Weeks');
    tempFolderId = tempFolder.getId();
  } catch (folderErr) {
    if (payload && payload.folderId) {
      throw new Error('Google Drive folder access failed: ' + String((folderErr && folderErr.message) || folderErr));
    }
  }

  var availableBytes = Math.max(0, limitBytes - usageBytes - SAFETY_BUFFER_BYTES);
  var mailRemainingQuota = 0;
  try {
    mailRemainingQuota = Number(MailApp.getRemainingDailyQuota() || 0);
  } catch (_) {}

  return {
    ok: true,
    folderId: rootId,
    tempFolderId: tempFolderId,
    limitBytes: limitBytes,
    usageBytes: usageBytes,
    availableBytes: availableBytes,
    mailRemainingQuota: mailRemainingQuota
  };
}

function sanitizeHeaderField(val) {
  return String(val || '').replace(/[\r\n\0]+/g, ' ').trim();
}

function sanitizeHtmlText(val) {
  return String(val || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function neutralizeFormulaPrefix(val) {
  var s = String(val || '');
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function sendOtpEmail(payload) {
  var remaining = Number(MailApp.getRemainingDailyQuota() || 0);
  if (remaining <= 0) {
    return { ok: false, error: 'MailApp daily quota exhausted (0 remaining).', remainingQuota: 0 };
  }
  var to = sanitizeHeaderField(payload.to);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    return { ok: false, error: 'Invalid recipient email address.' };
  }
  var otpCode = sanitizeHtmlText(String(payload.otpCode || '').replace(/[^0-9A-Za-z-]/g, '').slice(0, 12));
  if (!otpCode) {
    return { ok: false, error: 'OTP code is required.' };
  }
  var fullName = sanitizeHtmlText(neutralizeFormulaPrefix(String(payload.fullName || 'ውድ አባል').slice(0, 100)));
  var subject = sanitizeHeaderField(payload.subject || 'ደቂቀ መዊዕ ሰንበት ትምህርት ቤት - የይለፍ ቃል መቀየሪያ ኮድ (OTP)');

  var htmlBody =
    '<div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:24px;border:1px solid #e5e7eb;border-radius:12px;">' +
    '<h2 style="margin:0 0 12px;color:#0f172a;font-size:18px;">የይለፍ ቃል መቀየሪያ ማረጋገጫ ኮድ (OTP)</h2>' +
    '<p style="color:#334155;font-size:14px;">ሰላም ' + fullName + '፣</p>' +
    '<p style="color:#334155;font-size:14px;">የይለፍ ቃልዎን ለመቀየር የጠየቁት ባለ 6-አሃዝ የማረጋገጫ ኮድ ከታች ቀርቧል። ይህ ኮድ ከ10 ደቂቃ በኋላ ያልፋል፦</p>' +
    '<div style="margin:18px 0;padding:14px 20px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;text-align:center;font-size:28px;font-weight:700;letter-spacing:6px;color:#0f172a;">' +
    otpCode +
    '</div>' +
    '<p style="color:#64748b;font-size:12px;">ይህን ጥያቄ እርስዎ ካላቀረቡ እባክዎ ችላ ይበሉት እና የመለያዎን ደህንነት ይጠብቁ።</p>' +
    '</div>';

  MailApp.sendEmail({
    to: to,
    subject: subject,
    htmlBody: htmlBody,
    noReply: true
  });

  return {
    ok: true,
    sentTo: to,
    remainingQuota: Number(MailApp.getRemainingDailyQuota() || 0)
  };
}

function getTelegramConfigFromProps(payload) {
  var props = PropertiesService.getScriptProperties();
  var botToken = String((payload && payload.botToken) || props.getProperty('TELEGRAM_BOT_TOKEN') || '').trim();
  var chatId = String((payload && payload.chatId) || props.getProperty('TELEGRAM_STORAGE_CHAT_ID') || '').trim();
  return { botToken: botToken, chatId: chatId };
}

function markDriveFileSyncedToTelegram(fileId, telegramFileId) {
  try {
    PropertiesService.getScriptProperties().setProperty('SENBET_TG_SYNCED_' + fileId, String(telegramFileId || '1'));
  } catch (_) {}
}

function isDriveFileSyncedToTelegram(fileId) {
  try {
    return Boolean(PropertiesService.getScriptProperties().getProperty('SENBET_TG_SYNCED_' + fileId));
  } catch (_) {
    return false;
  }
}

function configureTelegram(payload) {
  var props = PropertiesService.getScriptProperties();
  if (payload && payload.clear === true) {
    props.deleteProperty('TELEGRAM_BOT_TOKEN');
    props.deleteProperty('TELEGRAM_STORAGE_CHAT_ID');
    props.deleteProperty('SENBET_UPLOAD_FOLDER_ID');
    props.setProperty('SENBET_TG_AUTO_SYNC', '0');
    removeTelegramFolderSyncTriggers();
    return { ok: true, cleared: true, configured: false, autoSyncEnabled: false };
  }
  var botToken = String((payload && payload.botToken) || '').trim();
  var chatId = String((payload && payload.chatId) || '').trim();
  var folderId = String((payload && payload.folderId) || '').trim();
  var autoSyncEnabled = payload && payload.autoSyncEnabled !== undefined ? Boolean(payload.autoSyncEnabled) : true;

  if (botToken) props.setProperty('TELEGRAM_BOT_TOKEN', botToken);
  if (chatId) props.setProperty('TELEGRAM_STORAGE_CHAT_ID', chatId);
  if (folderId) props.setProperty('SENBET_UPLOAD_FOLDER_ID', folderId);
  props.setProperty('SENBET_TG_AUTO_SYNC', autoSyncEnabled ? '1' : '0');

  if (autoSyncEnabled && (botToken || props.getProperty('TELEGRAM_BOT_TOKEN')) && (chatId || props.getProperty('TELEGRAM_STORAGE_CHAT_ID'))) {
    createTelegramFolderSyncTrigger();
  } else if (!autoSyncEnabled) {
    removeTelegramFolderSyncTriggers();
  }

  return {
    ok: true,
    configured: Boolean(props.getProperty('TELEGRAM_BOT_TOKEN') && props.getProperty('TELEGRAM_STORAGE_CHAT_ID')),
    folderId: getUploadFolderId(folderId),
    autoSyncEnabled: autoSyncEnabled
  };
}

function detectTelegramUploadMethod(fileName, mimeType, sizeBytes) {
  var lowerName = String(fileName || '').toLowerCase();
  var lowerMime = String(mimeType || '').toLowerCase();
  if ((/^image\/(jpeg|jpg|png|webp)$/.test(lowerMime) || /\.(jpe?g|png|webp)$/.test(lowerName)) && Number(sizeBytes || 0) <= 10 * 1024 * 1024) {
    return { endpoint: 'sendPhoto', field: 'photo' };
  }
  if (/^audio\//.test(lowerMime) || /\.(mp3|m4a|ogg|wav|aac|flac)$/.test(lowerName)) {
    return { endpoint: 'sendAudio', field: 'audio' };
  }
  if (/^video\//.test(lowerMime) || /\.(mp4|mov|webm|mkv)$/.test(lowerName)) {
    return { endpoint: 'sendVideo', field: 'video' };
  }
  return { endpoint: 'sendDocument', field: 'document' };
}

function extractTelegramFileIdFromResult(result) {
  if (!result) return null;
  if (result.document && result.document.file_id) return result.document.file_id;
  if (result.video && result.video.file_id) return result.video.file_id;
  if (result.audio && result.audio.file_id) return result.audio.file_id;
  if (result.voice && result.voice.file_id) return result.voice.file_id;
  if (result.animation && result.animation.file_id) return result.animation.file_id;
  if (result.photo && result.photo.length) {
    var largest = result.photo[result.photo.length - 1];
    if (largest && largest.file_id) return largest.file_id;
  }
  return null;
}

function relayDriveFileToTelegram(payload) {
  var fileId = String((payload && payload.fileId) || '').trim();
  var tg = getTelegramConfigFromProps(payload);
  var botToken = tg.botToken;
  var chatId = tg.chatId;
  var partName = safeFileName((payload && payload.fileName) || '');
  if (!fileId || !botToken || !chatId) {
    return { ok: false, error: 'fileId, botToken, and chatId are required for Telegram relay.' };
  }
  var file = DriveApp.getFileById(fileId);
  if (file.isTrashed()) {
    return { ok: false, error: 'Drive file is trashed.' };
  }
  if (!partName || partName === 'file') {
    partName = safeFileName(file.getName() || 'file.bin');
  }
  var size = Number(file.getSize() || 0);
  // Telegram Bot API getFile download limit: keep the relay at or below 20 MiB.
  if (size > 20 * 1024 * 1024) {
    return { ok: false, skipped: true, error: 'File exceeds Telegram 20 MiB relay limit; original remains in Google Drive.' };
  }
  var mimeType = String((payload && payload.mimeType) || file.getMimeType() || 'application/octet-stream');
  var blob = file.getBlob().setName(partName);
  var primaryMethod = detectTelegramUploadMethod(partName, mimeType, size);
  var attempts = [primaryMethod];
  if (primaryMethod.endpoint !== 'sendDocument') {
    attempts.push({ endpoint: 'sendDocument', field: 'document' });
  }

  var lastData = null;
  var lastHttp = 0;
  for (var i = 0; i < attempts.length; i++) {
    var methodCfg = attempts[i];
    var endpoint = 'https://api.telegram.org/bot' + encodeURIComponent(botToken) + '/' + methodCfg.endpoint;
    var postPayload = {
      chat_id: chatId,
      caption: partName
    };
    postPayload[methodCfg.field] = blob;
    var res = UrlFetchApp.fetch(endpoint, {
      method: 'post',
      payload: postPayload,
      muteHttpExceptions: true
    });
    lastHttp = res.getResponseCode();
    lastData = JSON.parse(res.getContentText() || '{}');
    if (lastData && lastData.ok && lastData.result) {
      var tgId = extractTelegramFileIdFromResult(lastData.result);
      var msgId = lastData.result.message_id ? Number(lastData.result.message_id) : null;
      if (tgId) {
        markDriveFileSyncedToTelegram(fileId, tgId);
      }
      return {
        ok: Boolean(tgId),
        telegramFileId: tgId,
        telegramMessageId: msgId,
        telegramBackedUpAt: new Date().toISOString(),
        fileName: partName,
        size: size
      };
    }
  }
  return {
    ok: false,
    error: (lastData && lastData.description) || ('Telegram relay HTTP ' + lastHttp)
  };
}

function syncDriveFolderToTelegram(payload) {
  var startedAt = Date.now();
  var tg = getTelegramConfigFromProps(payload || {});
  if (!tg.botToken || !tg.chatId) {
    return { ok: false, error: 'Telegram botToken and chatId are not configured.' };
  }
  var force = Boolean(payload && payload.force);
  var folderId = getUploadFolderId(payload && payload.folderId);
  var rootFolder = DriveApp.getFolderById(folderId);
  var folderIds = collectSubfolderIds(rootFolder);
  var maxPerRun = Number((payload && payload.limit) || 25);

  var scanned = 0;
  var uploaded = [];
  var skipped = [];
  var failed = [];

  for (var i = 0; i < folderIds.length; i++) {
    if (Date.now() - startedAt > EXECUTION_BUDGET_MS || uploaded.length >= maxPerRun) {
      break;
    }
    var currentFolder = DriveApp.getFolderById(folderIds[i]);
    var files = currentFolder.getFiles();
    while (files.hasNext()) {
      if (Date.now() - startedAt > EXECUTION_BUDGET_MS || uploaded.length >= maxPerRun) {
        break;
      }
      var file = files.next();
      if (file.isTrashed()) continue;
      scanned++;
      var fId = file.getId();
      var fName = file.getName();
      var fSize = Number(file.getSize() || 0);
      if (!force && isDriveFileSyncedToTelegram(fId)) {
        skipped.push({ fileId: fId, fileName: fName, reason: 'already_synced' });
        continue;
      }
      if (fSize <= 0 || fSize > 20 * 1024 * 1024) {
        skipped.push({ fileId: fId, fileName: fName, size: fSize, reason: fSize <= 0 ? 'empty_file' : 'exceeds_20mb_limit' });
        continue;
      }
      try {
        var relayRes = relayDriveFileToTelegram({
          fileId: fId,
          fileName: fName,
          mimeType: file.getMimeType(),
          botToken: tg.botToken,
          chatId: tg.chatId
        });
        if (relayRes && relayRes.ok && relayRes.telegramFileId) {
          uploaded.push({
            fileId: fId,
            fileName: fName,
            mimeType: file.getMimeType(),
            size: fSize,
            folderName: currentFolder.getName(),
            telegramFileId: relayRes.telegramFileId,
            telegramMessageId: relayRes.telegramMessageId || null,
            telegramBackedUpAt: relayRes.telegramBackedUpAt || null
          });
        } else {
          failed.push({ fileId: fId, fileName: fName, error: (relayRes && relayRes.error) || 'Relay failed' });
        }
      } catch (err) {
        failed.push({ fileId: fId, fileName: fName, error: String((err && err.message) || err) });
      }
    }
  }

  return {
    ok: true,
    folderId: folderId,
    scanned: scanned,
    uploadedCount: uploaded.length,
    skippedCount: skipped.length,
    failedCount: failed.length,
    uploaded: uploaded,
    skipped: skipped.slice(0, 50),
    failed: failed.slice(0, 50)
  };
}

function syncNewDriveFolderFilesToTelegram() {
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('SENBET_TG_AUTO_SYNC') === '0') return;
  var tg = getTelegramConfigFromProps({});
  if (!tg.botToken || !tg.chatId) return;
  return syncDriveFolderToTelegram({ limit: 20 });
}

function removeTelegramFolderSyncTriggers() {
  ScriptApp.getProjectTriggers().forEach(function(trigger) {
    if (trigger.getHandlerFunction() === 'syncNewDriveFolderFilesToTelegram') {
      ScriptApp.deleteTrigger(trigger);
    }
  });
}

function createTelegramFolderSyncTrigger() {
  removeTelegramFolderSyncTriggers();
  ScriptApp.newTrigger('syncNewDriveFolderFilesToTelegram').timeBased().everyMinutes(5).create();
}

function getOrCreateChildFolder(parentFolder, name) {
  var safeFolder = String(name || 'general').replace(/[\\/:"*?<>|]/g, '_').slice(0, 60) || 'general';
  var iter = parentFolder.getFoldersByName(safeFolder);
  if (iter.hasNext()) return iter.next();
  return parentFolder.createFolder(safeFolder);
}

function resolveTargetUploadFolderId(payload) {
  var rootId = getUploadFolderId(payload && payload.folderId);
  var deptId = payload && payload.deptId ? String(payload.deptId).trim() : '';
  var grade = payload && payload.grade ? String(payload.grade).trim() : '';
  if (!deptId && !grade) return rootId;
  try {
    var root = DriveApp.getFolderById(rootId);
    var tempRoot = root.getName() === 'Senbet_Temp_3Weeks' ? root : getOrCreateChildFolder(root, 'Senbet_Temp_3Weeks');
    var deptFolder = getOrCreateChildFolder(tempRoot, deptId || 'general');
    var gradeFolder = grade ? getOrCreateChildFolder(deptFolder, 'grade_' + grade) : deptFolder;
    return gradeFolder.getId();
  } catch (e) {
    return rootId;
  }
}

function createUploadSession(payload) {
  var fileName = safeFileName(payload.fileName);
  var mimeType = String(payload.mimeType || 'application/octet-stream');
  var fileSize = Number(payload.fileSize);
  if (!fileName || !Number.isSafeInteger(fileSize) || fileSize <= 0) {
    throw new Error('Invalid fileName or fileSize.');
  }

  var targetFolderId = resolveTargetUploadFolderId(payload);
  var metadata = {
    name: fileName,
    mimeType: mimeType,
    parents: [targetFolderId]
  };
  var endpoint = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,mimeType';
  var reqHeaders = {
    Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
    'X-Upload-Content-Type': mimeType,
    'X-Upload-Content-Length': String(fileSize)
  };
  var originRaw = String((payload && payload.origin) || '').trim();
  if (/^https?:\/\/[A-Za-z0-9.:-]+$/i.test(originRaw)) {
    reqHeaders.Origin = originRaw;
  }
  var response = UrlFetchApp.fetch(endpoint, {
    method: 'post',
    contentType: 'application/json; charset=utf-8',
    payload: JSON.stringify(metadata),
    headers: reqHeaders,
    muteHttpExceptions: true
  });
  var status = response.getResponseCode();
  var headers = response.getHeaders();
  var uploadUrl = headers.Location || headers.location || '';
  if (status < 200 || status >= 300 || !uploadUrl) {
    throw new Error('Drive resumable session request failed (' + status + '): ' + response.getContentText());
  }
  return { ok: true, uploadUrl: String(uploadUrl), folderId: targetFolderId };
}

function uploadBase64(payload) {
  var fileName = safeFileName(payload.fileName);
  var mimeType = String(payload.mimeType || 'application/octet-stream');
  var base64 = String(payload.base64 || '');
  if (!fileName || !base64) throw new Error('fileName and base64 are required.');
  var targetFolderId = resolveTargetUploadFolderId(payload);
  var bytes = Utilities.base64Decode(base64);
  var blob = Utilities.newBlob(bytes, mimeType, fileName);
  var file = DriveApp.getFolderById(targetFolderId).createFile(blob);
  var telegramFileId = null;
  var telegramMessageId = null;
  var telegramBackedUpAt = null;
  var telegramError = null;
  if (payload.autoRelayToTelegram !== false) {
    var tg = getTelegramConfigFromProps(payload);
    if (tg.botToken && tg.chatId && Number(file.getSize() || 0) <= 20 * 1024 * 1024) {
      try {
        var relayRes = relayDriveFileToTelegram({
          fileId: file.getId(),
          fileName: file.getName(),
          mimeType: mimeType,
          botToken: tg.botToken,
          chatId: tg.chatId
        });
        if (relayRes && relayRes.ok && relayRes.telegramFileId) {
          telegramFileId = relayRes.telegramFileId;
          telegramMessageId = relayRes.telegramMessageId || null;
          telegramBackedUpAt = relayRes.telegramBackedUpAt || null;
        } else if (relayRes && relayRes.error) {
          telegramError = relayRes.error;
        }
      } catch (tgErr) {
        telegramError = String((tgErr && tgErr.message) || tgErr);
      }
    }
  }
  return {
    ok: true,
    fileId: file.getId(),
    name: file.getName(),
    mimeType: file.getMimeType(),
    folderId: targetFolderId,
    telegramFileId: telegramFileId,
    telegramMessageId: telegramMessageId,
    telegramBackedUpAt: telegramBackedUpAt,
    telegramError: telegramError
  };
}

function isDescendantOfUploadFolder(file, rootFolderId) {
  var queue = [];
  var parents = file.getParents();
  while (parents.hasNext()) queue.push(parents.next());
  var depth = 0;
  while (queue.length > 0 && depth < 12) {
    var nextQueue = [];
    for (var i = 0; i < queue.length; i++) {
      if (queue[i].getId() === rootFolderId) return true;
      var gp = queue[i].getParents();
      while (gp.hasNext()) nextQueue.push(gp.next());
    }
    queue = nextQueue;
    depth++;
  }
  return false;
}

function trashUploadedFile(fileId, folderId) {
  var file;
  try {
    file = DriveApp.getFileById(fileId);
  } catch (err) {
    if (isDriveNotFoundError(err)) return;
    throw err;
  }
  if (file.isTrashed()) return;
  var targetRootId = getUploadFolderId(folderId);
  var defaultRootId = getUploadFolderId();
  if (!isDescendantOfUploadFolder(file, targetRootId) && (targetRootId === defaultRootId || !isDescendantOfUploadFolder(file, defaultRootId))) {
    throw new Error('Refusing to trash a file outside the configured SENBET upload folder.');
  }
  file.setTrashed(true);
}

function collectSubfolderIds(rootFolder) {
  var ids = [rootFolder.getId()];
  var queue = [rootFolder];
  while (queue.length > 0) {
    var folder = queue.shift();
    var subIter = folder.getFolders();
    while (subIter.hasNext()) {
      var sub = subIter.next();
      ids.push(sub.getId());
      queue.push(sub);
    }
  }
  return ids;
}

function cleanupExpiredFiles() {
  var startedAt = Date.now();
  var cutoff = startedAt - EXPIRATION_DAYS * 24 * 60 * 60 * 1000;
  var props = PropertiesService.getScriptProperties();
  var continuationToken = props.getProperty(CONTINUATION_PROP_KEY);
  var trashed = 0;

  // Use DriveApp.continueFileIterator when continuing a previous batch
  var files = continuationToken
    ? DriveApp.continueFileIterator(continuationToken)
    : DriveApp.searchFiles('trashed = false');

  var rootId = getUploadFolderId();
  var folderIds = {};
  var collected = collectSubfolderIds(DriveApp.getFolderById(rootId));
  for (var i = 0; i < collected.length; i++) folderIds[collected[i]] = true;

  while (files.hasNext()) {
    if (Date.now() - startedAt > EXECUTION_BUDGET_MS) {
      props.setProperty(CONTINUATION_PROP_KEY, files.getContinuationToken());
      Logger.log('SENBET cleanup paused safely before 6-min limit; trashed ' + trashed + ' so far.');
      return trashed;
    }
    var file = files.next();
    if (file.getDateCreated().getTime() < cutoff) {
      var parents = file.getParents();
      var inSenbet = false;
      while (parents.hasNext()) {
        if (folderIds[parents.next().getId()]) {
          inSenbet = true;
          break;
        }
      }
      if (inSenbet) {
        file.setTrashed(true);
        trashed++;
      }
    }
  }
  props.deleteProperty(CONTINUATION_PROP_KEY);
  Logger.log('SENBET cleanup completed: trashed ' + trashed + ' expired files.');
  return trashed;
}

function createDailyCleanupTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(trigger) {
    if (trigger.getHandlerFunction() === 'cleanupExpiredFiles') {
      ScriptApp.deleteTrigger(trigger);
    }
  });
  ScriptApp.newTrigger('cleanupExpiredFiles').timeBased().everyDays(1).create();
}

function getUploadFolderId(overrideFolderId) {
  var override = String(overrideFolderId || '').trim();
  if (override) return override;
  var propId = String(PropertiesService.getScriptProperties().getProperty('SENBET_UPLOAD_FOLDER_ID') || '').trim();
  if (propId) return propId;
  if (!UPLOAD_FOLDER_ID || UPLOAD_FOLDER_ID.indexOf('PASTE_') === 0) {
    throw new Error('Set UPLOAD_FOLDER_ID in Code.gs before using SENBET uploads.');
  }
  return UPLOAD_FOLDER_ID;
}

function safeFileName(value) {
  return String(value || 'file').split(/[\\/]/).pop().replace(/[\r\n"]/g, '_');
}

function jsonOutput(value) {
  return ContentService.createTextOutput(JSON.stringify(value))
    .setMimeType(ContentService.MimeType.JSON);
}
