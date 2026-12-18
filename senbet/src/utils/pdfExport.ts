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
