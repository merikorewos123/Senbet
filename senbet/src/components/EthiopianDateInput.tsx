import React, { useState } from 'react';
import { Calendar, ChevronDown } from 'lucide-react';
import { toEthiopianDate, type EthiopianDateParts } from '../utils/school';

interface EthiopianDateInputProps {
  value: string; // ISO string 'YYYY-MM-DD' or 'DD/MM/YYYY' or Ethiopian parts representation
  onChange: (isoOrFormatted: string) => void;
  className?: string;
  ariaLabel?: string;
}

const ETHIOPIAN_MONTH_NAMES = [
  'መስከረም',
  'ጥቅምት',
  'ኅዳር',
  'ታኅሣሥ',
  'ጥር',
  'የካቲት',
  'መጋቢት',
  'ሚያዝያ',
  'ግንቦት',
  'ሰኔ',
  'ሐምሌ',
  'ነሐሴ',
  'ጳጉሜ',
];

function jdnToGregorian(jdn: number): { year: number; month: number; day: number } {
  const f = jdn + 1401 + Math.floor((Math.floor((4 * jdn + 274277) / 146097) * 3) / 4) - 38;
  const e = 4 * f + 3;
  const h = Math.floor((e % 1461) / 4) * 5 + 2;
  const day = Math.floor((h % 153) / 5) + 1;
  const month = ((Math.floor(h / 153) + 2) % 12) + 1;
  const year = Math.floor(e / 1461) - 4716 + Math.floor((12 - month) / 12);
  return { year, month, day };
}

function ethiopianToJdn(year: number, month: number, day: number): number {
  const JD_ETHIOPIC_EPOCH = 1724221;
  return JD_ETHIOPIC_EPOCH + 365 * (year - 1) + Math.floor(year / 4) + 30 * (month - 1) + (day - 1);
}

export function ethiopianToIso(etYear: number, etMonth: number, etDay: number): string {
  try {
    const jdn = ethiopianToJdn(etYear, etMonth, etDay);
    const g = jdnToGregorian(jdn);
    const mm = String(g.month).padStart(2, '0');
    const dd = String(g.day).padStart(2, '0');
    return `${g.year}-${mm}-${dd}`;
  } catch {
    const today = new Date();
    return today.toISOString().slice(0, 10);
  }
}

export function EthiopianDateInput({ value, onChange, className = '', ariaLabel }: EthiopianDateInputProps) {
  // Parse initial value
  const initialEt = toEthiopianDate(value || new Date());
  const [day, setDay] = useState<number>(initialEt.day);
  const [month, setMonth] = useState<number>(initialEt.month);
  const [year, setYear] = useState<number>(initialEt.year);
  const [mode, setMode] = useState<'picker' | 'text'>('picker');
  const [textInput, setTextInput] = useState(`${initialEt.day}/${initialEt.month}/${initialEt.year}`);

  const maxDaysInMonth = (y: number, m: number) => {
    if (m >= 1 && m <= 12) return 30;
    if (m === 13) {
      // Leap year if (year + 1) % 4 === 0 or year % 4 === 3
      return y % 4 === 3 ? 6 : 5;
    }
    return 30;
  };

  const updateFromParts = (newD: number, newM: number, newY: number) => {
    const maxD = maxDaysInMonth(newY, newM);
    const clampedD = Math.max(1, Math.min(newD, maxD));
    setDay(clampedD);
    setMonth(newM);
    setYear(newY);
    setTextInput(`${clampedD}/${newM}/${newY}`);
    const iso = ethiopianToIso(newY, newM, clampedD);
    onChange(iso);
  };

  const handleTextChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const txt = e.target.value;
    setTextInput(txt);
    const parts = txt.split(/[/.-]/).map((p) => parseInt(p.trim(), 10));
    if (parts.length === 3 && !Number.isNaN(parts[0]) && !Number.isNaN(parts[1]) && !Number.isNaN(parts[2])) {
      const [d, m, y] = parts;
      if (m >= 1 && m <= 13 && y >= 1900 && y <= 2200) {
        const maxD = maxDaysInMonth(y, m);
        if (d >= 1 && d <= maxD) {
          setDay(d);
          setMonth(m);
          setYear(y);
          onChange(ethiopianToIso(y, m, d));
        }
      }
    }
  };

  return (
    <div className={`inline-flex items-center gap-1.5 ${className}`}>
      {mode === 'picker' ? (
        <div className="flex items-center gap-1 font-mono text-xs">
          <select
            value={day}
            onChange={(e) => updateFromParts(Number(e.target.value), month, year)}
            aria-label="ቀን (Day)"
            className="rounded-lg border border-white/20 bg-slate-900/90 px-2 py-1.5 text-white focus:outline-none focus:ring-1 focus:ring-amber-300"
          >
            {Array.from({ length: maxDaysInMonth(year, month) }, (_, i) => i + 1).map((d) => (
              <option key={d} value={d}>
                {d} ቀን
              </option>
            ))}
          </select>

          <span className="text-white/40">/</span>

          <select
            value={month}
            onChange={(e) => updateFromParts(day, Number(e.target.value), year)}
            aria-label="ወር (Month)"
            className="rounded-lg border border-white/20 bg-slate-900/90 px-2 py-1.5 text-white focus:outline-none focus:ring-1 focus:ring-amber-300"
          >
            {ETHIOPIAN_MONTH_NAMES.map((mName, idx) => {
              const mNum = idx + 1;
              return (
                <option key={mNum} value={mNum}>
                  {mNum} - {mName}
                </option>
              );
            })}
          </select>

          <span className="text-white/40">/</span>

          <input
            type="number"
            value={year}
            min={1900}
            max={2200}
            onChange={(e) => {
              const yNum = parseInt(e.target.value, 10);
              if (!Number.isNaN(yNum)) updateFromParts(day, month, yNum);
            }}
            aria-label="ዓመተ ምህረት (Year)"
            className="w-16 rounded-lg border border-white/20 bg-slate-900/90 px-2 py-1.5 text-center text-white focus:outline-none focus:ring-1 focus:ring-amber-300"
          />

          <button
            type="button"
            onClick={() => setMode('text')}
            title="በቁጥር ቀጥታ ለመጻፍ (DD/MM/YYYY)"
            className="ml-1 rounded-lg border border-white/15 bg-white/5 p-1.5 text-amber-300 hover:bg-white/10"
          >
            <Calendar className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : (
        <div className="flex items-center gap-1">
          <input
            type="text"
            value={textInput}
            onChange={handleTextChange}
            placeholder="DD/MM/YYYY (25/4/2019)"
            aria-label={ariaLabel || 'የኢትዮጵያ ቀን ቀጥታ ማስገቢያ'}
            className="w-36 rounded-lg border border-white/20 bg-slate-900/90 px-2.5 py-1.5 font-mono text-xs text-white focus:outline-none focus:ring-1 focus:ring-amber-300"
          />
          <button
            type="button"
            onClick={() => setMode('picker')}
            title="በዝርዝር (Dropdown) ለመምረጥ"
            className="rounded-lg border border-white/15 bg-white/5 p-1.5 text-amber-300 hover:bg-white/10"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
