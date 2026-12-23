import React, { useCallback, useEffect, useState } from 'react';
import {
  Clock,
  Globe,
  LogOut,
  MapPin,
  Monitor,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Tablet,
} from 'lucide-react';
import {
  fetchActiveSessions,
  revokeOtherSessions,
  revokeUserSession,
  SESSION_EXPIRED_EVENT,
  updateSessionExpireDays,
} from '../utils/api';
import { formatEthiopianDateTime } from '../utils/school';
import type { ActiveSessionRecord, SystemSettings, UserRecord } from '../types';

interface ActiveSessionsSectionProps {
  currentUser: UserRecord;
  systemSettings?: SystemSettings;
  onProfileUpdated: (user: UserRecord) => void;
}

const EXPIRE_CHOICES: Array<{ value: 30 | 90 | 180; label: string }> = [
  { value: 30, label: '30 ቀን (30 days)' },
  { value: 90, label: '90 ቀን (90 days)' },
  { value: 180, label: '180 ቀን (180 days)' },
];

export function ActiveSessionsSection({
  currentUser,
  systemSettings,
  onProfileUpdated,
}: ActiveSessionsSectionProps) {
  const useEt = systemSettings?.ethiopian_calendar !== false;
  const [sessions, setSessions] = useState<ActiveSessionRecord[]>([]);
  const [expireDays, setExpireDays] = useState<number>(currentUser.sessionExpireDays || 90);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [savingExpire, setSavingExpire] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [confirmRevokeOthers, setConfirmRevokeOthers] = useState(false);
  const [revokingOthers, setRevokingOthers] = useState(false);
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const loadSessions = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setErrorMsg('');
    try {
      const res = await fetchActiveSessions();
      setSessions(Array.isArray(res.sessions) ? res.sessions : []);
      if (typeof res.expireDays === 'number') {
        setExpireDays(res.expireDays);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'ንቁ መግቢያዎችን መጫን አልተቻለም።');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadSessions(false);
  }, [loadSessions]);

  const otherSessionsCount = sessions.filter((s) => !s.is_current).length;

  async function handleRevokeSingle(session: ActiveSessionRecord) {
    setNotice('');
    setErrorMsg('');
    setRevokingId(session.id);
    try {
      const res = await revokeUserSession(session.id);
      setConfirmRevokeId(null);
      if (res.currentRevoked) {
        window.dispatchEvent(
          new CustomEvent(SESSION_EXPIRED_EVENT, {
            detail: { message: 'ከዚህ መሣሪያ በተሳካ ሁኔታ ወጥተዋል። እባክዎ እንደገና ይግቡ።' },
          })
        );
        return;
      }
      setSessions((prev) => prev.filter((item) => item.id !== session.id));
      setNotice(`«${session.device_name}» ከመለያዎ ተዘግቷል።`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'መሣሪያውን ማስወጣት አልተቻለም።');
    } finally {
      setRevokingId(null);
    }
  }

  async function handleRevokeOthers() {
    setNotice('');
    setErrorMsg('');
    setRevokingOthers(true);
    try {
      const res = await revokeOtherSessions();
      setConfirmRevokeOthers(false);
      setSessions((prev) => prev.filter((item) => item.is_current));
      setNotice(
        res.revokedCount > 0
          ? `${res.revokedCount} ሌሎች ንቁ መሣሪያዎች በተሳካ ሁኔታ ተዘግተዋል።`
          : 'የሚዘጉ ሌሎች ንቁ መሣሪያዎች አልተገኙም።'
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'ሌሎች መሣሪያዎችን ማስወጣት አልተቻለም።');
    } finally {
      setRevokingOthers(false);
    }
  }

  async function handleExpireChange(nextVal: 30 | 90 | 180) {
    if (nextVal === expireDays) return;
    setNotice('');
    setErrorMsg('');
    setSavingExpire(true);
    try {
      const res = await updateSessionExpireDays(nextVal);
      setExpireDays(res.expireDays);
      if (res.user) onProfileUpdated(res.user);
      setNotice(`ራስ-ሰር የመግቢያ ማብቂያ ጊዜ ወደ ${res.expireDays} ቀን ተቀይሯል።`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'የማብቂያ ጊዜውን መቀየር አልተቻለም።');
    } finally {
      setSavingExpire(false);
    }
  }

  function renderDeviceIcon(deviceType: ActiveSessionRecord['device_type']) {
    if (deviceType === 'mobile') return <Smartphone className="h-4 w-4" />;
    if (deviceType === 'tablet') return <Tablet className="h-4 w-4" />;
    return <Monitor className="h-4 w-4" />;
  }

  return (
    <section className="glass-card rounded-2xl p-6 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-white/10 pb-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-emerald-300" />
            <h3 className="text-sm font-bold text-white">
              ንቁ መግቢያዎች እና መሣሪያዎች (Active Sessions)
            </h3>
          </div>
          <p className="text-[11px] text-white/65">
            በመለያዎ የተገቡ ሁሉንም መሣሪያዎች ይመልከቱ እና ያልታወቁ መሣሪያዎችን ወዲያውኑ ያስወጡ።
          </p>
        </div>

        <button
          type="button"
          onClick={() => loadSessions(true)}
          disabled={loading || refreshing}
          className="glass-btn-secondary px-3 py-1.5 text-xs disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          <span>አድስ</span>
        </button>
      </div>

      {/* Auto-expire preference */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.04] px-3.5 py-2.5">
        <div className="flex items-center gap-2 text-xs text-white/80">
          <Clock className="h-3.5 w-3.5 text-amber-300" />
          <span>ራስ-ሰር የመግቢያ ማብቂያ (Auto-expire)</span>
        </div>
        <select
          aria-label="Auto-expire duration"
          value={expireDays}
          disabled={savingExpire}
          onChange={(e) => handleExpireChange(Number(e.target.value) as 30 | 90 | 180)}
          className="glass-input px-3 py-1.5 text-xs font-semibold text-white"
        >
          {EXPIRE_CHOICES.map((opt) => (
            <option key={opt.value} value={opt.value} className="bg-slate-900 text-white">
              {opt.label}
            </option>
          ))}
        </select>
      </div>

      {notice && (
        <div className="rounded-xl border border-emerald-400/35 bg-emerald-950/60 px-4 py-2.5 text-xs font-medium text-emerald-100">
          {notice}
        </div>
      )}
      {errorMsg && (
        <div className="rounded-xl border border-rose-400/35 bg-rose-950/60 px-4 py-2.5 text-xs font-medium text-rose-100">
          {errorMsg}
        </div>
      )}

      {/* Sessions list */}
      {loading ? (
        <div className="space-y-2.5">
          <div className="h-16 animate-pulse rounded-xl bg-white/[0.05]" />
          <div className="h-16 animate-pulse rounded-xl bg-white/[0.05]" />
        </div>
      ) : sessions.length === 0 ? (
        <p className="rounded-xl border border-white/10 bg-white/[0.03] px-4 py-5 text-center text-xs text-white/60">
          ምንም ንቁ መግቢያ አልተገኘም።
        </p>
      ) : (
        <div className="space-y-3">
          {sessions.map((session) => {
            const isConfirming = confirmRevokeId === session.id;
            const isBusy = revokingId === session.id;

            return (
              <div
                key={session.id}
                className={`rounded-xl border p-3.5 transition-colors ${
                  session.is_current
                    ? 'border-emerald-400/40 bg-emerald-500/[0.08]'
                    : 'border-white/10 bg-white/[0.03]'
                }`}
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="flex items-start gap-3 min-w-0">
                    <div
                      className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border ${
                        session.is_current
                          ? 'border-emerald-400/40 bg-emerald-500/20 text-emerald-200'
                          : 'border-white/15 bg-white/[0.06] text-amber-200'
                      }`}
                    >
                      {renderDeviceIcon(session.device_type)}
                    </div>

                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-xs font-bold text-white sm:text-sm">
                          {session.device_name}
                        </span>
                        {session.is_current && (
                          <span className="inline-flex items-center rounded-full border border-emerald-400/40 bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-100">
                            ይህ መሣሪያ · Current
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-white/65">
                        <span className="inline-flex items-center gap-1">
                          <Globe className="h-3 w-3 text-white/45" />
                          <span className="font-mono">{session.ip_address || 'Unknown'}</span>
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <MapPin className="h-3 w-3 text-white/45" />
                          <span>{session.location || 'Unknown'}</span>
                        </span>
                        <span className="text-white/45">·</span>
                        <span>{session.browser_name}</span>
                      </div>

                      <div className="text-[11px] text-white/55">
                        መጨረሻ የታየበት: {formatEthiopianDateTime(session.last_active_at, useEt)}
                        <span className="mx-1.5 text-white/30">|</span>
                        የገባበት: {formatEthiopianDateTime(session.created_at, useEt)}
                      </div>
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-2 self-end sm:self-center">
                    {isConfirming ? (
                      <>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleRevokeSingle(session)}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-rose-400/50 bg-rose-500/25 px-3 py-1.5 text-xs font-semibold text-rose-100 hover:bg-rose-500/35 disabled:opacity-50"
                        >
                          <LogOut className="h-3.5 w-3.5" />
                          <span>{isBusy ? 'በመዝጋት ላይ...' : 'አረጋግጥ (Sign out)'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setConfirmRevokeId(null)}
                          className="glass-btn-secondary px-2.5 py-1.5 text-xs"
                        >
                          ሰርዝ
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmRevokeOthers(false);
                          setConfirmRevokeId(session.id);
                        }}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-1.5 text-xs font-semibold text-rose-100 hover:bg-rose-500/20"
                      >
                        <LogOut className="h-3.5 w-3.5" />
                        <span>{session.is_current ? 'ውጣ (Sign out)' : 'አስወጣ'}</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Revoke all other devices */}
      {otherSessionsCount > 0 && (
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-white/10 pt-4">
          {confirmRevokeOthers ? (
            <>
              <span className="mr-auto text-xs text-amber-100">
                ሁሉንም ({otherSessionsCount}) ሌሎች ንቁ መሣሪያዎች መዝጋት ይፈልጋሉ?
              </span>
              <button
                type="button"
                disabled={revokingOthers}
                onClick={handleRevokeOthers}
                className="inline-flex items-center gap-1.5 rounded-xl border border-rose-400/50 bg-rose-500/25 px-4 py-1.5 text-xs font-semibold text-rose-100 hover:bg-rose-500/35 disabled:opacity-50"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span>{revokingOthers ? 'በመዝጋት ላይ...' : 'አዎ፣ ሁሉንም ዝጋ'}</span>
              </button>
              <button
                type="button"
                disabled={revokingOthers}
                onClick={() => setConfirmRevokeOthers(false)}
                className="glass-btn-secondary px-3 py-1.5 text-xs"
              >
                ሰርዝ
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => {
                setConfirmRevokeId(null);
                setConfirmRevokeOthers(true);
              }}
              className="inline-flex items-center gap-1.5 rounded-xl border border-rose-400/35 bg-rose-500/15 px-4 py-2 text-xs font-semibold text-rose-100 hover:bg-rose-500/25"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>ሌሎችን ሁሉ አስወጣ · Sign out others ({otherSessionsCount})</span>
            </button>
          )}
        </div>
      )}
    </section>
  );
}
