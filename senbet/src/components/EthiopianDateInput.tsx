import React, { useEffect, useState } from 'react';
import { Calendar, ChevronDown, ChevronLeft, ChevronRight, X } from 'lucide-react';
import {
  ETHIOPIAN_MONTHS,
  ethiopianToIso,
  formatEtMonthKeyParts,
  formatEtNumericParts,
  getCurrentEthiopianParts,
  getDaysInEthiopianMonth,
  isEthiopianLeapYear,
  isValidEthiopianDate,
  parseEthiopianDateString,
  parseEthiopianMonthKey,
  toEthiopianDate,
} from '../utils/ethiopianCalendar';

interface EthiopianDateInputProps {
  value: string; // ISO string 'YYYY-MM-DD', 'DD/MM/YYYY', or '' when allowClear
  onChange: (isoDate: string) => void;
  name?: string;
  allowClear?: boolean;
  className?: string;
  ariaLabel?: string;
}

export { ethiopianToIso } from '../utils/ethiopianCalendar';

export function EthiopianDateInput({
  value,
  onChange,
  name,
  allowClear = false,
  className = '',
  ariaLabel,
}: EthiopianDateInputProps) {
  const todayEt = getCurrentEthiopianParts();
  const isCleared = allowClear && !String(value || '').trim();
  const initialEt = isCleared ? todayEt : toEthiopianDate(value || new Date());

  const [day, setDay] = useState<number>(initialEt.day);
  const [month, setMonth] = useState<number>(initialEt.month);
  const [year, setYear] = useState<number>(initialEt.year);
  const [mode, setMode] = useState<'picker' | 'text'>('picker');
  const [textInput, setTextInput] = useState<string>(
    isCleared ? '' : formatEtNumericParts(initialEt.year, initialEt.month, initialEt.day)
  );
  const [validationError, setValidationError] = useState('');

  useEffect(() => {
    const raw = String(value || '').trim();
    if (allowClear && !raw) {
      setTextInput('');
      setValidationError('');
      return;
    }
    if (!raw) return;
    const parsed = toEthiopianDate(raw);
    setDay(parsed.day);
    setMonth(parsed.month);
    setYear(parsed.year);
    setTextInput(formatEtNumericParts(parsed.year, parsed.month, parsed.day));
    setValidationError('');
  }, [value, allowClear]);

  const maxD = getDaysInEthiopianMonth(year, month);

  const updateFromParts = (newD: number, newM: number, newY: number) => {
    const safeY = Math.max(1900, Math.min(2300, Math.trunc(newY || todayEt.year)));
    const safeM = Math.max(1, Math.min(13, Math.trunc(newM || 1)));
    const maxAllowed = getDaysInEthiopianMonth(safeY, safeM);
    const clampedD = Math.max(1, Math.min(Math.trunc(newD || 1), maxAllowed));
    setDay(clampedD);
    setMonth(safeM);
    setYear(safeY);
    setTextInput(formatEtNumericParts(safeY, safeM, clampedD));
    setValidationError('');
    onChange(ethiopianToIso(safeY, safeM, clampedD));
  };

  const handleTextChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const txt = e.target.value;
    setTextInput(txt);
    if (allowClear && !txt.trim()) {
      setValidationError('');
      onChange('');
      return;
    }
    const match = txt.trim().match(/^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4})$/);
    if (!match) {
      setValidationError('ቅርጸቱ DD/MM/YYYY መሆን አለበት (ለምሳሌ 07/04/2019)');
      return;
    }
    const d = Number(match[1]);
    const m = Number(match[2]);
    const y = Number(match[3]);
    if (m < 1 || m > 13) {
      setValidationError('ወር ከ1 እስከ 13 (ጳጉሜ) ብቻ መሆን አለበት።');
      return;
    }
    const maxAllowed = getDaysInEthiopianMonth(y, m);
    if (!isValidEthiopianDate(y, m, d)) {
      setValidationError(
        m === 13
          ? `ጳጉሜ በ${y} ዓ.ም ከ1 እስከ ${maxAllowed} ቀናት ብቻ አላት።`
          : `ቀን ከ1 እስከ ${maxAllowed} ብቻ መሆን አለበት።`
      );
      return;
    }
    const parsed = parseEthiopianDateString(txt);
    if (parsed) {
      setDay(parsed.day);
      setMonth(parsed.month);
      setYear(parsed.year);
      setValidationError('');
      onChange(ethiopianToIso(parsed.year, parsed.month, parsed.day));
    }
  };

  return (
    <div className={`inline-flex flex-col gap-1 ${className}`}>
      {name && <input type="hidden" name={name} value={value || ''} />}
      {mode === 'picker' ? (
        <div className="flex flex-wrap items-center gap-1 font-mono text-xs">
          <select
            value={isCleared ? '' : day}
            onChange={(e) => {
              const chosen = Number(e.target.value);
              if (!chosen && allowClear) {
                onChange('');
                return;
              }
              updateFromParts(chosen || 1, month, year);
            }}
            aria-label={ariaLabel ? `${ariaLabel} ቀን` : 'ቀን (Day)'}
            className="rounded-lg border border-white/20 bg-slate-900/90 px-2 py-1.5 text-white focus:outline-none focus:ring-1 focus:ring-amber-300"
          >
            {allowClear && <option value="">-- ቀን --</option>}
            {Array.from({ length: maxD }, (_, i) => i + 1).map((d) => (
              <option key={d} value={d}>
                {String(d).padStart(2, '0')}
              </option>
            ))}
          </select>

          <span className="text-white/40">/</span>

          <select
            value={isCleared ? '' : month}
            onChange={(e) => {
              const chosen = Number(e.target.value);
              if (!chosen && allowClear) {
                onChange('');
                return;
              }
              updateFromParts(isCleared ? 1 : day, chosen || 1, year);
            }}
            aria-label={ariaLabel ? `${ariaLabel} ወር` : 'ወር (Month)'}
            className="rounded-lg border border-white/20 bg-slate-900/90 px-2 py-1.5 text-white focus:outline-none focus:ring-1 focus:ring-amber-300"
          >
            {allowClear && <option value="">-- ወር --</option>}
            {ETHIOPIAN_MONTHS.map((mName, idx) => {
              const mNum = idx + 1;
              return (
                <option key={mNum} value={mNum}>
                  {String(mNum).padStart(2, '0')} - {mName}
                </option>
              );
            })}
          </select>

          <span className="text-white/40">/</span>

          <input
            type="number"
            value={isCleared ? '' : year}
            placeholder={String(todayEt.year)}
            min={1900}
            max={2300}
            onChange={(e) => {
              const yNum = parseInt(e.target.value, 10);
              if (!Number.isNaN(yNum) && yNum >= 1900 && yNum <= 2300) {
                updateFromParts(isCleared ? 1 : day, isCleared ? 1 : month, yNum);
              }
            }}
            aria-label={ariaLabel ? `${ariaLabel} ዓ.ም` : 'ዓመተ ምሕረት (Year)'}
            className="w-[4.5rem] rounded-lg border border-white/20 bg-slate-900/90 px-2 py-1.5 text-center text-white focus:outline-none focus:ring-1 focus:ring-amber-300"
          />

          <button
            type="button"
            onClick={() => setMode('text')}
            title="በቁጥር ቀጥታ ለመጻፍ (DD/MM/YYYY)"
            aria-label="በDD/MM/YYYY ቀጥታ ለመጻፍ"
            className="rounded-lg border border-white/15 bg-white/5 p-1.5 text-amber-300 hover:bg-white/10"
          >
            <Calendar className="h-3.5 w-3.5" />
          </button>

          {allowClear && !isCleared && (
            <button
              type="button"
              onClick={() => onChange('')}
              title="ቀኑን አጽዳ"
              aria-label="ቀኑን አጽዳ"
              className="rounded-lg border border-white/15 bg-white/5 p-1.5 text-white/70 hover:bg-white/10 hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1">
          <input
            type="text"
            value={textInput}
            onChange={handleTextChange}
            placeholder="DD/MM/YYYY (07/04/2019)"
            aria-label={ariaLabel || 'የኢትዮጵያ ቀን ቀጥታ ማስገቢያ (DD/MM/YYYY)'}
            className="w-40 rounded-lg border border-white/20 bg-slate-900/90 px-2.5 py-1.5 font-mono text-xs text-white focus:outline-none focus:ring-1 focus:ring-amber-300"
          />
          <button
            type="button"
            onClick={() => setMode('picker')}
            title="በዝርዝር (Dropdown) ለመምረጥ"
            aria-label="በዝርዝር ለመምረጥ"
            className="rounded-lg border border-white/15 bg-white/5 p-1.5 text-amber-300 hover:bg-white/10"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
          {allowClear && !isCleared && (
            <button
              type="button"
              onClick={() => {
                setTextInput('');
                setValidationError('');
                onChange('');
              }}
              title="ቀኑን አጽዳ"
              aria-label="ቀኑን አጽዳ"
              className="rounded-lg border border-white/15 bg-white/5 p-1.5 text-white/70 hover:bg-white/10 hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}
      {validationError && <span className="text-[10px] text-rose-300">{validationError}</span>}
    </div>
  );
}

interface EthiopianMonthInputProps {
  value: string; // Ethiopian 'YYYY-MM' (months 01..13)
  onChange: (etMonthKey: string) => void;
  className?: string;
  ariaLabel?: string;
}

export function EthiopianMonthInput({
  value,
  onChange,
  className = '',
  ariaLabel = 'የኢትዮጵያ ወር እና ዓመተ ምሕረት መምረጫ',
}: EthiopianMonthInputProps) {
  const currentEt = getCurrentEthiopianParts();
  const parsed = parseEthiopianMonthKey(value) || {
    year: currentEt.year,
    month: currentEt.month,
  };

  const yearOptions: number[] = [];
  const startYear = Math.min(parsed.year, currentEt.year) - 4;
  const endYear = Math.max(parsed.year, currentEt.year) + 4;
  for (let y = startYear; y <= endYear; y++) {
    yearOptions.push(y);
  }

  const stepMonth = (delta: number) => {
    let nextM = parsed.month + delta;
    let nextY = parsed.year;
    if (nextM > 13) {
      nextM = 1;
      nextY += 1;
    } else if (nextM < 1) {
      nextM = 13;
      nextY -= 1;
    }
    onChange(formatEtMonthKeyParts(nextY, nextM));
  };

  const daysInSelected =
    parsed.month === 13 ? (isEthiopianLeapYear(parsed.year) ? 6 : 5) : 30;

  return (
    <div
      className={`inline-flex flex-wrap items-center gap-1.5 rounded-xl border border-white/20 bg-slate-900/80 px-2 py-1 text-xs ${className}`}
      role="group"
      aria-label={ariaLabel}
    >
      <button
        type="button"
        onClick={() => stepMonth(-1)}
        title="ያለፈው ወር"
        aria-label="ያለፈው ወር"
        className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-white/15 bg-white/5 text-white/80 hover:bg-white/15 hover:text-white"
      >
        <ChevronLeft className="h-3.5 w-3.5" />
      </button>

      <select
        value={parsed.month}
        onChange={(e) => onChange(formatEtMonthKeyParts(parsed.year, Number(e.target.value)))}
        aria-label="የኢትዮጵያ ወር (1-13)"
        className="rounded-lg border border-white/20 bg-slate-950/90 px-2.5 py-1.5 font-medium text-white focus:outline-none focus:ring-1 focus:ring-amber-300"
      >
        {ETHIOPIAN_MONTHS.map((mName, idx) => {
          const mNum = idx + 1;
          return (
            <option key={mNum} value={mNum}>
              {String(mNum).padStart(2, '0')} · {mName}
            </option>
          );
        })}
      </select>

      <select
        value={parsed.year}
        onChange={(e) => onChange(formatEtMonthKeyParts(Number(e.target.value), parsed.month))}
        aria-label="ዓመተ ምሕረት"
        className="rounded-lg border border-white/20 bg-slate-950/90 px-2.5 py-1.5 font-mono text-white focus:outline-none focus:ring-1 focus:ring-amber-300"
      >
        {yearOptions.map((y) => (
          <option key={y} value={y}>
            {y} ዓ.ም
          </option>
        ))}
      </select>

      <button
        type="button"
        onClick={() => stepMonth(1)}
        title="ቀጣዩ ወር"
        aria-label="ቀጣዩ ወር"
        className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-white/15 bg-white/5 text-white/80 hover:bg-white/15 hover:text-white"
      >
        <ChevronRight className="h-3.5 w-3.5" />
      </button>

      <span className="hidden px-1.5 text-[11px] font-medium text-amber-200 sm:inline">
        {ETHIOPIAN_MONTHS[parsed.month - 1]} {parsed.year} ዓ.ም ({daysInSelected} ቀን)
      </span>
    </div>
  );
}
