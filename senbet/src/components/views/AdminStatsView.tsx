import { useEffect, useState } from 'react';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  BookOpen,
  CheckCircle2,
  ClipboardCheck,
  Cloud,
  CloudUpload,
  Copy,
  Database,
  Download,
  Eye,
  EyeOff,
  FileClock,
  FileCode2,
  FolderSync,
  HardDrive,
  KeyRound,
  Link2,
  Mail,
  MessageCircle,
  MessageSquare,
  Pencil,
  Phone,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  apiFetch,
  clearTeleCloudConfig,
  clearTeleDriveConfig,
  downloadAuthenticatedFile,
  fetchTeleCloudConfig,
  fetchTeleDriveConfig,
  getSystemSettings,
  invalidateUploadConfigCache,
  reorderDriveAccounts,
  reorderTiDbShards,
  rotateTeleDriveBearerToken,
  saveTeleCloudConfig,
  saveTeleDriveConfig,
  sendTeleDriveLoginCode,
  testTeleCloudConnection,
  testTeleDriveConnection,
  updateSystemSettings,
  verifyTeleDriveLoginCode,
} from '../../utils/api';
import {
  formatEthiopianDate,
  formatEthiopianDateTime,
  formatEthiopianNumeric,
  formatEthiopianReadable,
  getTodayIsoEat,
} from '../../utils/school';
import { exportUniversal, type UniversalExportFormat } from '../../utils/universalExport';
import type {
  AuditLogEntry,
  BackupQueueItem,
  BackupQueueResponse,
  DiagnosticsReport,
  DriveTelegramSyncResult,
  InfrastructureDriveItem,
  InfrastructureShardItem,
  InfrastructureSnapshot,
  PermanentStorageProvider,
  SystemSettings,
  TeleCloudConfig,
  TeleDriveConfig,
  TeleDriveEdition,
  TelegramBridgeConfig,
  UserRecord,
} from '../../types';

interface AdminStatsViewProps {
  currentUser?: UserRecord;
  systemSettings?: SystemSettings;
  onSettingsUpdated?: (settings: SystemSettings) => void;
}

interface AdminStatsPayload {
  summary: {
    totalStudents: number;
    totalTeachers: number;
    totalDeptMembers: number;
    attendanceRate: number;
    pendingReports: number;
    totalResources: number;
  };
  studentsPerGrade: {
    grade: number;
    label: string;
    division: 'wetani' | 'maekelawi' | 'wetat';
    count: number;
  }[];
  divisionTotals: {
    division: string;
    label: string;
    count: number;
  }[];
  attendanceTrends: {
    date: string;
    present: number;
    absent: number;
    late: number;
    excused: number;
    total: number;
    rate: number;
  }[];
}

const DIVISION_COLORS: Record<'wetani' | 'maekelawi' | 'wetat', string> = {
  wetani: '#FBBF24',
  maekelawi: '#34D399',
  wetat: '#60A5FA',
};

const DIVISION_LABELS_AM: Record<'wetani' | 'maekelawi' | 'wetat', string> = {
  wetani: 'ወጣኒ',
  maekelawi: 'ማእከላዊ',
  wetat: 'ወጣት',
};

const SETTING_ITEMS: Array<{
  key: keyof Pick<
    SystemSettings,
    | 'ethiopian_calendar'
    | 'absence_alerts'
    | 'telegram_bridge_notifications'
    | 'registration_approval_queue'
    | 'universal_exports'
  >;
  label: string;
  desc: string;
}> = [
  {
    key: 'ethiopian_calendar',
    label: 'የኢትዮጵያ ዘመን አቆጣጠር (ዓ.ም.)',
    desc: 'ቀናትን በግዕዝ/ኢትዮጵያዊ አቆጣጠር በሪፖርቶችና በአቴንዳንስ ሰንጠረዥ ላይ ያሳያል',
  },
  {
    key: 'absence_alerts',
    label: 'የ3+ ተከታታይ ሰንበት መቅረት ማንቂያ',
    desc: 'አንድ ተማሪ 3 ተከታታይ ቀን ሲቀር ለመምህራንና ለአስተዳደሩ ማንቂያ ያሳያል',
  },
  {
    key: 'telegram_bridge_notifications',
    label: 'የTelegram ድልድይ ማሳወቂያ',
    desc: 'ከ18 MiB በላይ ፋይሎች ወደ Telegram ሲላኩ እና ሲታደሱ ክትትል ያደርጋል',
  },
  {
    key: 'registration_approval_queue',
    label: 'የPending ተማሪ ምዝገባ ማጽደቂያ ሰልፍ',
    desc: 'አዳዲስ ተማሪዎች ሲመዘገቡ በአስተዳደር እስኪጸድቁ ድረስ በPending ያቆያል',
  },
  {
    key: 'universal_exports',
    label: 'ሁለገብ ማውረጃ (PDF / DOCX / XLSX)',
    desc: 'ውጤትን፣ አቴንዳንስን፣ የአባላት ዝርዝርንና የሂሳብ ሪፖርትን በ3 ቅርጸት ማውረድ ይፈቅዳል',
  },
];

const MESSAGING_SETTING_ITEMS: Array<{
  key: keyof Pick<
    SystemSettings,
    | 'student_can_message_head'
    | 'student_can_message_members'
    | 'restrict_order_to_leadership'
  >;
  label: string;
  desc: string;
}> = [
  {
    key: 'student_can_message_head',
    label: 'ተማሪ ለዋና ሀላፊ (head) መልእክት መላክ ይችላል',
    desc: 'ሲበራ ተማሪዎች በስም ለዋና ሀላፊ መልእክት መላክ ይችላሉ (ተማሪ-ለተማሪ ሁልጊዜ የተከለከለ ነው)',
  },
  {
    key: 'student_can_message_members',
    label: 'ተማሪ ለስራ ክፍል አባላትና ሂሳብ ሹም መልእክት መላክ ይችላል',
    desc: 'ሲበራ ተማሪዎች ለመምህራንና ክፍል ሀላፊዎች በተጨማሪ ለክፍል አባላትና ሂሳብ ሹም መላክ ይችላሉ',
  },
  {
    key: 'restrict_order_to_leadership',
    label: 'ትእዛዝ (ORDER) መላክን ለአመራሮች ብቻ ገድብ',
    desc: 'ሲበራ የORDER አይነት መልእክቶችን መላክ የሚችሉት head፣ deputy እና dept_head ብቻ ናቸው',
  },
];

const GAS_SETUP_GUIDE_TEMPLATE = `// SENBET Multi-Drive Google Apps Script (Code.gs) Setup Steps:
// 1. Go to https://script.google.com on the target Google account & create a New Project.
// 2. Copy the repository's senbet/Code.gs file into Code.gs and update UPLOAD_FOLDER_ID (optional).
// 3. In Project Settings -> Script Properties, optionally add:
//    - GAS_HMAC_SECRET = <strong shared secret matching Per-Drive HMAC/Token above>
//    - OR GAS_SECRET_TOKEN = <shared static token>
// 4. Click Deploy -> New deployment -> Web app:
//    - Execute as: Me
//    - Who has access: Anyone
// 5. Copy the resulting Web App URL (https://script.google.com/macros/s/.../exec)
//    and paste it into the "Google Apps Script Web App URL" field in SENBET.`;

function parseClientMysqlUrl(rawUrl: string): {
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  database?: string;
} | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const normalized = trimmed.replace(/^mysqls?:\/\//i, 'https://').replace(/^tidb:\/\//i, 'https://');
    const parsed = new URL(normalized);
    return {
      host: parsed.hostname || undefined,
      port: parsed.port ? Number(parsed.port) : 4000,
      username: decodeURIComponent(parsed.username || '') || undefined,
      password: decodeURIComponent(parsed.password || '') || undefined,
      database: parsed.pathname.replace(/^\/+/, '').split('/')[0] || undefined,
    };
  } catch {
    return null;
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(2)} GiB`;
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function healthStatusColor(status: string): string {
  const s = String(status || '').toUpperCase();
  if (s === 'ACTIVE' || s === 'OK') return 'text-emerald-300';
  if (s.includes('LOW') || s.includes('WARN') || s.includes('THROTT')) return 'text-amber-300';
  return 'text-rose-300';
}

export function AdminStatsView({
  currentUser,
  systemSettings,
  onSettingsUpdated,
}: AdminStatsViewProps) {
  const shouldReduceMotion = useReducedMotion();
  const isSupremeHead = currentUser?.role === 'head';
  const canViewAuditLogs = currentUser?.role === 'head' || currentUser?.role === 'deputy';

  const [section, setSection] = useState<'overview' | 'settings' | 'diagnostics' | 'audit'>('overview');
  const [data, setData] = useState<AdminStatsPayload | null>(null);
  const [localSettings, setLocalSettings] = useState<SystemSettings | undefined>(systemSettings);
  const [diagnostics, setDiagnostics] = useState<DiagnosticsReport | null>(null);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);

  const [loading, setLoading] = useState(true);
  const [probing, setProbing] = useState(false);
  const [savingSettingKey, setSavingSettingKey] = useState<string | null>(null);
  const [exportingFormat, setExportingFormat] = useState<UniversalExportFormat | null>(null);
  const [error, setError] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [attendanceMetric, setAttendanceMetric] = useState<'counts' | 'rate'>('counts');

  // Admin Drive Apps Script, Folder ID & Telegram Permanent Vault state
  const [tgConfig, setTgConfig] = useState<TelegramBridgeConfig | null>(null);
  const [tgDriveScriptUrlInput, setTgDriveScriptUrlInput] = useState('');
  const [tgBotTokenInput, setTgBotTokenInput] = useState('');
  const [tgChatIdInput, setTgChatIdInput] = useState('');
  const [tgFolderIdInput, setTgFolderIdInput] = useState('');
  const [tgAutoRelay, setTgAutoRelay] = useState(true);
  const [resendApiKeyInput, setResendApiKeyInput] = useState('');
  const [resendFromEmailInput, setResendFromEmailInput] = useState('');
  const [gasOtpUrlInput, setGasOtpUrlInput] = useState('');
  const [gasHmacSecretInput, setGasHmacSecretInput] = useState('');
  const [savingTgConfig, setSavingTgConfig] = useState(false);
  const [syncingDriveToTg, setSyncingDriveToTg] = useState(false);
  const [restoringKey, setRestoringKey] = useState<string | null>(null);
  const [lastSyncResult, setLastSyncResult] = useState<DriveTelegramSyncResult | null>(null);
  const [backupQueue, setBackupQueue] = useState<BackupQueueResponse | null>(null);

  // Messaging rate limit & Permanent Storage Provider state
  const [msgRateLimitInput, setMsgRateLimitInput] = useState(
    systemSettings?.message_rate_limit_per_min ?? 20
  );
  const [savingRateLimit, setSavingRateLimit] = useState(false);
  const [savingProvider, setSavingProvider] = useState(false);

  // Ethio telecom TeleCloud Object Storage (S3) Config & Test State
  const [tcConfig, setTcConfig] = useState<TeleCloudConfig | null>(null);
  const [tcEnabled, setTcEnabled] = useState(false);
  const [tcEndpointUrl, setTcEndpointUrl] = useState('https://obs.ethiotelecom.et');
  const [tcRegion, setTcRegion] = useState('af-east-1');
  const [tcBucketName, setTcBucketName] = useState('');
  const [tcAccessKeyId, setTcAccessKeyId] = useState('');
  const [tcSecretAccessKey, setTcSecretAccessKey] = useState('');
  const [tcKeyPrefix, setTcKeyPrefix] = useState('senbet/');
  const [savingTcConfig, setSavingTcConfig] = useState(false);
  const [testingTc, setTestingTc] = useState(false);
  const [tcTestResult, setTcTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  // TeleDrive Permanent Uploader-Owned Storage State (with Auto Telegram MTProto -> URL & Bearer Token)
  const [tdConfig, setTdConfig] = useState<TeleDriveConfig | null>(null);
  const [tdEnabled, setTdEnabled] = useState(false);
  const [tdEdition, setTdEdition] = useState<TeleDriveEdition>('senapati484');
  const [tdEndpointUrl, setTdEndpointUrl] = useState('');
  const [tdApiToken, setTdApiToken] = useState('');
  const [tdShowApiToken, setTdShowApiToken] = useState(false);
  const [tdBotToken, setTdBotToken] = useState('');
  const [tdChannelId, setTdChannelId] = useState('');
  const [tdApiId, setTdApiId] = useState('');
  const [tdApiHash, setTdApiHash] = useState('');
  const [tdPhoneNumber, setTdPhoneNumber] = useState('');
  const [tdAuthSessionId, setTdAuthSessionId] = useState('');
  const [tdPhoneCode, setTdPhoneCode] = useState('');
  const [td2faPassword, setTd2faPassword] = useState('');
  const [tdNeedsPassword, setTdNeedsPassword] = useState(false);
  const [sendingTdCode, setSendingTdCode] = useState(false);
  const [verifyingTdCode, setVerifyingTdCode] = useState(false);
  const [rotatingTdToken, setRotatingTdToken] = useState(false);
  const [copiedTdField, setCopiedTdField] = useState<'url' | 'token' | null>(null);
  const [savingTdConfig, setSavingTdConfig] = useState(false);
  const [testingTd, setTestingTd] = useState(false);
  const [tdTestResult, setTdTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  // Dynamic Unlimited Multi-TiDB & Multi-Drive (D1..Dn) Pool State
  const [infra, setInfra] = useState<InfrastructureSnapshot | null>(null);
  const [showShardForm, setShowShardForm] = useState(false);
  const [editingShardId, setEditingShardId] = useState<string | null>(null);
  const [shardIdInput, setShardIdInput] = useState('org01_s1');
  const [shardIndexInput, setShardIndexInput] = useState(1);
  const [shardLabelInput, setShardLabelInput] = useState('');
  const [shardOrgEmailInput, setShardOrgEmailInput] = useState('');
  const [shardConnectionUrlInput, setShardConnectionUrlInput] = useState('');
  const [shardOrgIndex, setShardOrgIndex] = useState(1);
  const [shardStarterIndex, setShardStarterIndex] = useState(1);
  const [shardHost, setShardHost] = useState('');
  const [shardPortInput, setShardPortInput] = useState(4000);
  const [shardUsername, setShardUsername] = useState('');
  const [shardPassword, setShardPassword] = useState('');
  const [shardPasswordMask, setShardPasswordMask] = useState('');
  const [shardDatabase, setShardDatabase] = useState('');
  const [shardMaxGbInput, setShardMaxGbInput] = useState(4.5);
  const [shardEnabled, setShardEnabled] = useState(true);
  const [testingShard, setTestingShard] = useState(false);
  const [savingShard, setSavingShard] = useState(false);
  const [rebalancingShards, setRebalancingShards] = useState(false);
  const [reorderingShards, setReorderingShards] = useState(false);
  const [shardTestResult, setShardTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [confirmDeleteShardId, setConfirmDeleteShardId] = useState<string | null>(null);
  const [busyShardId, setBusyShardId] = useState<string | null>(null);

  const [showDriveForm, setShowDriveForm] = useState(false);
  const [editingDriveId, setEditingDriveId] = useState<string | null>(null);
  const [driveIdInput, setDriveIdInput] = useState('D1');
  const [driveAccountIndexInput, setDriveAccountIndexInput] = useState(1);
  const [driveLabelInput, setDriveLabelInput] = useState('');
  const [driveOwnerEmailInput, setDriveOwnerEmailInput] = useState('');
  const [driveScriptUrlInput, setDriveScriptUrlInput] = useState('');
  const [driveFolderIdInput, setDriveFolderIdInput] = useState('');
  const [driveHmacSecretInput, setDriveHmacSecretInput] = useState('');
  const [driveHmacSecretMask, setDriveHmacSecretMask] = useState('');
  const [driveEnabled, setDriveEnabled] = useState(true);
  const [testingDrive, setTestingDrive] = useState(false);
  const [savingDrive, setSavingDrive] = useState(false);
  const [probingDrives, setProbingDrives] = useState(false);
  const [reorderingDrives, setReorderingDrives] = useState(false);
  const [showGasTemplateModal, setShowGasTemplateModal] = useState(false);
  const [copiedGasTemplate, setCopiedGasTemplate] = useState(false);
  const [driveTestResult, setDriveTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [confirmDeleteDriveId, setConfirmDeleteDriveId] = useState<string | null>(null);
  const [busyDriveId, setBusyDriveId] = useState<string | null>(null);

  const useEthiopian = (localSettings || systemSettings)?.ethiopian_calendar !== false;
  const allowUniversalExport = (localSettings || systemSettings)?.universal_exports !== false;

  useEffect(() => {
    if (systemSettings) {
      setLocalSettings(systemSettings);
      if (systemSettings.message_rate_limit_per_min !== undefined) {
        setMsgRateLimitInput(Number(systemSettings.message_rate_limit_per_min) || 20);
      }
    }
  }, [systemSettings]);

  function applyBridgeConfigToInputs(cfg: TelegramBridgeConfig) {
    setTgConfig(cfg);
    setTgDriveScriptUrlInput(cfg.driveScriptUrl || '');
    setTgChatIdInput(cfg.chatId || '');
    setTgFolderIdInput(cfg.folderId || '');
    setTgAutoRelay(cfg.telegramBackupEnabled ?? cfg.autoRelayOnDriveUpload !== false);
    setResendFromEmailInput(cfg.resendFromEmail || '');
    setGasOtpUrlInput(cfg.gasOtpUrl || '');
  }

  function applyTeleCloudConfigToInputs(cfg: TeleCloudConfig) {
    setTcConfig(cfg);
    setTcEnabled(Boolean(cfg.enabled));
    setTcEndpointUrl(cfg.endpointUrl || 'https://obs.ethiotelecom.et');
    setTcRegion(cfg.region || 'af-east-1');
    setTcBucketName(cfg.bucketName || '');
    setTcKeyPrefix(cfg.keyPrefix || 'senbet/');
  }

  function applyTeleDriveConfigToInputs(cfg: TeleDriveConfig) {
    setTdConfig(cfg);
    setTdEnabled(Boolean(cfg.enabled));
    setTdEdition(cfg.edition === 'teldrive' ? 'teldrive' : 'senapati484');
    setTdEndpointUrl(cfg.endpointUrl || '');
    setTdChannelId(cfg.channelId || '');
    if (cfg.apiId) setTdApiId(cfg.apiId);
    if (cfg.phoneNumber) setTdPhoneNumber(cfg.phoneNumber);
  }

  function applyInfrastructureSnapshot(snap: InfrastructureSnapshot | null) {
    if (!snap) return;
    setInfra(snap);
    setDiagnostics((prev) =>
      prev
        ? {
            ...prev,
            shards: snap.shards,
            drives: snap.drives,
            pool: snap.pool,
            tidbConfigured: snap.pool.tidb.activeCount > 0,
            checkedAt: snap.checkedAt || prev.checkedAt,
          }
        : prev
    );
  }

  async function refreshBackupStatus() {
    if (!isSupremeHead) return;
    const [queueRes, diagRes, infraRes, tcRes, tdRes] = await Promise.all([
      apiFetch<BackupQueueResponse>('/api/admin/backup-queue').catch(() => null),
      apiFetch<DiagnosticsReport>('/api/admin/diagnostics').catch(() => null),
      apiFetch<InfrastructureSnapshot>('/api/admin/infrastructure').catch(() => null),
      fetchTeleCloudConfig().catch(() => null),
      fetchTeleDriveConfig().catch(() => null),
    ]);
    if (queueRes) setBackupQueue(queueRes);
    if (diagRes) setDiagnostics(diagRes);
    if (infraRes) applyInfrastructureSnapshot(infraRes);
    if (tcRes) applyTeleCloudConfigToInputs(tcRes);
    if (tdRes) applyTeleDriveConfigToInputs(tdRes);
  }

  async function loadStats() {
    setLoading(true);
    setError('');
    try {
      const [statsRes, settingsRes] = await Promise.all([
        apiFetch<AdminStatsPayload>('/api/admin/stats'),
        getSystemSettings().catch(() => null),
      ]);
      setData(statsRes);
      if (settingsRes) {
        setLocalSettings(settingsRes);
        if (settingsRes.message_rate_limit_per_min !== undefined) {
          setMsgRateLimitInput(Number(settingsRes.message_rate_limit_per_min) || 20);
        }
        onSettingsUpdated?.(settingsRes);
      }
      if (isSupremeHead) {
        const [diagRes, tgRes, tcRes, tdRes, queueRes, infraRes] = await Promise.all([
          apiFetch<DiagnosticsReport>('/api/admin/diagnostics').catch(() => null),
          apiFetch<{ config: TelegramBridgeConfig }>('/api/admin/telegram-config').catch(() => null),
          fetchTeleCloudConfig().catch(() => null),
          fetchTeleDriveConfig().catch(() => null),
          apiFetch<BackupQueueResponse>('/api/admin/backup-queue').catch(() => null),
          apiFetch<InfrastructureSnapshot>('/api/admin/infrastructure').catch(() => null),
        ]);
        if (diagRes) setDiagnostics(diagRes);
        if (tgRes?.config) applyBridgeConfigToInputs(tgRes.config);
        if (tcRes) applyTeleCloudConfigToInputs(tcRes);
        if (tdRes) applyTeleDriveConfigToInputs(tdRes);
        if (queueRes) setBackupQueue(queueRes);
        if (infraRes) applyInfrastructureSnapshot(infraRes);
      }
      if (canViewAuditLogs) {
        const auditRes = await apiFetch<{ auditLogs: AuditLogEntry[] }>('/api/audit-logs').catch(() => null);
        if (auditRes?.auditLogs) setAuditLogs(auditRes.auditLogs);
      }
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadStats();
  }, []);

  async function handleToggleSetting(key: keyof SystemSettings, nextVal: boolean) {
    if (!isSupremeHead) return;
    setError('');
    setStatusMsg('');
    setSavingSettingKey(String(key));
    try {
      const nextSettings = await updateSystemSettings({ [key]: nextVal });
      setLocalSettings(nextSettings);
      onSettingsUpdated?.(nextSettings);
      setStatusMsg('የስርዓት ማስተካከያው ተቀምጧል።');
    } catch (err: any) {
      setError(err.message || 'ማስተካከያውን ማስቀመጥ አልተቻለም።');
    } finally {
      setSavingSettingKey(null);
    }
  }

  async function handleSaveMessageRateLimit() {
    if (!isSupremeHead) return;
    const val = Math.max(1, Math.min(200, Math.round(Number(msgRateLimitInput) || 20)));
    setSavingRateLimit(true);
    setError('');
    setStatusMsg('');
    try {
      const nextSettings = await updateSystemSettings({ message_rate_limit_per_min: val });
      setLocalSettings(nextSettings);
      setMsgRateLimitInput(Number(nextSettings.message_rate_limit_per_min ?? val));
      onSettingsUpdated?.(nextSettings);
      setStatusMsg(`የመልእክት መላኪያ ገደብ (${val}/ደቂቃ) ተቀምጧል።`);
    } catch (err: any) {
      setError(err.message || 'የፍጥነት ገደቡን ማስቀመጥ አልተቻለም።');
    } finally {
      setSavingRateLimit(false);
    }
  }

  async function handleSavePermanentProvider(provider: PermanentStorageProvider) {
    if (!isSupremeHead) return;
    setSavingProvider(true);
    setError('');
    setStatusMsg('');
    try {
      const nextSettings = await updateSystemSettings({
        permanent_storage_provider: provider,
        ...(provider === 'TELECLOUD' || provider === 'BOTH_REDUNDANT' ? { telecloud_enabled: true } : {}),
        ...(provider === 'TELEDRIVE' ? { teledrive_enabled: true } : {}),
      });
      setLocalSettings(nextSettings);
      if (provider === 'TELEDRIVE') setTdEnabled(true);
      if (provider === 'TELECLOUD' || provider === 'BOTH_REDUNDANT') setTcEnabled(true);
      onSettingsUpdated?.(nextSettings);
      invalidateUploadConfigCache();
      await refreshBackupStatus();
      setStatusMsg(
        provider === 'TELEDRIVE'
          ? 'የፋይል ማከማቻ ወደ TeleDrive (ቋሚ ማከማቻ — እስከ 2 GB ያለ መከፋፈል) ተቀይሯል።'
          : provider === 'TELECLOUD'
          ? 'ቋሚ የፋይል ማከማቻ ወደ Ethio telecom TeleCloud (ሙሉ ፋይል እስከ 2 GiB ያለ መከፋፈል) ተቀይሯል።'
          : provider === 'BOTH_REDUNDANT'
          ? 'ቋሚ የፋይል ማከማቻ ወደ Dual Redundant (TeleCloud + Telegram) ተቀይሯል።'
          : 'የፋይል ማከማቻ ወደ Google Drive (የ21 ቀን ጊዜያዊ) + Telegram Vault ተቀይሯል።'
      );
    } catch (err: any) {
      setError(err.message || 'የማከማቻ አቅራቢ ምርጫውን ማስቀመጥ አልተቻለም።');
    } finally {
      setSavingProvider(false);
    }
  }

  async function handleSendTeleDriveOtp() {
    if (!isSupremeHead) return;
    setError('');
    setStatusMsg('');
    setTdTestResult(null);
    if (!tdApiId.trim() || (!tdApiHash.trim() && !tdConfig?.apiHashConfigured) || !tdPhoneNumber.trim()) {
      setTdTestResult({
        ok: false,
        message: 'እባክዎ Telegram API ID፣ API Hash እና የስልክ ቁጥር (+251...) ያስገቡ።',
      });
      return;
    }
    setSendingTdCode(true);
    try {
      // Prefer Browser-Direct WebSocket MTProto (zero Cloudflare Worker CPU, avoids HTTP 503 / Error 1102)
      if (tdApiHash.trim()) {
        try {
          const tdClient = await import('../../utils/teledriveClient');
          const browserRes = await tdClient.sendBrowserTeleDriveCode({
            apiId: tdApiId.trim(),
            apiHash: tdApiHash.trim(),
            phoneNumber: tdPhoneNumber.trim(),
          });
          setTdAuthSessionId(`browser:${browserRes.authSessionId}`);
          setTdPhoneCode('');
          setTd2faPassword('');
          setTdNeedsPassword(false);
          setTdTestResult({
            ok: true,
            message: `የማረጋገጫ ኮድ ወደ ${browserRes.phoneNumber} Telegram መተግበሪያ ተልኳል (Browser-Direct 2 GB)።`,
          });
          return;
        } catch (browserErr: any) {
          const bMsg = String(browserErr?.message || '');
          // If input validation failed, show immediately; otherwise fall back to server OTP endpoint
          if (/ትክክለኛ|አለም አቀፍ|PHONE_NUMBER_INVALID|API_ID_INVALID|API_HASH_INVALID/i.test(bMsg)) {
            throw browserErr;
          }
        }
      }
      const res = await sendTeleDriveLoginCode({
        apiId: tdApiId.trim(),
        apiHash: tdApiHash.trim(),
        phoneNumber: tdPhoneNumber.trim(),
        channelId: tdChannelId.trim() || undefined,
      });
      setTdAuthSessionId(res.authSessionId);
      setTdPhoneCode('');
      setTd2faPassword('');
      setTdNeedsPassword(false);
      setTdTestResult({
        ok: true,
        message: res.message || `የማረጋገጫ ኮድ ወደ ${res.phoneNumber} Telegram መተግበሪያ ተልኳል።`,
      });
    } catch (err: any) {
      setTdTestResult({
        ok: false,
        message: err?.message || 'የማረጋገጫ ኮድ መላክ አልተቻለም።',
      });
    } finally {
      setSendingTdCode(false);
    }
  }

  async function handleVerifyTeleDriveOtp() {
    if (!isSupremeHead || !tdAuthSessionId) return;
    setError('');
    setStatusMsg('');
    setTdTestResult(null);
    if (!tdPhoneCode.trim() && !tdNeedsPassword) {
      setTdTestResult({ ok: false, message: 'እባክዎ ከTelegram የደረሰዎትን ኮድ ያስገቡ።' });
      return;
    }
    if (tdNeedsPassword && !td2faPassword) {
      setTdTestResult({ ok: false, message: 'እባክዎ የTelegram 2FA (Cloud) የይለፍ ቃል ያስገቡ።' });
      return;
    }
    setVerifyingTdCode(true);
    try {
      if (tdAuthSessionId.startsWith('browser:')) {
        const browserAuthId = tdAuthSessionId.slice('browser:'.length);
        const tdClient = await import('../../utils/teledriveClient');
        const bRes = await tdClient.verifyBrowserTeleDriveCode({
          authSessionId: browserAuthId,
          phoneCode: tdPhoneCode.trim(),
          password: td2faPassword || undefined,
          userId: currentUser?.id ?? 'head',
        });
        if (bRes.needsPassword) {
          setTdNeedsPassword(true);
          setTdTestResult({
            ok: true,
            message: 'ይህ የTelegram አካውንት ባለ2-ደረጃ የይለፍ ቃል (2FA) አለው፤ እባክዎ የ2FA የይለፍ ቃልዎን ያስገቡ።',
          });
          return;
        }
        const saved = await saveTeleDriveConfig({
          enabled: true,
          edition: tdEdition,
          endpointUrl: tdEndpointUrl.trim() || undefined,
          apiToken: tdApiToken.trim() || undefined,
          botToken: tdBotToken.trim() || undefined,
          channelId: tdChannelId.trim() || bRes.channelId || 'me',
          apiId: bRes.apiId || tdApiId.trim(),
          apiHash: bRes.apiHash || tdApiHash.trim(),
          phoneNumber: bRes.state?.phoneNumber || tdPhoneNumber.trim(),
          sessionString: bRes.sessionString,
          accountName: bRes.state?.accountName || null,
          accountUsername: bRes.state?.accountUsername || null,
          isPremiumTelegram: Boolean(bRes.state?.isPremium),
          permanentStorageProvider: 'TELEDRIVE',
        });
        setTdAuthSessionId('');
        setTdPhoneCode('');
        setTd2faPassword('');
        setTdNeedsPassword(false);
        setTdApiHash('');
        if (saved.config) applyTeleDriveConfigToInputs(saved.config);
        if (saved.endpointUrl) setTdEndpointUrl(saved.endpointUrl);
        if (saved.generatedApiToken) {
          setTdApiToken(saved.generatedApiToken);
          setTdShowApiToken(true);
        }
        const resolvedChannel = bRes.channelId || saved.config?.channelId || '';
        if (resolvedChannel) {
          setTdChannelId(resolvedChannel);
          if (!tgChatIdInput.trim() && /^(-?\d{5,20}|@[A-Za-z0-9_]{5,32})$/.test(resolvedChannel.trim())) {
            setTgChatIdInput(resolvedChannel.trim());
          }
        }
        setTdEnabled(true);
        setTgAutoRelay(true);
        invalidateUploadConfigCache();
        if (saved.settings) {
          setLocalSettings(saved.settings);
          onSettingsUpdated?.(saved.settings);
        }
        await refreshBackupStatus();
        setTdTestResult({
          ok: true,
          message: `Telegram (${bRes.state?.accountName || bRes.state?.phoneNumber || ''}) በBrowser-Direct ተገናኝቷል! ያለ Cloudflare Worker 503 እስከ 2 GB ያለ መከፋፈል ይጫናል።`,
        });
        setStatusMsg('TeleDrive MTProto 2 GB በBrowser-Direct ተገናኝቷል፤ ሁሉም የፋይል መጫኛዎች እስከ 2 GB ያለ መከፋፈል ወደ TeleDrive ይላካሉ።');
        return;
      }

      const res = await verifyTeleDriveLoginCode({
        authSessionId: tdAuthSessionId,
        phoneCode: tdPhoneCode.trim(),
        password: td2faPassword || undefined,
        channelId: tdChannelId.trim() || undefined,
      });
      if (res.needsPassword) {
        setTdNeedsPassword(true);
        setTdTestResult({
          ok: true,
          message: 'ይህ የTelegram አካውንት ባለ2-ደረጃ የይለፍ ቃል (2FA) አለው፤ እባክዎ የ2FA የይለፍ ቃልዎን ያስገቡ።',
        });
        return;
      }
      setTdAuthSessionId('');
      setTdPhoneCode('');
      setTd2faPassword('');
      setTdNeedsPassword(false);
      setTdApiHash('');
      if (res.config) applyTeleDriveConfigToInputs(res.config);
      if (res.endpointUrl) setTdEndpointUrl(res.endpointUrl);
      if (res.generatedApiToken) {
        setTdApiToken(res.generatedApiToken);
        setTdShowApiToken(true);
      }
      if (res.channelId) {
        setTdChannelId(res.channelId);
        if (!tgChatIdInput.trim() && /^(-?\d{5,20}|@[A-Za-z0-9_]{5,32})$/.test(res.channelId.trim())) {
          setTgChatIdInput(res.channelId.trim());
        }
      }
      setTdEnabled(true);
      setTgAutoRelay(true);
      invalidateUploadConfigCache();
      if (res.settings) {
        setLocalSettings(res.settings);
        onSettingsUpdated?.(res.settings);
      }
      await refreshBackupStatus();
      let browserSyncWarning = '';
      try {
        const tdClient = await import('../../utils/teledriveClient');
        const syncState = await tdClient.reconnectBrowserTeleDriveSilent(currentUser?.id ?? 'head', {
          forceServerRefresh: true,
        });
        if (!syncState.connected) {
          browserSyncWarning = syncState.error
            ? ` (ማስጠንቀቂያ - Browser-Direct sync: ${syncState.error})`
            : ' (ማስጠንቀቂያ: Browser-Direct session sync አልተጠናቀቀም)';
        }
      } catch (syncErr: any) {
        browserSyncWarning = ` (ማስጠንቀቂያ - Browser-Direct sync: ${String(syncErr?.message || syncErr)})`;
      }
      setTdTestResult({
        ok: !browserSyncWarning,
        message: `Telegram (${res.account?.name || res.account?.phone || ''}) ተገናኝቷል! TeleDrive API URL እና Bearer Token በራስ-ሰር ተሞልተዋል (ገደብ: 2 GB / ፋይል)።${browserSyncWarning}`,
      });
      setStatusMsg('TeleDrive MTProto 2 GB ተገናኝቷል፤ ሁሉም የፋይል መጫኛዎች እስከ 2 GB ያለ መከፋፈል ወደ TeleDrive ይላካሉ።');
    } catch (err: any) {
      setTdTestResult({
        ok: false,
        message: err?.message || 'የTelegram ኮድ ማረጋገጫ አልተሳካም።',
      });
    } finally {
      setVerifyingTdCode(false);
    }
  }

  async function handleRotateTeleDriveToken() {
    if (!isSupremeHead) return;
    setRotatingTdToken(true);
    setTdTestResult(null);
    setError('');
    try {
      const res = await rotateTeleDriveBearerToken();
      if (res.config) applyTeleDriveConfigToInputs(res.config);
      if (res.endpointUrl) setTdEndpointUrl(res.endpointUrl);
      if (res.generatedApiToken) {
        setTdApiToken(res.generatedApiToken);
        setTdShowApiToken(true);
      }
      setTdTestResult({
        ok: true,
        message: 'አዲስ TeleDrive API Bearer Token በራስ-ሰር ተፈጥሮ ተሞልቷል።',
      });
    } catch (err: any) {
      setTdTestResult({
        ok: false,
        message: err?.message || 'አዲስ Bearer Token መፍጠር አልተቻለም።',
      });
    } finally {
      setRotatingTdToken(false);
    }
  }

  function handleCopyTdValue(field: 'url' | 'token', value: string) {
    if (!value || typeof navigator === 'undefined' || !navigator.clipboard) return;
    navigator.clipboard.writeText(value).then(() => {
      setCopiedTdField(field);
      setTimeout(() => setCopiedTdField((cur) => (cur === field ? null : cur)), 1800);
    }).catch(() => {});
  }

  async function handleTestTeleDrive() {
    if (!isSupremeHead) return;
    setTestingTd(true);
    setTdTestResult(null);
    setError('');
    try {
      const res = await testTeleDriveConnection({
        edition: tdEdition,
        endpointUrl: tdEndpointUrl.trim() || undefined,
        apiToken: tdApiToken.trim() || undefined,
        botToken: tdBotToken.trim() || undefined,
        channelId: tdChannelId.trim() || undefined,
      });
      setTdTestResult({
        ok: Boolean(res.ok),
        message: res.ok
          ? `TeleDrive (${res.mtprotoConnected ? 'MTProto 2 GB Active' : tdEdition}) ግንኙነት ተሳክቷል (${res.latencyMs ?? 0} ms)`
          : res.error || 'የTeleDrive ግንኙነት ሙከራ አልተሳካም።',
      });
    } catch (err: any) {
      setTdTestResult({
        ok: false,
        message: err?.message || 'የTeleDrive ግንኙነት ሙከራ አልተሳካም።',
      });
    } finally {
      setTestingTd(false);
    }
  }

  async function handleSaveTeleDriveConfig(e: React.FormEvent) {
    e.preventDefault();
    if (!isSupremeHead) return;
    setSavingTdConfig(true);
    setError('');
    setStatusMsg('');
    setTdTestResult(null);
    try {
      const res = await saveTeleDriveConfig({
        enabled: tdEnabled,
        edition: tdEdition,
        endpointUrl: tdEndpointUrl.trim() || undefined,
        apiToken: tdApiToken.trim() || undefined,
        botToken: tdBotToken.trim() || undefined,
        channelId: tdChannelId.trim() || undefined,
        apiId: tdApiId.trim() || undefined,
        apiHash: tdApiHash.trim() || undefined,
        phoneNumber: tdPhoneNumber.trim() || undefined,
      });
      applyTeleDriveConfigToInputs(res.config);
      if (res.settings) {
        setLocalSettings(res.settings);
        onSettingsUpdated?.(res.settings);
      }
      setTdApiToken('');
      setTdBotToken('');
      setTdApiHash('');
      await refreshBackupStatus();
      setStatusMsg(`የTeleDrive (${res.config.mtprotoConnected ? 'MTProto 2 GB' : res.config.edition}) ውቅር ተቀምጧል (${res.config.enabled ? 'ENABLED' : 'PAUSED'})።`);
    } catch (err: any) {
      setError(err?.message || 'የTeleDrive ውቅር ማስቀመጥ አልተቻለም።');
    } finally {
      setSavingTdConfig(false);
    }
  }

  async function handleClearTeleDriveConfig() {
    if (!isSupremeHead) return;
    setSavingTdConfig(true);
    setError('');
    setStatusMsg('');
    setTdTestResult(null);
    try {
      const res = await clearTeleDriveConfig();
      applyTeleDriveConfigToInputs(res.config);
      if (res.settings) {
        setLocalSettings(res.settings);
        onSettingsUpdated?.(res.settings);
      }
      setTdApiToken('');
      setTdBotToken('');
      setTdApiId('');
      setTdApiHash('');
      setTdPhoneNumber('');
      setTdAuthSessionId('');
      setTdPhoneCode('');
      setTd2faPassword('');
      setTdNeedsPassword(false);
      await refreshBackupStatus();
      setStatusMsg('የTeleDrive ውቅር ተሰርዟል።');
    } catch (err: any) {
      setError(err?.message || 'የTeleDrive ውቅር ማጥፋት አልተቻለም።');
    } finally {
      setSavingTdConfig(false);
    }
  }

  async function handleTestTeleCloud() {
    if (!isSupremeHead) return;
    setTestingTc(true);
    setTcTestResult(null);
    setError('');
    try {
      const res = await testTeleCloudConnection({
        endpointUrl: tcEndpointUrl.trim() || undefined,
        region: tcRegion.trim() || undefined,
        bucketName: tcBucketName.trim() || undefined,
        accessKeyId: tcAccessKeyId.trim() || undefined,
        secretAccessKey: tcSecretAccessKey.trim() || undefined,
        keyPrefix: tcKeyPrefix.trim() || undefined,
      });
      setTcTestResult({
        ok: Boolean(res.ok),
        message: res.ok
          ? `TeleCloud S3 (${res.bucketName}) ግንኙነት ተሳክቷል (${res.latencyMs ?? 0} ms · Put/Head/Delete OK)`
          : res.error || 'የTeleCloud S3 ግንኙነት ሙከራ አልተሳካም።',
      });
    } catch (err: any) {
      setTcTestResult({
        ok: false,
        message: err?.message || 'የTeleCloud S3 ግንኙነት ሙከራ አልተሳካም።',
      });
    } finally {
      setTestingTc(false);
    }
  }

  async function handleSaveTeleCloudConfig(e: React.FormEvent) {
    e.preventDefault();
    if (!isSupremeHead) return;
    setSavingTcConfig(true);
    setError('');
    setStatusMsg('');
    setTcTestResult(null);
    try {
      const res = await saveTeleCloudConfig({
        enabled: tcEnabled,
        endpointUrl: tcEndpointUrl.trim(),
        region: tcRegion.trim() || 'af-east-1',
        bucketName: tcBucketName.trim(),
        accessKeyId: tcAccessKeyId.trim() || undefined,
        secretAccessKey: tcSecretAccessKey.trim() || undefined,
        keyPrefix: tcKeyPrefix.trim() || 'senbet/',
      });
      applyTeleCloudConfigToInputs(res.config);
      if (res.settings) {
        setLocalSettings(res.settings);
        onSettingsUpdated?.(res.settings);
      }
      setTcAccessKeyId('');
      setTcSecretAccessKey('');
      await refreshBackupStatus();
      setStatusMsg(
        `የEthio telecom TeleCloud ውቅር (${res.config.bucketName}) ተቀምጧል (${res.config.enabled ? 'ENABLED' : 'PAUSED'})።`
      );
    } catch (err: any) {
      setError(err?.message || 'የTeleCloud ውቅር ማስቀመጥ አልተቻለም።');
    } finally {
      setSavingTcConfig(false);
    }
  }

  async function handleClearTeleCloudConfig() {
    if (!isSupremeHead) return;
    setSavingTcConfig(true);
    setError('');
    setStatusMsg('');
    setTcTestResult(null);
    try {
      const res = await clearTeleCloudConfig();
      applyTeleCloudConfigToInputs(res.config);
      if (res.settings) {
        setLocalSettings(res.settings);
        onSettingsUpdated?.(res.settings);
      }
      setTcAccessKeyId('');
      setTcSecretAccessKey('');
      await refreshBackupStatus();
      setStatusMsg('የTeleCloud S3 ውቅር ተሰርዟል።');
    } catch (err: any) {
      setError(err?.message || 'የTeleCloud ውቅር ማጥፋት አልተቻለም።');
    } finally {
      setSavingTcConfig(false);
    }
  }

  async function handleRunHealthProbe() {
    if (!isSupremeHead) return;
    setProbing(true);
    setError('');
    setStatusMsg('');
    try {
      const res = await apiFetch<DiagnosticsReport>('/api/admin/diagnostics?probe=1', {
        method: 'POST',
      });
      setDiagnostics(res);
      if (res.pool) {
        setInfra({
          shards: res.shards,
          drives: res.drives,
          pool: res.pool,
          checkedAt: res.checkedAt,
        });
      }
      setStatusMsg('የTiDB Shards፣ Google Drive، Telegram፣ TeleCloud እና Resend የጤና ምርመራ ተጠናቋል።');
    } catch (err: any) {
      setError(err.message || 'የጤና ምርመራው አልተሳካም።');
    } finally {
      setProbing(false);
    }
  }

  function handleShardConnectionUrlChange(val: string) {
    setShardConnectionUrlInput(val);
    const parsed = parseClientMysqlUrl(val);
    if (parsed) {
      if (parsed.host) setShardHost(parsed.host);
      if (parsed.port) setShardPortInput(parsed.port);
      if (parsed.username) setShardUsername(parsed.username);
      if (parsed.password) setShardPassword(parsed.password);
      if (parsed.database) setShardDatabase(parsed.database);
    }
  }

  function openNewShardForm() {
    const existingIds = new Set((infra?.shards || []).map((s) => s.shardId.toLowerCase()));
    const maxIndex = (infra?.shards || []).reduce((m, s, idx) => Math.max(m, Number(s.shardIndex || idx + 1)), 0);
    let nextNum = maxIndex + 1;
    let suggestedId = `shard_${String(nextNum).padStart(2, '0')}`;
    if (!existingIds.has('org01_s1')) {
      suggestedId = 'org01_s1';
      nextNum = 1;
    } else {
      while (existingIds.has(suggestedId)) {
        nextNum += 1;
        suggestedId = `shard_${String(nextNum).padStart(2, '0')}`;
      }
    }
    setEditingShardId(null);
    setShardIdInput(suggestedId);
    setShardIndexInput(nextNum);
    setShardLabelInput(`TiDB Shard #${nextNum}`);
    setShardOrgEmailInput('');
    setShardConnectionUrlInput('');
    setShardOrgIndex(Math.max(1, Math.ceil(nextNum / 5)));
    setShardStarterIndex(((nextNum - 1) % 5) + 1);
    setShardHost('');
    setShardPortInput(4000);
    setShardUsername('');
    setShardPassword('');
    setShardPasswordMask('');
    setShardDatabase('');
    setShardMaxGbInput(4.5);
    setShardEnabled(true);
    setShardTestResult(null);
    setShowShardForm(true);
  }

  function openEditShardForm(shard: InfrastructureShardItem) {
    setEditingShardId(shard.shardId);
    setShardIdInput(shard.shardId);
    setShardIndexInput(Number(shard.shardIndex || 1));
    setShardLabelInput(shard.label || shard.shardId);
    setShardOrgEmailInput(shard.orgEmailOrNote || '');
    setShardConnectionUrlInput('');
    setShardOrgIndex(shard.orgIndex || 1);
    setShardStarterIndex(shard.starterIndex || 1);
    setShardHost(shard.host || '');
    setShardPortInput(Number(shard.port || 4000));
    setShardUsername(shard.username || '');
    setShardPassword('');
    setShardPasswordMask(shard.passwordMask || '');
    setShardDatabase(shard.database || '');
    setShardMaxGbInput(
      shard.maxBytes > 0 ? Number((shard.maxBytes / (1024 * 1024 * 1024)).toFixed(2)) : 4.5
    );
    setShardEnabled(shard.enabled !== false);
    setShardTestResult(null);
    setShowShardForm(true);
  }

  async function handleTestTiDbShard() {
    if (!isSupremeHead) return;
    setTestingShard(true);
    setShardTestResult(null);
    setError('');
    try {
      const shardId = (editingShardId || shardIdInput.trim() || `shard_${shardIndexInput}`).toLowerCase();
      const res = await apiFetch<{
        ok: boolean;
        shardId: string;
        usedBytes: number;
        maxBytes: number;
        status: string;
        latencyMs: number;
      }>('/api/admin/tidb-shards/test', {
        method: 'POST',
        body: JSON.stringify({
          shardId,
          shardIndex: shardIndexInput,
          label: shardLabelInput.trim() || undefined,
          orgEmailOrNote: shardOrgEmailInput.trim() || undefined,
          connectionUrl: shardConnectionUrlInput.trim() || undefined,
          orgIndex: shardOrgIndex,
          starterIndex: shardStarterIndex,
          host: shardHost.trim() || undefined,
          port: shardPortInput || 4000,
          username: shardUsername.trim() || undefined,
          password: shardPassword.trim() || undefined,
          database: shardDatabase.trim() || undefined,
          maxBytes: Math.round((Number(shardMaxGbInput) || 4.5) * 1024 * 1024 * 1024),
        }),
      });
      setShardTestResult({
        ok: true,
        message: `${res.shardId} ግንኙነት ተሳክቷል (${res.latencyMs} ms · ጥቅም ላይ፡ ${formatBytes(res.usedBytes)} / ${formatBytes(res.maxBytes)})`,
      });
    } catch (err: any) {
      setShardTestResult({
        ok: false,
        message: err.message || 'የTiDB ግንኙነት ሙከራ አልተሳካም።',
      });
    } finally {
      setTestingShard(false);
    }
  }

  async function handleSaveTiDbShard(e: React.FormEvent) {
    e.preventDefault();
    if (!isSupremeHead) return;
    setSavingShard(true);
    setError('');
    setStatusMsg('');
    setShardTestResult(null);
    try {
      const shardId = (editingShardId || shardIdInput.trim() || `shard_${shardIndexInput}`).toLowerCase();
      const res = await apiFetch<InfrastructureSnapshot & { ok: boolean; shardId: string; latencyMs: number }>(
        '/api/admin/tidb-shards',
        {
          method: 'POST',
          body: JSON.stringify({
            shardId,
            shardIndex: shardIndexInput,
            label: shardLabelInput.trim() || undefined,
            orgEmailOrNote: shardOrgEmailInput.trim() || undefined,
            connectionUrl: shardConnectionUrlInput.trim() || undefined,
            orgIndex: shardOrgIndex,
            starterIndex: shardStarterIndex,
            host: shardHost.trim() || undefined,
            port: shardPortInput || 4000,
            username: shardUsername.trim() || undefined,
            password: shardPassword.trim() || undefined,
            database: shardDatabase.trim() || undefined,
            maxBytes: Math.round((Number(shardMaxGbInput) || 4.5) * 1024 * 1024 * 1024),
            enabled: shardEnabled,
          }),
        }
      );
      applyInfrastructureSnapshot(res);
      setShowShardForm(false);
      setShardPassword('');
      setShardConnectionUrlInput('');
      setStatusMsg(`${res.shardId} ተረጋግጦ Schema ተዘጋጅቷል (${res.latencyMs} ms)።`);
    } catch (err: any) {
      setError(err.message || 'የTiDB Shard ማስቀመጥ አልተቻለም።');
    } finally {
      setSavingShard(false);
    }
  }

  async function handleToggleTiDbShard(shard: InfrastructureShardItem) {
    if (!isSupremeHead || !shard.host || !shard.username || !shard.database) return;
    setBusyShardId(shard.shardId);
    setError('');
    setStatusMsg('');
    try {
      const nextEnabled = shard.enabled === false;
      const res = await apiFetch<InfrastructureSnapshot & { ok: boolean }>('/api/admin/tidb-shards', {
        method: 'POST',
        body: JSON.stringify({
          shardId: shard.shardId,
          shardIndex: shard.shardIndex,
          label: shard.label,
          orgEmailOrNote: shard.orgEmailOrNote,
          orgIndex: shard.orgIndex,
          starterIndex: shard.starterIndex,
          host: shard.host,
          port: shard.port || 4000,
          username: shard.username,
          database: shard.database,
          maxBytes: shard.maxBytes,
          enabled: nextEnabled,
        }),
      });
      applyInfrastructureSnapshot(res);
      setStatusMsg(`${shard.shardId} ${nextEnabled ? 'ነቅቷል (ACTIVE)' : 'ታግዷል (DISABLED)'}።`);
    } catch (err: any) {
      setError(err.message || 'የShard ሁኔታ መቀየር አልተቻለም።');
    } finally {
      setBusyShardId(null);
    }
  }

  async function handleMoveTiDbShard(shardId: string, direction: -1 | 1) {
    if (!isSupremeHead || !infra?.shards?.length) return;
    const ids = infra.shards.map((s) => s.shardId);
    const idx = ids.indexOf(shardId);
    const targetIdx = idx + direction;
    if (idx < 0 || targetIdx < 0 || targetIdx >= ids.length) return;
    const nextIds = [...ids];
    [nextIds[idx], nextIds[targetIdx]] = [nextIds[targetIdx], nextIds[idx]];
    setReorderingShards(true);
    setError('');
    try {
      const res = await reorderTiDbShards(nextIds);
      applyInfrastructureSnapshot(res);
      setStatusMsg('የTiDB Shards ቅድሚያ ቅደም ተከተል ተዘምኗል።');
    } catch (err: any) {
      setError(err?.message || 'ቅደም ተከተሉን መቀየር አልተቻለም።');
    } finally {
      setReorderingShards(false);
    }
  }

  async function handleDeleteTiDbShard(shardId: string) {
    if (!isSupremeHead) return;
    setBusyShardId(shardId);
    setError('');
    setStatusMsg('');
    try {
      const res = await apiFetch<InfrastructureSnapshot & { ok: boolean }>(
        `/api/admin/tidb-shards/${encodeURIComponent(shardId)}`,
        { method: 'DELETE' }
      );
      applyInfrastructureSnapshot(res);
      setConfirmDeleteShardId(null);
      setStatusMsg(`${shardId} ከስርዓቱ ተወግዷል።`);
    } catch (err: any) {
      setConfirmDeleteShardId(null);
      setError(err.message || 'Shard ማጥፋት አልተቻለም።');
    } finally {
      setBusyShardId(null);
    }
  }

  async function handleRebalanceTiDbShards() {
    if (!isSupremeHead) return;
    setRebalancingShards(true);
    setError('');
    setStatusMsg('');
    try {
      const res = await apiFetch<InfrastructureSnapshot & { ok: boolean; reclaimedRecords: number }>(
        '/api/admin/tidb-shards/rebalance',
        { method: 'POST', body: JSON.stringify({ reclaim: true }) }
      );
      applyInfrastructureSnapshot(res);
      setStatusMsg(
        `የTiDB Shards ሚዛን ታድሷል (${res.shards.length} Shards ተመርምረዋል · Active target: ${res.pool.tidb.activeWriteShardId || 'KV Fallback'})።`
      );
    } catch (err: any) {
      setError(err.message || 'የTiDB ሚዛን ማደስ አልተቻለም።');
    } finally {
      setRebalancingShards(false);
    }
  }

  function openNewDriveForm() {
    const existingIds = new Set((infra?.drives || []).map((d) => d.driveId.toUpperCase()));
    const maxOrder = (infra?.drives || []).reduce((m, d, idx) => Math.max(m, Number(d.accountIndex || idx + 1)), 0);
    let nextIdx = 1;
    while (existingIds.has(`D${nextIdx}`)) nextIdx++;
    setEditingDriveId(null);
    setDriveIdInput(`D${nextIdx}`);
    setDriveAccountIndexInput(maxOrder + 1);
    setDriveLabelInput(`Drive #${nextIdx}`);
    setDriveOwnerEmailInput('');
    setDriveScriptUrlInput('');
    setDriveFolderIdInput('');
    setDriveHmacSecretInput('');
    setDriveHmacSecretMask('');
    setDriveEnabled(true);
    setDriveTestResult(null);
    setShowDriveForm(true);
  }

  function openEditDriveForm(drive: InfrastructureDriveItem) {
    setEditingDriveId(drive.driveId);
    setDriveIdInput(drive.driveId);
    setDriveAccountIndexInput(Number(drive.accountIndex || 1));
    setDriveLabelInput(drive.label || `Drive #${drive.driveId.slice(1)}`);
    setDriveOwnerEmailInput(drive.ownerEmail || '');
    setDriveScriptUrlInput(drive.scriptUrl || '');
    setDriveFolderIdInput(drive.folderId || '');
    setDriveHmacSecretInput('');
    setDriveHmacSecretMask(drive.hmacSecretMask || '');
    setDriveEnabled(drive.enabled !== false);
    setDriveTestResult(null);
    setShowDriveForm(true);
  }

  async function handleTestDriveAccount() {
    if (!isSupremeHead) return;
    setTestingDrive(true);
    setDriveTestResult(null);
    setError('');
    try {
      const res = await apiFetch<{
        ok: boolean;
        driveId: string;
        limitBytes: number;
        usageBytes: number;
        availableBytes: number;
        mailRemainingQuota: number;
      }>('/api/admin/drive-accounts/test', {
        method: 'POST',
        body: JSON.stringify({
          driveId: driveIdInput.trim().toUpperCase(),
          scriptUrl: driveScriptUrlInput.trim(),
          folderId: driveFolderIdInput.trim() || undefined,
          hmacSecret: driveHmacSecretInput.trim() || undefined,
        }),
      });
      setDriveTestResult({
        ok: true,
        message: `${res.driveId} ተሳክቷል · ቀሪ ቦታ: ${formatBytes(res.availableBytes)} / ${formatBytes(res.limitBytes)} · MailApp: ${res.mailRemainingQuota}/ቀን`,
      });
    } catch (err: any) {
      setDriveTestResult({
        ok: false,
        message: err.message || 'የGoogle Drive ሙከራ አልተሳካም።',
      });
    } finally {
      setTestingDrive(false);
    }
  }

  async function handleSaveDriveAccount(e: React.FormEvent) {
    e.preventDefault();
    if (!isSupremeHead) return;
    setSavingDrive(true);
    setError('');
    setStatusMsg('');
    setDriveTestResult(null);
    try {
      const res = await apiFetch<InfrastructureSnapshot & { ok: boolean; driveId: string; gasSynced?: boolean }>(
        '/api/admin/drive-accounts',
        {
          method: 'POST',
          body: JSON.stringify({
            driveId: driveIdInput.trim().toUpperCase(),
            accountIndex: driveAccountIndexInput,
            label: driveLabelInput.trim(),
            ownerEmail: driveOwnerEmailInput.trim() || undefined,
            scriptUrl: driveScriptUrlInput.trim(),
            folderId: driveFolderIdInput.trim(),
            hmacSecret: driveHmacSecretInput.trim() || undefined,
            enabled: driveEnabled,
          }),
        }
      );
      applyInfrastructureSnapshot(res);
      invalidateUploadConfigCache();
      setShowDriveForm(false);
      setDriveHmacSecretInput('');
      if (res.driveId === 'D1') {
        const tgRes = await apiFetch<{ config: TelegramBridgeConfig }>('/api/admin/telegram-config').catch(() => null);
        if (tgRes?.config) applyBridgeConfigToInputs(tgRes.config);
      }
      setStatusMsg(
        `${res.driveId} ተረጋግጦ ተቀምጧል${res.gasSynced ? ' · Telegram Vault Config ወደ Apps Script ተልኳል።' : '።'}`
      );
    } catch (err: any) {
      setError(err.message || 'የGoogle Drive አካውንት ማስቀመጥ አልተቻለም።');
    } finally {
      setSavingDrive(false);
    }
  }

  async function handleToggleDriveAccount(drive: InfrastructureDriveItem) {
    if (!isSupremeHead || !drive.scriptUrl) return;
    setBusyDriveId(drive.driveId);
    setError('');
    setStatusMsg('');
    try {
      const nextEnabled = drive.enabled === false;
      const res = await apiFetch<InfrastructureSnapshot & { ok: boolean }>('/api/admin/drive-accounts', {
        method: 'POST',
        body: JSON.stringify({
          driveId: drive.driveId,
          accountIndex: drive.accountIndex,
          label: drive.label,
          ownerEmail: drive.ownerEmail || undefined,
          scriptUrl: drive.scriptUrl,
          folderId: drive.folderId || '',
          enabled: nextEnabled,
        }),
      });
      applyInfrastructureSnapshot(res);
      invalidateUploadConfigCache();
      setStatusMsg(`${drive.driveId} ${nextEnabled ? 'ነቅቷል (ACTIVE)' : 'ታግዷል (DISABLED)'}።`);
    } catch (err: any) {
      setError(err.message || 'የDrive ሁኔታ መቀየር አልተቻለም።');
    } finally {
      setBusyDriveId(null);
    }
  }

  async function handleMoveDriveAccount(driveId: string, direction: -1 | 1) {
    if (!isSupremeHead || !infra?.drives?.length) return;
    const ids = infra.drives.map((d) => d.driveId);
    const idx = ids.indexOf(driveId);
    const targetIdx = idx + direction;
    if (idx < 0 || targetIdx < 0 || targetIdx >= ids.length) return;
    const nextIds = [...ids];
    [nextIds[idx], nextIds[targetIdx]] = [nextIds[targetIdx], nextIds[idx]];
    setReorderingDrives(true);
    setError('');
    try {
      const res = await reorderDriveAccounts(nextIds);
      applyInfrastructureSnapshot(res);
      setStatusMsg('የGoogle Drive ቅድሚያ ቅደም ተከተል ተዘምኗል።');
    } catch (err: any) {
      setError(err?.message || 'የDrive ቅደም ተከተል መቀየር አልተቻለም።');
    } finally {
      setReorderingDrives(false);
    }
  }

  async function handleDeleteDriveAccount(driveId: string) {
    if (!isSupremeHead) return;
    setBusyDriveId(driveId);
    setError('');
    setStatusMsg('');
    try {
      const res = await apiFetch<InfrastructureSnapshot & { ok: boolean }>(
        `/api/admin/drive-accounts/${encodeURIComponent(driveId)}`,
        { method: 'DELETE' }
      );
      applyInfrastructureSnapshot(res);
      invalidateUploadConfigCache();
      setConfirmDeleteDriveId(null);
      if (driveId === 'D1') {
        const tgRes = await apiFetch<{ config: TelegramBridgeConfig }>('/api/admin/telegram-config').catch(() => null);
        if (tgRes?.config) applyBridgeConfigToInputs(tgRes.config);
      }
      setStatusMsg(`${driveId} ከDrive ቋት ተወግዷል።`);
    } catch (err: any) {
      setConfirmDeleteDriveId(null);
      setError(err.message || 'Drive አካውንቱን ማጥፋት አልተቻለም።');
    } finally {
      setBusyDriveId(null);
    }
  }

  async function handleProbeDrives() {
    if (!isSupremeHead) return;
    setProbingDrives(true);
    setError('');
    setStatusMsg('');
    try {
      const res = await apiFetch<InfrastructureSnapshot>('/api/admin/infrastructure?probe=1');
      applyInfrastructureSnapshot(res);
      setStatusMsg('የሁሉም Google Drive አካውንቶች ኮታ ታድሷል።');
    } catch (err: any) {
      setError(err.message || 'የDrive ኮታ ማደስ አልተቻለም።');
    } finally {
      setProbingDrives(false);
    }
  }

  async function handleCopyGasTemplate() {
    try {
      await navigator.clipboard.writeText(GAS_SETUP_GUIDE_TEMPLATE);
      setCopiedGasTemplate(true);
      setTimeout(() => setCopiedGasTemplate(false), 2500);
    } catch {
      setError('Clipboard ላይ መቅዳት አልተቻለም፤ ጽሑፉን በእጅ ይቅዱ።');
    }
  }

  async function handleSaveTelegramConfig(e: React.FormEvent) {
    e.preventDefault();
    if (!isSupremeHead) return;
    setSavingTgConfig(true);
    setError('');
    setStatusMsg('');
    try {
      const res = await apiFetch<{
        ok: boolean;
        config: TelegramBridgeConfig;
        botUsername: string | null;
        chatTitle: string | null;
        gasSynced?: boolean;
        gasError?: string | null;
      }>('/api/admin/telegram-config', {
        method: 'POST',
        body: JSON.stringify({
          driveScriptUrl: tgDriveScriptUrlInput.trim(),
          botToken: tgBotTokenInput.trim() || undefined,
          chatId: tgChatIdInput.trim(),
          folderId: tgFolderIdInput.trim(),
          autoRelayOnDriveUpload: tgAutoRelay,
          telegramBackupEnabled: tgAutoRelay,
          resendApiKey: resendApiKeyInput.trim() || undefined,
          resendFromEmail: resendFromEmailInput.trim(),
          gasOtpUrl: gasOtpUrlInput.trim(),
          gasHmacSecret: gasHmacSecretInput.trim() || undefined,
          apiId: tdApiId.trim() || undefined,
          apiHash: tdApiHash.trim() || undefined,
          phoneNumber: tdPhoneNumber.trim() || undefined,
        }),
      });
      applyBridgeConfigToInputs(res.config);
      invalidateUploadConfigCache();
      setTgBotTokenInput('');
      setTdApiHash('');
      setResendApiKeyInput('');
      setGasHmacSecretInput('');
      const [diagRes, queueRes, infraRes, tdRes] = await Promise.all([
        apiFetch<DiagnosticsReport>('/api/admin/diagnostics?probe=1', { method: 'POST' }).catch(() => null),
        apiFetch<BackupQueueResponse>('/api/admin/backup-queue').catch(() => null),
        apiFetch<InfrastructureSnapshot>('/api/admin/infrastructure').catch(() => null),
        fetchTeleDriveConfig().catch(() => null),
      ]);
      if (diagRes) setDiagnostics(diagRes);
      if (queueRes) setBackupQueue(queueRes);
      if (infraRes) applyInfrastructureSnapshot(infraRes);
      if (tdRes) applyTeleDriveConfigToInputs(tdRes);
      const tgLabel = res.config.configured
        ? `${res.botUsername ? `@${res.botUsername}` : 'Telegram Bot'} (${res.config.chatId})`
        : 'Google Drive';
      const gasNote = res.gasSynced
        ? ' · Google Drive Apps Script Sync ነቅቷል።'
        : res.gasError
        ? ` · (Apps Script ማስጠንቀቂያ: ${res.gasError})`
        : '';
      setStatusMsg(`${tgLabel} ማስተካከያ ተረጋግጦ ተቀምጧል${gasNote}`);
    } catch (err: any) {
      setError(err.message || 'የDrive እና Telegram ውቅር ማስቀመጥ አልተቻለም።');
    } finally {
      setSavingTgConfig(false);
    }
  }

  async function handleClearTelegramConfig() {
    if (!isSupremeHead) return;
    setSavingTgConfig(true);
    setError('');
    setStatusMsg('');
    try {
      const res = await apiFetch<{ config: TelegramBridgeConfig }>('/api/admin/telegram-config', {
        method: 'DELETE',
      });
      applyBridgeConfigToInputs(res.config);
      invalidateUploadConfigCache();
      setTgBotTokenInput('');
      setResendApiKeyInput('');
      setGasHmacSecretInput('');
      await refreshBackupStatus();
      setStatusMsg('በአስተዳዳሪ የተቀመጠው የDrive፣ Telegram እና Email OTP ውቅር ተሰርዟል።');
    } catch (err: any) {
      setError(err.message || 'ውቅሩን ማጥፋት አልተቻለም።');
    } finally {
      setSavingTgConfig(false);
    }
  }

  async function handleSyncDriveFolderToTelegram(force = false) {
    if (!isSupremeHead) return;
    setSyncingDriveToTg(true);
    setError('');
    setStatusMsg('');
    try {
      const res = await apiFetch<DriveTelegramSyncResult>('/api/admin/drive-to-telegram/sync', {
        method: 'POST',
        body: JSON.stringify({
          folderId: tgFolderIdInput.trim() || undefined,
          force,
        }),
      });
      setLastSyncResult(res);
      await refreshBackupStatus();
      setStatusMsg(
        `የDrive -> Telegram ማመሳሰል ተጠናቋል፡ ${res.uploadedCount} ተጭነዋል፣ ${res.skippedCount} ታልፈዋል፣ ${res.failedCount} አልተሳኩም።`
      );
    } catch (err: any) {
      setError(err.message || 'ከDrive አቃፊ ወደ Telegram መላክ አልተቻለም።');
    } finally {
      setSyncingDriveToTg(false);
    }
  }

  async function handleRestoreFromTelegram(item: BackupQueueItem) {
    if (!item.restoreUrl) return;
    const key = `${item.kind}:${item.id}`;
    setRestoringKey(key);
    setError('');
    try {
      await downloadAuthenticatedFile(item.restoreUrl, item.fileName);
    } catch (err: any) {
      setError(err.message || 'ፋይሉን ከTelegram መመለስ አልተቻለም።');
    } finally {
      setRestoringKey(null);
    }
  }

  async function handleExportSummary(format: UniversalExportFormat) {
    if (!data) return;
    setError('');
    setExportingFormat(format);
    try {
      const today = getTodayIsoEat();
      const todayEtNumeric = formatEthiopianNumeric(today);
      await exportUniversal({
        format,
        title: 'የሰንበት ትምህርት ቤት አጠቃላይ ስታቲስቲክስ (1ኛ - 12ኛ ክፍል)',
        meta: `ቀን፡ ${formatEthiopianReadable(today)} (${todayEtNumeric}) · ጠቅላላ ተማሪዎች፡ ${
          data.summary.totalStudents
        } · አቴንዳንስ፡ ${data.summary.attendanceRate}%`,
        headers: ['ክፍል', 'ክፍለ-ደረጃ', 'የተማሪዎች ብዛት'],
        rows: data.studentsPerGrade.map((g) => [
          g.label,
          DIVISION_LABELS_AM[g.division],
          g.count,
        ]),
        filenameBase: `senbet-stats-${todayEtNumeric.replace(/\//g, '-')}`,
      });
      setStatusMsg(`ስታቲስቲክሱ በ${format.toUpperCase()} ወርዷል።`);
    } catch (err: any) {
      setError(err?.message || 'ፋይሉን ማውረድ አልተቻለም።');
    } finally {
      setExportingFormat(null);
    }
  }

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="glass-card h-28 rounded-2xl bg-white/[0.06]" />
          ))}
        </div>
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <div className="glass-card h-80 rounded-2xl bg-white/[0.06]" />
          <div className="glass-card h-80 rounded-2xl bg-white/[0.06]" />
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="glass-card rounded-2xl border-red-400/40 bg-red-950/60 p-6 text-sm text-red-100">
        {error || 'ስታቲስቲክሱን መጫን አልተቻለም።'}
      </div>
    );
  }

  const { summary, studentsPerGrade, divisionTotals, attendanceTrends } = data;

  const statCards = [
    {
      title: 'ጠቅላላ ተማሪዎች',
      value: summary.totalStudents,
      sub: 'በ12ቱም ክፍሎች',
      icon: Users,
      gradient: 'from-amber-400 to-orange-500',
      trendColor: 'text-emerald-300',
    },
    {
      title: 'አጠቃላይ አቴንዳንስ',
      value: `${summary.attendanceRate}%`,
      sub: 'ተገኝተዋል እና አርፍደው የገቡ',
      icon: ClipboardCheck,
      gradient: 'from-emerald-400 to-teal-500',
      trendColor: 'text-emerald-300',
    },
    {
      title: 'መምህራንና የክፍል አገልጋዮች',
      value: summary.totalTeachers + summary.totalDeptMembers,
      sub: `${summary.totalTeachers} መምህራን · ${summary.totalDeptMembers} አባላት`,
      icon: CheckCircle2,
      gradient: 'from-sky-400 to-indigo-500',
      trendColor: 'text-sky-200',
    },
    {
      title: 'ያልታዩ ሪፖርቶች',
      value: summary.pendingReports,
      sub: `${summary.totalResources} የትምህርት ግብአቶች`,
      icon: BookOpen,
      gradient: 'from-rose-400 to-amber-500',
      trendColor: 'text-amber-200',
    },
  ];

  return (
    <div className="space-y-6">
      {/* Header & Section Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-bold text-white">የአስተዳደር አጠቃላይ እይታ፣ ማስተካከያ እና የስርዓት ጤና</h2>
          <p className="mt-0.5 text-xs text-white/70">
            በየክፍሉ (1ኛ–12ኛ) ያሉ ተማሪዎች ብዛት፣ የስርዓት ማስተካከያዎች እና Unlimited TiDB Shards / Drive / Telegram / TeleCloud መመርመሪያ
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={exportingFormat !== null}
            onClick={() => handleExportSummary('pdf')}
            className="glass-btn-secondary"
          >
            <Download className="h-3.5 w-3.5" />
            <span>PDF</span>
          </button>
          {allowUniversalExport && (
            <>
              <button
                type="button"
                disabled={exportingFormat !== null}
                onClick={() => handleExportSummary('docx')}
                className="glass-btn-secondary"
              >
                <Download className="h-3.5 w-3.5" />
                <span>DOCX</span>
              </button>
              <button
                type="button"
                disabled={exportingFormat !== null}
                onClick={() => handleExportSummary('xlsx')}
                className="glass-btn-secondary"
              >
                <Download className="h-3.5 w-3.5" />
                <span>XLSX</span>
              </button>
            </>
          )}
          <button type="button" onClick={loadStats} className="glass-btn-secondary">
            <RefreshCw className="h-3.5 w-3.5" />
            <span>አድስ</span>
          </button>
        </div>
      </div>

      {/* Sub-navigation Tabs */}
      <div className="flex flex-wrap items-center gap-1 rounded-full border border-white/15 bg-white/10 p-1 w-fit backdrop-blur-md">
        <button
          type="button"
          onClick={() => setSection('overview')}
          className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
            section === 'overview' ? 'bg-white text-zinc-950 shadow-xs' : 'text-white/80 hover:text-white'
          }`}
        >
          አጠቃላይ እይታ
        </button>
        <button
          type="button"
          onClick={() => setSection('settings')}
          className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
            section === 'settings' ? 'bg-white text-zinc-950 shadow-xs' : 'text-white/80 hover:text-white'
          }`}
        >
          <Settings2 className="h-3.5 w-3.5" />
          <span>የስርዓት ማስተካከያዎች</span>
        </button>
        {isSupremeHead && (
          <button
            type="button"
            onClick={() => setSection('diagnostics')}
            className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
              section === 'diagnostics' ? 'bg-white text-zinc-950 shadow-xs' : 'text-white/80 hover:text-white'
            }`}
          >
            <Activity className="h-3.5 w-3.5" />
            <span>የብልሽት መመርመሪያ (Diagnostics)</span>
          </button>
        )}
        {canViewAuditLogs && (
          <button
            type="button"
            onClick={() => setSection('audit')}
            className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
              section === 'audit' ? 'bg-white text-zinc-950 shadow-xs' : 'text-white/80 hover:text-white'
            }`}
          >
            <FileClock className="h-3.5 w-3.5" />
            <span>ኦዲት ሎግ ({auditLogs.length})</span>
          </button>
        )}
      </div>

      {statusMsg && (
        <div className="rounded-xl border border-emerald-400/35 bg-emerald-950/60 px-4 py-2.5 text-xs font-medium text-emerald-100 backdrop-blur-md">
          {statusMsg}
        </div>
      )}
      {error && (
        <div className="rounded-xl border border-red-400/35 bg-red-950/60 px-4 py-2.5 text-xs font-medium text-red-100 backdrop-blur-md">
          {error}
        </div>
      )}

      {/* SECTION 1: OVERVIEW */}
      {section === 'overview' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {statCards.map((card, idx) => {
              const Icon = card.icon;
              return (
                <motion.div
                  key={card.title}
                  initial={shouldReduceMotion ? { opacity: 1 } : { opacity: 0, y: 12 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.24, delay: shouldReduceMotion ? 0 : idx * 0.05 }}
                  whileHover={shouldReduceMotion ? undefined : { y: -4 }}
                  className="glass-card rounded-2xl p-5"
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate text-xs text-white/70">{card.title}</p>
                      <h3 className="mt-1.5 font-mono text-2xl font-bold text-white tabular-nums">{card.value}</h3>
                      <p className={`mt-1.5 flex items-center gap-1 text-[11px] font-medium ${card.trendColor}`}>
                        <ArrowUpRight className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">{card.sub}</span>
                      </p>
                    </div>
                    <div
                      className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-gradient-to-br ${card.gradient} text-white shadow-lg`}
                    >
                      <Icon className="h-5 w-5" />
                    </div>
                  </div>
                </motion.div>
              );
            })}
          </div>

          <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
            <section className="glass-card rounded-2xl p-6 xl:col-span-7">
              <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="text-base font-bold text-white">በየክፍሉ ያሉ ተማሪዎች ብዛት (1ኛ–12ኛ)</h3>
                  <p className="mt-0.5 text-xs text-white/65">ወጣኒ (1-4) · ማእከላዊ (5-6) · ወጣት (7-12)</p>
                </div>
                <div className="flex items-center gap-4 text-xs text-white/80">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2.5 w-2.5 rounded-xs bg-[#FBBF24]" /> ወጣኒ
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2.5 w-2.5 rounded-xs bg-[#34D399]" /> ማእከላዊ
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2.5 w-2.5 rounded-xs bg-[#60A5FA]" /> ወጣት
                  </span>
                </div>
              </div>

              <div className="h-72 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={studentsPerGrade} margin={{ top: 8, right: 12, left: -16, bottom: 4 }}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="rgba(255,255,255,0.14)" />
                    <XAxis
                      dataKey="grade"
                      tickFormatter={(v) => `${v}ኛ`}
                      tick={{ fontSize: 11, fill: 'rgba(255,255,255,0.78)' }}
                      axisLine={{ stroke: 'rgba(255,255,255,0.2)' }}
                      tickLine={false}
                    />
                    <YAxis
                      allowDecimals={false}
                      tick={{ fontSize: 11, fill: 'rgba(255,255,255,0.78)' }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <Tooltip
                      cursor={{ fill: 'rgba(255,255,255,0.08)' }}
                      content={({ active, payload }) => {
                        if (!active || !payload?.length) return null;
                        const row = payload[0].payload as AdminStatsPayload['studentsPerGrade'][0];
                        return (
                          <div className="rounded-xl border border-white/25 bg-slate-950/90 px-3 py-2 text-xs text-white shadow-xl backdrop-blur-xl">
                            <p className="font-bold">
                              {row.label} ({DIVISION_LABELS_AM[row.division]})
                            </p>
                            <p className="mt-0.5 font-mono text-amber-200 tabular-nums">ተማሪዎች፡ {row.count}</p>
                          </div>
                        );
                      }}
                    />
                    <Bar dataKey="count" radius={[6, 6, 0, 0]} maxBarSize={32}>
                      {studentsPerGrade.map((entry) => (
                        <Cell key={`cell-${entry.grade}`} fill={DIVISION_COLORS[entry.division]} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </section>

            <section className="glass-card rounded-2xl p-6 xl:col-span-5">
              <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="text-base font-bold text-white">የአቴንዳንስ አዝማሚያ</h3>
                  <p className="mt-0.5 text-xs text-white/65">በቀን የተመዘገበ የተማሪዎች መገኘት</p>
                </div>

                <div className="flex items-center gap-1 rounded-full border border-white/15 bg-white/10 p-1">
                  <button
                    type="button"
                    onClick={() => setAttendanceMetric('counts')}
                    className={`rounded-full px-3 py-1 text-[11px] font-semibold transition-colors whitespace-nowrap shrink-0 ${
                      attendanceMetric === 'counts' ? 'bg-white text-zinc-950 shadow-xs' : 'text-white/75 hover:text-white'
                    }`}
                  >
                    በቁጥር
                  </button>
                  <button
                    type="button"
                    onClick={() => setAttendanceMetric('rate')}
                    className={`rounded-full px-3 py-1 text-[11px] font-semibold transition-colors whitespace-nowrap shrink-0 ${
                      attendanceMetric === 'rate' ? 'bg-white text-zinc-950 shadow-xs' : 'text-white/75 hover:text-white'
                    }`}
                  >
                    በመቶኛ (%)
                  </button>
                </div>
              </div>

              {attendanceTrends.length === 0 ? (
                <div className="flex h-72 items-center justify-center text-xs text-white/65">
                  እስካሁን ምንም አቴንዳንስ አልተመዘገበም።
                </div>
              ) : (
                <div className="h-72 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    {attendanceMetric === 'counts' ? (
                      <AreaChart data={attendanceTrends} margin={{ top: 8, right: 12, left: -16, bottom: 4 }}>
                        <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="rgba(255,255,255,0.14)" />
                        <XAxis
                          dataKey="date"
                          tickFormatter={(d) => formatEthiopianNumeric(String(d)).slice(0, 5)}
                          tick={{ fontSize: 11, fill: 'rgba(255,255,255,0.78)' }}
                          axisLine={{ stroke: 'rgba(255,255,255,0.2)' }}
                          tickLine={false}
                        />
                        <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: 'rgba(255,255,255,0.78)' }} axisLine={false} tickLine={false} />
                        <Tooltip
                          content={({ active, payload }) => {
                            if (!active || !payload?.length) return null;
                            const row = payload[0].payload as AdminStatsPayload['attendanceTrends'][0];
                            return (
                              <div className="space-y-1 rounded-xl border border-white/25 bg-slate-950/90 px-3 py-2 text-xs text-white shadow-xl backdrop-blur-xl">
                                <p className="font-mono font-bold">{formatEthiopianReadable(row.date)} ({formatEthiopianNumeric(row.date)})</p>
                                <p className="text-emerald-300 tabular-nums">ተገኝቷል፡ {row.present}</p>
                                <p className="text-amber-300 tabular-nums">አርፍዷል፡ {row.late}</p>
                                <p className="text-rose-300 tabular-nums">ቀርቷል፡ {row.absent}</p>
                                <p className="text-white/75 tabular-nums">መጠን፡ {row.rate}%</p>
                              </div>
                            );
                          }}
                        />
                        <Area type="monotone" dataKey="present" name="ተገኝቷል" stroke="#34D399" fill="#34D399" fillOpacity={0.22} strokeWidth={2} />
                        <Area type="monotone" dataKey="late" name="አርፍዷል" stroke="#FBBF24" fill="#FBBF24" fillOpacity={0.16} strokeWidth={2} />
                        <Area type="monotone" dataKey="absent" name="ቀርቷል" stroke="#FB7185" fill="#FB7185" fillOpacity={0.14} strokeWidth={2} />
                      </AreaChart>
                    ) : (
                      <AreaChart data={attendanceTrends} margin={{ top: 8, right: 12, left: -16, bottom: 4 }}>
                        <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="rgba(255,255,255,0.14)" />
                        <XAxis
                          dataKey="date"
                          tickFormatter={(d) => formatEthiopianNumeric(String(d)).slice(0, 5)}
                          tick={{ fontSize: 11, fill: 'rgba(255,255,255,0.78)' }}
                          axisLine={{ stroke: 'rgba(255,255,255,0.2)' }}
                          tickLine={false}
                        />
                        <YAxis domain={[0, 100]} tickFormatter={(v) => `${v}%`} tick={{ fontSize: 11, fill: 'rgba(255,255,255,0.78)' }} axisLine={false} tickLine={false} />
                        <Tooltip
                          content={({ active, payload }) => {
                            if (!active || !payload?.length) return null;
                            const row = payload[0].payload as AdminStatsPayload['attendanceTrends'][0];
                            return (
                              <div className="rounded-xl border border-white/25 bg-slate-950/90 px-3 py-2 text-xs text-white shadow-xl backdrop-blur-xl">
                                <p className="font-mono font-bold">{formatEthiopianReadable(row.date)} ({formatEthiopianNumeric(row.date)})</p>
                                <p className="mt-0.5 font-mono text-emerald-300 tabular-nums">
                                  የመገኘት መጠን፡ {row.rate}% ({row.present + row.late}/{row.total})
                                </p>
                              </div>
                            );
                          }}
                        />
                        <Area type="monotone" dataKey="rate" name="የመገኘት መጠን" stroke="#FBBF24" fill="#FBBF24" fillOpacity={0.22} strokeWidth={2} />
                      </AreaChart>
                    )}
                  </ResponsiveContainer>
                </div>
              )}
            </section>
          </div>

          <div className="glass-card overflow-hidden rounded-2xl">
            <div className="border-b border-white/15 px-5 py-3.5">
              <h3 className="text-sm font-bold text-white">በክፍለ-ደረጃ የተማሪዎች ስርጭት</h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-white/15 bg-white/5 text-white/75">
                  <tr>
                    <th className="px-4 py-3 font-semibold">ክፍለ-ደረጃ</th>
                    <th className="px-4 py-3 font-semibold text-right">የተማሪዎች ብዛት</th>
                    <th className="px-4 py-3 font-semibold text-right">ድርሻ (%)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/10">
                  {divisionTotals.map((d) => {
                    const pct = summary.totalStudents > 0 ? Math.round((d.count / summary.totalStudents) * 100) : 0;
                    return (
                      <tr key={d.division} className="hover:bg-white/[0.04]">
                        <td className="px-4 py-3 font-semibold text-white">{d.label}</td>
                        <td className="px-4 py-3 text-right font-mono font-bold text-white tabular-nums">{d.count}</td>
                        <td className="px-4 py-3 text-right font-mono text-amber-200 tabular-nums">{pct}%</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* SECTION 2: GLOBAL SYSTEM SETTINGS, MESSAGING RBAC & STORAGE PROVIDER */}
      {section === 'settings' && (
        <div className="space-y-6">
          <div className="glass-card rounded-2xl p-6 space-y-4">
            <div className="border-b border-white/15 pb-3">
              <h3 className="text-base font-bold text-white">የመድረኩ 5 ዓለም አቀፍ መቆጣጠሪያዎች (Feature Toggles)</h3>
              <p className="mt-0.5 text-xs text-white/70">
                {isSupremeHead
                  ? 'እነዚህን ማስተካከያዎች ማብራትና ማጥፋት የሚችለው የሰንበት ትምህርት ቤቱ ዋና ሀላፊ (head) ብቻ ነው።'
                  : 'የስርዓቱን አሁናዊ ማስተካከያ ሁኔታ ይመልከቱ (ለዋና ሀላፊ ብቻ የሚቀየሩ ናቸው)።'}
              </p>
            </div>

            <div className="divide-y divide-white/10">
              {SETTING_ITEMS.map((item) => {
                const checked = Boolean((localSettings || {})[item.key]);
                const isBusy = savingSettingKey === item.key;
                return (
                  <div key={item.key} className="flex flex-wrap items-center justify-between gap-4 py-4">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold text-white">{item.label}</p>
                      <p className="mt-0.5 text-xs text-white/65">{item.desc}</p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={checked}
                      disabled={!isSupremeHead || isBusy}
                      onClick={() => handleToggleSetting(item.key, !checked)}
                      className={`inline-flex items-center gap-2 rounded-full border px-4 py-1.5 text-xs font-bold transition-colors disabled:opacity-60 ${
                        checked
                          ? 'border-emerald-400/50 bg-emerald-500/25 text-emerald-100'
                          : 'border-white/20 bg-white/10 text-white/70'
                      }`}
                    >
                      <span>{isBusy ? 'በማስቀመጥ ላይ...' : checked ? 'ነቅቷል (ON)' : 'ጠፍቷል (OFF)'}</span>
                    </button>
                  </div>
                );
              })}
            </div>
            {localSettings?.updatedBy && (
              <p className="text-[11px] text-white/55">
                መጨረሻ የተሻሻለው በ {localSettings.updatedBy} ·{' '}
                {formatEthiopianDateTime(localSettings.updatedAt, useEthiopian, { compact: true })}
              </p>
            )}
          </div>

          {/* Messaging & Orders RBAC Settings */}
          <div className="glass-card rounded-2xl p-6 space-y-4">
            <div className="border-b border-white/15 pb-3">
              <h3 className="inline-flex items-center gap-2 text-base font-bold text-white">
                <MessageSquare className="h-4 w-4 text-amber-300" />
                <span>የመልእክት እና ትእዛዝ ፈቃዶች (Messaging & Orders RBAC)</span>
              </h3>
              <p className="mt-0.5 text-xs text-white/70">
                ተማሪ-ለተማሪ መልእክት በሰርቨር ደረጃ ሁልጊዜ የተከለከለ ነው (HTTP 403)፤ እነዚህ ማብሪያዎች ተጨማሪ የስልጣን ደንቦችን ይወስናሉ።
              </p>
            </div>

            <div className="divide-y divide-white/10">
              {MESSAGING_SETTING_ITEMS.map((item) => {
                const checked = Boolean((localSettings || {})[item.key]);
                const isBusy = savingSettingKey === item.key;
                return (
                  <div key={item.key} className="flex flex-wrap items-center justify-between gap-4 py-3.5">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold text-white">{item.label}</p>
                      <p className="mt-0.5 text-xs text-white/65">{item.desc}</p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={checked}
                      disabled={!isSupremeHead || isBusy}
                      onClick={() => handleToggleSetting(item.key, !checked)}
                      className={`inline-flex items-center gap-2 rounded-full border px-4 py-1.5 text-xs font-bold transition-colors disabled:opacity-60 ${
                        checked
                          ? 'border-emerald-400/50 bg-emerald-500/25 text-emerald-100'
                          : 'border-white/20 bg-white/10 text-white/70'
                      }`}
                    >
                      <span>{isBusy ? 'በማስቀመጥ ላይ...' : checked ? 'ነቅቷል (ON)' : 'ጠፍቷል (OFF)'}</span>
                    </button>
                  </div>
                );
              })}

              <div className="flex flex-wrap items-center justify-between gap-4 pt-4">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-white">በደቂቃ የሚፈቀድ የመልእክት ብዛት (Rate Limit)</p>
                  <p className="mt-0.5 text-xs text-white/65">
                    እያንዳንዱ ተጠቃሚ በ1 ደቂቃ ውስጥ መላክ የሚችለው ከፍተኛ የመልእክት ብዛት (1–200)
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    min={1}
                    max={200}
                    disabled={!isSupremeHead || savingRateLimit}
                    value={msgRateLimitInput}
                    onChange={(e) => setMsgRateLimitInput(Number(e.target.value))}
                    className="glass-input w-24 px-3 py-1.5 text-xs font-mono text-center"
                  />
                  {isSupremeHead && (
                    <button
                      type="button"
                      disabled={savingRateLimit}
                      onClick={handleSaveMessageRateLimit}
                      className="glass-btn-secondary px-3 py-1.5 text-xs"
                    >
                      {savingRateLimit ? '...' : 'አስቀምጥ'}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Permanent Storage Provider Selector */}
          <div className="glass-card rounded-2xl p-6 space-y-4">
            <div className="border-b border-white/15 pb-3">
              <h3 className="inline-flex items-center gap-2 text-base font-bold text-white">
                <Cloud className="h-4 w-4 text-sky-300" />
                <span>የፋይል ማከማቻ አቅራቢ ምርጫ (Google Drive · TeleDrive · TeleCloud)</span>
              </h3>
              <p className="mt-0.5 text-xs text-white/70">
                Google Drive ለ21 ቀን ጊዜያዊ ማከማቻ እንደ አማራጭ ሆኖ ይቀጥላል። TeleDrive ሲመረጥ ግን ፋይሎች በ3 ሳምንት አይሰረዙም — የጫነው ተጠቃሚ እራሱ እስኪሰርዛቸው ድረስ በቋሚነት ይቆያሉ።
              </p>
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
              {([
                {
                  id: 'TELEGRAM' as PermanentStorageProvider,
                  title: 'Google Drive (21d) + Telegram',
                  desc: 'Google Drive ለ21 ቀን (3 ሳምንት) ጊዜያዊ ማከማቻ ይጠቀማል፤ ከ20 MB በላይ ሚዲያ/PDF ወደ Telegram ይመሳሰላል።',
                },
                {
                  id: 'TELEDRIVE' as PermanentStorageProvider,
                  title: 'TeleDrive (Uploader-Owned)',
                  desc: 'ፋይሎች በ3 ሳምንት አይሰረዙም — የጫነው ተጠቃሚ እራሱ እስኪሰርዛቸው ድረስ በTeleDrive/Telegram ቻናል ቋሚ ይቆያሉ።',
                },
                {
                  id: 'TELECLOUD' as PermanentStorageProvider,
                  title: 'Ethio telecom TeleCloud',
                  desc: 'ሙሉ ፋይል እስከ 2 GiB ያለ መከፋፈል በቀጥታ S3 Bucket ውስጥ ቋሚ ይቀመጣል (Unsplit Object Storage)።',
                },
                {
                  id: 'BOTH_REDUNDANT' as PermanentStorageProvider,
                  title: 'Dual Redundant (TeleCloud + TG)',
                  desc: 'ሙሉ ፋይሉ በTeleCloud S3 ይቀመጣል፤ በተጨማሪም ለድጋፍ ወደ Telegram ይመሳሰላል።',
                },
              ]).map((opt) => {
                const currentProvider = localSettings?.permanent_storage_provider || 'TELEGRAM';
                const active = currentProvider === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={!isSupremeHead || savingProvider}
                    onClick={() => handleSavePermanentProvider(opt.id)}
                    className={`rounded-xl border p-4 text-left transition-colors disabled:opacity-60 ${
                      active
                        ? 'border-sky-400/60 bg-sky-500/20 text-white'
                        : 'border-white/15 bg-white/[0.04] text-white/80 hover:bg-white/[0.08]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold">{opt.title}</span>
                      {active && (
                        <span className="rounded-full bg-sky-400/25 px-2 py-0.5 text-[10px] font-bold text-sky-200">
                          ንቁ
                        </span>
                      )}
                    </div>
                    <p className="mt-1.5 text-[11px] leading-relaxed text-white/65">{opt.desc}</p>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* ADMIN PERMANENT STORAGE BACKUP CONFIG (Google Drive + Telegram Vault) */}
      {(section === 'settings' || section === 'diagnostics') && isSupremeHead && (
        <div className="glass-card rounded-2xl p-6 space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-white/15 pb-3">
            <div>
              <h3 className="inline-flex items-center gap-2 text-base font-bold text-white">
                <CloudUpload className="h-4 w-4 text-sky-300" />
                <span>Permanent Storage Backup (Google Drive + Telegram Vault)</span>
              </h3>
              <p className="mt-1 text-xs text-white/70">
                ምንም .env ሚስጥር ሳያስፈልግ Google Apps Script Web App URL እና Telegram Permanent Vault እዚህ ያዋቅሩ።
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`rounded-full border px-3 py-1 text-[11px] font-bold ${
                  tgConfig?.driveScriptConfigured
                    ? 'border-emerald-400/40 bg-emerald-500/20 text-emerald-200'
                    : 'border-amber-400/40 bg-amber-500/15 text-amber-200'
                }`}
              >
                {tgConfig?.driveScriptConfigured
                  ? `Drive Script: ${tgConfig.driveScriptSource === 'admin' ? 'Admin UI' : 'Env Fallback'}`
                  : 'Drive Script አልተዋቀረም'}
              </span>
              <span
                className={`rounded-full border px-3 py-1 text-[11px] font-bold ${
                  tgConfig?.configured && tgConfig?.telegramBackupEnabled !== false
                    ? 'border-emerald-400/40 bg-emerald-500/20 text-emerald-200'
                    : 'border-amber-400/40 bg-amber-500/15 text-amber-200'
                }`}
              >
                {tgConfig?.configured
                  ? `Telegram${tgConfig.botUsername ? ` (@${tgConfig.botUsername})` : ''} · ${
                      tgConfig.telegramBackupEnabled !== false ? 'ON' : 'OFF'
                    }`
                  : 'Telegram አልተዋቀረም'}
              </span>
            </div>
          </div>

          <form onSubmit={handleSaveTelegramConfig} className="space-y-5">
            {/* Google Drive Primary */}
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="space-y-1.5">
                <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-white/85">
                  <Link2 className="h-3.5 w-3.5 text-emerald-300" />
                  <span>Google Apps Script Web App URL (Code.gs)</span>
                </label>
                <input
                  type="url"
                  value={tgDriveScriptUrlInput}
                  onChange={(e) => setTgDriveScriptUrlInput(e.target.value)}
                  placeholder="https://script.google.com/macros/s/AKfycb.../exec"
                  className="glass-input w-full px-3.5 py-2.5 text-xs font-mono"
                />
              </div>

              <div className="space-y-1.5">
                <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-white/85">
                  <HardDrive className="h-3.5 w-3.5 text-amber-300" />
                  <span>Google Drive Folder ID</span>
                </label>
                <input
                  type="text"
                  value={tgFolderIdInput}
                  onChange={(e) => setTgFolderIdInput(e.target.value)}
                  placeholder="ባዶ ከሆነ የCode.gs ነባሪ አቃፊ ይጠቀማል"
                  className="glass-input w-full px-3.5 py-2.5 text-xs font-mono"
                />
              </div>
            </div>

            {/* Backup Target 1: Telegram Permanent Vault */}
            <div className="rounded-xl border border-sky-400/25 bg-sky-950/20 p-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-2.5">
                <div>
                  <h4 className="inline-flex items-center gap-2 text-xs font-bold text-white">
                    <MessageCircle className="h-4 w-4 text-sky-300" />
                    <span>1. Telegram Permanent Vault (telegram_backup_enabled)</span>
                  </h4>
                  <p className="mt-0.5 text-[11px] text-white/65">
                    ፋይል ሲጫን በራስ-ሰር ወደ Telegram ቋሚ ቻናል/ቡድን ተልኮ የፋይሉ file_id እና message_id ይመዘገባል
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={tgAutoRelay}
                  onClick={() => setTgAutoRelay((v) => !v)}
                  className={`rounded-full border px-3.5 py-1 text-[11px] font-bold transition-colors ${
                    tgAutoRelay
                      ? 'border-emerald-400/50 bg-emerald-500/25 text-emerald-100'
                      : 'border-white/20 bg-white/10 text-white/70'
                  }`}
                >
                  {tgAutoRelay ? 'Telegram Vault ON' : 'Telegram Vault OFF'}
                </button>
              </div>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <div className="space-y-1.5">
                  <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-white/85">
                    <KeyRound className="h-3.5 w-3.5 text-amber-300" />
                    <span>Telegram Bot Token (telegram_bot_token)</span>
                  </label>
                  <input
                    type="password"
                    autoComplete="off"
                    value={tgBotTokenInput}
                    onChange={(e) => setTgBotTokenInput(e.target.value)}
                    placeholder={
                      tgConfig?.botTokenConfigured
                        ? `ተቀምጧል (${tgConfig.botTokenMask}) — ለመቀየር አዲስ Token ያስገቡ`
                        : '123456789:AAHxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'
                    }
                    className="glass-input w-full px-3.5 py-2.5 text-xs font-mono"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-white/85">
                    <MessageCircle className="h-3.5 w-3.5 text-sky-300" />
                    <span>Telegram Chat ID (telegram_chat_id)</span>
                  </label>
                  <input
                    type="text"
                    value={tgChatIdInput}
                    onChange={(e) => setTgChatIdInput(e.target.value)}
                    placeholder="-1001234567890 ወይም @channel_username"
                    className="glass-input w-full px-3.5 py-2.5 text-xs font-mono"
                  />
                </div>
              </div>

              <div className="border-t border-white/10 pt-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="inline-flex items-center gap-1.5 text-xs font-bold text-sky-100">
                    <ShieldCheck className="h-4 w-4 text-emerald-300" />
                    <span>Telegram MTProto 2 GB (ያለ መከፋፈል · አንድ ሙሉ ፋይል እስከ 2 GB)</span>
                  </div>
                  <span
                    className={`rounded-full border px-2.5 py-0.5 text-[10px] font-bold ${
                      tdConfig?.mtprotoConnected
                        ? 'border-emerald-400/40 bg-emerald-500/20 text-emerald-200'
                        : tdConfig?.mtprotoExpired
                        ? 'border-rose-400/40 bg-rose-500/20 text-rose-200'
                        : 'border-amber-400/35 bg-amber-500/15 text-amber-200'
                    }`}
                  >
                    {tdConfig?.mtprotoConnected
                      ? 'MTProto 2 GB Active'
                      : tdConfig?.mtprotoExpired
                      ? 'Session Expired — እንደገና ይግቡ'
                      : 'OTP ያረጋግጡ'}
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-white/85">Telegram API ID (my.telegram.org)</label>
                    <input
                      type="text"
                      inputMode="numeric"
                      value={tdApiId}
                      onChange={(e) => setTdApiId(e.target.value)}
                      placeholder="ለምሳሌ 12345678"
                      className="glass-input w-full px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-white/85">Telegram API Hash</label>
                    <input
                      type="password"
                      autoComplete="off"
                      value={tdApiHash}
                      onChange={(e) => setTdApiHash(e.target.value)}
                      placeholder={
                        tdConfig?.apiHashConfigured
                          ? `ተቀምጧል (${tdConfig.apiHashMask}) — ለመቀየር ያስገቡ`
                          : '32-character api_hash'
                      }
                      className="glass-input w-full px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="inline-flex items-center gap-1 text-[11px] font-semibold text-white/85">
                      <Phone className="h-3 w-3 text-sky-300" />
                      <span>Telegram ስልክ ቁጥር</span>
                    </label>
                    <input
                      type="tel"
                      value={tdPhoneNumber}
                      onChange={(e) => setTdPhoneNumber(e.target.value)}
                      placeholder="+251911223344"
                      className="glass-input w-full px-3 py-2 text-xs font-mono"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    disabled={sendingTdCode || verifyingTdCode}
                    onClick={handleSendTeleDriveOtp}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-sky-400/40 bg-sky-500/20 px-3.5 py-2 text-xs font-bold text-sky-100 hover:bg-sky-500/30 disabled:opacity-50"
                  >
                    <MessageCircle className="h-3.5 w-3.5" />
                    <span>{sendingTdCode ? 'ኮድ በመላክ ላይ...' : '1. የማረጋገጫ ኮድ (OTP) ላክ'}</span>
                  </button>
                  <span className="text-[11px] text-white/60">
                    OTP ሲረጋገጥ Channel ID፣ TeleDrive API URL እና Bearer Token በራስ-ሰር ይሞላሉ።
                  </span>
                </div>

                {tdAuthSessionId && (
                  <div className="grid grid-cols-1 gap-3 rounded-lg border border-amber-400/30 bg-amber-950/30 p-3 md:grid-cols-3">
                    <div className="space-y-1">
                      <label className="text-[11px] font-semibold text-amber-100">የTelegram OTP ኮድ</label>
                      <input
                        type="text"
                        inputMode="numeric"
                        value={tdPhoneCode}
                        onChange={(e) => setTdPhoneCode(e.target.value)}
                        placeholder="ለምሳሌ 12345"
                        className="glass-input w-full px-3 py-2 text-xs font-mono"
                      />
                    </div>
                    {tdNeedsPassword && (
                      <div className="space-y-1">
                        <label className="text-[11px] font-semibold text-amber-100">Telegram 2FA Cloud Password</label>
                        <input
                          type="password"
                          autoComplete="off"
                          value={td2faPassword}
                          onChange={(e) => setTd2faPassword(e.target.value)}
                          placeholder="የTelegram 2FA የይለፍ ቃል"
                          className="glass-input w-full px-3 py-2 text-xs"
                        />
                      </div>
                    )}
                    <div className="flex items-end">
                      <button
                        type="button"
                        disabled={verifyingTdCode}
                        onClick={handleVerifyTeleDriveOtp}
                        className="glass-btn-primary w-full justify-center"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        <span>{verifyingTdCode ? 'በማረጋገጥ ላይ...' : '2. አረጋግጥ & 2 GB አንቃ'}</span>
                      </button>
                    </div>
                  </div>
                )}

                {tdTestResult && (
                  <div
                    className={`rounded-lg border px-3 py-2 text-xs ${
                      tdTestResult.ok
                        ? 'border-emerald-400/35 bg-emerald-950/55 text-emerald-100'
                        : 'border-rose-400/35 bg-rose-950/55 text-rose-100'
                    }`}
                  >
                    {tdTestResult.message}
                  </div>
                )}
              </div>
            </div>

            {/* Optional Email OTP / HMAC fields */}
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="space-y-1.5">
                <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-white/85">
                  <Mail className="h-3.5 w-3.5 text-amber-300" />
                  <span>Resend API Key (አማራጭ OTP Email)</span>
                </label>
                <input
                  type="password"
                  autoComplete="off"
                  value={resendApiKeyInput}
                  onChange={(e) => setResendApiKeyInput(e.target.value)}
                  placeholder={
                    tgConfig?.resendConfigured
                      ? `ተቀምጧል (${tgConfig.resendApiKeyMask}) — ለመቀየር አዲስ Key ያስገቡ`
                      : 're_xxxxxxxxxxxxxxxxxxxxxxxxxx'
                  }
                  className="glass-input w-full px-3.5 py-2.5 text-xs font-mono"
                />
              </div>

              <div className="space-y-1.5">
                <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-white/85">
                  <Mail className="h-3.5 w-3.5 text-sky-300" />
                  <span>Sender Email (From Address)</span>
                </label>
                <input
                  type="text"
                  value={resendFromEmailInput}
                  onChange={(e) => setResendFromEmailInput(e.target.value)}
                  placeholder="SENBET Portal <onboarding@resend.dev>"
                  className="glass-input w-full px-3.5 py-2.5 text-xs"
                />
              </div>

              <div className="space-y-1.5">
                <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-white/85">
                  <Link2 className="h-3.5 w-3.5 text-emerald-300" />
                  <span>Dedicated OTP Script URL (አማራጭ)</span>
                </label>
                <input
                  type="url"
                  value={gasOtpUrlInput}
                  onChange={(e) => setGasOtpUrlInput(e.target.value)}
                  placeholder="ባዶ ከሆነ ከላይ ያለውን Code.gs URL ይጠቀማል"
                  className="glass-input w-full px-3.5 py-2.5 text-xs font-mono"
                />
              </div>

              <div className="space-y-1.5">
                <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-white/85">
                  <KeyRound className="h-3.5 w-3.5 text-rose-300" />
                  <span>Apps Script HMAC Secret (አማራጭ)</span>
                </label>
                <input
                  type="password"
                  autoComplete="off"
                  value={gasHmacSecretInput}
                  onChange={(e) => setGasHmacSecretInput(e.target.value)}
                  placeholder={
                    tgConfig?.gasHmacSecretConfigured
                      ? `ተቀምጧል (${tgConfig.gasHmacSecretMask}) — ለመቀየር ያስገቡ`
                      : 'ከCode.gs HMAC_SECRET ጋር የሚመሳሰል ሚስጥር'
                  }
                  className="glass-input w-full px-3.5 py-2.5 text-xs font-mono"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="submit"
                disabled={savingTgConfig}
                className="glass-btn-primary"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>{savingTgConfig ? 'በማረጋገጥ ላይ...' : 'አስቀምጥ እና አረጋግጥ'}</span>
              </button>

              <button
                type="button"
                disabled={syncingDriveToTg || !tgConfig?.configured}
                onClick={() => handleSyncDriveFolderToTelegram(false)}
                className="glass-btn-secondary"
              >
                <FolderSync className="h-3.5 w-3.5" />
                <span>
                  {syncingDriveToTg
                    ? 'ወደ Telegram በመላክ ላይ...'
                    : 'Sync All Pending → Telegram'}
                </span>
              </button>

              {(tgConfig?.source === 'admin' ||
                tgConfig?.driveScriptSource === 'admin' ||
                Boolean(tgConfig?.folderId) ||
                tgConfig?.resendConfigured ||
                Boolean(tgConfig?.gasOtpUrl) ||
                tgConfig?.gasHmacSecretConfigured) && (
                <button
                  type="button"
                  disabled={savingTgConfig}
                  onClick={handleClearTelegramConfig}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-rose-400/35 bg-rose-500/15 px-3 py-2 text-xs font-semibold text-rose-100 hover:bg-rose-500/25 disabled:opacity-50"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>አጥፋ</span>
                </button>
              )}
            </div>
          </form>

          {lastSyncResult && (
            <div className="rounded-xl border border-white/15 bg-white/5 p-4 space-y-2 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-bold text-white">የDrive አቃፊ → Telegram ማመሳሰል ውጤት</span>
                <span className="font-mono text-white/80">
                  ተጭነዋል: {lastSyncResult.uploadedCount} · ታልፈዋል: {lastSyncResult.skippedCount} · ስህተት: {lastSyncResult.failedCount}
                </span>
              </div>
              {!lastSyncResult.driveScriptConfigured && (
                <p className="text-[11px] text-amber-200">
                  ማሳሰቢያ፡ የGoogle Apps Script Web App URL ከላይ ስላልተዋቀረ የውጪ Drive አቃፊ ቅኝት አልተካሄደም (በአገልጋዩ ውስጥ ያሉ ፋይሎች ግን ተመሳስለዋል)።
                </p>
              )}
              {lastSyncResult.uploaded.length > 0 && (
                <div className="space-y-1 pt-1">
                  {lastSyncResult.uploaded.slice(0, 10).map((u, idx) => (
                    <div key={`${u.telegramFileId}-${idx}`} className="flex items-center justify-between gap-2 text-[11px] text-emerald-200">
                      <span className="truncate">✓ {u.fileName}</span>
                      <span className="font-mono text-white/60 shrink-0">{u.source}</span>
                    </div>
                  ))}
                </div>
              )}
              {lastSyncResult.failed.length > 0 && (
                <div className="space-y-1 pt-1">
                  {lastSyncResult.failed.slice(0, 5).map((f, idx) => (
                    <div key={`${f.fileName}-${idx}`} className="text-[11px] text-rose-200">
                      ✕ {f.fileName}: {f.error}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Backup Target 2: Ethio telecom TeleCloud (S3 Full-File Object Storage) */}
          <form onSubmit={handleSaveTeleCloudConfig} className="rounded-xl border border-emerald-400/25 bg-emerald-950/15 p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-2.5">
              <div>
                <h4 className="inline-flex items-center gap-2 text-xs font-bold text-white">
                  <Cloud className="h-4 w-4 text-emerald-300" />
                  <span>2. Ethio telecom TeleCloud (Permanent Full-File Object Storage · Up to 2 GB Unsplit)</span>
                </h4>
                <p className="mt-0.5 text-[11px] text-white/65">
                  ፋይሎችን እስከ 2 GiB ያለ ≤18 MB መከፋፈል በቀጥታ ከBrowser ወደ TeleCloud S3 Bucket በPre-Signed URL ይጭናል።
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`rounded-full border px-2.5 py-0.5 text-[10px] font-bold ${
                    tcConfig?.configured && tcConfig?.enabled
                      ? 'border-emerald-400/40 bg-emerald-500/20 text-emerald-200'
                      : 'border-amber-400/35 bg-amber-500/15 text-amber-200'
                  }`}
                >
                  {tcConfig?.configured ? (tcConfig.enabled ? `ACTIVE (${tcConfig.bucketName})` : 'PAUSED') : 'NOT CONFIGURED'}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={tcEnabled}
                  onClick={() => setTcEnabled((v) => !v)}
                  className={`rounded-full border px-3.5 py-1 text-[11px] font-bold transition-colors ${
                    tcEnabled
                      ? 'border-emerald-400/50 bg-emerald-500/25 text-emerald-100'
                      : 'border-white/20 bg-white/10 text-white/70'
                  }`}
                >
                  {tcEnabled ? 'TeleCloud ON' : 'TeleCloud OFF'}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              <div className="space-y-1.5 md:col-span-2">
                <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-white/85">
                  <Link2 className="h-3.5 w-3.5 text-emerald-300" />
                  <span>S3 Endpoint URL</span>
                </label>
                <input
                  type="url"
                  required
                  value={tcEndpointUrl}
                  onChange={(e) => setTcEndpointUrl(e.target.value)}
                  placeholder="https://obs.ethiotelecom.et"
                  className="glass-input w-full px-3.5 py-2 text-xs font-mono"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-white/85">Region</label>
                <input
                  type="text"
                  required
                  value={tcRegion}
                  onChange={(e) => setTcRegion(e.target.value)}
                  placeholder="af-east-1"
                  className="glass-input w-full px-3.5 py-2 text-xs font-mono"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-white/85">Bucket Name</label>
                <input
                  type="text"
                  required
                  value={tcBucketName}
                  onChange={(e) => setTcBucketName(e.target.value)}
                  placeholder="kidus-merikorewos-vault"
                  className="glass-input w-full px-3.5 py-2 text-xs font-mono"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-white/85">Object Key Prefix</label>
                <input
                  type="text"
                  value={tcKeyPrefix}
                  onChange={(e) => setTcKeyPrefix(e.target.value)}
                  placeholder="senbet/"
                  className="glass-input w-full px-3.5 py-2 text-xs font-mono"
                />
              </div>
              <div className="space-y-1.5">
                <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-white/85">
                  <KeyRound className="h-3.5 w-3.5 text-amber-300" />
                  <span>Access Key ID</span>
                </label>
                <input
                  type="text"
                  autoComplete="off"
                  value={tcAccessKeyId}
                  onChange={(e) => setTcAccessKeyId(e.target.value)}
                  placeholder={
                    tcConfig?.accessKeyIdMask
                      ? `ተቀምጧል (${tcConfig.accessKeyIdMask}) — ለመቀየር ያስገቡ`
                      : 'AKIA...'
                  }
                  className="glass-input w-full px-3.5 py-2 text-xs font-mono"
                />
              </div>
              <div className="space-y-1.5">
                <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-white/85">
                  <KeyRound className="h-3.5 w-3.5 text-rose-300" />
                  <span>Secret Access Key</span>
                </label>
                <input
                  type="password"
                  autoComplete="off"
                  value={tcSecretAccessKey}
                  onChange={(e) => setTcSecretAccessKey(e.target.value)}
                  placeholder={
                    tcConfig?.secretAccessKeyConfigured
                      ? `ተቀምጧል (${tcConfig.secretAccessKeyMask}) — ባዶ ከተዉት ይቀጥላል`
                      : 'TeleCloud S3 Secret Key'
                  }
                  className="glass-input w-full px-3.5 py-2 text-xs font-mono"
                />
              </div>
            </div>

            {tcTestResult && (
              <div
                className={`rounded-lg border px-3 py-2 text-xs ${
                  tcTestResult.ok
                    ? 'border-emerald-400/35 bg-emerald-950/60 text-emerald-100'
                    : 'border-rose-400/35 bg-rose-950/60 text-rose-100'
                }`}
              >
                {tcTestResult.message}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                disabled={testingTc || savingTcConfig}
                onClick={handleTestTeleCloud}
                className="glass-btn-secondary"
              >
                <Activity className="h-3.5 w-3.5" />
                <span>{testingTc ? 'በመሞከር ላይ...' : 'TeleCloud ግንኙነት ሞክር (Test TeleCloud)'}</span>
              </button>
              <button
                type="submit"
                disabled={savingTcConfig || testingTc}
                className="glass-btn-primary"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>{savingTcConfig ? 'በማስቀመጥ ላይ...' : 'TeleCloud አስቀምጥ'}</span>
              </button>
              {tcConfig?.configured && (
                <button
                  type="button"
                  disabled={savingTcConfig}
                  onClick={handleClearTeleCloudConfig}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-rose-400/35 bg-rose-500/15 px-3 py-2 text-xs font-semibold text-rose-100 hover:bg-rose-500/25 disabled:opacity-50"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>አጥፋ</span>
                </button>
              )}
            </div>
          </form>

          {/* Backup Target 3: TeleDrive (Built-in MTProto Auto Token + URL · 2 GB/file Uploader-Owned Storage) */}
          <form onSubmit={handleSaveTeleDriveConfig} className="rounded-xl border border-indigo-400/25 bg-indigo-950/20 p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-2.5">
              <div>
                <h4 className="inline-flex items-center gap-2 text-xs font-bold text-white">
                  <HardDrive className="h-4 w-4 text-indigo-300" />
                  <span>3. TeleDrive Permanent Storage (2 GB/file · Auto URL & Bearer Token)</span>
                </h4>
                <p className="mt-0.5 text-[11px] text-white/65">
                  Telegram API ID፣ API Hash እና ስልክ ቁጥር ብቻ ያስገቡ፤ ስርዓቱ TeleDrive API URL እና Bearer Token በራስ-ሰር ይፈጥራል፤ ፋይሎች እስከ 2 GB በቋሚነት ይቀመጣሉ።
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`rounded-full border px-2.5 py-0.5 text-[10px] font-bold ${
                    tdConfig?.configured && tdConfig?.enabled
                      ? 'border-emerald-400/40 bg-emerald-500/20 text-emerald-200'
                      : 'border-amber-400/35 bg-amber-500/15 text-amber-200'
                  }`}
                >
                  {tdConfig?.mtprotoConnected
                    ? `ACTIVE (MTProto · 2 GB)`
                    : tdConfig?.configured
                    ? tdConfig.enabled
                      ? `ACTIVE (${tdConfig.edition})`
                      : 'PAUSED'
                    : 'NOT CONFIGURED'}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={tdEnabled}
                  onClick={() => setTdEnabled((v) => !v)}
                  className={`rounded-full border px-3.5 py-1 text-[11px] font-bold transition-colors ${
                    tdEnabled
                      ? 'border-emerald-400/50 bg-emerald-500/25 text-emerald-100'
                      : 'border-white/20 bg-white/10 text-white/70'
                  }`}
                >
                  {tdEnabled ? 'TeleDrive ON' : 'TeleDrive OFF'}
                </button>
              </div>
            </div>

            {/* Automatic Telegram MTProto Setup Box */}
            <div className="rounded-xl border border-sky-400/25 bg-sky-950/25 p-3.5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex items-center gap-1.5 text-xs font-bold text-sky-100">
                  <ShieldCheck className="h-4 w-4 text-sky-300" />
                  <span>ራስ-ሰር TeleDrive ግንኙነት (ከTelegram API ID + Hash + ስልክ ቁጥር)</span>
                </div>
                {tdConfig?.mtprotoConnected && (
                  <span className="rounded-lg border border-emerald-400/35 bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-200">
                    የተገናኘ: {tdConfig.accountName || tdConfig.phoneNumber || 'Telegram Account'}
                    {tdConfig.accountUsername ? ` (@${tdConfig.accountUsername})` : ''} · ገደብ 2 GB/ፋይል
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                <div className="space-y-1">
                  <label className="text-[11px] font-semibold text-white/85">Telegram API ID (my.telegram.org)</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={tdApiId}
                    onChange={(e) => setTdApiId(e.target.value)}
                    placeholder="ለምሳሌ 12345678"
                    className="glass-input w-full px-3 py-2 text-xs font-mono"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] font-semibold text-white/85">Telegram API Hash</label>
                  <input
                    type="password"
                    autoComplete="off"
                    value={tdApiHash}
                    onChange={(e) => setTdApiHash(e.target.value)}
                    placeholder={
                      tdConfig?.apiHashConfigured
                        ? `ተቀምጧል (${tdConfig.apiHashMask}) — ለመቀየር ያስገቡ`
                        : '32-character api_hash'
                    }
                    className="glass-input w-full px-3 py-2 text-xs font-mono"
                  />
                </div>
                <div className="space-y-1">
                  <label className="inline-flex items-center gap-1 text-[11px] font-semibold text-white/85">
                    <Phone className="h-3 w-3 text-sky-300" />
                    <span>Telegram ስልክ ቁጥር (ከሀገር ኮድ ጋር)</span>
                  </label>
                  <input
                    type="tel"
                    value={tdPhoneNumber}
                    onChange={(e) => setTdPhoneNumber(e.target.value)}
                    placeholder="+251911223344"
                    className="glass-input w-full px-3 py-2 text-xs font-mono"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  disabled={sendingTdCode || verifyingTdCode}
                  onClick={handleSendTeleDriveOtp}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-sky-400/40 bg-sky-500/20 px-3.5 py-2 text-xs font-bold text-sky-100 hover:bg-sky-500/30 disabled:opacity-50"
                >
                  <MessageCircle className="h-3.5 w-3.5" />
                  <span>{sendingTdCode ? 'ኮድ በመላክ ላይ...' : '1. የማረጋገጫ ኮድ (OTP) ላክ'}</span>
                </button>
                <span className="text-[11px] text-white/60">
                  ኮዱን ካረጋገጡ በኋላ የTeleDrive API URL እና Bearer Token በራስ-ሰር ይሞላሉ።
                </span>
              </div>

              {tdAuthSessionId && (
                <div className="grid grid-cols-1 gap-3 rounded-lg border border-amber-400/30 bg-amber-950/30 p-3 md:grid-cols-3">
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-amber-100">የTelegram OTP ኮድ</label>
                    <input
                      type="text"
                      inputMode="numeric"
                      value={tdPhoneCode}
                      onChange={(e) => setTdPhoneCode(e.target.value)}
                      placeholder="ለምሳሌ 12345"
                      className="glass-input w-full px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  {tdNeedsPassword && (
                    <div className="space-y-1">
                      <label className="text-[11px] font-semibold text-amber-100">Telegram 2FA Cloud Password</label>
                      <input
                        type="password"
                        autoComplete="off"
                        value={td2faPassword}
                        onChange={(e) => setTd2faPassword(e.target.value)}
                        placeholder="የTelegram 2FA የይለፍ ቃል"
                        className="glass-input w-full px-3 py-2 text-xs"
                      />
                    </div>
                  )}
                  <div className="flex items-end">
                    <button
                      type="button"
                      disabled={verifyingTdCode}
                      onClick={handleVerifyTeleDriveOtp}
                      className="glass-btn-primary w-full justify-center"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      <span>{verifyingTdCode ? 'በማረጋገጥ ላይ...' : '2. አረጋግጥ & Token ፍጠር'}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Auto-Filled API URL & Auto-Generated Bearer Token + Optional Self-Hosted / Bot Overrides */}
            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-white/85">TeleDrive Edition</label>
                <select
                  value={tdEdition}
                  onChange={(e) => setTdEdition(e.target.value === 'teldrive' ? 'teldrive' : 'senapati484')}
                  className="glass-input w-full px-3.5 py-2 text-xs"
                >
                  <option value="senapati484" className="bg-slate-900 text-white">Built-in / senapati484 (2 GB Max)</option>
                  <option value="teldrive" className="bg-slate-900 text-white">tgdrive/teldrive (Go API)</option>
                </select>
              </div>
              <div className="space-y-1.5 md:col-span-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-white/85">
                    <Link2 className="h-3.5 w-3.5 text-indigo-300" />
                    <span>TeleDrive API URL (በራስ-ሰር ይሞላል)</span>
                  </label>
                  <div className="flex items-center gap-1.5">
                    {typeof window !== 'undefined' && (
                      <button
                        type="button"
                        onClick={() => setTdEndpointUrl(`${window.location.origin}/api/teledrive`)}
                        className="rounded border border-indigo-400/35 bg-indigo-500/15 px-2 py-0.5 text-[10px] font-semibold text-indigo-200 hover:bg-indigo-500/25"
                      >
                        Built-in URL ሙላ
                      </button>
                    )}
                    {tdEndpointUrl && (
                      <button
                        type="button"
                        onClick={() => handleCopyTdValue('url', tdEndpointUrl)}
                        className="inline-flex items-center gap-1 rounded border border-white/20 bg-white/10 px-2 py-0.5 text-[10px] font-semibold text-white/85 hover:bg-white/20"
                      >
                        <Copy className="h-3 w-3" />
                        <span>{copiedTdField === 'url' ? 'ተቀድቷል' : 'ቅዳ'}</span>
                      </button>
                    )}
                  </div>
                </div>
                <input
                  type="url"
                  value={tdEndpointUrl}
                  onChange={(e) => setTdEndpointUrl(e.target.value)}
                  placeholder={typeof window !== 'undefined' ? `${window.location.origin}/api/teledrive` : '/api/teledrive'}
                  className="glass-input w-full px-3.5 py-2 text-xs font-mono"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-1">
                  <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-white/85">
                    <KeyRound className="h-3.5 w-3.5 text-amber-300" />
                    <span>TeleDrive API Bearer Token</span>
                  </label>
                  <div className="flex items-center gap-1">
                    {tdApiToken && (
                      <button
                        type="button"
                        onClick={() => setTdShowApiToken((v) => !v)}
                        className="rounded border border-white/15 bg-white/10 p-1 text-white/80 hover:bg-white/20"
                        title={tdShowApiToken ? 'ደብቅ' : 'አሳይ'}
                      >
                        {tdShowApiToken ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                      </button>
                    )}
                    {tdApiToken && (
                      <button
                        type="button"
                        onClick={() => handleCopyTdValue('token', tdApiToken)}
                        className="inline-flex items-center gap-1 rounded border border-white/20 bg-white/10 px-1.5 py-0.5 text-[10px] font-semibold text-white/85 hover:bg-white/20"
                      >
                        <Copy className="h-3 w-3" />
                        <span>{copiedTdField === 'token' ? 'ተቀድቷል' : 'ቅዳ'}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={rotatingTdToken}
                      onClick={handleRotateTeleDriveToken}
                      className="inline-flex items-center gap-1 rounded border border-amber-400/35 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-100 hover:bg-amber-500/25 disabled:opacity-50"
                      title="አዲስ Bearer Token በራስ-ሰር ፍጠር"
                    >
                      <RefreshCw className={`h-3 w-3 ${rotatingTdToken ? 'animate-spin' : ''}`} />
                      <span>ፍጠር</span>
                    </button>
                  </div>
                </div>
                <input
                  type={tdShowApiToken ? 'text' : 'password'}
                  autoComplete="off"
                  value={tdApiToken}
                  onChange={(e) => setTdApiToken(e.target.value)}
                  placeholder={
                    tdConfig?.apiTokenConfigured
                      ? `በራስ-ሰር ተቀምጧል (${tdConfig.apiTokenMask}) — ባዶ ከተዉት ይቀጥላል`
                      : 'OTP ሲያረጋግጡ በራስ-ሰር ይሞላል'
                  }
                  className="glass-input w-full px-3.5 py-2 text-xs font-mono"
                />
              </div>
              <div className="space-y-1.5">
                <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-white/85">
                  <MessageCircle className="h-3.5 w-3.5 text-sky-300" />
                  <span>Private Telegram Channel ID</span>
                </label>
                <input
                  type="text"
                  value={tdChannelId}
                  onChange={(e) => setTdChannelId(e.target.value)}
                  placeholder="በራስ-ሰር ይፈጠራል ወይም -100..."
                  className="glass-input w-full px-3.5 py-2 text-xs font-mono"
                />
              </div>
              <div className="space-y-1.5">
                <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-white/85">
                  <KeyRound className="h-3.5 w-3.5 text-emerald-300" />
                  <span>TeleDrive Bot Token (አማራጭ)</span>
                </label>
                <input
                  type="password"
                  autoComplete="off"
                  value={tdBotToken}
                  onChange={(e) => setTdBotToken(e.target.value)}
                  placeholder={
                    tdConfig?.botTokenConfigured
                      ? `ተቀምጧል (${tdConfig.botTokenMask}) — ባዶ ከተዉት ይቀጥላል`
                      : 'MTProto ከተገናኘ አያስፈልግም'
                  }
                  className="glass-input w-full px-3.5 py-2 text-xs font-mono"
                />
              </div>
            </div>

            {tdTestResult && (
              <div
                className={`rounded-lg border px-3 py-2 text-xs ${
                  tdTestResult.ok
                    ? 'border-emerald-400/35 bg-emerald-950/60 text-emerald-100'
                    : 'border-rose-400/35 bg-rose-950/60 text-rose-100'
                }`}
              >
                {tdTestResult.message}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                disabled={testingTd || savingTdConfig}
                onClick={handleTestTeleDrive}
                className="glass-btn-secondary"
              >
                <Activity className="h-3.5 w-3.5" />
                <span>{testingTd ? 'በመሞከር ላይ...' : 'TeleDrive ግንኙነት ሞክር'}</span>
              </button>
              <button
                type="submit"
                disabled={savingTdConfig || testingTd}
                className="glass-btn-primary"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>{savingTdConfig ? 'በማስቀመጥ ላይ...' : 'TeleDrive አስቀምጥ'}</span>
              </button>
              {tdConfig?.configured && (
                <button
                  type="button"
                  disabled={savingTdConfig}
                  onClick={handleClearTeleDriveConfig}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-rose-400/35 bg-rose-500/15 px-3 py-2 text-xs font-semibold text-rose-100 hover:bg-rose-500/25 disabled:opacity-50"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>አጥፋ</span>
                </button>
              )}
            </div>
          </form>

        </div>
      )}

      {/* MULTI-TIDB CLOUD SHARDS & MULTI-GOOGLE-DRIVE POOL MANAGER */}
      {(section === 'settings' || section === 'diagnostics') && isSupremeHead && (
        <div className="space-y-6">
          {/* 1. Unlimited TiDB Cloud Multi-Shard Pool */}
          <div className="glass-card rounded-2xl p-6 space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-white/15 pb-3">
              <div>
                <h3 className="inline-flex items-center gap-2 text-base font-bold text-white">
                  <Database className="h-4 w-4 text-sky-300" />
                  <span>TiDB Cloud Multi-Shard Pool (Unlimited · N × 5 GiB Starter Shards)</span>
                </h3>
                <p className="mt-1 text-xs text-white/70">
                  እያንዳንዱ TiDB Starter Soft Cap ሲሞላ በራስ-ሰር ወደ ቀጣዩ Shard ይሸጋገራል — ምንም ገደብ የሌለው (Unlimited) ዳታቤዝ እዚህ ያክሉ።
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={rebalancingShards}
                  onClick={handleRebalanceTiDbShards}
                  className="glass-btn-secondary px-3 py-1.5 text-xs"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${rebalancingShards ? 'animate-spin' : ''}`} />
                  <span>{rebalancingShards ? 'በማደስ ላይ...' : 'Refresh & Rebalance'}</span>
                </button>
                <button
                  type="button"
                  onClick={openNewShardForm}
                  className="glass-btn-primary px-3 py-1.5 text-xs"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>አዲስ TiDB Shard ጨምር</span>
                </button>
              </div>
            </div>

            {infra && (
              <div className="rounded-xl border border-white/15 bg-white/5 p-4 space-y-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-white">
                    ንቁ Shards: <span className="font-mono text-sky-200">{infra.pool.tidb.activeCount} / {infra.pool.tidb.configuredCount}</span>{' '}
                    (Unlimited) · ጠቅላላ አቅም:{' '}
                    <span className="font-mono text-emerald-200">{formatBytes(infra.pool.tidb.physicalCapacityBytes)}</span>
                  </span>
                  <span className="font-mono text-white/80">
                    Active Write Target:{' '}
                    <strong className="text-amber-200">
                      {infra.pool.tidb.activeWriteShardId || 'KV Fallback (No TiDB)'}
                    </strong>
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-white/15">
                  <div
                    className="h-full rounded-full bg-sky-400 transition-all"
                    style={{
                      width: `${
                        infra.pool.tidb.softCapTotalBytes > 0
                          ? Math.min(100, Math.round((infra.pool.tidb.totalUsedBytes / infra.pool.tidb.softCapTotalBytes) * 100))
                          : 0
                      }%`,
                    }}
                  />
                </div>
                <div className="flex flex-wrap justify-between gap-2 font-mono text-[11px] text-white/65 tabular-nums">
                  <span>
                    ጥቅም ላይ የዋለ: {formatBytes(infra.pool.tidb.totalUsedBytes)} / {formatBytes(infra.pool.tidb.softCapTotalBytes)} (Soft Cap)
                  </span>
                  <span>የተዋቀሩ Shards: {infra.pool.tidb.configuredCount}</span>
                </div>
              </div>
            )}

            {showShardForm && (
              <form onSubmit={handleSaveTiDbShard} className="rounded-xl border border-sky-400/30 bg-sky-950/25 p-4 space-y-4">
                <div className="flex items-center justify-between border-b border-white/10 pb-2">
                  <h4 className="text-xs font-bold text-white">
                    {editingShardId ? `TiDB Shard ማስተካከያ (${editingShardId})` : 'አዲስ TiDB Cloud Starter Shard መመዝገቢያ (Unlimited)'}
                  </h4>
                  <button
                    type="button"
                    onClick={() => setShowShardForm(false)}
                    className="text-white/60 hover:text-white"
                    aria-label="ዝጋ"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                {/* Connection String Helper */}
                <div className="space-y-1">
                  <label className="text-[11px] font-semibold text-amber-200">
                    Connection String (አማራጭ — mysql://user:pass@host:4000/db ከለጠፉ ከታች ያሉትን በራስ-ሰር ይሞላል)
                  </label>
                  <input
                    type="text"
                    value={shardConnectionUrlInput}
                    onChange={(e) => handleShardConnectionUrlChange(e.target.value)}
                    placeholder="mysql://3xxxx.root:password@gateway01.us-west-2.prod.aws.tidbcloud.com:4000/senbet_db"
                    className="glass-input w-full px-3 py-2 text-xs font-mono"
                  />
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-white/80">Shard ID</label>
                    <input
                      type="text"
                      required
                      disabled={Boolean(editingShardId)}
                      value={shardIdInput}
                      onChange={(e) => setShardIdInput(e.target.value.toLowerCase())}
                      placeholder="org01_s1 ወይም shard_06"
                      className="glass-input w-full px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-white/80">ቅድሚያ ቁጥር (Index)</label>
                    <input
                      type="number"
                      min={1}
                      value={shardIndexInput}
                      onChange={(e) => setShardIndexInput(Math.max(1, Number(e.target.value) || 1))}
                      className="glass-input w-full px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-white/80">መለያ ስም (Label)</label>
                    <input
                      type="text"
                      value={shardLabelInput}
                      onChange={(e) => setShardLabelInput(e.target.value)}
                      placeholder="TiDB Shard #6"
                      className="glass-input w-full px-3 py-2 text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-white/80">ሁኔታ (Status)</label>
                    <button
                      type="button"
                      onClick={() => setShardEnabled((v) => !v)}
                      className={`glass-input flex w-full items-center justify-between px-3 py-2 text-xs font-bold ${
                        shardEnabled ? 'text-emerald-200' : 'text-white/60'
                      }`}
                    >
                      <span>{shardEnabled ? 'ENABLED' : 'DISABLED'}</span>
                      <Power className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                  <div className="space-y-1 md:col-span-2">
                    <label className="text-[11px] font-semibold text-white/80">TiDB Hostname</label>
                    <input
                      type="text"
                      required={!shardConnectionUrlInput.trim()}
                      value={shardHost}
                      onChange={(e) => setShardHost(e.target.value)}
                      placeholder="gateway01.us-west-2.prod.aws.tidbcloud.com"
                      className="glass-input w-full px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-white/80">Port / Soft Cap (GiB)</label>
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="number"
                        value={shardPortInput}
                        onChange={(e) => setShardPortInput(Number(e.target.value) || 4000)}
                        placeholder="4000"
                        className="glass-input w-full px-2.5 py-2 text-xs font-mono"
                      />
                      <input
                        type="number"
                        step="0.1"
                        min={0.5}
                        value={shardMaxGbInput}
                        onChange={(e) => setShardMaxGbInput(Number(e.target.value) || 4.5)}
                        placeholder="4.5"
                        title="Soft Cap (GiB)"
                        className="glass-input w-full px-2.5 py-2 text-xs font-mono"
                      />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-white/80">Database Name</label>
                    <input
                      type="text"
                      required={!shardConnectionUrlInput.trim()}
                      value={shardDatabase}
                      onChange={(e) => setShardDatabase(e.target.value)}
                      placeholder="senbet_db"
                      className="glass-input w-full px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-white/80">Username</label>
                    <input
                      type="text"
                      required={!shardConnectionUrlInput.trim()}
                      value={shardUsername}
                      onChange={(e) => setShardUsername(e.target.value)}
                      placeholder="3xxxxxxxxxx.root"
                      className="glass-input w-full px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-white/80">Password</label>
                    <input
                      type="password"
                      autoComplete="off"
                      required={!editingShardId && !shardConnectionUrlInput.trim()}
                      value={shardPassword}
                      onChange={(e) => setShardPassword(e.target.value)}
                      placeholder={
                        editingShardId && shardPasswordMask
                          ? `ተቀምጧል (${shardPasswordMask}) — ባዶ ከተዉት ይቀጥላል`
                          : 'TiDB Cloud Password'
                      }
                      className="glass-input w-full px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div className="space-y-1 md:col-span-3">
                    <label className="text-[11px] font-semibold text-white/80">Org Email ወይም ማስታወሻ (Optional Note)</label>
                    <input
                      type="text"
                      value={shardOrgEmailInput}
                      onChange={(e) => setShardOrgEmailInput(e.target.value)}
                      placeholder="ምሳሌ፡ org-backup@gmail.com ወይም Media Archive Shard"
                      className="glass-input w-full px-3 py-2 text-xs"
                    />
                  </div>
                </div>

                {shardTestResult && (
                  <div
                    className={`rounded-lg border px-3 py-2 text-xs ${
                      shardTestResult.ok
                        ? 'border-emerald-400/35 bg-emerald-950/60 text-emerald-100'
                        : 'border-rose-400/35 bg-rose-950/60 text-rose-100'
                    }`}
                  >
                    {shardTestResult.message}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={testingShard || savingShard}
                    onClick={handleTestTiDbShard}
                    className="glass-btn-secondary px-3 py-2 text-xs"
                  >
                    <Activity className="h-3.5 w-3.5" />
                    <span>{testingShard ? 'በመሞከር ላይ...' : 'ግንኙነት ሞክር (Test Connection)'}</span>
                  </button>
                  <button
                    type="submit"
                    disabled={savingShard || testingShard}
                    className="glass-btn-primary px-3 py-2 text-xs"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>{savingShard ? 'Schema በማዘጋጀት ላይ...' : 'አስቀምጥ እና Schema አዘጋጅ'}</span>
                  </button>
                </div>
              </form>
            )}

            {!infra || infra.shards.length === 0 ? (
              <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4 text-xs text-white/70">
                ምንም TiDB Shard አልተዋቀረም — ድረ-ገጹ አሁን በCloudflare KV fallback ሁኔታ ያለ ችግር ይሰራል። ከላይ <strong className="text-white">+ አዲስ TiDB Shard ጨምር</strong> የሚለውን በመጫን ያለ ገደብ Shards መጨመር ይችላሉ።
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {infra.shards.map((s, idx) => {
                  const pct = s.maxBytes > 0 ? Math.min(100, Math.round((s.usedBytes / s.maxBytes) * 100)) : 0;
                  const barColor = pct >= 90 || s.status === 'FULL' ? 'bg-rose-400' : pct >= 75 ? 'bg-amber-400' : 'bg-emerald-400';
                  const isBusy = busyShardId === s.shardId;
                  return (
                    <div key={s.shardId} className="rounded-xl border border-white/15 bg-white/[0.04] p-4 space-y-2.5 text-xs">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[10px] text-sky-200">
                              #{s.shardIndex || idx + 1}
                            </span>
                            <span className="font-mono text-sm font-bold text-white">{s.shardId}</span>
                            {s.label && s.label !== s.shardId && (
                              <span className="truncate text-white/80 font-semibold">{s.label}</span>
                            )}
                            <span className="rounded border border-white/15 bg-white/5 px-1.5 py-0.5 text-[10px] font-mono text-white/75">
                              {s.source === 'env' ? 'ENV' : 'ADMIN'}
                            </span>
                            {infra.pool.tidb.activeWriteShardId === s.shardId && (
                              <span className="rounded border border-emerald-400/35 bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-bold text-emerald-200">
                                WRITE TARGET
                              </span>
                            )}
                          </div>
                          <p className="mt-0.5 truncate font-mono text-[11px] text-white/60">
                            {s.database} · {s.host || 'configured'}
                            {s.orgEmailOrNote ? ` · ${s.orgEmailOrNote}` : ''}
                          </p>
                        </div>
                        <span className={`font-mono font-bold ${healthStatusColor(s.status)}`}>{s.status}</span>
                      </div>

                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/15">
                        <div className={`h-full rounded-full ${barColor}`} style={{ width: `${pct}%` }} />
                      </div>

                      <div className="flex items-center justify-between font-mono text-[11px] text-white/75 tabular-nums">
                        <span>{formatBytes(s.usedBytes)} / {formatBytes(s.maxBytes)} ({pct}%)</span>
                        <span>{s.latencyMs} ms</span>
                      </div>

                      {s.error && <p className="text-[11px] text-rose-200">{s.error}</p>}

                      <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-white/10">
                        <button
                          type="button"
                          disabled={reorderingShards || idx === 0}
                          onClick={() => handleMoveTiDbShard(s.shardId, -1)}
                          title="ቅድሚያ ወደ ላይ"
                          className="inline-flex items-center rounded-lg border border-white/15 bg-white/5 p-1 text-white/80 hover:bg-white/10 disabled:opacity-35"
                        >
                          <ArrowUp className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          disabled={reorderingShards || idx === infra.shards.length - 1}
                          onClick={() => handleMoveTiDbShard(s.shardId, 1)}
                          title="ቅድሚያ ወደ ታች"
                          className="inline-flex items-center rounded-lg border border-white/15 bg-white/5 p-1 text-white/80 hover:bg-white/10 disabled:opacity-35"
                        >
                          <ArrowDown className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => openEditShardForm(s)}
                          className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-white/5 px-2.5 py-1 text-[11px] font-semibold text-white/85 hover:bg-white/10"
                        >
                          <Pencil className="h-3 w-3" />
                          <span>አስተካክል</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleToggleTiDbShard(s)}
                          className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-white/5 px-2.5 py-1 text-[11px] font-semibold text-white/85 hover:bg-white/10 disabled:opacity-50"
                        >
                          <Power className="h-3 w-3" />
                          <span>{s.enabled === false ? 'አንቃ' : 'አግድ'}</span>
                        </button>
                        {confirmDeleteShardId === s.shardId ? (
                          <div className="inline-flex items-center gap-1 ml-auto">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleDeleteTiDbShard(s.shardId)}
                              className="rounded-lg border border-rose-400/50 bg-rose-500/25 px-2.5 py-1 text-[11px] font-bold text-rose-100 hover:bg-rose-500/40"
                            >
                              {isBusy ? '...' : 'አረጋግጥ'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteShardId(null)}
                              className="rounded-lg border border-white/15 bg-white/5 px-2 py-1 text-[11px] text-white/75"
                            >
                              ተው
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteShardId(s.shardId)}
                            className="ml-auto inline-flex items-center gap-1 rounded-lg border border-rose-400/30 bg-rose-500/10 px-2.5 py-1 text-[11px] font-semibold text-rose-200 hover:bg-rose-500/20 disabled:opacity-50"
                          >
                            <Trash2 className="h-3 w-3" />
                            <span>አጥፋ</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 2. Unlimited Google Drive Multi-Account Pool (D1, D2, D3, ... Dn) */}
          <div className="glass-card rounded-2xl p-6 space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-white/15 pb-3">
              <div>
                <h3 className="inline-flex items-center gap-2 text-base font-bold text-white">
                  <HardDrive className="h-4 w-4 text-amber-300" />
                  <span>Google Drive Pool Manager (Unlimited D1..Dn · 15 GB / Account)</span>
                </h3>
                <p className="mt-1 text-xs text-white/70">
                  ከማንኛውም Google አካውንት ያለ ገደብ Drive (Code.gs) አካውንቶችን ያክሉ፤ ስርዓቱ Smart First-Fit እና የ15 ደቂቃ Reservation Lock ይጠቀማል።
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowGasTemplateModal(true)}
                  className="glass-btn-secondary px-3 py-1.5 text-xs"
                >
                  <FileCode2 className="h-3.5 w-3.5" />
                  <span>Code.gs Setup Guide</span>
                </button>
                <button
                  type="button"
                  disabled={probingDrives}
                  onClick={handleProbeDrives}
                  className="glass-btn-secondary px-3 py-1.5 text-xs"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${probingDrives ? 'animate-spin' : ''}`} />
                  <span>{probingDrives ? 'በመመርመር ላይ...' : 'ኮታዎችን አድስ (Probe)'}</span>
                </button>
                <button
                  type="button"
                  onClick={openNewDriveForm}
                  className="glass-btn-primary px-3 py-1.5 text-xs"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>አዲስ Drive አካውንት ጨምር</span>
                </button>
              </div>
            </div>

            {infra && (
              <div className="rounded-xl border border-white/15 bg-white/5 p-4 space-y-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-white">
                    ንቁ Drives: <span className="font-mono text-amber-200">{infra.pool.drive.activeCount}</span> · ጠቅላላ ነጻ ቦታ:{' '}
                    <span className="font-mono text-emerald-200">{formatBytes(infra.pool.drive.totalAvailableBytes)}</span> /{' '}
                    <span className="font-mono">{formatBytes(infra.pool.drive.totalLimitBytes)}</span>
                  </span>
                  <span className="font-mono text-white/80">
                    Active Write Drive: <strong className="text-amber-200">{infra.pool.drive.activeWriteDriveId || 'None'}</strong> · MailApp:{' '}
                    <strong className="text-sky-200">{infra.pool.drive.totalMailRemainingQuota}/ቀን</strong>
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-white/15">
                  <div
                    className="h-full rounded-full bg-amber-300 transition-all"
                    style={{
                      width: `${
                        infra.pool.drive.totalLimitBytes > 0
                          ? Math.min(100, Math.round((infra.pool.drive.totalUsageBytes / infra.pool.drive.totalLimitBytes) * 100))
                          : 0
                      }%`,
                    }}
                  />
                </div>
              </div>
            )}

            {showDriveForm && (
              <form onSubmit={handleSaveDriveAccount} className="rounded-xl border border-amber-400/30 bg-amber-950/20 p-4 space-y-4">
                <div className="flex items-center justify-between border-b border-white/10 pb-2">
                  <h4 className="text-xs font-bold text-white">
                    {editingDriveId ? `Google Drive ማስተካከያ (${editingDriveId})` : 'አዲስ Google Drive (Code.gs) አካውንት መጨመሪያ'}
                  </h4>
                  <button
                    type="button"
                    onClick={() => setShowDriveForm(false)}
                    className="text-white/60 hover:text-white"
                    aria-label="ዝጋ"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-white/80">Drive Slot (D1..Dn)</label>
                    <input
                      type="text"
                      required
                      disabled={Boolean(editingDriveId)}
                      value={driveIdInput}
                      onChange={(e) => setDriveIdInput(e.target.value.toUpperCase())}
                      placeholder="D5"
                      className="glass-input w-full px-3 py-2 text-xs font-mono uppercase"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-white/80">ቅድሚያ ቁጥር (Index)</label>
                    <input
                      type="number"
                      min={1}
                      value={driveAccountIndexInput}
                      onChange={(e) => setDriveAccountIndexInput(Math.max(1, Number(e.target.value) || 1))}
                      className="glass-input w-full px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-white/80">መለያ ስም (Label)</label>
                    <input
                      type="text"
                      value={driveLabelInput}
                      onChange={(e) => setDriveLabelInput(e.target.value)}
                      placeholder="Dept Media Drive"
                      className="glass-input w-full px-3 py-2 text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-white/80">ሁኔታ (Status)</label>
                    <button
                      type="button"
                      onClick={() => setDriveEnabled((v) => !v)}
                      className={`glass-input flex w-full items-center justify-between px-3 py-2 text-xs font-bold ${
                        driveEnabled ? 'text-emerald-200' : 'text-white/60'
                      }`}
                    >
                      <span>{driveEnabled ? 'ENABLED' : 'DISABLED'}</span>
                      <Power className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div className="space-y-1 md:col-span-2">
                    <label className="text-[11px] font-semibold text-white/80">Google Apps Script Web App URL (Code.gs)</label>
                    <input
                      type="url"
                      required
                      value={driveScriptUrlInput}
                      onChange={(e) => setDriveScriptUrlInput(e.target.value)}
                      placeholder="https://script.google.com/macros/s/AKfycb.../exec"
                      className="glass-input w-full px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-white/80">የባለቤት Google ኢሜይል (Optional Owner Email)</label>
                    <input
                      type="email"
                      value={driveOwnerEmailInput}
                      onChange={(e) => setDriveOwnerEmailInput(e.target.value)}
                      placeholder="media.drive@gmail.com"
                      className="glass-input w-full px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-white/80">Drive Folder ID (አማራጭ)</label>
                    <input
                      type="text"
                      value={driveFolderIdInput}
                      onChange={(e) => setDriveFolderIdInput(e.target.value)}
                      placeholder="ባዶ ከሆነ ዋናውን Folder ID ይጠቀማል"
                      className="glass-input w-full px-3 py-2 text-xs font-mono"
                    />
                  </div>
                  <div className="space-y-1 md:col-span-2">
                    <label className="text-[11px] font-semibold text-white/80">Per-Drive HMAC / Secret Token (አማራጭ)</label>
                    <input
                      type="password"
                      autoComplete="off"
                      value={driveHmacSecretInput}
                      onChange={(e) => setDriveHmacSecretInput(e.target.value)}
                      placeholder={
                        editingDriveId && driveHmacSecretMask
                          ? `ተቀምጧል (${driveHmacSecretMask}) — ባዶ ከተዉት ይቀጥላል`
                          : 'ባዶ ከሆነ ዋናውን HMAC Secret ይጠቀማል'
                      }
                      className="glass-input w-full px-3 py-2 text-xs font-mono"
                    />
                  </div>
                </div>

                {driveTestResult && (
                  <div
                    className={`rounded-lg border px-3 py-2 text-xs ${
                      driveTestResult.ok
                        ? 'border-emerald-400/35 bg-emerald-950/60 text-emerald-100'
                        : 'border-rose-400/35 bg-rose-950/60 text-rose-100'
                    }`}
                  >
                    {driveTestResult.message}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={testingDrive || savingDrive}
                    onClick={handleTestDriveAccount}
                    className="glass-btn-secondary px-3 py-2 text-xs"
                  >
                    <Activity className="h-3.5 w-3.5" />
                    <span>{testingDrive ? 'በመሞከር ላይ...' : 'ኮታ ሞክር (Test Quota)'}</span>
                  </button>
                  <button
                    type="submit"
                    disabled={savingDrive || testingDrive}
                    className="glass-btn-primary px-3 py-2 text-xs"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>{savingDrive ? 'በማስቀመጥ ላይ...' : 'አስቀምጥ (Save Drive)'}</span>
                  </button>
                </div>
              </form>
            )}

            {!infra || infra.drives.length === 0 ? (
              <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4 text-xs text-white/70">
                ምንም Google Drive አካውንት አልተዋቀረም — <strong className="text-white">+ አዲስ Drive አካውንት ጨምር</strong> የሚለውን በመጫን D1, D2, D3, D4, D5... መጨመር ይችላሉ።
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {infra.drives.map((d, idx) => {
                  const pct = d.limitBytes > 0 ? Math.min(100, Math.round((d.usageBytes / d.limitBytes) * 100)) : 0;
                  const isBusy = busyDriveId === d.driveId;
                  return (
                    <div key={d.driveId} className="rounded-xl border border-white/15 bg-white/[0.04] p-4 space-y-2.5 text-xs">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-200">
                              #{d.accountIndex || idx + 1}
                            </span>
                            <span className="font-mono text-sm font-bold text-white">{d.driveId}</span>
                            <span className="font-semibold text-white/85 truncate">{d.label}</span>
                            <span className="rounded border border-white/15 bg-white/5 px-1.5 py-0.5 text-[10px] font-mono text-white/75">
                              {d.source === 'env' ? 'ENV' : 'ADMIN'}
                            </span>
                            {infra.pool.drive.activeWriteDriveId === d.driveId && (
                              <span className="rounded border border-amber-400/35 bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-200">
                                ACTIVE TARGET
                              </span>
                            )}
                          </div>
                          {(d.ownerEmail || d.folderId) && (
                            <p className="mt-0.5 truncate font-mono text-[11px] text-white/55">
                              {d.ownerEmail ? `${d.ownerEmail} ` : ''}
                              {d.folderId ? `· Folder: ${d.folderId}` : ''}
                            </p>
                          )}
                        </div>
                        <span className={`font-mono font-bold ${healthStatusColor(d.status)}`}>{d.status}</span>
                      </div>

                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/15">
                        <div className="h-full rounded-full bg-amber-300" style={{ width: `${pct}%` }} />
                      </div>

                      <div className="flex flex-wrap justify-between gap-2 font-mono text-[11px] text-white/75 tabular-nums">
                        <span>ቀሪ: {formatBytes(d.availableBytes)} / {formatBytes(d.limitBytes)}</span>
                        <span>MailApp: {d.mailRemainingQuota}/ቀን</span>
                      </div>

                      {Number(d.pendingReservedBytes || 0) > 0 && (
                        <p className="font-mono text-[11px] text-sky-200">
                          15-min Reservation Lock: {formatBytes(Number(d.pendingReservedBytes || 0))}
                        </p>
                      )}
                      {d.error && <p className="text-[11px] text-rose-200">{d.error}</p>}

                      <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-white/10">
                        <button
                          type="button"
                          disabled={reorderingDrives || idx === 0}
                          onClick={() => handleMoveDriveAccount(d.driveId, -1)}
                          title="ቅድሚያ ወደ ላይ"
                          className="inline-flex items-center rounded-lg border border-white/15 bg-white/5 p-1 text-white/80 hover:bg-white/10 disabled:opacity-35"
                        >
                          <ArrowUp className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          disabled={reorderingDrives || idx === infra.drives.length - 1}
                          onClick={() => handleMoveDriveAccount(d.driveId, 1)}
                          title="ቅድሚያ ወደ ታች"
                          className="inline-flex items-center rounded-lg border border-white/15 bg-white/5 p-1 text-white/80 hover:bg-white/10 disabled:opacity-35"
                        >
                          <ArrowDown className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => openEditDriveForm(d)}
                          className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-white/5 px-2.5 py-1 text-[11px] font-semibold text-white/85 hover:bg-white/10"
                        >
                          <Pencil className="h-3 w-3" />
                          <span>አስተካክል</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleToggleDriveAccount(d)}
                          className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-white/5 px-2.5 py-1 text-[11px] font-semibold text-white/85 hover:bg-white/10 disabled:opacity-50"
                        >
                          <Power className="h-3 w-3" />
                          <span>{d.enabled === false ? 'አንቃ' : 'አግድ'}</span>
                        </button>
                        {confirmDeleteDriveId === d.driveId ? (
                          <div className="inline-flex items-center gap-1 ml-auto">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleDeleteDriveAccount(d.driveId)}
                              className="rounded-lg border border-rose-400/50 bg-rose-500/25 px-2.5 py-1 text-[11px] font-bold text-rose-100 hover:bg-rose-500/40"
                            >
                              {isBusy ? '...' : 'አረጋግጥ'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteDriveId(null)}
                              className="rounded-lg border border-white/15 bg-white/5 px-2 py-1 text-[11px] text-white/75"
                            >
                              ተው
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteDriveId(d.driveId)}
                            className="ml-auto inline-flex items-center gap-1 rounded-lg border border-rose-400/30 bg-rose-500/10 px-2.5 py-1 text-[11px] font-semibold text-rose-200 hover:bg-rose-500/20 disabled:opacity-50"
                          >
                            <Trash2 className="h-3 w-3" />
                            <span>አጥፋ</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SECTION 3: HEAD-ONLY DIAGNOSTICS & FAULT LOCALIZATION */}
      {section === 'diagnostics' && isSupremeHead && (
        <div className="space-y-6">
          <div className="glass-card flex flex-wrap items-center justify-between gap-4 rounded-2xl p-5">
            <div>
              <h3 className="text-base font-bold text-white">የስርዓት ብልሽት መመርመሪያ (Fault Localization & Probes)</h3>
              <p className="mt-0.5 text-xs text-white/70">
                {diagnostics?.pool?.tidb?.activeCount ?? diagnostics?.shards?.length ?? 0} የTiDB Shards፣{' '}
                {diagnostics?.pool?.drive?.activeCount ?? diagnostics?.drives?.length ?? 0} የGoogle Drive አካውንቶች፣ Telegram Vault እና Email OTP በአንድ ቁልፍ ይመርምሩ
              </p>
            </div>
            <button
              type="button"
              disabled={probing}
              onClick={handleRunHealthProbe}
              className="glass-btn-primary"
            >
              <Activity className="h-3.5 w-3.5" />
              <span>{probing ? 'በመመርመር ላይ...' : 'አሁን መርምር (Run Health Probe)'}</span>
            </button>
          </div>

          {diagnostics && (
            <>
              {/* Telegram + TeleCloud + TeleDrive + Resend Summary */}
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
                <div className="glass-card rounded-2xl p-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-2 text-xs font-bold text-white">
                      <MessageCircle className="h-4 w-4 text-sky-300" /> Telegram Bot Vault
                    </span>
                    <span
                      className={`text-xs font-bold ${
                        diagnostics.telegram.ok
                          ? 'text-emerald-300'
                          : diagnostics.telegram.configured
                          ? 'text-amber-300'
                          : 'text-rose-300'
                      }`}
                    >
                      {diagnostics.telegram.ok
                        ? `ACTIVE (@${diagnostics.telegram.botUsername || 'bot'})`
                        : diagnostics.telegram.configured
                        ? 'CONFIGURED (Probe ያድርጉ)'
                        : 'NOT CONFIGURED'}
                    </span>
                  </div>
                  {(diagnostics.telegram.backedUpCount !== undefined || diagnostics.telegram.pendingCount !== undefined) && (
                    <p className="text-[11px] text-white/70">
                      Backed up: {diagnostics.telegram.backedUpCount ?? 0} · Pending: {diagnostics.telegram.pendingCount ?? 0}
                    </p>
                  )}
                  {diagnostics.telegram.error && (
                    <p className="text-[11px] text-rose-200">{diagnostics.telegram.error}</p>
                  )}
                </div>

                <div className="glass-card rounded-2xl p-4 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-2 text-xs font-bold text-white">
                      <Cloud className="h-4 w-4 text-emerald-300" /> Ethio telecom TeleCloud
                    </span>
                    <span
                      className={`text-xs font-bold ${
                        diagnostics.telecloud?.ok
                          ? 'text-emerald-300'
                          : diagnostics.telecloud?.configured
                          ? 'text-amber-300'
                          : 'text-white/55'
                      }`}
                    >
                      {diagnostics.telecloud?.ok
                        ? `ACTIVE (${diagnostics.telecloud.latencyMs ?? 0} ms)`
                        : diagnostics.telecloud?.configured
                        ? diagnostics.telecloud?.enabled
                          ? 'CONFIGURED (Probe ያድርጉ)'
                          : 'PAUSED'
                        : 'NOT CONFIGURED'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[11px] text-white/70">
                    <span>
                      Backed up: {diagnostics.telecloud?.backedUpCount ?? 0}
                      {diagnostics.telecloud?.bucketName ? ` · ${diagnostics.telecloud.bucketName}` : ''}
                    </span>
                    <button
                      type="button"
                      disabled={testingTc}
                      onClick={handleTestTeleCloud}
                      className="text-[11px] font-semibold text-emerald-200 underline hover:text-emerald-100 disabled:opacity-50"
                    >
                      {testingTc ? '...' : 'ግንኙነት ሞክር'}
                    </button>
                  </div>
                  {diagnostics.telecloud?.error && (
                    <p className="text-[11px] text-rose-200">{diagnostics.telecloud.error}</p>
                  )}
                </div>

                <div className="glass-card rounded-2xl p-4 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-2 text-xs font-bold text-white">
                      <HardDrive className="h-4 w-4 text-indigo-300" /> TeleDrive Permanent
                    </span>
                    <span
                      className={`text-xs font-bold ${
                        diagnostics.teledrive?.ok
                          ? 'text-emerald-300'
                          : diagnostics.teledrive?.configured
                          ? 'text-amber-300'
                          : 'text-white/55'
                      }`}
                    >
                      {diagnostics.teledrive?.ok
                        ? `ACTIVE (${diagnostics.teledrive.latencyMs ?? 0} ms)`
                        : diagnostics.teledrive?.configured
                        ? diagnostics.teledrive?.enabled
                          ? 'CONFIGURED (Probe ያድርጉ)'
                          : 'PAUSED'
                        : 'NOT CONFIGURED'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[11px] text-white/70">
                    <span>
                      Files: {diagnostics.teledrive?.backedUpCount ?? 0}
                      {diagnostics.teledrive?.edition ? ` · ${diagnostics.teledrive.edition}` : ''}
                    </span>
                    <button
                      type="button"
                      disabled={testingTd}
                      onClick={handleTestTeleDrive}
                      className="text-[11px] font-semibold text-indigo-200 underline hover:text-indigo-100 disabled:opacity-50"
                    >
                      {testingTd ? '...' : 'ግንኙነት ሞክር'}
                    </button>
                  </div>
                  {diagnostics.teledrive?.error && (
                    <p className="text-[11px] text-rose-200">{diagnostics.teledrive.error}</p>
                  )}
                </div>

                <div className="glass-card rounded-2xl p-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-2 text-xs font-bold text-white">
                      <Mail className="h-4 w-4 text-amber-300" /> Email OTP (Resend / MailApp)
                    </span>
                    <span
                      className={`text-xs font-bold ${
                        diagnostics.resendConfigured || diagnostics.gasOtpConfigured
                          ? 'text-emerald-300'
                          : 'text-amber-200'
                      }`}
                    >
                      {diagnostics.resendConfigured
                        ? 'RESEND + MAILAPP'
                        : diagnostics.gasOtpConfigured
                        ? 'GMAIL MAILAPP'
                        : 'NOT CONFIGURED'}
                    </span>
                  </div>
                  <p className="text-[11px] text-white/65">
                    መጨረሻ የተመረመረበት፡ {formatEthiopianDateTime(diagnostics.checkedAt, useEthiopian, { compact: true })}
                  </p>
                </div>
              </div>

              {/* Drive + Telegram + TeleCloud Backup Tracking Table */}
              {backupQueue && (
                <div className="glass-card overflow-hidden rounded-2xl">
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/15 px-5 py-3.5">
                    <div>
                      <h4 className="inline-flex items-center gap-2 text-sm font-bold text-white">
                        <FolderSync className="h-4 w-4 text-sky-300" />
                        <span>የፋይሎች Backup መከታተያ (Drive · Telegram · TeleCloud)</span>
                      </h4>
                      <p className="mt-0.5 text-[11px] text-white/65">
                        ጠቅላላ: {backupQueue.summary.totalFiles} · Drive ✓: {backupQueue.summary.driveBackedUpCount} · Telegram ✓: {backupQueue.summary.telegramBackedUpCount} · TeleCloud ✓: {backupQueue.summary.telecloudBackedUpCount ?? 0}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => refreshBackupStatus()}
                      className="glass-btn-secondary px-3 py-1.5 text-xs"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span>አድስ</span>
                    </button>
                  </div>
                  {backupQueue.items.length === 0 ? (
                    <div className="p-6 text-center text-xs text-white/65">ምንም የተመዘገበ ፋይል የለም።</div>
                  ) : (
                    <div className="overflow-x-auto max-h-80 overflow-y-auto">
                      <table className="w-full text-left text-xs">
                        <thead className="border-b border-white/15 bg-white/5 text-white/75">
                          <tr>
                            <th className="px-4 py-2.5">ፋይል</th>
                            <th className="px-4 py-2.5">Drive</th>
                            <th className="px-4 py-2.5">Telegram</th>
                            <th className="px-4 py-2.5">TeleCloud</th>
                            <th className="px-4 py-2.5 text-right">እርምጃዎች</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/10">
                          {backupQueue.items.slice(0, 60).map((item) => {
                            const rowKey = `${item.kind}:${item.id}`;
                            return (
                              <tr key={rowKey} className="hover:bg-white/[0.03]">
                                <td className="px-4 py-2.5">
                                  <div className="font-semibold text-white truncate max-w-[240px]">{item.title}</div>
                                  <div className="text-[11px] text-white/55 truncate max-w-[240px]">
                                    {item.fileName} · {item.kind}
                                  </div>
                                </td>
                                <td className="px-4 py-2.5 whitespace-nowrap">
                                  <span
                                    className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-semibold ${
                                      item.driveBackedUp
                                        ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-200'
                                        : 'border-white/15 bg-white/5 text-white/60'
                                    }`}
                                  >
                                    {item.driveBackedUp ? 'Drive ✓' : 'Pending'}
                                  </span>
                                </td>
                                <td className="px-4 py-2.5 whitespace-nowrap">
                                  <span
                                    className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-semibold ${
                                      item.telegramBackedUp
                                        ? 'border-sky-400/35 bg-sky-500/15 text-sky-200'
                                        : 'border-amber-400/35 bg-amber-500/15 text-amber-200'
                                    }`}
                                  >
                                    {item.telegramBackedUp ? 'Telegram ✓' : 'Pending'}
                                  </span>
                                </td>
                                <td className="px-4 py-2.5 whitespace-nowrap">
                                  <span
                                    className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-semibold ${
                                      item.telecloudBackedUp
                                        ? 'border-emerald-400/35 bg-emerald-500/20 text-emerald-200'
                                        : 'border-white/15 bg-white/5 text-white/50'
                                    }`}
                                  >
                                    {item.telecloudBackedUp ? 'TeleCloud ✓' : '—'}
                                  </span>
                                </td>
                                <td className="px-4 py-2.5 text-right whitespace-nowrap">
                                  {item.restoreUrl && (
                                    <button
                                      type="button"
                                      disabled={restoringKey === rowKey}
                                      onClick={() => handleRestoreFromTelegram(item)}
                                      className="inline-flex items-center gap-1 rounded-lg border border-sky-400/35 bg-sky-500/15 px-2.5 py-1 text-[11px] font-semibold text-sky-100 hover:bg-sky-500/25 disabled:opacity-50"
                                    >
                                      <RotateCcw className="h-3 w-3" />
                                      <span>{restoringKey === rowKey ? '...' : 'Restore from Telegram'}</span>
                                    </button>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {/* Google Drive Accounts (D1..Dn) */}
              <div className="glass-card rounded-2xl p-5 space-y-3">
                <div className="flex items-center gap-2 border-b border-white/15 pb-3">
                  <HardDrive className="h-4 w-4 text-amber-300" />
                  <h4 className="text-sm font-bold text-white">
                    Google Drive አካውንቶች ({formatBytes(diagnostics.pool?.drive?.totalLimitBytes ?? diagnostics.drives.reduce((n, d) => n + d.limitBytes, 0))} Pool · {diagnostics.pool?.drive?.activeCount ?? diagnostics.drives.length} Active)
                  </h4>
                </div>
                {diagnostics.drives.length === 0 ? (
                  <p className="text-xs text-white/65">ምንም Google Drive Apps Script URL አልተዋቀረም።</p>
                ) : (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                    {diagnostics.drives.map((d) => {
                      const pct = d.limitBytes > 0 ? Math.min(100, Math.round((d.usageBytes / d.limitBytes) * 100)) : 0;
                      return (
                        <div key={d.driveId} className="rounded-xl border border-white/15 bg-white/5 p-3.5 space-y-2 text-xs">
                          <div className="flex items-center justify-between">
                            <span className="font-bold text-white">{d.label}</span>
                            <span className={`font-mono font-bold ${healthStatusColor(d.status)}`}>{d.status}</span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/15">
                            <div className="h-full rounded-full bg-amber-300" style={{ width: `${pct}%` }} />
                          </div>
                          <div className="flex justify-between font-mono text-[11px] text-white/75 tabular-nums">
                            <span>ቀሪ: {formatBytes(d.availableBytes)}</span>
                            <span>MailApp: {d.mailRemainingQuota}/ቀን</span>
                          </div>
                          {d.error && <p className="text-[11px] text-rose-200">{d.error}</p>}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* TiDB Shards */}
              <div className="glass-card overflow-hidden rounded-2xl">
                <div className="flex items-center gap-2 border-b border-white/15 px-5 py-3.5">
                  <Database className="h-4 w-4 text-sky-300" />
                  <h4 className="text-sm font-bold text-white">
                    TiDB / Database Shards ({diagnostics.shards.length} Active)
                  </h4>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-white/15 bg-white/5 text-white/75">
                      <tr>
                        <th className="px-4 py-2.5">Shard ID</th>
                        <th className="px-4 py-2.5">Database</th>
                        <th className="px-4 py-2.5">Storage</th>
                        <th className="px-4 py-2.5 text-right">Latency</th>
                        <th className="px-4 py-2.5">ሁኔታ</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/10">
                      {diagnostics.shards.map((s) => (
                        <tr key={s.shardId}>
                          <td className="px-4 py-2.5 font-mono font-bold text-white">{s.shardId}</td>
                          <td className="px-4 py-2.5 font-mono text-white/75">{s.database}</td>
                          <td className="px-4 py-2.5 font-mono text-white/80 tabular-nums">
                            {formatBytes(s.usedBytes)} / {formatBytes(s.maxBytes)}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono text-white/80 tabular-nums">
                            {s.latencyMs} ms
                          </td>
                          <td className={`px-4 py-2.5 font-mono font-bold ${healthStatusColor(s.status)}`}>
                            {s.status}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Fault Localization Health Logs */}
              <div className="glass-card overflow-hidden rounded-2xl">
                <div className="flex items-center gap-2 border-b border-white/15 px-5 py-3.5">
                  <ShieldAlert className="h-4 w-4 text-rose-300" />
                  <h4 className="text-sm font-bold text-white">
                    የብልሽት መመርመሪያ መዝገቦች (Fault Localization Logs · {diagnostics.healthLogs.length})
                  </h4>
                </div>
                {diagnostics.healthLogs.length === 0 ? (
                  <div className="p-6 text-center text-xs text-emerald-200">
                    ምንም የስርዓት ብልሽት አልተመዘገበም (ሁሉም አገልግሎቶች በጤና ላይ ናቸው)።
                  </div>
                ) : (
                  <div className="overflow-x-auto max-h-80 overflow-y-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-white/15 bg-white/5 text-white/75">
                        <tr>
                          <th className="px-4 py-2.5">Trace ID</th>
                          <th className="px-4 py-2.5">ደረጃ (Stage)</th>
                          <th className="px-4 py-2.5">Target Node</th>
                          <th className="px-4 py-2.5">መልእክት</th>
                          <th className="px-4 py-2.5 text-right">Code</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/10">
                        {diagnostics.healthLogs.map((h) => (
                          <tr key={h.id}>
                            <td className="px-4 py-2.5 font-mono text-[11px] text-amber-200">{h.trace_id}</td>
                            <td className="px-4 py-2.5 font-mono text-[11px] text-white/80">{h.stage}</td>
                            <td className="px-4 py-2.5 font-mono text-[11px] text-white/80">{h.target_node}</td>
                            <td className="px-4 py-2.5 text-rose-200">{h.message}</td>
                            <td className="px-4 py-2.5 text-right font-mono tabular-nums text-white/70">
                              {h.status_code}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* SECTION 4: AUDIT LOGS */}
      {section === 'audit' && canViewAuditLogs && (
        <div className="glass-card overflow-hidden rounded-2xl">
          <div className="border-b border-white/15 px-5 py-3.5">
            <h3 className="text-sm font-bold text-white">የስርዓት ኦዲት መዝገቦች (Audit Trail)</h3>
          </div>
          {auditLogs.length === 0 ? (
            <div className="p-8 text-center text-xs text-white/65">ምንም የኦዲት መዝገብ የለም።</div>
          ) : (
            <div className="overflow-x-auto max-h-[500px] overflow-y-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-white/15 bg-white/5 text-white/75">
                  <tr>
                    <th className="px-4 py-2.5">ጊዜ</th>
                    <th className="px-4 py-2.5">ፈጻሚ</th>
                    <th className="px-4 py-2.5">ድርጊት</th>
                    <th className="px-4 py-2.5">ዝርዝር</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/10">
                  {auditLogs.map((log) => (
                    <tr key={log.id} className="hover:bg-white/[0.03]">
                      <td className="px-4 py-2.5 font-mono text-[11px] text-white/75 whitespace-nowrap tabular-nums">
                        {formatEthiopianDateTime(log.created_at, true, { compact: true })}
                      </td>
                      <td className="px-4 py-2.5 text-white">
                        {log.actor_name} <span className="text-white/50">({log.actor_role})</span>
                      </td>
                      <td className="px-4 py-2.5 font-mono text-amber-200">{log.action}</td>
                      <td className="px-4 py-2.5 text-white/80">{log.details}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Apps Script (Code.gs) Setup Template Modal */}
      {showGasTemplateModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
          aria-label="Google Apps Script Setup Guide"
        >
          <div className="glass-window flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl">
            <div className="flex items-center justify-between border-b border-white/15 px-5 py-3.5">
              <div className="flex items-center gap-2 text-sm font-bold text-white">
                <FileCode2 className="h-4 w-4 text-amber-300" />
                <span>አዲስ Google Drive (Code.gs) ማዋቀሪያ መመሪያ</span>
              </div>
              <button
                type="button"
                onClick={() => setShowGasTemplateModal(false)}
                className="text-white/70 hover:text-white"
                aria-label="ዝጋ"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-5 space-y-3 text-xs text-white/85">
              <p>
                ማንኛውንም ተጨማሪ 15 GB Google Drive አካውንት ወደ SENBET ለማገናኘት ከታች ያሉትን ቅደም ተከተሎች በዚያው Google አካውንት ላይ ይፈጽሙ፦
              </p>
              <pre className="overflow-x-auto rounded-xl border border-white/15 bg-slate-950/75 p-4 font-mono text-[11px] leading-relaxed text-emerald-200 whitespace-pre-wrap">
                {GAS_SETUP_GUIDE_TEMPLATE}
              </pre>
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-white/15 px-5 py-3">
              <button
                type="button"
                onClick={handleCopyGasTemplate}
                className="glass-btn-primary px-4 py-2 text-xs"
              >
                <Copy className="h-3.5 w-3.5" />
                <span>{copiedGasTemplate ? 'ተቀድቷል (Copied ✓)' : 'መመሪያውን ቅዳ (Copy Guide)'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
