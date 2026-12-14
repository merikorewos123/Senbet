interface NavigatorConnectionLike {
  saveData?: boolean;
  effectiveType?: string;
}

export function isSaveDataMode(): boolean {
  if (typeof navigator !== 'undefined') {
    const conn = (navigator as Navigator & { connection?: NavigatorConnectionLike }).connection;
    if (conn?.saveData === true) return true;
    if (conn?.effectiveType === 'slow-2g' || conn?.effectiveType === '2g') return true;
  }
  if (typeof document !== 'undefined') {
    const meta = document.querySelector('meta[name="save-data"]');
    if (meta?.getAttribute('content') === 'on') return true;
  }
  return false;
}
