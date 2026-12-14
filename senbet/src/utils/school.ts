import type { AttendanceStatus, DepartmentId, DepartmentRecord, DivisionId, UserRole } from '../types';

export const GRADES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;

export const ADMIN_STAFF_ROLES: UserRole[] = ['head', 'deputy', 'secretary'];
export const LEADERSHIP_ROLES: UserRole[] = ['head', 'deputy'];

export function isAdminStaff(role?: UserRole | string | null): boolean {
  return Boolean(role && ADMIN_STAFF_ROLES.includes(role as UserRole));
}

export function isLeadershipRole(role?: UserRole | string | null): boolean {
  return Boolean(role && LEADERSHIP_ROLES.includes(role as UserRole));
}

export const DIVISIONS: { id: DivisionId; label: string; rangeLabel: string; grades: number[] }[] = [
  { id: 'wetani', label: 'ወጣኒ', rangeLabel: '1ኛ - 4ኛ ክፍል', grades: [1, 2, 3, 4] },
  { id: 'maekelawi', label: 'ማእከላዊ', rangeLabel: '5ኛ - 6ኛ ክፍል', grades: [5, 6] },
  { id: 'wetat', label: 'ወጣት', rangeLabel: '7ኛ - 12ኛ ክፍል', grades: [7, 8, 9, 10, 11, 12] },
];

export const DEFAULT_DEPARTMENTS: DepartmentRecord[] = [
  {
    id: 'education',
    label: 'ትምህርት ክፍል',
    description: 'የትምህርት ካሪኩለም፣ የመጽሐፍ ቅዱስና የቤተ ክርስቲያን ታሪክ ትምህርቶች አስተባባሪ',
    allowsMedia: false,
  },
  {
    id: 'choir',
    label: 'መዝሙር ክፍል',
    description: 'የመዝሙር ልምምድ፣ የበገናና የከበሮ አገልግሎት (PDF፣ ኦዲዮ እና ቪዲዮ ግብአቶች)',
    allowsMedia: true,
  },
  {
    id: 'property',
    label: 'ንብረት ክፍል',
    description: 'የሰንበት ትምህርት ቤቱ ንብረቶች፣ መጻሕፍትና ቁሳቁስ አስተዳደር',
    allowsMedia: false,
  },
  {
    id: 'charity',
    label: 'በጎ አድራጎት ክፍል',
    description: 'የድጋፍ፣ የጉብኝት እና የበጎ አድራጎት አገልግሎት ማስተባበሪያ',
    allowsMedia: false,
  },
  {
    id: 'member_admin',
    label: 'አባላት አስተዳደር ክፍል',
    description: 'የአባላት መረጃ፣ ስነ-ምግባርና ለሁሉም ክፍሎች መልእክት ማስተላለፊያ',
    allowsMedia: false,
  },
];

export let DEPARTMENTS: DepartmentRecord[] = [...DEFAULT_DEPARTMENTS];

export function syncDepartmentsRegistry(list: DepartmentRecord[]) {
  if (Array.isArray(list) && list.length > 0) {
    DEPARTMENTS = list;
  }
}

export function getDepartmentsList(): DepartmentRecord[] {
  return DEPARTMENTS;
}

export function doesDepartmentAllowMedia(dept: DepartmentId | null | undefined): boolean {
  if (!dept) return false;
  const found = DEPARTMENTS.find((d) => d.id === dept);
  if (found) {
    if (found.permissions) return Boolean(found.permissions.allowAudio || found.permissions.allowVideo);
    return Boolean(found.allowsMedia);
  }
  return dept === 'choir';
}

export const ROLE_LABELS: Record<UserRole, string> = {
  head: 'የሰንበት ትምህርት ቤት ዋና ሀላፊ',
  deputy: 'ምክትል ሀላፊ',
  secretary: 'ጸሐፊ',
  teacher: 'መምህር',
  student: 'ተማሪ',
  dept_head: 'የክፍል ሀላፊ (ተመዳቢ)',
  dept_member: 'የክፍል አባል',
  accountant: 'ሂሳብ ሹም',
};

export const ATTENDANCE_LABELS: Record<AttendanceStatus, string> = {
  present: 'ተገኝቷል',
  absent: 'ቀርቷል',
  late: 'አርፍዷል',
  excused: 'በፈቃድ',
};

export function getDivisionByGrade(grade: number): DivisionId {
  if (grade >= 1 && grade <= 4) return 'wetani';
  if (grade >= 5 && grade <= 6) return 'maekelawi';
  return 'wetat';
}

export function getDivisionLabel(division: DivisionId | 'all'): string {
  if (division === 'all') return 'ሁሉም ክፍሎች';
  return DIVISIONS.find((d) => d.id === division)?.label ?? division;
}

export function getGradeLabel(grade: number | null | undefined): string {
  if (!grade) return 'ያልተመደበ';
  const div = getDivisionLabel(getDivisionByGrade(grade));
  return `${grade}ኛ ክፍል (${div})`;
}

export function getDepartmentLabel(
  dept: DepartmentId | null | undefined,
  customList?: DepartmentRecord[]
): string {
  if (!dept) return '—';
  const list = customList || DEPARTMENTS;
  return list.find((d) => d.id === dept)?.label ?? dept;
}

export function calculateGradeByAge(age: number): number {
  if (age <= 10) return 1;
  if (age <= 14) return 3;
  if (age <= 17) return 5;
  return 7;
}

export function validateFullNameToGrandfather(name: string): boolean {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return parts.length >= 3;
}

export function formatMessageTarget(targetType: string, targetValue: string): string {
  if (targetType === 'all') return 'ሁሉም የሰንበት ትምህርት ቤት ክፍላት';
  if (targetType === 'teachers') return 'ሁሉም መምህራን';
  if (targetType === 'division') return `ክፍለ-ደረጃ፡ ${getDivisionLabel(targetValue as DivisionId)}`;
  if (targetType === 'grade') return `ክፍል፡ ${getGradeLabel(Number(targetValue))}`;
  if (targetType === 'department') return `ክፍል፡ ${getDepartmentLabel(targetValue as DepartmentId)}`;
  return targetValue;
}

// ---------- Ethiopian Calendar (ዓ.ም.) Utilities ----------
const ETHIOPIAN_MONTHS = [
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

const ETHIOPIAN_WEEKDAYS = [
  'እሑድ',
  'ሰኞ',
  'ማክሰኞ',
  'ረቡዕ',
  'ሐሙስ',
  'ዓርብ',
  'ቅዳሜ',
] as const;

function gregorianToJdn(year: number, month: number, day: number): number {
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

export interface EthiopianDateParts {
  year: number;
  month: number; // 1..13
  day: number; // 1..30 (or 1..6 for Pagume)
  monthName: string;
  weekdayName: string;
  formatted: string;
  short: string;
}

export function toEthiopianDate(input?: Date | string | null): EthiopianDateParts {
  let d: Date;
  if (input instanceof Date) {
    d = input;
  } else if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}/.test(input)) {
    const [y, m, day] = input.slice(0, 10).split('-').map(Number);
    d = new Date(Date.UTC(y, m - 1, day, 12, 0, 0));
  } else if (input) {
    const parsed = new Date(input);
    d = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  } else {
    d = new Date();
  }

  const gYear = d.getUTCFullYear();
  const gMonth = d.getUTCMonth() + 1;
  const gDay = d.getUTCDate();
  const weekdayName = ETHIOPIAN_WEEKDAYS[d.getUTCDay()] || '';

  const jdn = gregorianToJdn(gYear, gMonth, gDay);
  const JD_ETHIOPIC_EPOCH = 1724221;
  const etYear = Math.floor((4 * (jdn - JD_ETHIOPIC_EPOCH) + 1463) / 1461);
  const startOfYear = JD_ETHIOPIC_EPOCH + 365 * (etYear - 1) + Math.floor(etYear / 4);
  const dayOfYear = jdn - startOfYear;
  const etMonth = Math.min(13, Math.floor(dayOfYear / 30) + 1);
  const etDay = (dayOfYear % 30) + 1;
  const monthName = ETHIOPIAN_MONTHS[etMonth - 1] || 'መስከረም';

  return {
    year: etYear,
    month: etMonth,
    day: etDay,
    monthName,
    weekdayName,
    formatted: `${weekdayName}፣ ${monthName} ${etDay} ቀን ${etYear} ዓ.ም`,
    short: `${monthName} ${etDay}/${etYear}`,
  };
}

export function parseAppTimestamp(input?: Date | string | null): Date | null {
  if (!input) return null;
  if (input instanceof Date) {
    return Number.isNaN(input.getTime()) ? null : input;
  }
  const raw = String(input).trim();
  if (!raw) return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
    ? raw.replace(' ', 'T') + 'Z'
    : raw;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

const ETHIOPIA_UTC_OFFSET_MS = 3 * 60 * 60 * 1000;

function toAddisAbabaShiftedDate(date: Date): Date {
  return new Date(date.getTime() + ETHIOPIA_UTC_OFFSET_MS);
}

export function formatEthiopianTime(
  input?: Date | string | null,
  useEthiopian = true
): string {
  const parsed = parseAppTimestamp(input);
  if (!parsed) return '—';
  const eat = toAddisAbabaShiftedDate(parsed);
  const eatHour = eat.getUTCHours();
  const eatMinute = String(eat.getUTCMinutes()).padStart(2, '0');

  if (!useEthiopian) {
    const h12 = eatHour % 12 || 12;
    const ampm = eatHour >= 12 ? 'PM' : 'AM';
    return `${String(h12).padStart(2, '0')}:${eatMinute} ${ampm}`;
  }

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

export function formatEthiopianDate(input?: Date | string | null, useEthiopian = true): string {
  if (!input) return '—';
  if (!useEthiopian) {
    if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}/.test(input)) return input.slice(0, 10);
    const d = parseAppTimestamp(input);
    return d ? toAddisAbabaShiftedDate(d).toISOString().slice(0, 10) : String(input);
  }
  if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())) {
    return toEthiopianDate(input).formatted;
  }
  const parsed = parseAppTimestamp(input);
  if (!parsed) return toEthiopianDate(input).formatted;
  const eat = toAddisAbabaShiftedDate(parsed);
  const eatDayNoon = new Date(
    Date.UTC(eat.getUTCFullYear(), eat.getUTCMonth(), eat.getUTCDate(), 12, 0, 0)
  );
  return toEthiopianDate(eatDayNoon).formatted;
}

export function formatEthiopianDateTime(
  input?: Date | string | null,
  useEthiopian = true,
  options?: { compact?: boolean }
): string {
  const parsed = parseAppTimestamp(input);
  if (!parsed) return '—';
  const eat = toAddisAbabaShiftedDate(parsed);
  const timeLabel = formatEthiopianTime(parsed, useEthiopian);
  if (!useEthiopian) {
    const y = eat.getUTCFullYear();
    const m = String(eat.getUTCMonth() + 1).padStart(2, '0');
    const day = String(eat.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day} ${timeLabel}`;
  }
  const eatDayNoon = new Date(
    Date.UTC(eat.getUTCFullYear(), eat.getUTCMonth(), eat.getUTCDate(), 12, 0, 0)
  );
  const et = toEthiopianDate(eatDayNoon);
  const dateLabel = options?.compact
    ? `${et.monthName} ${et.day}/${et.year}`
    : `${et.monthName} ${et.day} ቀን ${et.year} ዓ.ም`;
  return `${dateLabel} · ${timeLabel}`;
}

export function formatLastSeenLabel(
  input?: Date | string | null,
  useEthiopian = true
): { label: string; isOnline: boolean } {
  const parsed = parseAppTimestamp(input);
  if (!parsed) return { label: 'ገና አልታየም', isOnline: false };
  const diffMs = Date.now() - parsed.getTime();
  if (diffMs >= -30_000 && diffMs <= 3 * 60 * 1000) {
    return { label: 'አሁን በመስመር ላይ', isOnline: true };
  }
  return {
    label: formatEthiopianDateTime(parsed, useEthiopian, { compact: true }),
    isOnline: false,
  };
}

export function getRecentSundays(count = 6, anchorIso?: string): Array<{ iso: string; ethiopian: string; shortEt: string }> {
  const base = anchorIso && /^\d{4}-\d{2}-\d{2}/.test(anchorIso)
    ? new Date(`${anchorIso.slice(0, 10)}T12:00:00Z`)
    : new Date();
  const cur = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), 12, 0, 0));
  const dow = cur.getUTCDay();
  cur.setUTCDate(cur.getUTCDate() - dow); // nearest past/current Sunday

  const sundays: Array<{ iso: string; ethiopian: string; shortEt: string }> = [];
  for (let i = 0; i < count; i++) {
    const dt = new Date(cur);
    dt.setUTCDate(cur.getUTCDate() - i * 7);
    const iso = dt.toISOString().slice(0, 10);
    const et = toEthiopianDate(dt);
    sundays.push({
      iso,
      ethiopian: `${et.day}/${et.month}/${et.year}`,
      shortEt: `${et.day}/${et.month}/${et.year}`,
    });
  }
  return sundays.reverse();
}

export function isStudentRegistrationUrl(loc?: { pathname?: string; search?: string; hash?: string }): boolean {
  if (typeof window === 'undefined' && !loc) return false;
  const pathname = (loc?.pathname ?? window.location.pathname ?? '/').replace(/\/+$/, '').toLowerCase();
  const search = loc?.search ?? window.location.search ?? '';
  const hash = (loc?.hash ?? window.location.hash ?? '').toLowerCase();
  if (pathname === '/register' || pathname === '/signup') return true;
  if (hash === '#register' || hash === '#signup') return true;
  const params = new URLSearchParams(search);
  const mode = (params.get('mode') || params.get('tab') || '').toLowerCase();
  return (
    params.get('register') === '1' ||
    params.get('register') === 'true' ||
    mode === 'register' ||
    mode === 'signup'
  );
}

export function getStudentRegistrationUrl(): string {
  if (typeof window === 'undefined') return '/register';
  return `${window.location.origin}/register`;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  if (typeof document !== 'undefined') {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.top = '-9999px';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  }
  return false;
}

