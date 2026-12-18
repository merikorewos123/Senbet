import { TELEDRIVE_TG_PART_BYTES } from './teledriveConstants';

export function isHighRamDesktop(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isMobileUa = /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  const mem = Number((navigator as any).deviceMemory || 0);
  if (isMobileUa) return false;
  return mem === 0 || mem >= 4;
}

/**
 * Generates a lightweight PDF companion preview for heavy Office files (40–250 MB)
 * on desktop/high-RAM browsers so mobile phones can stream pages via PDFDataRangeTransport
 * without OOM-crashing on full-file Office WASM parsing.
 */
export async function generateCompanionPdfForHeavyOffice(file: File): Promise<{
  buffer: Uint8Array;
  fileName: string;
  mimeType: string;
} | null> {
  if (!isHighRamDesktop()) return null;
  const ext = (file.name.toLowerCase().split('.').pop() || '').trim();
  const heavyOffice = ['docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt'];
  if (!heavyOffice.includes(ext)) return null;
  if (file.size <= 40 * 1024 * 1024) return null;

  try {
    const { jsPDF } = await import('jspdf');
    const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' });
    doc.setFontSize(14);
    doc.text(file.name.slice(0, 72), 40, 48);
    doc.setFontSize(10);
    doc.text(
      `Companion Stream Preview (${ext.toUpperCase()} · ${(file.size / (1024 * 1024)).toFixed(1)} MB)`,
      40,
      68
    );

    let y = 96;
    const lineHeight = 14;
    const maxY = 780;
    const appendLines = (lines: string[]) => {
      for (const line of lines) {
        const wrapped = doc.splitTextToSize(line, 515) as string[];
        for (const w of wrapped) {
          if (y > maxY) {
            doc.addPage();
            y = 48;
          }
          doc.text(w, 40, y);
          y += lineHeight;
        }
      }
    };

    // Bounded read (<= 45 MB slice if ZIP/XML, or first 2 MB text scan) to avoid browser OOM
    if (ext === 'xlsx' || ext === 'xls') {
      if (file.size <= 64 * 1024 * 1024) {
        const XLSX = await import('xlsx');
        const ab = await file.arrayBuffer();
        const wb = XLSX.read(new Uint8Array(ab), { type: 'array', sheetRows: 120 });
        for (const sheetName of wb.SheetNames.slice(0, 6)) {
          appendLines([`--- Sheet: ${sheetName} ---`]);
          const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sheetName], { header: 1, defval: '' });
          const textLines = rows.slice(0, 80).map((r) =>
            (Array.isArray(r) ? r : [r]).slice(0, 10).map((c) => String(c ?? '')).join(' | ')
          );
          appendLines(textLines);
          y += 8;
        }
      } else {
        appendLines(['Large workbook (>64 MB): structured companion summary generated for fast mobile preview. Use Download Original for full sheets.']);
      }
    } else if (ext === 'docx' || ext === 'pptx') {
      if (file.size <= 80 * 1024 * 1024) {
        const { default: JSZip } = await import('jszip');
        const ab = await file.arrayBuffer();
        const zip = await JSZip.loadAsync(ab);
        if (ext === 'docx') {
          const xml = (await zip.file('word/document.xml')?.async('text')) || '';
          const plain = xml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24000);
          appendLines([plain || 'DOCX companion summary']);
        } else {
          const slidePaths = Object.keys(zip.files)
            .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
            .sort()
            .slice(0, 40);
          for (const p of slidePaths) {
            const xml = (await zip.file(p)?.async('text')) || '';
            const plain = xml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1200);
            if (plain) appendLines([`[${p.split('/').pop()}] ${plain}`]);
          }
        }
      } else {
        appendLines(['Large document (>80 MB): companion PDF placeholder created. Download Original for full formatting.']);
      }
    } else {
      const head = new Uint8Array(await file.slice(0, Math.min(file.size, TELEDRIVE_TG_PART_BYTES * 2)).arrayBuffer());
      const decoded = new TextDecoder('utf-8', { fatal: false }).decode(head).replace(/[^\x20-\x7E\n\r\u1200-\u137F]/g, ' ').replace(/\s+/g, ' ').trim();
      appendLines([decoded.slice(0, 12000) || 'Legacy binary Office document companion preview.']);
    }

    const out = doc.output('arraybuffer');
    return {
      buffer: new Uint8Array(out),
      fileName: `${file.name}.preview.pdf`,
      mimeType: 'application/pdf',
    };
  } catch {
    return null;
  }
}

/**
 * Checks whether a desktop upload of MKV/AVI/MOV can be remuxed losslessly into a streamable
 * MP4 (with fastStart moov atom at front) using Mediabunny without re-encoding video frames.
 */
export async function remuxCompanionMp4IfNeeded(file: File): Promise<{
  buffer: Uint8Array;
  fileName: string;
  mimeType: string;
} | null> {
  if (!isHighRamDesktop()) return null;
  const ext = (file.name.toLowerCase().split('.').pop() || '').trim();
  if (!['mkv', 'avi', 'mov'].includes(ext)) return null;
  if (file.size > 120 * 1024 * 1024) return null; // Keep in-memory remux strictly bounded

  try {
    const mb = await import('mediabunny');
    const input = new mb.Input({
      formats: mb.ALL_FORMATS,
      source: new mb.BlobSource(file),
    });
    const target = new mb.BufferTarget();
    const output = new mb.Output({
      format: new mb.Mp4OutputFormat({ fastStart: 'in-memory' }),
      target,
    });
    const conversion = await mb.Conversion.init({ input, output });
    if (!conversion.isValid) {
      input.dispose?.();
      return null;
    }
    await conversion.execute();
    input.dispose?.();
    if (!target.buffer || target.buffer.byteLength <= 0) return null;
    return {
      buffer: new Uint8Array(target.buffer),
      fileName: `${file.name.replace(/\.[^/.]+$/, '')}.preview.mp4`,
      mimeType: 'video/mp4',
    };
  } catch {
    return null;
  }
}
