import type { jsPDF } from 'jspdf';
import type { AttendanceRecord, ExamResult } from '../types';
import {
  ATTENDANCE_LABELS,
  formatEthiopianNumeric,
  formatEthiopianReadable,
  getGradeLabel,
  getTodayIsoEat,
} from './school';

function sanitizePdfCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

function triggerPdfDownload(pdf: jsPDF, filename: string) {
  const finalName = filename.toLowerCase().endsWith('.pdf') ? filename : `${filename}.pdf`;
  try {
    const blob = pdf.output('blob');
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = finalName;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  } catch {
    pdf.save(finalName);
  }
}

export interface PdfTableExportOptions {
  title: string;
  subtitle?: string;
  meta: string;
  headers: string[];
  rows: Array<Array<string | number>>;
  emptyText?: string;
  filename: string;
  landscape?: boolean;
}

export async function exportTableToPdf(options: PdfTableExportOptions): Promise<void> {
  await document.fonts.ready;
  const [{ jsPDF }, { default: html2canvas }] = await Promise.all([
    import('jspdf'),
    import('html2canvas-pro'),
  ]);

  const isLandscape = Boolean(options.landscape || options.headers.length >= 7);
  const pagePxWidth = isLandscape ? 1122 : 794;

  const container = document.createElement('div');
  container.style.position = 'fixed';
  container.style.left = '-10000px';
  container.style.top = '0';
  container.style.width = `${pagePxWidth}px`;
  container.style.backgroundColor = '#ffffff';
  container.style.color = '#18181b';
  container.style.padding = '36px';
  container.style.fontFamily = '"Noto Sans Ethiopic", "Plus Jakarta Sans", sans-serif';
  container.style.zIndex = '-1';

  const headerBox = document.createElement('div');
  headerBox.style.borderBottom = '2px solid #18181b';
  headerBox.style.paddingBottom = '14px';
  headerBox.style.marginBottom = '20px';

  const brandEl = document.createElement('div');
  brandEl.style.fontSize = '11px';
  brandEl.style.color = '#71717a';
  brandEl.style.marginBottom = '4px';
  brandEl.textContent =
    options.subtitle ||
    'ደቂቀ መዊዕ ቅዱስ መርቆሬዎስ እና መጥምቀ መለኮት ቅዱስ ዮሐንስ — የሰንበት ትምህርት ቤት መድረክ';
  headerBox.appendChild(brandEl);

  const titleEl = document.createElement('h1');
  titleEl.style.fontSize = '20px';
  titleEl.style.fontWeight = '700';
  titleEl.style.margin = '0 0 6px 0';
  titleEl.style.color = '#18181b';
  titleEl.textContent = options.title;
  headerBox.appendChild(titleEl);

  const metaEl = document.createElement('div');
  metaEl.style.fontSize = '12px';
  metaEl.style.color = '#52525b';
  metaEl.textContent = options.meta;
  headerBox.appendChild(metaEl);

  container.appendChild(headerBox);

  const table = document.createElement('table');
  table.style.width = '100%';
  table.style.borderCollapse = 'collapse';
  table.style.textAlign = 'left';

  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  headRow.style.backgroundColor = '#f4f4f5';
  headRow.style.borderBottom = '1px solid #d4d4d8';
  for (const h of options.headers) {
    const th = document.createElement('th');
    th.style.padding = '9px 10px';
    th.style.fontSize = '11px';
    th.style.fontWeight = '700';
    th.style.color = '#3f3f46';
    th.textContent = sanitizePdfCell(h);
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  if (options.rows.length === 0) {
    const emptyTr = document.createElement('tr');
    const emptyTd = document.createElement('td');
    emptyTd.colSpan = Math.max(1, options.headers.length);
    emptyTd.style.padding = '16px';
    emptyTd.style.textAlign = 'center';
    emptyTd.style.color = '#71717a';
    emptyTd.style.fontSize = '12px';
    emptyTd.textContent = options.emptyText || 'ምንም መረጃ አልተመዘገበም።';
    emptyTr.appendChild(emptyTd);
    tbody.appendChild(emptyTr);
  } else {
    for (const row of options.rows) {
      const tr = document.createElement('tr');
      tr.style.borderBottom = '1px solid #e4e4e7';
      row.forEach((cell) => {
        const td = document.createElement('td');
        td.style.padding = '8px 10px';
        td.style.fontSize = '12px';
        td.style.color = '#18181b';
        td.textContent = cell === null || cell === undefined || cell === '' ? '—' : sanitizePdfCell(cell);
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    }
  }
  table.appendChild(tbody);
  container.appendChild(table);
  document.body.appendChild(container);

  try {
    const canvas = await html2canvas(container, {
      scale: 2,
      backgroundColor: '#ffffff',
      useCORS: true,
      scrollX: 0,
      scrollY: 0,
      windowWidth: pagePxWidth,
    });

    const imgData = canvas.toDataURL('image/png');
    const pdf = new jsPDF({
      orientation: isLandscape ? 'landscape' : 'portrait',
      unit: 'mm',
      format: 'a4',
    });
    const pageWidth = pdf.internal.pageSize.getWidth();
    const pageHeight = pdf.internal.pageSize.getHeight();
    const imgWidth = pageWidth;
    const imgHeight = (canvas.height * imgWidth) / canvas.width;

    let heightLeft = imgHeight;
    let position = 0;

    pdf.addImage(imgData, 'PNG', 0, position, imgWidth, imgHeight);
    heightLeft -= pageHeight;

    while (heightLeft > 0) {
      position = heightLeft - imgHeight;
      pdf.addPage();
      pdf.addImage(imgData, 'PNG', 0, position, imgWidth, imgHeight);
      heightLeft -= pageHeight;
    }

    triggerPdfDownload(pdf, options.filename);
  } finally {
    document.body.removeChild(container);
  }
}

export async function exportExamResultsPdf(
  exams: ExamResult[],
  gradeLabel: string,
  generatedBy: string
) {
  const dateStr = getTodayIsoEat();
  const etReadable = formatEthiopianReadable(dateStr);
  const etNumeric = formatEthiopianNumeric(dateStr);
  await exportTableToPdf({
    title: `የተማሪዎች የፈተና ውጤት መግለጫ (${gradeLabel})`,
    subtitle: 'ደቂቀ መዊዕ ቅዱስ መርቆሬዎስ እና መጥምቀ መለኮት ቅዱስ ዮሐንስ — የትምህርትና አስተዳደር መድረክ',
    meta: `ቀን፡ ${etReadable} (${etNumeric}) · አዘጋጅ፡ ${generatedBy} · ጠቅላላ መዝገቦች፡ ${exams.length}`,
    headers: ['ተ.ቁ', 'የተማሪ ሙሉ ስም', 'ክፍል', 'የትምህርት አይነት', 'ፈተና', 'ውጤት', 'አስተያየት'],
    rows: exams.map((e, idx) => [
      idx + 1,
      e.studentName || '',
      getGradeLabel(e.grade),
      e.subject,
      e.examTitle,
      `${e.score} / ${e.maxScore}`,
      e.remarks || '—',
    ]),
    emptyText: 'ምንም የፈተና ውጤት አልተመዘገበም',
    filename: `ውጤት_${etNumeric.replace(/\//g, '-')}.pdf`,
  });
}

export async function exportAttendancePdf(
  records: AttendanceRecord[],
  gradeLabel: string,
  dateFilter: string,
  generatedBy: string
) {
  const dateStr = dateFilter || getTodayIsoEat();
  const etReadable = formatEthiopianReadable(dateStr);
  const etNumeric = formatEthiopianNumeric(dateStr);
  const presentCount = records.filter((r) => r.status === 'present').length;
  const absentCount = records.filter((r) => r.status === 'absent').length;
  const lateCount = records.filter((r) => r.status === 'late').length;

  await exportTableToPdf({
    title: `የተማሪዎች አቴንዳንስ ሪፖርት (${gradeLabel})`,
    subtitle: 'ደቂቀ መዊዕ ቅዱስ መርቆሬዎስ እና መጥምቀ መለኮት ቅዱስ ዮሐንስ — የእለት አቴንዳንስ መዝገብ',
    meta: `ቀን፡ ${etReadable} (${etNumeric}) · አዘጋጅ፡ ${generatedBy} · ተገኝተዋል፡ ${presentCount} · ቀርተዋል፡ ${absentCount} · አርፍደዋል፡ ${lateCount}`,
    headers: ['ተ.ቁ', 'የተማሪ ሙሉ ስም', 'ክፍል', 'ቀን (DD/MM/YYYY)', 'ሁኔታ', 'ማስታወሻ'],
    rows: records.map((r, idx) => [
      idx + 1,
      r.studentName || '',
      getGradeLabel(r.grade),
      formatEthiopianNumeric(r.date),
      ATTENDANCE_LABELS[r.status] || r.status,
      r.note || '—',
    ]),
    emptyText: 'ምንም አቴንዳንስ አልተመዘገበም',
    filename: `አቴንዳንስ_${etNumeric.replace(/\//g, '-')}.pdf`,
  });
}

export interface AttendanceMatrixPdfColumn {
  iso: string;
  year: string | number;
  month: string;
  day: string | number;
}

export interface AttendanceMatrixPdfRow {
  id: string | number;
  fullName: string;
  statuses: string[];
}

export interface AttendanceMatrixPdfOptions {
  title: string;
  subtitle?: string;
  meta: string;
  columns: AttendanceMatrixPdfColumn[];
  rows: AttendanceMatrixPdfRow[];
  emptyText?: string;
  filename: string;
}

function getMatrixStatusColors(label: string): { bg: string; color: string } {
  if (label === 'ተገኝቷል') return { bg: '#ecfdf5', color: '#065f46' };
  if (label === 'ቀርቷል') return { bg: '#fff1f2', color: '#9f1239' };
  if (label === 'አርፍዷል') return { bg: '#fffbeb', color: '#92400e' };
  if (label === 'በፈቃድ') return { bg: '#f0f9ff', color: '#075985' };
  return { bg: '#ffffff', color: '#71717a' };
}

export async function exportAttendanceMatrixPdf(options: AttendanceMatrixPdfOptions): Promise<void> {
  await document.fonts.ready;
  const [{ jsPDF }, { default: html2canvas }] = await Promise.all([
    import('jspdf'),
    import('html2canvas-pro'),
  ]);

  const pagePxWidth = Math.max(1122, 320 + options.columns.length * 88);

  const container = document.createElement('div');
  container.style.position = 'fixed';
  container.style.left = '-10000px';
  container.style.top = '0';
  container.style.width = `${pagePxWidth}px`;
  container.style.backgroundColor = '#ffffff';
  container.style.color = '#18181b';
  container.style.padding = '32px';
  container.style.fontFamily = '"Noto Sans Ethiopic", "Plus Jakarta Sans", sans-serif';
  container.style.zIndex = '-1';

  const headerBox = document.createElement('div');
  headerBox.style.borderBottom = '2px solid #18181b';
  headerBox.style.paddingBottom = '12px';
  headerBox.style.marginBottom = '16px';

  const brandEl = document.createElement('div');
  brandEl.style.fontSize = '11px';
  brandEl.style.color = '#71717a';
  brandEl.style.marginBottom = '4px';
  brandEl.textContent =
    options.subtitle ||
    'ደቂቀ መዊዕ ቅዱስ መርቆሬዎስ እና መጥምቀ መለኮት ቅዱስ ዮሐንስ — የአቴንዳንስ መዝገብ';
  headerBox.appendChild(brandEl);

  const titleEl = document.createElement('h1');
  titleEl.style.fontSize = '19px';
  titleEl.style.fontWeight = '700';
  titleEl.style.margin = '0 0 6px 0';
  titleEl.style.color = '#18181b';
  titleEl.textContent = options.title;
  headerBox.appendChild(titleEl);

  const metaEl = document.createElement('div');
  metaEl.style.fontSize = '11px';
  metaEl.style.color = '#52525b';
  metaEl.textContent = options.meta;
  headerBox.appendChild(metaEl);

  container.appendChild(headerBox);

  const table = document.createElement('table');
  table.style.width = '100%';
  table.style.borderCollapse = 'collapse';
  table.style.fontSize = '10px';

  const cellBorder = '1px solid #d4d4d8';
  const thead = document.createElement('thead');

  // Row 1: ID (rowSpan=3), Full Name (rowSpan=3), Years (ዓመት)
  const trYear = document.createElement('tr');
  trYear.style.backgroundColor = '#f4f4f5';

  const thId = document.createElement('th');
  thId.rowSpan = 3;
  thId.style.border = cellBorder;
  thId.style.padding = '8px 6px';
  thId.style.textAlign = 'center';
  thId.style.fontWeight = '700';
  thId.style.width = '82px';
  thId.textContent = sanitizePdfCell('መታወቂያ ቁጥር');
  trYear.appendChild(thId);

  const thName = document.createElement('th');
  thName.rowSpan = 3;
  thName.style.border = cellBorder;
  thName.style.padding = '8px 10px';
  thName.style.textAlign = 'left';
  thName.style.fontWeight = '700';
  thName.style.minWidth = '190px';
  thName.textContent = sanitizePdfCell('ሙሉ ስም (ስም ከነአባትና አያት)');
  trYear.appendChild(thName);

  for (const col of options.columns) {
    const th = document.createElement('th');
    th.style.border = cellBorder;
    th.style.padding = '5px 4px';
    th.style.textAlign = 'center';
    th.style.fontWeight = '700';
    th.style.backgroundColor = '#e4e4e7';
    th.style.color = '#18181b';
    th.textContent = sanitizePdfCell(`${col.year} ዓ.ም`);
    trYear.appendChild(th);
  }
  thead.appendChild(trYear);

  // Row 2: Months (ወር)
  const trMonth = document.createElement('tr');
  for (const col of options.columns) {
    const th = document.createElement('th');
    th.style.border = cellBorder;
    th.style.padding = '5px 4px';
    th.style.textAlign = 'center';
    th.style.fontWeight = '600';
    th.style.backgroundColor = '#f4f4f5';
    th.style.color = '#3f3f46';
    th.textContent = sanitizePdfCell(col.month);
    trMonth.appendChild(th);
  }
  thead.appendChild(trMonth);

  // Row 3: Days (ቀን)
  const trDay = document.createElement('tr');
  for (const col of options.columns) {
    const th = document.createElement('th');
    th.style.border = cellBorder;
    th.style.padding = '5px 4px';
    th.style.textAlign = 'center';
    th.style.fontWeight = '700';
    th.style.backgroundColor = '#fafafa';
    th.style.color = '#18181b';
    th.textContent = sanitizePdfCell(col.day);
    trDay.appendChild(th);
  }
  thead.appendChild(trDay);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  if (options.rows.length === 0) {
    const emptyTr = document.createElement('tr');
    const emptyTd = document.createElement('td');
    emptyTd.colSpan = Math.max(2, 2 + options.columns.length);
    emptyTd.style.border = cellBorder;
    emptyTd.style.padding = '16px';
    emptyTd.style.textAlign = 'center';
    emptyTd.style.color = '#71717a';
    emptyTd.textContent = options.emptyText || 'ምንም መረጃ አልተመዘገበም።';
    emptyTr.appendChild(emptyTd);
    tbody.appendChild(emptyTr);
  } else {
    options.rows.forEach((row) => {
      const tr = document.createElement('tr');

      const tdId = document.createElement('td');
      tdId.style.border = cellBorder;
      tdId.style.padding = '6px';
      tdId.style.textAlign = 'center';
      tdId.style.fontWeight = '600';
      tdId.style.color = '#3f3f46';
      tdId.textContent = sanitizePdfCell(row.id);
      tr.appendChild(tdId);

      const tdName = document.createElement('td');
      tdName.style.border = cellBorder;
      tdName.style.padding = '6px 10px';
      tdName.style.textAlign = 'left';
      tdName.style.fontWeight = '600';
      tdName.style.color = '#18181b';
      tdName.textContent = sanitizePdfCell(row.fullName);
      tr.appendChild(tdName);

      options.columns.forEach((_, idx) => {
        const rawLabel = row.statuses[idx] || '';
        const label = rawLabel.trim() || '—';
        const colors = getMatrixStatusColors(label);
        const td = document.createElement('td');
        td.style.border = cellBorder;
        td.style.padding = '5px 4px';
        td.style.textAlign = 'center';
        td.style.fontWeight = label === '—' ? '400' : '600';
        td.style.backgroundColor = colors.bg;
        td.style.color = colors.color;
        td.textContent = sanitizePdfCell(label);
        tr.appendChild(td);
      });

      tbody.appendChild(tr);
    });
  }
  table.appendChild(tbody);
  container.appendChild(table);
  document.body.appendChild(container);

  try {
    const canvas = await html2canvas(container, {
      scale: 2,
      backgroundColor: '#ffffff',
      useCORS: true,
      scrollX: 0,
      scrollY: 0,
      windowWidth: pagePxWidth,
    });

    const imgData = canvas.toDataURL('image/png');
    const pdf = new jsPDF({
      orientation: 'landscape',
      unit: 'mm',
      format: 'a4',
    });
    const pageWidth = pdf.internal.pageSize.getWidth();
    const pageHeight = pdf.internal.pageSize.getHeight();
    const imgWidth = pageWidth;
    const imgHeight = (canvas.height * imgWidth) / canvas.width;

    let heightLeft = imgHeight;
    let position = 0;

    pdf.addImage(imgData, 'PNG', 0, position, imgWidth, imgHeight);
    heightLeft -= pageHeight;

    while (heightLeft > 0) {
      position = heightLeft - imgHeight;
      pdf.addPage();
      pdf.addImage(imgData, 'PNG', 0, position, imgWidth, imgHeight);
      heightLeft -= pageHeight;
    }

    triggerPdfDownload(pdf, options.filename);
  } finally {
    document.body.removeChild(container);
  }
}

