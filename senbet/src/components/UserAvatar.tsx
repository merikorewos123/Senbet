import React from 'react';
import { isSafeAvatarDataUrl } from '../utils/imageCompress';

interface UserAvatarProps {
  src?: string | null;
  name?: string | null;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
}

const SIZE_CLASSES: Record<NonNullable<UserAvatarProps['size']>, string> = {
  xs: 'h-6 w-6 text-[10px]',
  sm: 'h-8 w-8 text-xs',
  md: 'h-9 w-9 text-xs',
  lg: 'h-12 w-12 text-base',
  xl: 'h-20 w-20 text-2xl',
};

const PALETTE = [
  'bg-amber-500/25 text-amber-100 border-amber-300/40',
  'bg-emerald-500/25 text-emerald-100 border-emerald-300/40',
  'bg-sky-500/25 text-sky-100 border-sky-300/40',
  'bg-indigo-500/25 text-indigo-100 border-indigo-300/40',
  'bg-rose-500/25 text-rose-100 border-rose-300/40',
];

function getInitials(name?: string | null): string {
  const clean = String(name || '').trim();
  if (!clean) return '?';
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 1).toUpperCase();
  return `${parts[0].slice(0, 1)}${parts[1].slice(0, 1)}`.toUpperCase();
}

function getToneIndex(name?: string | null): number {
  const str = String(name || '');
  let hash = 0;
  for (let i = 0; i < str.length; i++) hash = (hash * 31 + str.charCodeAt(i)) >>> 0;
  return hash % PALETTE.length;
}

export function UserAvatar({ src, name, size = 'md', className = '' }: UserAvatarProps) {
  const sizeCls = SIZE_CLASSES[size];
  const validSrc = isSafeAvatarDataUrl(src) ? src : null;

  if (validSrc) {
    return (
      <img
        src={validSrc}
        alt={name || 'Profile'}
        loading="lazy"
        decoding="async"
        className={`${sizeCls} shrink-0 rounded-full object-cover border border-white/25 bg-slate-900/60 ${className}`}
      />
    );
  }

  const tone = PALETTE[getToneIndex(name)];
  return (
    <span
      aria-label={name || 'Profile'}
      className={`${sizeCls} ${tone} inline-flex shrink-0 items-center justify-center rounded-full border font-bold select-none ${className}`}
    >
      {getInitials(name)}
    </span>
  );
}
