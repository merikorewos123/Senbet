import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Download,
  Eye,
  FileSpreadsheet,
  FileText,
  FolderTree,
  Headphones,
  Layers,
  Plus,
  Send,
  ShieldCheck,
  Trash2,
  Upload,
  Video,
} from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { apiFetch, getEntityDownloadUrl, getUploadConfig, uploadOriginalAndTelegramSegments, validateUploadFile, type FileEntityKind, type UploadServerConfig } from '../../utils/api';
import {
  DEFAULT_DEPARTMENTS,
  formatEthiopianDate,
  getDepartmentLabel,
  isAdminStaff,
  isLeadershipRole,
  syncDepartmentsRegistry,
} from '../../utils/school';
import type {
  DepartmentId,
  DepartmentMaterial,
  DepartmentRecord,
  DepartmentReport,
  DeptPermission,
  Directive,
  ResourceType,
  SubDepartment,
  UserRecord,
} from '../../types';
import { MediaPreviewModal } from '../MediaPreviewModal';

interface MaterialGroup {
  key: string;
  primary: DepartmentMaterial;
  parts: DepartmentMaterial[];
  isMultiPart: boolean;
}

function groupMaterials(items: DepartmentMaterial[]): MaterialGroup[] {
  const map = new Map<string, DepartmentMaterial[]>();
  const order: string[] = [];

  for (const item of items) {
    const key = item.groupId ? `group:${item.groupId}` : `single:${item.id}`;
    if (!map.has(key)) {
      map.set(key, []);
      order.push(key);
    }
    map.get(key)!.push(item);
  }

  return order.map((key) => {
    const parts = map.get(key)!.slice().sort((a, b) => (a.partIndex ?? 0) - (b.partIndex ?? 0) || a.id - b.id);
    const primary = parts[0];
    const isMultiPart = parts.length > 1 || Boolean(primary.groupId && primary.partLabel);
    return { key, primary, parts, isMultiPart };
  });
}

function buildAcceptString(perm?: DeptPermission): string {
  if (!perm) return '.pdf,application/pdf';
  const parts: string[] = [];
  if (perm.allowPdf) parts.push('.pdf,application/pdf');
  if (perm.allowDoc) parts.push('.doc,.docx,.png,.jpg,.jpeg,.webp');
  if (perm.allowExcel) parts.push('.xls,.xlsx,.csv');
  if (perm.allowPpt) parts.push('.ppt,.pptx');
  if (perm.allowAudio) parts.push('audio/*');
  if (perm.allowVideo) parts.push('video/*');
  return parts.length > 0 ? parts.join(',') : '.pdf,application/pdf';
}

interface DepartmentsViewProps {
  currentUser: UserRecord;
}

export function DepartmentsView({ currentUser }: DepartmentsViewProps) {
  const shouldReduceMotion = useReducedMotion();
  const [subTab, setSubTab] = useState<'reports' | 'directives' | 'materials' | 'structure'>(
    currentUser.role === 'dept_member' ? 'directives' : 'reports'
  );
  const [directives, setDirectives] = useState<Directive[]>([]);
  const [materials, setMaterials] = useState<DepartmentMaterial[]>([]);
  const [reports, setReports] = useState<DepartmentReport[]>([]);
  const [departments, setDepartments] = useState<DepartmentRecord[]>(DEFAULT_DEPARTMENTS);
  const [permissionsMap, setPermissionsMap] = useState<Record<string, DeptPermission>>({});
  const [subDepartments, setSubDepartments] = useState<SubDepartment[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // Directive composer
  const [dirTargetDept, setDirTargetDept] = useState<DepartmentId>('education');
  const [dirTitle, setDirTitle] = useState('');
  const [dirBody, setDirBody] = useState('');

  // Material upload
  const [matTitle, setMatTitle] = useState('');
  const [matDesc, setMatDesc] = useState('');
  const [matFile, setMatFile] = useState<File | null>(null);
  const [uploadingMat, setUploadingMat] = useState(false);
  const [matUploadProgress, setMatUploadProgress] = useState<number | null>(null);
  const [matUploadStatus, setMatUploadStatus] = useState('');

  // Report submit
  const [repTitle, setRepTitle] = useState('');
  const [repContent, setRepContent] = useState('');
  const [repPdf, setRepPdf] = useState<File | null>(null);
  const [submittingRep, setSubmittingRep] = useState(false);
  const [repUploadProgress, setRepUploadProgress] = useState<number | null>(null);
  const [uploadCfg, setUploadCfg] = useState<UploadServerConfig | null>(null);

  const isTeleDriveActive = Boolean(
    uploadCfg?.teledriveEnabled && uploadCfg?.permanentStorageProvider === 'TELEDRIVE'
  );
  const isTeleCloudActive = Boolean(
    !isTeleDriveActive &&
      uploadCfg?.telecloudEnabled &&
      (uploadCfg.permanentStorageProvider === 'TELECLOUD' ||
        uploadCfg.permanentStorageProvider === 'BOTH_REDUNDANT' ||
        !uploadCfg.driveEnabled)
  );

  // Sub-department composer
  const [subParentDept, setSubParentDept] = useState<string>(currentUser.department || 'education');
  const [subName, setSubName] = useState('');
  const [subDesc, setSubDesc] = useState('');

  // Preview modal
  const [previewItem, setPreviewItem] = useState<{
    title: string;
    description?: string;
    fileType: ResourceType;
    fileUrl: string;
    fileName: string;
    entityKind: FileEntityKind;
    entityId: number;
    telegramParts?: DepartmentMaterial['telegramParts'];
    materialParts?: DepartmentMaterial[];
  } | null>(null);

  const isAdmin = isAdminStaff(currentUser.role);
  const isLeadership = isLeadershipRole(currentUser.role);
  const isDeptHead = currentUser.role === 'dept_head';
  const isReceiver = currentUser.role === 'dept_member';

  const currentDeptPerm = currentUser.department ? permissionsMap[currentUser.department] : undefined;
  const acceptString = useMemo(() => buildAcceptString(currentDeptPerm), [currentDeptPerm]);

  async function loadAll() {
    setLoading(true);
    try {
      const [dirRes, matRes, repRes, deptRes] = await Promise.all([
        apiFetch<{ directives: Directive[] }>('/api/directives'),
        apiFetch<{ materials: DepartmentMaterial[] }>('/api/dept-materials'),
        currentUser.role === 'dept_member'
          ? Promise.resolve({ reports: [] })
          : apiFetch<{ reports: DepartmentReport[] }>('/api/reports'),
        apiFetch<{
          departments: DepartmentRecord[];
          permissions?: Record<string, DeptPermission>;
          subDepartments?: SubDepartment[];
        }>('/api/departments').catch(() => ({
          departments: DEFAULT_DEPARTMENTS,
          permissions: {},
          subDepartments: [],
        })),
      ]);
      setDirectives(
        Array.isArray(dirRes?.directives)
          ? dirRes.directives.filter((d): d is Directive => Boolean(d && typeof d.id === 'number'))
          : []
      );
      setMaterials(
        Array.isArray(matRes?.materials)
          ? matRes.materials.filter((m): m is DepartmentMaterial => Boolean(m && typeof m.id === 'number'))
          : []
      );
      setReports(
        Array.isArray(repRes?.reports)
          ? repRes.reports.filter((r): r is DepartmentReport => Boolean(r && typeof r.id === 'number'))
          : []
      );
      setDepartments(deptRes.departments);
      setPermissionsMap(deptRes.permissions || {});
      setSubDepartments(deptRes.subDepartments || []);
      syncDepartmentsRegistry(deptRes.departments);
    } catch (err: any) {
      setErrorMsg(err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadAll();
    getUploadConfig().then(setUploadCfg).catch(() => {});
  }, []);

  async function handleSendDirective(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await apiFetch<{ directive?: Directive }>('/api/directives', {
        method: 'POST',
        body: JSON.stringify({
          targetDepartment: isAdmin ? dirTargetDept : currentUser.department,
          title: dirTitle,
          body: dirBody,
        }),
      });
      if (res?.directive && typeof res.directive.id === 'number') {
        setDirectives((prev) => [res.directive!, ...prev]);
      } else {
        await loadAll();
      }
      setDirTitle('');
      setDirBody('');
      setStatusMsg('ትዕዛዙ በተሳካ ሁኔታ ተልኳል።');
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  }

  async function handleAckDirective(id: number) {
    try {
      await apiFetch(`/api/directives/${id}`, { method: 'PATCH' });
      setDirectives((prev) => prev.map((d) => (d.id === id ? { ...d, status: 'acknowledged' } : d)));
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  }

  async function handleUploadMaterial(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    setStatusMsg('');
    if (!matFile) {
      setErrorMsg('እባክዎ ፋይል ይምረጡ።');
      return;
    }
    const validationError = validateUploadFile(matFile, {
      allowLargeTelecloud: isTeleCloudActive,
      allowLargeTeledrive: isTeleDriveActive,
    });
    if (validationError) {
      setErrorMsg(validationError);
      return;
    }

    setUploadingMat(true);
    setMatUploadProgress(0);
    setMatUploadStatus(
      isTeleDriveActive
        ? 'ፋይሉን በTeleDrive በቋሚነት (የጫነው ተጠቃሚ እስኪሰርዘው ድረስ) በመጫን ላይ...'
        : isTeleCloudActive
        ? 'ሙሉ ፋይሉን ወደ Ethio telecom TeleCloud በመጫን ላይ...'
        : 'ፋይሉን ወደ Google Drive እና Telegram በመጫን ላይ...'
    );
    try {
      const { splitWarning, telegramPartCount: _telegramPartCount, ...uploadedFile } = await uploadOriginalAndTelegramSegments(
        matFile,
        (percent, _loaded, _total, status) => {
          setMatUploadProgress(Math.min(96, percent));
          if (status) setMatUploadStatus(status);
        },
        {
          deptId: currentUser.department || undefined,
          storageMode: 'both',
        }
      );

      setMatUploadProgress(98);
      setMatUploadStatus('በማጠናቀቅ ላይ...');
      const res = await apiFetch<{ material?: DepartmentMaterial }>('/api/dept-materials', {
        method: 'POST',
        body: JSON.stringify({
          title: matTitle,
          description: matDesc,
          ...uploadedFile,
          groupId: null,
          partIndex: null,
          partLabel: null,
          partFilename: null,
        }),
      });

      setMatUploadProgress(100);
      if (res?.material && typeof res.material.id === 'number') {
        setMaterials((prev) => [res.material!, ...prev]);
      } else {
        await loadAll();
      }
      setMatTitle('');
      setMatDesc('');
      setMatFile(null);
      setStatusMsg(splitWarning || 'ፋይሉ ወደ የክፍሉ ግብአቶች ተልኳል።');
    } catch (err: any) {
      setErrorMsg(err.message);
    } finally {
      setUploadingMat(false);
      setMatUploadProgress(null);
      setMatUploadStatus('');
    }
  }

  async function handleDeleteMaterialGroup(parts: DepartmentMaterial[]) {
    try {
      const ids = parts.map((p) => p.id);
      for (const id of ids) {
        await apiFetch(`/api/dept-materials/${id}`, { method: 'DELETE' });
      }
      const deletedSet = new Set(ids);
      setMaterials((prev) => prev.filter((m) => m && !deletedSet.has(m.id)));
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  }

  const materialGroups = useMemo(() => groupMaterials(materials), [materials]);

  async function handleSubmitReport(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    setStatusMsg('');

    const repValidationErr = repPdf
      ? validateUploadFile(repPdf, {
          allowLargeTelecloud: isTeleCloudActive,
          allowLargeTeledrive: isTeleDriveActive,
        })
      : null;
    if (repValidationErr) {
      setErrorMsg(repValidationErr);
      return;
    }
    setSubmittingRep(true);
    setRepUploadProgress(null);
    try {
      const reportUpload = repPdf
        ? await uploadOriginalAndTelegramSegments(repPdf, setRepUploadProgress, {
            deptId: currentUser.department || undefined,
            storageMode: 'both',
          })
        : null;
      const splitWarning = reportUpload?.splitWarning;
      const uploadedFile = reportUpload
        ? (({ splitWarning: _warning, telegramPartCount: _count, ...record }) => record)(reportUpload)
        : null;
      const res = await apiFetch<{ report?: DepartmentReport }>('/api/reports', {
        method: 'POST',
        body: JSON.stringify({
          title: repTitle,
          content: repContent,
          ...(uploadedFile || {}),
        }),
      });
      if (uploadedFile) setRepUploadProgress(100);

      if (res?.report && typeof res.report.id === 'number') {
        setReports((prev) => [res.report!, ...prev]);
      } else {
        await loadAll();
      }
      setRepTitle('');
      setRepContent('');
      setRepPdf(null);
      setStatusMsg(splitWarning || 'ሪፖርቱ ለሰንበት ትምህርት ቤቱ አስተዳደር ተልኳል።');
    } catch (err: any) {
      setErrorMsg(err.message);
    } finally {
      setSubmittingRep(false);
      setRepUploadProgress(null);
    }
  }

  async function handleMarkReportReviewed(id: number) {
    try {
      await apiFetch(`/api/reports/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'reviewed' }),
      });
      setReports((prev) => prev.map((r) => (r.id === id ? { ...r, status: 'reviewed' } : r)));
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  }

  async function handleTogglePermission(deptId: string, field: keyof DeptPermission, value: boolean) {
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await apiFetch<{ permission: DeptPermission }>(`/api/dept-permissions/${deptId}`, {
        method: 'PUT',
        body: JSON.stringify({ [field]: value }),
      });
      setPermissionsMap((prev) => ({ ...prev, [deptId]: res.permission }));
      setStatusMsg(`የ${getDepartmentLabel(deptId, departments)} የፋይል ፈቃድ ተዘምኗል።`);
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  }

  async function handleCreateSubDept(e: React.FormEvent) {
    e.preventDefault();
    if (!subName.trim()) return;
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await apiFetch<{ subDepartment: SubDepartment }>('/api/sub-departments', {
        method: 'POST',
        body: JSON.stringify({
          parentDeptId: isDeptHead ? currentUser.department : subParentDept,
          name: subName.trim(),
          description: subDesc.trim(),
        }),
      });
      setSubDepartments((prev) => [...prev, res.subDepartment]);
      setSubName('');
      setSubDesc('');
      setStatusMsg(`ንዑስ ክፍል «${res.subDepartment.name}» ተፈጥሯል።`);
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  }

  async function handleDeleteSubDept(id: string) {
    try {
      await apiFetch(`/api/sub-departments/${id}`, { method: 'DELETE' });
      setSubDepartments((prev) => prev.filter((s) => s.id !== id));
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  }

  const subTabs: Array<{ id: 'reports' | 'directives' | 'materials' | 'structure'; label: string }> = [
    ...(currentUser.role !== 'dept_member' ? [{ id: 'reports' as const, label: 'ሪፖርቶች' }] : []),
    { id: 'directives', label: 'ትዕዛዞች' },
    { id: 'materials', label: 'የክፍል ግብአቶች' },
    ...((isAdmin || isDeptHead) ? [{ id: 'structure' as const, label: 'ንዑስ ክፍላትና ፈቃዶች' }] : []),
  ];

  function renderTypeIcon(fileType: ResourceType) {
    if (fileType === 'pdf') return <FileText className="h-3.5 w-3.5 text-amber-300" />;
    if (fileType === 'doc') return <FileSpreadsheet className="h-3.5 w-3.5 text-sky-300" />;
    if (fileType === 'audio') return <Headphones className="h-3.5 w-3.5 text-emerald-300" />;
    return <Video className="h-3.5 w-3.5 text-amber-300" />;
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-white drop-shadow-sm">
            {isAdmin
              ? 'የስራ ክፍላት አስተዳደር (ትዕዛዝ፣ ሪፖርት፣ ንዑስ ክፍላትና ፈቃዶች)'
              : `${getDepartmentLabel(currentUser.department, departments)} — የስራ እንቅስቃሴ`}
          </h2>
          <p className="mt-0.5 text-sm text-white/75">
            {isAdmin
              ? 'ለክፍል ተመዳቢዎች ትዕዛዝ ያስተላልፉ፣ የቀረቡ ሪፖርቶችን ይመልከቱ፣ የክፍላት የፋይል ፈቃዶችን ያዋቅሩ'
              : isDeptHead
              ? 'ለሀላፊው ሪፖርት ያቅርቡ፣ ትዕዛዝ ይቀበሉ፣ ለአባላት በተፈቀዱ የፋይል አይነቶች ግብአት ያጋሩ'
              : 'ከክፍልዎ ሀላፊ የተላለፉ ትዕዛዞችንና የስራ ግብአቶችን ይመልከቱ'}
          </p>
        </div>

        <div className="glass-dock flex flex-wrap items-center gap-1 rounded-2xl p-1.5">
          {subTabs.map((tab) => {
            const active = subTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSubTab(tab.id)}
                className={`relative rounded-xl px-3.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                  active ? 'text-zinc-950' : 'text-white/75 hover:text-white'
                }`}
              >
                {active && (
                  <motion.span
                    layoutId={shouldReduceMotion ? undefined : 'deptSubTabPill'}
                    transition={{ type: 'spring', stiffness: 420, damping: 34 }}
                    className="absolute inset-0 rounded-xl bg-white shadow-sm"
                  />
                )}
                <span className="relative z-10">{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {statusMsg && (
        <div className="rounded-2xl border border-emerald-300/30 bg-emerald-500/20 px-4 py-2.5 text-xs font-medium text-emerald-100 backdrop-blur-md">
          {statusMsg}
        </div>
      )}
      {errorMsg && (
        <div className="rounded-2xl border border-red-300/30 bg-red-500/20 px-4 py-2.5 text-xs font-medium text-red-100 backdrop-blur-md">
          {errorMsg}
        </div>
      )}

      {/* SUBTAB 1: REPORTS */}
      {subTab === 'reports' && currentUser.role !== 'dept_member' && (
        <div className="space-y-6">
          {isDeptHead && (
            <form onSubmit={handleSubmitReport} className="glass-card rounded-2xl p-6 space-y-4">
              <div className="border-b border-white/15 pb-3">
                <h3 className="text-sm font-bold text-white">ለሰንበት ትምህርት ቤቱ ሀላፊ ሪፖርት ማቅረቢያ</h3>
                <p className="mt-0.5 text-xs text-white/65">
                  {isTeleDriveActive
                    ? 'ሪፖርትዎን በፅሁፍ ያቅርቡ እና ካለ የPDF ፋይል አያይዘው ይላኩ · በTeleDrive የተጫነ ፋይል የጫነው ተጠቃሚ እስኪሰርዘው ድረስ ይቆያል።'
                    : 'ሪፖርትዎን በፅሁፍ ያቅርቡ እና ካለ የPDF ፋይል አያይዘው ይላኩ · በGoogle Drive የሚቀመጡ ፋይሎች ከ21 ቀናት በኋላ በራስ-ሰር ይጸዳሉ።'}
                </p>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-semibold text-white/80">የሪፖርቱ ርዕስ</label>
                  <input
                    type="text"
                    required
                    value={repTitle}
                    onChange={(e) => setRepTitle(e.target.value)}
                    placeholder="ለምሳሌ፡ የወርሃዊ አገልግሎት ሪፖርት"
                    className="glass-input mt-1 w-full px-3 py-2 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-white/80">የPDF ፋይል ማያያዣ (አማራጭ)</label>
                  <input
                    type="file"
                    accept=".pdf,application/pdf"
                    onChange={(e) => {
                      const selected = e.target.files?.[0] || null;
                      setRepPdf(selected);
                      setErrorMsg(
                        selected
                          ? validateUploadFile(selected, {
                              allowLargeTelecloud: isTeleCloudActive,
                              allowLargeTeledrive: isTeleDriveActive,
                            }) || ''
                          : ''
                      );
                    }}
                    className="glass-input mt-1 block w-full px-3 py-1.5 text-xs text-white/85 file:mr-3 file:rounded-lg file:border-0 file:bg-white file:px-3 file:py-1 file:text-xs file:font-semibold file:text-zinc-950"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-white/80">የሪፖርቱ ዝርዝር (በፅሁፍ)</label>
                  <textarea
                    rows={3}
                    required
                    value={repContent}
                    onChange={(e) => setRepContent(e.target.value)}
                    placeholder="የክፍሉን የስራ ክንውንና ዝርዝር ሁኔታ እዚህ ይጻፉ..."
                    className="glass-input mt-1 w-full px-3 py-2 text-xs"
                  />
                </div>
              </div>

              {submittingRep && repUploadProgress !== null && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs text-white/85">
                    <span>የPDF ፋይሉን በመጫን ላይ...</span>
                    <span className="font-mono font-semibold tabular-nums">{repUploadProgress}%</span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-white/15">
                    <div className="h-full rounded-full bg-amber-300 transition-all duration-200" style={{ width: `${repUploadProgress}%` }} />
                  </div>
                </div>
              )}

              <div className="flex justify-end">
                <button type="submit" disabled={submittingRep} className="glass-btn-primary">
                  <Send className="h-3.5 w-3.5" />
                  <span>{submittingRep ? 'በመላክ ላይ...' : 'ሪፖርት ለሀላፊው ላክ'}</span>
                </button>
              </div>
            </form>
          )}

          <div className="space-y-3">
            {loading ? (
              <div className="glass-card rounded-2xl p-8 text-center text-xs text-white/65">በመጫን ላይ...</div>
            ) : reports.length === 0 ? (
              <div className="glass-card rounded-2xl p-8 text-center text-xs text-white/65">ምንም የቀረበ ሪፖርት የለም።</div>
            ) : (
              reports.map((rep) => (
                <div key={rep.id} className="glass-card rounded-2xl p-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-white/65">
                        <span className="font-semibold text-amber-200">
                          {getDepartmentLabel(rep.department, departments)}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>አቅራቢ፡ {rep.submitterName}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">{formatEthiopianDate(rep.createdAt, true)}</span>
                        <span aria-hidden="true">·</span>
                        <span className={rep.status === 'reviewed' ? 'font-semibold text-emerald-300' : 'font-semibold text-amber-300'}>
                          {rep.status === 'reviewed' ? 'ታይቷል' : 'አዲስ (በመጠባበቅ ላይ)'}
                        </span>
                      </div>
                      <h4 className="mt-1.5 text-base font-bold text-white">{rep.title}</h4>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {rep.pdfUrl && rep.pdfName && (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              setPreviewItem({
                                title: rep.title,
                                description: rep.content,
                                fileType: 'pdf',
                                fileUrl: rep.pdfUrl!,
                                fileName: rep.pdfName!,
                                entityKind: 'report',
                                entityId: rep.id,
                              })
                            }
                            className="glass-btn-secondary px-3 py-1.5"
                          >
                            <Eye className="h-3.5 w-3.5" />
                            <span>PDF ክፈት</span>
                          </button>
                          <a
                            href={getEntityDownloadUrl('report', rep.id, rep.pdfUrl, rep.pdfName)}
                            download={rep.pdfName}
                            className="glass-btn-secondary px-3 py-1.5"
                          >
                            <Download className="h-3.5 w-3.5" />
                            <span>አውርድ</span>
                          </a>
                        </>
                      )}
                      {isLeadership && rep.status !== 'reviewed' && (
                        <button
                          type="button"
                          onClick={() => handleMarkReportReviewed(rep.id)}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-300/40 bg-emerald-500/25 px-3 py-1.5 text-xs font-semibold text-emerald-100 transition-colors hover:bg-emerald-500/35 whitespace-nowrap shrink-0"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          <span>ታይቷል በል</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <p className="mt-3 text-sm leading-relaxed text-white/85 whitespace-pre-line">{rep.content}</p>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* SUBTAB 2: DIRECTIVES */}
      {subTab === 'directives' && (
        <div className="space-y-6">
          {(isAdmin || isDeptHead) && (
            <form onSubmit={handleSendDirective} className="glass-card rounded-2xl p-6 space-y-4">
              <div className="border-b border-white/15 pb-3">
                <h3 className="text-sm font-bold text-white">
                  {isAdmin
                    ? 'ለክፍል ሀላፊዎች (ተመዳቢዎች) ትዕዛዝ ማስተላለፊያ'
                    : `ለ${getDepartmentLabel(currentUser.department, departments)} አባላት ትዕዛዝ ማስተላለፊያ`}
                </h3>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {isAdmin && (
                  <div>
                    <label className="block text-xs font-semibold text-white/80">የሚላክለት ክፍል</label>
                    <select
                      value={dirTargetDept}
                      onChange={(e) => setDirTargetDept(e.target.value as DepartmentId)}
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

                <div className={isAdmin ? '' : 'sm:col-span-2'}>
                  <label className="block text-xs font-semibold text-white/80">የትዕዛዙ ርዕስ</label>
                  <input
                    type="text"
                    required
                    value={dirTitle}
                    onChange={(e) => setDirTitle(e.target.value)}
                    placeholder="የትዕዛዝ ርዕስ..."
                    className="glass-input mt-1 w-full px-3 py-2 text-xs"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-white/80">የትዕዛዝ ዝርዝር</label>
                  <textarea
                    rows={3}
                    required
                    value={dirBody}
                    onChange={(e) => setDirBody(e.target.value)}
                    placeholder="ለክፍሉ የሚተላለፈውን ትዕዛዝ እዚህ ይጻፉ..."
                    className="glass-input mt-1 w-full px-3 py-2 text-xs"
                  />
                </div>
              </div>

              <div className="flex justify-end">
                <button type="submit" className="glass-btn-primary">
                  <Send className="h-3.5 w-3.5" />
                  <span>ትዕዛዝ አስተላልፍ</span>
                </button>
              </div>
            </form>
          )}

          <div className="space-y-3">
            {loading ? (
              <div className="glass-card rounded-2xl p-8 text-center text-xs text-white/65">በመጫን ላይ...</div>
            ) : directives.length === 0 ? (
              <div className="glass-card rounded-2xl p-8 text-center text-xs text-white/65">ምንም የተላለፈ ትዕዛዝ የለም።</div>
            ) : (
              directives.map((dir) => (
                <div key={dir.id} className="glass-card rounded-2xl p-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-white/65">
                        <span className="font-semibold text-amber-200">
                          {getDepartmentLabel(dir.targetDepartment, departments)}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{dir.targetScope === 'dept_head' ? 'ለክፍል ሀላፊ' : 'ለክፍል አባላት'}</span>
                        <span aria-hidden="true">·</span>
                        <span>ላኪ፡ {dir.senderName}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">{dir.createdAt.slice(0, 10)}</span>
                      </div>
                      <h4 className="mt-1.5 text-base font-bold text-white">{dir.title}</h4>
                    </div>

                    {dir.status === 'acknowledged' ? (
                      <span className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-300/30 bg-emerald-500/20 px-3 py-1 text-xs font-semibold text-emerald-200">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        <span>ተቀብያለሁ</span>
                      </span>
                    ) : (
                      ((isDeptHead && dir.targetScope === 'dept_head') ||
                        (currentUser.role === 'dept_member' && dir.targetScope === 'dept_members')) && (
                        <button
                          type="button"
                          onClick={() => handleAckDirective(dir.id)}
                          className="glass-btn-secondary px-3 py-1.5"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-300" />
                          <span>ትዕዛዙን ተቀብያለሁ</span>
                        </button>
                      )
                    )}
                  </div>
                  <p className="mt-3 text-sm leading-relaxed text-white/85 whitespace-pre-line">{dir.body}</p>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* SUBTAB 3: DEPARTMENT MATERIALS */}
      {subTab === 'materials' && (
        <div className="space-y-6">
          {isDeptHead && (
            <form onSubmit={handleUploadMaterial} className="glass-card rounded-2xl p-6 space-y-4">
              <div className="border-b border-white/15 pb-3">
                <h3 className="text-sm font-bold text-white">
                  ለ{getDepartmentLabel(currentUser.department, departments)} አባላት ግብአት መስጫ
                </h3>
                <p className="mt-0.5 text-xs text-white/65">
                  የተፈቀዱ አይነቶች ({currentDeptPerm ? [
                    currentDeptPerm.allowPdf && 'PDF',
                    currentDeptPerm.allowDoc && 'Word/Image',
                    currentDeptPerm.allowExcel && 'Excel',
                    currentDeptPerm.allowPpt && 'PPT',
                    currentDeptPerm.allowAudio && 'Audio',
                    currentDeptPerm.allowVideo && 'Video',
                  ].filter(Boolean).join(' · ') : 'PDF'}) ·{' '}
                  {isTeleDriveActive
                    ? 'በTeleDrive ሲጫን ፋይሉ በ3 ሳምንት አይሰረዝም — እርስዎ እስኪሰርዙት ድረስ ቋሚ ይቆያል።'
                    : 'ሰነዶች እስከ 70 MB፣ ሚዲያ እስከ 250 MB ይፈቀዳሉ። ዋናው ፋይል በGoogle Drive (21 ቀን) ይቀመጣል፤ ትልቅ PDF/Audio/Video ወደ Telegram ይላካሉ።'}
                </p>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-semibold text-white/80">የፋይሉ ርዕስ</label>
                  <input
                    type="text"
                    required
                    value={matTitle}
                    onChange={(e) => setMatTitle(e.target.value)}
                    placeholder="ርዕስ ያስገቡ..."
                    className="glass-input mt-1 w-full px-3 py-2 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-white/80">ፋይል ይምረጡ</label>
                  <input
                    type="file"
                    required
                    accept={acceptString}
                    onChange={(e) => {
                      const selected = e.target.files?.[0] || null;
                      setMatFile(selected);
                      setErrorMsg(
                        selected
                          ? validateUploadFile(selected, {
                              allowLargeTelecloud: isTeleCloudActive,
                              allowLargeTeledrive: isTeleDriveActive,
                            }) || ''
                          : ''
                      );
                    }}
                    className="glass-input mt-1 block w-full px-3 py-1.5 text-xs text-white/85 file:mr-3 file:rounded-lg file:border-0 file:bg-white file:px-3 file:py-1 file:text-xs file:font-semibold file:text-zinc-950"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-white/80">መግለጫ</label>
                  <input
                    type="text"
                    value={matDesc}
                    onChange={(e) => setMatDesc(e.target.value)}
                    placeholder="ስለ ፋይሉ አጭር ማብራሪያ..."
                    className="glass-input mt-1 w-full px-3 py-2 text-xs"
                  />
                </div>
              </div>

              {uploadingMat && matUploadProgress !== null && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs text-white/85">
                    <span>{matUploadStatus || 'ፋይሉን በመጫን ላይ...'}</span>
                    <span className="font-mono font-semibold tabular-nums">{matUploadProgress}%</span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-white/15">
                    <div className="h-full rounded-full bg-amber-300 transition-all duration-200" style={{ width: `${matUploadProgress}%` }} />
                  </div>
                </div>
              )}

              <div className="flex justify-end">
                <button type="submit" disabled={uploadingMat} className="glass-btn-primary">
                  <Upload className="h-3.5 w-3.5" />
                  <span>{uploadingMat ? 'በመጫን ላይ...' : 'ለአባላት ስጥ'}</span>
                </button>
              </div>
            </form>
          )}

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {loading ? (
              <div className="glass-card md:col-span-2 rounded-2xl p-8 text-center text-xs text-white/65">በመጫን ላይ...</div>
            ) : materialGroups.length === 0 ? (
              <div className="glass-card md:col-span-2 rounded-2xl p-8 text-center text-xs text-white/65">ምንም የተላከ የክፍል ግብአት የለም።</div>
            ) : (
              materialGroups.map((group) => {
                const m = group.primary;
                const downloadHref = getEntityDownloadUrl('material', m.id, m.fileUrl, m.fileName);
                const openMaterialPreview = (part: DepartmentMaterial) => {
                  const partName = part.partFilename || part.fileName;
                  setPreviewItem({
                    title: part.partLabel ? `${part.title} — ${part.partLabel}` : part.title,
                    description: part.description,
                    fileType: part.fileType,
                    fileUrl: part.fileUrl,
                    fileName: partName,
                    entityKind: 'material',
                    entityId: part.id,
                    telegramParts: part.telegramParts,
                    materialParts: group.isMultiPart ? group.parts : undefined,
                  });
                };

                const isTeleDriveGroup = group.parts.some(
                  (p) => Boolean(p.teledriveBackedUp || p.providerId === 'TELEDRIVE' || p.storageMode === 'teledrive' || p.teledriveFileId)
                );
                const canDelete = isTeleDriveGroup
                  ? group.parts.every((p) => Number(p.uploadedBy) === Number(currentUser.id))
                  : isLeadership || group.parts.every((p) => p.uploadedBy === currentUser.id);
                const actionLabel = m.fileType === 'pdf' ? 'ክፈት' : m.fileType === 'doc' ? 'ይመልከቱ' : 'አጫውት';

                return (
                  <motion.div
                    key={group.key}
                    whileHover={shouldReduceMotion ? undefined : { y: -4 }}
                    transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                    className="glass-card flex flex-col justify-between gap-4 rounded-2xl p-5"
                  >
                    <div>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-white/65">
                        {renderTypeIcon(m.fileType)}
                        <span className="font-semibold text-amber-200">{m.fileType.toUpperCase()}</span>
                        <span aria-hidden="true">·</span>
                        <span>{getDepartmentLabel(m.department, departments)}</span>
                        {group.isMultiPart && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="inline-flex items-center gap-1 font-semibold text-amber-200">
                              <Layers className="h-3 w-3" />
                              {group.parts.length} ክፍሎች
                            </span>
                          </>
                        )}
                        {(m.teledriveBackedUp || m.providerId === 'TELEDRIVE' || m.storageMode === 'teledrive' || m.teledriveFileId) && (
                          <span className="rounded border border-indigo-400/40 bg-indigo-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-200">
                            TeleDrive ✓ (ቋሚ)
                          </span>
                        )}
                        {(m.telecloudBackedUp || m.telecloudObjectKey) && (
                          <span className="rounded border border-teal-400/40 bg-teal-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-teal-200">
                            TeleCloud ✓
                          </span>
                        )}
                      </div>
                      <h4 className="mt-2 text-base font-bold text-white">{m.title}</h4>
                      {!group.isMultiPart && m.fileName && (
                        <p className="mt-0.5 truncate text-xs text-white/65">{m.fileName}</p>
                      )}
                      {m.description && <p className="mt-1.5 text-xs text-white/75">{m.description}</p>}

                      {group.isMultiPart && (
                        <div className="mt-3 flex flex-wrap gap-2">
                          {group.parts.map((part) => {
                            const partName = part.partFilename || part.fileName;
                            const partLabel = part.partLabel || partName;
                            const partDownloadHref = getEntityDownloadUrl('material', part.id, part.fileUrl, partName);
                            return (
                              <div
                                key={part.id}
                                className="inline-flex items-center overflow-hidden rounded-xl border border-white/20 bg-white/10"
                              >
                                <button
                                  type="button"
                                  onClick={() => openMaterialPreview(part)}
                                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-white/15"
                                >
                                  <Eye className="h-3.5 w-3.5 text-amber-300" />
                                  <span>{partLabel}</span>
                                </button>
                                <a
                                  href={partDownloadHref}
                                  download={partName}
                                  className="inline-flex items-center border-l border-white/15 px-2.5 py-1.5 text-white/80 transition-colors hover:bg-white/15 hover:text-white"
                                >
                                  <Download className="h-3.5 w-3.5" />
                                </a>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/15 pt-3">
                      {!isReceiver ? (
                        <span className="text-[11px] text-white/60">ላኪ፡ {m.uploaderName}</span>
                      ) : (
                        <span />
                      )}
                      <div className="flex items-center gap-2">
                        {!group.isMultiPart && (
                          <>
                            <button
                              type="button"
                              onClick={() => openMaterialPreview(m)}
                              className="glass-btn-primary px-3 py-1.5"
                            >
                              <Eye className="h-3.5 w-3.5" />
                              <span>{actionLabel}</span>
                            </button>
                            <a
                              href={downloadHref}
                              download={m.fileName}
                              className="glass-btn-secondary px-3 py-1.5"
                            >
                              <Download className="h-3.5 w-3.5" />
                              <span>አውርድ</span>
                            </a>
                          </>
                        )}
                        {!isReceiver && canDelete && (
                          <button
                            type="button"
                            onClick={() => handleDeleteMaterialGroup(group.parts)}
                            className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-red-300/25 bg-red-500/15 text-red-200 transition-colors hover:bg-red-500/30"
                            aria-label="ሰርዝ"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  </motion.div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* SUBTAB 4: SUB-DEPARTMENTS & FILE/STORAGE PERMISSIONS */}
      {subTab === 'structure' && (isAdmin || isDeptHead) && (
        <div className="space-y-6">
          {/* Sub-Departments */}
          <div className="glass-card rounded-2xl p-5 space-y-4">
            <div className="flex items-center gap-2 border-b border-white/15 pb-3">
              <FolderTree className="h-4 w-4 text-amber-300" />
              <h3 className="text-sm font-bold text-white">ንዑስ የስራ ክፍሎች (Sub-Departments)</h3>
            </div>

            <form onSubmit={handleCreateSubDept} className="grid grid-cols-1 gap-3 sm:grid-cols-4">
              {isAdmin && (
                <select
                  value={subParentDept}
                  onChange={(e) => setSubParentDept(e.target.value)}
                  className="glass-input px-3 py-2 text-xs"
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
                required
                value={subName}
                onChange={(e) => setSubName(e.target.value)}
                placeholder="የንዑስ ክፍል ስም (ለምሳሌ፡ የበገና ክፍል)"
                className="glass-input px-3 py-2 text-xs"
              />
              <input
                type="text"
                value={subDesc}
                onChange={(e) => setSubDesc(e.target.value)}
                placeholder="መግለጫ (አማራጭ)"
                className={`glass-input px-3 py-2 text-xs ${isAdmin ? '' : 'sm:col-span-2'}`}
              />
              <button type="submit" className="glass-btn-primary">
                <Plus className="h-3.5 w-3.5" />
                <span>ንዑስ ክፍል ፍጠር</span>
              </button>
            </form>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {subDepartments.length === 0 ? (
                <p className="sm:col-span-3 py-4 text-center text-xs text-white/60">ምንም ንዑስ ክፍል አልተፈጠረም።</p>
              ) : (
                subDepartments
                  .filter((sd) => isAdmin || sd.parentDeptId === currentUser.department)
                  .map((sd) => (
                    <div
                      key={sd.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-white/15 bg-white/5 px-3 py-2.5 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="font-semibold text-white truncate">{sd.name}</p>
                        <p className="text-[11px] text-amber-200 truncate">
                          {getDepartmentLabel(sd.parentDeptId, departments)}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleDeleteSubDept(sd.id)}
                        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-red-400/30 bg-red-500/15 text-red-200 hover:bg-red-500/30"
                        aria-label="ሰርዝ"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  ))
              )}
            </div>
          </div>

          {/* Per-Department File & Storage Permissions Matrix */}
          <div className="glass-card overflow-hidden rounded-2xl">
            <div className="flex items-center justify-between border-b border-white/15 px-5 py-4">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-emerald-300" />
                <div>
                  <h3 className="text-sm font-bold text-white">የየክፍሉ የፋይልና ማከማቻ ፈቃድ መቆጣጠሪያ</h3>
                  <p className="text-[11px] text-white/65">
                    {isLeadership
                      ? 'ዋና እና ምክትል ሀላፊዎች ለእያንዳንዱ ክፍል የሚፈቀዱ የፋይል ዓይነቶችንና Drive/Telegram መስመርን ያዋቅሩ'
                      : 'ለእያንዳንዱ ክፍል የተፈቀዱ የፋይልና ማከማቻ ፈቃዶች (Read-only)'}
                  </p>
                </div>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-white/15 bg-white/5 text-white/75">
                  <tr>
                    <th className="px-4 py-3 font-semibold">የስራ ክፍል</th>
                    <th className="px-2 py-3 text-center font-semibold">PDF</th>
                    <th className="px-2 py-3 text-center font-semibold">Word/Img</th>
                    <th className="px-2 py-3 text-center font-semibold">Excel</th>
                    <th className="px-2 py-3 text-center font-semibold">PPT</th>
                    <th className="px-2 py-3 text-center font-semibold">Audio</th>
                    <th className="px-2 py-3 text-center font-semibold">Video</th>
                    <th className="px-2 py-3 text-center font-semibold">Drive (21d)</th>
                    <th className="px-2 py-3 text-center font-semibold">Telegram</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/10">
                  {departments.map((dept) => {
                    const perm: DeptPermission = permissionsMap[dept.id] || {
                      deptId: dept.id,
                      allowPdf: true,
                      allowExcel: true,
                      allowDoc: true,
                      allowPpt: true,
                      allowVideo: dept.allowsMedia,
                      allowAudio: dept.allowsMedia,
                      allowTelegram: true,
                      allowGdriveTemp: true,
                    };
                    const permFields: Array<keyof DeptPermission> = [
                      'allowPdf',
                      'allowDoc',
                      'allowExcel',
                      'allowPpt',
                      'allowAudio',
                      'allowVideo',
                      'allowGdriveTemp',
                      'allowTelegram',
                    ];
                    return (
                      <tr key={dept.id} className="hover:bg-white/[0.03]">
                        <td className="px-4 py-3 font-semibold text-white">{dept.label}</td>
                        {permFields.map((field) => {
                          const checked = Boolean(perm[field]);
                          return (
                            <td key={field} className="px-2 py-3 text-center">
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={!isLeadership}
                                onChange={(e) => handleTogglePermission(dept.id, field, e.target.checked)}
                                className="h-4 w-4 rounded accent-amber-400 disabled:opacity-60 cursor-pointer"
                              />
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {previewItem && (
        <MediaPreviewModal
          isOpen={true}
          onClose={() => setPreviewItem(null)}
          title={previewItem.title}
          description={previewItem.description}
          fileType={previewItem.fileType}
          fileUrl={previewItem.fileUrl}
          fileName={previewItem.fileName}
          entityKind={previewItem.entityKind}
          entityId={previewItem.entityId}
          telegramParts={previewItem.telegramParts}
          parts={previewItem.materialParts?.map((p) => ({
            id: p.id,
            label: p.partLabel || p.partFilename || p.fileName,
            fileName: p.partFilename || p.fileName,
            fileUrl: p.fileUrl,
          }))}
          onSelectPart={(partId) => {
            const next = previewItem.materialParts?.find((p) => p.id === partId);
            if (next) {
              setPreviewItem({
                title: next.partLabel ? `${next.title} — ${next.partLabel}` : next.title,
                description: next.description,
                fileType: next.fileType,
                fileUrl: next.fileUrl,
                fileName: next.partFilename || next.fileName,
                entityKind: 'material',
                entityId: next.id,
                telegramParts: next.telegramParts,
                materialParts: previewItem.materialParts,
              });
            }
          }}
        />
      )}
    </div>
  );
}
