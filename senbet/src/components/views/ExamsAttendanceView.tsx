import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Award,
  Calendar,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Download,
  Edit3,
  FileSpreadsheet,
  GripVertical,
  Plus,
  Save,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { apiFetch } from '../../utils/api';
import { exportExamResultsPdf } from '../../utils/pdfExport';
import {
  exportAttendanceMatrix,
  exportUniversal,
  type UniversalExportFormat,
} from '../../utils/universalExport';
import {
  ATTENDANCE_LABELS,
  formatEthiopianNumeric,
  formatEthiopianReadable,
  getEffectiveClassId,
  getGradeLabel,
  getRbacDepartmentLabel,
  getRecentSundays,
  getTodayIsoEat,
  GRADES,
  hasDelegatedPermission,
  hasMemberAdminAttendanceAccess,
  isAdminStaff,
  isLeadershipRole,
  isTeacherRole,
  normalizeRbacDepartment,
  toEthiopianDate,
} from '../../utils/school';
import { EthiopianDateInput } from '../EthiopianDateInput';
import type {
  AbsenceAlert,
  AttendanceRecord,
  AttendanceStatus,
  ExamResult,
  RecordDepartment,
  SystemSettings,
  UserRecord,
} from '../../types';

interface ExamsAttendanceViewProps {
  currentUser: UserRecord;
  systemSettings?: SystemSettings;
}

const STATUS_CYCLE: AttendanceStatus[] = ['present', 'absent', 'late', 'excused'];

const STATUS_DOT_CLASSES: Record<AttendanceStatus, string> = {
  present: 'bg-emerald-400',
  absent: 'bg-rose-400',
  late: 'bg-amber-300',
  excused: 'bg-sky-400',
};

function formatStudentId(id: number | string): string {
  const num = Number(id);
  if (Number.isFinite(num) && num > 0) return String(Math.trunc(num)).padStart(3, '0');
  return String(id || '—');
}

function cellBadgeClasses(status?: AttendanceStatus): string {
  if (status === 'present') return 'border-emerald-400/60 bg-emerald-500/25 text-emerald-100';
  if (status === 'absent') return 'border-rose-400/60 bg-rose-500/25 text-rose-100';
  if (status === 'late') return 'border-amber-300/60 bg-amber-500/25 text-amber-100';
  if (status === 'excused') return 'border-sky-400/60 bg-sky-500/25 text-sky-100';
  return 'border-white/15 bg-white/5 text-white/60';
}

function normalizeAttendanceDept(dept?: string | null): RecordDepartment {
  const v = String(dept || '').trim().toLowerCase();
  if (v === 'mezmur' || v === 'choir') return 'mezmur';
  if (v === 'member_admin') return 'member_admin';
  return 'timihirt';
}

function shortDeptBadge(dept?: string | null): { label: string; cls: string } {
  const v = String(dept || '').trim().toLowerCase();
  if (v === 'mezmur' || v === 'choir') {
    return {
      label: 'መዝሙር',
      cls: 'border-purple-300/35 bg-purple-400/15 text-purple-100',
    };
  }
  if (v === 'member_admin') {
    return {
      label: 'አባላት አስተዳደር',
      cls: 'border-amber-300/35 bg-amber-400/15 text-amber-100',
    };
  }
  return {
    label: 'ትምህርት',
    cls: 'border-sky-300/35 bg-sky-400/15 text-sky-100',
  };
}

export function ExamsAttendanceView({ currentUser, systemSettings }: ExamsAttendanceViewProps) {
  const shouldReduceMotion = useReducedMotion();
  const isAdmin = isAdminStaff(currentUser.role);
  const isTeacher = isTeacherRole(currentUser.role);
  const hasExamsPerm = hasDelegatedPermission(currentUser, 'exams');
  const canMemberAdminAtt = hasMemberAdminAttendanceAccess(currentUser);
  const isMemberAdminOnly = !isAdmin && !isTeacher && canMemberAdminAtt;
  const showExamTab = !isMemberAdminOnly || hasExamsPerm;
  const teacherDept: RecordDepartment =
    normalizeRbacDepartment(currentUser.department, currentUser.role) === 'mezmur' ? 'mezmur' : 'timihirt';
  const teacherGrade = Number(currentUser.assignedGrade || getEffectiveClassId(currentUser) || 0);
  const [activeSubTab, setActiveSubTab] = useState<'exams' | 'attendance'>(
    showExamTab ? 'exams' : 'attendance'
  );
  const [exams, setExams] = useState<ExamResult[]>([]);
  const [attendance, setAttendance] = useState<AttendanceRecord[]>([]);
  const [absenceAlerts, setAbsenceAlerts] = useState<AbsenceAlert[]>([]);
  const [students, setStudents] = useState<UserRecord[]>([]);
  const [selectedGrade, setSelectedGrade] = useState<number>(isTeacher && teacherGrade ? teacherGrade : 0);
  const [deptFilter, setDeptFilter] = useState<'all' | RecordDepartment>(
    isMemberAdminOnly ? 'member_admin' : isTeacher ? teacherDept : 'all'
  );
  const [loading, setLoading] = useState(true);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // New exam form
  const [examStudentId, setExamStudentId] = useState('');
  const [examDept, setExamDept] = useState<RecordDepartment>(isTeacher ? teacherDept : 'timihirt');
  const [subject, setSubject] = useState(currentUser.subject || '');
  const [examTitle, setExamTitle] = useState('');
  const [score, setScore] = useState('');
  const [maxScore, setMaxScore] = useState('100');
  const [term, setTerm] = useState('1ኛ መንፈቅ ዓመት');
  const [remarks, setRemarks] = useState('');

  // Edit exam inline modal
  const [editingExam, setEditingExam] = useState<ExamResult | null>(null);

  // Excel-style Multi-Sunday Attendance state
  const [attDate, setAttDate] = useState(() => getTodayIsoEat());
  const [activeEditDate, setActiveEditDate] = useState<string>(() => getTodayIsoEat());
  const [customSessionDates, setCustomSessionDates] = useState<string[]>([]);
  const [dirtyCells, setDirtyCells] = useState<Record<string, { status: AttendanceStatus; note: string }>>({});
  const [columnOrders, setColumnOrders] = useState<Record<string, string[]>>({});
  const [orderDirty, setOrderDirty] = useState(false);
  const [dragColIso, setDragColIso] = useState<string | null>(null);
  const [dragOverColIso, setDragOverColIso] = useState<string | null>(null);
  const [popoverCell, setPopoverCell] = useState<{ studentId: number; dateIso: string } | null>(null);
  const [savingOrder, setSavingOrder] = useState(false);
  const [savingAtt, setSavingAtt] = useState(false);
  const [showAddDateModal, setShowAddDateModal] = useState(false);
  const [newSessionDate, setNewSessionDate] = useState<string>(() => getTodayIsoEat());
  const [newSessionDefaultStatus, setNewSessionDefaultStatus] = useState<AttendanceStatus>('present');
  const [addingDate, setAddingDate] = useState(false);
  const [deleteDateTarget, setDeleteDateTarget] = useState<string | null>(null);
  const [deletingDate, setDeletingDate] = useState(false);
  const [exportingKey, setExportingKey] = useState<string | null>(null);
  const [exportModalFormat, setExportModalFormat] = useState<UniversalExportFormat | null>(null);
  const [exportMode, setExportMode] = useState<'single' | 'range' | 'all'>('all');
  const [exportSingleDate, setExportSingleDate] = useState<string>(() => getTodayIsoEat());
  const [exportFromDate, setExportFromDate] = useState<string>(() => getTodayIsoEat());
  const [exportToDate, setExportToDate] = useState<string>(() => getTodayIsoEat());
  const [exportKeepOrder, setExportKeepOrder] = useState(true);

  const editingMemberAdmin = deptFilter === 'member_admin' && canMemberAdminAtt;
  const canSeeAllGrades = isAdmin || hasExamsPerm || editingMemberAdmin;
  const activeWriteDept: RecordDepartment | null = editingMemberAdmin
    ? 'member_admin'
    : isTeacher
    ? teacherDept
    : deptFilter === 'timihirt' || deptFilter === 'mezmur'
    ? deptFilter
    : null;
  const activeWriteGrade = editingMemberAdmin || isAdmin ? selectedGrade : isTeacher ? teacherGrade : selectedGrade;
  const isTeacherEditor = isTeacher && !editingMemberAdmin && teacherGrade > 0;
  const isGridEditor =
    isTeacherEditor ||
    (editingMemberAdmin && activeWriteGrade > 0) ||
    (isAdmin && activeWriteDept !== null && activeWriteGrade > 0);
  const canManageAttendance = isAdmin || isTeacher || hasExamsPerm || canMemberAdminAtt;
  const canManageExams = isLeadershipRole(currentUser.role) || isTeacher || hasExamsPerm;
  const showAbsenceAlerts = systemSettings?.absence_alerts !== false;
  const allowUniversalExport = systemSettings?.universal_exports !== false;

  async function loadAll() {
    setLoading(true);
    try {
      const [examRes, attRes] = await Promise.all([
        showExamTab
          ? apiFetch<{ exams: ExamResult[] }>('/api/exams')
          : Promise.resolve({ exams: [] as ExamResult[] }),
        apiFetch<{
          attendance: AttendanceRecord[];
          absenceAlerts?: AbsenceAlert[];
          columnOrders?: Record<string, string[]>;
        }>('/api/attendance'),
      ]);
      setExams(examRes.exams);
      setAttendance(attRes.attendance);
      setAbsenceAlerts(attRes.absenceAlerts || []);
      setColumnOrders(attRes.columnOrders || {});

      if (canManageAttendance) {
        const usersRes = await apiFetch<{ users: UserRecord[] }>('/api/users');
        const onlyStudents = usersRes.users.filter((u) => u.role === 'student' && u.status !== 'PENDING');
        setStudents(onlyStudents);
      }
    } catch (err: any) {
      setErrorMsg(err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadAll();
  }, []);

  useEffect(() => {
    if (!popoverCell) return;
    const handleOutside = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest('[data-att-popover="true"]')) return;
      setPopoverCell(null);
    };
    const handleEscape = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setPopoverCell(null);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [popoverCell]);

  const amharicCollator = useMemo(
    () => new Intl.Collator('am', { sensitivity: 'base', numeric: true }),
    []
  );

  const scopeOrderKey = useMemo(() => {
    if (!activeWriteDept || activeWriteGrade <= 0) return '';
    if (activeWriteDept === 'member_admin') {
      return isAdmin
        ? `member_admin:${activeWriteGrade}:admin`
        : `member_admin:${activeWriteGrade}:u${currentUser.id}`;
    }
    return `${activeWriteDept}:${activeWriteGrade}`;
  }, [activeWriteDept, activeWriteGrade, isAdmin, currentUser.id]);

  const baseSundayCols = useMemo(() => getRecentSundays(6, attDate), [attDate]);

  const matchesDept = (recDept?: string | null) => {
    const norm = normalizeAttendanceDept(recDept);
    if (isMemberAdminOnly) return norm === 'member_admin';
    if (isTeacher) {
      if (canMemberAdminAtt) return deptFilter === 'all' ? norm === teacherDept || norm === 'member_admin' : norm === deptFilter;
      return norm === teacherDept;
    }
    if (deptFilter !== 'all') return norm === deptFilter;
    return true;
  };

  const visibleStudents = useMemo(() => {
    const filtered = students.filter((s) => {
      if (editingMemberAdmin || isAdmin || hasExamsPerm) {
        return selectedGrade > 0 ? Number(s.assignedGrade || getEffectiveClassId(s) || 0) === selectedGrade : true;
      }
      if (isTeacher) return Number(s.assignedGrade || getEffectiveClassId(s) || 0) === teacherGrade;
      if (selectedGrade > 0) return Number(s.assignedGrade || getEffectiveClassId(s) || 0) === selectedGrade;
      return true;
    });
    return [...filtered].sort((a, b) => {
      const cmp = amharicCollator.compare(a.fullName || '', b.fullName || '');
      if (cmp !== 0) return cmp;
      return a.id - b.id;
    });
  }, [students, editingMemberAdmin, isAdmin, hasExamsPerm, isTeacher, teacherGrade, selectedGrade, amharicCollator]);

  const savedLookup = useMemo(() => {
    const map = new Map<string, AttendanceRecord>();
    for (const rec of attendance) {
      if (activeWriteDept) {
        const recDeptNorm = normalizeAttendanceDept(rec.department);
        if (recDeptNorm !== activeWriteDept) continue;
      }
      if (activeWriteGrade > 0 && Number(rec.grade) !== activeWriteGrade) continue;
      map.set(`${rec.studentId}|${rec.date}`, rec);
    }
    return map;
  }, [attendance, activeWriteDept, activeWriteGrade]);

  const takenDateStats = useMemo(() => {
    const counts = new Map<string, number>();
    for (const rec of attendance) {
      if (activeWriteDept) {
        const recDeptNorm = normalizeAttendanceDept(rec.department);
        if (recDeptNorm !== activeWriteDept) continue;
      }
      if (activeWriteGrade > 0 && Number(rec.grade) !== activeWriteGrade) continue;
      if (rec.date) counts.set(rec.date, (counts.get(rec.date) || 0) + 1);
    }
    return counts;
  }, [attendance, activeWriteDept, activeWriteGrade]);

  const takenDatesDesc = useMemo(
    () => Array.from(takenDateStats.keys()).sort((a, b) => b.localeCompare(a)),
    [takenDateStats]
  );

  const buildDateCol = (iso: string) => {
    const dt = new Date(`${iso.slice(0, 10)}T12:00:00Z`);
    const et = toEthiopianDate(dt);
    return {
      iso,
      year: et.year,
      month: et.monthName,
      day: et.day,
      ethiopian: et.numeric,
      shortEt: et.numeric,
      readableShort: `${et.monthName} ${et.day}`,
    };
  };

  const orderedDateCols = useMemo(() => {
    type DateCol = {
      iso: string;
      year: number;
      month: string;
      day: number;
      ethiopian: string;
      shortEt: string;
      readableShort: string;
    };
    const map = new Map<string, DateCol>();
    for (const col of baseSundayCols) {
      map.set(col.iso, buildDateCol(col.iso));
    }
    for (const d of customSessionDates) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && !map.has(d)) map.set(d, buildDateCol(d));
    }
    for (const d of takenDatesDesc) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && !map.has(d)) map.set(d, buildDateCol(d));
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(activeEditDate) && !map.has(activeEditDate)) {
      map.set(activeEditDate, buildDateCol(activeEditDate));
    }

    const savedOrder = scopeOrderKey ? columnOrders[scopeOrderKey] || [] : [];
    for (const d of savedOrder) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && !map.has(d)) map.set(d, buildDateCol(d));
    }

    const ordered: DateCol[] = [];
    const used = new Set<string>();
    for (const iso of savedOrder) {
      const col = map.get(iso);
      if (col && !used.has(iso)) {
        ordered.push(col);
        used.add(iso);
      }
    }
    const remaining = Array.from(map.values())
      .filter((col) => !used.has(col.iso))
      .sort((a, b) => a.iso.localeCompare(b.iso));
    return [...ordered, ...remaining];
  }, [baseSundayCols, customSessionDates, takenDatesDesc, activeEditDate, columnOrders, scopeOrderKey]);

  const targetSessionIso =
    /^\d{4}-\d{2}-\d{2}$/.test(activeEditDate) && orderedDateCols.some((c) => c.iso === activeEditDate)
      ? activeEditDate
      : orderedDateCols[orderedDateCols.length - 1]?.iso || attDate;

  async function persistColumnOrder(nextDates: string[]) {
    if (!isGridEditor || !activeWriteDept || activeWriteGrade <= 0 || !scopeOrderKey) return;
    const sanitized = Array.from(new Set(nextDates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))));
    const prevOrder = columnOrders[scopeOrderKey];
    setColumnOrders((prev) => ({ ...prev, [scopeOrderKey]: sanitized }));
    setOrderDirty(true);
    setSavingOrder(true);
    try {
      const res = await apiFetch<{ ok: boolean; dates: string[]; key?: string }>('/api/attendance/column-order', {
        method: 'PUT',
        body: JSON.stringify({
          department: activeWriteDept,
          grade: activeWriteGrade,
          dates: sanitized,
        }),
      });
      if (Array.isArray(res.dates)) {
        setColumnOrders((prev) => ({ ...prev, [scopeOrderKey]: res.dates }));
      }
      setOrderDirty(false);
    } catch (err: any) {
      setColumnOrders((prev) => {
        const next = { ...prev };
        if (prevOrder) next[scopeOrderKey] = prevOrder;
        else delete next[scopeOrderKey];
        return next;
      });
      setOrderDirty(false);
      setErrorMsg(err?.message || 'የቀን ዓምዶች ቅደም ተከተልን ማስቀመጥ አልተቻለም።');
    } finally {
      setSavingOrder(false);
    }
  }

  function moveDateColumn(fromIso: string, direction: -1 | 1) {
    if (!isGridEditor) return;
    const list = orderedDateCols.map((c) => c.iso);
    const idx = list.indexOf(fromIso);
    const nextIdx = idx + direction;
    if (idx < 0 || nextIdx < 0 || nextIdx >= list.length) return;
    const next = [...list];
    const [moved] = next.splice(idx, 1);
    next.splice(nextIdx, 0, moved);
    void persistColumnOrder(next);
  }

  function reorderDateColumns(fromIso: string, toIso: string) {
    if (!isGridEditor || fromIso === toIso) return;
    const list = orderedDateCols.map((c) => c.iso);
    const fromIdx = list.indexOf(fromIso);
    const toIdx = list.indexOf(toIso);
    if (fromIdx < 0 || toIdx < 0) return;
    const next = [...list];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    void persistColumnOrder(next);
  }

  function getCellState(studentId: number, dateIso: string): { status: AttendanceStatus | undefined; note: string } {
    const key = `${studentId}|${dateIso}`;
    if (dirtyCells[key]) return dirtyCells[key];
    const saved = savedLookup.get(key);
    return saved ? { status: saved.status, note: saved.note || '' } : { status: undefined, note: '' };
  }

  function setCellStatus(studentId: number, dateIso: string, nextStatus: AttendanceStatus) {
    if (!isGridEditor) return;
    const key = `${studentId}|${dateIso}`;
    const existing = getCellState(studentId, dateIso);
    setActiveEditDate(dateIso);
    setDirtyCells((prev) => ({
      ...prev,
      [key]: { status: nextStatus, note: existing.note },
    }));
  }

  function cycleCellStatus(studentId: number, dateIso: string) {
    if (!isGridEditor) return;
    const cur = getCellState(studentId, dateIso).status;
    const idx = cur ? STATUS_CYCLE.indexOf(cur) : -1;
    const next = STATUS_CYCLE[(idx + 1) % STATUS_CYCLE.length];
    setCellStatus(studentId, dateIso, next);
  }

  function handleCellKeyDown(e: React.KeyboardEvent, studentId: number, dateIso: string) {
    if (!isGridEditor) return;
    const k = e.key.toLowerCase();
    if (k === 'p' || k === '1') {
      e.preventDefault();
      setCellStatus(studentId, dateIso, 'present');
    } else if (k === 'a' || k === '2') {
      e.preventDefault();
      setCellStatus(studentId, dateIso, 'absent');
    } else if (k === 'l' || k === '3') {
      e.preventDefault();
      setCellStatus(studentId, dateIso, 'late');
    } else if (k === 'e' || k === '4') {
      e.preventDefault();
      setCellStatus(studentId, dateIso, 'excused');
    }
  }

  function handleSelectDateToEdit(isoDate: string) {
    if (!isGridEditor || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return;
    setErrorMsg('');
    setActiveEditDate(isoDate);
    setCustomSessionDates((prev) => (prev.includes(isoDate) ? prev : [...prev, isoDate]));
    const label = `${formatEthiopianNumeric(isoDate)} (${formatEthiopianReadable(isoDate)})`;
    setStatusMsg(`የ${label} የአቴንዳንስ መዝገብ ወደ ሰንጠረዡ ተጭኗል። ሴሎችን አስተካክለው "ሁሉንም አስቀምጥ" ይጫኑ።`);
  }

  function openAddDateModal() {
    if (!isGridEditor) return;
    setErrorMsg('');
    setStatusMsg('');
    setNewSessionDate(attDate || getTodayIsoEat());
    setNewSessionDefaultStatus('present');
    setShowAddDateModal(true);
  }

  function markLatestSundayAllPresent() {
    if (!isGridEditor) return;
    const targetIso = targetSessionIso;
    setDirtyCells((prev) => {
      const next = { ...prev };
      for (const s of visibleStudents) {
        const key = `${s.id}|${targetIso}`;
        const existing = next[key] || { note: savedLookup.get(key)?.note || '' };
        next[key] = { status: 'present', note: existing.note };
      }
      return next;
    });
    setStatusMsg(`ለቀን ${formatEthiopianNumeric(targetIso)} ሁሉም ተማሪዎች P (ተገኝቷል) ተብለዋል። ለማስቀመጥ "ሁሉንም አስቀምጥ" ይጫኑ።`);
  }

  const visibleExams = exams.filter((e) => {
    if (!matchesDept(e.department)) return false;
    if (canSeeAllGrades && selectedGrade > 0) return e.grade === selectedGrade;
    return true;
  });

  const visibleAttendanceHistory = useMemo(() => {
    const filtered = attendance.filter((a) => {
      if (!matchesDept(a.department)) return false;
      if (canSeeAllGrades && selectedGrade > 0) return a.grade === selectedGrade;
      return true;
    });
    return [...filtered].sort((a, b) => {
      const dateCmp = (b.date || '').localeCompare(a.date || '');
      if (dateCmp !== 0) return dateCmp;
      return amharicCollator.compare(a.studentName || '', b.studentName || '');
    });
  }, [attendance, isMemberAdminOnly, isTeacher, canMemberAdminAtt, teacherDept, deptFilter, canSeeAllGrades, selectedGrade, amharicCollator]);

  const filteredAlerts = absenceAlerts.filter((al) => {
    if (!matchesDept((al as any).department)) return false;
    if (canSeeAllGrades && selectedGrade > 0) return al.grade === selectedGrade;
    return true;
  });

  const avgScorePct =
    visibleExams.length > 0
      ? Math.round(
          visibleExams.reduce((acc, item) => acc + (item.maxScore > 0 ? (item.score / item.maxScore) * 100 : 0), 0) /
            visibleExams.length
        )
      : 0;

  const attendanceRatePct =
    visibleAttendanceHistory.length > 0
      ? Math.round(
          (visibleAttendanceHistory.filter((a) => a.status === 'present' || a.status === 'late').length /
            visibleAttendanceHistory.length) *
            100
        )
      : 0;

  const kpiCards = [
    ...(canManageAttendance
      ? [
          {
            title: 'የክፍሉ ተማሪዎች',
            value: visibleStudents.length,
            sub: editingMemberAdmin
              ? `${selectedGrade > 0 ? getGradeLabel(selectedGrade) : 'ሁሉም ክፍሎች'} · አባላት አስተዳደር`
              : isTeacher
              ? `${getGradeLabel(teacherGrade)} · ${shortDeptBadge(teacherDept).label}`
              : 'በተመረጠው ክፍል',
            icon: Users,
            gradient: 'from-amber-400 to-orange-500',
            trendColor: 'text-amber-200',
          },
        ]
      : []),
    ...(showExamTab
      ? [
          {
            title: 'የተመዘገቡ ፈተናዎች',
            value: visibleExams.length,
            sub: 'የፈተና ውጤት መዝገብ',
            icon: FileSpreadsheet,
            gradient: 'from-sky-400 to-indigo-500',
            trendColor: 'text-sky-200',
          },
          {
            title: 'አማካይ የፈተና ውጤት',
            value: `${avgScorePct}%`,
            sub: 'አማካይ አፈጻጸም',
            icon: Award,
            gradient: 'from-emerald-400 to-teal-500',
            trendColor: 'text-emerald-300',
          },
        ]
      : []),
    {
      title: 'የአቴንዳንስ መገኘት',
      value: `${attendanceRatePct}%`,
      sub: `${visibleAttendanceHistory.length} ጠቅላላ መዝገቦች`,
      icon: ClipboardCheck,
      gradient: 'from-rose-400 to-amber-500',
      trendColor: 'text-emerald-300',
    },
  ];

  async function handleAddExam(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await apiFetch<{ exam: ExamResult }>('/api/exams', {
        method: 'POST',
        body: JSON.stringify({
          studentId: Number(examStudentId),
          subject,
          examTitle,
          score: Number(score),
          maxScore: Number(maxScore),
          term,
          remarks,
          department: isTeacher ? teacherDept : examDept,
        }),
      });
      setExams((prev) => [res.exam, ...prev]);
      setScore('');
      setRemarks('');
      setStatusMsg('የፈተና ውጤቱ በተሳካ ሁኔታ ተመዝግቧል።');
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  }

  async function handleUpdateExam(e: React.FormEvent) {
    e.preventDefault();
    if (!editingExam) return;
    setErrorMsg('');
    try {
      const res = await apiFetch<{ exam: ExamResult }>(`/api/exams/${editingExam.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          subject: editingExam.subject,
          examTitle: editingExam.examTitle,
          score: Number(editingExam.score),
          maxScore: Number(editingExam.maxScore),
          term: editingExam.term,
          remarks: editingExam.remarks,
        }),
      });
      setExams((prev) => prev.map((x) => (x.id === res.exam.id ? res.exam : x)));
      setEditingExam(null);
      setStatusMsg('የፈተና ውጤቱ ተስተካክሏል።');
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  }

  async function handleDeleteExam(id: number) {
    try {
      await apiFetch(`/api/exams/${id}`, { method: 'DELETE' });
      setExams((prev) => prev.filter((x) => x.id !== id));
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  }

  async function handleConfirmAddDate(e: React.FormEvent) {
    e.preventDefault();
    if (!isGridEditor || !activeWriteDept || activeWriteGrade <= 0) return;
    setErrorMsg('');
    setStatusMsg('');
    const chosenDate = (newSessionDate || attDate || getTodayIsoEat()).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(chosenDate)) {
      setErrorMsg('እባክዎ ትክክለኛ የኢትዮጵያ ቀን ይምረጡ።');
      return;
    }
    if (takenDateStats.has(chosenDate)) {
      setErrorMsg(`ቀን ${formatEthiopianNumeric(chosenDate)} በዚህ ክፍል ውስጥ አስቀድሞ ተመዝግቧል። ለማስተካከል ቀኑን ከሰንጠረዡ ይምረጡ።`);
      return;
    }
    setAddingDate(true);
    try {
      const currentOrder = orderedDateCols.map((c) => c.iso);
      const nextOrder = currentOrder.includes(chosenDate) ? currentOrder : [...currentOrder, chosenDate];
      const res = await apiFetch<{ ok: boolean; date: string; createdCount: number }>('/api/attendance/date', {
        method: 'POST',
        body: JSON.stringify({
          date: chosenDate,
          defaultStatus: newSessionDefaultStatus,
          grade: activeWriteGrade,
          department: activeWriteDept,
          columnOrder: nextOrder,
        }),
      });
      setCustomSessionDates((prev) => (prev.includes(chosenDate) ? prev : [...prev, chosenDate]));
      if (scopeOrderKey) {
        setColumnOrders((prev) => ({ ...prev, [scopeOrderKey]: nextOrder }));
      }
      setActiveEditDate(chosenDate);
      setShowAddDateModal(false);
      await loadAll();
      setStatusMsg(
        `አዲስ የአቴንዳንስ ቀን ${formatEthiopianNumeric(chosenDate)} (${formatEthiopianReadable(chosenDate)}) ለ${res.createdCount} ተማሪዎች ተጨምሯል።`
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'አዲስ ቀን መጨመር አልተቻለም።');
    } finally {
      setAddingDate(false);
    }
  }

  async function handleConfirmDeleteDate() {
    if (!isGridEditor || !deleteDateTarget || !activeWriteDept || activeWriteGrade <= 0) return;
    const targetIso = deleteDateTarget;
    setErrorMsg('');
    setStatusMsg('');
    setDeletingDate(true);
    try {
      const qs = new URLSearchParams({
        grade: String(activeWriteGrade),
        department: activeWriteDept,
      });
      const res = await apiFetch<{ ok: boolean; deletedCount: number }>(
        `/api/attendance/date/${encodeURIComponent(targetIso)}?${qs.toString()}`,
        { method: 'DELETE' }
      );
      setDirtyCells((prev) => {
        const next: Record<string, { status: AttendanceStatus; note: string }> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (!k.endsWith(`|${targetIso}`)) next[k] = v;
        }
        return next;
      });
      setCustomSessionDates((prev) => prev.filter((d) => d !== targetIso));
      if (scopeOrderKey) {
        setColumnOrders((prev) => ({
          ...prev,
          [scopeOrderKey]: (prev[scopeOrderKey] || []).filter((d) => d !== targetIso),
        }));
      }
      if (activeEditDate === targetIso) {
        setActiveEditDate(attDate !== targetIso ? attDate : getTodayIsoEat());
      }
      setDeleteDateTarget(null);
      await loadAll();
      setStatusMsg(
        `የ${formatEthiopianNumeric(targetIso)} (${formatEthiopianReadable(targetIso)}) የአቴንዳንስ መዝገቦች (${res.deletedCount} ሴሎች) ተሰርዘዋል።`
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'የተመረጠውን ቀን መሰረዝ አልተቻለም።');
    } finally {
      setDeletingDate(false);
    }
  }

  async function handleBatchSaveAttendance() {
    if (!isGridEditor || !activeWriteDept || activeWriteGrade <= 0) return;
    setErrorMsg('');
    setStatusMsg('');
    const dirtyEntries = Object.entries(dirtyCells).map(([key, val]) => {
      const [sid, date] = key.split('|');
      return {
        studentId: Number(sid),
        date,
        status: val.status,
        note: val.note,
      };
    });

    const currentOrder = orderedDateCols.map((c) => c.iso);
    if (dirtyEntries.length === 0 && currentOrder.length === 0) return;

    setSavingAtt(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        saved: number;
        key?: string;
        columnOrder?: string[];
      }>('/api/attendance/bulk', {
        method: 'POST',
        body: JSON.stringify({
          grade: activeWriteGrade,
          department: activeWriteDept,
          entries: dirtyEntries,
          columnOrder: currentOrder,
        }),
      });
      setDirtyCells({});
      setOrderDirty(false);
      if (scopeOrderKey && Array.isArray(res.columnOrder)) {
        setColumnOrders((prev) => ({ ...prev, [scopeOrderKey]: res.columnOrder! }));
      }
      await loadAll();
      const totalSaved = res.saved ?? dirtyEntries.length;
      const savedOrderLen = Array.isArray(res.columnOrder) ? res.columnOrder.length : currentOrder.length;
      setStatusMsg(
        totalSaved > 0
          ? `${totalSaved} የተቀየሩ የአቴንዳንስ ሴሎች እና የ${savedOrderLen} የቀን ዓምዶች ቅደም ተከተል በአንድ ጊዜ ተቀምጠዋል።`
          : `የ${savedOrderLen} የቀን ዓምዶች ቅደም ተከተል በአንድ ጊዜ ተቀምጧል።`
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'አቴንዳንስን ማስቀመጥ አልተቻለም።');
    } finally {
      setSavingAtt(false);
    }
  }

  async function handleExportExams(format: UniversalExportFormat) {
    setErrorMsg('');
    setStatusMsg('');
    setExportingKey(`exams-${format}`);
    try {
      if (format === 'pdf') {
        await exportExamResultsPdf(
          visibleExams,
          canManageAttendance ? gradeScopeLabel : currentUser.fullName,
          currentUser.fullName
        );
      } else {
        const today = getTodayIsoEat();
        const todayEtNumeric = formatEthiopianNumeric(today);
        await exportUniversal({
          format,
          title: `የተማሪዎች የፈተና ውጤት መግለጫ (${canManageAttendance ? gradeScopeLabel : currentUser.fullName})`,
          meta: `ቀን፡ ${formatEthiopianReadable(today)} (${todayEtNumeric}) · አዘጋጅ፡ ${currentUser.fullName}`,
          headers: ['ተ.ቁ', 'ተማሪ', 'ክፍል', 'የትምህርት አይነት', 'ፈተና', 'ውጤት', 'አስተያየት'],
          rows: visibleExams.map((x, idx) => [
            idx + 1,
            x.studentName || '',
            getGradeLabel(x.grade),
            x.subject,
            x.examTitle,
            `${x.score} / ${x.maxScore}`,
            x.remarks || '—',
          ]),
          filenameBase: `ውጤት_${todayEtNumeric.replace(/\//g, '-')}`,
        });
      }
      setStatusMsg(`የፈተና ውጤቱ በ${format.toUpperCase()} ተዘጋጅቶ ወርዷል።`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'ማውረድ አልተቻለም።');
    } finally {
      setExportingKey(null);
    }
  }

  const availableExportDates = useMemo(() => {
    if (isGridEditor) {
      const recordedSet = new Set(takenDatesDesc);
      const fromMatrix = orderedDateCols.filter((c) => recordedSet.has(c.iso));
      return fromMatrix.length > 0 ? fromMatrix : orderedDateCols;
    }
    const unique = Array.from(
      new Set(visibleAttendanceHistory.map((r) => r.date).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))
    ).sort((a, b) => a.localeCompare(b));
    return unique.map((iso) => buildDateCol(iso));
  }, [isGridEditor, takenDatesDesc, orderedDateCols, visibleAttendanceHistory]);

  const historyMatrix = useMemo(() => {
    const dateSet = new Set<string>();
    const rowMap = new Map<
      number,
      { id: number; fullName: string; byDate: Map<string, AttendanceRecord[]> }
    >();
    for (const rec of visibleAttendanceHistory) {
      if (rec.date && /^\d{4}-\d{2}-\d{2}$/.test(rec.date)) {
        dateSet.add(rec.date);
      }
      if (!rowMap.has(rec.studentId)) {
        rowMap.set(rec.studentId, {
          id: rec.studentId,
          fullName: rec.studentName || `#${rec.studentId}`,
          byDate: new Map(),
        });
      }
      const studentRow = rowMap.get(rec.studentId)!;
      if (!studentRow.byDate.has(rec.date)) {
        studentRow.byDate.set(rec.date, []);
      }
      studentRow.byDate.get(rec.date)!.push(rec);
    }

    const savedOrder = scopeOrderKey ? columnOrders[scopeOrderKey] || [] : [];
    const orderedIsos: string[] = [];
    const usedIsos = new Set<string>();
    for (const iso of savedOrder) {
      if (dateSet.has(iso) && !usedIsos.has(iso)) {
        orderedIsos.push(iso);
        usedIsos.add(iso);
      }
    }
    const remainingIsos = Array.from(dateSet)
      .filter((iso) => !usedIsos.has(iso))
      .sort((a, b) => a.localeCompare(b));
    const columns = [...orderedIsos, ...remainingIsos].map((iso) => buildDateCol(iso));

    const rows = Array.from(rowMap.values()).sort((a, b) => {
      const cmp = amharicCollator.compare(a.fullName, b.fullName);
      return cmp !== 0 ? cmp : a.id - b.id;
    });

    return { columns, rows };
  }, [visibleAttendanceHistory, scopeOrderKey, columnOrders, amharicCollator]);

  const selectedExportColumns = useMemo(() => {
    const base = [...availableExportDates];
    let filtered = base;
    if (exportMode === 'single') {
      filtered = base.filter((c) => c.iso === exportSingleDate);
    } else if (exportMode === 'range') {
      const minD = exportFromDate && exportToDate && exportFromDate > exportToDate ? exportToDate : exportFromDate;
      const maxD = exportFromDate && exportToDate && exportFromDate > exportToDate ? exportFromDate : exportToDate;
      filtered = base.filter((c) => {
        if (minD && c.iso < minD) return false;
        if (maxD && c.iso > maxD) return false;
        return true;
      });
    }
    if (!exportKeepOrder) {
      return [...filtered].sort((a, b) => a.iso.localeCompare(b.iso));
    }
    return filtered;
  }, [availableExportDates, exportMode, exportSingleDate, exportFromDate, exportToDate, exportKeepOrder]);

  function openExportModal(format: UniversalExportFormat) {
    setErrorMsg('');
    const chronological = [...availableExportDates].map((c) => c.iso).sort((a, b) => a.localeCompare(b));
    const fallbackToday = getTodayIsoEat();
    const earliest = chronological[0] || fallbackToday;
    const latest = chronological[chronological.length - 1] || fallbackToday;
    setExportMode('all');
    setExportSingleDate(takenDateStats.has(targetSessionIso) ? targetSessionIso : latest);
    setExportFromDate(earliest);
    setExportToDate(latest);
    setExportKeepOrder(true);
    setExportModalFormat(format);
  }

  async function handleConfirmExportAttendance() {
    if (!exportModalFormat) return;
    const format = exportModalFormat;
    if (selectedExportColumns.length === 0) {
      setErrorMsg('እባክዎ ቢያንስ አንድ የአቴንዳንስ ቀን ይምረጡ።');
      return;
    }
    setErrorMsg('');
    setStatusMsg('');
    setExportingKey(`att-${format}`);
    try {
      const today = getTodayIsoEat();
      const todayEtNumeric = formatEthiopianNumeric(today);
      const selectedDateSet = new Set(selectedExportColumns.map((c) => c.iso));
      const rangeSummary =
        exportMode === 'single'
          ? formatEthiopianNumeric(selectedExportColumns[0].iso)
          : exportMode === 'range'
          ? `${formatEthiopianNumeric(exportFromDate)} - ${formatEthiopianNumeric(exportToDate)}`
          : `ሁሉም (${selectedExportColumns.length} ቀናት)`;

      if (isGridEditor && visibleStudents.length > 0) {
        await exportAttendanceMatrix({
          format,
          title: `የተማሪዎች አቴንዳንስ መዝገብ (${gradeScopeLabel})`,
          meta: `ቀን፡ ${formatEthiopianReadable(today)} (${todayEtNumeric}) · ክልል፡ ${rangeSummary} · አዘጋጅ፡ ${currentUser.fullName} · ተማሪዎች፡ ${visibleStudents.length} · ዓምዶች፡ ${selectedExportColumns.length}${exportKeepOrder ? ' · በተቀመጠው ቅደም ተከተል' : ' · በቀን ቅደም ተከተል'}`,
          columns: selectedExportColumns.map((c) => ({
            iso: c.iso,
            year: c.year,
            month: c.month,
            day: c.day,
          })),
          rows: visibleStudents.map((st) => ({
            id: formatStudentId(st.id),
            fullName: st.fullName,
            statuses: selectedExportColumns.map((col) => {
              const stVal = getCellState(st.id, col.iso).status;
              return stVal ? ATTENDANCE_LABELS[stVal] : '—';
            }),
          })),
          filenameBase: `አቴንዳንስ_ሰንጠረዥ_${todayEtNumeric.replace(/\//g, '-')}`,
        });
      } else {
        const filteredRows = visibleAttendanceHistory.filter((r) => selectedDateSet.has(r.date));
        const groupedStudents = new Map<number, { id: number; fullName: string; byDate: Map<string, AttendanceStatus> }>();
        for (const r of filteredRows) {
          if (!groupedStudents.has(r.studentId)) {
            groupedStudents.set(r.studentId, {
              id: r.studentId,
              fullName: r.studentName || `#${r.studentId}`,
              byDate: new Map(),
            });
          }
          groupedStudents.get(r.studentId)!.byDate.set(r.date, r.status);
        }
        const sortedMatrixRows = Array.from(groupedStudents.values()).sort((a, b) => {
          const cmp = amharicCollator.compare(a.fullName, b.fullName);
          return cmp !== 0 ? cmp : a.id - b.id;
        });

        await exportAttendanceMatrix({
          format,
          title: `የተማሪዎች አቴንዳንስ ሪፖርት (${canManageAttendance ? gradeScopeLabel : currentUser.fullName})`,
          meta: `ቀን፡ ${formatEthiopianReadable(today)} (${todayEtNumeric}) · ክልል፡ ${rangeSummary} · አዘጋጅ፡ ${currentUser.fullName} · ተማሪዎች፡ ${sortedMatrixRows.length} · ዓምዶች፡ ${selectedExportColumns.length}`,
          columns: selectedExportColumns.map((c) => ({
            iso: c.iso,
            year: c.year,
            month: c.month,
            day: c.day,
          })),
          rows: sortedMatrixRows.map((st) => ({
            id: formatStudentId(st.id),
            fullName: st.fullName,
            statuses: selectedExportColumns.map((col) => {
              const stVal = st.byDate.get(col.iso);
              return stVal ? ATTENDANCE_LABELS[stVal] : '—';
            }),
          })),
          filenameBase: `አቴንዳንስ_${todayEtNumeric.replace(/\//g, '-')}`,
        });
      }
      setExportModalFormat(null);
      setStatusMsg(
        `የ${selectedExportColumns.length} ቀናት አቴንዳንስ ሪፖርት በ${format.toUpperCase()} ተዘጋጅቶ ወርዷል።`
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'ማውረድ አልተቻለም።');
    } finally {
      setExportingKey(null);
    }
  }

  const gradeScopeLabel = editingMemberAdmin
    ? `${selectedGrade > 0 ? getGradeLabel(selectedGrade) : 'ሁሉም ክፍሎች (1ኛ - 12ኛ)'} · ${getRbacDepartmentLabel('member_admin')}`
    : isTeacher
    ? `${getGradeLabel(teacherGrade)} · ${getRbacDepartmentLabel(teacherDept)}${
        currentUser.subject ? ` - ${currentUser.subject}` : ''
      }`
    : `${selectedGrade > 0 ? getGradeLabel(selectedGrade) : 'ሁሉም ክፍሎች (1ኛ - 12ኛ)'}${
        deptFilter !== 'all' ? ` · ${getRbacDepartmentLabel(deptFilter)}` : ''
      }`;

  const dirtyCount = Object.keys(dirtyCells).length;

  return (
    <div className="space-y-6">
      {/* Header & Controls */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-bold text-white">
            {showExamTab ? 'የፈተና ውጤት እና Excel-መሰል አቴንዳንስ' : 'የአባላት አስተዳደር ክፍል — Excel-መሰል አቴንዳንስ'}
          </h2>
          <p className="mt-0.5 text-xs text-white/70">
            {currentUser.role === 'student'
              ? `${getGradeLabel(currentUser.assignedGrade)} — የራስዎ የፈተና ውጤቶችና የአቴንዳንስ መዝገብ`
              : isMemberAdminOnly
              ? 'በአስተዳዳሪ የተመረጠ መዳረሻ — የራስዎን የአባላት አስተዳደር ክፍል አቴንዳንስ ይመዝግቡና ይመልከቱ'
              : isTeacher
              ? `የተመደቡበት ክፍል፡ ${getGradeLabel(teacherGrade)} · ${getRbacDepartmentLabel(teacherDept)}`
              : 'የሁሉም ክፍሎች (ትምህርት፣ መዝሙር እና አባላት አስተዳደር) የተማሪዎች ውጤትና አቴንዳንስ መቆጣጠሪያ'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {isAdmin ? (
            <div className="flex flex-wrap items-center gap-1 rounded-full border border-white/15 bg-white/10 p-0.5 backdrop-blur-md">
              {(
                activeSubTab === 'attendance'
                  ? ([
                      ['all', 'ሁሉም (All)'],
                      ['timihirt', 'ትምህርት'],
                      ['mezmur', 'መዝሙር'],
                      ['member_admin', 'አባላት አስተዳደር'],
                    ] as const)
                  : ([
                      ['all', 'ሁሉም (All)'],
                      ['timihirt', 'ትምህርት'],
                      ['mezmur', 'መዝሙር'],
                    ] as const)
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => {
                    setDeptFilter(key);
                    setDirtyCells({});
                    if (key === 'timihirt' || key === 'mezmur') setExamDept(key);
                  }}
                  className={`rounded-full px-3 py-1 text-[11px] font-semibold transition-colors whitespace-nowrap ${
                    deptFilter === key
                      ? 'bg-amber-300 text-zinc-950'
                      : 'text-white/80 hover:text-white'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : isTeacher && canMemberAdminAtt && activeSubTab === 'attendance' ? (
            <div className="flex flex-wrap items-center gap-1 rounded-full border border-white/15 bg-white/10 p-0.5 backdrop-blur-md">
              {(
                [
                  [teacherDept, teacherDept === 'mezmur' ? 'መዝሙር' : 'ትምህርት'],
                  ['member_admin', 'አባላት አስተዳደር'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => {
                    setDeptFilter(key);
                    setDirtyCells({});
                    if (key !== 'member_admin' && teacherGrade > 0) {
                      setSelectedGrade(teacherGrade);
                    }
                    if (key === 'member_admin') {
                      setActiveSubTab('attendance');
                    }
                  }}
                  className={`rounded-full px-3 py-1 text-[11px] font-semibold transition-colors whitespace-nowrap ${
                    deptFilter === key
                      ? 'bg-amber-300 text-zinc-950'
                      : 'text-white/80 hover:text-white'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : isMemberAdminOnly ? (
            <div className="flex items-center gap-1 rounded-full border border-amber-300/35 bg-amber-400/15 px-3 py-1 text-[11px] font-semibold text-amber-100 backdrop-blur-md whitespace-nowrap">
              አባላት አስተዳደር ክፍል
            </div>
          ) : null}

          {canSeeAllGrades && (
            <select
              value={selectedGrade}
              onChange={(e) => {
                setSelectedGrade(Number(e.target.value));
                setDirtyCells({});
              }}
              className="glass-input px-3 py-2 text-xs font-medium"
            >
              <option value={0} className="bg-slate-900 text-white">
                ሁሉም ክፍሎች (1ኛ - 12ኛ)
              </option>
              {GRADES.map((g) => (
                <option key={g} value={g} className="bg-slate-900 text-white">
                  {getGradeLabel(g)}
                </option>
              ))}
            </select>
          )}

          <div className="flex items-center gap-1 rounded-full border border-white/20 bg-white/10 p-1 backdrop-blur-md">
            {showExamTab && (
              <button
                type="button"
                onClick={() => {
                  setActiveSubTab('exams');
                  if (deptFilter === 'member_admin') {
                    setDeptFilter(isTeacher ? teacherDept : 'all');
                    setDirtyCells({});
                    if (isTeacher && teacherGrade > 0) setSelectedGrade(teacherGrade);
                  }
                }}
                className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                  activeSubTab === 'exams' ? 'bg-white text-zinc-950 shadow-xs' : 'text-white/80 hover:text-white'
                }`}
              >
                የፈተና ውጤት
              </button>
            )}
            <button
              type="button"
              onClick={() => setActiveSubTab('attendance')}
              className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                activeSubTab === 'attendance' ? 'bg-white text-zinc-950 shadow-xs' : 'text-white/80 hover:text-white'
              }`}
            >
              አቴንዳንስ
            </button>
          </div>
        </div>
      </div>

      {/* Stat Strip */}
      <div className={`grid grid-cols-1 gap-4 sm:grid-cols-2 ${kpiCards.length === 4 ? 'lg:grid-cols-4' : kpiCards.length === 3 ? 'lg:grid-cols-3' : 'lg:grid-cols-2'}`}>
        {kpiCards.map((card, idx) => {
          const Icon = card.icon;
          return (
            <motion.div
              key={card.title}
              initial={shouldReduceMotion ? { opacity: 1 } : { opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.24, delay: shouldReduceMotion ? 0 : idx * 0.05 }}
              whileHover={shouldReduceMotion ? undefined : { y: -4 }}
              className="glass-card rounded-2xl p-5"
            >
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate text-xs text-white/70">{card.title}</p>
                  <h3 className="mt-1.5 font-mono text-2xl font-bold text-white tabular-nums">{card.value}</h3>
                  <p className={`mt-1.5 flex items-center gap-1 text-[11px] font-medium ${card.trendColor}`}>
                    <ArrowUpRight className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{card.sub}</span>
                  </p>
                </div>
                <div className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-gradient-to-br ${card.gradient} text-white shadow-lg`}>
                  <Icon className="h-5 w-5" />
                </div>
              </div>
            </motion.div>
          );
        })}
      </div>

      {statusMsg && (
        <div className="rounded-xl border border-emerald-400/35 bg-emerald-950/60 px-4 py-2.5 text-xs font-medium text-emerald-100 backdrop-blur-md">
          {statusMsg}
        </div>
      )}
      {errorMsg && (
        <div className="rounded-xl border border-red-400/35 bg-red-950/60 px-4 py-2.5 text-xs font-medium text-red-100 backdrop-blur-md">
          {errorMsg}
        </div>
      )}

      {showExamTab && activeSubTab === 'exams' && (
        <div className="space-y-6">
          {canManageExams && (
            <form onSubmit={handleAddExam} className="glass-card rounded-2xl p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/15 pb-3">
                <h3 className="text-sm font-bold text-white">አዲስ የፈተና ውጤት መመዝገቢያ</h3>
                {isTeacher ? (
                  <span
                    className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${shortDeptBadge(teacherDept).cls}`}
                  >
                    {getRbacDepartmentLabel(teacherDept)}
                  </span>
                ) : isAdmin ? (
                  <select
                    value={examDept}
                    onChange={(e) => setExamDept(e.target.value as RecordDepartment)}
                    className="glass-input px-3 py-1 text-[11px] font-semibold"
                    aria-label="ክፍል ይምረጡ"
                  >
                    <option value="timihirt" className="bg-slate-900 text-white">ትምህርት ክፍል (Timihirt)</option>
                    <option value="mezmur" className="bg-slate-900 text-white">መዝሙር ክፍል (Mezmur)</option>
                  </select>
                ) : null}
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 lg:grid-cols-6">
                <div className="sm:col-span-2">
                  <label className="block text-[11px] font-semibold text-white/75">ተማሪ ይምረጡ</label>
                  <select
                    required
                    value={examStudentId}
                    onChange={(e) => setExamStudentId(e.target.value)}
                    className="glass-input mt-1 w-full px-3 py-2 text-xs"
                  >
                    <option value="" className="bg-slate-900 text-white">-- ተማሪ ይምረጡ --</option>
                    {visibleStudents.map((s) => (
                      <option key={s.id} value={s.id} className="bg-slate-900 text-white">
                        {s.fullName} ({getGradeLabel(s.assignedGrade)})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-white/75">የትምህርት አይነት</label>
                  <input
                    type="text"
                    required
                    value={subject}
                    onChange={(e) => setSubject(e.target.value)}
                    placeholder="ለምሳሌ፡ ግዕዝ / ታሪክ"
                    className="glass-input mt-1 w-full px-3 py-2 text-xs"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-white/75">የፈተና ስም</label>
                  <input
                    type="text"
                    required
                    value={examTitle}
                    onChange={(e) => setExamTitle(e.target.value)}
                    placeholder="የአጋማሽ / የማጠቃለያ"
                    className="glass-input mt-1 w-full px-3 py-2 text-xs"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-white/75">ያገኘው ውጤት</label>
                  <input
                    type="number"
                    step="0.5"
                    min={0}
                    required
                    value={score}
                    onChange={(e) => setScore(e.target.value)}
                    placeholder="0 - 100"
                    className="glass-input mt-1 w-full px-3 py-2 font-mono text-xs tabular-nums"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-white/75">ከጠቅላላ (Max)</label>
                  <input
                    type="number"
                    min={1}
                    required
                    value={maxScore}
                    onChange={(e) => setMaxScore(e.target.value)}
                    className="glass-input mt-1 w-full px-3 py-2 font-mono text-xs tabular-nums"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="block text-[11px] font-semibold text-white/75">መንፈቅ ዓመት</label>
                  <input
                    type="text"
                    value={term}
                    onChange={(e) => setTerm(e.target.value)}
                    className="glass-input mt-1 w-full px-3 py-2 text-xs"
                  />
                </div>

                <div className="sm:col-span-3">
                  <label className="block text-[11px] font-semibold text-white/75">አስተያየት</label>
                  <input
                    type="text"
                    value={remarks}
                    onChange={(e) => setRemarks(e.target.value)}
                    placeholder="በጣም ጥሩ / ማሻሻል አለበት..."
                    className="glass-input mt-1 w-full px-3 py-2 text-xs"
                  />
                </div>

                <div className="flex items-end">
                  <button type="submit" className="glass-btn-primary w-full">
                    <Plus className="h-3.5 w-3.5" />
                    <span>ውጤት መዝግብ</span>
                  </button>
                </div>
              </div>
            </form>
          )}

          {/* Exam Results Table */}
          <div className="glass-card overflow-hidden rounded-2xl">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/15 px-5 py-3.5">
              <h3 className="text-sm font-bold text-white">የተመዘገቡ የፈተና ውጤቶች ({visibleExams.length})</h3>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={exportingKey !== null}
                  onClick={() => handleExportExams('pdf')}
                  className="glass-btn-secondary"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>PDF</span>
                </button>
                {allowUniversalExport && (
                  <>
                    <button
                      type="button"
                      disabled={exportingKey !== null}
                      onClick={() => handleExportExams('docx')}
                      className="glass-btn-secondary"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>DOCX</span>
                    </button>
                    <button
                      type="button"
                      disabled={exportingKey !== null}
                      onClick={() => handleExportExams('xlsx')}
                      className="glass-btn-secondary"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>XLSX</span>
                    </button>
                  </>
                )}
              </div>
            </div>

            {loading ? (
              <div className="p-8 text-center text-xs text-white/65">በመጫን ላይ...</div>
            ) : visibleExams.length === 0 ? (
              <div className="p-8 text-center text-xs text-white/65">ምንም የፈተና ውጤት አልተመዘገበም።</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-white/15 bg-white/5 text-white/75">
                    <tr>
                      <th className="px-4 py-3 font-semibold">ተማሪ</th>
                      <th className="px-4 py-3 font-semibold">ክፍል</th>
                      <th className="px-4 py-3 font-semibold">ዘርፍ</th>
                      <th className="px-4 py-3 font-semibold">የትምህርት አይነት</th>
                      <th className="px-4 py-3 font-semibold">ፈተና</th>
                      <th className="px-4 py-3 font-semibold text-right">ውጤት</th>
                      <th className="px-4 py-3 font-semibold">አስተያየት</th>
                      {canManageExams && <th className="px-4 py-3 font-semibold text-right">ድርጊት</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/10">
                    {visibleExams.map((ex) => {
                      const deptBadge = shortDeptBadge(ex.department);
                      return (
                      <tr key={ex.id} className="hover:bg-white/[0.04]">
                        <td className="px-4 py-3 font-semibold text-white">{ex.studentName}</td>
                        <td className="px-4 py-3 text-white/75">{getGradeLabel(ex.grade)}</td>
                        <td className="px-4 py-3">
                          <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold ${deptBadge.cls}`}>
                            {deptBadge.label}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-white/90">{ex.subject}</td>
                        <td className="px-4 py-3 text-white/75">{ex.examTitle}</td>
                        <td className="px-4 py-3 text-right font-mono font-bold text-amber-200 tabular-nums">
                          {ex.score} / {ex.maxScore}
                        </td>
                        <td className="px-4 py-3 text-white/75">{ex.remarks || '—'}</td>
                        {canManageExams && (
                          <td className="px-4 py-3 text-right">
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => setEditingExam(ex)}
                                className="inline-flex items-center gap-1 rounded-lg border border-white/20 bg-white/10 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-white/20"
                              >
                                <Edit3 className="h-3 w-3" />
                                <span>አስተካክል</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteExam(ex.id)}
                                className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-red-400/30 bg-red-500/15 text-red-200 hover:bg-red-500/30"
                                aria-label="ሰርዝ"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </div>
                          </td>
                        )}
                      </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {activeSubTab === 'attendance' && (
        <div className="space-y-6">
          {/* Consecutive 3+ Absence Alerts */}
          {canManageAttendance && showAbsenceAlerts && filteredAlerts.length > 0 && (
            <div className="rounded-2xl border border-rose-400/35 bg-rose-950/35 p-4 backdrop-blur-md">
              <div className="flex items-center gap-2 text-rose-200">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <h3 className="text-xs font-bold">
                  3 እና ከዚያ በላይ ተከታታይ ሰንበት የቀሩ ተማሪዎች ማንቂያ ({filteredAlerts.length})
                </h3>
              </div>
              <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {filteredAlerts.map((al) => {
                  const badge = shortDeptBadge((al as any).department);
                  return (
                  <div
                    key={`${al.studentId}-${(al as any).department || 'timihirt'}`}
                    className="rounded-xl border border-rose-300/20 bg-white/5 px-3 py-2 text-xs"
                  >
                    <p className="flex flex-wrap items-center gap-1.5 font-semibold text-white">
                      <span>{al.studentName}</span>
                      <span className="text-amber-200">{getGradeLabel(al.grade)}</span>
                      <span className={`inline-flex rounded-full border px-1.5 py-0.5 text-[10px] font-semibold ${badge.cls}`}>
                        {badge.label}
                      </span>
                    </p>
                    <p className="mt-0.5 text-[11px] text-rose-200 font-mono tabular-nums">
                      {al.consecutiveAbsences} ተከታታይ ቀናት ቀርቷል
                    </p>
                  </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Notice when grid editor is unavailable */}
          {!isGridEditor && (
            <div className="rounded-2xl border border-sky-400/30 bg-sky-950/35 px-4 py-3 text-xs text-sky-100 backdrop-blur-md">
              {isAdmin
                ? 'አቴንዳንስ ለመውሰድ ወይም ለማስተካከል ከላይ ዘርፍ (ትምህርት፣ መዝሙር ወይም አባላት አስተዳደር) እና አንድ ክፍል (1ኛ - 12ኛ) ይምረጡ።'
                : editingMemberAdmin
                ? 'የአባላት አስተዳደር ክፍል አቴንዳንስ ለመመዝገብ ወይም ለማስተካከል ከላይ አንድ ክፍል (1ኛ - 12ኛ) ይምረጡ።'
                : 'የአቴንዳንስ ቀን መጨመር፣ ማስተካከል እና መሰረዝ የሚቻለው ለክፍሉ በተመደበው መምህር፣ በአስተዳዳሪ ወይም በተመረጠ የአባላት አስተዳደር ተጠቃሚ ብቻ ነው (Read-Only እይታ)።'}
            </div>
          )}

          {/* Excel-Style Matrix Attendance Spreadsheet Grid */}
          {isGridEditor && (
            <div className="glass-card rounded-2xl p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/15 pb-4">
                <div>
                  <h3 className="text-sm font-bold text-white">የአቴንዳንስ ሰንጠረዥ (Excel-መሰል ማትሪክስ)</h3>
                  <p className="mt-0.5 text-[11px] text-white/65">
                    ሴሉን በመንካት ይቀይሩ ወይም ቀስቱን (▾) ተጭነው ይምረጡ · ዓምዶችን በቀስት (<span className="font-mono">← →</span>) ወይም በመጎተት ያስተካክሉ · ተማሪዎች በአማርኛ ፊደል ቅደም ተከተል ተደርድረዋል።
                    {savingOrder && (
                      <span className="ml-2 text-amber-200">ቅደም ተከተል በማስቀመጥ ላይ...</span>
                    )}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <EthiopianDateInput
                    value={attDate}
                    onChange={(newIso: string) => {
                      setAttDate(newIso);
                      setActiveEditDate(newIso);
                    }}
                    ariaLabel="መነሻ ቀን"
                    className="glass-input px-2 py-1"
                  />

                  <button
                    type="button"
                    onClick={openAddDateModal}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-amber-300/45 bg-amber-500/20 px-3 py-2 text-xs font-semibold text-amber-100 transition-colors hover:bg-amber-500/30"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>+ ቀን ጨምር (+ Add Date)</span>
                  </button>

                  <button
                    type="button"
                    onClick={markLatestSundayAllPresent}
                    className="glass-btn-secondary"
                  >
                    <Check className="h-3.5 w-3.5" />
                    <span>የዛሬን ሁሉንም ተገኝቷል</span>
                  </button>

                  <button
                    type="button"
                    disabled={savingAtt || (dirtyCount === 0 && !orderDirty && orderedDateCols.length === 0)}
                    onClick={handleBatchSaveAttendance}
                    className={`glass-btn-primary ${dirtyCount > 0 || orderDirty ? 'ring-2 ring-amber-300/60' : ''}`}
                  >
                    <Save className="h-3.5 w-3.5" />
                    <span>
                      {savingAtt
                        ? 'በማስቀመጥ ላይ...'
                        : dirtyCount > 0
                        ? `ሁሉንም አስቀምጥ (${dirtyCount})`
                        : orderDirty
                        ? 'ሁሉንም አስቀምጥ (ቅደም ተከተል)'
                        : 'ሁሉንም አስቀምጥ'}
                    </span>
                  </button>
                </div>
              </div>

              {/* Compact Summary & Quick Export Bar */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.03] px-3.5 py-2 text-[11px]">
                <div className="flex flex-wrap items-center gap-3 text-white/75">
                  <span className="inline-flex items-center gap-1.5 font-mono tabular-nums">
                    <Users className="h-3.5 w-3.5 text-amber-300" />
                    <span>{visibleStudents.length} ተማሪዎች</span>
                  </span>
                  <span className="h-3 w-px bg-white/15" />
                  <span className="inline-flex items-center gap-1.5 font-mono tabular-nums">
                    <Calendar className="h-3.5 w-3.5 text-sky-300" />
                    <span>{orderedDateCols.length} የቀን ዓምዶች</span>
                  </span>
                  {(dirtyCount > 0 || orderDirty) && (
                    <>
                      <span className="h-3 w-px bg-white/15" />
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-300/40 bg-amber-500/15 px-2.5 py-0.5 font-semibold text-amber-200 tabular-nums">
                        <span className="h-1.5 w-1.5 rounded-full bg-amber-300" />
                        <span>
                          {dirtyCount > 0 ? `${dirtyCount} ያልተቀመጡ ለውጦች` : 'ቅደም ተከተል ተቀይሯል'}
                        </span>
                      </span>
                    </>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="mr-1 text-white/55">ማውረድ፡</span>
                  <button
                    type="button"
                    disabled={exportingKey !== null}
                    onClick={() => openExportModal('pdf')}
                    className="inline-flex items-center gap-1 rounded-lg border border-white/20 bg-white/10 px-2.5 py-1 text-[11px] font-semibold text-white transition-all hover:bg-white/20 active:scale-[0.97] disabled:opacity-50"
                  >
                    <Download className="h-3 w-3" />
                    <span>PDF</span>
                  </button>
                  {allowUniversalExport && (
                    <>
                      <button
                        type="button"
                        disabled={exportingKey !== null}
                        onClick={() => openExportModal('docx')}
                        className="inline-flex items-center gap-1 rounded-lg border border-white/20 bg-white/10 px-2.5 py-1 text-[11px] font-semibold text-white transition-all hover:bg-white/20 active:scale-[0.97] disabled:opacity-50"
                      >
                        <Download className="h-3 w-3" />
                        <span>DOCX</span>
                      </button>
                      <button
                        type="button"
                        disabled={exportingKey !== null}
                        onClick={() => openExportModal('xlsx')}
                        className="inline-flex items-center gap-1 rounded-lg border border-white/20 bg-white/10 px-2.5 py-1 text-[11px] font-semibold text-white transition-all hover:bg-white/20 active:scale-[0.97] disabled:opacity-50"
                      >
                        <Download className="h-3 w-3" />
                        <span>XLSX</span>
                      </button>
                    </>
                  )}
                </div>
              </div>

              {/* Quick Taken Dates Bar */}
              {takenDatesDesc.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2">
                  <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-white/70">
                    <Calendar className="h-3.5 w-3.5 text-amber-300" />
                    <span>የተመዘገቡ ቀናት ({takenDatesDesc.length})፡</span>
                  </span>
                  {takenDatesDesc.map((dIso) => {
                    const isActive = dIso === targetSessionIso;
                    const count = takenDateStats.get(dIso) || 0;
                    return (
                      <div
                        key={dIso}
                        className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] transition-all active:scale-[0.98] ${
                          isActive
                            ? 'border-amber-300/70 bg-amber-500/20 text-amber-100'
                            : 'border-white/15 bg-white/5 text-white/80 hover:bg-white/10'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => handleSelectDateToEdit(dIso)}
                          className="inline-flex items-center gap-1 font-mono tabular-nums"
                          title={`ለማስተካከል ጠቅ ያድርጉ — ${formatEthiopianReadable(dIso)}`}
                        >
                          <Edit3 className="h-3 w-3 opacity-80" />
                          <span>{formatEthiopianNumeric(dIso)}</span>
                          <span className="text-[10px] text-white/60">({count})</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeleteDateTarget(dIso)}
                          className="ml-0.5 inline-flex h-4 w-4 items-center justify-center rounded text-rose-300 transition-colors hover:bg-rose-500/25 hover:text-rose-100"
                          title={`${formatEthiopianNumeric(dIso)} ሰርዝ`}
                          aria-label={`${formatEthiopianNumeric(dIso)} ሰርዝ`}
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {visibleStudents.length === 0 ? (
                <p className="py-6 text-center text-xs text-white/65">በዚህ ክፍል ውስጥ የተመዘገበ ተማሪ የለም።</p>
              ) : (
                <div className="max-h-[68vh] overflow-auto scroll-smooth rounded-xl border border-white/20 bg-slate-950/75 shadow-inner [&::-webkit-scrollbar]:h-2 [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-white/25 hover:[&::-webkit-scrollbar-thumb]:bg-white/40 [&::-webkit-scrollbar-track]:bg-slate-950/40">
                  <table className="w-full border-separate border-spacing-0 text-left text-xs">
                    <thead className="text-white/90">
                      {/* Header Row 1: Year (ዓመት) */}
                      <tr>
                        <th
                          rowSpan={3}
                          className="sticky left-0 top-0 z-30 w-[96px] min-w-[96px] border-b border-r border-white/20 bg-slate-900 px-2.5 py-2.5 text-center align-middle font-bold text-white shadow-[0_1px_0_rgba(255,255,255,0.12)]"
                        >
                          መታወቂያ ቁጥር
                        </th>
                        <th
                          rowSpan={3}
                          className="sticky left-[96px] top-0 z-30 min-w-[220px] border-b border-r-2 border-b-white/20 border-r-amber-300/35 bg-slate-900 px-3 py-2.5 text-left align-middle font-bold text-white shadow-[4px_0_12px_-4px_rgba(0,0,0,0.45)]"
                        >
                          <div>ሙሉ ስም</div>
                          <div className="mt-0.5 text-[10px] font-normal text-white/60">
                            (ስም ከነአባትና አያት)
                          </div>
                        </th>
                        {orderedDateCols.map((col) => {
                          const isActiveCol = col.iso === targetSessionIso;
                          const isDragOver = dragOverColIso === col.iso && dragColIso !== col.iso;
                          return (
                            <th
                              key={`y-${col.iso}`}
                              title={`ዓመት፡ ${col.year} ዓ.ም`}
                              className={`sticky top-0 z-20 h-[34px] min-w-[126px] border-b border-r border-white/15 px-2 py-1 text-center font-mono text-[11px] font-bold tabular-nums transition-colors ${
                                isDragOver
                                  ? 'bg-amber-700 text-white'
                                  : isActiveCol
                                  ? 'bg-amber-950 text-amber-100'
                                  : 'bg-slate-900 text-amber-200'
                              }`}
                            >
                              {col.year} ዓ.ም
                            </th>
                          );
                        })}
                      </tr>

                      {/* Header Row 2: Month (ወር) */}
                      <tr>
                        {orderedDateCols.map((col) => {
                          const isActiveCol = col.iso === targetSessionIso;
                          const isDragOver = dragOverColIso === col.iso && dragColIso !== col.iso;
                          return (
                            <th
                              key={`m-${col.iso}`}
                              title={`ወር፡ ${col.month}`}
                              className={`sticky top-[34px] z-20 h-[30px] border-b border-r border-white/15 px-2 py-1 text-center text-[11px] font-semibold transition-colors ${
                                isDragOver
                                  ? 'bg-amber-700/90 text-white'
                                  : isActiveCol
                                  ? 'bg-amber-900/95 text-amber-50'
                                  : 'bg-slate-800 text-white/85'
                              }`}
                            >
                              {col.month}
                            </th>
                          );
                        })}
                      </tr>

                      {/* Header Row 3: Day (ቀን) + drag/arrow reorder + delete */}
                      <tr>
                        {orderedDateCols.map((col, colIdx) => {
                          const isTaken = takenDateStats.has(col.iso);
                          const isActiveCol = col.iso === targetSessionIso;
                          const isDragOver = dragOverColIso === col.iso && dragColIso !== col.iso;
                          return (
                            <th
                              key={`d-${col.iso}`}
                              draggable
                              onDragStart={(e) => {
                                setDragColIso(col.iso);
                                e.dataTransfer.effectAllowed = 'move';
                                e.dataTransfer.setData('text/plain', col.iso);
                              }}
                              onDragOver={(e) => {
                                e.preventDefault();
                                e.dataTransfer.dropEffect = 'move';
                                if (dragOverColIso !== col.iso) setDragOverColIso(col.iso);
                              }}
                              onDragLeave={() => {
                                if (dragOverColIso === col.iso) setDragOverColIso(null);
                              }}
                              onDrop={(e) => {
                                e.preventDefault();
                                const fromIso = e.dataTransfer.getData('text/plain') || dragColIso;
                                setDragColIso(null);
                                setDragOverColIso(null);
                                if (fromIso && fromIso !== col.iso) reorderDateColumns(fromIso, col.iso);
                              }}
                              onDragEnd={() => {
                                setDragColIso(null);
                                setDragOverColIso(null);
                              }}
                              className={`sticky top-[64px] z-20 h-[56px] cursor-grab border-b-2 border-r border-b-white/25 border-r-white/15 px-1.5 py-1.5 text-center align-middle transition-colors active:cursor-grabbing ${
                                isDragOver
                                  ? 'bg-amber-600/90 ring-2 ring-inset ring-amber-200'
                                  : isActiveCol
                                  ? 'bg-amber-950/95 ring-1 ring-inset ring-amber-300/45'
                                  : 'bg-slate-800/95'
                              }`}
                            >
                              <div className="flex items-center justify-between gap-0.5">
                                <button
                                  type="button"
                                  disabled={colIdx === 0 || savingOrder}
                                  onClick={() => moveDateColumn(col.iso, -1)}
                                  className="inline-flex h-5 w-5 items-center justify-center rounded text-white/65 transition-all hover:bg-white/15 hover:text-white active:scale-90 disabled:opacity-25"
                                  title="ወደ ግራ አንቀሳቅስ"
                                  aria-label="ወደ ግራ አንቀሳቅስ"
                                >
                                  <ChevronLeft className="h-3 w-3" />
                                </button>

                                <button
                                  type="button"
                                  onClick={() => handleSelectDateToEdit(col.iso)}
                                  className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 font-mono text-xs font-bold tabular-nums text-white transition-all hover:bg-white/15 active:scale-95"
                                  title={
                                    isTaken
                                      ? `ቀን ${col.day} — ${col.ethiopian} ለማስተካከል ጠቅ ያድርጉ (ይጎትቱ ለማስቀደም)`
                                      : `ቀን ${col.day} — ${col.ethiopian} ይምረጡ (ይጎትቱ ለማስቀደም)`
                                  }
                                >
                                  <GripVertical className="h-3 w-3 text-white/45" />
                                  <span>{col.day}</span>
                                </button>

                                <button
                                  type="button"
                                  disabled={colIdx === orderedDateCols.length - 1 || savingOrder}
                                  onClick={() => moveDateColumn(col.iso, 1)}
                                  className="inline-flex h-5 w-5 items-center justify-center rounded text-white/65 transition-all hover:bg-white/15 hover:text-white active:scale-90 disabled:opacity-25"
                                  title="ወደ ቀኝ አንቀሳቅስ"
                                  aria-label="ወደ ቀኝ አንቀሳቅስ"
                                >
                                  <ChevronRight className="h-3 w-3" />
                                </button>
                              </div>

                              <div className="mt-0.5 flex h-[18px] items-center justify-center">
                                {isTaken ? (
                                  <button
                                    type="button"
                                    onClick={() => setDeleteDateTarget(col.iso)}
                                    className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium text-rose-300 transition-colors hover:bg-rose-500/25 hover:text-rose-100"
                                    title={`${col.ethiopian} ሰርዝ`}
                                    aria-label={`${col.ethiopian} ሰርዝ`}
                                  >
                                    <Trash2 className="h-2.5 w-2.5" />
                                    <span>ሰርዝ</span>
                                  </button>
                                ) : (
                                  <span className="text-[10px] text-white/35">ቀን</span>
                                )}
                              </div>
                            </th>
                          );
                        })}
                      </tr>
                    </thead>
                    <tbody>
                      {visibleStudents.map((st, rowIdx) => {
                        const rowBg = rowIdx % 2 === 1 ? 'bg-white/[0.025]' : 'bg-transparent';
                        const stickyBg = rowIdx % 2 === 1 ? 'bg-slate-900' : 'bg-slate-950';
                        return (
                        <tr key={st.id} className={`group transition-colors ${rowBg} hover:bg-white/[0.06]`}>
                          <td
                            className={`sticky left-0 z-10 w-[96px] min-w-[96px] border-b border-r border-white/15 ${stickyBg} px-2.5 py-2 text-center font-mono text-[11px] font-semibold tabular-nums text-amber-200 transition-colors group-hover:bg-slate-800`}
                          >
                            {formatStudentId(st.id)}
                          </td>
                          <td
                            className={`sticky left-[96px] z-10 min-w-[220px] border-b border-r-2 border-b-white/15 border-r-amber-300/25 ${stickyBg} px-3 py-2 font-semibold text-white shadow-[4px_0_12px_-4px_rgba(0,0,0,0.4)] transition-colors group-hover:bg-slate-800`}
                          >
                            {st.fullName}
                          </td>
                          {orderedDateCols.map((col) => {
                            const cell = getCellState(st.id, col.iso);
                            const isDirty = Boolean(dirtyCells[`${st.id}|${col.iso}`]);
                            const isActiveCol = col.iso === targetSessionIso;
                            const isPopoverOpen =
                              popoverCell?.studentId === st.id && popoverCell?.dateIso === col.iso;
                            const openUpward = visibleStudents.length > 1 && rowIdx >= visibleStudents.length - 2;
                            return (
                              <td
                                key={col.iso}
                                data-att-popover={isPopoverOpen ? 'true' : undefined}
                                onContextMenu={(e) => {
                                  e.preventDefault();
                                  setPopoverCell({ studentId: st.id, dateIso: col.iso });
                                }}
                                className={`relative border-b border-r border-white/10 px-1.5 py-1.5 text-center transition-colors ${
                                  isActiveCol ? 'bg-amber-500/[0.07]' : ''
                                }`}
                              >
                                <div
                                  className={`flex w-full items-center justify-between gap-0.5 rounded-lg border transition-all duration-100 ${cellBadgeClasses(
                                    cell.status
                                  )} ${isDirty ? 'ring-1 ring-amber-300 shadow-[0_0_8px_rgba(252,211,77,0.28)]' : 'hover:brightness-110'}`}
                                >
                                  <button
                                    type="button"
                                    onClick={() => cycleCellStatus(st.id, col.iso)}
                                    onKeyDown={(e) => handleCellKeyDown(e, st.id, col.iso)}
                                    title={`${st.fullName} · ${col.ethiopian} (${col.month} ${col.day}) — ${
                                      cell.status ? ATTENDANCE_LABELS[cell.status] : 'አልተሞላም'
                                    } (ለመቀየር ጠቅ ያድርጉ)`}
                                    className="flex-1 truncate rounded-l-lg px-2 py-1.5 text-center text-[11px] font-semibold transition-transform active:scale-[0.96] focus:outline-none focus:ring-2 focus:ring-inset focus:ring-amber-300/70"
                                  >
                                    {cell.status ? ATTENDANCE_LABELS[cell.status] : '—'}
                                  </button>
                                  <button
                                    type="button"
                                    data-att-popover="true"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setPopoverCell(
                                        isPopoverOpen ? null : { studentId: st.id, dateIso: col.iso }
                                      );
                                    }}
                                    aria-label="ሁኔታ ይምረጡ"
                                    className="inline-flex h-full items-center justify-center rounded-r-lg border-l border-white/15 px-1 py-1.5 opacity-75 transition-all hover:bg-white/15 hover:opacity-100 active:scale-90"
                                  >
                                    <ChevronDown className="h-3 w-3" />
                                  </button>
                                </div>

                                {isPopoverOpen && (
                                  <div
                                    data-att-popover="true"
                                    className={`absolute left-1/2 z-40 w-32 -translate-x-1/2 rounded-xl border border-white/25 bg-slate-900/95 p-1 shadow-2xl backdrop-blur-xl ${
                                      openUpward ? 'bottom-full mb-1' : 'top-full mt-1'
                                    }`}
                                  >
                                    {STATUS_CYCLE.map((statusOption) => {
                                      const selected = cell.status === statusOption;
                                      return (
                                        <button
                                          key={statusOption}
                                          type="button"
                                          onClick={() => {
                                            setCellStatus(st.id, col.iso, statusOption);
                                            setPopoverCell(null);
                                          }}
                                          className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11px] font-semibold transition-all active:scale-[0.97] ${
                                            selected
                                              ? 'bg-white/15 text-white'
                                              : 'text-white/80 hover:bg-white/10 hover:text-white'
                                          }`}
                                        >
                                          <span
                                            className={`h-2 w-2 shrink-0 rounded-full ${STATUS_DOT_CLASSES[statusOption]}`}
                                          />
                                          <span>{ATTENDANCE_LABELS[statusOption]}</span>
                                          {selected && <Check className="ml-auto h-3 w-3 text-amber-200" />}
                                        </button>
                                      );
                                    })}
                                  </div>
                                )}
                              </td>
                            );
                          })}
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* Attendance History Table */}
          <div className="glass-card overflow-hidden rounded-2xl">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/15 px-5 py-3.5">
              <h3 className="text-sm font-bold text-white">
                የተመዘገቡ የአቴንዳንስ ታሪኮች ({visibleAttendanceHistory.length})
              </h3>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={exportingKey !== null}
                  onClick={() => openExportModal('pdf')}
                  className="glass-btn-secondary"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>PDF</span>
                </button>
                {allowUniversalExport && (
                  <>
                    <button
                      type="button"
                      disabled={exportingKey !== null}
                      onClick={() => openExportModal('docx')}
                      className="glass-btn-secondary"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>DOCX</span>
                    </button>
                    <button
                      type="button"
                      disabled={exportingKey !== null}
                      onClick={() => openExportModal('xlsx')}
                      className="glass-btn-secondary"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>XLSX</span>
                    </button>
                  </>
                )}
              </div>
            </div>

            {visibleAttendanceHistory.length === 0 ? (
              <div className="p-8 text-center text-xs text-white/65">ምንም አቴንዳንስ አልተመዘገበም።</div>
            ) : (
              <div className="max-h-[65vh] overflow-auto scroll-smooth border-t border-white/15 bg-slate-950/75 [&::-webkit-scrollbar]:h-2 [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-white/25 hover:[&::-webkit-scrollbar-thumb]:bg-white/40 [&::-webkit-scrollbar-track]:bg-slate-950/40">
                <table className="w-full border-separate border-spacing-0 text-left text-xs">
                  <thead className="text-white/90">
                    {/* Row 1: Year */}
                    <tr>
                      <th
                        rowSpan={3}
                        className="sticky left-0 top-0 z-30 w-[96px] min-w-[96px] border-b border-r border-white/20 bg-slate-900 px-2.5 py-2.5 text-center align-middle font-bold text-white"
                      >
                        <div>ID NO</div>
                        <div className="mt-0.5 text-[10px] font-normal text-white/60">መታወቂያ ቁጥር</div>
                      </th>
                      <th
                        rowSpan={3}
                        className="sticky left-[96px] top-0 z-30 min-w-[220px] border-b border-r-2 border-b-white/20 border-r-amber-300/35 bg-slate-900 px-3 py-2.5 text-left align-middle font-bold text-white shadow-[4px_0_12px_-4px_rgba(0,0,0,0.45)]"
                      >
                        <div>Name</div>
                        <div className="mt-0.5 text-[10px] font-normal text-white/60">ሙሉ ስም</div>
                      </th>
                      {historyMatrix.columns.map((col) => (
                        <th
                          key={`hy-${col.iso}`}
                          title={`ዓመት፡ ${col.year} ዓ.ም`}
                          className="sticky top-0 z-20 h-[34px] min-w-[116px] border-b border-r border-white/15 bg-slate-900 px-2 py-1 text-center font-mono text-[11px] font-bold tabular-nums text-amber-200"
                        >
                          {col.year} ዓ.ም
                        </th>
                      ))}
                    </tr>

                    {/* Row 2: Month */}
                    <tr>
                      {historyMatrix.columns.map((col) => (
                        <th
                          key={`hm-${col.iso}`}
                          title={`ወር፡ ${col.month}`}
                          className="sticky top-[34px] z-20 h-[30px] border-b border-r border-white/15 bg-slate-800 px-2 py-1 text-center text-[11px] font-semibold text-white/85"
                        >
                          {col.month}
                        </th>
                      ))}
                    </tr>

                    {/* Row 3: Date */}
                    <tr>
                      {historyMatrix.columns.map((col) => (
                        <th
                          key={`hd-${col.iso}`}
                          className="sticky top-[64px] z-20 h-[44px] border-b-2 border-r border-b-white/25 border-r-white/15 bg-slate-800/95 px-2 py-1 text-center align-middle"
                        >
                          <div className="flex items-center justify-center gap-1">
                            {isGridEditor ? (
                              <button
                                type="button"
                                onClick={() => handleSelectDateToEdit(col.iso)}
                                className="rounded px-1.5 py-0.5 font-mono text-xs font-bold tabular-nums text-white transition-colors hover:bg-white/15 hover:text-amber-200"
                                title={`${col.ethiopian} (${col.month} ${col.day}) ለማስተካከል ጠቅ ያድርጉ`}
                              >
                                {col.day}
                              </button>
                            ) : (
                              <span className="font-mono text-xs font-bold tabular-nums text-white">
                                {col.day}
                              </span>
                            )}
                            {isGridEditor && takenDateStats.has(col.iso) && (
                              <button
                                type="button"
                                onClick={() => setDeleteDateTarget(col.iso)}
                                className="inline-flex h-5 w-5 items-center justify-center rounded text-rose-300 transition-colors hover:bg-rose-500/25 hover:text-rose-100"
                                title={`${col.ethiopian} ሰርዝ`}
                                aria-label={`${col.ethiopian} ሰርዝ`}
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {historyMatrix.rows.map((st, rowIdx) => {
                      const rowBg = rowIdx % 2 === 1 ? 'bg-white/[0.025]' : 'bg-transparent';
                      const stickyBg = rowIdx % 2 === 1 ? 'bg-slate-900' : 'bg-slate-950';
                      return (
                        <tr key={st.id} className={`group transition-colors ${rowBg} hover:bg-white/[0.06]`}>
                          <td
                            className={`sticky left-0 z-10 w-[96px] min-w-[96px] border-b border-r border-white/15 ${stickyBg} px-2.5 py-2 text-center font-mono text-[11px] font-semibold tabular-nums text-amber-200 transition-colors group-hover:bg-slate-800`}
                          >
                            {formatStudentId(st.id)}
                          </td>
                          <td
                            className={`sticky left-[96px] z-10 min-w-[220px] border-b border-r-2 border-b-white/15 border-r-amber-300/25 ${stickyBg} px-3 py-2 font-semibold text-white shadow-[4px_0_12px_-4px_rgba(0,0,0,0.4)] transition-colors group-hover:bg-slate-800`}
                          >
                            {st.fullName}
                          </td>
                          {historyMatrix.columns.map((col) => {
                            const recs = st.byDate.get(col.iso) || [];
                            if (recs.length === 0) {
                              return (
                                <td
                                  key={col.iso}
                                  className="border-b border-r border-white/10 px-2 py-2 text-center text-[11px] text-white/35"
                                >
                                  —
                                </td>
                              );
                            }
                            return (
                              <td
                                key={col.iso}
                                className="border-b border-r border-white/10 px-1.5 py-1.5 text-center"
                              >
                                <div className="flex flex-col items-center gap-1">
                                  {recs.map((rec) => {
                                    const deptBadge = shortDeptBadge(rec.department);
                                    return (
                                      <span
                                        key={rec.id}
                                        title={`${st.fullName} · ${col.ethiopian} (${col.month} ${col.day}) · ${deptBadge.label}${rec.note ? ` · ${rec.note}` : ''}`}
                                        className={`inline-flex w-full items-center justify-center rounded-md border px-2 py-1 text-[11px] font-semibold ${cellBadgeClasses(rec.status)}`}
                                      >
                                        {ATTENDANCE_LABELS[rec.status]}
                                      </span>
                                    );
                                  })}
                                </div>
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Edit Exam Modal */}
      {editingExam && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
        >
          <form onSubmit={handleUpdateExam} className="glass-window w-full max-w-lg rounded-2xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-white/15 pb-3">
              <div>
                <h3 className="text-base font-bold text-white">የፈተና ውጤት ማስተካከያ</h3>
                <p className="text-xs text-white/70">{editingExam.studentName}</p>
              </div>
              <button
                type="button"
                onClick={() => setEditingExam(null)}
                className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-white/20 bg-white/10 text-white hover:bg-white/20"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-semibold text-white/80">የትምህርት አይነት</label>
                <input
                  type="text"
                  required
                  value={editingExam.subject}
                  onChange={(e) => setEditingExam({ ...editingExam, subject: e.target.value })}
                  className="glass-input mt-1 w-full px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-white/80">የፈተና ስም</label>
                <input
                  type="text"
                  required
                  value={editingExam.examTitle}
                  onChange={(e) => setEditingExam({ ...editingExam, examTitle: e.target.value })}
                  className="glass-input mt-1 w-full px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-white/80">ውጤት</label>
                <input
                  type="number"
                  step="0.5"
                  min={0}
                  required
                  value={editingExam.score}
                  onChange={(e) => setEditingExam({ ...editingExam, score: Number(e.target.value) })}
                  className="glass-input mt-1 w-full px-3 py-2 font-mono text-xs tabular-nums"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-white/80">ከጠቅላላ</label>
                <input
                  type="number"
                  min={1}
                  required
                  value={editingExam.maxScore}
                  onChange={(e) => setEditingExam({ ...editingExam, maxScore: Number(e.target.value) })}
                  className="glass-input mt-1 w-full px-3 py-2 font-mono text-xs tabular-nums"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-xs font-semibold text-white/80">አስተያየት</label>
                <input
                  type="text"
                  value={editingExam.remarks}
                  onChange={(e) => setEditingExam({ ...editingExam, remarks: e.target.value })}
                  className="glass-input mt-1 w-full px-3 py-2 text-xs"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setEditingExam(null)} className="glass-btn-secondary">
                ተወው
              </button>
              <button type="submit" className="glass-btn-primary">
                <Check className="h-3.5 w-3.5" />
                <span>ለውጡን አስቀምጥ</span>
              </button>
            </div>
          </form>
        </div>
      )}
      {/* Add New Attendance Date Modal */}
      {isGridEditor && showAddDateModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
        >
          <form onSubmit={handleConfirmAddDate} className="glass-window w-full max-w-md rounded-2xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-white/15 pb-3">
              <div>
                <h3 className="text-base font-bold text-white">አዲስ የአቴንዳንስ ቀን ጨምር</h3>
                <p className="text-xs text-white/70">
                  {getGradeLabel(activeWriteGrade)} · {activeWriteDept ? getRbacDepartmentLabel(activeWriteDept) : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowAddDateModal(false)}
                className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-white/20 bg-white/10 text-white hover:bg-white/20"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="mb-1.5 block text-xs font-semibold text-white/80">
                  የኢትዮጵያ ቀን ይምረጡ (ቀን / ወር / ዓ.ም)
                </label>
                <EthiopianDateInput
                  value={newSessionDate}
                  onChange={setNewSessionDate}
                  ariaLabel="አዲስ የአቴንዳንስ ቀን"
                  className="w-full"
                />
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-semibold text-white/80">መነሻ ሁኔታ (ለሁሉም ተማሪዎች)</label>
                <select
                  value={newSessionDefaultStatus}
                  onChange={(e) => setNewSessionDefaultStatus(e.target.value as AttendanceStatus)}
                  className="glass-input w-full px-3 py-2 text-xs"
                >
                  <option value="present" className="bg-slate-900 text-white">P · ተገኝቷል (Present)</option>
                  <option value="absent" className="bg-slate-900 text-white">A · ቀርቷል (Absent)</option>
                  <option value="late" className="bg-slate-900 text-white">L · አርፍዷል (Late)</option>
                  <option value="excused" className="bg-slate-900 text-white">E · በፈቃድ (Excused)</option>
                </select>
              </div>

              {takenDateStats.has(newSessionDate) && (
                <div className="rounded-xl border border-rose-400/35 bg-rose-950/50 px-3 py-2 text-[11px] text-rose-100">
                  ይህ ቀን ({formatEthiopianNumeric(newSessionDate)}) በዚህ ክፍል ውስጥ አስቀድሞ ተመዝግቧል። ድጋሚ መጨመር አይቻልም፤ ለማስተካከል ቀኑን ከሰንጠረዡ ይምረጡ።
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowAddDateModal(false)} className="glass-btn-secondary">
                ተወው
              </button>
              <button
                type="submit"
                disabled={addingDate || !newSessionDate || takenDateStats.has(newSessionDate) || visibleStudents.length === 0}
                className="glass-btn-primary"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{addingDate ? 'በመጨመር ላይ...' : 'ቀን ጨምር'}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Delete Taken Date Confirmation Modal */}
      {isGridEditor && deleteDateTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
        >
          <div className="glass-window w-full max-w-md rounded-2xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-white/15 pb-3">
              <div className="flex items-center gap-2 text-rose-200">
                <AlertTriangle className="h-5 w-5 shrink-0" />
                <h3 className="text-base font-bold text-white">የአቴንዳንስ ቀን ለመሰረዝ ማረጋገጫ</h3>
              </div>
              <button
                type="button"
                onClick={() => setDeleteDateTarget(null)}
                className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-white/20 bg-white/10 text-white hover:bg-white/20"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-2 rounded-xl border border-rose-400/30 bg-rose-950/35 p-4 text-xs text-white/90">
              <p>
                የተመረጠው ቀን፡{' '}
                <strong className="font-mono text-amber-200">
                  {formatEthiopianNumeric(deleteDateTarget)} ({formatEthiopianReadable(deleteDateTarget)})
                </strong>
              </p>
              <p>
                ክፍል፡ <strong className="text-white">{getGradeLabel(activeWriteGrade)} · {activeWriteDept ? getRbacDepartmentLabel(activeWriteDept) : ''}</strong>
              </p>
              <p className="text-rose-200">
                የዚህ ቀን {takenDateStats.get(deleteDateTarget) || 0} የተማሪ አቴንዳንስ መዝገቦች በቋሚነት ይሰረዛሉ። እርግጠኛ ነዎት?
              </p>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={deletingDate}
                onClick={() => setDeleteDateTarget(null)}
                className="glass-btn-secondary"
              >
                ተወው
              </button>
              <button
                type="button"
                disabled={deletingDate}
                onClick={handleConfirmDeleteDate}
                className="inline-flex items-center gap-1.5 rounded-xl border border-rose-400/50 bg-rose-600/85 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-rose-500 disabled:opacity-60"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{deletingDate ? 'በመሰረዝ ላይ...' : 'አጥፋ (Delete)'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Export Date Selection Modal (PDF / DOCX / XLSX) */}
      {exportModalFormat && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
          aria-label="የሚወርድበትን ቀን ይምረጡ"
        >
          <div className="glass-window w-full max-w-lg rounded-2xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-white/15 pb-3">
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-base font-bold text-white">የአቴንዳንስ ሪፖርት ማውረጃ</h3>
                  <span className="rounded-md border border-amber-300/40 bg-amber-500/20 px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-amber-100">
                    {exportModalFormat}
                  </span>
                </div>
                <p className="mt-0.5 text-xs text-white/70">{gradeScopeLabel}</p>
              </div>
              <button
                type="button"
                disabled={exportingKey !== null}
                onClick={() => setExportModalFormat(null)}
                className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-white/20 bg-white/10 text-white hover:bg-white/20"
                aria-label="ዝጋ"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3">
              <label className="block text-xs font-semibold text-white/85">
                የሚወርዱትን ቀናት ይምረጡ
              </label>

              <div className="grid grid-cols-3 gap-2">
                {(
                  [
                    ['single', 'ነጠላ ቀን', 'Single Date'],
                    ['range', 'የቀን ክልል', 'Date Range'],
                    ['all', 'ሁሉም ቀናት', 'All Dates'],
                  ] as const
                ).map(([mode, amLabel, enLabel]) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setExportMode(mode)}
                    className={`rounded-xl border px-3 py-2.5 text-center transition-all active:scale-[0.98] ${
                      exportMode === mode
                        ? 'border-amber-300/75 bg-amber-500/20 text-amber-100 shadow-sm'
                        : 'border-white/15 bg-white/5 text-white/75 hover:bg-white/10 hover:text-white'
                    }`}
                  >
                    <div className="text-xs font-bold">{amLabel}</div>
                    <div className="mt-0.5 text-[10px] opacity-75">{enLabel}</div>
                  </button>
                ))}
              </div>

              {exportMode === 'single' && (
                <div className="rounded-xl border border-white/15 bg-white/[0.04] p-3 space-y-2">
                  <label className="block text-[11px] font-semibold text-white/80">
                    የሚወርድበት ቀን
                  </label>
                  {availableExportDates.length > 0 ? (
                    <select
                      value={exportSingleDate}
                      onChange={(e) => setExportSingleDate(e.target.value)}
                      className="glass-input w-full px-3 py-2 text-xs font-medium"
                    >
                      {availableExportDates.map((c) => (
                        <option key={c.iso} value={c.iso} className="bg-slate-900 text-white">
                          {c.year} ዓ.ም · {c.month} {c.day} ({c.ethiopian})
                        </option>
                      ))}
                    </select>
                  ) : (
                    <EthiopianDateInput
                      value={exportSingleDate}
                      onChange={setExportSingleDate}
                      ariaLabel="ነጠላ የማውረጃ ቀን"
                      className="w-full"
                    />
                  )}
                </div>
              )}

              {exportMode === 'range' && (
                <div className="grid grid-cols-1 gap-3 rounded-xl border border-white/15 bg-white/[0.04] p-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-[11px] font-semibold text-white/80">
                      ከቀን (From)
                    </label>
                    <EthiopianDateInput
                      value={exportFromDate}
                      onChange={setExportFromDate}
                      ariaLabel="ከቀን"
                      className="w-full"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] font-semibold text-white/80">
                      እስከ ቀን (To)
                    </label>
                    <EthiopianDateInput
                      value={exportToDate}
                      onChange={setExportToDate}
                      ariaLabel="እስከ ቀን"
                      className="w-full"
                    />
                  </div>
                </div>
              )}

              <label className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-white/15 bg-white/[0.04] px-3.5 py-2.5 text-xs text-white/90 hover:bg-white/[0.07]">
                <input
                  type="checkbox"
                  checked={exportKeepOrder}
                  onChange={(e) => setExportKeepOrder(e.target.checked)}
                  className="h-4 w-4 rounded border-white/30 bg-slate-900 accent-amber-400"
                />
                <span>የተቀመጠውን የቀን ዓምድ ቅደም ተከተል ጠብቅ (Keep saved column order)</span>
              </label>

              {/* Selected dates preview */}
              <div className="rounded-xl border border-white/10 bg-slate-950/60 p-3 space-y-2">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-semibold text-white/80">
                    የሚካተቱ ቀናት ({selectedExportColumns.length})
                  </span>
                  <span className="font-mono text-white/60 tabular-nums">
                    ዓመት · ወር · ቀን + መታወቂያ + ሙሉ ስም
                  </span>
                </div>
                {selectedExportColumns.length === 0 ? (
                  <p className="text-[11px] text-rose-300">
                    በተመረጠው ክልል ውስጥ የተመዘገበ የአቴንዳንስ ቀን አልተገኘም። እባክዎ ሌላ ቀን ይምረጡ።
                  </p>
                ) : (
                  <div className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto">
                    {selectedExportColumns.map((col) => (
                      <span
                        key={col.iso}
                        className="inline-flex items-center gap-1 rounded-md border border-amber-300/25 bg-amber-500/10 px-2 py-0.5 font-mono text-[10px] text-amber-100 tabular-nums"
                      >
                        {col.month} {col.day}, {col.year}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={exportingKey !== null}
                onClick={() => setExportModalFormat(null)}
                className="glass-btn-secondary"
              >
                ተወው
              </button>
              <button
                type="button"
                disabled={exportingKey !== null || selectedExportColumns.length === 0}
                onClick={handleConfirmExportAttendance}
                className="glass-btn-primary"
              >
                <Download className="h-3.5 w-3.5" />
                <span>
                  {exportingKey
                    ? 'በማዘጋጀት ላይ...'
                    : `በ${exportModalFormat.toUpperCase()} አውርድ (${selectedExportColumns.length})`}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
