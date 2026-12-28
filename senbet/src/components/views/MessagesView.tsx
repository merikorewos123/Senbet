import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CheckCheck,
  Clock,
  Download,
  Eye,
  Inbox,
  MailCheck,
  MessageSquare,
  Paperclip,
  PenSquare,
  Play,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  Trash2,
  Users,
  Volume2,
  X,
} from 'lucide-react';
import {
  acknowledgeMessage,
  apiFetch,
  downloadAuthenticatedFile,
  fetchMessageInbox,
  fetchMessagingRecipients,
  fetchSentMessages,
  getEntityDownloadUrl,
  getEntityPreviewUrl,
  getStoredToken,
  getUploadConfig,
  registerDirectTeleDriveUpload,
  sendDirectMessage,
  softDeleteMessage,
  uploadOriginalAndTelegramSegments,
  validateUploadFile,
  type UploadConfigInfo,
} from '../../utils/api';
import { fuzzySearch } from '../../utils/fuzzySearch';
import {
  DEFAULT_DEPARTMENTS,
  DIVISIONS,
  formatEthiopianDateTime,
  formatEthiopianNumeric,
  formatEthiopianReadable,
  formatLastSeenLabel,
  formatMessageTarget,
  getDepartmentLabel,
  getGradeLabel,
  getTodayIsoEat,
  GRADES,
  isAdminStaff,
  isTeacherRole,
  ROLE_LABELS,
  syncDepartmentsRegistry,
} from '../../utils/school';
import { exportUniversal, type UniversalExportFormat } from '../../utils/universalExport';
const MediaPreviewModal = React.lazy(() =>
  import('../MediaPreviewModal').then((m) => ({ default: m.MediaPreviewModal }))
);
import type {
  DepartmentRecord,
  DirectMessageRecord,
  DirectoryRecipient,
  MessageKind,
  MessageTargetMode,
  ResourceType,
  SystemSettings,
  UserRecord,
  UserRole,
} from '../../types';

interface MessagesViewProps {
  currentUser: UserRecord;
  systemSettings?: SystemSettings;
}

type MsgSubTab = 'inbox' | 'sent' | 'compose';

function getAllowedTargetModes(role: UserRole): MessageTargetMode[] {
  if (role === 'student') return ['DIRECT_USERS'];
  if (role === 'dept_member' || role === 'accountant') return ['DIRECT_USERS', 'DEPARTMENT'];
  if (isTeacherRole(role)) return ['DIRECT_USERS', 'GRADE', 'DIVISION'];
  if (role === 'dept_head') return ['DIRECT_USERS', 'DEPARTMENT', 'GRADE', 'DIVISION'];
  return ['DIRECT_USERS', 'DIVISION', 'GRADE', 'DEPARTMENT', 'TEACHERS', 'ALL'];
}

function getTargetModeLabel(mode: MessageTargetMode): string {
  switch (mode) {
    case 'DIRECT_USERS':
      return 'በስም የተመረጡ ሰዎች (Direct Recipients)';
    case 'DIVISION':
      return 'በክፍለ-ደረጃ (ወጣኒ / ማእከላዊ / ወጣት)';
    case 'GRADE':
      return 'በተወሰነ የትምህርት ክፍል (1ኛ–12ኛ)';
    case 'DEPARTMENT':
      return 'በስራ ክፍል (Department)';
    case 'TEACHERS':
      return 'ለሁሉም መምህራን';
    case 'ALL':
      return 'ለሁሉም የሰንበት ትምህርት ቤት ክፍላት';
  }
}

function formatMessageTargetDisplay(mode: MessageTargetMode, value: string): string {
  if (mode === 'DIRECT_USERS') {
    const count = Number(value);
    return Number.isFinite(count) && count > 0 ? `ለ${count} የተመረጡ ተቀባዮች` : 'ለተመረጡ ሰዎች (በስም)';
  }
  return formatMessageTarget(mode.toLowerCase() as any, value);
}

function getDeliveryBadge(status?: string) {
  if (status === 'ACKNOWLEDGED') {
    return {
      label: 'ተቀብያለሁ',
      className: 'border-emerald-400/40 bg-emerald-500/20 text-emerald-200',
    };
  }
  if (status === 'READ') {
    return {
      label: 'ተነቧል',
      className: 'border-sky-400/40 bg-sky-500/20 text-sky-200',
    };
  }
  return {
    label: 'አዲስ (ያልተነበበ)',
    className: 'border-amber-400/45 bg-amber-500/20 text-amber-200',
  };
}

function isAudioAttachment(
  att?: { resourceType?: string | null; fileType?: string | null; fileName?: string | null } | null
): boolean {
  if (!att) return false;
  const rt = (att.resourceType || att.fileType || '').toLowerCase();
  if (rt === 'audio') return true;
  const ext = (att.fileName || '').toLowerCase().split('.').pop() || '';
  return ['mp3', 'wav', 'm4a', 'ogg', 'aac', 'flac', 'opus', 'weba'].includes(ext);
}

function AudioAttachmentPlayer({
  messageId,
  fileName,
  previewUrl,
}: {
  messageId: string;
  fileName: string;
  previewUrl?: string | null;
}) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const blobUrlRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };
  }, [messageId]);

  async function handleLoadAndPlay() {
    if (blobUrl || loading) return;
    setLoading(true);
    setError('');
    try {
      const targetUrl = getEntityPreviewUrl('message', messageId, previewUrl || '');
      const token = getStoredToken();
      const res = await fetch(targetUrl, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const nextUrl = URL.createObjectURL(blob);
      blobUrlRef.current = nextUrl;
      setBlobUrl(nextUrl);
    } catch {
      setError('የድምጽ ፋይሉን ማጫወት አልተቻለም። «አውርድ» ይጠቀሙ።');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="space-y-2">
      {blobUrl ? (
        <audio controls autoPlay src={blobUrl} className="h-9 w-full max-w-md" />
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={loading}
            onClick={handleLoadAndPlay}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-xl border border-amber-300/45 bg-amber-400/20 px-3 py-1.5 text-xs font-semibold text-amber-100 transition-colors hover:bg-amber-400/30 disabled:opacity-60"
          >
            {loading ? <Volume2 className="h-3.5 w-3.5 animate-pulse" /> : <Play className="h-3.5 w-3.5" />}
            <span>{loading ? 'በመጫን ላይ...' : 'ድምጽ አጫውት'}</span>
          </button>
          <span className="truncate text-[11px] text-white/60">{fileName}</span>
        </div>
      )}
      {error && <p className="text-[11px] text-rose-200">{error}</p>}
    </div>
  );
}

export function MessagesView({ currentUser, systemSettings }: MessagesViewProps) {
  const isStudent = currentUser.role === 'student';
  const isLeadership = isAdminStaff(currentUser.role) || currentUser.role === 'dept_head';
  const restrictOrderToLeadership = Boolean(systemSettings?.restrict_order_to_leadership);
  const canSendOrder = !restrictOrderToLeadership || currentUser.role === 'head' || currentUser.role === 'deputy' || currentUser.role === 'dept_head';
  const useEthiopian = systemSettings?.ethiopian_calendar !== false;
  const allowUniversalExport = systemSettings?.universal_exports !== false;

  const allowedModes = useMemo(() => getAllowedTargetModes(currentUser.role), [currentUser.role]);

  const [subTab, setSubTab] = useState<MsgSubTab>('inbox');
  const [kindFilter, setKindFilter] = useState<'ALL' | MessageKind>('ALL');
  const [search, setSearch] = useState('');

  const [inbox, setInbox] = useState<DirectMessageRecord[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [sent, setSent] = useState<DirectMessageRecord[]>([]);
  const [recipients, setRecipients] = useState<DirectoryRecipient[]>([]);
  const [recipientPolicy, setRecipientPolicy] = useState<{ canMessageHead?: boolean; canMessageMembers?: boolean }>({});
  const [departments, setDepartments] = useState<DepartmentRecord[]>(DEFAULT_DEPARTMENTS);
  const [uploadConfig, setUploadConfig] = useState<UploadConfigInfo | null>(null);

  const [loadingInbox, setLoadingInbox] = useState(true);
  const [loadingSent, setLoadingSent] = useState(false);
  const [loadingRecipients, setLoadingRecipients] = useState(false);

  // Compose state
  const [msgKind, setMsgKind] = useState<MessageKind>('MESSAGE');
  const [targetMode, setTargetMode] = useState<MessageTargetMode>('DIRECT_USERS');
  const [targetValue, setTargetValue] = useState('');
  const [recipientSearch, setRecipientSearch] = useState('');
  const [selectedRecipients, setSelectedRecipients] = useState<DirectoryRecipient[]>([]);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [attachmentFile, setAttachmentFile] = useState<File | null>(null);
  const [uploadPercent, setUploadPercent] = useState(0);
  const [uploadStatusText, setUploadStatusText] = useState('');
  const [sending, setSending] = useState(false);

  // Per-message receiver viewport read-receipt tracking
  const inboxCardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const markedReadInFlightRef = useRef<Set<string>>(new Set());
  const visibilityTimersRef = useRef<Map<string, number>>(new Map());

  // Interaction & feedback state
  const [busyMsgId, setBusyMsgId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [expandedSentId, setExpandedSentId] = useState<string | null>(null);
  const [exportingFormat, setExportingFormat] = useState<UniversalExportFormat | null>(null);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // Preview Modal state
  const [previewTarget, setPreviewTarget] = useState<{
    id: string;
    title: string;
    description: string;
    fileType: ResourceType;
    fileName: string;
    fileUrl: string;
  } | null>(null);

  function notifyHeaderBadge() {
    window.dispatchEvent(new Event('senbet:messages-updated'));
  }

  useEffect(() => {
    return () => {
      visibilityTimersRef.current.forEach((tid) => window.clearTimeout(tid));
      visibilityTimersRef.current.clear();
    };
  }, []);

  async function loadInbox(activeKindFilter: 'ALL' | MessageKind = kindFilter) {
    setLoadingInbox(true);
    try {
      const res = await fetchMessageInbox({ limit: 80, kind: activeKindFilter });
      setInbox(res.messages || []);
      setUnreadCount(Number(res.unreadCount || 0));
      notifyHeaderBadge();
    } catch (err: any) {
      setErrorMsg(err?.message || 'ገቢ መልእክቶችን መጫን አልተቻለም።');
    } finally {
      setLoadingInbox(false);
    }
  }

  async function loadSent() {
    setLoadingSent(true);
    try {
      const res = await fetchSentMessages({ limit: 80 });
      setSent(res.messages || []);
    } catch (err: any) {
      setErrorMsg(err?.message || 'የተላኩ መልእክቶችን መጫን አልተቻለም።');
    } finally {
      setLoadingSent(false);
    }
  }

  async function loadDirectoryAndMeta() {
    setLoadingRecipients(true);
    try {
      const [recRes, deptRes, upCfg] = await Promise.all([
        fetchMessagingRecipients(),
        apiFetch<{ departments: DepartmentRecord[] }>('/api/departments').catch(() => ({
          departments: DEFAULT_DEPARTMENTS,
        })),
        getUploadConfig('message').catch(() => null),
      ]);
      setRecipients(recRes.recipients || []);
      setRecipientPolicy({
        canMessageHead: recRes.canMessageHead,
        canMessageMembers: recRes.canMessageMembers,
      });
      setDepartments(deptRes.departments || DEFAULT_DEPARTMENTS);
      syncDepartmentsRegistry(deptRes.departments || DEFAULT_DEPARTMENTS);
      if (upCfg) setUploadConfig(upCfg);
    } catch (err: any) {
      setErrorMsg(err?.message || 'የተቀባዮች ዝርዝር መጫን አልተቻለም።');
    } finally {
      setLoadingRecipients(false);
    }
  }

  useEffect(() => {
    if (subTab === 'inbox') {
      loadInbox(kindFilter);
    } else if (subTab === 'sent') {
      loadSent();
    }
  }, [subTab, kindFilter]);

  useEffect(() => {
    loadDirectoryAndMeta();
  }, []);

  const markReceiverMessageSeen = useCallback(
    async (msg: DirectMessageRecord) => {
      if (msg.deliveryStatus !== 'UNREAD') return;
      if (String(msg.senderId) === String(currentUser.id)) return;
      if (markedReadInFlightRef.current.has(msg.id)) return;
      markedReadInFlightRef.current.add(msg.id);

      try {
        const res = await acknowledgeMessage(msg.id, 'READ');
        const nowIso = new Date().toISOString();
        setInbox((prev) =>
          prev.map((m) =>
            m.id === msg.id
              ? {
                  ...m,
                  deliveryStatus: res.deliveryStatus,
                  readAt: res.readAt || m.readAt || nowIso,
                  acknowledgedAt: res.acknowledgedAt ?? m.acknowledgedAt,
                }
              : m
          )
        );
        setUnreadCount((c) => Math.max(0, c - 1));
        notifyHeaderBadge();
      } catch {
        markedReadInFlightRef.current.delete(msg.id);
      }
    },
    [currentUser.id]
  );

  // Only mark UNREAD inbox messages as READ when the receiver actually sees them on screen
  useEffect(() => {
    if (subTab !== 'inbox' || typeof IntersectionObserver === 'undefined') return;

    const unreadReceiverMsgs = inbox.filter(
      (m) => m.deliveryStatus === 'UNREAD' && String(m.senderId) !== String(currentUser.id)
    );
    if (unreadReceiverMsgs.length === 0) return;

    const byId = new Map(unreadReceiverMsgs.map((m) => [m.id, m]));
    const observer = new IntersectionObserver(
      (entries) => {
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
        for (const entry of entries) {
          const el = entry.target as HTMLElement;
          const msgId = el.dataset.msgId;
          if (!msgId) continue;
          const msg = byId.get(msgId);
          if (!msg) continue;

          if (entry.isIntersecting && entry.intersectionRatio >= 0.35) {
            if (!visibilityTimersRef.current.has(msgId) && !markedReadInFlightRef.current.has(msgId)) {
              const timerId = window.setTimeout(() => {
                visibilityTimersRef.current.delete(msgId);
                markReceiverMessageSeen(msg);
              }, 350);
              visibilityTimersRef.current.set(msgId, timerId);
            }
          } else {
            const pendingTimer = visibilityTimersRef.current.get(msgId);
            if (pendingTimer !== undefined) {
              window.clearTimeout(pendingTimer);
              visibilityTimersRef.current.delete(msgId);
            }
          }
        }
      },
      { threshold: 0.35 }
    );

    for (const msg of unreadReceiverMsgs) {
      const el = inboxCardRefs.current.get(msg.id);
      if (el) observer.observe(el);
    }

    return () => {
      observer.disconnect();
      visibilityTimersRef.current.forEach((tid) => window.clearTimeout(tid));
      visibilityTimersRef.current.clear();
    };
  }, [subTab, inbox, currentUser.id, markReceiverMessageSeen]);

  useEffect(() => {
    if (!canSendOrder && msgKind === 'ORDER') {
      setMsgKind('MESSAGE');
    }
  }, [canSendOrder, msgKind]);

  useEffect(() => {
    if (!allowedModes.includes(targetMode)) {
      setTargetMode(allowedModes[0] || 'DIRECT_USERS');
    }
  }, [allowedModes, targetMode]);

  function handleTargetModeChange(nextMode: MessageTargetMode) {
    setTargetMode(nextMode);
    if (nextMode === 'ALL') setTargetValue('all');
    else if (nextMode === 'TEACHERS') setTargetValue('teachers');
    else if (nextMode === 'DIVISION') setTargetValue('wetani');
    else if (nextMode === 'GRADE') setTargetValue('1');
    else if (nextMode === 'DEPARTMENT') setTargetValue(currentUser.department || departments[0]?.id || 'choir');
    else setTargetValue('');
  }

  const recipientSearchResult = useMemo(() => {
    const query = recipientSearch.trim();
    if (!query) {
      return { matches: recipients.slice(0, 60), suggestion: null as string | null, exactMatch: true };
    }
    return fuzzySearch(
      query,
      recipients,
      (r) =>
        [
          r.fullName,
          ROLE_LABELS[r.role] || r.role,
          r.department ? getDepartmentLabel(r.department) : '',
          r.assignedGrade ? getGradeLabel(r.assignedGrade) : '',
        ].join(' '),
      (r) => r.fullName
    );
  }, [recipientSearch, recipients]);

  function toggleRecipient(rec: DirectoryRecipient) {
    setSelectedRecipients((prev) => {
      const exists = prev.some((x) => String(x.id) === String(rec.id));
      if (exists) return prev.filter((x) => String(x.id) !== String(rec.id));
      return [...prev, rec];
    });
  }

  function handleAttachmentSelect(e: React.ChangeEvent<HTMLInputElement>) {
    setErrorMsg('');
    const file = e.target.files?.[0] || null;
    if (!file) {
      setAttachmentFile(null);
      return;
    }
    const err = validateUploadFile(file, { allowLargeTeledrive: true });
    if (err) {
      setErrorMsg(err);
      setAttachmentFile(null);
      e.target.value = '';
      return;
    }
    setAttachmentFile(file);
  }

  async function handleSend(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    setStatusMsg('');

    if (targetMode === 'DIRECT_USERS' && selectedRecipients.length === 0) {
      setErrorMsg('እባክዎ ቢያንስ አንድ ተቀባይ በስም ይምረጡ።');
      return;
    }
    if (!title.trim() || !body.trim()) {
      setErrorMsg('እባክዎ የመልእክቱን ርዕስ እና ይዘት ያስገቡ።');
      return;
    }

    setSending(true);
    setUploadPercent(0);
    setUploadStatusText('');
    try {
      let attachmentPayload: {
        uploadId?: string;
        originalFileName?: string;
        mimeType?: string;
        fileSize?: number;
      } = {};

      if (attachmentFile) {
        const TELEGRAM_BOT_MAX_BYTES = 20 * 1024 * 1024;
        let uploaded: {
          uploadId: string;
          originalFileName: string;
          mimeType: string;
        };
        if (attachmentFile.size > TELEGRAM_BOT_MAX_BYTES) {
          const tdClient = await import('../../utils/teledriveClient');
          const tdState: { connected: boolean; error?: string; authExpired?: boolean } = await tdClient
            .reconnectBrowserTeleDriveSilent(currentUser.id, { forMessage: true })
            .catch((e: any) => ({ connected: false, error: String(e?.message || '') }));
          if (!tdState.connected) {
            throw new Error(
              tdState.error
                ? `ከBrowser-Direct Telegram Vault ጋር መገናኘት አልተቻለም: ${tdState.error}`
                : tdState.authExpired
                ? 'የTelegram Vault (OTP) ክፍለ-ጊዜ ጊዜው አልፏል። እባክዎ በAdmin Settings → Telegram Vault በOTP እንደገና ይግቡ።'
                : 'ከ20 MB በላይ የሆኑ ፋይሎች (እስከ 2 GB) በBrowser-Direct Telegram Vault (OTP) መጫን አለባቸው። እባክዎ በAdmin Settings → Telegram Vault በOTP ይግቡ።'
            );
          }
          setUploadPercent(2);
          setUploadStatusText('ወደ Telegram እንደ አንድ ሙሉ ፋይል በቀጥታ በመጫን ላይ (Browser-Direct)...');
          const remoteRef = await tdClient.uploadFileDirectBrowserMtproto({
            file: attachmentFile,
            onProgress: (info) => {
              setUploadPercent(Math.min(96, info.percent));
              setUploadStatusText(
                info.status === 'throttled' ? info.statusText : `Single file · ${info.percent}%`
              );
            },
          });
          const reg = await registerDirectTeleDriveUpload({
            ...remoteRef,
            forMessage: true,
          });
          uploaded = {
            uploadId: reg.uploadId,
            originalFileName: reg.originalFileName,
            mimeType: reg.mimeType,
          };
        } else {
          try {
            uploaded = await uploadOriginalAndTelegramSegments(
              attachmentFile,
              (pct, _loaded, _total, status) => {
                setUploadPercent(pct);
                if (status) setUploadStatusText(status);
              },
              { forMessage: true, storageMode: 'teledrive', allowLargeTeledrive: true }
            );
          } catch (relayErr) {
            const tdClient = await import('../../utils/teledriveClient');
            const tdState = await tdClient
              .reconnectBrowserTeleDriveSilent(currentUser.id, { forMessage: true })
              .catch(() => ({ connected: false }));
            if (!tdState.connected) throw relayErr;
            setUploadPercent(2);
            setUploadStatusText('ወደ Telegram እንደ አንድ ሙሉ ፋይል በቀጥታ በመጫን ላይ (Browser-Direct)...');
            const remoteRef = await tdClient.uploadFileDirectBrowserMtproto({
              file: attachmentFile,
              onProgress: (info) => {
                setUploadPercent(Math.min(96, info.percent));
                setUploadStatusText(
                  info.status === 'throttled' ? info.statusText : `Single file · ${info.percent}%`
                );
              },
            });
            const reg = await registerDirectTeleDriveUpload({
              ...remoteRef,
              forMessage: true,
            });
            uploaded = {
              uploadId: reg.uploadId,
              originalFileName: reg.originalFileName,
              mimeType: reg.mimeType,
            };
          }
        }
        attachmentPayload = {
          uploadId: uploaded.uploadId,
          originalFileName: uploaded.originalFileName,
          mimeType: uploaded.mimeType,
          fileSize: attachmentFile.size,
        };
      }

      await sendDirectMessage({
        msgKind,
        targetMode,
        targetValue: targetMode === 'DIRECT_USERS' ? null : targetValue,
        recipientIds: targetMode === 'DIRECT_USERS' ? selectedRecipients.map((r) => r.id) : undefined,
        title: title.trim(),
        body: body.trim(),
        ...attachmentPayload,
      });

      setTitle('');
      setBody('');
      setSelectedRecipients([]);
      setRecipientSearch('');
      setAttachmentFile(null);
      setUploadPercent(0);
      setUploadStatusText('');
      setStatusMsg(
        msgKind === 'ORDER'
          ? 'ትእዛዙ ለተመረጡት ተቀባዮች በተሳካ ሁኔታ ተልኳል።'
          : 'መልእክቱ ለተመረጡት ተቀባዮች በተሳካ ሁኔታ ተልኳል።'
      );
      setSubTab('sent');
      await loadSent();
      notifyHeaderBadge();
    } catch (err: any) {
      setErrorMsg(err?.message || 'መልእክቱን መላክ አልተቻለም።');
    } finally {
      setSending(false);
    }
  }

  async function handleAck(msg: DirectMessageRecord, action: 'READ' | 'ACKNOWLEDGED') {
    setBusyMsgId(msg.id);
    setErrorMsg('');
    try {
      const res = await acknowledgeMessage(msg.id, action);
      const nowIso = new Date().toISOString();
      setInbox((prev) =>
        prev.map((m) =>
          m.id === msg.id
            ? {
                ...m,
                deliveryStatus: res.deliveryStatus,
                readAt: res.readAt || m.readAt || nowIso,
                acknowledgedAt:
                  res.acknowledgedAt || (action === 'ACKNOWLEDGED' ? nowIso : m.acknowledgedAt),
              }
            : m
        )
      );
      if (msg.deliveryStatus === 'UNREAD') {
        setUnreadCount((c) => Math.max(0, c - 1));
      }
      notifyHeaderBadge();
    } catch (err: any) {
      setErrorMsg(err?.message || 'ሁኔታውን ማዘመን አልተቻለም።');
    } finally {
      setBusyMsgId(null);
    }
  }

  async function handleSoftDelete(msgId: string) {
    setBusyMsgId(msgId);
    setErrorMsg('');
    setStatusMsg('');
    try {
      await softDeleteMessage(msgId);
      setInbox((prev) => {
        const target = prev.find((m) => m.id === msgId);
        if (target?.deliveryStatus === 'UNREAD') {
          setUnreadCount((c) => Math.max(0, c - 1));
        }
        return prev.filter((m) => m.id !== msgId);
      });
      setSent((prev) => prev.filter((m) => m.id !== msgId));
      setConfirmDeleteId(null);
      setStatusMsg('መልእክቱ ከእይታዎ ተደብቋል (Soft-deleted)።');
      notifyHeaderBadge();
    } catch (err: any) {
      setErrorMsg(err?.message || 'መልእክቱን ማጥፋት አልተቻለም።');
    } finally {
      setBusyMsgId(null);
    }
  }

  const activeFeed = subTab === 'sent' ? sent : inbox;
  const feedSearch = useMemo(() => {
    const q = search.trim();
    if (!q) return { matches: activeFeed, suggestion: null as string | null, exactMatch: true };
    return fuzzySearch(
      q,
      activeFeed,
      (m) =>
        [
          m.title,
          m.body,
          m.senderName,
          formatMessageTargetDisplay(m.targetMode, m.targetValue),
          ...(m.recipients || []).map((r) => r.recipientName),
        ].join(' '),
      (m) => m.title
    );
  }, [search, activeFeed]);
  const visibleFeed = search.trim() ? feedSearch.matches : activeFeed;

  async function handleExport(format: UniversalExportFormat) {
    setErrorMsg('');
    setExportingFormat(format);
    try {
      const today = getTodayIsoEat();
      const todayEtNumeric = formatEthiopianNumeric(today);
      const isSent = subTab === 'sent';
      await exportUniversal({
        format,
        title: isSent ? 'የተላኩ መልእክቶችና ትእዛዞች ዝርዝር' : 'ገቢ መልእክቶችና ትእዛዞች ዝርዝር',
        meta: `ተጠቃሚ፡ ${currentUser.fullName} · ቀን፡ ${formatEthiopianReadable(today)} (${todayEtNumeric})`,
        headers: isSent
          ? ['ዓይነት', 'ርዕስ', 'ተቀባይ', 'ተነቧል/ተቀብሏል', 'የተነበበበት ሰዓት', 'የተላከበት']
          : ['ዓይነት', 'ላኪ', 'ርዕስ', 'ሁኔታ', 'ቀን'],
        rows: visibleFeed.map((m) =>
          isSent
            ? [
                m.msgKind === 'ORDER' ? 'ትእዛዝ' : 'መልእክት',
                m.title,
                formatMessageTargetDisplay(m.targetMode, m.targetValue),
                `${m.readCount ?? 0}/${m.acknowledgedCount ?? 0}/${m.recipientCount ?? 0}`,
                (m.recipients || [])
                  .filter((r) => r.readAt)
                  .map(
                    (r) =>
                      `${r.recipientName || `#${r.recipientId}`}: ${formatEthiopianDateTime(
                        r.readAt,
                        useEthiopian,
                        { compact: true }
                      )}`
                  )
                  .join(' | ') || 'ገና አልተነበበም',
                formatEthiopianDateTime(m.createdAt, useEthiopian, { compact: true }),
              ]
            : [
                m.msgKind === 'ORDER' ? 'ትእዛዝ' : 'መልእክት',
                `${m.senderName} (${ROLE_LABELS[m.senderRole] || m.senderRole})`,
                m.title,
                getDeliveryBadge(m.deliveryStatus).label,
                formatEthiopianDateTime(m.createdAt, useEthiopian, { compact: true }),
              ]
        ),
        filenameBase: `senbet-messages-${isSent ? 'sent' : 'inbox'}-${todayEtNumeric.replace(/\//g, '-')}`,
      });
      setStatusMsg(`ዝርዝሩ በ${format.toUpperCase()} ወርዷል።`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'ፋይሉን ማውረድ አልተቻለም።');
    } finally {
      setExportingFormat(null);
    }
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-bold text-white">መልእክት እና ትእዛዝ (Direct Messaging & Orders)</h2>
          <p className="mt-0.5 text-xs text-white/70">
            {isStudent
              ? 'ለመምህራንና ለስራ ክፍል ሀላፊዎች በስም መልእክት መላክ እና ወደ እርስዎ የመጡ መልእክቶችን መከታተል ይችላሉ'
              : 'በስም ለተመረጡ ግለሰቦች ወይም ለቡድን መልእክትና ትእዛዝ ይላኩ፤ የእያንዳንዱን ተቀባይ ንባብና መቀበል ይከታተሉ'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {subTab !== 'compose' && visibleFeed.length > 0 && (
            <>
              <button
                type="button"
                disabled={exportingFormat !== null}
                onClick={() => handleExport('pdf')}
                className="glass-btn-secondary px-3 py-1.5 text-xs"
              >
                <Download className="h-3.5 w-3.5" />
                <span>PDF</span>
              </button>
              {allowUniversalExport && (
                <>
                  <button
                    type="button"
                    disabled={exportingFormat !== null}
                    onClick={() => handleExport('docx')}
                    className="glass-btn-secondary px-3 py-1.5 text-xs"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>DOCX</span>
                  </button>
                  <button
                    type="button"
                    disabled={exportingFormat !== null}
                    onClick={() => handleExport('xlsx')}
                    className="glass-btn-secondary px-3 py-1.5 text-xs"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>XLSX</span>
                  </button>
                </>
              )}
            </>
          )}
          <button
            type="button"
            onClick={() => {
              if (subTab === 'sent') loadSent();
              else if (subTab === 'compose') loadDirectoryAndMeta();
              else loadInbox(kindFilter);
              notifyHeaderBadge();
            }}
            className="glass-btn-secondary px-3 py-1.5 text-xs"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>አድስ</span>
          </button>
        </div>
      </div>

      {/* Sub-tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1 rounded-full border border-white/15 bg-white/10 p-1 backdrop-blur-md">
          <button
            type="button"
            onClick={() => setSubTab('inbox')}
            className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
              subTab === 'inbox' ? 'bg-white text-zinc-950 shadow-xs' : 'text-white/80 hover:text-white'
            }`}
          >
            <Inbox className="h-3.5 w-3.5" />
            <span>ገቢ ሳጥን (Inbox)</span>
            {unreadCount > 0 && (
              <span
                className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                  subTab === 'inbox' ? 'bg-amber-500 text-zinc-950' : 'bg-amber-400/25 text-amber-200'
                }`}
              >
                {unreadCount}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setSubTab('sent')}
            className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
              subTab === 'sent' ? 'bg-white text-zinc-950 shadow-xs' : 'text-white/80 hover:text-white'
            }`}
          >
            <MailCheck className="h-3.5 w-3.5" />
            <span>የተላኩ (Sent)</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab('compose')}
            className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
              subTab === 'compose' ? 'bg-amber-300 text-zinc-950 shadow-xs' : 'text-amber-200 hover:text-white'
            }`}
          >
            <PenSquare className="h-3.5 w-3.5" />
            <span>አዲስ መልእክት / ትእዛዝ</span>
          </button>
        </div>

        {subTab === 'inbox' && (
          <div className="flex items-center gap-1 rounded-full border border-white/15 bg-white/10 p-1">
            {(['ALL', 'MESSAGE', 'ORDER'] as const).map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => setKindFilter(k)}
                className={`rounded-full px-3 py-1 text-[11px] font-semibold transition-colors ${
                  kindFilter === k ? 'bg-white text-zinc-950' : 'text-white/75 hover:text-white'
                }`}
              >
                {k === 'ALL' ? 'ሁሉም' : k === 'MESSAGE' ? 'መልእክት' : 'ትእዛዝ'}
              </button>
            ))}
          </div>
        )}
      </div>

      {statusMsg && (
        <div className="rounded-xl border border-emerald-400/35 bg-emerald-950/60 px-4 py-2.5 text-xs font-medium text-emerald-100 backdrop-blur-md">
          {statusMsg}
        </div>
      )}
      {errorMsg && (
        <div className="rounded-xl border border-red-400/35 bg-red-950/60 px-4 py-2.5 text-xs font-medium text-red-100 backdrop-blur-md">
          {errorMsg}
        </div>
      )}

      {/* COMPOSE TAB */}
      {subTab === 'compose' && (
        <form onSubmit={handleSend} className="glass-card rounded-2xl p-6 space-y-5">
          {isStudent && (
            <div className="flex items-start gap-2.5 rounded-xl border border-amber-400/35 bg-amber-950/45 px-4 py-3 text-xs text-amber-100">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
              <div className="space-y-0.5">
                <p className="font-semibold">
                  ለመምህራን እና ለየትኛውም የስራ ክፍል ሀላፊ ብቻ በስማቸው መልእክት መላክ ይችላሉ (ተማሪ ለተማሪ አይፈቀድም)
                </p>
                <p className="text-[11px] text-amber-200/80">
                  {recipientPolicy.canMessageHead ? '· ዋና ሀላፊ (head) ተፈቅዷል' : ''}
                  {recipientPolicy.canMessageMembers ? ' · የክፍል አባላት/ሂሳብ ሹም ተፈቅዷል' : ''}
                </p>
              </div>
            </div>
          )}

          {/* Kind & Target Mode */}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="space-y-1.5">
              <label className="block text-xs font-semibold text-white/85">የመልእክት ዓይነት</label>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setMsgKind('MESSAGE')}
                  className={`rounded-xl border px-3 py-2 text-xs font-bold transition-colors ${
                    msgKind === 'MESSAGE'
                      ? 'border-sky-400/60 bg-sky-500/25 text-white'
                      : 'border-white/15 bg-white/5 text-white/70 hover:bg-white/10'
                  }`}
                >
                  መልእክት (MESSAGE)
                </button>
                <button
                  type="button"
                  disabled={!canSendOrder}
                  onClick={() => setMsgKind('ORDER')}
                  className={`rounded-xl border px-3 py-2 text-xs font-bold transition-colors disabled:opacity-45 disabled:cursor-not-allowed ${
                    msgKind === 'ORDER'
                      ? 'border-amber-400/65 bg-amber-500/25 text-amber-100'
                      : 'border-white/15 bg-white/5 text-white/70 hover:bg-white/10'
                  }`}
                >
                  ትእዛዝ (ORDER)
                </button>
              </div>
              {!canSendOrder && (
                <p className="text-[11px] text-amber-200/80">
                  ትእዛዝ (ORDER) መላክ በአስተዳደር ቅንብር ለአመራሮች ብቻ ተገድቧል።
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-semibold text-white/85">የመላኪያ ዘዴ (Target Mode)</label>
              <select
                value={targetMode}
                disabled={isStudent}
                onChange={(e) => handleTargetModeChange(e.target.value as MessageTargetMode)}
                className="glass-input w-full px-3 py-2 text-xs"
              >
                {allowedModes.map((mode) => (
                  <option key={mode} value={mode} className="bg-slate-900 text-white">
                    {getTargetModeLabel(mode)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Group dropdowns when not DIRECT_USERS */}
          {targetMode === 'DIVISION' && (
            <div>
              <label className="block text-xs font-semibold text-white/85">ክፍለ-ደረጃ ይምረጡ</label>
              <select
                value={targetValue}
                onChange={(e) => setTargetValue(e.target.value)}
                className="glass-input mt-1 w-full px-3 py-2 text-xs"
              >
                {DIVISIONS.map((d) => (
                  <option key={d.id} value={d.id} className="bg-slate-900 text-white">
                    {d.label} ({d.rangeLabel})
                  </option>
                ))}
              </select>
            </div>
          )}

          {targetMode === 'GRADE' && (
            <div>
              <label className="block text-xs font-semibold text-white/85">ክፍል ይምረጡ</label>
              <select
                value={targetValue}
                onChange={(e) => setTargetValue(e.target.value)}
                className="glass-input mt-1 w-full px-3 py-2 text-xs"
              >
                {GRADES.map((g) => (
                  <option key={g} value={String(g)} className="bg-slate-900 text-white">
                    {getGradeLabel(g)}
                  </option>
                ))}
              </select>
            </div>
          )}

          {targetMode === 'DEPARTMENT' && (
            <div>
              <label className="block text-xs font-semibold text-white/85">የስራ ክፍል ይምረጡ</label>
              <select
                value={targetValue}
                onChange={(e) => setTargetValue(e.target.value)}
                className="glass-input mt-1 w-full px-3 py-2 text-xs"
              >
                {departments.map((d) => (
                  <option key={d.id} value={d.id} className="bg-slate-900 text-white">
                    {d.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Named-Recipient Fuzzy Search & Multi-Select Chips */}
          {targetMode === 'DIRECT_USERS' && (
            <div className="space-y-3 rounded-xl border border-white/15 bg-white/[0.04] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex items-center gap-1.5 text-xs font-bold text-white">
                  <Users className="h-3.5 w-3.5 text-amber-300" />
                  <span>የተመረጡ ሰዎች (በስም) · Selected: {selectedRecipients.length}</span>
                </label>
                {selectedRecipients.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setSelectedRecipients([])}
                    className="text-[11px] font-semibold text-rose-200 hover:text-rose-100"
                  >
                    ሁሉንም አጽዳ
                  </button>
                )}
              </div>

              {selectedRecipients.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {selectedRecipients.map((r) => (
                    <span
                      key={r.id}
                      className="inline-flex items-center gap-1.5 rounded-full border border-amber-300/40 bg-amber-400/20 px-2.5 py-1 text-[11px] font-semibold text-amber-100"
                    >
                      <span>{r.fullName}</span>
                      <span className="text-[10px] text-amber-200/80">
                        ({ROLE_LABELS[r.role] || r.role})
                      </span>
                      <button
                        type="button"
                        onClick={() => toggleRecipient(r)}
                        aria-label={`Remove ${r.fullName}`}
                        className="rounded-full p-0.5 hover:bg-white/15"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-white/50" />
                <input
                  type="search"
                  value={recipientSearch}
                  onChange={(e) => setRecipientSearch(e.target.value)}
                  placeholder="በስም፣ በሚና፣ በስራ ክፍል ወይም በክፍል ይፈልጉ (እስከ አያት ስም)..."
                  className="glass-input w-full pl-9 pr-3 py-2 text-xs"
                />
              </div>

              {recipientSearch.trim() && recipientSearchResult.suggestion && !recipientSearchResult.exactMatch && (
                <p className="text-[11px] text-amber-100/90">
                  ምናልባት ይህን ፈልገው ይሆን?{' '}
                  <button
                    type="button"
                    onClick={() => setRecipientSearch(recipientSearchResult.suggestion || '')}
                    className="font-semibold text-amber-300 underline"
                  >
                    {recipientSearchResult.suggestion}
                  </button>
                </p>
              )}

              <div className="max-h-56 overflow-y-auto divide-y divide-white/10 rounded-xl border border-white/10 bg-slate-950/35">
                {loadingRecipients ? (
                  <div className="p-4 text-center text-xs text-white/60">ተቀባዮችን በመጫን ላይ...</div>
                ) : recipientSearchResult.matches.length === 0 ? (
                  <div className="p-4 text-center text-xs text-white/60">
                    ምንም የሚመሳሰል ተቀባይ አልተገኘም።
                  </div>
                ) : (
                  recipientSearchResult.matches.slice(0, 60).map((r) => {
                    const isSelected = selectedRecipients.some((x) => String(x.id) === String(r.id));
                    const seenInfo = r.lastSeenAt ? formatLastSeenLabel(r.lastSeenAt, useEthiopian) : null;
                    return (
                      <button
                        key={r.id}
                        type="button"
                        onClick={() => toggleRecipient(r)}
                        className={`flex w-full items-center justify-between gap-3 px-3.5 py-2 text-left text-xs transition-colors ${
                          isSelected ? 'bg-amber-400/15 text-white' : 'text-white/85 hover:bg-white/[0.06]'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="truncate font-semibold">{r.fullName}</p>
                            {seenInfo && (
                              <span
                                className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] tabular-nums ${
                                  seenInfo.isOnline
                                    ? 'bg-emerald-500/20 text-emerald-200'
                                    : 'bg-white/10 text-white/70'
                                }`}
                              >
                                <span
                                  className={`h-1.5 w-1.5 rounded-full ${
                                    seenInfo.isOnline ? 'bg-emerald-400' : 'bg-white/40'
                                  }`}
                                />
                                <span>
                                  {seenInfo.isOnline ? seenInfo.label : `የመጨረሻ ጉብኝት፡ ${seenInfo.label}`}
                                </span>
                              </span>
                            )}
                          </div>
                          <p className="truncate text-[11px] text-white/60">
                            {ROLE_LABELS[r.role] || r.role}
                            {r.department ? ` · ${getDepartmentLabel(r.department)}` : ''}
                            {r.assignedGrade ? ` · ${getGradeLabel(r.assignedGrade)}` : ''}
                          </p>
                        </div>
                        <span
                          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md border ${
                            isSelected
                              ? 'border-amber-300 bg-amber-300 text-zinc-950'
                              : 'border-white/25 bg-white/5 text-transparent'
                          }`}
                        >
                          <Check className="h-3.5 w-3.5" />
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {/* Title & Body */}
          <div className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-white/85">ርዕስ</label>
              <input
                type="text"
                required
                maxLength={250}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={msgKind === 'ORDER' ? 'የትእዛዙ ርዕስ...' : 'የመልእክቱ ርዕስ...'}
                className="glass-input mt-1 w-full px-3.5 py-2 text-xs"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-white/85">ዝርዝር መልእክት</label>
              <textarea
                rows={4}
                required
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder="መልእክቱን ወይም ትእዛዙን እዚህ ይጻፉ..."
                className="glass-input mt-1 w-full px-3.5 py-2 text-xs"
              />
            </div>

            {/* Optional Attachment */}
            <div>
              <label className="block text-xs font-semibold text-white/85">ፋይል አያይዝ (ከተፈለገ)</label>
              <div className="mt-1 flex flex-wrap items-center gap-3">
                <input
                  type="file"
                  onChange={handleAttachmentSelect}
                  className="text-xs text-white/80 file:mr-3 file:rounded-lg file:border file:border-white/20 file:bg-white/10 file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-white hover:file:bg-white/20"
                />
                {attachmentFile && (
                  <button
                    type="button"
                    onClick={() => setAttachmentFile(null)}
                    className="inline-flex items-center gap-1 text-[11px] text-rose-200 hover:text-rose-100"
                  >
                    <X className="h-3 w-3" /> ፋይሉን አንሳ ({attachmentFile.name})
                  </button>
                )}
              </div>
              {sending && attachmentFile && (
                <div className="mt-2 space-y-1">
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/15">
                    <div
                      className="h-full rounded-full bg-sky-400 transition-all"
                      style={{ width: `${uploadPercent}%` }}
                    />
                  </div>
                  <p className="text-[11px] text-sky-200">
                    {uploadStatusText || 'ፋይሉን በመጫን ላይ...'} ({uploadPercent}%)
                  </p>
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center justify-between gap-3 pt-1">
            <span className="text-[11px] text-white/55">
              {isLeadership ? 'የስራ ሂደትና ደህንነት በአገልጋዩ ላይ ይረጋገጣል።' : 'ተማሪ-ለተማሪ መልእክት በሰርቨር ደረጃ የተከለከለ ነው።'}
            </span>
            <button type="submit" disabled={sending} className="glass-btn-primary">
              <Send className="h-3.5 w-3.5" />
              <span>{sending ? 'በመላክ ላይ...' : msgKind === 'ORDER' ? 'ትእዛዝ ላክ' : 'መልእክት ላክ'}</span>
            </button>
          </div>
        </form>
      )}

      {/* INBOX & SENT FEEDS */}
      {subTab !== 'compose' && (
        <div className="space-y-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3.5 top-2.5 h-3.5 w-3.5 text-white/50" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="መልእክቶችን፣ ትእዛዞችን ወይም የሰው ስም ይፈልጉ..."
              aria-label="Search messages and orders"
              className="glass-input w-full pl-9 pr-3.5 py-2 text-xs"
            />
          </div>

          {search.trim() && feedSearch.suggestion && !feedSearch.exactMatch && (
            <p className="px-1 text-xs text-amber-100/90" role="status">
              ምናልባት ይህን ፈልገው ይሆን?{' '}
              <button
                type="button"
                onClick={() => setSearch(feedSearch.suggestion || '')}
                className="font-semibold text-amber-300 underline decoration-amber-300/60 underline-offset-2"
              >
                {feedSearch.suggestion}
              </button>
            </p>
          )}

          {(subTab === 'inbox' ? loadingInbox : loadingSent) ? (
            <div className="glass-card rounded-2xl p-8 text-center text-xs text-white/65">
              መልእክቶችን በመጫን ላይ...
            </div>
          ) : visibleFeed.length === 0 ? (
            <div className="glass-card rounded-2xl p-8 text-center text-xs text-white/65">
              <MessageSquare className="mx-auto mb-2 h-6 w-6 text-white/50" />
              <p>
                {subTab === 'sent'
                  ? 'እስካሁን የላኩት መልእክት ወይም ትእዛዝ የለም።'
                  : 'ወደ እርስዎ የተላከ መልእክት ወይም ትእዛዝ የለም።'}
              </p>
            </div>
          ) : (
            visibleFeed.map((msg) => {
              const badge = getDeliveryBadge(msg.deliveryStatus);
              const att = msg.attachment;
              const isBusy = busyMsgId === msg.id;
              const isSentTab = subTab === 'sent';
              const recipientList = msg.recipients || [];

              return (
                <article
                  key={msg.id}
                  data-msg-id={msg.id}
                  ref={(el) => {
                    if (el && !isSentTab) {
                      inboxCardRefs.current.set(msg.id, el);
                    } else {
                      inboxCardRefs.current.delete(msg.id);
                    }
                  }}
                  className={`glass-card rounded-2xl p-5 space-y-3 ${
                    !isSentTab && msg.deliveryStatus === 'UNREAD' ? 'border-amber-400/45 bg-amber-950/15' : ''
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-white/70">
                      <span
                        className={`rounded-md border px-2 py-0.5 text-[10px] font-bold ${
                          msg.msgKind === 'ORDER'
                            ? 'border-amber-400/45 bg-amber-500/20 text-amber-200'
                            : 'border-sky-400/40 bg-sky-500/20 text-sky-200'
                        }`}
                      >
                        {msg.msgKind === 'ORDER' ? 'ትእዛዝ (ORDER)' : 'መልእክት'}
                      </span>
                      <span>
                        {isSentTab
                          ? `ተቀባዮች፡ ${msg.recipientCount ?? recipientList.length}`
                          : `ላኪ፡ ${msg.senderName} (${ROLE_LABELS[msg.senderRole] || msg.senderRole})`}
                      </span>
                      {!isSentTab && msg.senderLastSeenAt && (() => {
                        const senderSeen = formatLastSeenLabel(msg.senderLastSeenAt, useEthiopian);
                        return (
                          <>
                            <span aria-hidden="true">·</span>
                            <span
                              className={`inline-flex items-center gap-1 text-[11px] tabular-nums ${
                                senderSeen.isOnline ? 'text-emerald-200' : 'text-white/65'
                              }`}
                            >
                              <span
                                className={`h-1.5 w-1.5 rounded-full ${
                                  senderSeen.isOnline ? 'bg-emerald-400' : 'bg-white/40'
                                }`}
                              />
                              <span>
                                {senderSeen.isOnline
                                  ? senderSeen.label
                                  : `የላኪው የመጨረሻ ጉብኝት፡ ${senderSeen.label}`}
                              </span>
                            </span>
                          </>
                        );
                      })()}
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {formatEthiopianDateTime(msg.createdAt, useEthiopian, { compact: true })}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {!isSentTab ? (
                        <span className={`rounded-full border px-2.5 py-0.5 text-[10px] font-bold ${badge.className}`}>
                          {badge.label}
                          {msg.readAt
                            ? ` · ${formatEthiopianDateTime(msg.readAt, useEthiopian, { compact: true })}`
                            : ''}
                        </span>
                      ) : (
                        <span className="rounded-full border border-white/15 bg-white/10 px-2.5 py-0.5 font-mono text-[10px] text-white/85">
                          ተነቧል {msg.readCount ?? 0}/{msg.recipientCount ?? recipientList.length} · ተቀብሏል{' '}
                          {msg.acknowledgedCount ?? 0}
                        </span>
                      )}
                    </div>
                  </div>

                  <div>
                    <h3 className="text-base font-bold text-white">{msg.title}</h3>
                    <p className="mt-1.5 text-sm leading-relaxed text-white/85 whitespace-pre-line">
                      {msg.body}
                    </p>
                  </div>

                  {/* Attachment */}
                  {att && att.fileName && (
                    <div className="space-y-2.5 rounded-xl border border-white/15 bg-white/[0.04] px-3.5 py-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          {isAudioAttachment(att) ? (
                            <Volume2 className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                          ) : (
                            <Paperclip className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                          )}
                          <span className="truncate font-medium text-white">{att.fileName}</span>
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              setPreviewTarget({
                                id: msg.id,
                                title: msg.title,
                                description: msg.body,
                                fileType: ((att as any).resourceType || att.fileType || (isAudioAttachment(att) ? 'audio' : 'doc')) as ResourceType,
                                fileName: att.fileName || 'attachment',
                                fileUrl: att.previewUrl || '',
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-lg border border-white/20 bg-white/10 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-white/20"
                          >
                            <Eye className="h-3 w-3" />
                            <span>ክፈት</span>
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              downloadAuthenticatedFile(
                                getEntityDownloadUrl('message', msg.id, att.downloadUrl || '', att.fileName),
                                att.fileName || 'attachment'
                              )
                            }
                            className="inline-flex items-center gap-1 rounded-lg border border-sky-400/35 bg-sky-500/15 px-2.5 py-1 text-[11px] font-semibold text-sky-100 hover:bg-sky-500/25"
                          >
                            <Download className="h-3 w-3" />
                            <span>አውርድ</span>
                          </button>
                        </div>
                      </div>
                      {isAudioAttachment(att) && (
                        <AudioAttachmentPlayer
                          messageId={msg.id}
                          fileName={att.fileName}
                          previewUrl={att.previewUrl}
                        />
                      )}
                    </div>
                  )}

                  {/* Sent Tab Per-Recipient Delivery Breakdown */}
                  {isSentTab && recipientList.length > 0 && (
                    <div className="rounded-xl border border-white/10 bg-slate-950/35 p-3 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-semibold text-white/75">
                          የእያንዳንዱ ተቀባይ ሁኔታ ({recipientList.length})
                        </span>
                        {recipientList.length > 4 && (
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedSentId((prev) => (prev === msg.id ? null : msg.id))
                            }
                            className="text-[11px] font-semibold text-amber-200 hover:text-amber-100"
                          >
                            {expandedSentId === msg.id ? 'ሰብስብ' : `ሁሉንም አሳይ (${recipientList.length})`}
                          </button>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {(expandedSentId === msg.id ? recipientList : recipientList.slice(0, 6)).map((r) => {
                          const recRole = (r.recipientRole || (r as any).recipientRoleSnapshot || '') as UserRole;
                          const recBadge = getDeliveryBadge(r.deliveryStatus);
                          const readWhen = r.readAt
                            ? formatEthiopianDateTime(r.readAt, useEthiopian, { compact: true })
                            : null;
                          const ackWhen =
                            r.acknowledgedAt && r.acknowledgedAt !== r.readAt
                              ? formatEthiopianDateTime(r.acknowledgedAt, useEthiopian, { compact: true })
                              : null;
                          const seenInfo = r.recipientLastSeenAt
                            ? formatLastSeenLabel(r.recipientLastSeenAt, useEthiopian)
                            : null;
                          return (
                            <span
                              key={String(r.recipientId)}
                              title={
                                `${
                                  readWhen
                                    ? `ተነቧል፡ ${formatEthiopianDateTime(r.readAt, useEthiopian)}${
                                        r.acknowledgedAt
                                          ? ` | ተቀብሏል፡ ${formatEthiopianDateTime(r.acknowledgedAt, useEthiopian)}`
                                          : ''
                                      }`
                                    : 'ገና አልተነበበም'
                                }${
                                  seenInfo
                                    ? ` | የመጨረሻ ጉብኝት፡ ${
                                        seenInfo.isOnline
                                          ? seenInfo.label
                                          : formatEthiopianDateTime(r.recipientLastSeenAt, useEthiopian)
                                      }`
                                    : ''
                                }`
                              }
                              className={`inline-flex flex-wrap items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] ${recBadge.className}`}
                            >
                              <span className="font-semibold">{r.recipientName || `#${r.recipientId}`}</span>
                              {recRole && (
                                <span className="opacity-75">({ROLE_LABELS[recRole] || recRole})</span>
                              )}
                              <span className="font-mono text-[10px]">· {recBadge.label}</span>
                              {readWhen && (
                                <span className="inline-flex items-center gap-1 font-mono text-[10px] text-white/90 tabular-nums">
                                  <Clock className="h-2.5 w-2.5 shrink-0 opacity-85" />
                                  <span>ተነቧል፡ {readWhen}</span>
                                  {ackWhen && <span>· ተቀብሏል፡ {ackWhen}</span>}
                                </span>
                              )}
                              {seenInfo && (
                                <span
                                  className={`inline-flex items-center gap-1 font-mono text-[10px] tabular-nums ${
                                    seenInfo.isOnline ? 'text-emerald-200' : 'text-white/75'
                                  }`}
                                >
                                  <span>·</span>
                                  <span>
                                    {seenInfo.isOnline ? seenInfo.label : `ጉብኝት፡ ${seenInfo.label}`}
                                  </span>
                                </span>
                              )}
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Actions Row */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-2.5">
                    {!isSentTab ? (
                      <div className="flex flex-wrap items-center gap-2">
                        {msg.deliveryStatus !== 'ACKNOWLEDGED' && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleAck(msg, 'ACKNOWLEDGED')}
                            className="inline-flex items-center gap-1 rounded-lg border border-emerald-400/40 bg-emerald-500/20 px-3 py-1 text-[11px] font-bold text-emerald-100 hover:bg-emerald-500/30 disabled:opacity-50"
                          >
                            <CheckCheck className="h-3.5 w-3.5" />
                            <span>ተቀብያለሁ (Acknowledge)</span>
                          </button>
                        )}
                      </div>
                    ) : (
                      <span className="text-[11px] text-white/55">
                        Shard: <span className="font-mono">{msg.shardId || 'org01_s1'}</span>
                      </span>
                    )}

                    {confirmDeleteId === msg.id ? (
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleSoftDelete(msg.id)}
                          className="rounded-lg border border-rose-400/50 bg-rose-500/25 px-2.5 py-1 text-[11px] font-bold text-rose-100 hover:bg-rose-500/40"
                        >
                          {isBusy ? '...' : 'አረጋግጥ'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="rounded-lg border border-white/15 bg-white/5 px-2 py-1 text-[11px] text-white/75"
                        >
                          ተው
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setConfirmDeleteId(msg.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-rose-400/30 bg-rose-500/10 px-2.5 py-1 text-[11px] font-semibold text-rose-200 hover:bg-rose-500/20 disabled:opacity-50"
                      >
                        <Trash2 className="h-3 w-3" />
                        <span>አጥፋ</span>
                      </button>
                    )}
                  </div>
                </article>
              );
            })
          )}
        </div>
      )}

      {previewTarget && (
        <React.Suspense fallback={null}>
          <MediaPreviewModal
            isOpen={true}
            onClose={() => setPreviewTarget(null)}
            title={previewTarget.title}
            description={previewTarget.description}
            fileType={previewTarget.fileType}
            fileUrl={previewTarget.fileUrl}
            fileName={previewTarget.fileName}
            entityKind="message"
            entityId={previewTarget.id}
          />
        </React.Suspense>
      )}
    </div>
  );
}
