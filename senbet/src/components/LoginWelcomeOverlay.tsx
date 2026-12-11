import { useEffect, useRef, useState } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { ROLE_LABELS } from '../utils/school';
import type { UserRecord } from '../types';

interface LoginWelcomeOverlayProps {
  user: UserRecord;
  onComplete: () => void;
}

const FADE_OUT_START_MS = 3500;
const AUTO_DISMISS_MS = 4000;

export function LoginWelcomeOverlay({ user, onComplete }: LoginWelcomeOverlayProps) {
  const shouldReduceMotion = useReducedMotion();
  const [isFadingOut, setIsFadingOut] = useState(false);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  useEffect(() => {
    const fadeTimer = window.setTimeout(() => {
      setIsFadingOut(true);
    }, FADE_OUT_START_MS);

    const completeTimer = window.setTimeout(() => {
      onCompleteRef.current();
    }, AUTO_DISMISS_MS);

    return () => {
      window.clearTimeout(fadeTimer);
      window.clearTimeout(completeTimer);
    };
  }, []);

  const roleLabel = ROLE_LABELS[user.role] || user.role;

  return (
    <motion.div
      role="status"
      aria-live="polite"
      aria-label="እንኳን ደህና መጡ"
      initial={{ opacity: shouldReduceMotion ? 1 : 0 }}
      animate={{ opacity: isFadingOut ? 0 : 1 }}
      transition={{ duration: shouldReduceMotion ? 0.15 : isFadingOut ? 0.5 : 0.45, ease: [0.22, 1, 0.36, 1] }}
      className="fixed inset-0 z-[100] select-none overflow-hidden bg-gradient-to-b from-amber-950/80 via-slate-950 to-slate-950"
    >
      {/* Full-bleed responsive sacred artwork with slow reverent zoom */}
      <motion.div
        initial={shouldReduceMotion ? { scale: 1 } : { scale: 1 }}
        animate={shouldReduceMotion ? { scale: 1 } : { scale: 1.06 }}
        transition={{ duration: 4, ease: 'easeOut' }}
        className="absolute inset-0 will-change-transform"
      >
        <picture className="block h-full w-full">
          <source media="(max-width: 767px)" srcSet="/assets/login-welcome-portrait.gif" />
          <img
            src="/assets/login-welcome-landscape.gif"
            alt="ደብረ ገነት ቅዱስ መርቆሬዎስ እና መጥምቀ መለኮት ቅዱስ ዮሐንስ ሰንበት ትምህርት ቤት"
            className="h-full w-full object-cover object-center"
            decoding="async"
          />
        </picture>
      </motion.div>

      {/* Warm golden halo / sky-ray pulse overlay */}
      <motion.div
        aria-hidden="true"
        initial={shouldReduceMotion ? { opacity: 0.35 } : { opacity: 0.2, scale: 0.96 }}
        animate={
          shouldReduceMotion
            ? { opacity: 0.35 }
            : { opacity: [0.22, 0.48, 0.28], scale: [0.97, 1.04, 1] }
        }
        transition={shouldReduceMotion ? { duration: 0.2 } : { duration: 3.6, repeat: Infinity, ease: 'easeInOut' }}
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_58%_58%,rgba(251,191,36,0.34)_0%,rgba(245,158,11,0.14)_28%,transparent_62%)]"
      />

      {/* Subtle top vignette for visual framing */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-28 bg-gradient-to-b from-slate-950/60 to-transparent"
      />

      {/* Bottom measured dark scrim + bilingual greeting, name & role badge */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-slate-950/95 via-slate-950/75 to-transparent px-6 pb-8 pt-24 sm:px-10 sm:pb-10">
        <motion.div
          initial={shouldReduceMotion ? { opacity: 1, y: 0 } : { opacity: 0, y: 18 }}
          animate={isFadingOut ? { opacity: 0, y: shouldReduceMotion ? 0 : -6 } : { opacity: 1, y: 0 }}
          transition={{ duration: 0.55, delay: shouldReduceMotion ? 0 : 0.12, ease: [0.22, 1, 0.36, 1] }}
          className="mx-auto flex max-w-2xl flex-col items-center text-center"
        >
          <p className="text-[11px] font-semibold uppercase tracking-[0.26em] text-amber-300/90 sm:text-xs">
            ደብረ ገነት ቅዱስ መርቆሬዎስ ሰንበት ትምህርት ቤት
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

          {/* Subtle golden 4-second progress accent bar */}
          <div className="mt-5 h-0.5 w-40 overflow-hidden rounded-full bg-white/15">
            <motion.div
              initial={{ scaleX: 0 }}
              animate={{ scaleX: 1 }}
              transition={{ duration: 3.95, ease: 'linear' }}
              className="h-full w-full origin-left bg-gradient-to-r from-amber-400 via-amber-200 to-amber-400"
            />
          </div>
        </motion.div>
      </div>
    </motion.div>
  );
}
