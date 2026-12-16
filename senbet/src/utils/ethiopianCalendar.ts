// Centralized Ethiopian Calendar (የኢትዮጵያ ዘመን አቆጣጠር) Utility
// Strictly enforces 13 months per year (መስከረም..ጳጉሜ),
// leap year rule (etYear % 4 === 3 -> 6 days in ጳጉሜ, else 5 days),
// numeric format DD/MM/YYYY, and readable format "ወር ቀን ቀን ዓ.ም" / "ቀን ወር ዓ.ም".

export const ETHIOPIAN_MONTHS = [
  'መስከረም',
  'ጥቅምት',
  'ኅዳር',
  'ታኅሣሥ',
  'ጥር',
  'የካቲት',
  'መጋቢት',
  'ሚያዝያ',
  'ግንቦት',
  'ሰኔ',
  'ሐምሌ',
  'ነሐሴ',
  'ጳጉሜ',
] as const;

export const ETHIOPIAN_MONTHS_EN = [
  'Meskerem',
  'Tikimt',
  'Hidar',
  'Tahsas',
  'Tir',
  'Yekatit',
  'Megabit',
  'Miyazya',
  'Ginbot',
  'Sene',
  'Hamle',
  'Nehase',
  'Pagume',
] as const;

export const ETHIOPIAN_WEEKDAYS = [
  'እሑድ',
  'ሰኞ',
  'ማክሰኞ',
  'ረቡዕ',
  'ሐሙስ',
  'ዓርብ',
  'ቅዳሜ',
] as const;

const JD_ETHIOPIC_EPOCH = 1724221;
const ETHIOPIA_UTC_OFFSET_MS = 3 * 60 * 60 * 1000;

export interface EthiopianDateParts {
  year: number;
  month: number; // 1..13
  day: number; // 1..30 (or 1..5 / 1..6 for Pagume)
  monthName: string;
  monthNameEn: string;
  weekdayName: string;
  numeric: string; // Strictly DD/MM/YYYY e.g. "07/04/2019"
  readable: string; // e.g. "ታኅሣሥ 7 ቀን 2019 ዓ.ም"
  formatted: string; // e.g. "ረቡዕ፣ ታኅሣሥ 7 ቀን 2019 ዓ.ም"
  short: string; // Strictly DD/MM/YYYY
  monthKey: string; // YYYY-MM (1..13) e.g. "2019-04" or "2019-13"
}

export function isEthiopianLeapYear(etYear: number): boolean {
  return ((etYear % 4) + 4) % 4 === 3;
}

export function getDaysInEthiopianMonth(etYear: number, etMonth: number): number {
  if (etMonth >= 1 && etMonth <= 12) return 30;
  if (etMonth === 13) return isEthiopianLeapYear(etYear) ? 6 : 5;
  return 30;
}

export function isValidEthiopianDate(etYear: number, etMonth: number, etDay: number): boolean {
  if (!Number.isInteger(etYear) || !Number.isInteger(etMonth) || !Number.isInteger(etDay)) {
    return false;
  }
  if (etYear < 1900 || etYear > 2300) return false;
  if (etMonth < 1 || etMonth > 13) return false;
  const maxDays = getDaysInEthiopianMonth(etYear, etMonth);
  return etDay >= 1 && etDay <= maxDays;
}

export function gregorianToJdn(year: number, month: number, day: number): number {
  const a = Math.floor((14 - month) / 12);
  const y = year + 4800 - a;
  const m = month + 12 * a - 3;
  return (
    day +
    Math.floor((153 * m + 2) / 5) +
    365 * y +
    Math.floor(y / 4) -
    Math.floor(y / 100) +
    Math.floor(y / 400) -
    32045
  );
}

export function jdnToGregorian(jdn: number): { year: number; month: number; day: number } {
  const f = jdn + 1401 + Math.floor((Math.floor((4 * jdn + 274277) / 146097) * 3) / 4) - 38;
  const e = 4 * f + 3;
  const h = Math.floor((e % 1461) / 4) * 5 + 2;
  const day = Math.floor((h % 153) / 5) + 1;
  const month = ((Math.floor(h / 153) + 2) % 12) + 1;
  const year = Math.floor(e / 1461) - 4716 + Math.floor((12 - month) / 12);
  return { year, month, day };
}

export function ethiopianToJdn(etYear: number, etMonth: number, etDay: number): number {
  return (
    JD_ETHIOPIC_EPOCH +
    365 * (etYear - 1) +
    Math.floor(etYear / 4) +
    30 * (etMonth - 1) +
    (etDay - 1)
  );
}

export function jdnToEthiopian(jdn: number): { year: number; month: number; day: number } {
  const etYear = Math.floor((4 * (jdn - JD_ETHIOPIC_EPOCH) + 1463) / 1461);
  const startOfYear = JD_ETHIOPIC_EPOCH + 365 * (etYear - 1) + Math.floor(etYear / 4);
  const dayOfYear = jdn - startOfYear;
  const etMonth = Math.min(13, Math.floor(dayOfYear / 30) + 1);
  const etDay = (dayOfYear % 30) + 1;
  return { year: etYear, month: etMonth, day: etDay };
}

export function formatEtNumericParts(etYear: number, etMonth: number, etDay: number): string {
  const dd = String(etDay).padStart(2, '0');
  const mm = String(etMonth).padStart(2, '0');
  const yyyy = String(etYear).padStart(4, '0');
  return `${dd}/${mm}/${yyyy}`;
}

export function formatEtMonthKeyParts(etYear: number, etMonth: number): string {
  const yyyy = String(etYear).padStart(4, '0');
  const mm = String(etMonth).padStart(2, '0');
  return `${yyyy}-${mm}`;
}

export function ethiopianToGregorianDate(etYear: number, etMonth: number, etDay: number): Date {
  const safeMonth = Math.max(1, Math.min(13, Math.trunc(etMonth)));
  const maxDay = getDaysInEthiopianMonth(etYear, safeMonth);
  const safeDay = Math.max(1, Math.min(maxDay, Math.trunc(etDay)));
  const jdn = ethiopianToJdn(etYear, safeMonth, safeDay);
  const g = jdnToGregorian(jdn);
  return new Date(Date.UTC(g.year, g.month - 1, g.day, 12, 0, 0));
}

export function ethiopianToIso(etYear: number, etMonth: number, etDay: number): string {
  try {
    const safeMonth = Math.max(1, Math.min(13, Math.trunc(etMonth)));
    const maxDay = getDaysInEthiopianMonth(etYear, safeMonth);
    const safeDay = Math.max(1, Math.min(maxDay, Math.trunc(etDay)));
    const jdn = ethiopianToJdn(etYear, safeMonth, safeDay);
    const g = jdnToGregorian(jdn);
    const mm = String(g.month).padStart(2, '0');
    const dd = String(g.day).padStart(2, '0');
    return `${g.year}-${mm}-${dd}`;
  } catch {
    return getTodayIsoEat();
  }
}

export function parseEthiopianDateString(
  raw: string
): { year: number; month: number; day: number } | null {
  const trimmed = String(raw || '').trim();
  const match = trimmed.match(/^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4})$/);
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  if (!isValidEthiopianDate(year, month, day)) return null;
  return { year, month, day };
}

export function parseEthiopianMonthKey(
  raw?: string | null
): { year: number; month: number } | null {
  const trimmed = String(raw || '').trim();
  const ym = trimmed.match(/^(\d{4})[/.\-](\d{1,2})$/);
  if (ym) {
    const year = Number(ym[1]);
    const month = Number(ym[2]);
    if (year >= 1900 && year <= 2300 && month >= 1 && month <= 13) {
      return { year, month };
    }
  }
  const my = trimmed.match(/^(\d{1,2})[/.\-](\d{4})$/);
  if (my) {
    const month = Number(my[1]);
    const year = Number(my[2]);
    if (year >= 1900 && year <= 2300 && month >= 1 && month <= 13) {
      return { year, month };
    }
  }
  return null;
}

export function toAddisAbabaShiftedDate(date: Date): Date {
  return new Date(date.getTime() + ETHIOPIA_UTC_OFFSET_MS);
}

export function parseAppTimestamp(input?: Date | string | null): Date | null {
  if (!input) return null;
  if (input instanceof Date) {
    return Number.isNaN(input.getTime()) ? null : input;
  }
  const raw = String(input).trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const [y, m, day] = raw.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, day, 12, 0, 0));
  }
  const etParsed = parseEthiopianDateString(raw);
  if (etParsed) {
    return ethiopianToGregorianDate(etParsed.year, etParsed.month, etParsed.day);
  }
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
    ? raw.replace(' ', 'T') + 'Z'
    : raw;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function getTodayIsoEat(): string {
  const eat = toAddisAbabaShiftedDate(new Date());
  const y = eat.getUTCFullYear();
  const m = String(eat.getUTCMonth() + 1).padStart(2, '0');
  const d = String(eat.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function buildPartsFromUtcDate(utcDate: Date): EthiopianDateParts {
  const gYear = utcDate.getUTCFullYear();
  const gMonth = utcDate.getUTCMonth() + 1;
  const gDay = utcDate.getUTCDate();
  const weekdayName = ETHIOPIAN_WEEKDAYS[utcDate.getUTCDay()] || '';

  const jdn = gregorianToJdn(gYear, gMonth, gDay);
  const { year: etYear, month: etMonth, day: etDay } = jdnToEthiopian(jdn);
  const monthName = ETHIOPIAN_MONTHS[etMonth - 1] || 'መስከረም';
  const monthNameEn = ETHIOPIAN_MONTHS_EN[etMonth - 1] || 'Meskerem';
  const numeric = formatEtNumericParts(etYear, etMonth, etDay);
  const readable = `${monthName} ${etDay} ቀን ${etYear} ዓ.ም`;

  return {
    year: etYear,
    month: etMonth,
    day: etDay,
    monthName,
    monthNameEn,
    weekdayName,
    numeric,
    readable,
    formatted: `${weekdayName}፣ ${readable}`,
    short: numeric,
    monthKey: formatEtMonthKeyParts(etYear, etMonth),
  };
}

export function toEthiopianDate(input?: Date | string | null): EthiopianDateParts {
  if (!input) {
    const eatNow = toAddisAbabaShiftedDate(new Date());
    const eatNoon = new Date(
      Date.UTC(eatNow.getUTCFullYear(), eatNow.getUTCMonth(), eatNow.getUTCDate(), 12, 0, 0)
    );
    return buildPartsFromUtcDate(eatNoon);
  }

  if (typeof input === 'string') {
    const trimmed = input.trim();
    const etDirect = parseEthiopianDateString(trimmed);
    if (etDirect) {
      return buildPartsFromUtcDate(
        ethiopianToGregorianDate(etDirect.year, etDirect.month, etDirect.day)
      );
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const [y, m, day] = trimmed.split('-').map(Number);
      return buildPartsFromUtcDate(new Date(Date.UTC(y, m - 1, day, 12, 0, 0)));
    }
  }

  const parsed = parseAppTimestamp(input);
  if (!parsed) {
    return toEthiopianDate(null);
  }
  const eat = toAddisAbabaShiftedDate(parsed);
  const eatDayNoon = new Date(
    Date.UTC(eat.getUTCFullYear(), eat.getUTCMonth(), eat.getUTCDate(), 12, 0, 0)
  );
  return buildPartsFromUtcDate(eatDayNoon);
}

export function getCurrentEthiopianParts(): EthiopianDateParts {
  return toEthiopianDate(null);
}

export function toEthiopianMonthKey(input?: Date | string | null): string {
  if (typeof input === 'string') {
    const directMonth = parseEthiopianMonthKey(input);
    if (directMonth) return formatEtMonthKeyParts(directMonth.year, directMonth.month);
  }
  return toEthiopianDate(input).monthKey;
}

export function formatEthiopianMonthLabel(monthKey: string): string {
  const parsed = parseEthiopianMonthKey(monthKey);
  if (!parsed) {
    const parts = toEthiopianDate(monthKey);
    return `${parts.monthName} ${parts.year} ዓ.ም`;
  }
  const monthName = ETHIOPIAN_MONTHS[parsed.month - 1] || 'መስከረም';
  return `${monthName} ${parsed.year} ዓ.ም`;
}

export function getEthiopianMonthName(etMonth: number): string {
  return ETHIOPIAN_MONTHS[Math.max(0, Math.min(12, etMonth - 1))] || 'መስከረም';
}

// Strict numeric DD/MM/YYYY (e.g. "07/04/2019", "06/13/2019")
export function formatEthiopianNumeric(input?: Date | string | null): string {
  if (!input) return '—';
  if (typeof input === 'string') {
    const direct = parseEthiopianDateString(input);
    if (direct) return formatEtNumericParts(direct.year, direct.month, direct.day);
  }
  const parsed = parseAppTimestamp(input);
  if (!parsed) return '—';
  return toEthiopianDate(parsed).numeric;
}

// Readable label/header: "ታኅሣሥ 7 ቀን 2019 ዓ.ም" (or with weekday: "ረቡዕ፣ ታኅሣሥ 7 ቀን 2019 ዓ.ም")
export function formatEthiopianReadable(
  input?: Date | string | null,
  options?: { includeWeekday?: boolean }
): string {
  if (!input) return '—';
  const parsed = parseAppTimestamp(input);
  if (!parsed) return '—';
  const et = toEthiopianDate(parsed);
  return options?.includeWeekday ? et.formatted : et.readable;
}

export function formatEthiopianTime(
  input?: Date | string | null,
  _useEthiopian = true
): string {
  const parsed = parseAppTimestamp(input);
  if (!parsed) return '—';
  const eat = toAddisAbabaShiftedDate(parsed);
  const eatHour = eat.getUTCHours();
  const eatMinute = String(eat.getUTCMinutes()).padStart(2, '0');

  const ethHour = (eatHour + 6) % 12 || 12;
  const period =
    eatHour >= 6 && eatHour < 12
      ? 'ጠዋት'
      : eatHour >= 12 && eatHour < 18
      ? 'ቀን'
      : eatHour >= 18
      ? 'ምሽት'
      : 'ሌሊት';

  return `${ethHour}:${eatMinute} ${period}`;
}

// Primary Ethiopian date formatter (always Ethiopian Calendar; numeric DD/MM/YYYY or readable header)
export function formatEthiopianDate(
  input?: Date | string | null,
  _useEthiopian = true,
  style: 'numeric' | 'readable' | 'weekday' = 'numeric'
): string {
  if (!input) return '—';
  const parsed = parseAppTimestamp(input);
  if (!parsed) return '—';
  const et = toEthiopianDate(parsed);
  if (style === 'weekday') return et.formatted;
  if (style === 'readable') return et.readable;
  return et.numeric;
}

export function formatEthiopianDateTime(
  input?: Date | string | null,
  _useEthiopian = true,
  options?: { compact?: boolean }
): string {
  const parsed = parseAppTimestamp(input);
  if (!parsed) return '—';
  const et = toEthiopianDate(parsed);
  const timeLabel = formatEthiopianTime(parsed, true);
  const dateLabel = options?.compact ? et.numeric : et.readable;
  return `${dateLabel} · ${timeLabel}`;
}

export function formatLastSeenLabel(
  input?: Date | string | null,
  _useEthiopian = true
): { label: string; isOnline: boolean } {
  const parsed = parseAppTimestamp(input);
  if (!parsed) return { label: 'ገና አልታየም', isOnline: false };
  const diffMs = Date.now() - parsed.getTime();
  if (diffMs >= -30_000 && diffMs <= 3 * 60 * 1000) {
    return { label: 'አሁን በመስመር ላይ', isOnline: true };
  }
  return {
    label: formatEthiopianDateTime(parsed, true, { compact: true }),
    isOnline: false,
  };
}

export function getRecentSundays(
  count = 6,
  anchorIso?: string
): Array<{ iso: string; ethiopian: string; shortEt: string; readableShort: string }> {
  const base =
    anchorIso && /^\d{4}-\d{2}-\d{2}/.test(anchorIso)
      ? new Date(`${anchorIso.slice(0, 10)}T12:00:00Z`)
      : parseAppTimestamp(getTodayIsoEat()) || new Date();
  const cur = new Date(
    Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), 12, 0, 0)
  );
  const dow = cur.getUTCDay();
  cur.setUTCDate(cur.getUTCDate() - dow);

  const sundays: Array<{
    iso: string;
    ethiopian: string;
    shortEt: string;
    readableShort: string;
  }> = [];
  for (let i = 0; i < count; i++) {
    const dt = new Date(cur);
    dt.setUTCDate(cur.getUTCDate() - i * 7);
    const iso = dt.toISOString().slice(0, 10);
    const et = toEthiopianDate(dt);
    sundays.push({
      iso,
      ethiopian: et.numeric,
      shortEt: et.numeric,
      readableShort: `${et.monthName} ${et.day}`,
    });
  }
  return sundays.reverse();
}
