import { exportTableToPdf } from './pdfExport';
import { ethiopianToIso, parseEthiopianDateString } from './ethiopianCalendar';
import type { AttendanceStatus } from '../types';

export type UniversalExportFormat = 'pdf' | 'docx' | 'xlsx';

export interface UniversalExportPayload {
  format: UniversalExportFormat;
  title: string;
  subtitle?: string;
  meta: string;
  headers: string[];
  rows: Array<Array<string | number>>;
  filenameBase: string;
  emptyText?: string;
}

export function sanitizeExportCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export async function exportRowsToDOCX(payload: Omit<UniversalExportPayload, 'format'>): Promise<void> {
  const {
    AlignmentType,
    Document,
    HeadingLevel,
    Packer,
    Paragraph,
    Table,
    TableCell,
    TableRow,
    TextRun,
    WidthType,
  } = await import('docx');
  const headerCells = payload.headers.map(
    (h) =>
      new TableCell({
        shading: { fill: 'F4F4F5' },
        children: [
          new Paragraph({
            children: [new TextRun({ text: sanitizeExportCell(h), bold: true, size: 20 })],
          }),
        ],
      })
  );

  const dataRows =
    payload.rows.length > 0
      ? payload.rows.map(
          (r) =>
            new TableRow({
              children: r.map(
                (cell) =>
                  new TableCell({
                    children: [
                      new Paragraph({
                        children: [
                          new TextRun({
                            text: cell === null || cell === undefined || cell === '' ? '—' : sanitizeExportCell(cell),
                            size: 20,
                          }),
                        ],
                      }),
                    ],
                  })
              ),
            })
        )
      : [
          new TableRow({
            children: [
              new TableCell({
                columnSpan: Math.max(1, payload.headers.length),
                children: [
                  new Paragraph({
                    alignment: AlignmentType.CENTER,
                    children: [new TextRun({ text: payload.emptyText || 'ምንም መረጃ አልተመዘገበም።', size: 20 })],
                  }),
                ],
              }),
            ],
          }),
        ];

  const doc = new Document({
    sections: [
      {
        children: [
          new Paragraph({
            heading: HeadingLevel.HEADING_3,
            children: [
              new TextRun({
                text:
                  payload.subtitle ||
                  'ደቂቀ መዊዕ ቅዱስ መርቆሬዎስ እና መጥምቀ መለኮት ቅዱስ ዮሐንስ — የሰንበት ትምህርት ቤት',
                size: 20,
                color: '52525B',
              }),
            ],
          }),
          new Paragraph({
            heading: HeadingLevel.HEADING_1,
            children: [new TextRun({ text: payload.title, bold: true, size: 30 })],
          }),
          new Paragraph({
            spacing: { after: 240 },
            children: [new TextRun({ text: payload.meta, size: 20, color: '52525B' })],
          }),
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: [
              new TableRow({ tableHeader: true, children: headerCells }),
              ...dataRows,
            ],
          }),
        ],
      },
    ],
  });

  const blob = await Packer.toBlob(doc);
  const name = payload.filenameBase.toLowerCase().endsWith('.docx')
    ? payload.filenameBase
    : `${payload.filenameBase}.docx`;
  triggerBlobDownload(blob, name);
}

export async function exportRowsToXLSX(payload: Omit<UniversalExportPayload, 'format'>): Promise<void> {
  const XLSX = await import('xlsx');
  const wb = XLSX.utils.book_new();
  const sheetData: Array<Array<string | number>> = [
    [sanitizeExportCell(payload.title)],
    [sanitizeExportCell(payload.meta)],
    [],
    payload.headers.map((h) => sanitizeExportCell(h)),
    ...payload.rows.map((r) =>
      r.map((c) => {
        if (c === null || c === undefined) return '';
        if (typeof c === 'number' && Number.isFinite(c)) return c;
        return sanitizeExportCell(c);
      })
    ),
  ];
  const ws = XLSX.utils.aoa_to_sheet(sheetData);
  XLSX.utils.book_append_sheet(wb, ws, 'Data');
  const name = payload.filenameBase.toLowerCase().endsWith('.xlsx')
    ? payload.filenameBase
    : `${payload.filenameBase}.xlsx`;
  XLSX.writeFile(wb, name);
}

export async function exportUniversal(payload: UniversalExportPayload): Promise<void> {
  if (payload.format === 'pdf') {
    await exportTableToPdf({
      title: payload.title,
      subtitle: payload.subtitle,
      meta: payload.meta,
      headers: payload.headers,
      rows: payload.rows,
      emptyText: payload.emptyText,
      filename: `${payload.filenameBase}.pdf`,
    });
    return;
  }
  if (payload.format === 'docx') {
    await exportRowsToDOCX(payload);
    return;
  }
  await exportRowsToXLSX(payload);
}

export interface ImportedAttendanceCell {
  studentName: string;
  date: string;
  status: AttendanceStatus;
}

function normalizeStatusToken(raw: unknown): AttendanceStatus | null {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return null;
  if (['p', 'present', 'ተገኝቷል', '1', '✓'].includes(s)) return 'present';
  if (['a', 'absent', 'ቀርቷል', '0', 'x'].includes(s)) return 'absent';
  if (['l', 'late', 'አርፍዷል'].includes(s)) return 'late';
  if (['e', 'excused', 'በፈቃድ'].includes(s)) return 'excused';
  return null;
}

function parseAttendanceDateToken(raw: string): string | null {
  const s = String(raw || '').trim();
  const iso = s.match(/(\d{4}-\d{2}-\d{2})/);
  if (iso) return iso[1];
  const etMatch = s.match(/(\d{1,2}[/.\-]\d{1,2}[/.\-]\d{4})/);
  if (etMatch) {
    const et = parseEthiopianDateString(etMatch[1]);
    if (et) return ethiopianToIso(et.year, et.month, et.day);
  }
  return null;
}

export async function parseAttendanceExcel(
  file: File,
  fallbackDate: string
): Promise<ImportedAttendanceCell[]> {
  const XLSX = await import('xlsx');
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: 'array' });
  const sheetName = wb.SheetNames[0];
  if (!sheetName) return [];
  const ws = wb.Sheets[sheetName];
  const rows = XLSX.utils.sheet_to_json<any[]>(ws, { header: 1, defval: '' });
  if (rows.length < 2) return [];

  // Find header row (looks for Ethiopian DD/MM/YYYY or ISO YYYY-MM-DD or Status/ሁኔታ or name columns)
  let headerIdx = 0;
  for (let i = 0; i < Math.min(5, rows.length); i++) {
    const r = rows[i].map((c) => String(c || '').trim());
    if (r.some((c) => Boolean(parseAttendanceDateToken(c)) || /ስም|student|name/i.test(c))) {
      headerIdx = i;
      break;
    }
  }

  const headerRow = rows[headerIdx].map((c) => String(c || '').trim());
  const dateCols: Array<{ col: number; date: string }> = [];
  let nameCol = 0;

  headerRow.forEach((cell, idx) => {
    if (/ስም|student|name/i.test(cell)) nameCol = idx;
    const parsedDate = parseAttendanceDateToken(cell);
    if (parsedDate) dateCols.push({ col: idx, date: parsedDate });
  });

  // Fallback for 2-column or 3-column sheet [Name, Status] or [Name, Date, Status]
  const results: ImportedAttendanceCell[] = [];
  for (let r = headerIdx + 1; r < rows.length; r++) {
    const row = rows[r];
    if (!row || row.every((c) => !String(c || '').trim())) continue;
    const studentName = String(row[nameCol] || row[0] || '').trim();
    if (!studentName || /^(ተ\.ቁ|#)$/.test(studentName)) continue;

    if (dateCols.length > 0) {
      for (const dc of dateCols) {
        const st = normalizeStatusToken(row[dc.col]);
        if (st) results.push({ studentName, date: dc.date, status: st });
      }
    } else {
      const maybeDate = parseAttendanceDateToken(String(row[1] || '').trim());
      const st = normalizeStatusToken(maybeDate ? row[2] : row[1] || row[2]);
      if (st) {
        results.push({
          studentName,
          date: maybeDate || fallbackDate,
          status: st,
        });
      }
    }
  }

  return results;
}
