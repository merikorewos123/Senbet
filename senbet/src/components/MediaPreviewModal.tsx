import { useEffect, useState } from 'react';
import { Download, FileSpreadsheet, FileText, Headphones, Video, X } from 'lucide-react';
import {
  downloadAuthenticatedFile,
  getEntityDownloadUrl,
  getEntityPreviewUrl,
  getFileDownloadUrl,
  getStoredToken,
  type FileEntityKind,
} from '../utils/api';
import type { ResourceType, TelegramPartInfo } from '../types';

interface MediaPreviewPart {
  id: number;
  label: string;
  fileName: string;
  fileUrl: string;
}

interface MediaPreviewModalProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  fileType: ResourceType;
  fileUrl: string;
  fileName: string;
  entityKind?: FileEntityKind;
  entityId?: number | string;
  parts?: MediaPreviewPart[];
  telegramParts?: TelegramPartInfo[];
  onSelectPart?: (partId: number) => void;
}

function isImageFileName(name: string): boolean {
  const ext = name.toLowerCase().split('.').pop() || '';
  return ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext);
}

export function MediaPreviewModal({
  isOpen,
  onClose,
  title,
  description,
  fileType,
  fileUrl,
  fileName,
  entityKind,
  entityId,
  parts,
  telegramParts,
  onSelectPart,
}: MediaPreviewModalProps) {
  const [selectedTgPart, setSelectedTgPart] = useState<number | null>(null);
  const [authBlobUrl, setAuthBlobUrl] = useState<string>('');
  const [authMediaLoading, setAuthMediaLoading] = useState(false);
  const [authMediaError, setAuthMediaError] = useState('');

  useEffect(() => {
    setSelectedTgPart(null);
  }, [entityId, fileUrl]);

  const hasTelegramParts = !parts && Array.isArray(telegramParts) && telegramParts.length > 0;
  const activeTgPart =
    hasTelegramParts && selectedTgPart !== null
      ? telegramParts!.find((p) => p.partIndex === selectedTgPart) || null
      : null;

  const activeFileName = activeTgPart ? activeTgPart.partFilename : fileName;
  const downloadHref = activeTgPart
    ? activeTgPart.downloadUrl
    : entityKind && entityId
    ? getEntityDownloadUrl(entityKind, entityId, fileUrl, fileName)
    : getFileDownloadUrl(fileUrl, fileName);
  const rawPreviewSrc = activeTgPart
    ? activeTgPart.previewUrl
    : getEntityPreviewUrl(entityKind, entityId, fileUrl);

  const requiresBearerPreview = isOpen && entityKind === 'message' && Boolean(rawPreviewSrc);

  useEffect(() => {
    if (!requiresBearerPreview) {
      setAuthBlobUrl('');
      setAuthMediaLoading(false);
      setAuthMediaError('');
      return;
    }

    let cancelled = false;
    let createdUrl = '';
    setAuthMediaLoading(true);
    setAuthMediaError('');
    setAuthBlobUrl('');

    const token = getStoredToken();
    fetch(rawPreviewSrc, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        if (cancelled) return;
        createdUrl = URL.createObjectURL(blob);
        setAuthBlobUrl(createdUrl);
      })
      .catch(() => {
        if (!cancelled) setAuthMediaError('ፋይሉን መጫን አልተቻለም። እባክዎ «አውርድ» ይጠቀሙ።');
      })
      .finally(() => {
        if (!cancelled) setAuthMediaLoading(false);
      });

    return () => {
      cancelled = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [requiresBearerPreview, rawPreviewSrc]);

  if (!isOpen) return null;

  const previewSrc = requiresBearerPreview ? authBlobUrl : rawPreviewSrc;
  const isDocImage = fileType === 'doc' && isImageFileName(activeFileName);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 backdrop-blur-md"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div className="glass-window flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-[24px]">
        <div className="flex items-center justify-between gap-4 border-b border-white/15 px-6 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs text-white/70">
              {fileType === 'pdf' && <FileText className="h-3.5 w-3.5 text-amber-300" />}
              {fileType === 'doc' && <FileSpreadsheet className="h-3.5 w-3.5 text-amber-300" />}
              {fileType === 'audio' && <Headphones className="h-3.5 w-3.5 text-amber-300" />}
              {fileType === 'video' && <Video className="h-3.5 w-3.5 text-amber-300" />}
              <span className="font-semibold text-amber-200">{fileType.toUpperCase()}</span>
              <span aria-hidden="true">·</span>
              <span className="truncate">{activeFileName}</span>
            </div>
            <h3 className="mt-0.5 truncate text-lg font-semibold text-white">{title}</h3>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {entityKind === 'message' ? (
              <button
                type="button"
                onClick={() => downloadAuthenticatedFile(downloadHref, activeFileName)}
                className="glass-btn-secondary px-3.5 py-2"
              >
                <Download className="h-3.5 w-3.5" />
                <span>አውርድ</span>
              </button>
            ) : (
              <a
                href={downloadHref}
                download={activeFileName}
                className="glass-btn-secondary px-3.5 py-2"
              >
                <Download className="h-3.5 w-3.5" />
                <span>አውርድ</span>
              </a>
            )}
            <button
              type="button"
              onClick={onClose}
              className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-white/20 bg-white/10 text-white/80 transition-colors hover:bg-white/20 hover:text-white"
              aria-label="ዝጋ"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto bg-slate-950/35 p-6">
          {description && (
            <p className="mb-4 text-sm leading-relaxed text-white/80">{description}</p>
          )}

          {parts && parts.length > 1 && onSelectPart && (
            <div className="mb-4 flex flex-wrap items-center gap-2 rounded-2xl border border-white/15 bg-white/5 p-3">
              <span className="text-[11px] font-semibold text-white/70 mr-1">ክፍሎች / Parts:</span>
              {parts.map((part) => {
                const active = part.id === entityId;
                return (
                  <button
                    key={part.id}
                    type="button"
                    onClick={() => onSelectPart(part.id)}
                    className={`rounded-xl px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-amber-300 text-zinc-950 shadow-sm'
                        : 'border border-white/20 bg-white/10 text-white/85 hover:bg-white/20'
                    }`}
                  >
                    {part.label}
                  </button>
                );
              })}
            </div>
          )}

          {hasTelegramParts && telegramParts!.length > 1 && (
            <div className="mb-4 flex flex-wrap items-center gap-2 rounded-2xl border border-white/15 bg-white/5 p-3">
              <span className="text-[11px] font-semibold text-white/70 mr-1">ማጫወቻ / ክፍሎች:</span>
              <button
                type="button"
                onClick={() => setSelectedTgPart(null)}
                className={`rounded-xl px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                  selectedTgPart === null
                    ? 'bg-amber-300 text-zinc-950 shadow-sm'
                    : 'border border-white/20 bg-white/10 text-white/85 hover:bg-white/20'
                }`}
              >
                ሙሉ ፋይል / Full
              </button>
              {telegramParts!.map((part) => {
                const active = selectedTgPart === part.partIndex;
                return (
                  <button
                    key={part.partIndex}
                    type="button"
                    onClick={() => setSelectedTgPart(part.partIndex)}
                    className={`rounded-xl px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-amber-300 text-zinc-950 shadow-sm'
                        : 'border border-white/20 bg-white/10 text-white/85 hover:bg-white/20'
                    }`}
                  >
                    {part.partLabel}
                  </button>
                );
              })}
            </div>
          )}

          {requiresBearerPreview && authMediaLoading && (
            <div className="glass-card rounded-2xl p-8 text-center text-xs text-white/75">
              ፋይሉ በመጫን ላይ ነው...
            </div>
          )}

          {requiresBearerPreview && authMediaError && (
            <div className="rounded-2xl border border-rose-400/35 bg-rose-950/55 p-6 text-center text-xs text-rose-100">
              {authMediaError}
            </div>
          )}

          {fileType === 'pdf' && (!requiresBearerPreview || Boolean(previewSrc)) && (
            <div className="overflow-hidden rounded-2xl border border-white/20 bg-white">
              <iframe
                key={previewSrc}
                src={previewSrc}
                title={title}
                sandbox="allow-same-origin"
                className="h-[60vh] w-full"
              />
            </div>
          )}

          {fileType === 'doc' && isDocImage && (!requiresBearerPreview || Boolean(previewSrc)) && (
            <div className="flex justify-center overflow-hidden rounded-2xl border border-white/20 bg-slate-950/60 p-4">
              <img
                src={previewSrc}
                alt={activeFileName}
                loading="lazy"
                decoding="async"
                className="max-h-[60vh] rounded-xl object-contain"
              />
            </div>
          )}

          {fileType === 'doc' && !isDocImage && (
            <div className="glass-card flex flex-col items-center justify-center rounded-2xl px-6 py-12 text-center">
              <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-full border border-amber-300/30 bg-amber-400/20 text-amber-200">
                <FileSpreadsheet className="h-7 w-7" />
              </div>
              <p className="text-sm font-semibold text-white">{activeFileName}</p>
              <p className="mt-1 max-w-md text-xs text-white/70">
                ይህ የWord / Excel / PowerPoint ሰነድ በGoogle Drive እና በTelegram ተቀምጧል። በመሳሪያዎ ላይ ለመክፈት ከዚህ በታች ያለውን «አውርድ» ይጫኑ።
              </p>
              {entityKind === 'message' ? (
                <button
                  type="button"
                  onClick={() => downloadAuthenticatedFile(downloadHref, activeFileName)}
                  className="glass-btn-primary mt-5 px-5"
                >
                  <Download className="h-4 w-4" />
                  <span>ሰነዱን አውርድ ({activeFileName})</span>
                </button>
              ) : (
                <a
                  href={downloadHref}
                  download={activeFileName}
                  className="glass-btn-primary mt-5 px-5"
                >
                  <Download className="h-4 w-4" />
                  <span>ሰነዱን አውርድ ({activeFileName})</span>
                </a>
              )}
            </div>
          )}

          {fileType === 'audio' && (!requiresBearerPreview || Boolean(previewSrc)) && (
            <div className="glass-card flex flex-col items-center justify-center rounded-2xl px-6 py-12">
              <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-full border border-amber-300/30 bg-amber-400/20 text-amber-200">
                <Headphones className="h-7 w-7" />
              </div>
              <p className="mb-4 text-sm font-medium text-white">{activeFileName}</p>
              <audio
                key={previewSrc}
                controls
                src={previewSrc}
                className="w-full max-w-lg"
              />
            </div>
          )}

          {fileType === 'video' && (!requiresBearerPreview || Boolean(previewSrc)) && (
            <div className="overflow-hidden rounded-2xl border border-white/20 bg-zinc-950">
              <video
                key={previewSrc}
                controls
                src={previewSrc}
                className="max-h-[60vh] w-full"
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
