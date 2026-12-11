/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { apiFetch, getStoredToken, setStoredToken } from './utils/api';
import type { SystemSettings, UserRecord } from './types';
import { PublicPortal } from './components/PublicPortal';
import { WorkspaceLayout } from './components/WorkspaceLayout';
import { LoginWelcomeOverlay } from './components/LoginWelcomeOverlay';

const DEFAULT_SETTINGS: SystemSettings = {
  ethiopian_calendar: true,
  absence_alerts: true,
  telegram_bridge_notifications: false,
  registration_approval_queue: true,
  universal_exports: true,
};

export default function App() {
  const [user, setUser] = useState<UserRecord | null>(null);
  const [systemSettings, setSystemSettings] = useState<SystemSettings>(DEFAULT_SETTINGS);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [showWelcomeOverlay, setShowWelcomeOverlay] = useState(false);

  useEffect(() => {
    const token = getStoredToken();
    if (!token) {
      setCheckingAuth(false);
      return;
    }

    apiFetch<{ user: UserRecord; settings?: SystemSettings }>('/api/auth/me')
      .then((res) => {
        setUser(res.user);
        if (res.settings) setSystemSettings(res.settings);
      })
      .catch(() => {
        setStoredToken(null);
        setUser(null);
      })
      .finally(() => setCheckingAuth(false));
  }, []);

  async function handleLogout() {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // ignore
    }
    setShowWelcomeOverlay(false);
    setStoredToken(null);
    setUser(null);
  }

  if (checkingAuth) {
    return (
      <div className="relative flex min-h-screen items-center justify-center overflow-hidden p-6">
        <img
          src="/assets/aistudio/images__1__1__c9cae615.jpeg"
          alt=""
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 h-full w-full object-cover object-[center_22%]"
        />
        <div className="glass-card relative z-10 rounded-2xl px-6 py-4 text-sm font-semibold text-white">
          የሰንበት ትምህርት ቤት መድረክ በመከፈት ላይ ነው...
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <PublicPortal
        onAuthenticated={(u, settings, options) => {
          setShowWelcomeOverlay(Boolean(options?.isFreshLogin));
          setUser(u);
          if (settings) setSystemSettings(settings);
        }}
      />
    );
  }

  return (
    <>
      <WorkspaceLayout
        currentUser={user}
        systemSettings={systemSettings}
        onSettingsUpdated={(s) => setSystemSettings(s)}
        onUserUpdated={(u) => setUser(u)}
        onLogout={handleLogout}
      />
      {showWelcomeOverlay && (
        <LoginWelcomeOverlay
          user={user}
          onComplete={() => setShowWelcomeOverlay(false)}
        />
      )}
    </>
  );
}
