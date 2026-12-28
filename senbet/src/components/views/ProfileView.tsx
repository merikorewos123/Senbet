import React, { useRef, useState } from 'react';
import { Camera, Check, KeyRound, Trash2 } from 'lucide-react';
import { apiFetch, setStoredToken } from '../../utils/api';
import { compressProfileImage } from '../../utils/imageCompress';
import {
  formatEthiopianDate,
  getDepartmentLabel,
  getGradeLabel,
  getRbacDepartmentLabel,
  isTeacherRole,
  normalizeRbacDepartment,
  ROLE_LABELS,
} from '../../utils/school';
import { UserAvatar } from '../UserAvatar';
import { ActiveSessionsSection } from '../ActiveSessionsSection';
import type { SystemSettings, UserRecord } from '../../types';

interface ProfileViewProps {
  currentUser: UserRecord;
  systemSettings?: SystemSettings;
  onProfileUpdated: (user: UserRecord) => void;
}

export function ProfileView({ currentUser, systemSettings, onProfileUpdated }: ProfileViewProps) {
  const useEt = systemSettings?.ethiopian_calendar !== false;
  const [fullName, setFullName] = useState(currentUser.fullName);
  const [email, setEmail] = useState(currentUser.email || '');
  const [educationLevel, setEducationLevel] = useState(currentUser.educationLevel || '');
  const [phone, setPhone] = useState(currentUser.phone || '');
  const [saving, setSaving] = useState(false);
  const [savingAvatar, setSavingAvatar] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const avatarInputRef = useRef<HTMLInputElement | null>(null);

  // Password change state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [changingPwd, setChangingPwd] = useState(false);

  async function handleAvatarChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setStatusMsg('');
    setErrorMsg('');
    setSavingAvatar(true);
    try {
      const dataUrl = await compressProfileImage(file, 160);
      const res = await apiFetch<{ user: UserRecord }>(`/api/users/${currentUser.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ profileImage: dataUrl }),
      });
      onProfileUpdated(res.user);
      setStatusMsg('የመገለጫ ፎቶዎ በተሳካ ሁኔታ ተቀምጧል።');
    } catch (err: any) {
      setErrorMsg(err?.message || 'የመገለጫ ፎቶ መጫን አልተቻለም።');
    } finally {
      setSavingAvatar(false);
    }
  }

  async function handleRemoveAvatar() {
    setStatusMsg('');
    setErrorMsg('');
    setSavingAvatar(true);
    try {
      const res = await apiFetch<{ user: UserRecord }>(`/api/users/${currentUser.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ profileImage: null }),
      });
      onProfileUpdated(res.user);
      setStatusMsg('የመገለጫ ፎቶዎ ተነስቷል።');
    } catch (err: any) {
      setErrorMsg(err?.message || 'የመገለጫ ፎቶ ማስወገድ አልተቻለም።');
    } finally {
      setSavingAvatar(false);
    }
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setStatusMsg('');
    setErrorMsg('');
    setSaving(true);
    try {
      const payload = { fullName, email: email.trim().toLowerCase() || null, educationLevel, phone };
      const res = await apiFetch<{ user: UserRecord }>(`/api/users/${currentUser.id}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      onProfileUpdated(res.user);
      setStatusMsg('የግል መገለጫዎ መረጃ በተሳካ ሁኔታ ተቀምጧል።');
    } catch (err: any) {
      setErrorMsg(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleChangePassword(e: React.FormEvent) {
    e.preventDefault();
    setStatusMsg('');
    setErrorMsg('');
    if (newPassword.length < 10) {
      setErrorMsg('አዲሱ የይለፍ ቃል ቢያንስ 10 ቁምፊ መሆን አለበት።');
      return;
    }
    if (newPassword !== confirmPassword) {
      setErrorMsg('አዲሱ የይለፍ ቃል እና ማረጋገጫው አይመሳሰሉም።');
      return;
    }
    setChangingPwd(true);
    try {
      const res = await apiFetch<{ ok: boolean; token: string; user: UserRecord }>(
        '/api/auth/change-password',
        {
          method: 'POST',
          body: JSON.stringify({ currentPassword, newPassword }),
        }
      );
      if (res.token) setStoredToken(res.token);
      if (res.user) onProfileUpdated(res.user);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setStatusMsg('የይለፍ ቃልዎ በተሳካ ሁኔታ ተቀይሯል! አዲስ የደህንነት ማስመሰከሪያ (Token) ተሰጥቷል።');
    } catch (err: any) {
      setErrorMsg(err.message);
    } finally {
      setChangingPwd(false);
    }
  }

  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h2 className="text-lg font-bold text-white">የግል መገለጫ (Profile)</h2>
        <p className="mt-0.5 text-xs text-white/70">
          የመገለጫ ፎቶዎን፣ የመለያ መረጃዎን፣ ኢሜይልዎን እና የይለፍ ቃልዎን እዚህ ማየትና ማስተካከል ይችላሉ
        </p>
      </div>

      <div className="glass-card rounded-2xl p-6 space-y-5">
        <div className="flex flex-wrap items-center gap-4 border-b border-white/10 pb-5">
          <UserAvatar
            src={currentUser.profileImage}
            name={currentUser.fullName}
            size="xl"
            className="ring-2 ring-amber-300/60"
          />
          <div className="min-w-0 flex-1 space-y-2">
            <div>
              <p className="text-sm font-bold text-white">{currentUser.fullName}</p>
              <p className="text-xs text-white/65">
                {currentUser.profileImage
                  ? 'የመገለጫ ፎቶዎ ተጨምሯል። በማንኛውም ጊዜ መቀየር ይችላሉ።'
                  : 'እባክዎ የግል መገለጫ ፎቶዎን ያክሉ (ለሁሉም ተጠቃሚዎች አስፈላጊ ነው)።'}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={avatarInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                onChange={handleAvatarChange}
                className="hidden"
              />
              <button
                type="button"
                disabled={savingAvatar}
                onClick={() => avatarInputRef.current?.click()}
                className="glass-btn-primary px-4 py-1.5 text-xs"
              >
                <Camera className="h-3.5 w-3.5" />
                <span>
                  {savingAvatar
                    ? 'በመጫን ላይ...'
                    : currentUser.profileImage
                    ? 'ፎቶ ቀይር'
                    : 'የመገለጫ ፎቶ ጨምር'}
                </span>
              </button>
              {currentUser.profileImage && (
                <button
                  type="button"
                  disabled={savingAvatar}
                  onClick={handleRemoveAvatar}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-rose-400/35 bg-rose-500/15 px-3 py-1.5 text-xs font-semibold text-rose-100 hover:bg-rose-500/25 disabled:opacity-50"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>አስወግድ</span>
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
          <div>
            <span className="text-white/60">የስራ ድርሻ / ሚና</span>
            <p className="mt-0.5 font-semibold text-white">{ROLE_LABELS[currentUser.role]}</p>
          </div>
          <div>
            <span className="text-white/60">የመግቢያ ስም (Username)</span>
            <p className="mt-0.5 font-mono font-semibold text-white">{currentUser.username}</p>
          </div>
          <div>
            <span className="text-white/60">ኢሜይል (Email)</span>
            <p className="mt-0.5 font-mono font-semibold text-white/90">{currentUser.email || '—'}</p>
          </div>
          <div>
            <span className="text-white/60">የመለያ ሁኔታ / የተመዘገበበት</span>
            <p className="mt-0.5 font-semibold text-emerald-200">
              {currentUser.status || 'ACTIVE'} · {formatEthiopianDate(currentUser.createdAt, useEt)}
            </p>
          </div>
          {(currentUser.role === 'student' || isTeacherRole(currentUser.role)) && (
            <div>
              <span className="text-white/60">የተመደቡበት ክፍል</span>
              <p className="mt-0.5 font-semibold text-amber-200">
                {getGradeLabel(currentUser.assignedGrade)}
              </p>
            </div>
          )}
          {isTeacherRole(currentUser.role) && currentUser.subject && (
            <div>
              <span className="text-white/60">የሚያስተምሩት ትምህርት</span>
              <p className="mt-0.5 font-semibold text-emerald-200">
                {currentUser.subject}
              </p>
            </div>
          )}
          {(currentUser.department || isTeacherRole(currentUser.role)) && (
            <div>
              <span className="text-white/60">የስራ ክፍል</span>
              <p className="mt-0.5 font-semibold text-amber-200">
                {isTeacherRole(currentUser.role)
                  ? getRbacDepartmentLabel(normalizeRbacDepartment(currentUser.department, currentUser.role))
                  : currentUser.department === 'all'
                  ? 'ሁሉም ክፍሎች (All)'
                  : getDepartmentLabel(currentUser.department)}
              </p>
            </div>
          )}
        </div>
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

      <form onSubmit={handleSave} className="glass-card rounded-2xl p-6 space-y-4">
        <h3 className="text-sm font-bold text-white">መሰረታዊ መረጃ ማስተካከያ</h3>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label className="block text-xs font-semibold text-white/80">ሙሉ ስም</label>
            <input
              type="text"
              required
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              className="glass-input mt-1 w-full px-3.5 py-2 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-white/80">ኢሜይል (ለOTP ማስተካከያ)</label>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="name@example.com"
              className="glass-input mt-1 w-full px-3.5 py-2 font-mono text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-white/80">የትምህርት ደረጃ</label>
            <input
              type="text"
              value={educationLevel}
              onChange={(e) => setEducationLevel(e.target.value)}
              className="glass-input mt-1 w-full px-3.5 py-2 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-white/80">ስልክ ቁጥር</label>
            <input
              type="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              className="glass-input mt-1 w-full px-3.5 py-2 font-mono text-sm"
            />
          </div>
        </div>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={saving}
            className="glass-btn-primary px-5"
          >
            <Check className="h-3.5 w-3.5" />
            <span>{saving ? 'በማስቀመጥ ላይ...' : 'መገለጫ አስቀምጥ'}</span>
          </button>
        </div>
      </form>

      <form onSubmit={handleChangePassword} className="glass-card rounded-2xl p-6 space-y-4">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-amber-300" />
          <h3 className="text-sm font-bold text-white">የይለፍ ቃል መቀየሪያ (Change Password)</h3>
        </div>
        <p className="text-[11px] text-white/65">
          የይለፍ ቃልዎን ሲቀይሩ የቀድሞ መግቢያዎች ሁሉ ይዘጋሉ (ቢያንስ 10 ቁምፊ ያስፈልጋል)።
        </p>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div>
            <label className="block text-xs font-semibold text-white/80">የአሁኑ የይለፍ ቃል</label>
            <input
              type="password"
              required
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              className="glass-input mt-1 w-full px-3.5 py-2 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-white/80">አዲስ የይለፍ ቃል (≥10)</label>
            <input
              type="password"
              required
              minLength={10}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="glass-input mt-1 w-full px-3.5 py-2 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-white/80">አዲሱን ያረጋግጡ</label>
            <input
              type="password"
              required
              minLength={10}
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              className="glass-input mt-1 w-full px-3.5 py-2 text-sm"
            />
          </div>
        </div>
        <div className="flex justify-end">
          <button
            type="submit"
            disabled={changingPwd}
            className="glass-btn-secondary px-5"
          >
            <KeyRound className="h-3.5 w-3.5" />
            <span>{changingPwd ? 'በመቀየር ላይ...' : 'የይለፍ ቃል ቀይር'}</span>
          </button>
        </div>
      </form>

      <ActiveSessionsSection
        currentUser={currentUser}
        systemSettings={systemSettings}
        onProfileUpdated={onProfileUpdated}
      />
    </div>
  );
}
