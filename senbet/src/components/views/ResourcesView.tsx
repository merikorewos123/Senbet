import React, { useEffect, useMemo, useState } from 'react';
import {
  Download,
  Eye,
  FileSpreadsheet,
  FileText,
  Headphones,
  Layers,
  Plus,
  RotateCcw,
  Trash2,
  Upload,
  Video,
} from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { apiFetch, downloadAuthenticatedFile, getEntityDownloadUrl, getUploadConfig, uploadOriginalAndTelegramSegments, validateUploadFile, type UploadServerConfig } from '../../utils/api';
import {
  DIVISIONS,
  getDivisionLabel,
  getGradeLabel,
  GRADES,
  isAdminStaff,
  isLeadershipRole,
  ROLE_LABELS,
} from '../../utils/school';
import type { DivisionId, EducationalResource, ResourceType, UserRecord } from '../../types';
import { MediaPreviewModal } from '../MediaPreviewModal';
import { fuzzySearch } from '../../utils/fuzzySearch';

interface ResourcesViewProps {
  currentUser: UserRecord;
}

interface ResourceGroup {
  key: string;
  primary: EducationalResource;
  parts: EducationalResource[];
  isMultiPart: boolean;
}

function groupResources(items: EducationalResource[]): ResourceGroup[] {
  const map = new Map<string, EducationalResource[]>();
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

export function ResourcesView({ currentUser }: ResourcesViewProps) {
  const shouldReduceMotion = useReducedMotion();
  const [resources, setResources] = useState<EducationalResource[]>([]);
  const [loading, setLoading] = useState(true);
  const [typeFilter, setTypeFilter] = useState<'all' | ResourceType>('all');
  const [search, setSearch] = useState('');

  // Upload form
  const [showUpload, setShowUpload] = useState(false);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [targetDivision, setTargetDivision] = useState<'all' | DivisionId>('all');
  const [targetGrade, setTargetGrade] = useState<string>(
    currentUser.role === 'teacher' && currentUser.assignedGrade ? String(currentUser.assignedGrade) : ''
  );
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [uploadStatus, setUploadStatus] = useState('');
  const [uploadedBytes, setUploadedBytes] = useState(0);
  const [totalUploadBytes, setTotalUploadBytes] = useState(0);
  const [restoringId, setRestoringId] = useState<number | null>(null);
  const [uploadCfg, setUploadCfg] = useState<UploadServerConfig | null>(null);
  const [error, setError] = useState('');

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
  const isTeleCloudOnly = Boolean(!isTeleDriveActive && uploadCfg?.telecloudEnabled && uploadCfg?.permanentStorageProvider === 'TELECLOUD');

  // Preview modal
  const [previewState, setPreviewState] = useState<{
    item: EducationalResource;
    parts?: EducationalResource[];
  } | null>(null);

  const isReceiver = currentUser.role === 'student';
  const canUpload =
    isAdminStaff(currentUser.role) || ['teacher', 'dept_head'].includes(currentUser.role);

  async function loadResources() {
    setLoading(true);
    try {
      const data = await apiFetch<{ resources: EducationalResource[] }>('/api/resources');
      const validResources = Array.isArray(data?.resources)
        ? data.resources.filter((r): r is EducationalResource => Boolean(r && typeof r.id === 'number'))
        : [];
      setResources(validResources);
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadResources();
    getUploadConfig().then(setUploadCfg).catch(() => {});
  }, []);

  async function handleUpload(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    if (!file) {
      setError('እባክዎ PDF፣ Word/Excel/PPT፣ ኦዲዮ ወይም ቪዲዮ ፋይል ይምረጡ።');
      return;
    }

    const validationError = validateUploadFile(file, {
      allowLargeTelecloud: isTeleCloudActive,
      allowLargeTeledrive: isTeleDriveActive,
    });
    if (validationError) {
      setError(validationError);
      return;
    }

    setUploading(true);
    setUploadProgress(0);
    setUploadedBytes(0);
    setTotalUploadBytes(file.size);
    setUploadStatus(
      isTeleDriveActive
        ? 'ፋይሉን በTeleDrive በቋሚነት (የጫነው ተጠቃሚ እስኪሰርዘው ድረስ) በመጫን ላይ...'
        : isTeleCloudActive
        ? 'ሙሉ ፋይሉን በቀጥታ ወደ Ethio telecom TeleCloud በመጫን ላይ...'
        : 'ሙሉ ፋይሉን ወደ Google Drive እና Telegram በመጫን ላይ...'
    );

    try {
      const { splitWarning, telegramPartCount: _telegramPartCount, ...uploadedFile } = await uploadOriginalAndTelegramSegments(
        file,
        (percent, loaded, total, status) => {
          setUploadedBytes(loaded ?? Math.round((percent / 100) * file.size));
          setTotalUploadBytes(total ?? file.size);
          setUploadProgress(Math.min(96, percent));
          if (status) setUploadStatus(status);
        },
        {
          grade: targetGrade ? Number(targetGrade) : undefined,
          storageMode: 'both',
        }
      );

      setUploadedBytes(file.size);
      setUploadProgress(98);
      setUploadStatus('በማስመዝገብ ላይ...');
      const res = await apiFetch<{ resource?: EducationalResource }>('/api/resources', {
        method: 'POST',
        body: JSON.stringify({
          title,
          description,
          targetDivision,
          targetGrade: targetGrade || null,
          ...uploadedFile,
          groupId: null,
          partIndex: null,
          partLabel: null,
          partFilename: null,
        }),
      });

      setUploadProgress(100);
      if (res?.resource && typeof res.resource.id === 'number') {
        setResources((prev) => [
          res.resource!,
          ...prev.filter((r): r is EducationalResource => Boolean(r && typeof r.id === 'number')),
        ]);
      } else {
        await loadResources();
      }
      if (splitWarning) setError(splitWarning);
      setTitle('');
      setDescription('');
      setFile(null);
      setShowUpload(false);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setUploading(false);
      setUploadProgress(null);
      setUploadStatus('');
    }
  }

  async function handleDeleteGroup(parts: EducationalResource[]) {
    try {
      const ids = parts.map((p) => p.id);
      for (const id of ids) {
        await apiFetch(`/api/resources/${id}`, { method: 'DELETE' });
      }
      const deletedSet = new Set(ids);
      setResources((prev) => prev.filter((r) => r && !deletedSet.has(r.id)));
    } catch (err: any) {
      setError(err.message);
    }
  }

  async function handleRestoreFromTelegram(resource: EducationalResource) {
    if (!resource.restoreUrl) return;
    setError('');
    setRestoringId(resource.id);
    try {
      await downloadAuthenticatedFile(
        resource.restoreUrl,
        resource.partFilename || resource.fileName || `resource-${resource.id}`
      );
    } catch (err: any) {
      setError(err?.message || 'ከTelegram መመለስ አልተሳካም።');
    } finally {
      setRestoringId(null);
    }
  }

  const searchableGroups = useMemo(() => {
    const valid = resources.filter((r) => {
      if (!r || typeof r.id !== 'number') return false;
      return isReceiver || typeFilter === 'all' || r.resourceType === typeFilter;
    });
    return groupResources(valid);
  }, [resources, isReceiver, typeFilter]);

  const groupSearch = fuzzySearch(
    search,
    searchableGroups,
    (g) =>
      [
        g.primary.title,
        g.primary.description,
        !isReceiver ? g.primary.uploaderName : '',
        ...g.parts.map((p) => [p.partLabel, p.partFilename, p.fileName].filter(Boolean).join(' ')),
      ]
        .filter(Boolean)
        .join(' '),
    (g) => g.primary.title || g.primary.fileName || ''
  );
  const filteredGroups = search.trim() ? groupSearch.matches : searchableGroups;

  function renderIcon(type: ResourceType) {
    if (type === 'pdf') return <FileText className="h-3.5 w-3.5 text-amber-300" />;
    if (type === 'doc') return <FileSpreadsheet className="h-3.5 w-3.5 text-sky-300" />;
    if (type === 'audio') return <Headphones className="h-3.5 w-3.5 text-emerald-300" />;
    return <Video className="h-3.5 w-3.5 text-sky-300" />;
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-bold text-white">የትምህርት ግብአቶች (PDF፣ Word/Excel/PPT፣ ኦዲዮ እና ቪዲዮ)</h2>
          <p className="mt-0.5 text-xs text-white/70">
            {currentUser.role === 'student'
              ? `ለ${getGradeLabel(currentUser.assignedGrade)} እና ለሁሉም ክፍሎች የተለቀቁ የትምህርት መርጃዎች`
              : 'ዋናው ፋይል በGoogle Drive ቋሚ ይቀመጣል፤ ትልቅ PDF/Audio/Video በገጽ ወይም በጊዜ ተከፍለው ወደ Telegram ይላካሉ።'}
          </p>
        </div>

        {canUpload && (
          <button type="button" onClick={() => setShowUpload((v) => !v)} className="glass-btn-primary">
            <Plus className="h-4 w-4" />
            <span>{showUpload ? 'ቅጹን ዝጋ' : 'አዲስ ግብአት ጫን'}</span>
          </button>
        )}
      </div>

      {showUpload && canUpload && (
        <form onSubmit={handleUpload} className="glass-card rounded-2xl p-6 space-y-4">
          <div className="border-b border-white/15 pb-3">
            <h3 className="text-sm font-bold text-white">አዲስ የትምህርት ግብአት መጫኛ</h3>
            <p className="text-xs text-white/65">
              {isTeleCloudActive
                ? 'PDF፣ Office ሰነዶች፣ ምስሎች፣ Audio ወይም Video (እስከ 2 GB ሙሉ ፋይል በቀጥታ) ይምረጡ'
                : 'PDF፣ Word/Excel/PPT/ምስሎች (እስከ 70 MB) ወይም Audio / Video (እስከ 250 MB) ፋይል ይምረጡ'}
            </p>
            <p className="mt-1 text-[11px] text-amber-200/80">
              {isTeleDriveActive
                ? 'ፋይሉ በTeleDrive ውስጥ በቋሚነት ይቀመጣል — በ3 ሳምንት አይሰረዝም፤ የጫነው ተጠቃሚ እስኪሰርዘው ድረስ ይቆያል።'
                : isTeleCloudOnly
                ? 'ሙሉ ፋይሉ ሳይቆራረጥ በአንድ ላይ በEthio telecom TeleCloud Bucket ውስጥ ቋሚ ይቀመጣል።'
                : isTeleCloudActive
                ? 'ሙሉ ፋይሉ በEthio telecom TeleCloud ቋሚ ይቀመጣል፤ ለተጨማሪ ጥበቃ Telegram ድልድይም ይሰራል።'
                : 'ዋናው ፋይል በGoogle Drive (21 ቀን ጊዜያዊ) ይቀመጣል። ከ20 MiB በላይ PDF በገጽ፣ Audio/Video በጊዜ ይከፈላሉ፤ ሌሎች ትልቅ ቅርጸቶች Drive-only ይሆናሉ።'}
            </p>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-semibold text-white/80">የትምህርቱ ርዕስ</label>
              <input
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="ለምሳሌ፡ የመጽሐፍ ቅዱስ ጥናት ክፍል 2"
                className="glass-input mt-1.5 w-full px-3.5 py-2 text-sm"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-white/80">
                ፋይል ይምረጡ (PDF / Word / Excel / PPT / Audio / Video)
              </label>
              <input
                type="file"
                required
                accept=".pdf,.doc,.docx,.xls,.xlsx,.csv,.ppt,.pptx,.png,.jpg,.jpeg,.webp,audio/*,video/*"
                onChange={(e) => {
                  const selected = e.target.files?.[0] || null;
                  setFile(selected);
                  setError(
                    selected
                      ? validateUploadFile(selected, {
                          allowLargeTelecloud: isTeleCloudActive,
                          allowLargeTeledrive: isTeleDriveActive,
                        }) || ''
                      : ''
                  );
                  setUploadProgress(null);
                  setUploadedBytes(0);
                  setTotalUploadBytes(selected?.size || 0);
                  setUploadStatus('');
                }}
                className="glass-input mt-1.5 block w-full px-3 py-1.5 text-xs file:mr-3 file:rounded-lg file:border-0 file:bg-white file:px-3 file:py-1 file:text-xs file:font-semibold file:text-zinc-950"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-white/80">የሚደርስበት ክፍለ-ደረጃ</label>
              <select
                value={targetDivision}
                onChange={(e) => {
                  setTargetDivision(e.target.value as 'all' | DivisionId);
                  setTargetGrade('');
                }}
                className="glass-input mt-1.5 w-full px-3.5 py-2 text-sm"
              >
                <option value="all" className="bg-slate-900 text-white">
                  ሁሉም ክፍሎች (ወጣኒ፣ ማእከላዊ፣ ወጣት)
                </option>
                {DIVISIONS.map((d) => (
                  <option key={d.id} value={d.id} className="bg-slate-900 text-white">
                    {d.label} ({d.rangeLabel})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-white/80">የተወሰነ ክፍል (አማራጭ)</label>
              <select
                value={targetGrade}
                onChange={(e) => setTargetGrade(e.target.value)}
                className="glass-input mt-1.5 w-full px-3.5 py-2 text-sm"
              >
                <option value="" className="bg-slate-900 text-white">በክፍለ-ደረጃው ለሁሉም</option>
                {GRADES.map((g) => (
                  <option key={g} value={g} className="bg-slate-900 text-white">
                    {getGradeLabel(g)}
                  </option>
                ))}
              </select>
            </div>

            <div className="sm:col-span-2">
              <label className="block text-xs font-semibold text-white/80">አጭር ማብራሪያ</label>
              <textarea
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="ስለ ትምህርቱ አጭር መግለጫ..."
                className="glass-input mt-1.5 w-full px-3.5 py-2 text-sm"
              />
            </div>
          </div>

          {uploading && uploadProgress !== null && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs text-white/85">
                <span>
                  {uploadStatus || 'ፋይሉን በመጫን ላይ...'} · {(uploadedBytes / 1000000).toFixed(1)} /{' '}
                  {((totalUploadBytes || file?.size || 0) / 1000000).toFixed(1)} MB
                </span>
                <span className="font-mono font-semibold tabular-nums">{uploadProgress}%</span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-white/15">
                <div className="h-full rounded-full bg-amber-300 transition-all duration-200" style={{ width: `${uploadProgress}%` }} />
              </div>
            </div>
          )}

          {error && (
            <div className="rounded-xl border border-red-400/35 bg-red-950/60 px-3.5 py-2 text-xs text-red-100">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-3">
            <button type="button" onClick={() => setShowUpload(false)} className="glass-btn-secondary">
              ተወው
            </button>
            <button type="submit" disabled={uploading} className="glass-btn-primary">
              <Upload className="h-3.5 w-3.5" />
              <span>{uploading ? `በመጫን ላይ (${uploadProgress || 0}%)...` : 'ግብአቱን አስቀምጥ'}</span>
            </button>
          </div>
        </form>
      )}

      {/* Filter Toolbar */}
      <div className="glass-card flex flex-wrap items-center justify-between gap-4 rounded-2xl p-4">
        {!isReceiver ? (
          <div className="flex flex-wrap items-center gap-1 rounded-full border border-white/15 bg-white/10 p-1">
            {(['all', 'pdf', 'doc', 'audio', 'video'] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTypeFilter(t)}
                className={`rounded-full px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                  typeFilter === t ? 'bg-white text-zinc-950 shadow-xs' : 'text-white/75 hover:text-white'
                }`}
              >
                {t === 'all' ? 'ሁሉም' : t.toUpperCase()}
              </button>
            ))}
          </div>
        ) : (
          <p className="text-xs font-medium text-white/75">ለማውረድና ለመክፈት የተዘጋጁ ፋይሎች</p>
        )}

        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={isReceiver ? 'በፋይል ስም ወይም በመግለጫ ፈልግ...' : 'በርዕስ ወይም በመምህር ስም ፈልግ...'}
          className="glass-input w-full max-w-xs px-3.5 py-2 text-xs"
        />
      </div>

      {!showUpload && error && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-red-400/35 bg-red-950/60 px-3.5 py-2 text-xs text-red-100">
          <span>{error}</span>
          <button type="button" onClick={() => setError('')} className="text-red-200 underline hover:text-white">
            ዝጋ
          </button>
        </div>
      )}

      {search.trim() && groupSearch.suggestion && !groupSearch.exactMatch && (
        <p className="px-1 text-xs text-amber-100/90" role="status">
          ምናልባት ይህን ፈልገው ይሆን?{' '}
          <button
            type="button"
            onClick={() => setSearch(groupSearch.suggestion || '')}
            className="font-semibold text-amber-300 underline decoration-amber-300/60 underline-offset-2 hover:text-amber-200"
          >
            {groupSearch.suggestion}
          </button>
        </p>
      )}

      {/* Resource List */}
      {loading ? (
        <div className="glass-card rounded-2xl p-10 text-center text-sm text-white/70">የትምህርት ግብአቶችን በመጫን ላይ...</div>
      ) : filteredGroups.length === 0 ? (
        <div className="glass-card rounded-2xl p-10 text-center">
          <p className="text-sm font-medium text-white">ምንም የትምህርት ግብአት አልተገኘም።</p>
          <p className="mt-1 text-xs text-white/65">
            {canUpload
              ? 'ከላይ "አዲስ ግብአት ጫን" የሚለውን በመጫን PDF፣ Office፣ Audio ወይም Video ያስገቡ።'
              : 'መምህራን አዲስ ግብአት ሲለቁ እዚህ ይታያሉ።'}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {filteredGroups.map((group) => {
            const item = group.primary;
            const downloadHref = getEntityDownloadUrl('resource', item.id, item.fileUrl, item.fileName);
            const isTeleDriveGroup = group.parts.some(
              (p) => Boolean(p.teledriveBackedUp || p.providerId === 'TELEDRIVE' || p.storageMode === 'teledrive' || p.teledriveFileId)
            );
            const canDelete = isTeleDriveGroup
              ? group.parts.every((p) => Number(p.uploadedBy) === Number(currentUser.id))
              : isLeadershipRole(currentUser.role) || group.parts.every((p) => p.uploadedBy === currentUser.id);
            const actionLabel =
              item.resourceType === 'pdf' ? 'ክፈት' : item.resourceType === 'doc' ? 'ይመልከቱ' : 'አጫውት';

            return (
              <motion.div
                key={group.key}
                whileHover={shouldReduceMotion ? undefined : { y: -4 }}
                transition={{ duration: 0.16 }}
                className="glass-card flex flex-col justify-between gap-4 rounded-2xl p-5"
              >
                <div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-white/70">
                    {renderIcon(item.resourceType)}
                    <span className="font-semibold text-white">{item.resourceType.toUpperCase()}</span>
                    {!isReceiver && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>
                          {item.targetGrade ? getGradeLabel(item.targetGrade) : getDivisionLabel(item.targetDivision)}
                        </span>
                      </>
                    )}
                    {group.isMultiPart && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="inline-flex items-center gap-1 font-semibold text-amber-200">
                          <Layers className="h-3 w-3" />
                          {group.parts.length} ክፍሎች
                        </span>
                      </>
                    )}
                  </div>

                  <h3 className="mt-2 text-base font-bold text-white">{item.title}</h3>
                  {!group.isMultiPart && item.fileName && (
                    <p className="mt-0.5 truncate text-xs text-white/65">{item.fileName}</p>
                  )}
                  {item.description && (
                    <p className="mt-1.5 text-xs leading-relaxed text-white/75">{item.description}</p>
                  )}

                  {!isReceiver && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                      {(item.teledriveBackedUp || item.providerId === 'TELEDRIVE' || item.storageMode === 'teledrive' || item.teledriveFileId) && (
                        <span className="rounded-md border border-indigo-400/40 bg-indigo-500/20 px-2 py-0.5 text-[10px] font-semibold text-indigo-200">
                          TeleDrive ✓ (ቋሚ)
                        </span>
                      )}
                      {(item.telecloudBackedUp || item.telecloudObjectKey) && (
                        <span className="rounded-md border border-teal-400/40 bg-teal-500/15 px-2 py-0.5 text-[10px] font-semibold text-teal-200">
                          TeleCloud ✓
                        </span>
                      )}
                      <span
                        className={`rounded-md px-2 py-0.5 text-[10px] font-semibold ${
                          item.driveBackedUp
                            ? 'border border-emerald-400/35 bg-emerald-500/15 text-emerald-200'
                            : 'border border-white/15 bg-white/10 text-white/65'
                        }`}
                      >
                        {item.driveBackedUp ? 'Drive ✓' : 'Drive —'}
                      </span>
                      <span
                        className={`rounded-md px-2 py-0.5 text-[10px] font-semibold ${
                          item.telegramBackedUp || item.telegramBackedUpAt
                            ? 'border border-emerald-400/35 bg-emerald-500/15 text-emerald-200'
                            : 'border border-amber-400/30 bg-amber-500/15 text-amber-200'
                        }`}
                      >
                        {item.telegramBackedUp || item.telegramBackedUpAt ? 'Telegram ✓' : 'Telegram Pending'}
                      </span>
                    </div>
                  )}

                  {group.isMultiPart && (
                    <div className="mt-3 flex flex-wrap gap-2">
                      {group.parts.map((part) => {
                        const partName = part.partFilename || part.fileName;
                        const partLabel = part.partLabel || partName;
                        const partDownloadHref = getEntityDownloadUrl('resource', part.id, part.fileUrl, partName);
                        return (
                          <div
                            key={part.id}
                            className="inline-flex items-center overflow-hidden rounded-xl border border-white/20 bg-white/10"
                          >
                            <button
                              type="button"
                              onClick={() => setPreviewState({ item: part, parts: group.parts })}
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
                    <div className="text-[11px] text-white/65">
                      <span>{item.uploaderName}</span>
                      <span aria-hidden="true"> · </span>
                      <span>{ROLE_LABELS[item.uploaderRole] || item.uploaderRole}</span>
                    </div>
                  ) : (
                    <span />
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    {!group.isMultiPart && (
                      <>
                        <button
                          type="button"
                          onClick={() => setPreviewState({ item })}
                          className="glass-btn-primary px-3 py-1.5"
                        >
                          <Eye className="h-3.5 w-3.5" />
                          <span>{actionLabel}</span>
                        </button>
                        <a href={downloadHref} download={item.fileName} className="glass-btn-secondary px-3 py-1.5">
                          <Download className="h-3.5 w-3.5" />
                          <span>አውርድ</span>
                        </a>
                      </>
                    )}
                    {!isReceiver && item.restoreUrl && (
                      <button
                        type="button"
                        onClick={() => handleRestoreFromTelegram(item)}
                        disabled={restoringId === item.id}
                        className="glass-btn-secondary px-2.5 py-1.5 text-[11px]"
                        title="Restore from Telegram"
                      >
                        <RotateCcw className="h-3 w-3" />
                        <span>{restoringId === item.id ? 'በመመለስ ላይ...' : 'Restore from Telegram'}</span>
                      </button>
                    )}
                    {!isReceiver && canDelete && (
                      <button
                        type="button"
                        onClick={() => handleDeleteGroup(group.parts)}
                        className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-red-400/30 bg-red-500/15 text-red-200 hover:bg-red-500/30"
                        aria-label="ሰርዝ"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              </motion.div>
            );
          })}
        </div>
      )}

      {previewState && (
        <MediaPreviewModal
          isOpen={true}
          onClose={() => setPreviewState(null)}
          title={
            previewState.item.partLabel
              ? `${previewState.item.title} — ${previewState.item.partLabel}`
              : previewState.item.title
          }
          description={previewState.item.description}
          fileType={previewState.item.resourceType}
          fileUrl={previewState.item.fileUrl}
          fileName={previewState.item.partFilename || previewState.item.fileName}
          entityKind="resource"
          entityId={previewState.item.id}
          telegramParts={previewState.item.telegramParts}
          parts={previewState.parts?.map((p) => ({
            id: p.id,
            label: p.partLabel || p.partFilename || p.fileName,
            fileName: p.partFilename || p.fileName,
            fileUrl: p.fileUrl,
          }))}
          onSelectPart={(partId) => {
            const next = previewState.parts?.find((p) => p.id === partId);
            if (next) setPreviewState({ item: next, parts: previewState.parts });
          }}
        />
      )}
    </div>
  );
}
