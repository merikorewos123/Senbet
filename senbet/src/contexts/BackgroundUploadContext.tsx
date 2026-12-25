import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  apiFetch,
  checkDedupHashes,
  commitMaterialsBatch,
  commitResourcesBatch,
  getUploadConfig,
  registerDirectTeleDriveUpload,
  shouldAutoFallbackToPortal,
  uploadOriginalAndTelegramSegments,
} from '../utils/api';
import { generateCompanionPdfForHeavyOffice, isHighRamDesktop, remuxCompanionMp4IfNeeded } from '../utils/companionRendition';
import type {
  BackgroundUploadJob,
  DepartmentId,
  DepartmentMaterial,
  DepartmentReport,
  DivisionId,
  EducationalResource,
  UploadQueueItem,
  UserRecord,
} from '../types';

export const BACKGROUND_UPLOAD_COMMITTED_EVENT = 'senbet:background-upload-committed';

export interface BackgroundUploadCommittedDetail {
  kind: 'report' | 'resource' | 'material';
  report?: DepartmentReport;
  items?: Array<EducationalResource | DepartmentMaterial>;
}

export interface EnqueueReportPayload {
  title: string;
  content: string;
  file: File | null;
  department?: string | null;
  userId: number;
}

export interface EnqueueBatchPayload {
  mode: 'resources' | 'materials';
  currentUser: UserRecord;
  items: UploadQueueItem[];
  batchTitle: string;
  batchDescription: string;
  targetDivision: 'all' | DivisionId;
  targetGrade: string;
  targetDept: DepartmentId;
}

interface ReportRuntime {
  kind: 'report';
  payload: EnqueueReportPayload;
  uploadedFile?: Record<string, any> | null;
  controller?: AbortController;
  paused?: boolean;
  cancelled?: boolean;
}

interface BatchRuntime {
  kind: 'batch';
  payload: EnqueueBatchPayload;
  items: UploadQueueItem[];
  controllers: Map<string, AbortController>;
  paused?: boolean;
  cancelled?: boolean;
}

type JobRuntime = ReportRuntime | BatchRuntime;

interface BackgroundUploadContextValue {
  jobs: BackgroundUploadJob[];
  enqueueReportUpload: (payload: EnqueueReportPayload) => string;
  enqueueBatchUpload: (payload: EnqueueBatchPayload) => string;
  pauseJob: (jobId: string) => void;
  resumeJob: (jobId: string) => void;
  retryJob: (jobId: string) => void;
  cancelJob: (jobId: string) => void;
  clearCompletedJobs: () => void;
  registerForegroundActivity: (active: boolean) => void;
}

const BackgroundUploadContext = createContext<BackgroundUploadContextValue | null>(null);

const ACTIVE_STATUSES = new Set<BackgroundUploadJob['status']>([
  'queued',
  'preparing',
  'uploading',
  'retrying',
  'throttled',
  'committing',
]);

let tdClientCache: Promise<typeof import('../utils/teledriveClient')> | null = null;
function loadTdClient() {
  if (!tdClientCache) {
    tdClientCache = import('../utils/teledriveClient');
  }
  return tdClientCache;
}

export function BackgroundUploadProvider({ children }: { children: React.ReactNode }) {
  const [jobs, setJobs] = useState<BackgroundUploadJob[]>([]);
  const [foregroundBusyCount, setForegroundBusyCount] = useState(0);
  const runtimesRef = useRef<Map<string, JobRuntime>>(new Map());
  const jobsRef = useRef<BackgroundUploadJob[]>([]);
  jobsRef.current = jobs;

  const hasActiveUploads =
    foregroundBusyCount > 0 || jobs.some((j) => ACTIVE_STATUSES.has(j.status));

  // Tab-close / refresh guard while any upload is actively transferring
  useEffect(() => {
    if (typeof window === 'undefined' || !hasActiveUploads) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [hasActiveUploads]);

  const registerForegroundActivity = useCallback((active: boolean) => {
    setForegroundBusyCount((prev) => Math.max(0, prev + (active ? 1 : -1)));
  }, []);

  const updateJob = useCallback(
    (jobId: string, patch: Partial<BackgroundUploadJob> | ((prev: BackgroundUploadJob) => BackgroundUploadJob)) => {
      setJobs((prev) =>
        prev.map((j) => {
          if (j.id !== jobId) return j;
          return typeof patch === 'function' ? patch(j) : { ...j, ...patch };
        })
      );
    },
    []
  );

  const emitCommitted = useCallback((detail: BackgroundUploadCommittedDetail) => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent(BACKGROUND_UPLOAD_COMMITTED_EVENT, { detail }));
  }, []);

  const runReportJob = useCallback(
    async (jobId: string) => {
      const rt = runtimesRef.current.get(jobId);
      if (!rt || rt.kind !== 'report' || rt.cancelled) return;
      rt.paused = false;
      const controller = new AbortController();
      rt.controller = controller;
      const { title, content, file, department, userId } = rt.payload;

      const sampleWindow: Array<{ ts: number; loaded: number }> = [];
      const calcRelayRate = (loaded: number, total: number) => {
        const now = Date.now();
        sampleWindow.push({ ts: now, loaded });
        while (sampleWindow.length > 0 && now - sampleWindow[0].ts > 4000) {
          sampleWindow.shift();
        }
        if (sampleWindow.length < 2) return { speed: 0, eta: null as number | null };
        const first = sampleWindow[0];
        const span = Math.max(0.5, (now - first.ts) / 1000);
        const speed = Math.max(0, Math.round((loaded - first.loaded) / span));
        const rem = Math.max(0, total - loaded);
        return { speed, eta: speed > 1024 ? Math.ceil(rem / speed) : null };
      };

      try {
        let uploadedFile = rt.uploadedFile || null;

        if (file && !uploadedFile) {
          updateJob(jobId, {
            status: 'preparing',
            statusDetail: 'ግንኙነት በመፈተሽ ላይ...',
            errorMessage: undefined,
          });

          const TELEGRAM_BOT_MAX_BYTES = 20 * 1024 * 1024;
          const tdClient = await loadTdClient().catch(() => null);
          let tdState: { connected: boolean; error?: string; authExpired?: boolean } = tdClient
            ? tdClient.getBrowserTeleDriveState()
            : { connected: false };
          if (!tdState.connected && tdClient) {
            tdState = await tdClient.reconnectBrowserTeleDriveSilent(userId).catch((e: any) => ({
              connected: false,
              error: String(e?.message || ''),
            }));
          }

          if (file.size > TELEGRAM_BOT_MAX_BYTES && !tdState.connected) {
            throw new Error(
              tdState.error
                ? `ከBrowser-Direct Telegram Vault ጋር መገናኘት አልተቻለም: ${tdState.error}`
                : tdState.authExpired
                  ? 'የTelegram Vault (OTP) ክፍለ-ጊዜ ጊዜው አልፏል። እባክዎ በAdmin Settings → Telegram Vault በOTP እንደገና ይግቡ።'
                  : 'ከ20 MB በላይ የሆኑ ፋይሎች (እስከ 2 GB) በBrowser-Direct Telegram Vault (OTP) መጫን አለባቸው። እባክዎ በAdmin Settings → Telegram Vault በOTP ይግቡ።'
            );
          }

          let directRef: Record<string, any> | null = null;
          if (tdState.connected && tdClient) {
            try {
              const remoteRef = await tdClient.uploadFileDirectBrowserMtproto({
                file,
                signal: controller.signal,
                onProgress: (info) => {
                  updateJob(jobId, {
                    status:
                      info.status === 'throttled'
                        ? 'throttled'
                        : info.status === 'retrying'
                          ? 'retrying'
                          : 'uploading',
                    uploadedBytes: info.loadedBytes,
                    percent: Math.min(96, info.percent),
                    speedBytesPerSec: info.speedBytesPerSec || 0,
                    etaSeconds: info.etaSeconds ?? null,
                    activeStreams: info.activeStreams || 1,
                    retryCount: info.retryCount || 0,
                    networkHint: info.networkHint,
                    statusDetail: info.statusText || 'በመጫን ላይ...',
                  });
                },
              });
              updateJob(jobId, {
                status: 'committing',
                percent: 97,
                statusDetail: 'ፋይሉን በማስመዝገብ ላይ...',
              });
              directRef = await registerDirectTeleDriveUpload({
                ...remoteRef,
                deptId: department || undefined,
              });
            } catch (mtErr: any) {
              const mtMsg = String(mtErr?.message || '');
              const isMtAuthExpired = Boolean(
                mtErr?.authExpired ||
                  mtErr?.code === 'MTPROTO_AUTH_UNREGISTERED' ||
                  /AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION_REVOKED/i.test(mtMsg)
              );
              if (
                file.size > TELEGRAM_BOT_MAX_BYTES ||
                rt.paused ||
                rt.cancelled ||
                /Paused|Cancelled|abort/i.test(mtMsg) ||
                (!isMtAuthExpired && mtErr && !shouldAutoFallbackToPortal(mtErr) && mtErr?.status != null)
              ) {
                throw mtErr;
              }
              sampleWindow.length = 0;
            }
          }

          if (!directRef) {
            const relayRes = await uploadOriginalAndTelegramSegments(
              file,
              (pct, loaded = 0, total = file.size, st) => {
                const { speed, eta } = calcRelayRate(loaded, total);
                updateJob(jobId, {
                  status: 'uploading',
                  percent: Math.min(96, pct),
                  uploadedBytes: Math.min(file.size, loaded),
                  speedBytesPerSec: speed,
                  etaSeconds: eta,
                  activeStreams: 1,
                  networkHint: 'Telegram Relay',
                  statusDetail: st || 'ወደ Telegram በመጫን ላይ...',
                });
              },
              {
                deptId: department || undefined,
                storageMode: 'teledrive',
                allowLargeTeledrive: true,
                signal: controller.signal,
              }
            );
            const { splitWarning: _w, telegramPartCount: _c, ...cleanRecord } = relayRes as Record<string, any>;
            uploadedFile = cleanRecord;
          } else {
            uploadedFile = directRef;
          }
          rt.uploadedFile = uploadedFile;
        }

        if (rt.cancelled) return;
        updateJob(jobId, {
          status: 'committing',
          percent: 98,
          statusDetail: 'ሪፖርቱን በማስቀመጥ ላይ...',
        });

        const res = await apiFetch<{ report?: DepartmentReport }>('/api/reports', {
          method: 'POST',
          body: JSON.stringify({
            title,
            content,
            ...(uploadedFile || {}),
          }),
        });

        if (rt.cancelled) return;
        updateJob(jobId, (prev) => ({
          ...prev,
          status: 'done',
          completedFiles: prev.fileCount,
          uploadedBytes: prev.totalBytes,
          percent: 100,
          speedBytesPerSec: 0,
          etaSeconds: null,
          canPauseResume: false,
          completedAt: Date.now(),
          statusDetail: 'ሪፖርቱ በተሳካ ሁኔታ ተልኳል።',
          networkHint: undefined,
        }));
        emitCommitted({ kind: 'report', report: res?.report });
      } catch (err: any) {
        const msg = String(err?.message || '');
        if (rt.cancelled) return;
        if (rt.paused || /Paused|Cancelled|abort/i.test(msg)) {
          updateJob(jobId, {
            status: 'paused',
            speedBytesPerSec: 0,
            etaSeconds: null,
            statusDetail: 'ቆሟል (Paused)',
          });
          return;
        }
        updateJob(jobId, {
          status: 'error',
          speedBytesPerSec: 0,
          etaSeconds: null,
          statusDetail: 'ስህተት ተከስቷል',
          errorMessage: msg || 'ሪፖርቱን መላክ አልተቻለም።',
        });
      } finally {
        rt.controller = undefined;
      }
    },
    [emitCommitted, updateJob]
  );

  const runBatchJob = useCallback(
    async (jobId: string) => {
      const rt = runtimesRef.current.get(jobId);
      if (!rt || rt.kind !== 'batch' || rt.cancelled) return;
      rt.paused = false;
      const { mode, currentUser, batchTitle, batchDescription, targetDivision, targetGrade, targetDept } =
        rt.payload;
      const items = rt.items;
      const totalBytes = items.reduce((s, it) => s + it.size, 0);

      const syncAggregate = (overrideStatus?: BackgroundUploadJob['status'], overrideDetail?: string) => {
        if (rt.cancelled) return;
        let sumUploaded = 0;
        let sumSpeed = 0;
        let completedFiles = 0;
        let maxStreams = 0;
        let activeHint: string | undefined;
        let hasRetrying = false;
        let hasThrottled = false;

        for (const it of items) {
          if (it.status === 'done') {
            sumUploaded += it.size;
            completedFiles += 1;
          } else {
            sumUploaded += Math.min(it.size, it.uploadedBytes || 0);
            sumSpeed += it.speedBytesPerSec || 0;
            if ((it.activeStreams || 0) > maxStreams) maxStreams = it.activeStreams || 0;
            if (it.networkHint) activeHint = it.networkHint;
            if (it.status === 'retrying') hasRetrying = true;
            if (it.status === 'throttled') hasThrottled = true;
          }
        }
        const pct = totalBytes > 0 ? Math.min(97, Math.round((sumUploaded / totalBytes) * 97)) : 0;
        const remainingBytes = Math.max(0, totalBytes - sumUploaded);
        const eta = sumSpeed > 1024 ? Math.ceil(remainingBytes / sumSpeed) : null;
        const nextStatus: BackgroundUploadJob['status'] =
          overrideStatus ||
          (hasThrottled ? 'throttled' : hasRetrying ? 'retrying' : 'uploading');

        updateJob(jobId, {
          status: nextStatus,
          completedFiles,
          uploadedBytes: Math.min(totalBytes, sumUploaded),
          percent: pct,
          speedBytesPerSec: sumSpeed,
          etaSeconds: eta,
          activeStreams: maxStreams,
          networkHint: activeHint,
          statusDetail:
            overrideDetail ||
            (hasThrottled
              ? 'Telegram ፍጥነት ገደብ — በራሱ ይቀጥላል'
              : hasRetrying
                ? 'ኔትወርክ ተቋርጧል — በራሱ እየሞከረ ነው...'
                : `${completedFiles}/${items.length} ፋይል · በመጫን ላይ`),
          errorMessage: undefined,
        });
      };

      try {
        updateJob(jobId, {
          status: 'preparing',
          statusDetail: 'ፋይሎችን በማዘጋጀት ላይ...',
          errorMessage: undefined,
        });

        const tdClient = await loadTdClient().catch(() => null);
        let currentTd = tdClient ? tdClient.getBrowserTeleDriveState() : { connected: false };
        if (!currentTd.connected && tdClient) {
          currentTd = await tdClient
            .reconnectBrowserTeleDriveSilent(currentUser.id)
            .catch(() => ({ connected: false }));
        }

        const readyItems = items.filter((it) => it.status !== 'done');
        const hashesToCheck: string[] = [];

        if (currentTd.connected && tdClient) {
          for (const it of readyItems) {
            if (rt.paused || rt.cancelled) break;
            if (!it.sha256Hash) {
              try {
                const hashCtrl = new AbortController();
                rt.controllers.set(it.id, hashCtrl);
                it.status = 'hashing';
                syncAggregate('preparing', `SHA-256 በማረጋገጥ ላይ (${it.name})...`);
                const h = await tdClient.streamHashFileSha256(
                  it.file,
                  (pct) => {
                    syncAggregate('preparing', `Hashing ${pct}% · ${it.name}`);
                  },
                  hashCtrl.signal
                );
                it.sha256Hash = h;
                rt.controllers.delete(it.id);
              } catch {
                rt.controllers.delete(it.id);
                if (rt.paused || rt.cancelled) throw new Error('Paused');
              }
            }
            if (it.sha256Hash) hashesToCheck.push(it.sha256Hash);
          }
        }

        const dedupMatches =
          hashesToCheck.length > 0
            ? await checkDedupHashes(hashesToCheck).catch(() => ({} as Record<string, any>))
            : {};

        const uploadCfg = currentTd.connected ? null : await getUploadConfig().catch(() => null);
        const usesWorkerRelay = uploadCfg?.runtime === 'cloudflare-worker';
        const concurrency = currentTd.connected ? 3 : usesWorkerRelay ? 1 : 2;
        let cursor = 0;
        const itemErrors: string[] = [];

        const processOne = async (item: UploadQueueItem) => {
          if (item.status === 'done' && item.result) return;
          if (rt.paused || rt.cancelled) return;
          const ctrl = new AbortController();
          rt.controllers.set(item.id, ctrl);

          const sampleWin: Array<{ ts: number; loaded: number }> = [];
          const calcRate = (loaded: number, total: number) => {
            const now = Date.now();
            sampleWin.push({ ts: now, loaded });
            while (sampleWin.length > 0 && now - sampleWin[0].ts > 4000) sampleWin.shift();
            if (sampleWin.length < 2) return 0;
            const span = Math.max(0.5, (now - sampleWin[0].ts) / 1000);
            return Math.max(0, Math.round((loaded - sampleWin[0].loaded) / span));
          };

          try {
            let sha256Hash = item.sha256Hash;
            let dedupHit = sha256Hash ? dedupMatches[sha256Hash] : undefined;

            if (currentTd.connected && tdClient) {
              try {
                if (!sha256Hash) {
                  sha256Hash = await tdClient.streamHashFileSha256(item.file, () => {}, ctrl.signal);
                  item.sha256Hash = sha256Hash;
                }
                if (!dedupHit) {
                  const singleDedup = await checkDedupHashes([sha256Hash]).catch(() => ({} as Record<string, any>));
                  dedupHit = singleDedup[sha256Hash];
                }
                if (dedupHit && (dedupHit.teledriveFileId || dedupHit.remoteMsgId)) {
                  const reg = await registerDirectTeleDriveUpload({
                    uploadId: crypto.randomUUID(),
                    originalFileName: item.name,
                    mimeType: item.mimeType,
                    fileSize: item.size,
                    teledriveFileId: dedupHit.teledriveFileId,
                    remoteChannelId: dedupHit.remoteChannelId,
                    remoteMsgId: dedupHit.remoteMsgId,
                    previewMsgId: dedupHit.previewMsgId ?? null,
                    sha256Hash,
                    providerId: 'TELEDRIVE',
                    providerEdition: dedupHit.providerEdition || 'senapati484',
                    deptId: mode === 'materials' ? targetDept : undefined,
                    grade: mode === 'resources' && targetGrade ? targetGrade : undefined,
                  });
                  item.uploadedBytes = item.size;
                  item.completedParts = item.totalParts;
                  item.percent = 100;
                  item.speedBytesPerSec = 0;
                  item.status = 'done';
                  item.result = reg;
                  syncAggregate();
                  return;
                }

                let previewMsgId: number | null = null;
                if (isHighRamDesktop()) {
                  const ext = (item.name.toLowerCase().split('.').pop() || '').trim();
                  if (['docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt'].includes(ext) && item.size > 40 * 1024 * 1024) {
                    const pdfComp = await generateCompanionPdfForHeavyOffice(item.file);
                    if (pdfComp) {
                      previewMsgId = await tdClient
                        .uploadCompanionBufferDirect({
                          buffer: pdfComp.buffer,
                          fileName: pdfComp.fileName,
                          mimeType: pdfComp.mimeType,
                          channelId: currentTd.channelId,
                        })
                        .catch(() => null);
                    }
                  } else if (item.category === 'video' && item.size <= 80 * 1024 * 1024) {
                    const probe = await tdClient.probeMediaWithMediabunny(item.file).catch(() => null);
                    if (probe?.needsRemux) {
                      const mp4Comp = await remuxCompanionMp4IfNeeded(item.file);
                      if (mp4Comp) {
                        previewMsgId = await tdClient
                          .uploadCompanionBufferDirect({
                            buffer: mp4Comp.buffer,
                            fileName: mp4Comp.fileName,
                            mimeType: mp4Comp.mimeType,
                            channelId: currentTd.channelId,
                          })
                          .catch(() => null);
                      }
                    }
                  }
                }

                const remoteRef = await tdClient.uploadFileDirectBrowserMtproto({
                  file: item.file,
                  sha256Hash,
                  previewMsgId,
                  signal: ctrl.signal,
                  onProgress: (info) => {
                    item.status = info.status === 'throttled' ? 'throttled' : info.status === 'retrying' ? 'retrying' : 'uploading';
                    item.uploadedBytes = info.loadedBytes;
                    item.completedParts = info.completedParts;
                    item.percent = info.percent;
                    item.speedBytesPerSec = info.speedBytesPerSec || 0;
                    item.etaSeconds = info.etaSeconds ?? null;
                    item.activeStreams = info.activeStreams;
                    item.networkHint = info.networkHint;
                    if (info.retryCount) {
                      updateJob(jobId, (prev) => ({ ...prev, retryCount: Math.max(prev.retryCount, info.retryCount || 0) }));
                    }
                    syncAggregate();
                  },
                });

                const reg = await registerDirectTeleDriveUpload({
                  ...remoteRef,
                  deptId: mode === 'materials' ? targetDept : undefined,
                  grade: mode === 'resources' && targetGrade ? targetGrade : undefined,
                });

                item.uploadedBytes = item.size;
                item.completedParts = item.totalParts;
                item.percent = 100;
                item.speedBytesPerSec = 0;
                item.status = 'done';
                item.result = reg;
                syncAggregate();
                return;
              } catch (mtErr: any) {
                const mtMsg = String(mtErr?.message || '');
                const isMtAuthExpired = Boolean(
                  mtErr?.authExpired ||
                    mtErr?.code === 'MTPROTO_AUTH_UNREGISTERED' ||
                    /AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION_REVOKED/i.test(mtMsg)
                );
                const isLarge = item.file.size > 20 * 1024 * 1024;
                if (
                  isLarge ||
                  rt.paused ||
                  rt.cancelled ||
                  /Paused|Cancelled|abort/i.test(mtMsg) ||
                  (!isMtAuthExpired && mtErr && !shouldAutoFallbackToPortal(mtErr) && mtErr?.status != null)
                ) {
                  throw mtErr;
                }
              }
            }

            if (item.file.size > 20 * 1024 * 1024 && currentTd.error) {
              throw new Error(`ከBrowser-Direct Telegram Vault ጋር መገናኘት አልተቻለም: ${currentTd.error}`);
            }

            item.status = 'uploading';
            const uploaded = await uploadOriginalAndTelegramSegments(
              item.file,
              (pct, loaded = 0) => {
                item.status = 'uploading';
                item.uploadedBytes = Math.min(item.size, loaded);
                item.percent = Math.min(98, pct);
                item.speedBytesPerSec = calcRate(loaded, item.size);
                item.networkHint = 'Telegram Relay';
                syncAggregate();
              },
              {
                deptId: mode === 'materials' ? targetDept : undefined,
                grade: mode === 'resources' && targetGrade ? Number(targetGrade) : undefined,
                allowLargeTeledrive: true,
                storageMode: 'teledrive',
                signal: ctrl.signal,
              }
            );

            item.uploadedBytes = item.size;
            item.completedParts = item.totalParts;
            item.percent = 100;
            item.speedBytesPerSec = 0;
            item.status = 'done';
            item.result = {
              uploadId: uploaded.uploadId,
              originalFileName: uploaded.originalFileName,
              mimeType: uploaded.mimeType,
              fileSize: item.size,
              teledriveFileId: uploaded.teledriveFileId ?? null,
              providerId: uploaded.providerId ?? undefined,
              providerEdition: uploaded.providerEdition ?? undefined,
              sha256Hash: sha256Hash ?? null,
            };
            syncAggregate();
          } catch (err: any) {
            const msg = String(err?.message || '');
            if (rt.paused || rt.cancelled || /Paused|Cancelled|abort/i.test(msg)) {
              item.status = 'paused';
              item.speedBytesPerSec = 0;
              return;
            }
            item.status = 'error';
            item.speedBytesPerSec = 0;
            item.errorText = msg || 'Upload failed';
            itemErrors.push(item.errorText);
          } finally {
            rt.controllers.delete(item.id);
          }
        };

        const worker = async () => {
          while (cursor < readyItems.length) {
            if (rt.paused || rt.cancelled) break;
            const next = readyItems[cursor++];
            if (next) await processOne(next);
          }
        };

        await Promise.all(
          Array.from({ length: Math.min(concurrency, Math.max(1, readyItems.length)) }, () => worker())
        );

        if (rt.cancelled) return;
        if (rt.paused) {
          updateJob(jobId, {
            status: 'paused',
            speedBytesPerSec: 0,
            etaSeconds: null,
            statusDetail: 'ቆሟል (Paused)',
          });
          return;
        }

        const unfinished = items.filter((it) => it.status !== 'done' || !it.result);
        if (unfinished.length > 0) {
          throw new Error(itemErrors[0] || unfinished[0].errorText || 'አንዳንድ ፋይሎች መጫን አልተሳኩም።');
        }

        updateJob(jobId, {
          status: 'committing',
          percent: 98,
          speedBytesPerSec: 0,
          etaSeconds: null,
          statusDetail: 'መዝገቡን በማስቀመጥ ላይ...',
        });

        const firstStem = items[0].name.replace(/\.[^/.]+$/, '').trim() || items[0].name;
        const resolvedTitle =
          batchTitle.trim() ||
          (items.length > 1 ? `${firstStem} (+${items.length - 1})` : firstStem);
        const groupId = items.length > 1 ? `batch_${crypto.randomUUID().slice(0, 12)}` : null;

        const manifestItems = items.map((item) => ({
          uploadId: item.result!.uploadId,
          originalFileName: item.result!.originalFileName || item.name,
          fileName: item.name,
          mimeType: item.result!.mimeType || item.mimeType,
          fileSize: item.size,
          teledriveFileId: item.result!.teledriveFileId ?? null,
          remoteChannelId: item.result!.remoteChannelId ?? null,
          remoteMsgId: item.result!.remoteMsgId ?? null,
          previewMsgId: item.result!.previewMsgId ?? null,
          sha256Hash: item.sha256Hash ?? item.result!.sha256Hash ?? null,
          providerId: item.result!.providerId ?? undefined,
          providerEdition: item.result!.providerEdition ?? undefined,
          partLabel: item.name,
        }));

        let createdRecords: Array<EducationalResource | DepartmentMaterial> = [];
        if (mode === 'resources') {
          const res = await commitResourcesBatch({
            title: resolvedTitle,
            description: batchDescription.trim(),
            targetDivision,
            targetGrade: targetGrade || null,
            groupId,
            items: manifestItems,
          });
          createdRecords = res.resources || [];
        } else {
          const deptVal =
            currentUser.role === 'dept_head' ? currentUser.department || targetDept : targetDept;
          const res = await commitMaterialsBatch({
            title: resolvedTitle,
            description: batchDescription.trim(),
            department: deptVal,
            deptId: deptVal,
            groupId,
            items: manifestItems,
          });
          createdRecords = res.materials || [];
        }

        if (rt.cancelled) return;
        updateJob(jobId, {
          status: 'done',
          completedFiles: items.length,
          uploadedBytes: totalBytes,
          percent: 100,
          speedBytesPerSec: 0,
          etaSeconds: null,
          canPauseResume: false,
          completedAt: Date.now(),
          statusDetail: `${createdRecords.length || items.length} ፋይል በተሳካ ሁኔታ ተመዝግቧል።`,
          networkHint: undefined,
        });
        emitCommitted({
          kind: mode === 'resources' ? 'resource' : 'material',
          items: createdRecords,
        });
      } catch (err: any) {
        const msg = String(err?.message || '');
        if (rt.cancelled) return;
        if (rt.paused || /Paused|Cancelled|abort/i.test(msg)) {
          updateJob(jobId, {
            status: 'paused',
            speedBytesPerSec: 0,
            etaSeconds: null,
            statusDetail: 'ቆሟል (Paused)',
          });
          return;
        }
        updateJob(jobId, {
          status: 'error',
          speedBytesPerSec: 0,
          etaSeconds: null,
          statusDetail: 'ስህተት ተከስቷል',
          errorMessage: msg || 'ፋይሉን መጫን አልተቻለም።',
        });
      } finally {
        rt.controllers.clear();
      }
    },
    [emitCommitted, updateJob]
  );

  const enqueueReportUpload = useCallback(
    (payload: EnqueueReportPayload) => {
      const jobId = `bg_${crypto.randomUUID().slice(0, 12)}`;
      const totalBytes = payload.file?.size || 0;
      const job: BackgroundUploadJob = {
        id: jobId,
        kind: 'report',
        title: payload.title.trim() || payload.file?.name || 'ሪፖርት',
        fileCount: payload.file ? 1 : 0,
        completedFiles: 0,
        totalBytes,
        uploadedBytes: 0,
        percent: 0,
        speedBytesPerSec: 0,
        etaSeconds: null,
        activeStreams: 0,
        status: 'queued',
        statusDetail: 'በዝግጅት ላይ...',
        retryCount: 0,
        canPauseResume: Boolean(payload.file),
        createdAt: Date.now(),
      };
      runtimesRef.current.set(jobId, { kind: 'report', payload });
      setJobs((prev) => [job, ...prev]);
      void runReportJob(jobId);
      return jobId;
    },
    [runReportJob]
  );

  const enqueueBatchUpload = useCallback(
    (payload: EnqueueBatchPayload) => {
      const jobId = `bg_${crypto.randomUUID().slice(0, 12)}`;
      const clonedItems = payload.items.map((it) => ({ ...it }));
      const totalBytes = clonedItems.reduce((s, it) => s + it.size, 0);
      const firstStem = clonedItems[0]?.name.replace(/\.[^/.]+$/, '').trim() || 'Batch';
      const displayTitle =
        payload.batchTitle.trim() ||
        (clonedItems.length > 1 ? `${firstStem} (+${clonedItems.length - 1})` : firstStem);

      const job: BackgroundUploadJob = {
        id: jobId,
        kind: payload.mode === 'resources' ? 'resource' : 'material',
        title: displayTitle,
        fileCount: clonedItems.length,
        completedFiles: clonedItems.filter((i) => i.status === 'done').length,
        totalBytes,
        uploadedBytes: clonedItems.reduce((s, i) => s + (i.status === 'done' ? i.size : i.uploadedBytes || 0), 0),
        percent: 0,
        speedBytesPerSec: 0,
        etaSeconds: null,
        activeStreams: 0,
        status: 'queued',
        statusDetail: 'በዝግጅት ላይ...',
        retryCount: 0,
        canPauseResume: true,
        createdAt: Date.now(),
      };
      runtimesRef.current.set(jobId, {
        kind: 'batch',
        payload,
        items: clonedItems,
        controllers: new Map(),
      });
      setJobs((prev) => [job, ...prev]);
      void runBatchJob(jobId);
      return jobId;
    },
    [runBatchJob]
  );

  const pauseJob = useCallback(
    (jobId: string) => {
      const rt = runtimesRef.current.get(jobId);
      if (!rt) return;
      rt.paused = true;
      if (rt.kind === 'report') {
        rt.controller?.abort();
      } else {
        for (const ctrl of rt.controllers.values()) ctrl.abort();
      }
      updateJob(jobId, {
        status: 'paused',
        speedBytesPerSec: 0,
        etaSeconds: null,
        statusDetail: 'ቆሟል (Paused)',
      });
    },
    [updateJob]
  );

  const resumeJob = useCallback(
    (jobId: string) => {
      const rt = runtimesRef.current.get(jobId);
      if (!rt) return;
      if (rt.kind === 'report') {
        void runReportJob(jobId);
      } else {
        for (const it of rt.items) {
          if (it.status === 'paused' || it.status === 'error') {
            it.status = 'ready';
            it.errorText = undefined;
          }
        }
        void runBatchJob(jobId);
      }
    },
    [runBatchJob, runReportJob]
  );

  const retryJob = resumeJob;

  const cancelJob = useCallback((jobId: string) => {
    const rt = runtimesRef.current.get(jobId);
    if (rt) {
      rt.cancelled = true;
      if (rt.kind === 'report') {
        rt.controller?.abort();
      } else {
        for (const ctrl of rt.controllers.values()) ctrl.abort();
      }
      runtimesRef.current.delete(jobId);
    }
    setJobs((prev) => prev.filter((j) => j.id !== jobId));
  }, []);

  const clearCompletedJobs = useCallback(() => {
    setJobs((prev) =>
      prev.filter((j) => {
        if (j.status === 'done') {
          runtimesRef.current.delete(j.id);
          return false;
        }
        return true;
      })
    );
  }, []);

  // Abort everything cleanly if provider unmounts (e.g., user logs out)
  useEffect(() => {
    return () => {
      for (const rt of runtimesRef.current.values()) {
        rt.cancelled = true;
        if (rt.kind === 'report') rt.controller?.abort();
        else for (const ctrl of rt.controllers.values()) ctrl.abort();
      }
      runtimesRef.current.clear();
    };
  }, []);

  return (
    <BackgroundUploadContext.Provider
      value={{
        jobs,
        enqueueReportUpload,
        enqueueBatchUpload,
        pauseJob,
        resumeJob,
        retryJob,
        cancelJob,
        clearCompletedJobs,
        registerForegroundActivity,
      }}
    >
      {children}
    </BackgroundUploadContext.Provider>
  );
}

export function useBackgroundUploads(): BackgroundUploadContextValue {
  const ctx = useContext(BackgroundUploadContext);
  if (!ctx) {
    throw new Error('useBackgroundUploads must be used inside BackgroundUploadProvider');
  }
  return ctx;
}
