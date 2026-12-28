import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Eye,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Headphones,
  Image as ImageIcon,
  Layers,
  Pause,
  Play,
  Radio,
  RotateCcw,
  Trash2,
  Upload,
  Video,
} from 'lucide-react';
import {
  checkDedupHashes,
  classifyUploadKind,
  commitMaterialsBatch,
  commitResourcesBatch,
  formatBytes,
  formatEta,
  formatSpeed,
  getTeleDrivePublicStatus,
  getUploadConfig,
  MAX_BUNDLE_BYTES,
  preFlightValidateFile,
  registerDirectTeleDriveUpload,
  shouldAutoFallbackToPortal,
  uploadOriginalAndTelegramSegments,
  type UploadServerConfig,
} from '../utils/api';
import { useBackgroundUploads } from '../contexts/BackgroundUploadContext';
import {
  TELEDRIVE_TG_PART_BYTES,
  type BrowserTeleDriveState,
} from '../utils/teledriveConstants';
import {
  generateCompanionPdfForHeavyOffice,
  isHighRamDesktop,
  remuxCompanionMp4IfNeeded,
} from '../utils/companionRendition';
import { DIVISIONS, getDepartmentLabel, getGradeLabel, GRADES, isTeacherRole } from '../utils/school';
const MediaPreviewModal = React.lazy(() =>
  import('./MediaPreviewModal').then((m) => ({ default: m.MediaPreviewModal }))
);

let teledriveClientPromise: Promise<typeof import('../utils/teledriveClient')> | null = null;
function loadTeleDriveClient() {
  if (!teledriveClientPromise) {
    teledriveClientPromise = import('../utils/teledriveClient');
  }
  return teledriveClientPromise;
}
import type {
  DepartmentId,
  DepartmentMaterial,
  DepartmentRecord,
  DeptPermission,
  DivisionId,
  EducationalResource,
  TeleDrivePublicStatus,
  UploadQueueItem,
  UserRecord,
} from '../types';

interface UploadStudioProps {
  mode: 'resources' | 'materials';
  currentUser: UserRecord;
  departments?: DepartmentRecord[];
  deptPermission?: DeptPermission;
  onBatchCommitted: (items: Array<EducationalResource | DepartmentMaterial>) => void;
  onClose?: () => void;
}

function getFileCategory(file: File): UploadQueueItem['category'] {
  const ext = (file.name.toLowerCase().split('.').pop() || '').trim();
  const mime = (file.type || '').toLowerCase();
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'jfif'].includes(ext) || mime.startsWith('image/')) {
    return 'image';
  }
  const kind = classifyUploadKind(file);
  if (kind === 'audio') return 'audio';
  if (kind === 'video') return 'video';
  if (['doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'csv', 'ods', 'tsv', 'txt', 'md', 'rtf'].includes(ext)) {
    return 'doc';
  }
  return 'other';
}

function checkDeptPermissionForFile(file: File, perm?: DeptPermission): string | null {
  if (!perm) return null;
  const ext = (file.name.toLowerCase().split('.').pop() || '').trim();
  const mime = (file.type || '').toLowerCase();
  if (ext === 'pdf' || mime === 'application/pdf') {
    return perm.allowPdf ? null : 'ለዚህ ክፍል PDF ፋይል መጫን አልተፈቀደም።';
  }
  if (['xls', 'xlsx', 'csv', 'ods', 'tsv'].includes(ext)) {
    return perm.allowExcel ? null : 'ለዚህ ክፍል Excel/Spreadsheet ፋይል መጫን አልተፈቀደም።';
  }
  if (['ppt', 'pptx'].includes(ext)) {
    return perm.allowPpt ? null : 'ለዚህ ክፍል PowerPoint ፋይል መጫን አልተፈቀደም።';
  }
  const kind = classifyUploadKind(file);
  if (kind === 'audio') {
    return perm.allowAudio ? null : 'ለዚህ ክፍል የድምጽ ፋይል መጫን አልተፈቀደም።';
  }
  if (kind === 'video') {
    return perm.allowVideo ? null : 'ለዚህ ክፍል የቪዲዮ ፋይል መጫን አልተፈቀደም።';
  }
  return perm.allowDoc ? null : 'ለዚህ ክፍል ሰነድ/ምስል መጫን አልተፈቀደም።';
}

function CategoryGlyph({ category }: { category: UploadQueueItem['category'] }) {
  if (category === 'pdf') return <FileText className="h-5 w-5 text-white/85" />;
  if (category === 'doc') return <FileSpreadsheet className="h-5 w-5 text-white/85" />;
  if (category === 'audio') return <Headphones className="h-5 w-5 text-white/85" />;
  if (category === 'video') return <Video className="h-5 w-5 text-white/85" />;
  if (category === 'image') return <ImageIcon className="h-5 w-5 text-white/85" />;
  return <Archive className="h-5 w-5 text-white/85" />;
}

function QueueThumbnail({ item }: { item: UploadQueueItem }) {
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);

  useEffect(() => {
    if (item.category !== 'image' || item.file.size > 15 * 1024 * 1024) {
      setThumbUrl(null);
      return;
    }
    const url = URL.createObjectURL(item.file);
    setThumbUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [item.file, item.category]);

  if (thumbUrl) {
    return (
      <img
        src={thumbUrl}
        alt={item.name}
        className="h-11 w-11 rounded-[10px] border border-white/15 object-cover shrink-0"
      />
    );
  }
  return (
    <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[10px] border border-white/15 bg-white/10">
      <CategoryGlyph category={item.category} />
    </div>
  );
}

export function UploadStudio({
  mode,
  currentUser,
  departments = [],
  deptPermission,
  onBatchCommitted,
}: UploadStudioProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const pausedIdsRef = useRef<Set<string>>(new Set());

  // TeleDrive Connection State
  const [browserTd, setBrowserTd] = useState<BrowserTeleDriveState>(() => ({ connected: false }));
  const [serverTdStatus, setServerTdStatus] = useState<TeleDrivePublicStatus | null>(null);
  const [uploadCfg, setUploadCfg] = useState<UploadServerConfig | null>(null);

  // Dropzone & Queue State
  const [dragOver, setDragOver] = useState(false);
  const [queue, setQueue] = useState<UploadQueueItem[]>([]);
  const queueRef = useRef<UploadQueueItem[]>([]);
  queueRef.current = queue;
  const [hadExceededLimit, setHadExceededLimit] = useState(false);
  const [globalFloodSec, setGlobalFloodSec] = useState(0);

  // Metadata Commit State
  const [batchTitle, setBatchTitle] = useState('');
  const [batchDescription, setBatchDescription] = useState('');
  const [targetDivision, setTargetDivision] = useState<'all' | DivisionId>('all');
  const [targetGrade, setTargetGrade] = useState<string>(
    isTeacherRole(currentUser.role) && currentUser.assignedGrade ? String(currentUser.assignedGrade) : ''
  );
  const [targetDept, setTargetDept] = useState<DepartmentId>(
    currentUser.department || departments[0]?.id || 'education'
  );

  // Run State
  const { enqueueBatchUpload, registerForegroundActivity } = useBackgroundUploads();
  const [uploadInBackground, setUploadInBackground] = useState(false);
  const [uploadingBatch, setUploadingBatch] = useState(false);
  const [batchError, setBatchError] = useState('');
  const [batchNotice, setBatchNotice] = useState('');

  // Local/Remote Preview Overlay State
  const [previewQueueIdx, setPreviewQueueIdx] = useState<number | null>(null);

  // Enable webkitdirectory attribute cleanly without TS errors
  useEffect(() => {
    if (folderInputRef.current) {
      folderInputRef.current.setAttribute('webkitdirectory', '');
      folderInputRef.current.setAttribute('directory', '');
    }
  }, []);

  // Silent TeleDrive reconnect + server status + floodWait subscription (loaded dynamically)
  useEffect(() => {
    let mounted = true;
    let unsubFlood: (() => void) | null = null;

    loadTeleDriveClient()
      .then((td) => {
        if (!mounted) return;
        unsubFlood = td.subscribeGlobalFloodWait((sec) => {
          if (mounted) setGlobalFloodSec(sec);
        });
        return td.reconnectBrowserTeleDriveSilent(currentUser.id).then((state) => {
          if (mounted) setBrowserTd(state);
        });
      })
      .catch(() => {});

    getTeleDrivePublicStatus()
      .then((st) => {
        if (mounted) setServerTdStatus(st);
      })
      .catch(() => {});

    getUploadConfig()
      .then((cfg) => {
        if (mounted) setUploadCfg(cfg);
      })
      .catch(() => {});

    return () => {
      mounted = false;
      unsubFlood?.();
    };
  }, [currentUser.id]);

  // Derived Totals & Validations
  const totalBytes = useMemo(() => queue.reduce((s, item) => s + item.size, 0), [queue]);
  const isOver2Gb = totalBytes > MAX_BUNDLE_BYTES;
  const hasInvalidItems = useMemo(
    () => queue.some((it) => it.status === 'over_limit' || it.status === 'blocked'),
    [queue]
  );
  const hasRetryableErrors = useMemo(
    () => queue.some((it) => it.status === 'error'),
    [queue]
  );
  const uploadedBytesSum = useMemo(
    () => queue.reduce((s, item) => s + (item.status === 'done' ? item.size : item.uploadedBytes), 0),
    [queue]
  );

  const canUploadAnyStorage = Boolean(
    browserTd.connected ||
      serverTdStatus?.configured ||
      serverTdStatus?.mtprotoConnected ||
      uploadCfg?.enabled
  );

  const isCanUpload =
    queue.length > 0 &&
    !isOver2Gb &&
    !hasInvalidItems &&
    !uploadingBatch;

  const updateQueueItem = useCallback((id: string, patch: Partial<UploadQueueItem> | ((prev: UploadQueueItem) => UploadQueueItem)) => {
    setQueue((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;
        return typeof patch === 'function' ? patch(item) : { ...item, ...patch };
      })
    );
  }, []);

  // Add Files with pre-flight magic-byte & per-file/dept validation
  const addIncomingFiles = useCallback(
    async (fileList: FileList | File[] | null) => {
      if (!fileList) return;
      const incoming = Array.from(fileList);
      if (incoming.length === 0) return;

      setBatchError('');
      setBatchNotice('');

      const newItems: UploadQueueItem[] = [];
      for (const file of incoming) {
        if (!file || file.size <= 0) continue;
        const alreadyExists = queue.some(
          (q) => q.name === file.name && q.size === file.size && q.file.lastModified === file.lastModified
        );
        if (alreadyExists) continue;

        const category = getFileCategory(file);
        const totalParts = Math.max(1, Math.ceil(file.size / TELEDRIVE_TG_PART_BYTES));
        const deptErr = mode === 'materials' ? checkDeptPermissionForFile(file, deptPermission) : null;
        const preErr = deptErr || (await preFlightValidateFile(file, { allowLargeTeledrive: true }));

        let initialStatus: UploadQueueItem['status'] = 'ready';
        let statusText = 'Ready';
        let errorText: string | undefined;

        if (preErr) {
          const isLimit = /250\s*MB|500\s*MB|2\s*GB|2,000\s*MB|ገደብ/i.test(preErr) && !/ደህንነት|signature|ፊርማ|HTML|Executable/i.test(preErr);
          initialStatus = isLimit ? 'over_limit' : 'blocked';
          statusText = isLimit ? 'Over Limit' : 'Blocked';
          errorText = preErr;
        }

        newItems.push({
          id: crypto.randomUUID(),
          file,
          name: file.name,
          size: file.size,
          mimeType: file.type || 'application/octet-stream',
          category,
          totalParts,
          completedParts: 0,
          uploadedBytes: 0,
          percent: 0,
          status: initialStatus,
          statusText,
          errorText,
        });
      }

      if (newItems.length > 0) {
        setQueue((prev) => {
          const next = [...prev, ...newItems];
          const sum = next.reduce((acc, i) => acc + i.size, 0);
          if (sum > MAX_BUNDLE_BYTES) {
            setHadExceededLimit(true);
          }
          return next;
        });
      }
    },
    [queue, mode, deptPermission]
  );

  const handleRemoveItem = (id: string) => {
    abortControllersRef.current.get(id)?.abort();
    abortControllersRef.current.delete(id);
    pausedIdsRef.current.delete(id);
    setQueue((prev) => {
      const next = prev.filter((it) => it.id !== id);
      if (next.length === 0) setHadExceededLimit(false);
      return next;
    });
  };

  const handleClearQueue = () => {
    for (const ctrl of abortControllersRef.current.values()) {
      ctrl.abort();
    }
    abortControllersRef.current.clear();
    pausedIdsRef.current.clear();
    setQueue([]);
    setHadExceededLimit(false);
    setBatchError('');
    setBatchNotice('');
  };

  // Single Item Transfer Worker (also used by Resume button)
  const processSingleItem = useCallback(
    async (
      item: UploadQueueItem,
      dedupMatches: Record<string, any>,
      tdState: BrowserTeleDriveState,
      errorCollector?: string[]
    ): Promise<UploadQueueItem | null> => {
      if (item.status === 'done' && item.result) return item;
      if (pausedIdsRef.current.has(item.id)) return null;

      const controller = new AbortController();
      abortControllersRef.current.set(item.id, controller);

      try {
        let sha256Hash = item.sha256Hash;
        let dedupHit = sha256Hash ? dedupMatches[sha256Hash] : undefined;

        // Hash + Dedup upfront only for Browser MTProto path so Drive/TeleCloud/Relay starts streaming immediately
        if (tdState.connected) {
          try {
            const tdClient = await loadTeleDriveClient();
            if (!sha256Hash) {
              updateQueueItem(item.id, { status: 'hashing', statusText: 'SHA-256...' });
              sha256Hash = await tdClient.streamHashFileSha256(
                item.file,
                (pct) => {
                  updateQueueItem(item.id, {
                    status: 'hashing',
                    statusText: `Hashing ${pct}%`,
                  });
                },
                controller.signal
              );
              updateQueueItem(item.id, { sha256Hash });
            }

            if (!dedupHit) {
              dedupHit = dedupMatches[sha256Hash];
            }
            if (!dedupHit) {
              const singleDedup = await checkDedupHashes([sha256Hash]).catch(() => ({} as Record<string, any>));
              dedupHit = singleDedup[sha256Hash];
            }

            if (dedupHit && (dedupHit.teledriveFileId || dedupHit.remoteMsgId)) {
              updateQueueItem(item.id, {
                status: 'uploading',
                statusText: 'Instant Dedup',
                percent: 96,
              });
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
              const doneItem: UploadQueueItem = {
                ...item,
                sha256Hash,
                uploadedBytes: item.size,
                completedParts: item.totalParts,
                percent: 100,
                status: 'done',
                statusText: 'Done (Dedup)',
                result: reg,
              };
              updateQueueItem(item.id, doneItem);
              return doneItem;
            }

            let previewMsgId: number | null = null;

            // Desktop upload-time preview companion rendition (heavy 40-250 MB Office or incompatible MKV/AVI/MOV)
            if (isHighRamDesktop()) {
              const ext = (item.name.toLowerCase().split('.').pop() || '').trim();
              if (['docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt'].includes(ext) && item.size > 40 * 1024 * 1024) {
                updateQueueItem(item.id, { status: 'uploading', statusText: 'Companion PDF...' });
                const pdfComp = await generateCompanionPdfForHeavyOffice(item.file);
                if (pdfComp) {
                  previewMsgId = await tdClient
                    .uploadCompanionBufferDirect({
                      buffer: pdfComp.buffer,
                      fileName: pdfComp.fileName,
                      mimeType: pdfComp.mimeType,
                      channelId: tdState.channelId,
                    })
                    .catch(() => null);
                }
              } else if (item.category === 'video' && item.size <= 80 * 1024 * 1024) {
                try {
                  const probe = await tdClient.probeMediaWithMediabunny(item.file).catch(() => null);
                  if (probe?.needsRemux) {
                    updateQueueItem(item.id, { status: 'uploading', statusText: 'FastStart Remux...' });
                    const mp4Comp = await remuxCompanionMp4IfNeeded(item.file);
                    if (mp4Comp) {
                      previewMsgId = await tdClient
                        .uploadCompanionBufferDirect({
                          buffer: mp4Comp.buffer,
                          fileName: mp4Comp.fileName,
                          mimeType: mp4Comp.mimeType,
                          channelId: tdState.channelId,
                        })
                        .catch(() => null);
                    }
                  }
                } catch {
                  // Non-fatal: continue uploading original video directly
                }
              }
            }

            const remoteRef = await tdClient.uploadFileDirectBrowserMtproto({
              file: item.file,
              sha256Hash,
              previewMsgId,
              signal: controller.signal,
              onProgress: (info) => {
                updateQueueItem(item.id, {
                  status:
                    info.status === 'throttled'
                      ? 'throttled'
                      : info.status === 'retrying'
                        ? 'retrying'
                        : 'uploading',
                  statusText:
                    info.status === 'throttled' || info.status === 'retrying'
                      ? info.statusText
                      : `${info.percent}%`,
                  percent: info.percent,
                  uploadedBytes: info.loadedBytes,
                  completedParts: info.completedParts,
                  speedBytesPerSec: info.speedBytesPerSec || 0,
                  etaSeconds: info.etaSeconds ?? null,
                  activeStreams: info.activeStreams,
                  networkHint: info.networkHint,
                });
              },
            });

            const reg = await registerDirectTeleDriveUpload({
              ...remoteRef,
              deptId: mode === 'materials' ? targetDept : undefined,
              grade: mode === 'resources' && targetGrade ? targetGrade : undefined,
            });

            const doneItem: UploadQueueItem = {
              ...item,
              sha256Hash,
              uploadedBytes: item.size,
              completedParts: item.totalParts,
              percent: 100,
              status: 'done',
              statusText: 'Done',
              result: reg,
            };
            updateQueueItem(item.id, doneItem);
            return doneItem;
          } catch (mtErr: any) {
            const mtMsg = String(mtErr?.message || '');
            const isMtAuthExpired = Boolean(
              mtErr?.authExpired ||
                mtErr?.code === 'MTPROTO_AUTH_UNREGISTERED' ||
                /AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION_REVOKED/i.test(mtMsg)
            );
            if (isMtAuthExpired) {
              setBrowserTd({ connected: false, authExpired: true });
            }
            const isLargeFile = item.file.size > 20 * 1024 * 1024;
            if (
              isLargeFile ||
              /Paused|Cancelled|abort/i.test(mtMsg) ||
              pausedIdsRef.current.has(item.id) ||
              (!isMtAuthExpired && mtErr && !shouldAutoFallbackToPortal(mtErr) && mtErr?.status != null)
            ) {
              throw mtErr;
            }
            updateQueueItem(item.id, {
              status: 'uploading',
              percent: 0,
              uploadedBytes: 0,
              statusText: isMtAuthExpired ? 'Session Expired — Telegram Relay...' : 'Telegram Relay...',
            });
          }
        }

        // Telegram-only Worker Bot API Relay Path (<= 20 MB; > 20 MB requires Browser-Direct OTP)
        if (item.file.size > 20 * 1024 * 1024 && tdState.error) {
          throw new Error(`ከBrowser-Direct Telegram Vault ጋር መገናኘት አልተቻለም: ${tdState.error}`);
        }
        updateQueueItem(item.id, { status: 'uploading', statusText: 'Uploading...' });
        const uploaded = await uploadOriginalAndTelegramSegments(
          item.file,
          (percent, loaded, _total, statusTxt) => {
            updateQueueItem(item.id, {
              status: 'uploading',
              percent: Math.min(98, percent),
              uploadedBytes: Math.min(item.size, loaded ?? Math.round((percent / 100) * item.size)),
              statusText: statusTxt || `${Math.min(98, percent)}%`,
            });
          },
          {
            deptId: mode === 'materials' ? targetDept : undefined,
            grade: mode === 'resources' && targetGrade ? Number(targetGrade) : undefined,
            allowLargeTeledrive: true,
            storageMode: 'teledrive',
            signal: controller.signal,
          }
        );

        const doneItem: UploadQueueItem = {
          ...item,
          sha256Hash,
          uploadedBytes: item.size,
          completedParts: item.totalParts,
          percent: 100,
          status: 'done',
          statusText: 'Done',
          result: {
            uploadId: uploaded.uploadId,
            originalFileName: uploaded.originalFileName,
            mimeType: uploaded.mimeType,
            fileSize: item.size,
            teledriveFileId: uploaded.teledriveFileId ?? null,
            providerId: uploaded.providerId ?? undefined,
            providerEdition: uploaded.providerEdition ?? undefined,
            sha256Hash: sha256Hash ?? null,
          },
        };
        updateQueueItem(item.id, doneItem);
        return doneItem;
      } catch (err: any) {
        const msg = String(err?.message || '');
        if (/Paused|Cancelled|abort/i.test(msg) || pausedIdsRef.current.has(item.id)) {
          updateQueueItem(item.id, {
            status: 'paused',
            statusText: 'Paused',
          });
          return null;
        }
        const readableErr = msg || 'Upload failed';
        errorCollector?.push(readableErr);
        updateQueueItem(item.id, {
          status: 'error',
          statusText: 'Error',
          errorText: readableErr,
          canRetry: true,
        });
        return null;
      } finally {
        abortControllersRef.current.delete(item.id);
      }
    },
    [mode, targetDept, targetGrade, updateQueueItem, uploadCfg?.teledriveEnabled]
  );

  // Batch Submit Pipeline
  const handleUploadBatch = async (overrideQueue?: UploadQueueItem[]) => {
    const activeQueue = Array.isArray(overrideQueue) ? overrideQueue : queue;
    const activeOver2Gb = activeQueue.reduce((s, item) => s + item.size, 0) > MAX_BUNDLE_BYTES;
    const activeHasInvalid = activeQueue.some((it) => it.status === 'over_limit' || it.status === 'blocked');
    if (uploadingBatch || activeQueue.length === 0 || activeOver2Gb || activeHasInvalid) return;
    setBatchError('');
    setBatchNotice('');

    const validSnapshot = activeQueue.filter((it) => it.status !== 'over_limit' && it.status !== 'blocked');
    if (validSnapshot.length === 0) {
      setBatchError('እባክዎ መጀመሪያ ቢያንስ አንድ ትክክለኛ ፋይል ያስገቡ።');
      return;
    }

    if (uploadInBackground) {
      enqueueBatchUpload({
        mode,
        currentUser,
        items: validSnapshot,
        batchTitle,
        batchDescription,
        targetDivision,
        targetGrade,
        targetDept,
      });
      const movedIds = new Set(validSnapshot.map((s) => s.id));
      const remaining = queueRef.current.filter((q) => !movedIds.has(q.id));
      setQueue(remaining);
      if (remaining.length === 0) {
        setBatchTitle('');
        setBatchDescription('');
        setHadExceededLimit(false);
      }
      setBatchNotice(
        `${validSnapshot.length} ፋይል በጀርባ መጫን ጀምሯል። ከታች በስተቀኝ ካለው ሳጥን መከታተል እና ሌሎች ገጾችን መጠቀም ይችላሉ።`
      );
      return;
    }

    setUploadingBatch(true);
    registerForegroundActivity(true);

    try {
      const tdClient = await loadTeleDriveClient().catch(() => null);
      let currentTd: BrowserTeleDriveState = tdClient ? tdClient.getBrowserTeleDriveState() : { connected: false };
      if (!currentTd.connected && tdClient) {
        currentTd = await tdClient.reconnectBrowserTeleDriveSilent(currentUser.id).catch(() => ({ connected: false }));
        setBrowserTd(currentTd);
      }

      const snapshot = activeQueue.filter((it) => it.status !== 'over_limit' && it.status !== 'blocked');
      const readyItems = snapshot.filter((it) => it.status !== 'done');
      if (snapshot.length === 0) {
        setBatchError('እባክዎ መጀመሪያ ቢያንስ አንድ ትክክለኛ ፋይል ያስገቡ።');
        return;
      }

      // Only pre-hash + check dedup upfront when Browser MTProto is connected; Relay/Drive/TeleCloud streams immediately
      const hashesToCheck: string[] = [];
      if (currentTd.connected && tdClient) {
        for (const it of readyItems) {
          if (pausedIdsRef.current.has(it.id)) continue;
          if (!it.sha256Hash) {
            try {
              updateQueueItem(it.id, { status: 'hashing', statusText: 'SHA-256...' });
              const h = await tdClient.streamHashFileSha256(it.file, (pct) => {
                updateQueueItem(it.id, { status: 'hashing', statusText: `Hashing ${pct}%` });
              });
              it.sha256Hash = h;
              updateQueueItem(it.id, { sha256Hash: h, status: 'ready', statusText: 'Ready' });
            } catch {
              // Non-fatal: individual worker or relay fallback handles retry/error
            }
          }
          if (it.sha256Hash) hashesToCheck.push(it.sha256Hash);
        }
      }

      const dedupMatches = hashesToCheck.length > 0
        ? await checkDedupHashes(hashesToCheck).catch(() => ({} as Record<string, any>))
        : {};

      // Funnel files safely: Browser MTProto uses global 3-worker pool; Cloudflare Workers relay processes sequentially to avoid isolate RAM/CPU 503s
      const uploadCfg = currentTd.connected ? null : await getUploadConfig().catch(() => null);
      const usesWorkerBodyRelay = uploadCfg?.runtime === 'cloudflare-worker';
      const concurrency = currentTd.connected ? 3 : usesWorkerBodyRelay ? 1 : 2;
      let cursor = 0;
      const completedResults: UploadQueueItem[] = snapshot.filter((it) => it.status === 'done' && it.result);
      const itemErrors: string[] = [];

      const worker = async () => {
        while (cursor < readyItems.length) {
          const next = readyItems[cursor++];
          if (!next) continue;
          const res = await processSingleItem(next, dedupMatches, currentTd, itemErrors);
          if (res?.result) {
            completedResults.push(res);
          }
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(concurrency, Math.max(1, readyItems.length)) }, () => worker())
      );

      if (completedResults.length === 0) {
        setBatchError(
          itemErrors[0] ||
            'ምንም ፋይል አልተጫነም። እባክዎ የእያንዳንዱን ፋይል ሁኔታ አይተው እንደገና ይሞክሩ።'
        );
        return;
      }

      // Preserve queue ordering in commit manifest
      const resultById = new Map(completedResults.map((c) => [c.id, c]));
      const orderedCompleted = snapshot
        .map((s) => resultById.get(s.id))
        .filter((x): x is UploadQueueItem & { result: NonNullable<UploadQueueItem['result']> } => Boolean(x?.result));

      const firstStem = orderedCompleted[0].name.replace(/\.[^/.]+$/, '').trim() || orderedCompleted[0].name;
      const resolvedTitle =
        batchTitle.trim() ||
        (orderedCompleted.length > 1 ? `${firstStem} (+${orderedCompleted.length - 1})` : firstStem);
      const groupId = orderedCompleted.length > 1 ? `batch_${crypto.randomUUID().slice(0, 12)}` : null;

      const manifestItems = orderedCompleted.map((item) => ({
        uploadId: item.result.uploadId,
        originalFileName: item.result.originalFileName || item.name,
        fileName: item.name,
        mimeType: item.result.mimeType || item.mimeType,
        fileSize: item.size,
        teledriveFileId: item.result.teledriveFileId ?? null,
        remoteChannelId: item.result.remoteChannelId ?? null,
        remoteMsgId: item.result.remoteMsgId ?? null,
        previewMsgId: item.result.previewMsgId ?? null,
        sha256Hash: item.sha256Hash ?? item.result.sha256Hash ?? null,
        providerId: item.result.providerId ?? undefined,
        providerEdition: item.result.providerEdition ?? undefined,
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
        const res = await commitMaterialsBatch({
          title: resolvedTitle,
          description: batchDescription.trim(),
          department: currentUser.role === 'dept_head' ? (currentUser.department || targetDept) : targetDept,
          deptId: currentUser.role === 'dept_head' ? (currentUser.department || targetDept) : targetDept,
          groupId,
          items: manifestItems,
        });
        createdRecords = res.materials || [];
      }

      // Keep any paused/failed/newly-added items in queue, clear committed ones
      const committedIds = new Set(orderedCompleted.map((c) => c.id));
      const remaining = queueRef.current.filter((q) => !committedIds.has(q.id));
      setQueue(remaining);
      if (remaining.length === 0) {
        setBatchTitle('');
        setBatchDescription('');
        setHadExceededLimit(false);
      }
      setBatchNotice(`${createdRecords.length || orderedCompleted.length} ፋይል በተሳካ ሁኔታ ተመዝግቧል።`);
      onBatchCommitted(createdRecords);
    } catch (err: any) {
      setBatchError(err?.message || 'Batch ማስመዝገብ አልተሳካም።');
    } finally {
      registerForegroundActivity(false);
      setUploadingBatch(false);
    }
  };

  const handleRetryFailed = () => {
    const nextQueue = queue.map((it) => {
      if (it.status !== 'error') return it;
      pausedIdsRef.current.delete(it.id);
      return { ...it, status: 'ready' as const, statusText: 'Ready', errorText: undefined };
    });
    setQueue(nextQueue);
    void handleUploadBatch(nextQueue);
  };

  const handleTogglePauseResume = async (item: UploadQueueItem) => {
    if (item.status === 'uploading' || item.status === 'hashing' || item.status === 'throttled' || item.status === 'retrying') {
      pausedIdsRef.current.add(item.id);
      abortControllersRef.current.get(item.id)?.abort();
      updateQueueItem(item.id, { status: 'paused', statusText: 'Paused', speedBytesPerSec: 0, etaSeconds: null });
      return;
    }
    if (item.status === 'paused' || item.status === 'error') {
      pausedIdsRef.current.delete(item.id);
      updateQueueItem(item.id, { status: 'ready', statusText: 'Ready', errorText: undefined });
      if (uploadingBatch || browserTd.connected) {
        const tdClient = await loadTeleDriveClient().catch(() => null);
        await processSingleItem(item, {}, tdClient ? tdClient.getBrowserTeleDriveState() : { connected: false });
      }
    }
  };

  const previewItem = previewQueueIdx !== null ? queue[previewQueueIdx] || null : null;

  const capacityPercent = Math.min(100, Math.round((totalBytes / MAX_BUNDLE_BYTES) * 100));

  return (
    <div className="mx-auto flex w-full flex-col overflow-hidden rounded-t-[24px] rounded-b-none border border-white/25 glass-window md:max-h-[88vh] md:w-[min(94vw,1120px)] md:rounded-[24px]">
      {/* Mobile Top Drag Handle (< 768px) */}
      <div className="flex justify-center pt-2.5 pb-1 md:hidden">
        <div className="h-1 w-9 rounded-full bg-white/35" />
      </div>

      {/* Main Responsive Bento Grid (Desktop: 1.15fr / 0.85fr; Mobile: Single Vertical Stack) */}
      <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-4 md:grid md:grid-cols-[1.15fr_0.85fr] md:gap-5 md:p-6">
        {/* LEFT COLUMN: SCULPTED DROPZONE (1.15fr) */}
        <div className="flex flex-col rounded-[20px] p-3 glass-card">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              void addIncomingFiles(e.target.files);
              e.target.value = '';
            }}
          />
          <input
            ref={folderInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              void addIncomingFiles(e.target.files);
              e.target.value = '';
            }}
          />

          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              void addIncomingFiles(e.dataTransfer.files);
            }}
            className={`flex flex-1 flex-col items-center justify-between rounded-[14px] border-dashed p-5 text-center transition-all duration-150 min-h-[150px] md:min-h-[250px] ${
              dragOver
                ? 'scale-[0.99] border-[3px] border-white/80 bg-white/10'
                : 'border-2 border-white/30 bg-white/[0.03]'
            }`}
          >
            <div className="my-auto flex flex-col items-center gap-3 py-2">
              <div className="flex h-14 w-14 items-center justify-center rounded-[16px] border border-white/25 bg-white/10">
                <Upload className="h-6 w-6 text-white" />
              </div>

              <div>
                <p className="text-sm font-bold text-white">
                  Drop single or multiple files here
                </p>
                <p className="mt-0.5 text-xs text-white/65">
                  Documents, PDF, Office, Audio, Video & Archives
                </p>
              </div>

              {/* Desktop Dual Action Pills / Mobile Single Trigger */}
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="glass-btn-primary rounded-full px-4 min-h-[44px] md:min-h-[36px]"
                >
                  <Upload className="h-3.5 w-3.5" />
                  <span className="md:hidden">Select Files (Single or Multiple)</span>
                  <span className="hidden md:inline">Choose Files</span>
                </button>
                <button
                  type="button"
                  onClick={() => folderInputRef.current?.click()}
                  className="glass-btn-secondary hidden rounded-full px-4 md:inline-flex"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  <span>Choose Folder</span>
                </button>
              </div>
            </div>

            {/* Bottom-anchored Rule Pills */}
            <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5 pt-2">
              <span className="rounded-full border border-white/20 bg-white/10 px-2.5 py-0.5 text-[11px] font-medium text-white/85">
                Batch Max: 2 GB
              </span>
              <span className="rounded-full border border-white/20 bg-white/10 px-2.5 py-0.5 text-[11px] font-medium text-white/85">
                All File Types: &lt; 2 GB
              </span>
            </div>
          </div>
        </div>

        {/* RIGHT COLUMN: LIVE BATCH QUEUE + COMMIT DOCK (0.85fr) */}
        <div className="flex min-h-0 flex-col rounded-[20px] p-4 glass-card">
          {/* Queue Header + Segmented 8px Meter */}
          <div className="space-y-2 pb-3 border-b border-white/15">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 font-bold text-white">
                <Layers className="h-3.5 w-3.5 text-white/80" />
                <span>Queue ({queue.length})</span>
              </span>
              <span className="font-mono text-[11px] font-semibold tabular-nums text-white/85">
                {formatBytes(totalBytes)} / 2.00 GB
              </span>
            </div>

            <div className="h-2 w-full overflow-hidden rounded-full bg-white/15">
              <div
                className={`h-full rounded-full transition-all duration-200 ${
                  isOver2Gb ? 'bg-rose-400' : 'bg-white'
                }`}
                style={{ width: `${Math.max(queue.length ? 2 : 0, capacityPercent)}%` }}
              />
            </div>

            {/* Adaptive Global FloodWait Banner */}
            {globalFloodSec > 0 && (
              <div className="flex items-center gap-2 rounded-xl border border-amber-300/40 bg-amber-950/50 px-3 py-1.5 text-[11px] font-semibold text-amber-200">
                <Radio className="h-3.5 w-3.5 shrink-0" />
                <span>Throttled — Auto-Resuming ({globalFloodSec}s)</span>
              </div>
            )}

            {/* Warranty / Ready Capacity Feedback */}
            {isOver2Gb ? (
              <div className="flex items-start gap-2 rounded-xl border border-rose-400/50 bg-rose-950/60 px-3 py-2 text-xs text-rose-100">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" />
                <div>
                  <p className="font-bold text-rose-200">ማስጠንቀቂያ (2 GB ገደብ አልፏል) — ፋይሎችን ይቀንሱ</p>
                  <p className="text-[11px] text-rose-100/85">
                    {formatBytes(totalBytes - MAX_BUNDLE_BYTES)} በላይ ሆኗል። መጫን እንዲችሉ አንዳንድ ፋይሎችን ያስወግዱ።
                  </p>
                </div>
              </div>
            ) : hasInvalidItems ? (
              <div className="flex items-center gap-2 rounded-xl border border-amber-300/45 bg-amber-950/55 px-3 py-2 text-xs text-amber-100">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-300" />
                <span>የተከለከለ ወይም ከ2 GB ገደብ የበለጠ ፋይል አለ — ያስወግዱት።</span>
              </div>
            ) : queue.length > 0 ? (
              <div className="flex items-center gap-2 rounded-xl border border-emerald-400/45 bg-emerald-950/55 px-3 py-1.5 text-xs font-semibold text-emerald-200">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-300" />
                <span>
                  {hadExceededLimit
                    ? `አሁን መጫን ይችላሉ (${formatBytes(totalBytes)}) — You can now upload!`
                    : `ለመጫን ዝግጁ ነው (${queue.length} ፋይል · ${formatBytes(totalBytes)}) — You can now upload`}
                </span>
              </div>
            ) : null}
          </div>

          {/* Scrollable Queue Card List (max-height: 330px on desktop) */}
          <div className="my-3 flex-1 space-y-2 overflow-y-auto pr-1 md:max-h-[330px]">
            {queue.length === 0 ? (
              <div className="flex h-28 items-center justify-center rounded-[14px] border border-white/10 text-xs text-white/55">
                የተመረጠ ፋይል የለም (Select files to queue)
              </div>
            ) : (
              queue.map((item, idx) => (
                <div
                  key={item.id}
                  className="rounded-[14px] border border-white/15 bg-white/[0.04] px-3 py-2.5 space-y-2"
                >
                  <div className="grid grid-cols-[44px_1fr_auto] items-center gap-3">
                    {/* Slot 1: 44x44 Thumbnail */}
                    <QueueThumbnail item={item} />

                    {/* Slot 2: Truncated Name + Size • Type • Parts + Status Pill */}
                    <div className="min-w-0">
                      <p className="truncate text-xs font-semibold text-white" title={item.name}>
                        {item.name}
                      </p>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-white/65 tabular-nums">
                        <span>{formatBytes(item.size)}</span>
                        <span>·</span>
                        <span>{item.category.toUpperCase()}</span>
                        {item.speedBytesPerSec && item.speedBytesPerSec > 0 ? (
                          <>
                            <span>·</span>
                            <span className="font-mono text-amber-200">{formatSpeed(item.speedBytesPerSec)}</span>
                            {item.etaSeconds ? (
                              <>
                                <span>·</span>
                                <span className="font-mono">{formatEta(item.etaSeconds)}</span>
                              </>
                            ) : null}
                          </>
                        ) : null}
                        <span>·</span>
                        <span
                          className={`font-medium ${
                            item.status === 'over_limit' || item.status === 'blocked' || item.status === 'error'
                              ? 'text-rose-300'
                              : item.status === 'done'
                                ? 'text-emerald-300'
                                : item.status === 'throttled' || item.status === 'retrying'
                                  ? 'text-amber-200'
                                  : 'text-white/85'
                          }`}
                        >
                          {item.statusText}
                        </span>
                      </div>
                      {item.errorText && (
                        <div className="mt-1 flex items-start gap-1.5 text-[11px] leading-snug text-rose-200">
                          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-rose-300" />
                          <span className="min-w-0 break-words">{item.errorText}</span>
                        </div>
                      )}
                    </div>

                    {/* Slot 3: Preview, Pause/Resume, Remove (>=44px mobile WCAG 2.2) */}
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setPreviewQueueIdx(idx)}
                        className="inline-flex min-h-[44px] min-w-[44px] md:min-h-[34px] md:min-w-[34px] items-center justify-center rounded-xl border border-white/15 bg-white/10 text-white/85 hover:bg-white/20"
                        title="Preview"
                        aria-label={`Preview ${item.name}`}
                      >
                        <Eye className="h-4 w-4" />
                      </button>

                      {(item.status === 'uploading' ||
                        item.status === 'hashing' ||
                        item.status === 'throttled' ||
                        item.status === 'retrying' ||
                        item.status === 'paused' ||
                        item.status === 'error') && (
                        <button
                          type="button"
                          onClick={() => void handleTogglePauseResume(item)}
                          className="inline-flex min-h-[44px] min-w-[44px] md:min-h-[34px] md:min-w-[34px] items-center justify-center rounded-xl border border-white/15 bg-white/10 text-white/85 hover:bg-white/20"
                          title={item.status === 'paused' || item.status === 'error' ? 'Resume' : 'Pause'}
                          aria-label={item.status === 'paused' || item.status === 'error' ? `Resume ${item.name}` : `Pause ${item.name}`}
                        >
                          {item.status === 'paused' || item.status === 'error' ? (
                            <Play className="h-4 w-4" />
                          ) : (
                            <Pause className="h-4 w-4" />
                          )}
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => handleRemoveItem(item.id)}
                        className="inline-flex min-h-[44px] min-w-[44px] md:min-h-[34px] md:min-w-[34px] items-center justify-center rounded-xl border border-white/15 bg-white/10 text-white/80 hover:bg-white/20 hover:text-rose-200"
                        title="Remove"
                        aria-label={`Remove ${item.name}`}
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>

                  {/* Bottom-edge 4px Progress Track */}
                  <div className="h-1 w-full overflow-hidden rounded-full bg-white/15">
                    <div
                      className="h-full rounded-full bg-white transition-all duration-150"
                      style={{ width: `${item.status === 'done' ? 100 : item.percent}%` }}
                    />
                  </div>
                </div>
              ))
            )}
          </div>

          {/* Right Column Footer: Commit Dock */}
          <div className="mt-auto border-t border-white/15 pt-3 space-y-2.5">
            {/* Compact 2-Column Metadata Grid */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {mode === 'resources' ? (
                <div className="grid grid-cols-2 gap-1.5">
                  <select
                    value={targetDivision}
                    onChange={(e) => {
                      setTargetDivision(e.target.value as 'all' | DivisionId);
                      setTargetGrade('');
                    }}
                    className="glass-input px-2.5 py-1.5 text-xs"
                    aria-label="Division"
                  >
                    <option value="all" className="bg-slate-900 text-white">
                      ሁሉም ክፍሎች
                    </option>
                    {DIVISIONS.map((d) => (
                      <option key={d.id} value={d.id} className="bg-slate-900 text-white">
                        {d.label}
                      </option>
                    ))}
                  </select>
                  <select
                    value={targetGrade}
                    onChange={(e) => setTargetGrade(e.target.value)}
                    className="glass-input px-2.5 py-1.5 text-xs"
                    aria-label="Class Grade"
                  >
                    <option value="" className="bg-slate-900 text-white">
                      ክፍል (ሁሉም)
                    </option>
                    {GRADES.map((g) => (
                      <option key={g} value={g} className="bg-slate-900 text-white">
                        {getGradeLabel(g)}
                      </option>
                    ))}
                  </select>
                </div>
              ) : currentUser.role === 'dept_head' ? (
                <div className="glass-input flex items-center px-3 py-1.5 text-xs text-white/85">
                  {getDepartmentLabel(currentUser.department, departments)}
                </div>
              ) : (
                <select
                  value={targetDept}
                  onChange={(e) => setTargetDept(e.target.value)}
                  className="glass-input px-2.5 py-1.5 text-xs"
                  aria-label="Department"
                >
                  {departments.map((d) => (
                    <option key={d.id} value={d.id} className="bg-slate-900 text-white">
                      {d.label}
                    </option>
                  ))}
                </select>
              )}

              <input
                type="text"
                value={batchTitle}
                onChange={(e) => setBatchTitle(e.target.value)}
                placeholder="Batch Title (optional)"
                className="glass-input px-3 py-1.5 text-xs"
              />
            </div>

            <input
              type="text"
              value={batchDescription}
              onChange={(e) => setBatchDescription(e.target.value)}
              placeholder="አጭር ማብራሪያ (አማራጭ)..."
              className="glass-input w-full px-3 py-1.5 text-xs"
            />

            {batchError && (
              <div className="flex items-start justify-between gap-2.5 rounded-xl border border-rose-400/45 bg-rose-950/60 px-3 py-2 text-xs text-rose-100">
                <div className="flex min-w-0 items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-300" />
                  <p className="min-w-0 break-words leading-relaxed">{batchError}</p>
                </div>
                {hasRetryableErrors && !uploadingBatch && (
                  <button
                    type="button"
                    onClick={handleRetryFailed}
                    className="inline-flex shrink-0 items-center gap-1 rounded-full border border-rose-300/40 bg-rose-500/20 px-2.5 py-1 text-[11px] font-semibold text-rose-100 hover:bg-rose-500/35 whitespace-nowrap"
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span>Retry</span>
                  </button>
                )}
              </div>
            )}
            {batchNotice && (
              <div className="rounded-xl border border-emerald-400/40 bg-emerald-950/55 px-3 py-2 text-xs text-emerald-100">
                {batchNotice}
              </div>
            )}

            {/* Optional Background Upload Toggle */}
            <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-white/15 bg-white/[0.04] px-3 py-2 text-xs text-white/85 hover:bg-white/[0.07]">
              <span className="min-w-0">
                <span className="font-semibold text-white">በጀርባ ጫን · Upload in background</span>
                <span className="block text-[11px] text-white/60">
                  {uploadInBackground
                    ? 'ሲጀምር ገጹን መልቀቅ እና ከታች በስተቀኝ መከታተል ይችላሉ'
                    : 'አማራጭ፡ ፋይሉ በሚጫንበት ጊዜ ሌሎች ገጾችን ለመጠቀም ይህንን ይክፈቱ'}
                </span>
              </span>
              <input
                type="checkbox"
                checked={uploadInBackground}
                onChange={(e) => setUploadInBackground(e.target.checked)}
                className="h-4 w-4 shrink-0 accent-amber-300"
              />
            </label>

            {/* Desktop Footer Actions */}
            <div className="hidden md:flex flex-wrap items-center justify-between gap-2 pt-1">
              <span className="text-[11px] text-white/65">
                Permanent until deleted by uploader
                {uploadingBatch && totalBytes > 0 ? ` · ${formatBytes(uploadedBytesSum)} / ${formatBytes(totalBytes)}` : ''}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={queue.length === 0 || uploadingBatch}
                  onClick={handleClearQueue}
                  className="glass-btn-secondary rounded-full"
                >
                  Clear Queue
                </button>
                <button
                  type="button"
                  disabled={!isCanUpload}
                  onClick={() => void handleUploadBatch()}
                  className="glass-btn-primary rounded-full whitespace-nowrap shrink-0"
                >
                  <Upload className="h-3.5 w-3.5" />
                  <span>
                    {uploadingBatch
                      ? 'Uploading Batch...'
                      : uploadInBackground
                        ? 'Upload in Background'
                        : 'Upload Batch'}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Mobile Sticky Bottom Thumb Dock (< 768px) */}
      <div className="border-t border-white/15 glass-dock px-4 py-3 space-y-2 md:hidden">
        <div className="flex items-center justify-between text-[11px] text-white/80 tabular-nums">
          <span>{uploadInBackground ? 'በጀርባ መጫን ተመርጧል' : 'Permanent until deleted by uploader'}</span>
          <span>
            {formatBytes(totalBytes)} / 2.00 GB
          </span>
        </div>
        <div className="flex items-center gap-2">
          {queue.length > 0 && !uploadingBatch && (
            <button
              type="button"
              onClick={handleClearQueue}
              className="glass-btn-secondary min-h-[44px] rounded-full px-3"
            >
              Clear
            </button>
          )}
          <button
            type="button"
            disabled={!isCanUpload}
            onClick={() => void handleUploadBatch()}
            className="glass-btn-primary min-h-[44px] flex-1 rounded-full text-xs font-bold"
          >
            <Upload className="h-4 w-4" />
            <span>
              {uploadingBatch
                ? `Uploading (${formatBytes(uploadedBytesSum)})...`
                : uploadInBackground
                  ? `በጀርባ ጫን (${queue.length})`
                  : `Upload ${queue.length} ${queue.length === 1 ? 'File' : 'Files'}`}
            </span>
          </button>
        </div>
      </div>

      {/* Local File Preview Overlay */}
      {previewItem && (
        <React.Suspense fallback={null}>
          <MediaPreviewModal
            isOpen={true}
            onClose={() => setPreviewQueueIdx(null)}
            title={previewItem.name}
            description={batchDescription || `${formatBytes(previewItem.size)} · 1 ሙሉ ፋይል (ያለ መከፋፈል)`}
            fileType={classifyUploadKind(previewItem.file)}
            fileUrl=""
            fileName={previewItem.name}
            fileSize={previewItem.size}
            localFile={previewItem.file}
            sha256Hash={previewItem.sha256Hash}
            remoteChannelId={previewItem.result?.remoteChannelId}
            remoteMsgId={previewItem.result?.remoteMsgId}
            previewMsgId={previewItem.result?.previewMsgId}
            canDelete={false}
            onPrevItem={
              previewQueueIdx !== null && previewQueueIdx > 0
                ? () => setPreviewQueueIdx(previewQueueIdx - 1)
                : undefined
            }
            onNextItem={
              previewQueueIdx !== null && previewQueueIdx < queue.length - 1
                ? () => setPreviewQueueIdx(previewQueueIdx + 1)
                : undefined
            }
            itemIndexLabel={
              previewQueueIdx !== null ? `${previewQueueIdx + 1} / ${queue.length}` : undefined
            }
          />
        </React.Suspense>
      )}
    </div>
  );
}
