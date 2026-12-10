import { useEffect, useState } from 'react';
import {
  Activity,
  ArrowUpRight,
  BookOpen,
  CheckCircle2,
  ClipboardCheck,
  Database,
  Download,
  FileClock,
  FolderSync,
  HardDrive,
  KeyRound,
  Link2,
  Mail,
  MessageCircle,
  RefreshCw,
  Settings2,
  ShieldAlert,
  Trash2,
  Users,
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
import { apiFetch, getSystemSettings, invalidateUploadConfigCache, updateSystemSettings } from '../../utils/api';
import { formatEthiopianDate } from '../../utils/school';
import { exportUniversal, type UniversalExportFormat } from '../../utils/universalExport';
import type {
  AuditLogEntry,
  DiagnosticsReport,
  DriveTelegramSyncResult,
  SystemSettings,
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

  // Admin Drive Apps Script, Folder ID & Telegram Bot Sync state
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
  const [lastSyncResult, setLastSyncResult] = useState<DriveTelegramSyncResult | null>(null);

  const useEthiopian = (localSettings || systemSettings)?.ethiopian_calendar !== false;
  const allowUniversalExport = (localSettings || systemSettings)?.universal_exports !== false;

  useEffect(() => {
    if (systemSettings) setLocalSettings(systemSettings);
  }, [systemSettings]);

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
        onSettingsUpdated?.(settingsRes);
      }
      if (isSupremeHead) {
        const [diagRes, tgRes] = await Promise.all([
          apiFetch<DiagnosticsReport>('/api/admin/diagnostics').catch(() => null),
          apiFetch<{ config: TelegramBridgeConfig }>('/api/admin/telegram-config').catch(() => null),
        ]);
        if (diagRes) setDiagnostics(diagRes);
        if (tgRes?.config) {
          setTgConfig(tgRes.config);
          setTgDriveScriptUrlInput(tgRes.config.driveScriptUrl || '');
          setTgChatIdInput(tgRes.config.chatId || '');
          setTgFolderIdInput(tgRes.config.folderId || '');
          setTgAutoRelay(tgRes.config.autoRelayOnDriveUpload !== false);
          setResendFromEmailInput(tgRes.config.resendFromEmail || '');
          setGasOtpUrlInput(tgRes.config.gasOtpUrl || '');
        }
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
      setStatusMsg('የ50 TiDB፣ Drive፣ Telegram እና Resend የጤና ምርመራ ተጠናቋል።');
    } catch (err: any) {
      setError(err.message || 'የጤና ምርመራው አልተሳካም።');
    } finally {
      setProbing(false);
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
          resendApiKey: resendApiKeyInput.trim() || undefined,
          resendFromEmail: resendFromEmailInput.trim(),
          gasOtpUrl: gasOtpUrlInput.trim(),
          gasHmacSecret: gasHmacSecretInput.trim() || undefined,
        }),
      });
      setTgConfig(res.config);
      invalidateUploadConfigCache();
      setTgDriveScriptUrlInput(res.config.driveScriptUrl || '');
      setTgBotTokenInput('');
      setTgChatIdInput(res.config.chatId || '');
      setTgFolderIdInput(res.config.folderId || '');
      setTgAutoRelay(res.config.autoRelayOnDriveUpload !== false);
      setResendApiKeyInput('');
      setResendFromEmailInput(res.config.resendFromEmail || '');
      setGasOtpUrlInput(res.config.gasOtpUrl || '');
      setGasHmacSecretInput('');
      const diagRes = await apiFetch<DiagnosticsReport>('/api/admin/diagnostics?probe=1', { method: 'POST' }).catch(() => null);
      if (diagRes) setDiagnostics(diagRes);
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
      setTgConfig(res.config);
      invalidateUploadConfigCache();
      setTgDriveScriptUrlInput(res.config.driveScriptUrl || '');
      setTgBotTokenInput('');
      setTgChatIdInput(res.config.chatId || '');
      setTgFolderIdInput(res.config.folderId || '');
      setResendApiKeyInput('');
      setResendFromEmailInput(res.config.resendFromEmail || '');
      setGasOtpUrlInput(res.config.gasOtpUrl || '');
      setGasHmacSecretInput('');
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
      setStatusMsg(
        `የDrive -> Telegram ማመሳሰል ተጠናቋል፡ ${res.uploadedCount} ተጭነዋል፣ ${res.skippedCount} ታልፈዋል፣ ${res.failedCount} አልተሳኩም።`
      );
    } catch (err: any) {
      setError(err.message || 'ከDrive አቃፊ ወደ Telegram መላክ አልተቻለም።');
    } finally {
      setSyncingDriveToTg(false);
    }
  }

  async function handleExportSummary(format: UniversalExportFormat) {
    if (!data) return;
    setError('');
    setExportingFormat(format);
    try {
      const today = new Date().toISOString().slice(0, 10);
      await exportUniversal({
        format,
        title: 'የሰንበት ትምህርት ቤት አጠቃላይ ስታቲስቲክስ (1ኛ - 12ኛ ክፍል)',
        meta: `ቀን፡ ${formatEthiopianDate(today, useEthiopian)} · ጠቅላላ ተማሪዎች፡ ${
          data.summary.totalStudents
        } · አቴንዳንስ፡ ${data.summary.attendanceRate}%`,
        headers: ['ክፍል', 'ክፍለ-ደረጃ', 'የተማሪዎች ብዛት'],
        rows: data.studentsPerGrade.map((g) => [
          g.label,
          DIVISION_LABELS_AM[g.division],
          g.count,
        ]),
        filenameBase: `senbet-stats-${today}`,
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
            በየክፍሉ (1ኛ–12ኛ) ያሉ ተማሪዎች ብዛት፣ የስርዓት ማስተካከያዎች እና የ50 Shards / Drive / Telegram መመርመሪያ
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
          <span>የስርዓት ማስተካከያዎች (5)</span>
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
                          tickFormatter={(d) => String(d).slice(5)}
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
                                <p className="font-mono font-bold">{formatEthiopianDate(row.date, useEthiopian)}</p>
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
                          tickFormatter={(d) => String(d).slice(5)}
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
                                <p className="font-mono font-bold">{formatEthiopianDate(row.date, useEthiopian)}</p>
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

      {/* SECTION 2: 5 GLOBAL SYSTEM SETTINGS */}
      {section === 'settings' && (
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
              {formatEthiopianDate(localSettings.updatedAt, useEthiopian)}
            </p>
          )}
        </div>
      )}

      {/* ADMIN DRIVE APPS SCRIPT & TELEGRAM AUTO-UPLOAD CONFIG (shown in Settings & Diagnostics for Head) */}
      {(section === 'settings' || section === 'diagnostics') && isSupremeHead && (
        <div className="glass-card rounded-2xl p-6 space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-white/15 pb-3">
            <div>
              <h3 className="inline-flex items-center gap-2 text-base font-bold text-white">
                <MessageCircle className="h-4 w-4 text-sky-300" />
                <span>የGoogle Drive Apps Script እና Telegram ራስ-ሰር መላኪያ (Standalone Settings)</span>
              </h3>
              <p className="mt-1 text-xs text-white/70">
                ምንም .env ሚስጥር ሳያስፈልግ Google Apps Script Web App URL፣ Drive Folder ID፣ Telegram Bot Token እና Chat ID እዚህ ያስገቡ። ፋይል ሲጫን ወደ Drive አቃፊ ተቀምጦ በራስ-ሰር ወደ Telegram ይላካል።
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
                  tgConfig?.configured
                    ? 'border-emerald-400/40 bg-emerald-500/20 text-emerald-200'
                    : 'border-amber-400/40 bg-amber-500/15 text-amber-200'
                }`}
              >
                {tgConfig?.configured
                  ? `Telegram${tgConfig.botUsername ? ` (@${tgConfig.botUsername})` : ''} · ${
                      tgConfig.source === 'admin' ? 'Admin UI' : 'Env Fallback'
                    }`
                  : 'Telegram አልተዋቀረም'}
              </span>
            </div>
          </div>

          <form onSubmit={handleSaveTelegramConfig} className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="space-y-1.5 md:col-span-2">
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

            <div className="space-y-1.5">
              <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-white/85">
                <MessageCircle className="h-3.5 w-3.5 text-sky-300" />
                <span>Telegram Chat ID (Group / Channel)</span>
              </label>
              <input
                type="text"
                value={tgChatIdInput}
                onChange={(e) => setTgChatIdInput(e.target.value)}
                placeholder="-1001234567890 ወይም @channel_username"
                className="glass-input w-full px-3.5 py-2.5 text-xs font-mono"
              />
            </div>

            <div className="space-y-1.5">
              <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-white/85">
                <KeyRound className="h-3.5 w-3.5 text-amber-300" />
                <span>Telegram Bot Token</span>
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

            <div className="flex items-center justify-between rounded-xl border border-white/15 bg-white/5 px-4 py-3">
              <div>
                <p className="text-xs font-semibold text-white">Drive ፋይል ሲያገኝ በራስ-ሰር ወደ Telegram ላክ</p>
                <p className="mt-0.5 text-[11px] text-white/65">
                  ፋይል ወደ Drive ሲገባ ወይም በአቃፊ ውስጥ ሲገኝ ቀጥታ ወደ Telegram ያስተላልፋል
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
                {tgAutoRelay ? 'ON' : 'OFF'}
              </button>
            </div>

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

            <div className="flex flex-wrap items-center gap-2.5 md:col-span-2">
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
                    ? 'ከDrive አቃፊ ወደ Telegram በመላክ ላይ...'
                    : 'ከDrive አቃፊ ወደ Telegram አሁን ላክ (Sync Folder)'}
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
        </div>
      )}

      {/* SECTION 3: HEAD-ONLY DIAGNOSTICS & FAULT LOCALIZATION */}
      {section === 'diagnostics' && isSupremeHead && (
        <div className="space-y-6">
          <div className="glass-card flex flex-wrap items-center justify-between gap-4 rounded-2xl p-5">
            <div>
              <h3 className="text-base font-bold text-white">የስርዓት ብልሽት መመርመሪያ (Fault Localization & Probes)</h3>
              <p className="mt-0.5 text-xs text-white/70">
                50 የTiDB Shards፣ 4 የGoogle Drive አካውንቶች፣ MailApp ኮታ፣ Telegram Bot እና Resend API በአንድ ቁልፍ ይመርምሩ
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
              {/* Telegram + Resend Summary */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="glass-card rounded-2xl p-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-2 text-xs font-bold text-white">
                      <MessageCircle className="h-4 w-4 text-sky-300" /> Telegram Bot API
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
                  {diagnostics.telegram.error && (
                    <p className="text-[11px] text-rose-200">{diagnostics.telegram.error}</p>
                  )}
                </div>

                <div className="glass-card rounded-2xl p-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-2 text-xs font-bold text-white">
                      <Mail className="h-4 w-4 text-amber-300" /> Email OTP (Resend / Gmail MailApp)
                    </span>
                    <span
                      className={`text-xs font-bold ${
                        diagnostics.resendConfigured || diagnostics.gasOtpConfigured
                          ? 'text-emerald-300'
                          : 'text-amber-200'
                      }`}
                    >
                      {diagnostics.resendConfigured
                        ? 'RESEND + MAILAPP READY'
                        : diagnostics.gasOtpConfigured
                        ? 'GMAIL MAILAPP READY'
                        : 'NOT CONFIGURED'}
                    </span>
                  </div>
                  <p className="text-[11px] text-white/65">
                    መጨረሻ የተመረመረበት፡ {formatEthiopianDate(diagnostics.checkedAt, useEthiopian)}
                  </p>
                </div>
              </div>

              {/* Google Drive Accounts (D1..D4) */}
              <div className="glass-card rounded-2xl p-5 space-y-3">
                <div className="flex items-center gap-2 border-b border-white/15 pb-3">
                  <HardDrive className="h-4 w-4 text-amber-300" />
                  <h4 className="text-sm font-bold text-white">
                    Google Drive አካውንቶች (60 GB Pool · {diagnostics.drives.length} Active)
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
                      <td className="px-4 py-2.5 font-mono text-[11px] text-white/65 whitespace-nowrap">
                        {log.created_at.slice(0, 19).replace('T', ' ')}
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
    </div>
  );
}
