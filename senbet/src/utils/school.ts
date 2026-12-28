import type {
  AttendanceStatus,
  DelegatedPermission,
  DepartmentId,
  DepartmentRecord,
  DivisionId,
  UserRecord,
  UserRole,
} from '../types';

export const GRADES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;

export const ADMIN_STAFF_ROLES: UserRole[] = ['admin', 'head', 'deputy', 'secretary'];
export const LEADERSHIP_ROLES: UserRole[] = ['admin', 'head', 'deputy'];
export const TEACHER_ROLES: UserRole[] = ['teacher', 'timihirt_teacher', 'mezmur_teacher'];

export const DELEGATED_PERMISSIONS: ReadonlyArray<{
  key: DelegatedPermission;
  label: string;
  shortLabel: string;
  description: string;
}> = [
  {
    key: 'stats',
    label: 'ዳሽቦርድ (ስታቲስቲክስ)',
    shortLabel: 'ዳሽቦርድ',
    description: 'የተማሪዎች፣ የመምህራንና የአቴንዳንስ ስታቲስቲክስ ዳሽቦርድን ማየት',
  },
  {
    key: 'finance',
    label: 'ሂሳብ (ፋይናንስ)',
    shortLabel: 'ሂሳብ',
    description: 'የገቢ፣ ወጪ፣ ሂሳብ መዝገብ እና ወርሃዊ መዋጮ አስተዳደር',
  },
  {
    key: 'accounts',
    label: 'መለያዎች፣ ምዝገባና የክፍል ምደባ',
    shortLabel: 'መለያዎች',
    description: 'ተጠቃሚዎች፣ Pending ምዝገባዎች፣ የመምህራን ምደባና የተማሪዎች ዝውውር',
  },
  {
    key: 'exams',
    label: 'ውጤትና አቴንዳንስ',
    shortLabel: 'ውጤት',
    description: 'የፈተና ውጤቶችን ማስተዳደርና የአቴንዳንስ መዝገቦችን/ማንቂያዎችን ማየት',
  },
  {
    key: 'resources',
    label: 'የትምህርት ግብአቶች',
    shortLabel: 'ግብአቶች',
    description: 'የትምህርት ግብአቶችን ማየት እና አዲስ ግብአቶችን መጫን',
  },
];

export const DELEGATED_PERMISSION_KEYS: DelegatedPermission[] = DELEGATED_PERMISSIONS.map((p) => p.key);

export function sanitizeDelegatedPermissions(raw: unknown): DelegatedPermission[] {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set<string>(DELEGATED_PERMISSION_KEYS);
  const out: DelegatedPermission[] = [];
  for (const item of raw) {
    const key = String(item || '').trim() as DelegatedPermission;
    if (allowed.has(key) && !out.includes(key)) out.push(key);
  }
  return out;
}

export function getDelegatedPermissionLabel(key: DelegatedPermission): string {
  return DELEGATED_PERMISSIONS.find((p) => p.key === key)?.label || key;
}

export function getDelegatedPermissionShortLabel(key: DelegatedPermission): string {
  return DELEGATED_PERMISSIONS.find((p) => p.key === key)?.shortLabel || key;
}

export function hasDelegatedPermission(
  user: Pick<UserRecord, 'role' | 'delegatedPermissions'> | null | undefined,
  perm: DelegatedPermission
): boolean {
  if (!user) return false;
  if (isAdminStaff(user.role)) return true;
  if (user.role !== 'dept_head' && user.role !== 'dept_member') return false;
  return Array.isArray(user.delegatedPermissions) && user.delegatedPermissions.includes(perm);
}

export function isAdminStaff(role?: UserRole | string | null): boolean {
  return Boolean(role && ADMIN_STAFF_ROLES.includes(role as UserRole));
}

export function isLeadershipRole(role?: UserRole | string | null): boolean {
  return Boolean(role && LEADERSHIP_ROLES.includes(role as UserRole));
}

export function isTeacherRole(role?: UserRole | string | null): boolean {
  return Boolean(role && TEACHER_ROLES.includes(role as UserRole));
}

export function hasMemberAdminAttendanceAccess(
  user?: Pick<UserRecord, 'role' | 'member_admin_attendance_access'> | null
): boolean {
  if (!user) return false;
  if (isAdminStaff(user.role)) return true;
  return Boolean(user.member_admin_attendance_access);
}

export function normalizeRbacDepartment(
  dept?: string | null,
  role?: UserRole | string | null
): 'timihirt' | 'mezmur' | 'member_admin' | 'all' | null {
  if (role && ADMIN_STAFF_ROLES.includes(role as UserRole)) return 'all';
  if (role === 'timihirt_teacher') return 'timihirt';
  if (role === 'mezmur_teacher') return 'mezmur';
  const v = String(dept || '').trim().toLowerCase();
  if (v === 'timihirt' || v === 'education') return 'timihirt';
  if (v === 'mezmur' || v === 'choir') return 'mezmur';
  if (v === 'member_admin') return 'member_admin';
  if (v === 'all' && role && ADMIN_STAFF_ROLES.includes(role as UserRole)) return 'all';
  if (role === 'teacher') return 'timihirt';
  return null;
}

export function getRbacDepartmentLabel(dept?: string | null): string {
  const v = String(dept || '').trim().toLowerCase();
  if (v === 'timihirt' || v === 'education') return 'ትምህርት ክፍል (Timihirt)';
  if (v === 'mezmur' || v === 'choir') return 'መዝሙር ክፍል (Mezmur)';
  if (v === 'member_admin') return 'አባላት አስተዳደር ክፍል';
  if (v === 'all') return 'ሁሉም ክፍሎች (All)';
  return '—';
}

export function getEffectiveClassId(
  user?: Pick<UserRecord, 'assigned_class_id' | 'assignedGrade'> | null
): string | null {
  if (!user) return null;
  const raw = user.assigned_class_id != null && String(user.assigned_class_id).trim() !== ''
    ? String(user.assigned_class_id).trim()
    : user.assignedGrade != null && Number(user.assignedGrade) > 0
    ? String(user.assignedGrade)
    : '';
  return raw || null;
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
    allowsMedia: true,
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
    allowsMedia: true,
  },
  {
    id: 'charity',
    label: 'በጎ አድራጎት ክፍል',
    description: 'የድጋፍ፣ የጉብኝት እና የበጎ አድራጎት አገልግሎት ማስተባበሪያ',
    allowsMedia: true,
  },
  {
    id: 'member_admin',
    label: 'አባላት አስተዳደር ክፍል',
    description: 'የአባላት መረጃ፣ ስነ-ምግባርና ለሁሉም ክፍሎች መልእክት ማስተላለፊያ',
    allowsMedia: true,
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
  return true;
}

export const ROLE_LABELS: Record<UserRole, string> = {
  admin: 'አስተዳዳሪ (Admin)',
  head: 'የሰንበት ትምህርት ቤት ዋና ሀላፊ',
  deputy: 'ምክትል ሀላፊ',
  secretary: 'ጸሐፊ',
  teacher: 'መምህር',
  timihirt_teacher: 'የትምህርት ክፍል መምህር',
  mezmur_teacher: 'የመዝሙር ክፍል መምህር',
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

