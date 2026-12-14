const LAST_CONNECTION_STORAGE_KEY = 'senbet_visitor_last_connection_at';

export interface BrowserConnectionInfo {
  previousConnectionAt: string | null;
  currentConnectionAt: string;
}

let cachedConnectionInfo: BrowserConnectionInfo | null = null;
let listenersRegistered = false;

function persistCurrentConnectionTime() {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LAST_CONNECTION_STORAGE_KEY, new Date().toISOString());
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

export function getBrowserConnectionInfo(): BrowserConnectionInfo {
  if (cachedConnectionInfo) return cachedConnectionInfo;

  const currentConnectionAt = new Date().toISOString();
  let previousConnectionAt: string | null = null;

  if (typeof window !== 'undefined') {
    try {
      const stored = window.localStorage.getItem(LAST_CONNECTION_STORAGE_KEY);
      if (stored && !Number.isNaN(new Date(stored).getTime())) {
        previousConnectionAt = stored;
      }
      window.localStorage.setItem(LAST_CONNECTION_STORAGE_KEY, currentConnectionAt);
    } catch {
      previousConnectionAt = null;
    }

    if (!listenersRegistered) {
      listenersRegistered = true;
      window.addEventListener('pagehide', persistCurrentConnectionTime);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          persistCurrentConnectionTime();
        }
      });
    }
  }

  cachedConnectionInfo = {
    previousConnectionAt,
    currentConnectionAt,
  };
  return cachedConnectionInfo;
}
