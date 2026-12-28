import React, { useEffect, useState } from 'react';
import {
  ArrowRightLeft,
  Camera,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  Download,
  Edit3,
  FolderPlus,
  GraduationCap,
  Link2,
  Plus,
  Shield,
  Trash2,
  UserCheck,
  UserPlus,
  X,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '../../utils/api';
import { compressProfileImage } from '../../utils/imageCompress';
import { UserAvatar } from '../UserAvatar';
import {
  copyTextToClipboard,
  DEFAULT_DEPARTMENTS,
  DELEGATED_PERMISSIONS,
  formatEthiopianNumeric,
  formatEthiopianReadable,
  formatLastSeenLabel,
  getCurrentEthiopianParts,
  getDelegatedPermissionShortLabel,
  getDepartmentLabel,
  getDivisionLabel,
  getEffectiveClassId,
  getGradeLabel,
  getRbacDepartmentLabel,
  getStudentRegistrationUrl,
  getTodayIsoEat,
  GRADES,
  hasDelegatedPermission,
  isAdminStaff,
  isLeadershipRole,
  isTeacherRole,
  normalizeRbacDepartment,
  ROLE_LABELS,
  sanitizeDelegatedPermissions,
  syncDepartmentsRegistry,
  validateFullNameToGrandfather,
} from '../../utils/school';
import { exportUniversal, type UniversalExportFormat } from '../../utils/universalExport';
import type {
  DelegatedPermission,
  DepartmentId,
  DepartmentRecord,
  RbacDepartment,
  RegistrationRequest,
  StudentTransfer,
  SubDepartment,
  SystemSettings,
  TeacherAssignment,
  UserRecord,
  UserRole,
  UserStatus,
} from '../../types';

interface AccountsAdminViewProps {
  currentUser: UserRecord;
  onProfileUpdated?: (user: UserRecord) => void;
  systemSettings?: SystemSettings;
}

const STATUS_LABELS: Record<UserStatus, string> = {
  ACTIVE: 'ንቁ (Active)',
  PENDING: 'በመጠባበቅ ላይ (Pending)',
  DISABLED: 'ታግዷል (Disabled)',
};

export function AccountsAdminView({
  currentUser,
  onProfileUpdated,
  systemSettings,
}: AccountsAdminViewProps) {
  const [subTab, setSubTab] = useState<'users' | 'registrations' | 'academic'>('users');
  const [users, setUsers] = useState<UserRecord[]>([]);
  const [departments, setDepartments] = useState<DepartmentRecord[]>(DEFAULT_DEPARTMENTS);
  const [subDepartments, setSubDepartments] = useState<SubDepartment[]>([]);
  const [registrations, setRegistrations] = useState<RegistrationRequest[]>([]);
  const [assignments, setAssignments] = useState<TeacherAssignment[]>([]);
  const [transfers, setTransfers] = useState<StudentTransfer[]>([]);
  const [loading, setLoading] = useState(true);
  const [roleFilter, setRoleFilter] = useState<'all' | UserRole>('all');
  const [search, setSearch] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [exportingFormat, setExportingFormat] = useState<UniversalExportFormat | null>(null);
  const [copiedRegLink, setCopiedRegLink] = useState(false);
  const studentRegUrl = getStudentRegistrationUrl();

  // Create user form
  const [showCreate, setShowCreate] = useState(false);
  const [newFullName, setNewFullName] = useState('');
  const [newUsername, setNewUsername] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<UserRole>(
    currentUser.role === 'dept_head' ? 'dept_member' : 'timihirt_teacher'
  );
  const [newRbacDept, setNewRbacDept] = useState<RbacDepartment>('timihirt');
  const [newIsActive, setNewIsActive] = useState(true);
  const [newGrade, setNewGrade] = useState<string>('1');
  const [newSubject, setNewSubject] = useState('');
  const [newDept, setNewDept] = useState<DepartmentId>(currentUser.department || 'education');
  const [newSubDeptId, setNewSubDeptId] = useState('');
  const [newAge, setNewAge] = useState('');
  const [newEduLevel, setNewEduLevel] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [newMustChangePwd, setNewMustChangePwd] = useState(false);
  const [newDelegatedPerms, setNewDelegatedPerms] = useState<DelegatedPermission[]>([]);
  const [newMemberAdminAttAccess, setNewMemberAdminAttAccess] = useState(false);
  const [newProfileImage, setNewProfileImage] = useState<string | null>(null);

  // Inline Create New Department
  const [showCreateDeptInForm, setShowCreateDeptInForm] = useState(false);
  const [customDeptLabel, setCustomDeptLabel] = useState('');
  const [customDeptDesc, setCustomDeptDesc] = useState('');
  const [customDeptAllowsMedia, setCustomDeptAllowsMedia] = useState(false);
  const [creatingDept, setCreatingDept] = useState(false);

  // Edit user modal
  const [editingUser, setEditingUser] = useState<UserRecord | null>(null);
  const [editPassword, setEditPassword] = useState('');
  const [showCreateDeptInEdit, setShowCreateDeptInEdit] = useState(false);
  const [editCustomDeptLabel, setEditCustomDeptLabel] = useState('');
  const [editCustomDeptAllowsMedia, setEditCustomDeptAllowsMedia] = useState(false);

  // Delegated Permissions modal
  const [permTarget, setPermTarget] = useState<UserRecord | null>(null);
  const [permDraft, setPermDraft] = useState<DelegatedPermission[]>([]);
  const [savingPerms, setSavingPerms] = useState(false);

  // Quick Data Access (RBAC) modal
  const [accessTarget, setAccessTarget] = useState<UserRecord | null>(null);
  const [accessRole, setAccessRole] = useState<UserRole>('timihirt_teacher');
  const [accessDept, setAccessDept] = useState<RbacDepartment>('timihirt');
  const [accessClassId, setAccessClassId] = useState<string>('1');
  const [accessIsActive, setAccessIsActive] = useState<boolean>(true);
  const [accessMemberAdminAtt, setAccessMemberAdminAtt] = useState<boolean>(false);
  const [savingAccess, setSavingAccess] = useState(false);

  // Registration review modal
  const [reviewingReg, setReviewingReg] = useState<RegistrationRequest | null>(null);
  const [reviewGrade, setReviewGrade] = useState<number>(1);
  const [reviewVerifiedFull, setReviewVerifiedFull] = useState(true);
  const [reviewVerifiedGrade, setReviewVerifiedGrade] = useState(true);
  const [reviewVerifiedEmail, setReviewVerifiedEmail] = useState(true);
  const [reviewNotes, setReviewNotes] = useState('');

  // Teacher Assignment form
  const [assignTeacherId, setAssignTeacherId] = useState('');
  const [assignGrade, setAssignGrade] = useState('1');
  const [assignSubject, setAssignSubject] = useState('');
  const [assignTerm, setAssignTerm] = useState(() => `${getCurrentEthiopianParts().year} ዓ.ም`);

  // Student Transfer form
  const [transferStudentId, setTransferStudentId] = useState('');
  const [transferToGrade, setTransferToGrade] = useState('2');
  const [transferReason, setTransferReason] = useState('ዓመታዊ የክፍል ሽግግር');

  const isHead = currentUser.role === 'head';
  const isAdmin = isAdminStaff(currentUser.role);
  const isLeadership = isLeadershipRole(currentUser.role);
  const isDeptHead = currentUser.role === 'dept_head';
  const hasAccountsPerm = hasDelegatedPermission(currentUser, 'accounts');
  const canManageAccounts = isAdmin || hasAccountsPerm;
  const isMemberAdminHead = isDeptHead && currentUser.department === 'member_admin';
  const canCreate = canManageAccounts || isDeptHead;
  const currentUserPerms = sanitizeDelegatedPermissions(currentUser.delegatedPermissions);
  const canManagePermsFor = (u: UserRecord) => {
    if (isAdmin) return u.role === 'dept_head';
    if (isDeptHead) return u.role === 'dept_member' && u.department === currentUser.department;
    return false;
  };
  const canEditUserRow = (u: UserRecord) => {
    if (isAdmin) return true;
    if (hasAccountsPerm) {
      return (
        u.role === 'student' ||
        isTeacherRole(u.role) ||
        u.role === 'dept_member' ||
        u.role === 'accountant'
      );
    }
    return false;
  };
  const showActionsCol = canManageAccounts || isDeptHead;
  const allowUniversalExport = systemSettings?.universal_exports !== false;

  async function loadAllData() {
    setLoading(true);
    try {
      const [usersRes, deptsRes, regRes, assignRes, transRes] = await Promise.all([
        apiFetch<{ users: UserRecord[] }>('/api/users'),
        apiFetch<{ departments: DepartmentRecord[]; subDepartments?: SubDepartment[] }>('/api/departments').catch(() => ({
          departments: DEFAULT_DEPARTMENTS,
          subDepartments: [],
        })),
        apiFetch<{ registrations: RegistrationRequest[] }>('/api/registrations').catch(() => ({
          registrations: [],
        })),
        apiFetch<{ assignments: TeacherAssignment[] }>('/api/teacher-assignments').catch(() => ({
          assignments: [],
        })),
        apiFetch<{ transfers: StudentTransfer[] }>('/api/student-transfers').catch(() => ({
          transfers: [],
        })),
      ]);
      setUsers(usersRes.users);
      setDepartments(deptsRes.departments);
      setSubDepartments(deptsRes.subDepartments || []);
      setRegistrations(regRes.registrations || []);
      setAssignments(assignRes.assignments || []);
      setTransfers(transRes.transfers || []);
      syncDepartmentsRegistry(deptsRes.departments);
    } catch (err: any) {
      setErrorMsg(err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadAllData();
  }, []);

  async function handleCreateNewDepartment(targetMode: 'create' | 'edit') {
    const label = targetMode === 'create' ? customDeptLabel.trim() : editCustomDeptLabel.trim();
    const description = targetMode === 'create' ? customDeptDesc.trim() : '';
    const allowsMedia = targetMode === 'create' ? customDeptAllowsMedia : editCustomDeptAllowsMedia;

    if (!label) {
      setErrorMsg('እባክዎ የአዲሱን የስራ ክፍል ስም ያስገቡ።');
      return;
    }

    setErrorMsg('');
    setCreatingDept(true);
    try {
      const res = await apiFetch<{ department: DepartmentRecord }>('/api/departments', {
        method: 'POST',
        body: JSON.stringify({ label, description, allowsMedia }),
      });

      setDepartments((prev) => {
        const exists = prev.some((d) => d.id === res.department.id);
        const next = exists ? prev : [...prev, res.department];
        syncDepartmentsRegistry(next);
        return next;
      });
      window.dispatchEvent(new Event('senbet:departments-updated'));

      if (targetMode === 'create') {
        setNewDept(res.department.id);
        setCustomDeptLabel('');
        setCustomDeptDesc('');
        setCustomDeptAllowsMedia(false);
        setShowCreateDeptInForm(false);
      } else if (editingUser) {
        setEditingUser({ ...editingUser, department: res.department.id });
        setEditCustomDeptLabel('');
        setEditCustomDeptAllowsMedia(false);
        setShowCreateDeptInEdit(false);
      }
      setStatusMsg(`አዲስ የስራ ክፍል «${res.department.label}» ተፈጥሯል እና ተመርጧል።`);
    } catch (err: any) {
      setErrorMsg(err.message);
    } finally {
      setCreatingDept(false);
    }
  }

  async function handleCreateUser(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    setStatusMsg('');

    try {
      const targetRole = isAdmin
        ? newRole
        : hasAccountsPerm
        ? newRole
        : isDeptHead && !isMemberAdminHead
        ? 'dept_member'
        : newRole;
      const payload: any = {
        fullName: newFullName,
        username: newUsername,
        email: newEmail.trim() || null,
        password: newPassword,
        role: targetRole,
        age: newAge ? Number(newAge) : null,
        educationLevel: newEduLevel || null,
        phone: newPhone || null,
        mustChangePassword: newMustChangePwd,
        profileImage: newProfileImage,
      };

      if (canManageAccounts) {
        payload.is_active = newIsActive;
        payload.status = newIsActive ? 'ACTIVE' : 'DISABLED';
        if (isTeacherRole(targetRole) || targetRole === 'student') {
          const gradeNum = newGrade ? Number(newGrade) : 1;
          payload.assignedGrade = gradeNum;
          payload.assigned_class_id = String(gradeNum);
        }
        if (isTeacherRole(targetRole)) {
          payload.subject = newSubject.trim() || null;
          payload.department =
            targetRole === 'timihirt_teacher'
              ? 'timihirt'
              : targetRole === 'mezmur_teacher'
              ? 'mezmur'
              : newRbacDept === 'mezmur'
              ? 'mezmur'
              : 'timihirt';
        } else if (isAdminStaff(targetRole)) {
          payload.department = 'all';
        }
        if (targetRole === 'dept_head' || targetRole === 'dept_member') {
          payload.department = newDept;
          payload.subDeptId = newSubDeptId || null;
        }
      }
      if (isAdmin) {
        payload.member_admin_attendance_access = isAdminStaff(targetRole) ? true : newMemberAdminAttAccess;
      }

      const res = await apiFetch<{ user: UserRecord }>('/api/users', {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      let createdUser = res.user;
      const shouldGrantInitialPerms =
        ((isAdmin && createdUser.role === 'dept_head') ||
          (isDeptHead && createdUser.role === 'dept_member')) &&
        newDelegatedPerms.length > 0;
      if (shouldGrantInitialPerms) {
        const permRes = await apiFetch<{ user?: UserRecord }>(`/api/users/${createdUser.id}/permissions`, {
          method: 'PUT',
          body: JSON.stringify({
            delegatedPermissions: isDeptHead
              ? newDelegatedPerms.filter((p) => currentUserPerms.includes(p))
              : newDelegatedPerms,
          }),
        });
        if (permRes?.user) createdUser = permRes.user;
      }

      setUsers((prev) => [createdUser, ...prev]);
      setNewFullName('');
      setNewUsername('');
      setNewEmail('');
      setNewPassword('');
      setNewSubject('');
      setNewSubDeptId('');
      setNewAge('');
      setNewEduLevel('');
      setNewPhone('');
      setNewMustChangePwd(false);
      setNewIsActive(true);
      setNewRbacDept('timihirt');
      setNewDelegatedPerms([]);
      setNewMemberAdminAttAccess(false);
      setNewProfileImage(null);
      setShowCreate(false);
      setStatusMsg(`መለያው (${createdUser.fullName}) በተሳካ ሁኔታ ተፈጥሯል።`);
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  }

  async function handleSaveEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!editingUser) return;
    setErrorMsg('');
    setStatusMsg('');

    try {
      const payload: any = {
        fullName: editingUser.fullName,
        username: editingUser.username,
        email: editingUser.email || null,
        role: editingUser.role,
        status: editingUser.status || 'ACTIVE',
        is_active: (editingUser.status || 'ACTIVE') !== 'DISABLED',
        mustChangePassword: Boolean(editingUser.mustChangePassword),
        age: editingUser.age,
        educationLevel: editingUser.educationLevel,
        assignedGrade:
          editingUser.role === 'student' || isTeacherRole(editingUser.role)
            ? editingUser.assignedGrade || 1
            : null,
        assigned_class_id:
          editingUser.role === 'student' || isTeacherRole(editingUser.role)
            ? String(editingUser.assignedGrade || getEffectiveClassId(editingUser) || 1)
            : null,
        subject: isTeacherRole(editingUser.role) ? editingUser.subject || null : null,
        department: isAdminStaff(editingUser.role)
          ? 'all'
          : editingUser.role === 'timihirt_teacher'
          ? 'timihirt'
          : editingUser.role === 'mezmur_teacher'
          ? 'mezmur'
          : editingUser.role === 'teacher'
          ? normalizeRbacDepartment(editingUser.department, 'teacher') || 'timihirt'
          : editingUser.role === 'dept_head' || editingUser.role === 'dept_member'
          ? editingUser.department
          : null,
        subDeptId:
          editingUser.role === 'dept_head' || editingUser.role === 'dept_member'
            ? editingUser.subDeptId || null
            : null,
        phone: editingUser.phone,
        ...(isAdmin ? { member_admin_attendance_access: Boolean(editingUser.member_admin_attendance_access) } : {}),
        ...(editingUser.profileImage !== undefined ? { profileImage: editingUser.profileImage } : {}),
      };
      if (editPassword.trim().length > 0) {
        payload.password = editPassword.trim();
      }

      const res = await apiFetch<{ user: UserRecord }>(`/api/users/${editingUser.id}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });

      setUsers((prev) => prev.map((u) => (u.id === res.user.id ? res.user : u)));
      if (res.user.id === currentUser.id && onProfileUpdated) {
        onProfileUpdated(res.user);
      }
      setEditingUser(null);
      setEditPassword('');
      setShowCreateDeptInEdit(false);
      setStatusMsg(`የ${res.user.fullName} መለያ መረጃ ተስተካክሏል።`);
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  }

  async function handleDeleteUser(id: number) {
    try {
      await apiFetch(`/api/users/${id}`, { method: 'DELETE' });
      setUsers((prev) => prev.filter((u) => u.id !== id));
      setStatusMsg('መለያው ተሰርዟል።');
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  }

  function openPermissionsModal(target: UserRecord) {
    setErrorMsg('');
    setStatusMsg('');
    setPermTarget(target);
    setPermDraft(sanitizeDelegatedPermissions(target.delegatedPermissions));
  }

  function togglePermInList(
    list: DelegatedPermission[],
    perm: DelegatedPermission,
    setter: (next: DelegatedPermission[]) => void
  ) {
    setter(list.includes(perm) ? list.filter((p) => p !== perm) : [...list, perm]);
  }

  async function handleSavePermissions(e: React.FormEvent) {
    e.preventDefault();
    if (!permTarget) return;
    setSavingPerms(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const sanitized = isDeptHead
        ? permDraft.filter((p) => currentUserPerms.includes(p))
        : permDraft;
      const res = await apiFetch<{ user: UserRecord }>(`/api/users/${permTarget.id}/permissions`, {
        method: 'PUT',
        body: JSON.stringify({ delegatedPermissions: sanitized }),
      });
      setUsers((prev) => prev.map((u) => (u.id === res.user.id ? res.user : u)));
      if (permTarget.role === 'dept_head') {
        await loadAllData();
      }
      if (res.user.id === currentUser.id && onProfileUpdated) {
        onProfileUpdated(res.user);
      }
      setStatusMsg(`የ${permTarget.fullName} የተወከሉ ፈቃዶች ተዘምነዋል።`);
      setPermTarget(null);
    } catch (err: any) {
      setErrorMsg(err.message);
    } finally {
      setSavingPerms(false);
    }
  }

  function openAccessModal(target: UserRecord) {
    setErrorMsg('');
    setStatusMsg('');
    setAccessTarget(target);
    setAccessRole(target.role);
    const normDept = normalizeRbacDepartment(target.department, target.role);
    setAccessDept(
      isAdminStaff(target.role)
        ? 'all'
        : normDept === 'mezmur'
        ? 'mezmur'
        : 'timihirt'
    );
    setAccessClassId(getEffectiveClassId(target) || '1');
    setAccessIsActive(target.is_active !== false && target.status !== 'DISABLED');
    setAccessMemberAdminAtt(Boolean(target.member_admin_attendance_access) || isAdminStaff(target.role));
  }

  async function handleSaveAccess(e: React.FormEvent) {
    e.preventDefault();
    if (!accessTarget) return;
    setSavingAccess(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const resolvedDept: string | null = isAdminStaff(accessRole)
        ? 'all'
        : accessRole === 'timihirt_teacher'
        ? 'timihirt'
        : accessRole === 'mezmur_teacher'
        ? 'mezmur'
        : accessRole === 'teacher'
        ? accessDept === 'mezmur'
          ? 'mezmur'
          : 'timihirt'
        : accessTarget.department || null;
      const numericGrade = Number(accessClassId) > 0 ? Number(accessClassId) : null;
      const payload: Record<string, unknown> = {
        role: accessRole,
        department: resolvedDept,
        is_active: accessIsActive,
        member_admin_attendance_access: isAdminStaff(accessRole) ? true : accessMemberAdminAtt,
        status: accessIsActive ? (accessTarget.status === 'PENDING' ? 'ACTIVE' : accessTarget.status || 'ACTIVE') : 'DISABLED',
      };
      if (isTeacherRole(accessRole) || accessRole === 'student') {
        payload.assigned_class_id = String(numericGrade || 1);
        payload.assignedGrade = numericGrade || 1;
      } else {
        payload.assigned_class_id = null;
        payload.assignedGrade = null;
      }
      const res = await apiFetch<{ user: UserRecord }>(`/api/users/${accessTarget.id}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      setUsers((prev) => prev.map((u) => (u.id === res.user.id ? res.user : u)));
      if (res.user.id === currentUser.id && onProfileUpdated) {
        onProfileUpdated(res.user);
      }
      setStatusMsg(`የ${res.user.fullName} የመዳረሻ ፈቃድ ተዘምኗል።`);
      setAccessTarget(null);
    } catch (err: any) {
      setErrorMsg(err?.message || 'ፈቃዱን ማስቀመጥ አልተቻለም።');
    } finally {
      setSavingAccess(false);
    }
  }

  async function handleAssignRegistrar(regId: number, registrarId: number | null) {
    setErrorMsg('');
    setStatusMsg('');
    try {
      await apiFetch(`/api/registrations/${regId}/assign`, {
        method: 'PATCH',
        body: JSON.stringify({ registrarId }),
      });
      await loadAllData();
      setStatusMsg('የምዝገባው መርማሪ/መዝጋቢ ተመድቧል።');
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  }

  async function handleApproveRegistration(e: React.FormEvent) {
    e.preventDefault();
    if (!reviewingReg) return;
    setErrorMsg('');
    setStatusMsg('');
    try {
      await apiFetch(`/api/registrations/${reviewingReg.id}/approve`, {
        method: 'POST',
        body: JSON.stringify({
          assignedGrade: reviewGrade,
          verifiedFullName: reviewVerifiedFull,
          verifiedGrade: reviewVerifiedGrade,
          verifiedEmail: reviewVerifiedEmail,
          notes: reviewNotes,
        }),
      });
      setReviewingReg(null);
      await loadAllData();
      setStatusMsg(`የ${reviewingReg.fullName} ምዝገባ ጸድቆ ወደ ${getGradeLabel(reviewGrade)} ተመድቧል።`);
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  }

  async function handleRejectRegistration(reg: RegistrationRequest) {
    setErrorMsg('');
    setStatusMsg('');
    try {
      await apiFetch(`/api/registrations/${reg.id}/reject`, {
        method: 'POST',
        body: JSON.stringify({ notes: reviewNotes || 'መስፈርቱን አላሟላም' }),
      });
      setReviewingReg(null);
      await loadAllData();
      setStatusMsg(`የ${reg.fullName} ምዝገባ ጥያቄ ተሰርዟል።`);
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  }

  async function handleCreateTeacherAssignment(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await apiFetch<{ assignment: TeacherAssignment }>('/api/teacher-assignments', {
        method: 'POST',
        body: JSON.stringify({
          teacherId: Number(assignTeacherId),
          grade: Number(assignGrade),
          subject: assignSubject.trim(),
          term: assignTerm.trim() || '2018 ዓ.ም',
        }),
      });
      setAssignments((prev) => [res.assignment, ...prev]);
      setAssignSubject('');
      await loadAllData();
      setStatusMsg('የመምህር ክፍል ምደባ ተመዝግቧል።');
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  }

  async function handleDeleteTeacherAssignment(id: number) {
    try {
      await apiFetch(`/api/teacher-assignments/${id}`, { method: 'DELETE' });
      setAssignments((prev) => prev.filter((a) => a.id !== id));
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  }

  async function handleCreateTransfer(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await apiFetch<{ transfer: StudentTransfer }>('/api/student-transfers', {
        method: 'POST',
        body: JSON.stringify({
          studentId: Number(transferStudentId),
          toGrade: Number(transferToGrade),
          reason: transferReason.trim(),
        }),
      });
      setTransfers((prev) => [res.transfer, ...prev]);
      await loadAllData();
      setStatusMsg(`የተማሪው የክፍል ዝውውር ወደ ${getGradeLabel(Number(transferToGrade))} ተመዝግቧል።`);
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  }

  const filteredUsers = users.filter((u) => {
    if (canManageAccounts && roleFilter !== 'all' && u.role !== roleFilter) return false;
    if (search.trim()) {
      const q = search.toLowerCase();
      return (
        u.fullName.toLowerCase().includes(q) ||
        u.username.toLowerCase().includes(q) ||
        (u.email || '').toLowerCase().includes(q) ||
        (u.subject || '').toLowerCase().includes(q) ||
        (u.educationLevel || '').toLowerCase().includes(q)
      );
    }
    return true;
  });

  async function handleExportUsers(format: UniversalExportFormat) {
    setErrorMsg('');
    setExportingFormat(format);
    try {
      const today = getTodayIsoEat();
      const todayEtNumeric = formatEthiopianNumeric(today);
      await exportUniversal({
        format,
        title: 'የሰንበት ትምህርት ቤት አባላትና ተማሪዎች ዝርዝር',
        meta: `ቀን፡ ${formatEthiopianReadable(today)} (${todayEtNumeric}) · አዘጋጅ፡ ${currentUser.fullName} · ብዛት፡ ${filteredUsers.length}`,
        headers: ['ተ.ቁ', 'ሙሉ ስም', 'የስራ ድርሻ', 'ክፍል / የስራ ክፍል', 'ኢሜይል', 'ስልክ', 'ሁኔታ'],
        rows: filteredUsers.map((u, idx) => [
          idx + 1,
          u.fullName,
          ROLE_LABELS[u.role] || u.role,
          u.role === 'student' || isTeacherRole(u.role)
            ? getGradeLabel(u.assignedGrade)
            : u.department
            ? getDepartmentLabel(u.department, departments)
            : 'ዋና አስተዳደር',
          u.email || '—',
          u.phone || '—',
          STATUS_LABELS[u.status || 'ACTIVE'],
        ]),
        filenameBase: `አባላት_${todayEtNumeric.replace(/\//g, '-')}`,
      });
      setStatusMsg(`ዝርዝሩ በ${format.toUpperCase()} ተዘጋጅቶ ወርዷል።`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'ፋይሉን ማውረድ አልተቻለም።');
    } finally {
      setExportingFormat(null);
    }
  }

  const pendingRegistrations = registrations.filter((r) => r.status === 'PENDING');
  const registrarCandidates = users.filter((u) =>
    (isAdminStaff(u.role) || u.role === 'dept_head' || isTeacherRole(u.role)) && u.status !== 'PENDING'
  );
  const teacherList = users.filter((u) => isTeacherRole(u.role) && u.status !== 'PENDING');
  const studentList = users.filter((u) => u.role === 'student' && u.status !== 'PENDING');
  const showTabs = canManageAccounts || isMemberAdminHead || registrations.length > 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-bold text-white">
            {isAdmin
              ? 'የመለያዎች፣ የPending ምዝገባና የክፍል ምደባ አስተዳደር'
              : isMemberAdminHead
              ? 'የአባላት አስተዳደር ክፍል — የምዝገባ ማጽደቂያ እና የአባላት ዝርዝር'
              : isDeptHead
              ? `የ${getDepartmentLabel(currentUser.department, departments)} አባላት`
              : `የ${getGradeLabel(currentUser.assignedGrade)} ተማሪዎች ዝርዝር`}
          </h2>
          <p className="mt-0.5 text-xs text-white/70">
            {isAdmin
              ? 'መምህራንንና ተማሪዎችን ይመዝግቡ፣ Pending ምዝገባዎችን ያጽድቁ፣ የመምህራን ምደባና የተማሪዎች ዝውውር ያስተዳድሩ'
              : isDeptHead
              ? 'በተመደቡበት ክፍል ውስጥ አዳዲስ አባላትን ይመዝግቡ፣ የPending ተማሪ ምዝገባዎችንም ያረጋግጡ'
              : 'እርስዎ በተመደቡበት ክፍል የሚገኙ ተማሪዎች ሙሉ መረጃ'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {subTab === 'users' && (
            <>
              <button
                type="button"
                disabled={exportingFormat !== null}
                onClick={() => handleExportUsers('pdf')}
                className="glass-btn-secondary"
              >
                <Download className="h-3.5 w-3.5" />
                <span>PDF</span>
              </button>
              {allowUniversalExport && (
                <>
                  <button
                    type="button"
                    disabled={exportingFormat !== null}
                    onClick={() => handleExportUsers('docx')}
                    className="glass-btn-secondary"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>DOCX</span>
                  </button>
                  <button
                    type="button"
                    disabled={exportingFormat !== null}
                    onClick={() => handleExportUsers('xlsx')}
                    className="glass-btn-secondary"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>XLSX</span>
                  </button>
                </>
              )}
            </>
          )}

          {canCreate && subTab === 'users' && (
            <button
              type="button"
              onClick={() => setShowCreate((v) => !v)}
              className="glass-btn-primary"
            >
              <UserPlus className="h-4 w-4" />
              <span>
                {showCreate
                  ? 'ቅጹን ዝጋ'
                  : isDeptHead && !isMemberAdminHead
                  ? 'አዲስ የክፍል አባል መዝግብ'
                  : 'አዲስ መለያ መዝግብ'}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* Section Switcher */}
      {showTabs && (
        <div className="flex flex-wrap items-center gap-1 rounded-full border border-white/15 bg-white/10 p-1 w-fit backdrop-blur-md">
          <button
            type="button"
            onClick={() => setSubTab('users')}
            className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
              subTab === 'users' ? 'bg-white text-zinc-950 shadow-xs' : 'text-white/80 hover:text-white'
            }`}
          >
            መለያዎች ({users.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('registrations')}
            className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
              subTab === 'registrations' ? 'bg-white text-zinc-950 shadow-xs' : 'text-white/80 hover:text-white'
            }`}
          >
            <UserCheck className="h-3.5 w-3.5" />
            <span>Pending ምዝገባዎች ({pendingRegistrations.length})</span>
          </button>
          {(canManageAccounts || isMemberAdminHead) && (
            <button
              type="button"
              onClick={() => setSubTab('academic')}
              className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                subTab === 'academic' ? 'bg-white text-zinc-950 shadow-xs' : 'text-white/80 hover:text-white'
              }`}
            >
              <ArrowRightLeft className="h-3.5 w-3.5" />
              <span>ምደባና ዝውውር</span>
            </button>
          )}
        </div>
      )}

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

      {/* TAB 1: USERS */}
      {subTab === 'users' && (
        <div className="space-y-6">
          {showCreate && canCreate && (
            <form onSubmit={handleCreateUser} className="glass-card rounded-2xl p-6 space-y-4">
              <div className="border-b border-white/15 pb-3 flex flex-wrap items-center justify-between gap-3">
                <h3 className="text-sm font-bold text-white">
                  {isDeptHead && !isMemberAdminHead
                    ? `ለ${getDepartmentLabel(currentUser.department, departments)} አዲስ አባል መመዝገቢያ`
                    : 'አዲስ መለያ መፍጠሪያ (መምህር፣ ጸሐፊ፣ ምክትል ሀላፊ፣ ሂሳብ ሹም፣ የክፍል ሀላፊ ወይም ተማሪ)'}
                </h3>
                <div className="flex items-center gap-2.5">
                  <UserAvatar src={newProfileImage} name={newFullName || 'U'} size="sm" />
                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-white/20 bg-white/10 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-white/20">
                    <Camera className="h-3.5 w-3.5" />
                    <span>{newProfileImage ? 'ፎቶ ቀይር' : 'ፎቶ ጨምር'}</span>
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      className="hidden"
                      onChange={async (e) => {
                        const f = e.target.files?.[0];
                        e.target.value = '';
                        if (!f) return;
                        try {
                          const dataUrl = await compressProfileImage(f, 160);
                          setNewProfileImage(dataUrl);
                        } catch (err: any) {
                          setErrorMsg(err?.message || 'ምስል መጫን አልተቻለም።');
                        }
                      }}
                    />
                  </label>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div>
                  <label className="block text-xs font-semibold text-white/80">ሙሉ ስም</label>
                  <input
                    type="text"
                    required
                    value={newFullName}
                    onChange={(e) => setNewFullName(e.target.value)}
                    placeholder="ስም ከነአባትና አያት"
                    className="glass-input mt-1 w-full px-3 py-2 text-xs"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-white/80">የመግቢያ ስም (Username)</label>
                  <input
                    type="text"
                    required
                    value={newUsername}
                    onChange={(e) => setNewUsername(e.target.value)}
                    className="glass-input mt-1 w-full px-3 py-2 font-mono text-xs"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-white/80">ኢሜይል (ለOTP እና ማሳወቂያ)</label>
                  <input
                    type="email"
                    value={newEmail}
                    onChange={(e) => setNewEmail(e.target.value)}
                    placeholder="name@example.com"
                    className="glass-input mt-1 w-full px-3 py-2 font-mono text-xs"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-white/80">የይለፍ ቃል (Password)</label>
                  <input
                    type="text"
                    required
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    className="glass-input mt-1 w-full px-3 py-2 font-mono text-xs"
                  />
                </div>

                {canManageAccounts && (
                  <div>
                    <label className="block text-xs font-semibold text-white/80">የስራ ድርሻ (Role)</label>
                    <select
                      value={newRole}
                      onChange={(e) => {
                        const r = e.target.value as UserRole;
                        setNewRole(r);
                        if (r === 'timihirt_teacher') setNewRbacDept('timihirt');
                        else if (r === 'mezmur_teacher') setNewRbacDept('mezmur');
                        else if (isAdminStaff(r)) setNewRbacDept('all');
                      }}
                      className="glass-input mt-1 w-full px-3 py-2 text-xs"
                    >
                      <option value="timihirt_teacher" className="bg-slate-900 text-white">የትምህርት ክፍል መምህር (Timihirt)</option>
                      <option value="mezmur_teacher" className="bg-slate-900 text-white">የመዝሙር ክፍል መምህር (Mezmur)</option>
                      <option value="teacher" className="bg-slate-900 text-white">መምህር (Legacy)</option>
                      <option value="accountant" className="bg-slate-900 text-white">ሂሳብ ሹም (Accountant)</option>
                      {isAdmin && (
                        <option value="dept_head" className="bg-slate-900 text-white">የክፍል ሀላፊ (ተመዳቢ)</option>
                      )}
                      <option value="dept_member" className="bg-slate-900 text-white">የክፍል አባል</option>
                      <option value="student" className="bg-slate-900 text-white">ተማሪ</option>
                      {isAdmin && (
                        <>
                          <option value="admin" className="bg-slate-900 text-white">አስተዳዳሪ (Admin)</option>
                          <option value="secretary" className="bg-slate-900 text-white">ጸሐፊ (Secretary)</option>
                          <option value="deputy" className="bg-slate-900 text-white">ምክትል ሀላፊ (Deputy)</option>
                        </>
                      )}
                      {isHead && (
                        <option value="head" className="bg-slate-900 text-white">የሰንበት ትምህርት ቤት ዋና ሀላፊ</option>
                      )}
                    </select>
                  </div>
                )}

                {canManageAccounts && newRole === 'teacher' && (
                  <div>
                    <label className="block text-xs font-semibold text-white/80">የመምህር ክፍል (Department)</label>
                    <select
                      value={newRbacDept === 'mezmur' ? 'mezmur' : 'timihirt'}
                      onChange={(e) => setNewRbacDept(e.target.value as RbacDepartment)}
                      className="glass-input mt-1 w-full px-3 py-2 text-xs"
                    >
                      <option value="timihirt" className="bg-slate-900 text-white">ትምህርት ክፍል (Timihirt)</option>
                      <option value="mezmur" className="bg-slate-900 text-white">መዝሙር ክፍል (Mezmur)</option>
                    </select>
                  </div>
                )}

                {canManageAccounts && (isTeacherRole(newRole) || newRole === 'student') && (
                  <div>
                    <label className="block text-xs font-semibold text-white/80">የሚመደብበት ክፍል (1ኛ - 12ኛ)</label>
                    <select
                      value={newGrade}
                      onChange={(e) => setNewGrade(e.target.value)}
                      className="glass-input mt-1 w-full px-3 py-2 text-xs"
                    >
                      {GRADES.map((g) => (
                        <option key={g} value={g} className="bg-slate-900 text-white">
                          {getGradeLabel(g)}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {canManageAccounts && isTeacherRole(newRole) && (
                  <div>
                    <label className="block text-xs font-semibold text-white/80">የሚያስተምሩት ትምህርት (Subject)</label>
                    <input
                      type="text"
                      required={newRole === 'teacher'}
                      value={newSubject}
                      onChange={(e) => setNewSubject(e.target.value)}
                      placeholder="ለምሳሌ፡ የግዕዝ ንባብ / ነገረ ሃይማኖት / መዝሙር"
                      className="glass-input mt-1 w-full px-3 py-2 text-xs"
                    />
                  </div>
                )}

                {canManageAccounts && (newRole === 'dept_head' || newRole === 'dept_member') && (
                  <div className="sm:col-span-2 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <label className="block text-xs font-semibold text-white/80">የስራ ክፍል</label>
                      <button
                        type="button"
                        onClick={() => setShowCreateDeptInForm((v) => !v)}
                        className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-300 hover:text-amber-200"
                      >
                        <FolderPlus className="h-3.5 w-3.5" />
                        <span>{showCreateDeptInForm ? 'ዝጋ' : '+ አዲስ የስራ ክፍል ፍጠር'}</span>
                      </button>
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <select
                        value={newDept}
                        onChange={(e) => {
                          setNewDept(e.target.value as DepartmentId);
                          setNewSubDeptId('');
                        }}
                        className="glass-input w-full px-3 py-2 text-xs"
                      >
                        {departments.map((d) => (
                          <option key={d.id} value={d.id} className="bg-slate-900 text-white">
                            {d.label}
                          </option>
                        ))}
                      </select>

                      {subDepartments.filter((sd) => sd.parentDeptId === newDept).length > 0 && (
                        <select
                          value={newSubDeptId}
                          onChange={(e) => setNewSubDeptId(e.target.value)}
                          className="glass-input w-full px-3 py-2 text-xs"
                        >
                          <option value="" className="bg-slate-900 text-white">ንዑስ ክፍል (አማራጭ)</option>
                          {subDepartments
                            .filter((sd) => sd.parentDeptId === newDept)
                            .map((sd) => (
                              <option key={sd.id} value={sd.id} className="bg-slate-900 text-white">
                                {sd.name}
                              </option>
                            ))}
                        </select>
                      )}
                    </div>

                    {showCreateDeptInForm && (
                      <div className="rounded-xl border border-amber-300/30 bg-white/[0.06] p-3 space-y-2.5">
                        <p className="text-[11px] font-semibold text-amber-200">አዲስ የስራ ክፍል መፍጠሪያ</p>
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <input
                            type="text"
                            value={customDeptLabel}
                            onChange={(e) => setCustomDeptLabel(e.target.value)}
                            placeholder="የአዲሱ ክፍል ስም"
                            className="glass-input w-full px-3 py-1.5 text-xs"
                          />
                          <input
                            type="text"
                            value={customDeptDesc}
                            onChange={(e) => setCustomDeptDesc(e.target.value)}
                            placeholder="አጭር መግለጫ (አማራጭ)"
                            className="glass-input w-full px-3 py-1.5 text-xs"
                          />
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <label className="inline-flex items-center gap-2 text-[11px] text-white/80 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={customDeptAllowsMedia}
                              onChange={(e) => setCustomDeptAllowsMedia(e.target.checked)}
                              className="h-3.5 w-3.5 rounded accent-amber-400"
                            />
                            <span>ኦዲዮ እና ቪዲዮ መላክ ይፈቀድለት</span>
                          </label>
                          <button
                            type="button"
                            disabled={creatingDept}
                            onClick={() => handleCreateNewDepartment('create')}
                            className="glass-btn-primary px-3 py-1.5"
                          >
                            <Plus className="h-3.5 w-3.5" />
                            <span>{creatingDept ? 'በመፍጠር ላይ...' : 'ክፍሉን ፍጠር'}</span>
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                <div>
                  <label className="block text-xs font-semibold text-white/80">ስልክ ቁጥር</label>
                  <input
                    type="tel"
                    value={newPhone}
                    onChange={(e) => setNewPhone(e.target.value)}
                    placeholder="09..."
                    className="glass-input mt-1 w-full px-3 py-2 font-mono text-xs"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-white/80">የትምህርት ደረጃ</label>
                  <input
                    type="text"
                    value={newEduLevel}
                    onChange={(e) => setNewEduLevel(e.target.value)}
                    placeholder="ዲግሪ / 10ኛ ክፍል..."
                    className="glass-input mt-1 w-full px-3 py-2 text-xs"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-white/80">እድሜ (አማራጭ)</label>
                  <input
                    type="number"
                    value={newAge}
                    onChange={(e) => setNewAge(e.target.value)}
                    className="glass-input mt-1 w-full px-3 py-2 font-mono text-xs"
                  />
                </div>
              </div>

              {((isAdmin && newRole === 'dept_head') ||
                (isDeptHead && newRole === 'dept_member' && currentUserPerms.length > 0)) && (
                <div className="rounded-xl border border-amber-300/25 bg-white/[0.04] p-4 space-y-2.5">
                  <div className="flex items-center gap-2">
                    <Shield className="h-4 w-4 text-amber-300" />
                    <p className="text-xs font-bold text-white">
                      {isAdmin
                        ? 'ለየክፍል ሀላፊው (ተመዳቢ) የሚሰጡ የስርዓት ፈቃዶች'
                        : 'ከእርስዎ ፈቃዶች ለአባሉ የሚተላለፉ ፈቃዶች'}
                    </p>
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {DELEGATED_PERMISSIONS.map((perm) => {
                      const allowed = isAdmin || currentUserPerms.includes(perm.key);
                      const checked = newDelegatedPerms.includes(perm.key);
                      return (
                        <label
                          key={perm.key}
                          className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs transition-colors ${
                            allowed
                              ? checked
                                ? 'border-amber-300/50 bg-amber-400/15 text-white cursor-pointer'
                                : 'border-white/15 bg-white/5 text-white/80 cursor-pointer hover:bg-white/10'
                              : 'border-white/10 bg-white/[0.02] text-white/40 cursor-not-allowed'
                          }`}
                        >
                          <input
                            type="checkbox"
                            disabled={!allowed}
                            checked={checked && allowed}
                            onChange={() => togglePermInList(newDelegatedPerms, perm.key, setNewDelegatedPerms)}
                            className="mt-0.5 h-3.5 w-3.5 rounded accent-amber-400"
                          />
                          <span className="leading-snug">{perm.label}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-5">
                {canManageAccounts && (
                  <label className="inline-flex items-center gap-2 text-xs text-white/85 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={newIsActive}
                      onChange={(e) => setNewIsActive(e.target.checked)}
                      className="h-3.5 w-3.5 rounded accent-emerald-400"
                    />
                    <span>መዳረሻ ክፍት ይሁን (Access Enabled)</span>
                  </label>
                )}
                {isAdmin && (
                  <label className="inline-flex items-center gap-2 text-xs text-amber-100 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={isAdminStaff(newRole) ? true : newMemberAdminAttAccess}
                      disabled={isAdminStaff(newRole)}
                      onChange={(e) => setNewMemberAdminAttAccess(e.target.checked)}
                      className="h-3.5 w-3.5 rounded accent-amber-400"
                    />
                    <span>የአባላት አስተዳደር ክፍል አቴንዳንስ መዳረሻ</span>
                  </label>
                )}
                <label className="inline-flex items-center gap-2 text-xs text-white/80 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={newMustChangePwd}
                    onChange={(e) => setNewMustChangePwd(e.target.checked)}
                    className="h-3.5 w-3.5 rounded accent-amber-400"
                  />
                  <span>ተጠቃሚው ሲገባ የይለፍ ቃሉን እንዲቀይር አስገድድ</span>
                </label>
              </div>

              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setShowCreate(false)} className="glass-btn-secondary">
                  ተወው
                </button>
                <button type="submit" className="glass-btn-primary">
                  <Plus className="h-3.5 w-3.5" />
                  <span>መዝግብ</span>
                </button>
              </div>
            </form>
          )}

          {/* Filter & Search Bar */}
          <div className="glass-card flex flex-col gap-3 rounded-2xl p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              {canManageAccounts ? (
                <div className="flex flex-wrap items-center gap-1 rounded-full border border-white/15 bg-white/10 p-1">
                  {(
                    [
                      ['all', 'ሁሉም'],
                      ['admin', 'አስተዳዳሪ'],
                      ['timihirt_teacher', 'ትምህርት መምህር'],
                      ['mezmur_teacher', 'መዝሙር መምህር'],
                      ['teacher', 'መምህር'],
                      ['student', 'ተማሪዎች'],
                      ['dept_head', 'የክፍል ሀላፊዎች'],
                      ['dept_member', 'የክፍል አባላት'],
                      ['accountant', 'ሂሳብ ሹሞች'],
                      ['deputy', 'ምክትል'],
                      ['secretary', 'ጸሐፊ'],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setRoleFilter(key)}
                      className={`rounded-full px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                        roleFilter === key ? 'bg-white text-zinc-950 shadow-xs' : 'text-white/75 hover:text-white'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              ) : (
                <div className="text-xs font-semibold text-white/85">
                  ጠቅላላ መዝገብ፡ <span className="font-mono text-amber-200 tabular-nums">{filteredUsers.length}</span>
                </div>
              )}

              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="በስም፣ ኢሜይል፣ ትምህርት ወይም Username ፈልግ..."
                className="glass-input w-full max-w-xs px-3.5 py-2 text-xs"
              />
            </div>
          </div>

          {/* Users Table */}
          <div className="glass-card overflow-hidden rounded-2xl">
            {loading ? (
              <div className="p-8 text-center text-xs text-white/65">በመጫን ላይ...</div>
            ) : filteredUsers.length === 0 ? (
              <div className="p-8 text-center text-xs text-white/65">ምንም መለያ አልተገኘም።</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-white/15 bg-white/5 text-white/75">
                    <tr>
                      <th className="px-4 py-3 font-semibold">ሙሉ ስም</th>
                      <th className="px-4 py-3 font-semibold">የስራ ድርሻ</th>
                      <th className="px-4 py-3 font-semibold">ክፍል / የስራ ክፍል / ትምህርት</th>
                      <th className="px-4 py-3 font-semibold">እድሜና ትምህርት</th>
                      <th className="px-4 py-3 font-semibold">Username / ኢሜይል</th>
                      <th className="px-4 py-3 font-semibold">ሁኔታ</th>
                      {showActionsCol && <th className="px-4 py-3 font-semibold text-right">ድርጊት</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/10">
                    {filteredUsers.map((u) => {
                      const st: UserStatus = u.status || 'ACTIVE';
                      const userPerms = sanitizeDelegatedPermissions(u.delegatedPermissions);
                      return (
                        <tr key={u.id} className="hover:bg-white/[0.04]">
                          <td className="px-4 py-3">
                            <div className="flex items-center gap-2.5">
                              <UserAvatar src={u.profileImage} name={u.fullName} size="sm" />
                              <div className="min-w-0">
                                <p className="font-semibold text-white">{u.fullName}</p>
                                {u.phone && <p className="font-mono text-[11px] text-white/60">{u.phone}</p>}
                              </div>
                            </div>
                          </td>
                          <td className="px-4 py-3 text-white/80">
                            <p>{ROLE_LABELS[u.role] || u.role}</p>
                            {((u.role === 'dept_head' || u.role === 'dept_member') && userPerms.length > 0) ||
                            (!isAdminStaff(u.role) && u.member_admin_attendance_access) ? (
                              <div className="mt-1 flex flex-wrap gap-1">
                                {!isAdminStaff(u.role) && u.member_admin_attendance_access && (
                                  <span className="rounded-md border border-amber-300/45 bg-amber-400/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-100">
                                    አባላት አቴንዳንስ
                                  </span>
                                )}
                                {(u.role === 'dept_head' || u.role === 'dept_member') &&
                                  userPerms.map((p) => (
                                    <span
                                      key={p}
                                      className="rounded-md border border-amber-300/30 bg-amber-400/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-100"
                                    >
                                      {getDelegatedPermissionShortLabel(p)}
                                    </span>
                                  ))}
                              </div>
                            ) : null}
                          </td>
                          <td className="px-4 py-3">
                            <span className="text-amber-200">
                              {u.role === 'student' || isTeacherRole(u.role)
                                ? getGradeLabel(u.assignedGrade || (getEffectiveClassId(u) ? Number(getEffectiveClassId(u)) : null))
                                : isAdminStaff(u.role)
                                ? 'ሁሉም ክፍሎች (All)'
                                : u.department
                                ? getDepartmentLabel(u.department, departments)
                                : 'ዋና አስተዳደር'}
                            </span>
                            {isTeacherRole(u.role) && (
                              <p className="mt-0.5 text-[11px] text-sky-200">
                                {getRbacDepartmentLabel(normalizeRbacDepartment(u.department, u.role))}
                              </p>
                            )}
                            {isTeacherRole(u.role) && u.subject && (
                              <p className="mt-0.5 text-[11px] text-emerald-200">ትምህርት፡ {u.subject}</p>
                            )}
                          </td>
                          <td className="px-4 py-3 text-white/70">
                            {u.age ? <span className="font-mono tabular-nums">{u.age} ዓመት</span> : '—'}
                            {u.educationLevel ? ` · ${u.educationLevel}` : ''}
                          </td>
                          <td className="px-4 py-3">
                            <p className="font-mono text-white/90">{u.username}</p>
                            {u.email && <p className="font-mono text-[11px] text-white/60">{u.email}</p>}
                          </td>
                          <td className="px-4 py-3">
                            <span
                              className={`text-[11px] font-semibold ${
                                st === 'ACTIVE'
                                  ? 'text-emerald-300'
                                  : st === 'PENDING'
                                  ? 'text-amber-300'
                                  : 'text-rose-300'
                              }`}
                            >
                              {STATUS_LABELS[st]}
                            </span>
                            {u.lastSeenAt && (() => {
                              const seen = formatLastSeenLabel(u.lastSeenAt, systemSettings?.ethiopian_calendar !== false);
                              return (
                                <p
                                  className={`mt-0.5 text-[10px] tabular-nums ${
                                    seen.isOnline ? 'text-emerald-200' : 'text-white/60'
                                  }`}
                                >
                                  {seen.isOnline ? seen.label : `የመጨረሻ ጉብኝት፡ ${seen.label}`}
                                </p>
                              );
                            })()}
                          </td>
                          {showActionsCol && (
                            <td className="px-4 py-3 text-right">
                              <div className="inline-flex items-center justify-end gap-1.5">
                                {isAdmin && (
                                  <button
                                    type="button"
                                    onClick={() => openAccessModal(u)}
                                    className="inline-flex items-center gap-1 rounded-lg border border-sky-300/35 bg-sky-400/15 px-2.5 py-1 text-[11px] font-semibold text-sky-100 hover:bg-sky-400/25 whitespace-nowrap shrink-0"
                                  >
                                    <Shield className="h-3 w-3" />
                                    <span>መዳረሻ</span>
                                  </button>
                                )}
                                {canManagePermsFor(u) && (
                                  <button
                                    type="button"
                                    onClick={() => openPermissionsModal(u)}
                                    className="inline-flex items-center gap-1 rounded-lg border border-amber-300/35 bg-amber-400/15 px-2.5 py-1 text-[11px] font-semibold text-amber-100 hover:bg-amber-400/25 whitespace-nowrap shrink-0"
                                  >
                                    <Shield className="h-3 w-3" />
                                    <span>ፈቃዶች</span>
                                  </button>
                                )}
                                {canEditUserRow(u) && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingUser({ ...u });
                                      setEditPassword('');
                                      setShowCreateDeptInEdit(false);
                                    }}
                                    className="inline-flex items-center gap-1 rounded-lg border border-white/20 bg-white/10 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-white/20 whitespace-nowrap shrink-0"
                                  >
                                    <Edit3 className="h-3 w-3" />
                                    <span>አስተካክል</span>
                                  </button>
                                )}
                                {isLeadership && u.id !== currentUser.id && (
                                  <button
                                    type="button"
                                    onClick={() => handleDeleteUser(u.id)}
                                    className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-red-400/30 bg-red-500/15 text-red-200 hover:bg-red-500/30"
                                    aria-label="ሰርዝ"
                                  >
                                    <Trash2 className="h-3 w-3" />
                                  </button>
                                )}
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

      {/* TAB 2: REGISTRATION VETTING QUEUE */}
      {subTab === 'registrations' && (
        <div className="glass-card overflow-hidden rounded-2xl">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/15 px-5 py-4">
            <div>
              <h3 className="text-sm font-bold text-white">የአዲስ ተማሪዎች ምዝገባ ማረጋገጫ ሰንጠረዥ</h3>
              <p className="mt-0.5 text-xs text-white/65">
                ተማሪው እስከ አያት ስሙ መሟላቱን፣ የክፍል ምደባውንና ኢሜይሉን አረጋግጠው ያጽድቁ ወይም ለሚመለከተው መዝጋቢ ይመድቡ።
              </p>
            </div>
            <div className="flex items-center gap-2 rounded-xl border border-amber-400/25 bg-white/[0.05] px-3 py-2">
              <Link2 className="h-3.5 w-3.5 shrink-0 text-amber-300" />
              <span className="hidden max-w-[210px] truncate font-mono text-[11px] text-white/80 sm:inline" title={studentRegUrl}>
                {studentRegUrl}
              </span>
              <button
                type="button"
                onClick={async () => {
                  const ok = await copyTextToClipboard(studentRegUrl);
                  if (ok) {
                    setCopiedRegLink(true);
                    setStatusMsg(`የአዲስ ተማሪ መመዝገቢያ ሊንክ ተቀድቷል፡ ${studentRegUrl}`);
                    window.setTimeout(() => setCopiedRegLink(false), 2400);
                  }
                }}
                className="glass-btn-secondary px-2.5 py-1 text-[11px] whitespace-nowrap"
              >
                {copiedRegLink ? <Check className="h-3.5 w-3.5 text-emerald-300" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copiedRegLink ? 'ተቀድቷል' : 'የምዝገባ ሊንክ ቅዳ'}</span>
              </button>
            </div>
          </div>
          {registrations.length === 0 ? (
            <div className="p-8 text-center text-xs text-white/65">ምንም የምዝገባ ጥያቄ የለም።</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-white/15 bg-white/5 text-white/75">
                  <tr>
                    <th className="px-4 py-3 font-semibold">ተማሪ (እስከ አያት)</th>
                    <th className="px-4 py-3 font-semibold">ዕድሜ / ክፍል</th>
                    <th className="px-4 py-3 font-semibold">ኢሜይል / ስልክ</th>
                    <th className="px-4 py-3 font-semibold">የተመደበ መዝጋቢ</th>
                    <th className="px-4 py-3 font-semibold">ሁኔታ</th>
                    <th className="px-4 py-3 font-semibold text-right">ድርጊት</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/10">
                  {registrations.map((r) => {
                    const hasFullName3 = validateFullNameToGrandfather(r.fullName);
                    return (
                      <tr key={r.id} className="hover:bg-white/[0.04]">
                        <td className="px-4 py-3">
                          <p className="font-semibold text-white">{r.fullName}</p>
                          <p className="text-[11px] text-white/60">
                            @{r.username} · {hasFullName3 ? '3 ስሞች ተሟልተዋል' : 'ስም እስከ አያት አልተሟላም'}
                          </p>
                        </td>
                        <td className="px-4 py-3">
                          <span className="font-mono text-white/85 tabular-nums">{r.age} ዓመት</span>
                          <span className="mx-1.5 text-white/40">·</span>
                          <span className="text-amber-200">{getGradeLabel(r.calculatedGrade)}</span>
                        </td>
                        <td className="px-4 py-3 font-mono text-[11px] text-white/80">
                          <p>{r.email}</p>
                          {r.phone && <p className="text-white/60">{r.phone}</p>}
                        </td>
                        <td className="px-4 py-3">
                          {(canManageAccounts || isMemberAdminHead) && r.status === 'PENDING' ? (
                            <select
                              value={r.assignedRegistrarId || ''}
                              onChange={(e) =>
                                handleAssignRegistrar(r.id, e.target.value ? Number(e.target.value) : null)
                              }
                              className="glass-input px-2.5 py-1 text-[11px]"
                            >
                              <option value="" className="bg-slate-900 text-white">-- መዝጋቢ ምረጥ --</option>
                              {registrarCandidates.map((cand) => (
                                <option key={cand.id} value={cand.id} className="bg-slate-900 text-white">
                                  {cand.fullName} ({ROLE_LABELS[cand.role] || cand.role})
                                </option>
                              ))}
                            </select>
                          ) : (
                            <span className="text-white/80">{r.assignedRegistrarName || '—'}</span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <span
                            className={`text-[11px] font-semibold ${
                              r.status === 'APPROVED'
                                ? 'text-emerald-300'
                                : r.status === 'REJECTED'
                                ? 'text-rose-300'
                                : 'text-amber-300'
                            }`}
                          >
                            {r.status === 'PENDING' ? 'በመጠባበቅ ላይ' : r.status === 'APPROVED' ? 'ጸድቋል' : 'ተሰርዟል'}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-right">
                          {r.status === 'PENDING' ? (
                            <button
                              type="button"
                              onClick={() => {
                                setReviewingReg(r);
                                setReviewGrade(r.calculatedGrade || 1);
                                setReviewVerifiedFull(validateFullNameToGrandfather(r.fullName));
                                setReviewVerifiedGrade(true);
                                setReviewVerifiedEmail(Boolean(r.email));
                                setReviewNotes(r.notes || '');
                              }}
                              className="glass-btn-primary px-3 py-1.5 text-[11px]"
                            >
                              <ClipboardCheck className="h-3.5 w-3.5" />
                              <span>መርምር / አጽድቅ</span>
                            </button>
                          ) : (
                            <span className="font-mono text-[11px] text-white/65 tabular-nums">
                              {formatEthiopianNumeric(r.updatedAt)}
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: TEACHER ASSIGNMENTS & STUDENT TRANSFERS */}
      {subTab === 'academic' && (canManageAccounts || isMemberAdminHead) && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          {/* Teacher Assignments Card */}
          <div className="glass-card rounded-2xl p-5 space-y-4">
            <div className="flex items-center gap-2 border-b border-white/15 pb-3">
              <GraduationCap className="h-4 w-4 text-amber-300" />
              <h3 className="text-sm font-bold text-white">የመምህራን የክፍልና የትምህርት ምደባ</h3>
            </div>

            {canManageAccounts && (
              <form onSubmit={handleCreateTeacherAssignment} className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <select
                  required
                  value={assignTeacherId}
                  onChange={(e) => setAssignTeacherId(e.target.value)}
                  className="glass-input px-3 py-2 text-xs sm:col-span-2"
                >
                  <option value="" className="bg-slate-900 text-white">-- መምህር ይምረጡ --</option>
                  {teacherList.map((t) => (
                    <option key={t.id} value={t.id} className="bg-slate-900 text-white">
                      {t.fullName} ({getGradeLabel(t.assignedGrade)})
                    </option>
                  ))}
                </select>
                <select
                  value={assignGrade}
                  onChange={(e) => setAssignGrade(e.target.value)}
                  className="glass-input px-3 py-2 text-xs"
                >
                  {GRADES.map((g) => (
                    <option key={g} value={g} className="bg-slate-900 text-white">
                      {getGradeLabel(g)}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  required
                  value={assignSubject}
                  onChange={(e) => setAssignSubject(e.target.value)}
                  placeholder="የትምህርት ዓይነት (ለምሳሌ፡ ግዕዝ)"
                  className="glass-input px-3 py-2 text-xs"
                />
                <input
                  type="text"
                  value={assignTerm}
                  onChange={(e) => setAssignTerm(e.target.value)}
                  placeholder="ዓመተ ምሕረት (2018 ዓ.ም)"
                  className="glass-input px-3 py-2 text-xs"
                />
                <button type="submit" className="glass-btn-primary">
                  <Plus className="h-3.5 w-3.5" />
                  <span>መምህሩን መድብ</span>
                </button>
              </form>
            )}

            <div className="divide-y divide-white/10 max-h-80 overflow-y-auto">
              {assignments.length === 0 ? (
                <p className="py-4 text-center text-xs text-white/60">ምንም የምደባ መዝገብ የለም።</p>
              ) : (
                assignments.map((a) => (
                  <div key={a.id} className="flex items-center justify-between gap-3 py-2.5 text-xs">
                    <div>
                      <p className="font-semibold text-white">{a.teacherName || `#${a.teacherId}`}</p>
                      <p className="text-white/70">
                        {getGradeLabel(a.grade)} · {a.subject} · {a.term}
                      </p>
                    </div>
                    {canManageAccounts && (
                      <button
                        type="button"
                        onClick={() => handleDeleteTeacherAssignment(a.id)}
                        className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-red-400/30 bg-red-500/15 text-red-200 hover:bg-red-500/30"
                        aria-label="ሰርዝ"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Student Transfers Card */}
          <div className="glass-card rounded-2xl p-5 space-y-4">
            <div className="flex items-center gap-2 border-b border-white/15 pb-3">
              <ArrowRightLeft className="h-4 w-4 text-sky-300" />
              <h3 className="text-sm font-bold text-white">የተማሪዎች የክፍል ዝውውር መዝገብ</h3>
            </div>

            <form onSubmit={handleCreateTransfer} className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <select
                required
                value={transferStudentId}
                onChange={(e) => setTransferStudentId(e.target.value)}
                className="glass-input px-3 py-2 text-xs sm:col-span-2"
              >
                <option value="" className="bg-slate-900 text-white">-- ተማሪ ይምረጡ --</option>
                {studentList.map((s) => (
                  <option key={s.id} value={s.id} className="bg-slate-900 text-white">
                    {s.fullName} (አሁን፡ {getGradeLabel(s.assignedGrade)})
                  </option>
                ))}
              </select>
              <select
                value={transferToGrade}
                onChange={(e) => setTransferToGrade(e.target.value)}
                className="glass-input px-3 py-2 text-xs"
              >
                {GRADES.map((g) => (
                  <option key={g} value={g} className="bg-slate-900 text-white">
                    ወደ {getGradeLabel(g)}
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={transferReason}
                onChange={(e) => setTransferReason(e.target.value)}
                placeholder="የዝውውር ምክንያት..."
                className="glass-input px-3 py-2 text-xs"
              />
              <button type="submit" className="glass-btn-primary sm:col-span-2">
                <ArrowRightLeft className="h-3.5 w-3.5" />
                <span>ተማሪውን አዛውር</span>
              </button>
            </form>

            <div className="divide-y divide-white/10 max-h-80 overflow-y-auto">
              {transfers.length === 0 ? (
                <p className="py-4 text-center text-xs text-white/60">ምንም የዝውውር ታሪክ የለም።</p>
              ) : (
                transfers.map((t) => (
                  <div key={t.id} className="py-2.5 text-xs">
                    <p className="font-semibold text-white">
                      {t.studentName || `#${t.studentId}`}: {t.fromGrade}ኛ → {t.toGrade}ኛ ክፍል
                    </p>
                    <p className="text-white/65">
                      {t.reason} · አዛዋሪ፡ {t.transferredByName || '—'} ·{' '}
                      <span className="font-mono tabular-nums">{formatEthiopianNumeric(t.createdAt)}</span>
                    </p>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Edit User Modal */}
      {editingUser && canEditUserRow(editingUser) && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={handleSaveEdit}
            className="glass-window max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-2xl p-6 space-y-4"
          >
            <div className="flex items-center justify-between border-b border-white/15 pb-3">
              <div>
                <h3 className="text-base font-bold text-white">መለያ እና የክፍል ምደባ ማስተካከያ</h3>
                <p className="text-xs text-white/70">
                  ስም፣ ኢሜይል፣ ሁኔታ፣ የይለፍ ቃል፣ የስራ ክፍል ወይም የተማሪ ክፍልን በቀጥታ ይቀይሩ
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditingUser(null)}
                className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-white/20 bg-white/10 text-white hover:bg-white/20"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-3 rounded-xl border border-white/15 bg-white/5 p-3">
              <UserAvatar src={editingUser.profileImage} name={editingUser.fullName} size="lg" />
              <div className="flex-1 min-w-0">
                <p className="text-xs font-semibold text-white">የመገለጫ ፎቶ (Profile Image)</p>
                <p className="text-[11px] text-white/60">ያለምንም መጭመቅ በዋናው ከፍተኛ ጥራት (Ultra Quality) ይቀመጣል</p>
              </div>
              <div className="flex items-center gap-2">
                <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-white/20 bg-white/10 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-white/20">
                  <Camera className="h-3.5 w-3.5" />
                  <span>{editingUser.profileImage ? 'ፎቶ ቀይር' : 'ፎቶ ጨምር'}</span>
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    className="hidden"
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (!f) return;
                      try {
                        const dataUrl = await compressProfileImage(f, 160);
                        setEditingUser({ ...editingUser, profileImage: dataUrl });
                      } catch (err: any) {
                        setErrorMsg(err?.message || 'ምስል መጫን አልተቻለም።');
                      }
                    }}
                  />
                </label>
                {editingUser.profileImage && (
                  <button
                    type="button"
                    onClick={() => setEditingUser({ ...editingUser, profileImage: null })}
                    className="rounded-xl border border-rose-400/35 bg-rose-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-rose-100 hover:bg-rose-500/25"
                  >
                    አስወግድ
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label className="block text-xs font-semibold text-white/80">ሙሉ ስም</label>
                <input
                  type="text"
                  required
                  value={editingUser.fullName}
                  onChange={(e) => setEditingUser({ ...editingUser, fullName: e.target.value })}
                  className="glass-input mt-1 w-full px-3 py-2 text-xs"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-white/80">የመግቢያ ስም (Username)</label>
                <input
                  type="text"
                  required
                  value={editingUser.username}
                  onChange={(e) => setEditingUser({ ...editingUser, username: e.target.value })}
                  className="glass-input mt-1 w-full px-3 py-2 font-mono text-xs"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-white/80">ኢሜይል</label>
                <input
                  type="email"
                  value={editingUser.email || ''}
                  onChange={(e) => setEditingUser({ ...editingUser, email: e.target.value })}
                  className="glass-input mt-1 w-full px-3 py-2 font-mono text-xs"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-white/80">አዲስ የይለፍ ቃል (አማራጭ)</label>
                <input
                  type="text"
                  value={editPassword}
                  onChange={(e) => setEditPassword(e.target.value)}
                  placeholder="ሳይቀይሩ ለመተው ባዶ ይተዉት"
                  className="glass-input mt-1 w-full px-3 py-2 font-mono text-xs"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-white/80">የመለያ ሁኔታ (Status)</label>
                <select
                  value={editingUser.status || 'ACTIVE'}
                  onChange={(e) => setEditingUser({ ...editingUser, status: e.target.value as UserStatus })}
                  className="glass-input mt-1 w-full px-3 py-2 text-xs"
                >
                  <option value="ACTIVE" className="bg-slate-900 text-white">ንቁ (ACTIVE)</option>
                  <option value="PENDING" className="bg-slate-900 text-white">በመጠባበቅ ላይ (PENDING)</option>
                  <option value="DISABLED" className="bg-slate-900 text-white">ታግዷል (DISABLED)</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-white/80">የስራ ድርሻ (Role)</label>
                <select
                  value={editingUser.role}
                  onChange={(e) => {
                    const nextRole = e.target.value as UserRole;
                    const nextDept = isAdminStaff(nextRole)
                      ? 'all'
                      : nextRole === 'timihirt_teacher'
                      ? 'timihirt'
                      : nextRole === 'mezmur_teacher'
                      ? 'mezmur'
                      : editingUser.department;
                    setEditingUser({ ...editingUser, role: nextRole, department: nextDept as any });
                  }}
                  className="glass-input mt-1 w-full px-3 py-2 text-xs"
                >
                  <option value="student" className="bg-slate-900 text-white">ተማሪ</option>
                  <option value="timihirt_teacher" className="bg-slate-900 text-white">የትምህርት ክፍል መምህር (Timihirt)</option>
                  <option value="mezmur_teacher" className="bg-slate-900 text-white">የመዝሙር ክፍል መምህር (Mezmur)</option>
                  <option value="teacher" className="bg-slate-900 text-white">መምህር (Legacy)</option>
                  <option value="accountant" className="bg-slate-900 text-white">ሂሳብ ሹም (Accountant)</option>
                  {isAdmin && (
                    <option value="dept_head" className="bg-slate-900 text-white">የክፍል ሀላፊ (ተመዳቢ)</option>
                  )}
                  <option value="dept_member" className="bg-slate-900 text-white">የክፍል አባል</option>
                  {isAdmin && (
                    <>
                      <option value="admin" className="bg-slate-900 text-white">አስተዳዳሪ (Admin)</option>
                      <option value="secretary" className="bg-slate-900 text-white">ጸሐፊ (Secretary)</option>
                      <option value="deputy" className="bg-slate-900 text-white">ምክትል ሀላፊ (Deputy)</option>
                    </>
                  )}
                  {isHead && (
                    <option value="head" className="bg-slate-900 text-white">የሰንበት ትምህርት ቤት ዋና ሀላፊ</option>
                  )}
                </select>
              </div>

              {editingUser.role === 'teacher' && (
                <div>
                  <label className="block text-xs font-semibold text-white/80">የመምህር ክፍል (Department)</label>
                  <select
                    value={normalizeRbacDepartment(editingUser.department, 'teacher') === 'mezmur' ? 'mezmur' : 'timihirt'}
                    onChange={(e) => setEditingUser({ ...editingUser, department: e.target.value as any })}
                    className="glass-input mt-1 w-full px-3 py-2 text-xs"
                  >
                    <option value="timihirt" className="bg-slate-900 text-white">ትምህርት ክፍል (Timihirt)</option>
                    <option value="mezmur" className="bg-slate-900 text-white">መዝሙር ክፍል (Mezmur)</option>
                  </select>
                </div>
              )}

              {(editingUser.role === 'student' || isTeacherRole(editingUser.role)) && (
                <div>
                  <label className="block text-xs font-semibold text-white/80">የተመደበበት ክፍል (1ኛ - 12ኛ)</label>
                  <select
                    value={editingUser.assignedGrade || Number(getEffectiveClassId(editingUser)) || 1}
                    onChange={(e) =>
                      setEditingUser({
                        ...editingUser,
                        assignedGrade: Number(e.target.value),
                        assigned_class_id: String(e.target.value),
                      })
                    }
                    className="glass-input mt-1 w-full px-3 py-2 text-xs"
                  >
                    {GRADES.map((g) => (
                      <option key={g} value={g} className="bg-slate-900 text-white">
                        {getGradeLabel(g)}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {isTeacherRole(editingUser.role) && (
                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-white/80">የሚያስተምሩት ትምህርት (Subject)</label>
                  <input
                    type="text"
                    value={editingUser.subject || ''}
                    onChange={(e) => setEditingUser({ ...editingUser, subject: e.target.value })}
                    className="glass-input mt-1 w-full px-3 py-2 text-xs"
                  />
                </div>
              )}

              {(editingUser.role === 'dept_head' || editingUser.role === 'dept_member') && (
                <div className="sm:col-span-2 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <label className="block text-xs font-semibold text-white/80">የስራ ክፍል</label>
                    <button
                      type="button"
                      onClick={() => setShowCreateDeptInEdit((v) => !v)}
                      className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-300 hover:text-amber-200"
                    >
                      <FolderPlus className="h-3.5 w-3.5" />
                      <span>{showCreateDeptInEdit ? 'ዝጋ' : '+ አዲስ የስራ ክፍል ፍጠር'}</span>
                    </button>
                  </div>
                  <select
                    value={editingUser.department || 'education'}
                    onChange={(e) =>
                      setEditingUser({ ...editingUser, department: e.target.value as DepartmentId })
                    }
                    className="glass-input w-full px-3 py-2 text-xs"
                  >
                    {departments.map((d) => (
                      <option key={d.id} value={d.id} className="bg-slate-900 text-white">
                        {d.label}
                      </option>
                    ))}
                  </select>
                  {showCreateDeptInEdit && (
                    <div className="rounded-xl border border-amber-300/30 bg-white/[0.06] p-3 space-y-2">
                      <input
                        type="text"
                        value={editCustomDeptLabel}
                        onChange={(e) => setEditCustomDeptLabel(e.target.value)}
                        placeholder="የአዲሱ ክፍል ስም..."
                        className="glass-input w-full px-3 py-1.5 text-xs"
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label className="inline-flex items-center gap-2 text-[11px] text-white/80 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={editCustomDeptAllowsMedia}
                            onChange={(e) => setEditCustomDeptAllowsMedia(e.target.checked)}
                            className="h-3.5 w-3.5 rounded accent-amber-400"
                          />
                          <span>ኦዲዮ እና ቪዲዮ ይፈቀድለት</span>
                        </label>
                        <button
                          type="button"
                          disabled={creatingDept}
                          onClick={() => handleCreateNewDepartment('edit')}
                          className="glass-btn-primary px-3 py-1.5"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          <span>{creatingDept ? 'በመፍጠር ላይ...' : 'ክፍሉን ፍጠር'}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold text-white/80">የትምህርት ደረጃ</label>
                <input
                  type="text"
                  value={editingUser.educationLevel || ''}
                  onChange={(e) => setEditingUser({ ...editingUser, educationLevel: e.target.value })}
                  className="glass-input mt-1 w-full px-3 py-2 text-xs"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-white/80">ስልክ ቁጥር</label>
                <input
                  type="text"
                  value={editingUser.phone || ''}
                  onChange={(e) => setEditingUser({ ...editingUser, phone: e.target.value })}
                  className="glass-input mt-1 w-full px-3 py-2 font-mono text-xs"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-4">
              {isAdmin && (
                <label className="inline-flex items-center gap-2 text-xs text-amber-100 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={isAdminStaff(editingUser.role) ? true : Boolean(editingUser.member_admin_attendance_access)}
                    disabled={isAdminStaff(editingUser.role)}
                    onChange={(e) =>
                      setEditingUser({ ...editingUser, member_admin_attendance_access: e.target.checked })
                    }
                    className="h-3.5 w-3.5 rounded accent-amber-400"
                  />
                  <span>የአባላት አስተዳደር ክፍል አቴንዳንስ መዳረሻ</span>
                </label>
              )}
              <label className="inline-flex items-center gap-2 text-xs text-white/80 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(editingUser.mustChangePassword)}
                  onChange={(e) => setEditingUser({ ...editingUser, mustChangePassword: e.target.checked })}
                  className="h-3.5 w-3.5 rounded accent-amber-400"
                />
                <span>የይለፍ ቃል መቀየር ግዴታ (mustChangePassword)</span>
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setEditingUser(null)} className="glass-btn-secondary">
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

      {/* Registration Vetting Modal */}
      {reviewingReg && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
        >
          <form onSubmit={handleApproveRegistration} className="glass-window w-full max-w-lg rounded-2xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-white/15 pb-3">
              <div>
                <h3 className="text-base font-bold text-white">የተማሪ ምዝገባ ማረጋገጫ</h3>
                <p className="text-xs text-white/70">
                  {reviewingReg.fullName} (@{reviewingReg.username}) · {getDivisionLabel(reviewingReg.division)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReviewingReg(null)}
                className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-white/20 bg-white/10 text-white hover:bg-white/20"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div className="rounded-xl border border-white/15 bg-white/5 p-3 space-y-1">
                <p className="text-white/85">
                  ኢሜይል፡ <span className="font-mono text-amber-200">{reviewingReg.email}</span>
                </p>
                <p className="text-white/85">
                  ዕድሜ፡ <span className="font-mono tabular-nums">{reviewingReg.age} ዓመት</span> · የትምህርት ደረጃ፡{' '}
                  {reviewingReg.educationLevel || '—'}
                </p>
              </div>

              <div>
                <label className="block font-semibold text-white/80">የሚመደብበት ክፍል (1ኛ - 12ኛ)</label>
                <select
                  value={reviewGrade}
                  onChange={(e) => setReviewGrade(Number(e.target.value))}
                  className="glass-input mt-1 w-full px-3 py-2 text-xs"
                >
                  {GRADES.map((g) => (
                    <option key={g} value={g} className="bg-slate-900 text-white">
                      {getGradeLabel(g)}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-2">
                <label className="flex items-center gap-2 text-white/85 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={reviewVerifiedFull}
                    onChange={(e) => setReviewVerifiedFull(e.target.checked)}
                    className="h-3.5 w-3.5 rounded accent-amber-400"
                  />
                  <span>ሙሉ ስም እስከ አያት (3 ስሞች) ተረጋግጧል</span>
                </label>
                <label className="flex items-center gap-2 text-white/85 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={reviewVerifiedGrade}
                    onChange={(e) => setReviewVerifiedGrade(e.target.checked)}
                    className="h-3.5 w-3.5 rounded accent-amber-400"
                  />
                  <span>ዕድሜ እና የክፍል ምደባ ተረጋግጧል</span>
                </label>
                <label className="flex items-center gap-2 text-white/85 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={reviewVerifiedEmail}
                    onChange={(e) => setReviewVerifiedEmail(e.target.checked)}
                    className="h-3.5 w-3.5 rounded accent-amber-400"
                  />
                  <span>ኢሜይል አድራሻ ትክክለኛ መሆኑ ተረጋግጧል</span>
                </label>
              </div>

              <div>
                <label className="block font-semibold text-white/80">ማስታወሻ (አማራጭ)</label>
                <input
                  type="text"
                  value={reviewNotes}
                  onChange={(e) => setReviewNotes(e.target.value)}
                  placeholder="የምዝገባ ማስታወሻ..."
                  className="glass-input mt-1 w-full px-3 py-2 text-xs"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
              <button
                type="button"
                onClick={() => handleRejectRegistration(reviewingReg)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-rose-400/35 bg-rose-500/20 px-3.5 py-2 text-xs font-semibold text-rose-100 hover:bg-rose-500/35"
              >
                <XCircle className="h-3.5 w-3.5" />
                <span>ውድቅ አድርግ</span>
              </button>

              <div className="flex items-center gap-2">
                <button type="button" onClick={() => setReviewingReg(null)} className="glass-btn-secondary">
                  ተወው
                </button>
                <button type="submit" className="glass-btn-primary">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  <span>ምዝገባውን አጽድቅ</span>
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
      {/* Delegated Permissions Modal */}
      {permTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={handleSavePermissions}
            className="glass-window max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl p-6 space-y-4"
          >
            <div className="flex items-center justify-between border-b border-white/15 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-amber-400/20 text-amber-200">
                  <Shield className="h-4 w-4" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">የተወከሉ ፈቃዶች ማስተዳደሪያ</h3>
                  <p className="text-xs text-white/70">
                    {permTarget.fullName} · {ROLE_LABELS[permTarget.role] || permTarget.role}
                    {permTarget.department ? ` (${getDepartmentLabel(permTarget.department, departments)})` : ''}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPermTarget(null)}
                className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-white/20 bg-white/10 text-white hover:bg-white/20"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <p className="text-xs text-white/75 leading-relaxed">
              {isAdmin
                ? 'ለዚህ የክፍል ሀላፊ (ተመዳቢ) የሚሰጧቸውን የስርዓት ፈቃዶች ይምረጡ። ፈቃድ ሲያነሱ ለክፍሉ አባላት የተሰጠውም ተመሳሳይ ፈቃድ በራስ-ሰር ይነሳል።'
                : 'እርስዎ ከተሰጡዎት ፈቃዶች ውስጥ ብቻ ለዚህ የክፍል አባል ማጋራት ይችላሉ። የሌሉዎት ፈቃዶች ተቆልፈዋል።'}
            </p>

            <div className="space-y-2">
              {DELEGATED_PERMISSIONS.map((perm) => {
                const allowed = isAdmin || currentUserPerms.includes(perm.key);
                const checked = permDraft.includes(perm.key) && allowed;
                return (
                  <label
                    key={perm.key}
                    className={`flex items-start justify-between gap-3 rounded-xl border px-3.5 py-3 transition-colors ${
                      allowed
                        ? checked
                          ? 'border-amber-300/50 bg-amber-400/15 cursor-pointer'
                          : 'border-white/15 bg-white/5 cursor-pointer hover:bg-white/10'
                        : 'border-white/10 bg-white/[0.02] opacity-55 cursor-not-allowed'
                    }`}
                  >
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-white">{perm.label}</p>
                      <p className="mt-0.5 text-[11px] text-white/65">{perm.description}</p>
                      {!allowed && (
                        <p className="mt-1 text-[10px] text-amber-200/80">
                          ይህ ፈቃድ በአስተዳዳሪ ለእርስዎ አልተሰጠም
                        </p>
                      )}
                    </div>
                    <input
                      type="checkbox"
                      disabled={!allowed}
                      checked={checked}
                      onChange={() => togglePermInList(permDraft, perm.key, setPermDraft)}
                      className="mt-0.5 h-4 w-4 shrink-0 rounded accent-amber-400"
                    />
                  </label>
                );
              })}
            </div>

            <div className="flex justify-end gap-2 border-t border-white/15 pt-3">
              <button
                type="button"
                disabled={savingPerms}
                onClick={() => setPermTarget(null)}
                className="glass-btn-secondary"
              >
                ተወው
              </button>
              <button type="submit" disabled={savingPerms} className="glass-btn-primary">
                <Check className="h-3.5 w-3.5" />
                <span>{savingPerms ? 'በማስቀመጥ ላይ...' : 'ፈቃዶችን አስቀምጥ'}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Quick Data Access (RBAC) Modal */}
      {accessTarget && isAdmin && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={handleSaveAccess}
            className="glass-window w-full max-w-md rounded-2xl p-6 space-y-4"
          >
            <div className="flex items-center justify-between border-b border-white/15 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-sky-400/20 text-sky-200">
                  <Shield className="h-4 w-4" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">የመረጃ መዳረሻ ፈቃድ (RBAC)</h3>
                  <p className="text-xs text-white/70">{accessTarget.fullName}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setAccessTarget(null)}
                className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-white/20 bg-white/10 text-white hover:bg-white/20"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <label className="block font-semibold text-white/80">የስራ ድርሻ (Role)</label>
                <select
                  value={accessRole}
                  onChange={(e) => {
                    const r = e.target.value as UserRole;
                    setAccessRole(r);
                    if (isAdminStaff(r)) setAccessDept('all');
                    else if (r === 'timihirt_teacher') setAccessDept('timihirt');
                    else if (r === 'mezmur_teacher') setAccessDept('mezmur');
                  }}
                  className="glass-input mt-1 w-full px-3 py-2 text-xs"
                >
                  <option value="timihirt_teacher" className="bg-slate-900 text-white">የትምህርት ክፍል መምህር (timihirt_teacher)</option>
                  <option value="mezmur_teacher" className="bg-slate-900 text-white">የመዝሙር ክፍል መምህር (mezmur_teacher)</option>
                  <option value="teacher" className="bg-slate-900 text-white">መምህር (teacher)</option>
                  <option value="admin" className="bg-slate-900 text-white">አስተዳዳሪ (admin)</option>
                  <option value="student" className="bg-slate-900 text-white">ተማሪ (student)</option>
                  <option value="accountant" className="bg-slate-900 text-white">ሂሳብ ሹም (accountant)</option>
                  <option value="dept_head" className="bg-slate-900 text-white">የክፍል ሀላፊ (dept_head)</option>
                  <option value="dept_member" className="bg-slate-900 text-white">የክፍል አባል (dept_member)</option>
                  <option value="secretary" className="bg-slate-900 text-white">ጸሐፊ (secretary)</option>
                  <option value="deputy" className="bg-slate-900 text-white">ምክትል ሀላፊ (deputy)</option>
                  {isHead && <option value="head" className="bg-slate-900 text-white">ዋና ሀላፊ (head)</option>}
                </select>
              </div>

              <div>
                <label className="block font-semibold text-white/80">የመረጃ ክፍል (Department)</label>
                {isAdminStaff(accessRole) ? (
                  <div className="mt-1 rounded-xl border border-emerald-400/30 bg-emerald-500/10 px-3 py-2 text-emerald-100">
                    ሁሉም ክፍሎች (All — ሙሉ መዳረሻ)
                  </div>
                ) : accessRole === 'timihirt_teacher' ? (
                  <div className="mt-1 rounded-xl border border-sky-400/30 bg-sky-500/10 px-3 py-2 text-sky-100">
                    ትምህርት ክፍል (Timihirt — በራስ ክፍል ብቻ)
                  </div>
                ) : accessRole === 'mezmur_teacher' ? (
                  <div className="mt-1 rounded-xl border border-purple-400/30 bg-purple-500/10 px-3 py-2 text-purple-100">
                    መዝሙር ክፍል (Mezmur — በራስ ክፍል ብቻ)
                  </div>
                ) : accessRole === 'teacher' ? (
                  <select
                    value={accessDept === 'mezmur' ? 'mezmur' : 'timihirt'}
                    onChange={(e) => setAccessDept(e.target.value as RbacDepartment)}
                    className="glass-input mt-1 w-full px-3 py-2 text-xs"
                  >
                    <option value="timihirt" className="bg-slate-900 text-white">ትምህርት ክፍል (Timihirt)</option>
                    <option value="mezmur" className="bg-slate-900 text-white">መዝሙር ክፍል (Mezmur)</option>
                  </select>
                ) : (
                  <div className="mt-1 rounded-xl border border-white/15 bg-white/5 px-3 py-2 text-white/70">
                    {accessTarget.department ? getDepartmentLabel(accessTarget.department, departments) : '—'}
                  </div>
                )}
              </div>

              {(isTeacherRole(accessRole) || accessRole === 'student') && (
                <div>
                  <label className="block font-semibold text-white/80">የተመደበ ክፍል (Class)</label>
                  <select
                    value={accessClassId}
                    onChange={(e) => setAccessClassId(e.target.value)}
                    className="glass-input mt-1 w-full px-3 py-2 text-xs"
                  >
                    {GRADES.map((g) => (
                      <option key={g} value={String(g)} className="bg-slate-900 text-white">
                        {getGradeLabel(g)}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <label className="flex items-center justify-between gap-3 rounded-xl border border-amber-300/25 bg-amber-400/10 px-3.5 py-3 cursor-pointer">
                <div>
                  <p className="font-semibold text-amber-100">የአባላት አስተዳደር ክፍል አቴንዳንስ መዳረሻ</p>
                  <p className="mt-0.5 text-[11px] text-white/70">
                    ለአስተዳዳሪና ለተመረጠው ተጠቃሚ ብቻ — የራሱን የአባላት አስተዳደር አቴንዳንስ መመዝገብና ማየት
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={isAdminStaff(accessRole) ? true : accessMemberAdminAtt}
                  disabled={isAdminStaff(accessRole)}
                  onChange={(e) => setAccessMemberAdminAtt(e.target.checked)}
                  className="h-4 w-4 rounded accent-amber-400"
                />
              </label>

              <label className="flex items-center justify-between gap-3 rounded-xl border border-white/15 bg-white/5 px-3.5 py-3 cursor-pointer">
                <div>
                  <p className="font-semibold text-white">መዳረሻ ክፍት ይሁን (Active Access)</p>
                  <p className="mt-0.5 text-[11px] text-white/60">
                    ሲጠፋ ተጠቃሚው ወዲያውኑ ከሁሉም መሳሪያዎች ይወጣል
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={accessIsActive}
                  disabled={accessTarget.id === currentUser.id}
                  onChange={(e) => setAccessIsActive(e.target.checked)}
                  className="h-4 w-4 rounded accent-emerald-400"
                />
              </label>
            </div>

            <div className="flex justify-end gap-2 border-t border-white/15 pt-3">
              <button
                type="button"
                disabled={savingAccess}
                onClick={() => setAccessTarget(null)}
                className="glass-btn-secondary"
              >
                ተወው
              </button>
              <button type="submit" disabled={savingAccess} className="glass-btn-primary">
                <Check className="h-3.5 w-3.5" />
                <span>{savingAccess ? 'በማስቀመጥ ላይ...' : 'ፈቃድ አስቀምጥ'}</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
