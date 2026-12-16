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

// ---------- Ethiopian Calendar (ዓ.ም.) Utilities (Centralized in ethiopianCalendar.ts) ----------
export {
  ETHIOPIAN_MONTHS,
  ETHIOPIAN_MONTHS_EN,
  ETHIOPIAN_WEEKDAYS,
  ethiopianToGregorianDate,
  ethiopianToIso,
  ethiopianToJdn,
  formatEtMonthKeyParts,
  formatEtNumericParts,
  formatEthiopianDate,
  formatEthiopianDateTime,
  formatEthiopianMonthLabel,
  formatEthiopianNumeric,
  formatEthiopianReadable,
  formatEthiopianTime,
  formatLastSeenLabel,
  getCurrentEthiopianParts,
  getDaysInEthiopianMonth,
  getEthiopianMonthName,
  getRecentSundays,
  getTodayIsoEat,
  gregorianToJdn,
  isEthiopianLeapYear,
  isValidEthiopianDate,
  jdnToEthiopian,
  jdnToGregorian,
  parseAppTimestamp,
  parseEthiopianDateString,
  parseEthiopianMonthKey,
  toAddisAbabaShiftedDate,
  toEthiopianDate,
  toEthiopianMonthKey,
  type EthiopianDateParts,
} from './ethiopianCalendar';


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

