import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Pause,
  Play,
  RotateCcw,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react';
import { useBackgroundUploads } from '../contexts/BackgroundUploadContext';
import { formatBytes, formatEta, formatSpeed } from '../utils/api';
import type { BackgroundUploadJob, BackgroundUploadKind } from '../types';
import type { WorkspaceTabId } from './WorkspaceLayout';

interface BackgroundUploadTrayProps {
  onNavigateTab: (tab: WorkspaceTabId) => void;
}

const KIND_LABELS: Record<BackgroundUploadKind, string> = {
  report: 'ሪፖርት · Report',
  material: 'የክፍል ግብአት · Material',
  resource: 'የትምህርት ግብአት · Resource',
};

const ACTIVE_STATUSES = new Set<BackgroundUploadJob['status']>([
  'queued',
  'preparing',
  'uploading',
  'retrying',
  'throttled',
  'committing',
]);

function getTargetTabForKind(kind: BackgroundUploadKind): WorkspaceTabId {
  return kind === 'resource' ? 'resources' : 'departments';
}

export function BackgroundUploadTray({ onNavigateTab }: BackgroundUploadTrayProps) {
  const { jobs, pauseJob, resumeJob, retryJob, cancelJob, clearCompletedJobs } =
    useBackgroundUploads();
  const [expanded, setExpanded] = useState(false);

  if (jobs.length === 0) return null;

  const activeJobs = jobs.filter((j) =>
    ['queued', 'preparing', 'uploading', 'retrying', 'throttled', 'committing'].includes(j.status)
  );
  const doneJobs = jobs.filter((j) => j.status === 'done');
  const errorJobs = jobs.filter((j) => j.status === 'error');

  const totalBytesAll = activeJobs.reduce((acc, j) => acc + j.totalBytes, 0);
  const uploadedBytesAll = activeJobs.reduce((acc, j) => acc + j.uploadedBytes, 0);
  const combinedSpeed = activeJobs.reduce((acc, j) => acc + (j.speedBytesPerSec || 0), 0);
  const overallPercent =
    activeJobs.length > 0
      ? totalBytesAll > 0
        ? Math.min(99, Math.round((uploadedBytesAll / totalBytesAll) * 100))
        : Math.round(activeJobs.reduce((acc, j) => acc + j.percent, 0) / activeJobs.length)
      : 100;
  const overallEta =
    combinedSpeed > 1024 && totalBytesAll > uploadedBytesAll
      ? Math.ceil((totalBytesAll - uploadedBytesAll) / combinedSpeed)
      : null;

  const renderStatusLabel = (job: BackgroundUploadJob) => {
    if (job.status === 'done') return 'ተጠናቋል · Done';
    if (job.status === 'error') return 'አልተሳካም · Failed';
    if (job.status === 'paused') return 'ቆሟል · Paused';
    if (job.status === 'throttled') return 'ፍጥነት ገደብ · Auto-resuming';
    if (job.status === 'retrying') return 'በመድገም ላይ · Retrying';
    if (job.status === 'committing') return 'በማስቀመጥ ላይ · Saving';
    if (job.status === 'preparing') return 'በዝግጅት ላይ · Preparing';
    return 'በመጫን ላይ · Uploading';
  };

  return (
    <aside
      aria-label="Background uploads tray"
      className="fixed bottom-3 right-3 left-3 z-40 sm:left-auto sm:w-[400px]"
    >
      <div className="glass-window overflow-hidden rounded-2xl border border-white/20 shadow-lg">
        {/* Compact Summary Header (keeps mobile collapsed height <= ~56px) */}
        <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
            aria-expanded={expanded}
          >
            <span
              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border ${
                errorJobs.length > 0 && activeJobs.length === 0
                  ? 'border-rose-400/40 bg-rose-500/15 text-rose-200'
                  : activeJobs.length > 0
                    ? 'border-amber-300/40 bg-amber-500/15 text-amber-200'
                    : 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200'
              }`}
            >
              {errorJobs.length > 0 && activeJobs.length === 0 ? (
                <AlertTriangle className="h-4 w-4" />
              ) : activeJobs.length > 0 ? (
                <UploadCloud className="h-4 w-4" />
              ) : (
                <CheckCircle2 className="h-4 w-4" />
              )}
            </span>

            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 text-xs font-semibold text-white">
                <span className="truncate">
                  {activeJobs.length > 0
                    ? `በጀርባ በመጫን ላይ (${activeJobs.length})`
                    : errorJobs.length > 0
                      ? `ያልተሳካ መጫን (${errorJobs.length})`
                      : `ተጠናቋል (${doneJobs.length})`}
                </span>
                {activeJobs.length > 0 && (
                  <span className="font-mono text-[11px] tabular-nums text-amber-200">
                    {overallPercent}%
                  </span>
                )}
              </div>

              <div className="truncate text-[11px] font-mono tabular-nums text-white/65">
                {activeJobs.length > 0 ? (
                  <>
                    {combinedSpeed > 0 ? formatSpeed(combinedSpeed) : 'በማገናኘት ላይ'}
                    {overallEta ? ` · ${formatEta(overallEta)}` : ''}
                  </>
                ) : (
                  <span>
                    {doneJobs.length > 0
                      ? `${doneJobs.length} ፋይል በተሳካ ሁኔታ ተልኳል`
                      : 'ዝርዝሩን ለማየት ይንኩ'}
                  </span>
                )}
              </div>
            </div>
          </button>

          <div className="flex shrink-0 items-center gap-1">
            {doneJobs.length > 0 && activeJobs.length === 0 && !expanded && (
              <button
                type="button"
                onClick={clearCompletedJobs}
                title="የተጠናቀቁትን አጽዳ"
                aria-label="Clear finished uploads"
                className="inline-flex h-8 items-center rounded-lg border border-white/15 bg-white/10 px-2 text-[11px] font-medium text-white/80 hover:bg-white/20 whitespace-nowrap shrink-0"
              >
                አጽዳ
              </button>
            )}
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              aria-label={expanded ? 'Collapse uploads' : 'Expand uploads'}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-white/15 bg-white/10 text-white/85 hover:bg-white/20"
            >
              {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronUp className="h-4 w-4" />}
            </button>
          </div>
        </div>

        {/* Thin Progress Track while collapsed */}
        {!expanded && activeJobs.length > 0 && (
          <div className="h-1 w-full bg-white/10">
            <div
              className="h-full bg-amber-300 transition-all duration-150"
              style={{ width: `${Math.max(3, overallPercent)}%` }}
            />
          </div>
        )}

        {/* Expanded Job Queue Panel */}
        {expanded && (
          <div className="max-h-[52vh] space-y-2.5 overflow-y-auto border-t border-white/15 p-3">
            {jobs.map((job) => {
              const isJobActive = ACTIVE_STATUSES.has(job.status);
              const targetTab = getTargetTabForKind(job.kind);

              return (
                <div
                  key={job.id}
                  className="rounded-xl border border-white/15 bg-white/[0.04] p-3 space-y-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-[11px] text-white/60">
                        <span>{KIND_LABELS[job.kind]}</span>
                        <span aria-hidden="true">·</span>
                        <span
                          className={
                            job.status === 'done'
                              ? 'text-emerald-300'
                              : job.status === 'error'
                                ? 'text-rose-300'
                                : job.status === 'throttled' || job.status === 'retrying'
                                  ? 'text-amber-300'
                                  : 'text-white/80'
                          }
                        >
                          {renderStatusLabel(job)}
                        </span>
                      </div>
                      <p className="mt-0.5 truncate text-xs font-bold text-white" title={job.title}>
                        {job.title}
                      </p>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {job.status === 'done' && (
                        <button
                          type="button"
                          onClick={() => onNavigateTab(targetTab)}
                          className="inline-flex h-7 items-center gap-1 rounded-lg border border-emerald-400/35 bg-emerald-500/15 px-2 text-[11px] font-medium text-emerald-100 hover:bg-emerald-500/25 whitespace-nowrap shrink-0"
                        >
                          <span>ክፈት</span>
                          <ArrowUpRight className="h-3 w-3" />
                        </button>
                      )}

                      {isJobActive && job.canPauseResume && job.status !== 'committing' && (
                        <button
                          type="button"
                          onClick={() => pauseJob(job.id)}
                          title="አቁም (Pause)"
                          aria-label={`Pause ${job.title}`}
                          className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-white/15 bg-white/10 text-white/85 hover:bg-white/20"
                        >
                          <Pause className="h-3.5 w-3.5" />
                        </button>
                      )}

                      {job.status === 'paused' && (
                        <button
                          type="button"
                          onClick={() => resumeJob(job.id)}
                          title="ቀጥል (Resume)"
                          aria-label={`Resume ${job.title}`}
                          className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-amber-300/35 bg-amber-500/15 text-amber-100 hover:bg-amber-500/25"
                        >
                          <Play className="h-3.5 w-3.5" />
                        </button>
                      )}

                      {job.status === 'error' && (
                        <button
                          type="button"
                          onClick={() => retryJob(job.id)}
                          title="እንደገና ሞክር (Retry)"
                          aria-label={`Retry ${job.title}`}
                          className="inline-flex h-7 items-center gap-1 rounded-lg border border-rose-300/40 bg-rose-500/20 px-2 text-[11px] font-medium text-rose-100 hover:bg-rose-500/30 whitespace-nowrap shrink-0"
                        >
                          <RotateCcw className="h-3 w-3" />
                          <span>ድገም</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => cancelJob(job.id)}
                        title={isJobActive ? 'ሰርዝ (Cancel)' : 'አስወግድ'}
                        aria-label={`Remove ${job.title}`}
                        className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-white/15 bg-white/10 text-white/75 hover:bg-white/20 hover:text-rose-200"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Quantitative Progress & Honest Network Readout */}
                  <div className="space-y-1">
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                      <div
                        className={`h-full rounded-full transition-all duration-150 ${
                          job.status === 'done'
                            ? 'bg-emerald-400'
                            : job.status === 'error'
                              ? 'bg-rose-400'
                              : 'bg-amber-300'
                        }`}
                        style={{ width: `${job.status === 'done' ? 100 : Math.max(2, job.percent)}%` }}
                      />
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-white/70 font-mono tabular-nums">
                      <span>
                        {job.percent}%
                        {job.totalBytes > 0 && ` · ${formatBytes(job.uploadedBytes)} / ${formatBytes(job.totalBytes)}`}
                      </span>
                      <span>
                        {job.speedBytesPerSec > 0 ? formatSpeed(job.speedBytesPerSec) : ''}
                        {job.etaSeconds ? ` · ${formatEta(job.etaSeconds)}` : ''}
                      </span>
                    </div>

                    {(job.networkHint || job.statusDetail) && job.status !== 'done' && job.status !== 'error' && (
                      <p className="truncate text-[11px] text-white/60">
                        {job.networkHint ? `${job.networkHint} · ` : ''}
                        {job.statusDetail}
                      </p>
                    )}

                    {job.errorMessage && (
                      <p className="break-words text-[11px] leading-snug text-rose-200">
                        {job.errorMessage}
                      </p>
                    )}
                  </div>
                </div>
              );
            })}

            {doneJobs.length > 0 && (
              <div className="flex justify-end pt-1">
                <button
                  type="button"
                  onClick={clearCompletedJobs}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/10 px-2.5 py-1 text-[11px] font-medium text-white/80 hover:bg-white/20 whitespace-nowrap shrink-0"
                >
                  <Trash2 className="h-3 w-3" />
                  <span>የተጠናቀቁትን አጽዳ ({doneJobs.length})</span>
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
