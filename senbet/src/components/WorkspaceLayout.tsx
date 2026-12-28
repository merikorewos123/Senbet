import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Banknote,
  BookOpen,
  Briefcase,
  Camera,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  LogOut,
  Menu,
  MessageSquare,
  Search,
  User,
  Users,
  X,
} from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { apiFetch, fetchMessageInbox } from '../utils/api';
import { compressProfileImage } from '../utils/imageCompress';
import { isSaveDataMode } from '../utils/network';
import { UserAvatar } from './UserAvatar';
import { BackgroundUploadProvider } from '../contexts/BackgroundUploadContext';
import { BackgroundUploadTray } from './BackgroundUploadTray';
import {
  formatEthiopianDate,
  formatEthiopianDateTime,
  formatEthiopianNumeric,
  formatEthiopianTime,
  getDepartmentLabel,
  getGradeLabel,
  getRbacDepartmentLabel,
  hasDelegatedPermission,
  hasMemberAdminAttendanceAccess,
  isAdminStaff,
  isTeacherRole,
  normalizeRbacDepartment,
  ROLE_LABELS,
  syncDepartmentsRegistry,
} from '../utils/school';
import type { DepartmentRecord, SystemSettings, UserRecord } from '../types';
const AdminStatsView = React.lazy(() =>
  import('./views/AdminStatsView').then((m) => ({ default: m.AdminStatsView }))
);
const ResourcesView = React.lazy(() =>
  import('./views/ResourcesView').then((m) => ({ default: m.ResourcesView }))
);
const ExamsAttendanceView = React.lazy(() =>
  import('./views/ExamsAttendanceView').then((m) => ({ default: m.ExamsAttendanceView }))
);
const AccountsAdminView = React.lazy(() =>
  import('./views/AccountsAdminView').then((m) => ({ default: m.AccountsAdminView }))
);
const DepartmentsView = React.lazy(() =>
  import('./views/DepartmentsView').then((m) => ({ default: m.DepartmentsView }))
);
const MessagesView = React.lazy(() =>
  import('./views/MessagesView').then((m) => ({ default: m.MessagesView }))
);
const ProfileView = React.lazy(() =>
  import('./views/ProfileView').then((m) => ({ default: m.ProfileView }))
);
const FinanceView = React.lazy(() =>
  import('./views/FinanceView').then((m) => ({ default: m.FinanceView }))
);

export type WorkspaceTabId =
  | 'stats'
  | 'resources'
  | 'exams'
  | 'accounts'
  | 'departments'
  | 'messages'
  | 'profile'
  | 'finance';

interface NavItem {
  id: WorkspaceTabId;
  label: string;
  shortLabel: string;
  group: 'main' | 'workspace';
  icon: React.ComponentType<{ className?: string }>;
}

function getNavItems(user: UserRecord): NavItem[] {
  if (isAdminStaff(user.role)) {
    const items: NavItem[] = [
      { id: 'stats', label: 'ዳሽቦርድ (ስታቲስቲክስ)', shortLabel: 'ዳሽቦርድ', group: 'main', icon: BarChart3 },
    ];
    if (user.role === 'head' || user.role === 'deputy') {
      items.push({ id: 'finance', label: 'ሂሳብ (ፋይናንስ)', shortLabel: 'ሂሳብ', group: 'main', icon: Banknote });
    }
    items.push(
      { id: 'accounts', label: 'መለያዎች፣ ምዝገባና የክፍል ምደባ', shortLabel: 'መለያዎች', group: 'main', icon: Users },
      { id: 'exams', label: 'ውጤትና አቴንዳንስ', shortLabel: 'ውጤት', group: 'main', icon: ClipboardCheck },
      { id: 'resources', label: 'የትምህርት ግብአቶች', shortLabel: 'ግብአቶች', group: 'main', icon: BookOpen },
      { id: 'departments', label: 'የስራ ክፍሎች (ሪፖርት/ትዕዛዝ)', shortLabel: 'ክፍሎች', group: 'workspace', icon: Briefcase },
      { id: 'messages', label: 'መልእክት እና ትእዛዝ', shortLabel: 'መልእክት', group: 'workspace', icon: MessageSquare },
      { id: 'profile', label: 'የግል መገለጫ', shortLabel: 'መገለጫ', group: 'workspace', icon: User }
    );
    return items;
  }

  if (user.role === 'accountant') {
    const items: NavItem[] = [
      { id: 'finance', label: 'ሂሳብ (የገቢና ወጪ አስተዳደር)', shortLabel: 'ሂሳብ', group: 'main', icon: Banknote },
    ];
    if (hasMemberAdminAttendanceAccess(user)) {
      items.push({ id: 'exams', label: 'አባላት አስተዳደር አቴንዳንስ', shortLabel: 'አቴንዳንስ', group: 'main', icon: ClipboardCheck });
    }
    items.push(
      { id: 'messages', label: 'መልእክት እና ትእዛዝ', shortLabel: 'መልእክት', group: 'workspace', icon: MessageSquare },
      { id: 'profile', label: 'የግል መገለጫ', shortLabel: 'መገለጫ', group: 'workspace', icon: User }
    );
    return items;
  }

  if (isTeacherRole(user.role)) {
    return [
      { id: 'exams', label: 'ውጤትና አቴንዳንስ', shortLabel: 'ውጤት', group: 'main', icon: ClipboardCheck },
      { id: 'resources', label: 'የትምህርት ግብአቶች', shortLabel: 'ግብአቶች', group: 'main', icon: BookOpen },
      { id: 'accounts', label: 'የክፍሌ ተማሪዎች', shortLabel: 'ተማሪዎች', group: 'main', icon: Users },
      { id: 'messages', label: 'መልእክት እና ትእዛዝ', shortLabel: 'መልእክት', group: 'workspace', icon: MessageSquare },
      { id: 'profile', label: 'የግል መገለጫ', shortLabel: 'መገለጫ', group: 'workspace', icon: User },
    ];
  }

  if (user.role === 'student') {
    return [
      { id: 'resources', label: 'የትምህርት ግብአቶች', shortLabel: 'ግብአቶች', group: 'main', icon: BookOpen },
      { id: 'exams', label: 'ውጤቴ እና አቴንዳንስ', shortLabel: 'ውጤት', group: 'main', icon: ClipboardCheck },
      { id: 'messages', label: 'መልእክት እና ትእዛዝ', shortLabel: 'መልእክት', group: 'workspace', icon: MessageSquare },
      { id: 'profile', label: 'የግል መገለጫ', shortLabel: 'መገለጫ', group: 'workspace', icon: User },
    ];
  }

  const appendDelegatedNavItems = (items: NavItem[]) => {
    const existing = new Set(items.map((item) => item.id));
    const delegatedCatalog: NavItem[] = [
      { id: 'stats', label: 'ዳሽቦርድ (ስታቲስቲክስ)', shortLabel: 'ዳሽቦርድ', group: 'main', icon: BarChart3 },
      { id: 'finance', label: 'ሂሳብ (ፋይናንስ)', shortLabel: 'ሂሳብ', group: 'main', icon: Banknote },
      { id: 'accounts', label: 'መለያዎች፣ ምዝገባና የክፍል ምደባ', shortLabel: 'መለያዎች', group: 'main', icon: Users },
      { id: 'exams', label: 'ውጤትና አቴንዳንስ', shortLabel: 'ውጤት', group: 'main', icon: ClipboardCheck },
      { id: 'resources', label: 'የትምህርት ግብአቶች', shortLabel: 'ግብአቶች', group: 'main', icon: BookOpen },
    ];
    for (const candidate of delegatedCatalog) {
      if (hasDelegatedPermission(user, candidate.id as 'stats' | 'finance' | 'accounts' | 'exams' | 'resources') && !existing.has(candidate.id)) {
        items.push(candidate);
        existing.add(candidate.id);
      }
    }
    if (!existing.has('exams') && hasMemberAdminAttendanceAccess(user)) {
      items.push({
        id: 'exams',
        label: 'አባላት አስተዳደር አቴንዳንስ',
        shortLabel: 'አቴንዳንስ',
        group: 'main',
        icon: ClipboardCheck,
      });
      existing.add('exams');
    }
  };

  if (user.role === 'dept_head') {
    const items: NavItem[] = [
      { id: 'departments', label: 'ሪፖርት፣ ትዕዛዝና ግብአቶች', shortLabel: 'ክፍል', group: 'main', icon: Briefcase },
      {
        id: 'accounts',
        label:
          hasDelegatedPermission(user, 'accounts')
            ? 'መለያዎች፣ ምዝገባና የክፍል ምደባ'
            : user.department === 'member_admin'
            ? 'አባላትና Pending ምዝገባዎች'
            : 'የክፍሌ አባላት',
        shortLabel: 'አባላት',
        group: 'main',
        icon: Users,
      },
    ];
    appendDelegatedNavItems(items);
    items.push(
      { id: 'messages', label: 'መልእክት እና ትእዛዝ', shortLabel: 'መልእክት', group: 'workspace', icon: MessageSquare },
      { id: 'profile', label: 'የግል መገለጫ', shortLabel: 'መገለጫ', group: 'workspace', icon: User }
    );
    return items;
  }

  // dept_member
  const memberItems: NavItem[] = [
    { id: 'departments', label: 'ትዕዛዞችና ግብአቶች', shortLabel: 'ግብአቶች', group: 'main', icon: Briefcase },
  ];
  appendDelegatedNavItems(memberItems);
  memberItems.push(
    { id: 'messages', label: 'መልእክት እና ትእዛዝ', shortLabel: 'መልእክት', group: 'workspace', icon: MessageSquare },
    { id: 'profile', label: 'የግል መገለጫ', shortLabel: 'መገለጫ', group: 'workspace', icon: User }
  );
  return memberItems;
}

const EthiopianClock = React.memo(function EthiopianClock() {
  const [clockNow, setClockNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setClockNow(new Date()), 60000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <>
      {formatEthiopianDate(clockNow, true, 'weekday')} ({formatEthiopianNumeric(clockNow)}) · {formatEthiopianTime(clockNow, true)}
    </>
  );
});

interface WorkspaceLayoutProps {
  currentUser: UserRecord;
  systemSettings: SystemSettings;
  lastConnectionAt?: string | null;
  onSettingsUpdated: (settings: SystemSettings) => void;
  onUserUpdated: (user: UserRecord) => void;
  onLogout: () => void;
}

export function WorkspaceLayout({
  currentUser,
  systemSettings,
  lastConnectionAt,
  onSettingsUpdated,
  onUserUpdated,
  onLogout,
}: WorkspaceLayoutProps) {
  const shouldReduceMotion = useReducedMotion();
  const [saveData] = useState(() => isSaveDataMode());
  const navItems = getNavItems(currentUser);
  const [activeTab, setActiveTab] = useState<WorkspaceTabId>(navItems[0].id);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [desktopSidebarExpanded, setDesktopSidebarExpanded] = useState<boolean>(() => {
    try {
      const stored = localStorage.getItem('senbet_desktop_sidebar_expanded');
      return stored !== null ? stored === 'true' : true;
    } catch {
      return true;
    }
  });
  const [sidebarSearch, setSidebarSearch] = useState('');
  const [hoveredRailId, setHoveredRailId] = useState<WorkspaceTabId | null>(null);
  const [departments, setDepartments] = useState<DepartmentRecord[]>([]);
  const [unreadMessagesCount, setUnreadMessagesCount] = useState(0);
  const [uploadingQuickAvatar, setUploadingQuickAvatar] = useState(false);
  const [quickAvatarError, setQuickAvatarError] = useState('');
  const quickAvatarInputRef = useRef<HTMLInputElement | null>(null);

  async function handleQuickAvatarUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setQuickAvatarError('');
    setUploadingQuickAvatar(true);
    try {
      const dataUrl = await compressProfileImage(file, 160);
      const res = await apiFetch<{ user: UserRecord }>(`/api/users/${currentUser.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ profileImage: dataUrl }),
      });
      onUserUpdated(res.user);
    } catch (err: any) {
      setQuickAvatarError(err?.message || 'የመገለጫ ፎቶ መጫን አልተቻለም።');
    } finally {
      setUploadingQuickAvatar(false);
    }
  }

  useEffect(() => {
    try {
      localStorage.setItem('senbet_desktop_sidebar_expanded', String(desktopSidebarExpanded));
    } catch {
      // ignore quota or storage errors
    }
  }, [desktopSidebarExpanded]);

  useEffect(() => {
    if (!navItems.some((i) => i.id === activeTab)) {
      setActiveTab(navItems[0].id);
    }
  }, [currentUser.role, activeTab, navItems]);

  useEffect(() => {
    let active = true;
    async function loadUnread() {
      if (currentUser.status === 'PENDING' || !navItems.some((n) => n.id === 'messages')) return;
      try {
        const res = await fetchMessageInbox({ limit: 1, peek: true });
        if (active) setUnreadMessagesCount(Number(res.unreadCount || 0));
      } catch {
        // Ignore silent badge refresh failures
      }
    }
    loadUnread();
    const onMsgUpdated = () => loadUnread();
    window.addEventListener('senbet:messages-updated', onMsgUpdated);
    return () => {
      active = false;
      window.removeEventListener('senbet:messages-updated', onMsgUpdated);
    };
  }, [currentUser.id, currentUser.role, currentUser.status]);

  useEffect(() => {
    let active = true;
    async function loadDepartments() {
      try {
        const res = await apiFetch<{ departments: DepartmentRecord[] }>('/api/departments');
        if (!active) return;
        setDepartments(res.departments);
        syncDepartmentsRegistry(res.departments);
      } catch {
        // Fallback to built-in defaults if request fails
      }
    }
    loadDepartments();
    const onDeptUpdated = () => loadDepartments();
    window.addEventListener('senbet:departments-updated', onDeptUpdated);
    return () => {
      active = false;
      window.removeEventListener('senbet:departments-updated', onDeptUpdated);
    };
  }, []);

  const activeNav = navItems.find((n) => n.id === activeTab) || navItems[0];
  const hasMessagesTab = navItems.some((n) => n.id === 'messages');

  const roleScopeText = isTeacherRole(currentUser.role)
    ? `${getGradeLabel(currentUser.assignedGrade)} · ${getRbacDepartmentLabel(
        normalizeRbacDepartment(currentUser.department, currentUser.role)
      )}${currentUser.subject ? ` · ${currentUser.subject}` : ''}`
      : currentUser.role === 'student'
      ? getGradeLabel(currentUser.assignedGrade)
      : currentUser.department
      ? getDepartmentLabel(currentUser.department, departments.length ? departments : undefined)
      : 'ዋና የሰንበት ትምህርት ቤት አስተዳደር';

  const filteredNav = navItems.filter((item) => {
    if (!sidebarSearch.trim()) return true;
    const q = sidebarSearch.toLowerCase();
    return item.label.toLowerCase().includes(q) || item.shortLabel.toLowerCase().includes(q);
  });

  const mainNav = filteredNav.filter((i) => i.group === 'main');
  const workspaceNav = filteredNav.filter((i) => i.group === 'workspace');

  return (
    <BackgroundUploadProvider>
      <div className="relative flex min-h-screen flex-col bg-slate-950 text-white">
      {!saveData && (
        <img
          src="/assets/aistudio/94617647-c7f7-4bad-85d9-1b8f191cc73a_e7156adf.webp"
          alt=""
          aria-hidden="true"
          decoding="async"
          className="pointer-events-none fixed inset-0 h-full w-full object-cover object-[center_28%]"
        />
      )}

      {/* Mobile Glassy SideBar Drawer */}
      <AnimatePresence>
        {mobileMenuOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="fixed inset-0 z-50 flex md:hidden"
          >
            <div
              className="fixed inset-0 bg-slate-950/60 backdrop-blur-xs"
              onClick={() => setMobileMenuOpen(false)}
            />
            <motion.aside
              initial={shouldReduceMotion ? { opacity: 0 } : { x: -290, opacity: 0 }}
              animate={shouldReduceMotion ? { opacity: 1 } : { x: 0, opacity: 1 }}
              exit={shouldReduceMotion ? { opacity: 0 } : { x: -290, opacity: 0 }}
              transition={{ type: 'spring', stiffness: 360, damping: 32 }}
              className="relative z-10 m-3 flex w-[280px] flex-col rounded-[28px] border border-white/30 bg-slate-950/80 text-white backdrop-blur-2xl shadow-[0_24px_64px_rgba(0,0,0,0.58),inset_0_1px_1px_rgba(255,255,255,0.35)]"
            >
              <div className="flex items-center justify-between gap-2 border-b border-white/15 px-4 pt-4 pb-3.5">
                <div className="flex min-w-0 items-center gap-2.5">
                  <img
                    src="/assets/aistudio/IMG_20261214_001947_047_1__5dfcef0d.jpg"
                    alt="ደቂቀ መዊዕ"
                    loading="lazy"
                    decoding="async"
                    className="h-10 w-10 shrink-0 rounded-full object-cover ring-2 ring-amber-300/75 shadow-md"
                  />
                  <div className="min-w-0">
                    <p className="truncate text-xs font-bold text-white">ደቂቀ መዊዕ</p>
                    <p className="truncate text-[10px] text-amber-200/90">
                      {ROLE_LABELS[currentUser.role]}
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => setMobileMenuOpen(false)}
                  className="inline-flex min-h-[36px] min-w-[36px] h-9 w-9 shrink-0 items-center justify-center rounded-full border border-white/20 bg-white/10 text-white/80 transition-colors hover:bg-white/20 hover:text-white"
                  aria-label="ዝጋ"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              <div className="px-3 pt-3 pb-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-white/55" />
                  <input
                    type="search"
                    value={sidebarSearch}
                    onChange={(e) => setSidebarSearch(e.target.value)}
                    placeholder="ገጽ ፈልግ..."
                    className="w-full rounded-xl border border-white/20 bg-white/10 py-2 pr-3 pl-8 text-xs text-white placeholder:text-white/55 outline-none transition-colors focus:border-white/45 focus:bg-white/15"
                  />
                </div>
              </div>

              <nav className="flex-1 overflow-y-auto px-3 py-2 space-y-3">
                {mainNav.length > 0 && (
                  <div className="space-y-1">
                    <p className="px-2 pb-1 text-[10px] font-semibold tracking-wider text-white/50">
                      ዋና አገልግሎት
                    </p>
                    {mainNav.map((item) => {
                      const Icon = item.icon;
                      const active = activeTab === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => {
                            setActiveTab(item.id);
                            setMobileMenuOpen(false);
                          }}
                          className={`relative flex w-full items-center gap-3 rounded-2xl px-3 py-2.5 text-left text-xs font-semibold transition-colors ${
                            active ? 'text-white' : 'text-white/75 hover:bg-white/10 hover:text-white'
                          }`}
                        >
                          {active && (
                            <span className="absolute inset-0 rounded-2xl border border-white/40 bg-gradient-to-r from-white/30 via-white/20 to-white/10 shadow-[0_6px_20px_rgba(0,0,0,0.22),inset_0_1px_1px_rgba(255,255,255,0.45)]" />
                          )}
                          <Icon className="relative z-10 h-4 w-4 shrink-0" />
                          <span className="relative z-10 truncate">{item.label}</span>
                          {item.id === 'messages' && unreadMessagesCount > 0 && (
                            <span className="relative z-10 ml-auto flex h-4 min-w-[16px] items-center justify-center rounded-full bg-amber-400 px-1 font-mono text-[10px] font-bold text-zinc-950">
                              {unreadMessagesCount}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}

                {workspaceNav.length > 0 && (
                  <div className="space-y-1 border-t border-white/15 pt-2.5">
                    <p className="px-2 pb-1 text-[10px] font-semibold tracking-wider text-white/50">
                      ክፍልና መገለጫ
                    </p>
                    {workspaceNav.map((item) => {
                      const Icon = item.icon;
                      const active = activeTab === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => {
                            setActiveTab(item.id);
                            setMobileMenuOpen(false);
                          }}
                          className={`relative flex w-full items-center gap-3 rounded-2xl px-3 py-2.5 text-left text-xs font-semibold transition-colors ${
                            active ? 'text-white' : 'text-white/75 hover:bg-white/10 hover:text-white'
                          }`}
                        >
                          {active && (
                            <span className="absolute inset-0 rounded-2xl border border-white/40 bg-gradient-to-r from-white/30 via-white/20 to-white/10 shadow-[0_6px_20px_rgba(0,0,0,0.22),inset_0_1px_1px_rgba(255,255,255,0.45)]" />
                          )}
                          <Icon className="relative z-10 h-4 w-4 shrink-0" />
                          <span className="relative z-10 truncate">{item.label}</span>
                          {item.id === 'messages' && unreadMessagesCount > 0 && (
                            <span className="relative z-10 ml-auto flex h-4 min-w-[16px] items-center justify-center rounded-full bg-amber-400 px-1 font-mono text-[10px] font-bold text-zinc-950">
                              {unreadMessagesCount}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </nav>

              <div className="border-t border-white/15 p-3 space-y-2.5">
                <div className="flex items-center gap-2.5 rounded-2xl border border-white/15 bg-white/[0.06] p-2.5">
                  <UserAvatar src={currentUser.profileImage} name={currentUser.fullName} size="md" className="ring-2 ring-amber-300/50" />
                  <div className="min-w-0">
                    <p className="truncate text-xs font-bold text-white">{currentUser.fullName}</p>
                    <p className="truncate text-[10px] text-amber-200">{roleScopeText}</p>
                  </div>
                </div>
                <button type="button" onClick={onLogout} className="glass-btn-secondary w-full">
                  <LogOut className="h-3.5 w-3.5" />
                  <span>ውጣ (Sign Out)</span>
                </button>
              </div>
            </motion.aside>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Main Glassy Workspace Shell */}
      <div className="relative z-10 mx-auto flex w-full max-w-[1380px] flex-1 flex-col px-3 pt-4 pb-8 md:pb-24 sm:px-6 sm:pt-5">
        {/* Floating Top Glass Header Bar */}
        <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="glass-dock inline-flex h-10 items-center gap-2 rounded-full px-3 text-xs font-semibold text-white md:hidden"
              aria-label="ምናሌ ክፈት"
            >
              <Menu className="h-4 w-4 shrink-0" />
              <span className="truncate max-w-[90px]">{activeNav.shortLabel}</span>
            </button>

            <div className="glass-dock flex min-w-0 items-center gap-3 rounded-full py-1.5 pr-4 pl-2">
              <img
                src="/assets/aistudio/IMG_20261214_001947_047_1__5dfcef0d.jpg"
                alt="ደቂቀ መዊዕ ቅዱስ መርቆሬዎስ እና መጥምቀ መለኮት ቅዱስ ዮሐንስ"
                decoding="async"
                className="h-9 w-9 shrink-0 rounded-full object-cover ring-2 ring-amber-300/60"
              />
              <div className="min-w-0">
                <p className="truncate text-xs font-bold text-white sm:text-sm">
                  እንኳን ደህና መጡ፣ {currentUser.fullName}
                </p>
                <p className="truncate text-[11px] text-white/75 tabular-nums">
                  {ROLE_LABELS[currentUser.role]} · {roleScopeText} · <EthiopianClock />
                  {lastConnectionAt
                    ? ` · የመጨረሻ ግንኙነት፡ ${formatEthiopianDateTime(lastConnectionAt, systemSettings.ethiopian_calendar, { compact: true })}`
                    : ''}
                </p>
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {hasMessagesTab && (
              <motion.button
                type="button"
                whileHover={shouldReduceMotion ? undefined : { scale: 1.06 }}
                whileTap={shouldReduceMotion ? undefined : { scale: 0.94 }}
                onClick={() => setActiveTab('messages')}
                title="መልእክት እና ትእዛዝ"
                aria-label="መልእክት እና ትእዛዝ"
                className={`glass-dock relative inline-flex h-10 w-10 items-center justify-center rounded-full transition-colors ${
                  activeTab === 'messages' ? 'bg-white text-zinc-950' : 'text-white hover:bg-white/20'
                }`}
              >
                <MessageSquare className="h-4 w-4" />
                {unreadMessagesCount > 0 && (
                  <span className="absolute -top-1 -right-1 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-amber-400 px-1 font-mono text-[10px] font-bold text-zinc-950 shadow">
                    {unreadMessagesCount > 99 ? '99+' : unreadMessagesCount}
                  </span>
                )}
              </motion.button>
            )}

            <motion.button
              type="button"
              whileHover={shouldReduceMotion ? undefined : { scale: 1.06 }}
              whileTap={shouldReduceMotion ? undefined : { scale: 0.94 }}
              onClick={() => setActiveTab('profile')}
              title="የግል መገለጫ"
              aria-label="የግል መገለጫ"
              className={`glass-dock inline-flex h-10 w-10 items-center justify-center overflow-hidden rounded-full transition-colors ${
                activeTab === 'profile' ? 'ring-2 ring-amber-300' : 'hover:bg-white/20'
              }`}
            >
              {currentUser.profileImage ? (
                <UserAvatar src={currentUser.profileImage} name={currentUser.fullName} size="md" className="border-0" />
              ) : (
                <User className="h-4 w-4 text-white" />
              )}
            </motion.button>

            <motion.button
              type="button"
              whileHover={shouldReduceMotion ? undefined : { scale: 1.03 }}
              whileTap={shouldReduceMotion ? undefined : { scale: 0.96 }}
              onClick={onLogout}
              className="glass-dock inline-flex items-center gap-2 rounded-full px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-white/20 whitespace-nowrap shrink-0"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>ውጣ</span>
            </motion.button>
          </div>
        </header>

        {/* Central Glassmorphic Window */}
        <div className="glass-window relative flex flex-1 items-stretch gap-4 rounded-[28px] p-4 sm:gap-6 sm:p-6 md:p-7">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-10 top-0 h-px bg-gradient-to-r from-transparent via-white/40 to-transparent"
          />

          {/* Desktop Collapsible Glass Sidebar */}
          <motion.aside
            initial={false}
            animate={{ width: desktopSidebarExpanded ? 256 : 72 }}
            transition={{ type: 'spring', stiffness: 380, damping: 32 }}
            className="relative hidden md:flex flex-col shrink-0 rounded-3xl border border-white/25 bg-slate-950/60 p-3 text-white backdrop-blur-2xl shadow-[0_16px_48px_rgba(0,0,0,0.38),inset_0_1px_1px_rgba(255,255,255,0.25)]"
          >
            <button
              type="button"
              onClick={() => setDesktopSidebarExpanded((v) => !v)}
              className="absolute top-5 -right-3.5 z-30 flex h-7 w-7 items-center justify-center rounded-full border border-white/35 bg-white/90 text-zinc-900 shadow-md backdrop-blur-md transition-transform hover:scale-110"
              aria-label={desktopSidebarExpanded ? 'ጎን ምናሌ ሰብስብ' : 'ጎን ምናሌ ዘርጋ'}
            >
              {desktopSidebarExpanded ? (
                <ChevronLeft className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
            </button>

            <div className="flex flex-col gap-3 border-b border-white/15 pb-3">
              <div className={`flex items-center ${desktopSidebarExpanded ? 'justify-between gap-2 px-1' : 'justify-center'}`}>
                <div className="flex min-w-0 items-center gap-2.5">
                  <img
                    src="/assets/aistudio/IMG_20261214_001947_047_1__5dfcef0d.jpg"
                    alt="ደቂቀ መዊዕ"
                    loading="lazy"
                    decoding="async"
                    className="h-9 w-9 shrink-0 rounded-full object-cover ring-2 ring-amber-300/75 shadow-md"
                  />
                  {desktopSidebarExpanded && (
                    <div className="min-w-0">
                      <p className="truncate text-xs font-bold text-white">ደቂቀ መዊዕ</p>
                      <p className="truncate text-[10px] text-amber-200/90">
                        {ROLE_LABELS[currentUser.role]}
                      </p>
                    </div>
                  )}
                </div>
              </div>

              {desktopSidebarExpanded ? (
                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-white/55" />
                  <input
                    type="search"
                    value={sidebarSearch}
                    onChange={(e) => setSidebarSearch(e.target.value)}
                    placeholder="ገጽ ፈልግ..."
                    className="w-full rounded-xl border border-white/20 bg-white/10 py-1.5 pr-3 pl-8 text-xs text-white placeholder:text-white/55 outline-none transition-colors focus:border-white/45 focus:bg-white/15"
                  />
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setDesktopSidebarExpanded(true)}
                  title="ገጽ ፈልግ"
                  aria-label="ገጽ ፈልግ"
                  className="mx-auto flex h-9 w-9 items-center justify-center rounded-full border border-white/15 bg-white/10 text-white/80 transition-colors hover:bg-white/20 hover:text-white"
                >
                  <Search className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <nav className="flex-1 overflow-y-auto py-3 space-y-3">
              {mainNav.length > 0 && (
                <div className="space-y-1">
                  {desktopSidebarExpanded && (
                    <p className="px-2.5 pb-1 text-[10px] font-semibold tracking-wider text-white/50">
                      ዋና አገልግሎት
                    </p>
                  )}
                  {mainNav.map((item) => {
                    const Icon = item.icon;
                    const active = activeTab === item.id;
                    return (
                      <div key={item.id} className="relative flex justify-center">
                        <button
                          type="button"
                          onClick={() => setActiveTab(item.id)}
                          onMouseEnter={() => setHoveredRailId(item.id)}
                          onMouseLeave={() => setHoveredRailId(null)}
                          className={`relative flex items-center transition-all ${
                            desktopSidebarExpanded
                              ? 'w-full gap-3 rounded-2xl px-3 py-2.5 text-left text-xs font-semibold'
                              : 'h-10 w-10 justify-center rounded-full'
                          } ${active ? 'text-white shadow-sm' : 'text-white/75 hover:bg-white/10 hover:text-white'}`}
                          aria-label={item.label}
                        >
                          {active && (
                            <motion.span
                              layoutId={shouldReduceMotion ? undefined : 'desktopGlassySidebarPill'}
                              transition={{ type: 'spring', stiffness: 420, damping: 32 }}
                              className={`absolute inset-0 border border-white/40 bg-gradient-to-r from-white/30 via-white/20 to-white/10 shadow-[0_6px_20px_rgba(0,0,0,0.22),inset_0_1px_1px_rgba(255,255,255,0.45)] ${
                                desktopSidebarExpanded ? 'rounded-2xl' : 'rounded-full'
                              }`}
                            />
                          )}
                          <Icon className="relative z-10 h-4 w-4 shrink-0" />
                          {desktopSidebarExpanded && (
                            <span className="relative z-10 truncate">{item.label}</span>
                          )}
                          {item.id === 'messages' && unreadMessagesCount > 0 && (
                            <span
                              className={`relative z-10 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-amber-400 px-1 font-mono text-[10px] font-bold text-zinc-950 ${
                                desktopSidebarExpanded ? 'ml-auto' : 'absolute -top-1 -right-1'
                              }`}
                            >
                              {unreadMessagesCount}
                            </span>
                          )}
                        </button>

                        {!desktopSidebarExpanded && hoveredRailId === item.id && (
                          <span className="pointer-events-none absolute top-1/2 left-full z-40 ml-3 -translate-y-1/2 rounded-xl border border-white/30 bg-slate-950/85 px-3 py-1.5 text-xs font-semibold text-white shadow-xl backdrop-blur-xl whitespace-nowrap">
                            {item.shortLabel}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {workspaceNav.length > 0 && (
                <div className="space-y-1 border-t border-white/15 pt-2.5">
                  {desktopSidebarExpanded && (
                    <p className="px-2.5 pb-1 text-[10px] font-semibold tracking-wider text-white/50">
                      ክፍልና መገለጫ
                    </p>
                  )}
                  {workspaceNav.map((item) => {
                    const Icon = item.icon;
                    const active = activeTab === item.id;
                    return (
                      <div key={item.id} className="relative flex justify-center">
                        <button
                          type="button"
                          onClick={() => setActiveTab(item.id)}
                          onMouseEnter={() => setHoveredRailId(item.id)}
                          onMouseLeave={() => setHoveredRailId(null)}
                          className={`relative flex items-center transition-all ${
                            desktopSidebarExpanded
                              ? 'w-full gap-3 rounded-2xl px-3 py-2.5 text-left text-xs font-semibold'
                              : 'h-10 w-10 justify-center rounded-full'
                          } ${active ? 'text-white shadow-sm' : 'text-white/75 hover:bg-white/10 hover:text-white'}`}
                          aria-label={item.label}
                        >
                          {active && (
                            <motion.span
                              layoutId={shouldReduceMotion ? undefined : 'desktopGlassySidebarPill'}
                              transition={{ type: 'spring', stiffness: 420, damping: 32 }}
                              className={`absolute inset-0 border border-white/40 bg-gradient-to-r from-white/30 via-white/20 to-white/10 shadow-[0_6px_20px_rgba(0,0,0,0.22),inset_0_1px_1px_rgba(255,255,255,0.45)] ${
                                desktopSidebarExpanded ? 'rounded-2xl' : 'rounded-full'
                              }`}
                            />
                          )}
                          <Icon className="relative z-10 h-4 w-4 shrink-0" />
                          {desktopSidebarExpanded && (
                            <span className="relative z-10 truncate">{item.label}</span>
                          )}
                          {item.id === 'messages' && unreadMessagesCount > 0 && (
                            <span
                              className={`relative z-10 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-amber-400 px-1 font-mono text-[10px] font-bold text-zinc-950 ${
                                desktopSidebarExpanded ? 'ml-auto' : 'absolute -top-1 -right-1'
                              }`}
                            >
                              {unreadMessagesCount}
                            </span>
                          )}
                        </button>

                        {!desktopSidebarExpanded && hoveredRailId === item.id && (
                          <span className="pointer-events-none absolute top-1/2 left-full z-40 ml-3 -translate-y-1/2 rounded-xl border border-white/30 bg-slate-950/85 px-3 py-1.5 text-xs font-semibold text-white shadow-xl backdrop-blur-xl whitespace-nowrap">
                            {item.shortLabel}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {filteredNav.length === 0 && (
                <p className="px-2 py-4 text-center text-[11px] text-white/60">
                  ምንም ገጽ አልተገኘም
                </p>
              )}
            </nav>

            <div className="border-t border-white/15 pt-3">
              {desktopSidebarExpanded ? (
                <div className="space-y-2.5">
                  <div className="flex items-center gap-2.5 rounded-2xl border border-white/15 bg-white/[0.06] p-2.5">
                    <UserAvatar src={currentUser.profileImage} name={currentUser.fullName} size="md" className="ring-2 ring-amber-300/50" />
                    <div className="min-w-0">
                      <p className="truncate text-xs font-bold text-white">{currentUser.fullName}</p>
                      <p className="truncate text-[10px] text-amber-200">{roleScopeText}</p>
                    </div>
                  </div>
                  <button type="button" onClick={onLogout} className="glass-btn-secondary w-full">
                    <LogOut className="h-3.5 w-3.5" />
                    <span>ውጣ (Sign Out)</span>
                  </button>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setActiveTab('profile')}
                    title={currentUser.fullName}
                    className="rounded-full ring-2 ring-white/40"
                  >
                    <UserAvatar src={currentUser.profileImage} name={currentUser.fullName} size="md" className="border-0" />
                  </button>
                  <button
                    type="button"
                    onClick={onLogout}
                    title="ውጣ"
                    aria-label="ውጣ"
                    className="flex h-8 w-8 items-center justify-center rounded-full border border-white/20 bg-white/10 text-white/80 hover:bg-white/20 hover:text-white"
                  >
                    <LogOut className="h-3 w-3" />
                  </button>
                </div>
              )}
            </div>
          </motion.aside>

          {/* Animated Tab Viewport */}
          <main className="min-w-0 flex-1 flex flex-col">
            {currentUser.mustChangePassword && activeTab !== 'profile' && (
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-400/40 bg-amber-950/60 px-4 py-3 text-xs text-amber-100">
                <div className="flex items-center gap-2.5">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-amber-300" />
                  <span>
                    ለደህንነት ሲባል የመጀመሪያ የይለፍ ቃልዎን እንዲቀይሩ ተጠይቀዋል። እባክዎ ወደ የግል መገለጫ ሄደው ይቀይሩ።
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTab('profile')}
                  className="glass-btn-primary px-3 py-1.5 text-xs whitespace-nowrap"
                >
                  የይለፍ ቃል ቀይር
                </button>
              </div>
            )}

            {!currentUser.profileImage && (
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-sky-400/40 bg-sky-950/60 px-4 py-3 text-xs text-sky-100">
                <div className="flex items-center gap-3 min-w-0">
                  <UserAvatar name={currentUser.fullName} size="md" className="ring-2 ring-sky-300/60" />
                  <div className="min-w-0">
                    <p className="font-bold text-white">የመገለጫ ፎቶዎን ያክሉ (ለሁሉም ተጠቃሚዎች አስፈላጊ ነው)</p>
                    <p className="text-[11px] text-sky-100/80">
                      እባክዎ የመገለጫ ፎቶ ይጫኑ። ያለምንም መጭመቅ በዋናው ከፍተኛ ጥራት (Ultra Quality) ይቀመጣል።
                    </p>
                    {quickAvatarError && (
                      <p className="mt-1 text-[11px] font-semibold text-rose-200">{quickAvatarError}</p>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <input
                    ref={quickAvatarInputRef}
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    onChange={handleQuickAvatarUpload}
                    className="hidden"
                  />
                  <button
                    type="button"
                    disabled={uploadingQuickAvatar}
                    onClick={() => quickAvatarInputRef.current?.click()}
                    className="glass-btn-primary px-3.5 py-1.5 text-xs whitespace-nowrap"
                  >
                    <Camera className="h-3.5 w-3.5" />
                    <span>{uploadingQuickAvatar ? 'በመጫን ላይ...' : 'ፎቶ ጨምር'}</span>
                  </button>
                </div>
              </div>
            )}

            <div className="mb-5 flex flex-wrap items-center justify-between gap-3 border-b border-white/15 pb-4">
              <div className="min-w-0">
                <p className="text-[11px] font-medium text-amber-200/95 truncate">
                  ደቂቀ መዊዕ ቅዱስ መርቆሬዎስ እና መጥምቀ መለኮት ቅዱስ ዮሐንስ · {roleScopeText}
                </p>
                <h1 className="mt-0.5 truncate text-lg font-bold tracking-tight text-white sm:text-2xl">
                  {activeNav.label}
                </h1>
              </div>
            </div>

            <AnimatePresence mode="wait">
              <motion.div
                key={activeTab}
                initial={
                  shouldReduceMotion
                    ? { opacity: 1 }
                    : { opacity: 0, y: 8 }
                }
                animate={
                  shouldReduceMotion
                    ? { opacity: 1 }
                    : { opacity: 1, y: 0 }
                }
                exit={
                  shouldReduceMotion
                    ? { opacity: 0 }
                    : { opacity: 0, y: -6 }
                }
                transition={{
                  duration: 0.16,
                  ease: [0.22, 1, 0.36, 1],
                }}
                className="flex-1"
              >
                <React.Suspense
                  fallback={
                    <div className="glass-card rounded-2xl p-10 text-center text-sm text-white/75">
                      ገጹን በመጫን ላይ...
                    </div>
                  }
                >
                  {activeTab === 'stats' && (isAdminStaff(currentUser.role) || hasDelegatedPermission(currentUser, 'stats')) && (
                    <AdminStatsView
                      currentUser={currentUser}
                      systemSettings={systemSettings}
                      onSettingsUpdated={onSettingsUpdated}
                    />
                  )}
                  {activeTab === 'finance' && (['admin', 'head', 'deputy', 'accountant'].includes(currentUser.role) || hasDelegatedPermission(currentUser, 'finance')) && (
                    <FinanceView currentUser={currentUser} systemSettings={systemSettings} />
                  )}
                  {activeTab === 'resources' &&
                    (isAdminStaff(currentUser.role) ||
                      isTeacherRole(currentUser.role) ||
                      currentUser.role === 'student' ||
                      hasDelegatedPermission(currentUser, 'resources')) && (
                      <ResourcesView currentUser={currentUser} />
                    )}
                  {activeTab === 'exams' && (
                    <ExamsAttendanceView currentUser={currentUser} systemSettings={systemSettings} />
                  )}
                  {activeTab === 'accounts' && (
                    <AccountsAdminView
                      currentUser={currentUser}
                      onProfileUpdated={onUserUpdated}
                      systemSettings={systemSettings}
                    />
                  )}
                  {activeTab === 'departments' && <DepartmentsView currentUser={currentUser} />}
                  {activeTab === 'messages' && (
                    <MessagesView currentUser={currentUser} systemSettings={systemSettings} />
                  )}
                  {activeTab === 'profile' && (
                    <ProfileView
                      currentUser={currentUser}
                      systemSettings={systemSettings}
                      onProfileUpdated={onUserUpdated}
                    />
                  )}
                </React.Suspense>
              </motion.div>
            </AnimatePresence>
          </main>
        </div>
      </div>

      <BackgroundUploadTray onNavigateTab={setActiveTab} />
    </div>
    </BackgroundUploadProvider>
  );
}
