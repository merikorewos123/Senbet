/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { Suspense, useEffect, useState } from 'react';
import { apiFetch, getStoredToken, SESSION_EXPIRED_EVENT, setStoredToken } from './utils/api';
import { getBrowserConnectionInfo } from './utils/connectionHistory';
import { isSaveDataMode } from './utils/network';
import { isStudentRegistrationUrl } from './utils/school';
import type { SystemSettings, UserRecord } from './types';

const PublicPortal = React.lazy(() =>
  import('./components/PublicPortal').then((m) => ({ default: m.PublicPortal }))
);
const WorkspaceLayout = React.lazy(() =>
  import('./components/WorkspaceLayout').then((m) => ({ default: m.WorkspaceLayout }))
);
const LoginWelcomeOverlay = React.lazy(() =>
  import('./components/LoginWelcomeOverlay').then((m) => ({ default: m.LoginWelcomeOverlay }))
);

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
  const [authNotice, setAuthNotice] = useState('');
  const [saveData] = useState(() => isSaveDataMode());
  const [connectionInfo] = useState(() => getBrowserConnectionInfo());
  const [forcePublicRegister, setForcePublicRegister] = useState(() => isStudentRegistrationUrl());

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      setForcePublicRegister(isStudentRegistrationUrl());
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const rawPath = window.location.pathname || '/';
    const normalizedPath = rawPath === '/' ? '/' : rawPath.replace(/\/+$/, '') || '/';
    const canonicalHref = `${window.location.origin}${normalizedPath}`;

    const canonicalEl = document.querySelector('link[rel="canonical"]');
    if (canonicalEl) {
      canonicalEl.setAttribute('href', canonicalHref);
    }

    const ogUrlEl = document.querySelector('meta[property="og:url"]');
    if (ogUrlEl) {
      ogUrlEl.setAttribute('content', canonicalHref);
    }

    const ldScript = document.querySelector('script[type="application/ld+json"]');
    if (ldScript?.textContent) {
      try {
        const schema = JSON.parse(ldScript.textContent);
        schema.url = `${window.location.origin}/`;
        ldScript.textContent = JSON.stringify(schema);
      } catch {
        // Ignore malformed inline JSON-LD
      }
    }

    const normalizedLower = normalizedPath.toLowerCase();
    if (rawPath !== '/' && rawPath !== '/index.html' && normalizedLower !== '/register' && normalizedLower !== '/signup') {
      let robotsMeta = document.querySelector('meta[name="robots"]');
      if (!robotsMeta) {
        robotsMeta = document.createElement('meta');
        robotsMeta.setAttribute('name', 'robots');
        document.head.appendChild(robotsMeta);
      }
      robotsMeta.setAttribute('content', 'noindex');
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onSessionExpired = (event: Event) => {
      const detail = (event as CustomEvent<{ message?: string }>).detail;
      setShowWelcomeOverlay(false);
      setStoredToken(null);
      setUser(null);
      setAuthNotice(
        detail?.message ||
          'የመግቢያ ክፍለ-ጊዜዎ ተዘግቷል ወይም ጊዜው አብቅቷል። እባክዎ እንደገና ይግቡ።'
      );
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onSessionExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onSessionExpired);
  }, []);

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
    setAuthNotice('');
    setStoredToken(null);
    setUser(null);
  }

  const routeFallback = (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-gradient-to-b from-slate-900 to-slate-950 p-6">
      {!saveData && (
        <img
          src="/assets/aistudio/94617647-c7f7-4bad-85d9-1b8f191cc73a_e7156adf.webp"
          alt=""
          aria-hidden="true"
          loading="eager"
          decoding="async"
          className="pointer-events-none fixed inset-0 h-full w-full object-cover object-[center_28%]"
        />
      )}
      <div className="glass-card relative z-10 rounded-2xl px-6 py-4 text-sm font-semibold text-white">
        የሰንበት ትምህርት ቤት መድረክ በመከፈት ላይ ነው...
      </div>
    </div>
  );

  if (checkingAuth) {
    return routeFallback;
  }

  if (!user || forcePublicRegister) {
    return (
      <Suspense fallback={routeFallback}>
        <PublicPortal
          lastConnectionAt={connectionInfo.previousConnectionAt}
          loggedInUser={user}
          sessionNotice={authNotice}
          onExitRegistration={
            user
              ? () => {
                  setForcePublicRegister(false);
                  if (typeof window !== 'undefined' && isStudentRegistrationUrl()) {
                    window.history.replaceState(null, '', '/');
                  }
                }
              : undefined
          }
          onAuthenticated={(u, settings, options) => {
            setForcePublicRegister(false);
            setAuthNotice('');
            if (typeof window !== 'undefined' && isStudentRegistrationUrl()) {
              window.history.replaceState(null, '', '/');
            }
            setShowWelcomeOverlay(Boolean(options?.isFreshLogin));
            setUser(u);
            if (settings) setSystemSettings(settings);
          }}
        />
      </Suspense>
    );
  }

  return (
    <Suspense fallback={routeFallback}>
      <WorkspaceLayout
        currentUser={user}
        systemSettings={systemSettings}
        lastConnectionAt={connectionInfo.previousConnectionAt}
        onSettingsUpdated={(s) => setSystemSettings(s)}
        onUserUpdated={(u) => setUser(u)}
        onLogout={handleLogout}
      />
      {showWelcomeOverlay && (
        <Suspense fallback={null}>
          <LoginWelcomeOverlay
            user={user}
            onComplete={() => setShowWelcomeOverlay(false)}
          />
        </Suspense>
      )}
    </Suspense>
  );
}
