import { useCallback, useEffect, useRef, useState } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { ROLE_LABELS } from '../utils/school';
import { isSaveDataMode } from '../utils/network';
import type { UserRecord } from '../types';

interface LoginWelcomeOverlayProps {
  user: UserRecord;
  onComplete: () => void;
}

const DEFAULT_DURATION_SEC = 10;
const SAVE_DATA_DURATION_MS = 2500;
const SAFETY_FALLBACK_MS = 12500;
const FADE_OUT_MS = 350;

export function LoginWelcomeOverlay({ user, onComplete }: LoginWelcomeOverlayProps) {
  const shouldReduceMotion = useReducedMotion();
  const [saveData] = useState(() => isSaveDataMode());
  const [isFadingOut, setIsFadingOut] = useState(false);
  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 767px)').matches : false
  );
  const [videoDurationSec, setVideoDurationSec] = useState(DEFAULT_DURATION_SEC);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;
  const completedRef = useRef(false);
  const safetyTimerRef = useRef<number | null>(null);
  const finishTimerRef = useRef<number | null>(null);

  const triggerDismiss = useCallback(() => {
    if (completedRef.current) return;
    completedRef.current = true;
    if (safetyTimerRef.current !== null) {
      window.clearTimeout(safetyTimerRef.current);
      safetyTimerRef.current = null;
    }
    setIsFadingOut(true);
    finishTimerRef.current = window.setTimeout(() => {
      onCompleteRef.current();
    }, FADE_OUT_MS);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(max-width: 767px)');
    const handleChange = (event: MediaQueryListEvent) => setIsMobileViewport(event.matches);
    setIsMobileViewport(mq.matches);
    mq.addEventListener('change', handleChange);
    return () => mq.removeEventListener('change', handleChange);
  }, []);

  useEffect(() => {
    safetyTimerRef.current = window.setTimeout(
      () => {
        triggerDismiss();
      },
      saveData ? SAVE_DATA_DURATION_MS : SAFETY_FALLBACK_MS
    );

    if (!saveData) {
      const el = videoRef.current;
      if (el) {
        el.play().catch(() => {
          // Fallback safety timer handles dismissal if autoplay is blocked.
        });
      }
    }

    return () => {
      if (safetyTimerRef.current !== null) window.clearTimeout(safetyTimerRef.current);
      if (finishTimerRef.current !== null) window.clearTimeout(finishTimerRef.current);
    };
  }, [saveData, triggerDismiss]);

  const videoSrc = isMobileViewport
    ? '/assets/login-welcome-portrait.mp4'
    : '/assets/login-welcome-landscape.mp4';

  const activeDurationSec = saveData ? SAVE_DATA_DURATION_MS / 1000 : videoDurationSec;
  const roleLabel = ROLE_LABELS[user.role] || user.role;

  return (
    <motion.div
      role="status"
      aria-live="polite"
      aria-label="እንኳን ደህና መጡ"
      initial={{ opacity: shouldReduceMotion ? 1 : 0 }}
      animate={{ opacity: isFadingOut ? 0 : 1 }}
      transition={{ duration: shouldReduceMotion ? 0.15 : isFadingOut ? 0.35 : 0.4, ease: [0.22, 1, 0.36, 1] }}
      className="fixed inset-0 z-[100] select-none overflow-hidden bg-slate-950"
    >
      {/* Full-bleed responsive welcome video (skipped under Save-Data / 2G to save bandwidth) */}
      <div className="absolute inset-0">
        {saveData ? (
          <div
            aria-hidden="true"
            className="h-full w-full bg-[radial-gradient(circle_at_top,rgba(251,191,36,0.22),rgba(15,23,42,0.96)_58%,rgba(2,6,23,1)_100%)]"
          />
        ) : (
          <video
            ref={videoRef}
            key={videoSrc}
            src={videoSrc}
            autoPlay
            muted
            playsInline
            preload="auto"
            aria-label="ደቂቀ መዊዕ ቅዱስ መርቆሬዎስ እና መጥምቀ መለኮት ቅዱስ ዮሐንስ ሰንበት ትምህርት ቤት"
            className="h-full w-full object-cover object-center"
            onLoadedMetadata={(e) => {
              const dur = e.currentTarget.duration;
              if (Number.isFinite(dur) && dur > 0) {
                setVideoDurationSec(dur);
                if (safetyTimerRef.current !== null) {
                  window.clearTimeout(safetyTimerRef.current);
                }
                safetyTimerRef.current = window.setTimeout(() => {
                  triggerDismiss();
                }, Math.ceil(dur * 1000) + 1500);
              }
            }}
            onEnded={triggerDismiss}
            onError={triggerDismiss}
          />
        )}
      </div>

      {/* Subtle top vignette for visual framing */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-28 bg-gradient-to-b from-slate-950/55 to-transparent"
      />

      {/* Bottom measured dark scrim + bilingual greeting, name & role badge */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-slate-950/95 via-slate-950/70 to-transparent px-6 pb-8 pt-24 sm:px-10 sm:pb-10">
        <motion.div
          initial={shouldReduceMotion ? { opacity: 1, y: 0 } : { opacity: 0, y: 18 }}
          animate={isFadingOut ? { opacity: 0, y: shouldReduceMotion ? 0 : -6 } : { opacity: 1, y: 0 }}
          transition={{ duration: 0.5, delay: shouldReduceMotion ? 0 : 0.1, ease: [0.22, 1, 0.36, 1] }}
          className="mx-auto flex max-w-2xl flex-col items-center text-center"
        >
          <p className="text-[11px] font-semibold uppercase tracking-[0.26em] text-amber-300/90 sm:text-xs">
            ደቂቀ መዊዕ ቅዱስ መርቆሬዎስ ሰንበት ትምህርት ቤት
          </p>

          <h1 className="mt-2 text-2xl font-extrabold tracking-tight text-white drop-shadow-[0_2px_12px_rgba(0,0,0,0.7)] sm:text-4xl">
            እንኳን ደህና መጡ <span className="text-amber-300">·</span> Welcome
          </h1>

          <div className="mt-3 flex flex-wrap items-center justify-center gap-2.5">
            <span className="text-base font-bold text-amber-100 sm:text-lg">
              {user.fullName}
            </span>
            <span className="rounded-md border border-amber-300/45 bg-amber-500/25 px-2.5 py-0.5 text-xs font-semibold text-amber-100 backdrop-blur-md">
              {roleLabel}
            </span>
          </div>

          {/* Subtle golden progress bar matching the natural video duration */}
          <div className="mt-5 h-0.5 w-40 overflow-hidden rounded-full bg-white/15">
            <motion.div
              initial={{ scaleX: 0 }}
              animate={{ scaleX: 1 }}
              transition={{ duration: activeDurationSec, ease: 'linear' }}
              className="h-full w-full origin-left bg-gradient-to-r from-amber-400 via-amber-200 to-amber-400"
            />
          </div>
        </motion.div>
      </div>
    </motion.div>
  );
}
