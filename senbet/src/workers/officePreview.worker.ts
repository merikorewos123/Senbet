import JSZip from 'jszip';
import * as XLSX from 'xlsx';

export interface DocxRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
}

export type DocxBlock =
  | { kind: 'heading'; level: 1 | 2 | 3; runs: DocxRun[] }
  | { kind: 'paragraph'; isList?: boolean; runs: DocxRun[] }
  | { kind: 'table'; rows: DocxRun[][][] };

export interface PptxSlide {
  slideNumber: number;
  title: string;
  paragraphs: string[];
}

export interface SheetData {
  name: string;
  rows: string[][];
  truncatedRows: boolean;
  truncatedCols: boolean;
}

const MAX_SHEET_ROWS = 400;
const MAX_SHEET_COLS = 40;
const MAX_DOCX_BLOCKS = 1200;

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));
}

function extractTagText(xmlFragment: string, tagLocalName: string): string {
  const re = new RegExp(`<(?:[\\w.-]+:)?${tagLocalName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${tagLocalName}>`, 'gi');
  let out = '';
  let match: RegExpExecArray | null;
  while ((match = re.exec(xmlFragment)) !== null) {
    out += decodeXmlEntities(match[1]);
  }
  return out;
}

function parseDocxParagraphXml(pXml: string): { level: 0 | 1 | 2 | 3; isList: boolean; runs: DocxRun[] } {
  let level: 0 | 1 | 2 | 3 = 0;
  const styleMatch = pXml.match(/<(?:w:)?pStyle\b[^>]*w:val="([^"]+)"/i) || pXml.match(/<(?:w:)?pStyle\b[^>]*val="([^"]+)"/i);
  if (styleMatch?.[1]) {
    const val = styleMatch[1].toLowerCase();
    if (val.includes('title') || val === 'heading1' || val === '1') level = 1;
    else if (val === 'heading2' || val === '2') level = 2;
    else if (val.includes('heading') || val === 'subtitle') level = 3;
  }
  const isList = /<(?:w:)?numPr\b/i.test(pXml);

  const runs: DocxRun[] = [];
  const runRe = /<(?:w:)?r(?:\s[^>]*)?>([\s\S]*?)<\/(?:w:)?r>/gi;
  let rMatch: RegExpExecArray | null;
  while ((rMatch = runRe.exec(pXml)) !== null) {
    const rBody = rMatch[1];
    const rPrMatch = rBody.match(/<(?:w:)?rPr\b[^>]*>([\s\S]*?)<\/(?:w:)?rPr>/i);
    const rPr = rPrMatch?.[1] || '';
    const bold = /<(?:w:)?b\b(?![^>]*w:val="(?:0|false)")/i.test(rPr);
    const italic = /<(?:w:)?i\b(?![^>]*w:val="(?:0|false)")/i.test(rPr);
    const underline = /<(?:w:)?u\b(?![^>]*w:val="none")/i.test(rPr);

    let chunk = extractTagText(rBody, 't');
    if (/<(?:w:)?tab\b/i.test(rBody)) chunk += '\t';
    if (/<(?:w:)?(?:br|cr)\b/i.test(rBody)) chunk += '\n';
    if (chunk) {
      runs.push({ text: chunk, bold, italic, underline });
    }
  }
  return { level, isList, runs };
}

async function parseDocxXml(buf: ArrayBuffer): Promise<DocxBlock[]> {
  const zip = await JSZip.loadAsync(buf);
  const docEntry = zip.file('word/document.xml');
  if (!docEntry) throw new Error('word/document.xml not found in DOCX');
  const xmlText = await docEntry.async('text');
  const bodyMatch = xmlText.match(/<(?:w:)?body\b[^>]*>([\s\S]*)<\/(?:w:)?body>/i);
  const bodyXml = bodyMatch ? bodyMatch[1] : xmlText;

  const blocks: DocxBlock[] = [];
  // Scan top-level paragraphs and tables in document order
  const tokenRe = /<(?:w:)?(p|tbl)(?:\s[^>]*)?>([\s\S]*?)<\/(?:w:)?\1>/gi;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(bodyXml)) !== null) {
    if (blocks.length >= MAX_DOCX_BLOCKS) break;
    const tag = match[1].toLowerCase();
    const inner = match[2];
    if (tag === 'p') {
      const parsed = parseDocxParagraphXml(inner);
      if (parsed.runs.length > 0) {
        if (parsed.level === 1 || parsed.level === 2 || parsed.level === 3) {
          blocks.push({ kind: 'heading', level: parsed.level, runs: parsed.runs });
        } else {
          blocks.push({ kind: 'paragraph', isList: parsed.isList, runs: parsed.runs });
        }
      }
    } else if (tag === 'tbl') {
      const rows: DocxRun[][][] = [];
      const trRe = /<(?:w:)?tr(?:\s[^>]*)?>([\s\S]*?)<\/(?:w:)?tr>/gi;
      let trMatch: RegExpExecArray | null;
      while ((trMatch = trRe.exec(inner)) !== null) {
        const rowCells: DocxRun[][] = [];
        const tcRe = /<(?:w:)?tc(?:\s[^>]*)?>([\s\S]*?)<\/(?:w:)?tc>/gi;
        let tcMatch: RegExpExecArray | null;
        while ((tcMatch = tcRe.exec(trMatch[1])) !== null) {
          const cellRuns: DocxRun[] = [];
          const pRe = /<(?:w:)?p(?:\s[^>]*)?>([\s\S]*?)<\/(?:w:)?p>/gi;
          let pMatch: RegExpExecArray | null;
          let pIdx = 0;
          while ((pMatch = pRe.exec(tcMatch[1])) !== null) {
            const parsed = parseDocxParagraphXml(pMatch[1]);
            if (pIdx > 0 && parsed.runs.length > 0 && cellRuns.length > 0) {
              cellRuns.push({ text: '\n' });
            }
            cellRuns.push(...parsed.runs);
            pIdx += 1;
          }
          rowCells.push(cellRuns);
        }
        if (rowCells.length > 0) rows.push(rowCells);
      }
      if (rows.length > 0) blocks.push({ kind: 'table', rows });
    }
  }
  return blocks;
}

async function parsePptxXml(buf: ArrayBuffer): Promise<PptxSlide[]> {
  const zip = await JSZip.loadAsync(buf);
  const slideEntries = Object.keys(zip.files)
    .map((path) => {
      const m = path.match(/^ppt\/slides\/slide(\d+)\.xml$/i);
      return m ? { path, slideNumber: Number(m[1]) } : null;
    })
    .filter((item): item is { path: string; slideNumber: number } => Boolean(item))
    .sort((a, b) => a.slideNumber - b.slideNumber);

  const slides: PptxSlide[] = [];
  for (const entry of slideEntries) {
    const file = zip.file(entry.path);
    if (!file) continue;
    const xmlText = await file.async('text');
    const lines: string[] = [];
    const pRe = /<(?:a:)?p(?:\s[^>]*)?>([\s\S]*?)<\/(?:a:)?p>/gi;
    let pMatch: RegExpExecArray | null;
    while ((pMatch = pRe.exec(xmlText)) !== null) {
      const t = extractTagText(pMatch[1], 't').trim();
      if (t) lines.push(t);
    }
    slides.push({
      slideNumber: entry.slideNumber,
      title: lines[0] || `ስላይድ ${entry.slideNumber}`,
      paragraphs: lines.slice(1),
    });
  }
  return slides;
}

function parseSpreadsheet(buf: ArrayBuffer, ext: string): SheetData[] {
  const wb =
    ext === 'csv' || ext === 'tsv'
      ? XLSX.read(new TextDecoder('utf-8').decode(new Uint8Array(buf)), {
          type: 'string',
          FS: ext === 'tsv' ? '\t' : ',',
        })
      : XLSX.read(new Uint8Array(buf), { type: 'array' });

  return wb.SheetNames.map((name) => {
    const ws = wb.Sheets[name];
    const rawRows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: '' });
    const truncatedRows = rawRows.length > MAX_SHEET_ROWS;
    const slicedRows = rawRows.slice(0, MAX_SHEET_ROWS);
    let maxCols = 0;
    for (const row of slicedRows) {
      if (Array.isArray(row) && row.length > maxCols) maxCols = row.length;
    }
    const truncatedCols = maxCols > MAX_SHEET_COLS;
    const colCount = Math.max(1, Math.min(maxCols, MAX_SHEET_COLS));
    const rows = slicedRows.map((row) => {
      const arr = Array.isArray(row) ? row : [row];
      return Array.from({ length: colCount }, (_, i) => {
        const val = arr[i];
        return val === null || val === undefined ? '' : String(val);
      });
    });
    return { name, rows, truncatedRows, truncatedCols };
  });
}

function parseLegacyOle2Text(buf: ArrayBuffer): DocxBlock[] {
  const bytes = new Uint8Array(buf, 0, Math.min(buf.byteLength, 4 * 1024 * 1024));
  const lines: string[] = [];
  let u16 = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const code = bytes[i] | (bytes[i + 1] << 8);
    if ((code >= 32 && code <= 126) || (code >= 0x1200 && code <= 0x137f) || code === 10 || code === 13) {
      u16 += String.fromCharCode(code);
    } else {
      if (u16.trim().length >= 12) lines.push(u16.trim());
      u16 = '';
    }
  }
  if (u16.trim().length >= 12) lines.push(u16.trim());
  const unique = Array.from(new Set(lines)).slice(0, 120);
  return unique.map((text) => ({
    kind: 'paragraph' as const,
    runs: [{ text }],
  }));
}

self.onmessage = async (event: MessageEvent<{ id: string; ext: string; buffer: ArrayBuffer }>) => {
  const { id, ext, buffer } = event.data;
  try {
    const cleanExt = String(ext || '').toLowerCase();
    if (cleanExt === 'docx') {
      const blocks = await parseDocxXml(buffer);
      self.postMessage({ id, ok: true, kind: 'docx', blocks });
    } else if (cleanExt === 'doc') {
      const blocks = parseLegacyOle2Text(buffer);
      self.postMessage({ id, ok: true, kind: 'docx', blocks });
    } else if (cleanExt === 'pptx') {
      const slides = await parsePptxXml(buffer);
      self.postMessage({ id, ok: true, kind: 'pptx', slides });
    } else if (cleanExt === 'ppt') {
      const blocks = parseLegacyOle2Text(buffer);
      self.postMessage({
        id,
        ok: true,
        kind: 'pptx',
        slides: blocks.map((b, i) => ({
          slideNumber: i + 1,
          title: `Slide / Block ${i + 1}`,
          paragraphs: b.kind === 'paragraph' ? b.runs.map((r) => r.text) : [],
        })),
      });
    } else {
      const sheets = parseSpreadsheet(buffer, cleanExt);
      self.postMessage({ id, ok: true, kind: 'spreadsheet', sheets });
    }
  } catch (err: any) {
    self.postMessage({ id, ok: false, error: String(err?.message || 'Office parse failed') });
  }
};
