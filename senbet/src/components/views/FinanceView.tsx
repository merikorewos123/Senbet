import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Download,
  FileClock,
  Landmark,
  Plus,
  Printer,
  RotateCcw,
  Search,
  TrendingDown,
  TrendingUp,
  Wallet,
  X,
} from 'lucide-react';
import { apiFetch, uploadOriginalAndTelegramSegments } from '../../utils/api';
import {
  formatEthiopianDateTime,
  formatEthiopianMonthLabel,
  formatEthiopianNumeric,
  formatEthiopianReadable,
  getTodayIsoEat,
  toEthiopianMonthKey,
} from '../../utils/ethiopianCalendar';
import { EthiopianDateInput, EthiopianMonthInput } from '../EthiopianDateInput';
import { exportUniversal, type UniversalExportFormat } from '../../utils/universalExport';
import { hasDelegatedPermission } from '../../utils/school';
import type {
  AuditLogEntry,
  FinanceAccount,
  FinanceCategory,
  FinanceTransaction,
  MemberContribution,
  SystemSettings,
  UserRecord,
} from '../../types';

interface FinanceData {
  accounts: FinanceAccount[];
  categories: FinanceCategory[];
  transactions: FinanceTransaction[];
  contributions: MemberContribution[];
  auditLogs?: AuditLogEntry[];
  summary: { totalIncome: number; totalExpenses: number; balance: number };
  month: string;
  canWrite: boolean;
}

const FALLBACK_CATEGORY_LABELS: Record<string, string> = {
  monthly_contribution: 'ወርሃዊ መዋጮ',
  donation: 'ስጦታ',
  event_income: 'የበዓል ገቢ',
  materials: 'የትምህርት ቁሳቁስ',
  other: 'ሌላ',
};

const money = (value: number) =>
  new Intl.NumberFormat('en-ET', {
    style: 'currency',
    currency: 'ETB',
    maximumFractionDigits: 2,
  }).format(value || 0);

const todayIso = () => getTodayIsoEat();

export function FinanceView({
  currentUser,
  systemSettings,
}: {
  currentUser: UserRecord;
  systemSettings?: SystemSettings;
}) {
  const [data, setData] = useState<FinanceData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [month, setMonth] = useState(() => toEthiopianMonthKey());
  const [txDate, setTxDate] = useState(() => todayIso());
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [search, setSearch] = useState('');

  // Forms
  const [formOpen, setFormOpen] = useState(false);
  const [accountFormOpen, setAccountFormOpen] = useState(false);
  const [newAccountName, setNewAccountName] = useState('');
  const [newAccountType, setNewAccountType] = useState<'cash' | 'bank' | 'mobile'>('cash');
  const [reversingTx, setReversingTx] = useState<FinanceTransaction | null>(null);
  const [reverseReason, setReverseReason] = useState('የመዝገብ ማስተካከያ');
  const [showAuditLogs, setShowAuditLogs] = useState(false);

  const [saving, setSaving] = useState(false);
  const [receipt, setReceipt] = useState<File | null>(null);
  const [receiptStatus, setReceiptStatus] = useState('');
  const [contributionAmounts, setContributionAmounts] = useState<Record<number, string>>({});
  const [exportingFormat, setExportingFormat] = useState<UniversalExportFormat | null>(null);

  const canWrite =
    data?.canWrite !== undefined
      ? data.canWrite
      : currentUser.role === 'accountant' ||
        currentUser.role === 'head' ||
        hasDelegatedPermission(currentUser, 'finance');
  const allowUniversalExport = systemSettings?.universal_exports !== false;

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({ month });
      if (from) params.set('from', from);
      if (to) params.set('to', to);
      if (typeFilter) params.set('type', typeFilter);
      if (categoryFilter) params.set('category', categoryFilter);
      const result = await apiFetch<FinanceData>(`/api/finance?${params.toString()}`);
      setData(result);
      setContributionAmounts(
        Object.fromEntries(
          result.contributions.map((item) => [item.memberId, item.amount ? String(item.amount) : ''])
        )
      );
    } catch (err: any) {
      setError(err.message || 'የሂሳብ መረጃን ማምጣት አልተቻለም።');
    } finally {
      setLoading(false);
    }
  }, [month, from, to, typeFilter, categoryFilter]);

  useEffect(() => {
    load();
  }, [load]);

  const categoryLabelMap = useMemo(() => {
    const map: Record<string, string> = { ...FALLBACK_CATEGORY_LABELS };
    for (const c of data?.categories || []) {
      map[c.id] = c.name;
    }
    return map;
  }, [data?.categories]);

  const accountLabelMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const a of data?.accounts || []) {
      map[a.id] = a.name;
    }
    return map;
  }, [data?.accounts]);

  const visibleTransactions = useMemo(
    () =>
      (data?.transactions || []).filter((item) => {
        if (!search.trim()) return true;
        const q = search.toLowerCase();
        return [
          item.description,
          item.partyName,
          item.id,
          item.txCode,
          categoryLabelMap[item.category] || item.category,
        ].some((v) => String(v || '').toLowerCase().includes(q));
      }),
    [data?.transactions, search, categoryLabelMap]
  );

  async function handleCreateAccount(e: React.FormEvent) {
    e.preventDefault();
    if (!canWrite || !newAccountName.trim()) return;
    setError('');
    setNotice('');
    try {
      await apiFetch('/api/finance/accounts', {
        method: 'POST',
        body: JSON.stringify({ name: newAccountName.trim(), accountType: newAccountType }),
      });
      setNewAccountName('');
      setAccountFormOpen(false);
      setNotice('አዲስ የገንዘብ መያዣ ሂሳብ ተከፍቷል።');
      await load();
    } catch (err: any) {
      setError(err.message || 'ሂሳቡን መክፈት አልተቻለም።');
    }
  }

  async function saveTransaction(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canWrite) return;
    const form = new FormData(event.currentTarget);
    setSaving(true);
    setError('');
    setNotice('');
    try {
      let receiptUploadId: string | undefined;
      if (receipt) {
        setReceiptStatus('ደረሰኙን በመጫን ላይ...');
        const stored = await uploadOriginalAndTelegramSegments(
          receipt,
          (percent) => setReceiptStatus(`ደረሰኙን ወደ Telegram በመጫን ላይ... ${percent}%`),
          { storageMode: 'teledrive', allowLargeTeledrive: true }
        );
        receiptUploadId = stored.uploadId;
      }
      const selectedTxDate = String(form.get('transactionDate') || txDate || todayIso());
      const amount = Number(form.get('amount'));
      const categoryVal = String(form.get('category') || 'other');
      const payload: any = {
        type: String(form.get('type')) as 'income' | 'expense',
        category: categoryVal,
        categoryId: categoryVal,
        accountId: String(form.get('accountId') || data?.accounts?.[0]?.id || 'acc_cash'),
        amount,
        amountCents: Math.round(amount * 100),
        description: String(form.get('description') || ''),
        partyName: String(form.get('partyName') || ''),
        memberId: String(form.get('memberId') || '') || null,
        transactionDate: selectedTxDate,
        dateEt: formatEthiopianNumeric(selectedTxDate),
        requireApproval: form.get('requireApproval') === 'on',
      };
      if (receiptUploadId) payload.receiptUploadId = receiptUploadId;
      const res = await apiFetch<{ txCode?: string }>('/api/finance/transactions', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setNotice(`አዲስ የሂሳብ መዝገብ (${res.txCode || 'TX'}) ተመዝግቧል።`);
      setReceipt(null);
      setReceiptStatus('');
      setTxDate(todayIso());
      setFormOpen(false);
      await load();
    } catch (err: any) {
      setError(err.message || 'መዝገቡን ማስቀመጥ አልተቻለም።');
    } finally {
      setSaving(false);
      setReceiptStatus('');
    }
  }

  async function approveTransaction(item: FinanceTransaction) {
    if (!canWrite) return;
    setError('');
    setNotice('');
    try {
      await apiFetch(`/api/finance/transactions/${item.id}/approve`, { method: 'POST' });
      setNotice(`ግብይት ${item.txCode || item.id} ጸድቋል።`);
      await load();
    } catch (err: any) {
      setError(err.message || 'ግብይቱን ማጽደቅ አልተቻለም።');
    }
  }

  async function submitReverseTransaction(e: React.FormEvent) {
    e.preventDefault();
    if (!canWrite || !reversingTx) return;
    setError('');
    setNotice('');
    try {
      const res = await apiFetch<{ reversalCode?: string }>(
        `/api/finance/transactions/${reversingTx.id}/reverse`,
        {
          method: 'POST',
          body: JSON.stringify({ reason: reverseReason.trim() || 'የመዝገብ ማስተካከያ' }),
        }
      );
      setNotice(`ግብይቱ በተቃራኒ ማስተካከያ (${res.reversalCode || 'REV'}) ተስተካክሏል።`);
      setReversingTx(null);
      setReverseReason('የመዝገብ ማስተካከያ');
      await load();
    } catch (err: any) {
      setError(err.message || 'ማስተካከያውን መፈጸም አልተቻለም።');
    }
  }

  async function setContribution(item: MemberContribution, status: 'paid' | 'unpaid') {
    if (!canWrite) return;
    const amount = Number(contributionAmounts[item.memberId] || item.amount || 0);
    if (status === 'paid' && (!Number.isFinite(amount) || amount <= 0)) {
      setError(`የ${item.memberName} መዋጮ መጠን ያስገቡ።`);
      return;
    }
    try {
      await apiFetch('/api/finance/contributions', {
        method: 'POST',
        body: JSON.stringify({ memberId: item.memberId, month, status, amount }),
      });
      setNotice(
        status === 'paid'
          ? `${item.memberName} መዋጮ ተመዝግቧል።`
          : `${item.memberName} መዋጮ ወደ ያልተከፈለ ተመልሷል።`
      );
      await load();
    } catch (err: any) {
      setError(err.message);
    }
  }

  async function handleExportLedger(format: UniversalExportFormat) {
    setError('');
    setExportingFormat(format);
    try {
      const today = todayIso();
      const todayEtNumeric = formatEthiopianNumeric(today);
      await exportUniversal({
        format,
        title: `የሰንበት ሂሳብ መዝገብ (${formatEthiopianMonthLabel(month)})`,
        meta: `ቀን፡ ${formatEthiopianReadable(today)} (${todayEtNumeric}) · ጠቅላላ ገቢ፡ ${money(
          data?.summary.totalIncome || 0
        )} · ጠቅላላ ወጪ፡ ${money(data?.summary.totalExpenses || 0)} · ቀሪ ሂሳብ፡ ${money(
          data?.summary.balance || 0
        )}`,
        headers: ['ኮድ', 'ቀን (ዓ.ም)', 'ዓይነት', 'ሂሳብ', 'ምድብ', 'መግለጫ', 'ከፋይ/ተከፋይ', 'መጠን (ETB)', 'ሁኔታ'],
        rows: visibleTransactions.map((t) => [
          t.txCode || t.id.slice(0, 8),
          formatEthiopianNumeric(t.transactionDate),
          t.type === 'income' ? 'ገቢ' : 'ወጪ',
          accountLabelMap[t.accountId || ''] || t.accountId || 'ካዝና',
          categoryLabelMap[t.category] || t.category,
          t.description || '—',
          t.partyName || '—',
          t.amount.toFixed(2),
          t.status === 'approved' ? 'ጸድቋል' : t.status === 'pending' ? 'Pending' : 'ተሰርዟል (Void)',
        ]),
        filenameBase: `senbet-finance-${month}-${todayEtNumeric.replace(/\//g, '-')}`,
      });
      setNotice(`የሂሳብ ሪፖርቱ በ${format.toUpperCase()} ተዘጋጅቶ ወርዷል።`);
    } catch (err: any) {
      setError(err?.message || 'ፋይሉን ማውረድ አልተቻለም።');
    } finally {
      setExportingFormat(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-white">ሂሳብ · Immutable Finance Ledger</h2>
          <p className="mt-1 text-xs text-white/65">
            {canWrite
              ? 'በሳንቲም ትክክለኛነት የተገነባ የገቢና ወጪ መዝገብ (ስህተት ሲኖር በተቃራኒ Reversal ብቻ ይታረማል)'
              : 'የፋይናንስ ማጠቃለያና ኦዲት ሪፖርቶች (ለምክትል ሀላፊ Read-only እይታ)'}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            onClick={() => handleExportLedger('pdf')}
            disabled={exportingFormat !== null}
            type="button"
            className="glass-btn-secondary"
          >
            <Download className="h-3.5 w-3.5" /> PDF
          </button>
          {allowUniversalExport && (
            <>
              <button
                onClick={() => handleExportLedger('docx')}
                disabled={exportingFormat !== null}
                type="button"
                className="glass-btn-secondary"
              >
                <Download className="h-3.5 w-3.5" /> DOCX
              </button>
              <button
                onClick={() => handleExportLedger('xlsx')}
                disabled={exportingFormat !== null}
                type="button"
                className="glass-btn-secondary"
              >
                <Download className="h-3.5 w-3.5" /> XLSX
              </button>
            </>
          )}
          <button onClick={() => window.print()} type="button" className="glass-btn-secondary">
            <Printer className="h-3.5 w-3.5" /> አትም
          </button>
          {canWrite && (
            <>
              <button
                onClick={() => setAccountFormOpen((v) => !v)}
                type="button"
                className="glass-btn-secondary"
              >
                <Landmark className="h-3.5 w-3.5" /> አዲስ ሂሳብ ክፈት
              </button>
              <button onClick={() => setFormOpen(true)} type="button" className="glass-btn-primary">
                <Plus className="h-3.5 w-3.5" /> አዲስ ግብይት መዝግብ
              </button>
            </>
          )}
        </div>
      </div>

      {notice && (
        <div className="rounded-xl border border-emerald-400/30 bg-emerald-950/50 p-3 text-xs text-emerald-100">
          {notice}
        </div>
      )}
      {error && (
        <div className="rounded-xl border border-red-400/30 bg-red-950/50 p-3 text-xs text-red-100">
          {error}
        </div>
      )}

      {/* Accounts Strip */}
      {(data?.accounts?.length || 0) > 0 && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {data!.accounts.map((acc) => (
            <div key={acc.id} className="glass-card rounded-2xl p-4">
              <div className="flex items-center justify-between text-xs text-white/65">
                <span className="font-semibold text-white/85">{acc.name}</span>
                <span className="font-mono text-[10px] uppercase text-amber-200">{acc.accountType}</span>
              </div>
              <p className="mt-2 font-mono text-lg font-bold text-white tabular-nums">
                {money((acc.currentBalanceCents || 0) / 100)}
              </p>
            </div>
          ))}
        </div>
      )}

      {/* New Finance Account Form */}
      {accountFormOpen && canWrite && (
        <form onSubmit={handleCreateAccount} className="glass-card rounded-2xl p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-white">አዲስ የገንዘብ መያዣ ሂሳብ መፍጠሪያ (ካዝና / ባንክ)</h3>
            <button type="button" onClick={() => setAccountFormOpen(false)} className="rounded-full p-1.5 hover:bg-white/10">
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <input
              type="text"
              required
              value={newAccountName}
              onChange={(e) => setNewAccountName(e.target.value)}
              placeholder="ለምሳሌ፡ ንግድ ባንክ የመዝሙር ሂሳብ"
              className="glass-input px-3 py-2 text-xs sm:col-span-2"
            />
            <select
              value={newAccountType}
              onChange={(e) => setNewAccountType(e.target.value as 'cash' | 'bank' | 'mobile')}
              className="glass-input px-3 py-2 text-xs"
            >
              <option value="cash" className="bg-slate-900 text-white">ጥሬ ገንዘብ (Cash)</option>
              <option value="bank" className="bg-slate-900 text-white">ባንክ (Bank)</option>
              <option value="mobile" className="bg-slate-900 text-white">ሞባይል ባንኪንግ (Mobile)</option>
            </select>
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setAccountFormOpen(false)} className="glass-btn-secondary">
              ተወው
            </button>
            <button type="submit" className="glass-btn-primary">
              <Plus className="h-3.5 w-3.5" /> ሂሳቡን ክፈት
            </button>
          </div>
        </form>
      )}

      {/* Summary Cards */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="glass-card rounded-2xl p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs text-white/65">ጠቅላላ ገቢ</span>
            <TrendingUp className="h-5 w-5 text-emerald-300" />
          </div>
          <p className="mt-2 font-mono text-xl font-bold text-emerald-200 tabular-nums">
            {money(data?.summary.totalIncome || 0)}
          </p>
        </div>
        <div className="glass-card rounded-2xl p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs text-white/65">ጠቅላላ ወጪ</span>
            <TrendingDown className="h-5 w-5 text-rose-300" />
          </div>
          <p className="mt-2 font-mono text-xl font-bold text-rose-200 tabular-nums">
            {money(data?.summary.totalExpenses || 0)}
          </p>
        </div>
        <div className="glass-card rounded-2xl p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs text-white/65">ቀሪ ሂሳብ</span>
            <Wallet className="h-5 w-5 text-amber-300" />
          </div>
          <p className="mt-2 font-mono text-xl font-bold text-amber-200 tabular-nums">
            {money(data?.summary.balance || 0)}
          </p>
        </div>
      </div>

      {/* Create Transaction Form */}
      {formOpen && canWrite && (
        <form onSubmit={saveTransaction} className="glass-card rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-white/15 pb-3">
            <h3 className="font-bold text-white">አዲስ ገቢ / ወጪ መዝግብ</h3>
            <button type="button" onClick={() => setFormOpen(false)} className="rounded-full p-2 hover:bg-white/10">
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <label className="text-xs text-white/75">
              ዓይነት
              <select name="type" defaultValue="income" className="glass-input mt-1 w-full px-3 py-2">
                <option value="income" className="bg-slate-900 text-white">ገቢ / Income</option>
                <option value="expense" className="bg-slate-900 text-white">ወጪ / Expense</option>
              </select>
            </label>
            <label className="text-xs text-white/75">
              ሂሳብ (ካዝና / ባንክ)
              <select name="accountId" defaultValue={data?.accounts?.[0]?.id || 'acc_cash'} className="glass-input mt-1 w-full px-3 py-2">
                {(data?.accounts || []).map((a) => (
                  <option key={a.id} value={a.id} className="bg-slate-900 text-white">
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs text-white/75">
              ምድብ
              <select name="category" className="glass-input mt-1 w-full px-3 py-2">
                {(data?.categories || []).map((c) => (
                  <option key={c.id} value={c.id} className="bg-slate-900 text-white">
                    {c.name} ({c.txType === 'income' ? 'ገቢ' : 'ወጪ'})
                  </option>
                ))}
                {Object.entries(FALLBACK_CATEGORY_LABELS).map(([k, label]) => (
                  <option key={k} value={k} className="bg-slate-900 text-white">
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs text-white/75">
              መጠን (ብር / ETB)
              <input
                name="amount"
                type="number"
                min="0.01"
                step="0.01"
                required
                className="glass-input mt-1 w-full px-3 py-2 font-mono tabular-nums"
              />
            </label>
            <div className="text-xs text-white/75">
              <span>ቀን (DD/MM/YYYY)</span>
              <EthiopianDateInput
                name="transactionDate"
                value={txDate}
                onChange={setTxDate}
                ariaLabel="የግብይት ቀን"
                className="glass-input mt-1 w-full px-2.5 py-1.5"
              />
            </div>
            <label className="text-xs text-white/75">
              ከፋይ / ተከፋይ ስም
              <input name="partyName" className="glass-input mt-1 w-full px-3 py-2" placeholder="ስም" />
            </label>
            <label className="text-xs text-white/75">
              የአባል ID (አማራጭ)
              <input name="memberId" type="number" min="1" className="glass-input mt-1 w-full px-3 py-2 font-mono" />
            </label>
            <label className="text-xs text-white/75 sm:col-span-2">
              መግለጫ
              <textarea name="description" rows={2} className="glass-input mt-1 w-full px-3 py-2" />
            </label>
            <label className="text-xs text-white/75 sm:col-span-2">
              ደረሰኝ (PDF / Image - አማራጭ)
              <input
                type="file"
                accept=".pdf,image/*"
                onChange={(e) => setReceipt(e.target.files?.[0] || null)}
                className="mt-2 block w-full text-xs text-white/75"
              />
            </label>
            <label className="flex items-center gap-2 text-xs text-white/80 cursor-pointer pt-4">
              <input name="requireApproval" type="checkbox" className="h-3.5 w-3.5 rounded accent-amber-400" />
              <span>በPending ሁኔታ አስቀምጥ (ማጽደቅ ይጠይቅ)</span>
            </label>
          </div>
          {receiptStatus && <p className="text-xs text-amber-200">{receiptStatus}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setFormOpen(false)} className="glass-btn-secondary">
              ይቅር
            </button>
            <button disabled={saving} type="submit" className="glass-btn-primary">
              {saving ? 'በማስቀመጥ ላይ...' : 'አስቀምጥ'}
            </button>
          </div>
        </form>
      )}

      {/* Monthly Contributions */}
      <section className="glass-card rounded-2xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-bold text-white">የአባላት ወርሃዊ መዋጮ መከታተያ</h3>
            <p className="text-[11px] text-white/55">የተከፈለ መዋጮ በራስ-ሰር ወደ ገቢ መዝገብ ይጨመራል።</p>
          </div>
          <EthiopianMonthInput
            value={month}
            onChange={setMonth}
            ariaLabel="የወርሃዊ መዋጮ ወር እና ዓ.ም"
          />
        </div>
        {loading ? (
          <p className="py-4 text-center text-xs text-white/60">በመጫን ላይ...</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-white/60 border-b border-white/10">
                <tr>
                  <th className="px-2 py-2">አባል</th>
                  <th className="px-2 py-2">ክፍል</th>
                  <th className="px-2 py-2">መዋጮ (ብር)</th>
                  <th className="px-2 py-2">ሁኔታ</th>
                  {canWrite && <th className="px-2 py-2">ድርጊት</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10">
                {(data?.contributions || []).map((item) => (
                  <tr key={item.memberId}>
                    <td className="px-2 py-2 font-medium text-white">{item.memberName}</td>
                    <td className="px-2 py-2 text-white/60">
                      {item.grade ? `${item.grade}ኛ` : item.role === 'dept_member' ? 'የክፍል አባል' : '—'}
                    </td>
                    <td className="px-2 py-2 font-mono tabular-nums">
                      {canWrite ? (
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={contributionAmounts[item.memberId] ?? ''}
                          onChange={(e) =>
                            setContributionAmounts((prev) => ({ ...prev, [item.memberId]: e.target.value }))
                          }
                          className="glass-input w-28 px-2 py-1 font-mono"
                        />
                      ) : (
                        money(item.amount)
                      )}
                    </td>
                    <td className="px-2 py-2">
                      <span className={item.status === 'paid' ? 'text-emerald-300 font-semibold' : 'text-amber-200'}>
                        {item.status === 'paid' ? 'ተከፍሏል' : 'አልተከፈለም'}
                      </span>
                    </td>
                    {canWrite && (
                      <td className="px-2 py-2">
                        <button
                          onClick={() => setContribution(item, item.status === 'paid' ? 'unpaid' : 'paid')}
                          type="button"
                          className="rounded-lg border border-white/20 bg-white/10 px-2.5 py-1.5 text-[11px] text-white hover:bg-white/20"
                        >
                          {item.status === 'paid' ? 'ያልተከፈለ አድርግ' : 'ተከፍሏል ምልክት አድርግ'}
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
            {!data?.contributions.length && (
              <p className="py-5 text-center text-xs text-white/55">የተመዘገቡ ተማሪዎች / አባላት አልተገኙም።</p>
            )}
          </div>
        )}
      </section>

      {/* Immutable Ledger Table */}
      <section className="glass-card rounded-2xl p-4 space-y-3">
        <div className="flex flex-wrap items-end gap-2">
          <div className="text-[11px] text-white/65">
            <span>ከቀን (DD/MM/YYYY)</span>
            <EthiopianDateInput
              value={from}
              onChange={setFrom}
              allowClear
              ariaLabel="ከቀን"
              className="glass-input mt-1 block px-2 py-1"
            />
          </div>
          <div className="text-[11px] text-white/65">
            <span>እስከ ቀን (DD/MM/YYYY)</span>
            <EthiopianDateInput
              value={to}
              onChange={setTo}
              allowClear
              ariaLabel="እስከ ቀን"
              className="glass-input mt-1 block px-2 py-1"
            />
          </div>
          <label className="text-[11px] text-white/65">
            ዓይነት
            <select
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              className="glass-input mt-1 block px-2 py-1.5"
            >
              <option value="" className="bg-slate-900 text-white">ሁሉም</option>
              <option value="income" className="bg-slate-900 text-white">ገቢ</option>
              <option value="expense" className="bg-slate-900 text-white">ወጪ</option>
            </select>
          </label>
          <label className="text-[11px] text-white/65">
            ምድብ
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="glass-input mt-1 block px-2 py-1.5"
            >
              <option value="" className="bg-slate-900 text-white">ሁሉም</option>
              {Object.entries(categoryLabelMap).map(([key, label]) => (
                <option key={key} value={key} className="bg-slate-900 text-white">
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="relative min-w-[180px] flex-1 text-[11px] text-white/65">
            <Search className="absolute top-7 left-2 h-3.5 w-3.5 text-white/45" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="በኮድ፣ ስም ወይም መግለጫ ፈልግ..."
              className="glass-input mt-1 w-full py-1.5 pr-2 pl-7"
            />
          </label>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="text-white/60 border-b border-white/10">
              <tr>
                <th className="px-2 py-2">ኮድ</th>
                <th className="px-2 py-2">ቀን</th>
                <th className="px-2 py-2">ዓይነት</th>
                <th className="px-2 py-2">ሂሳብ / ምድብ</th>
                <th className="px-2 py-2">መግለጫ / ከፋይ</th>
                <th className="px-2 py-2 text-right">መጠን</th>
                <th className="px-2 py-2">ሁኔታ</th>
                <th className="px-2 py-2">ደረሰኝ</th>
                {canWrite && <th className="px-2 py-2 text-right">እርምጃ</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-white/10">
              {visibleTransactions.map((item) => {
                const isVoided = item.status === 'voided';
                return (
                  <tr key={item.id} className={isVoided ? 'opacity-60' : 'hover:bg-white/[0.03]'}>
                    <td className="px-2 py-2 font-mono text-[11px] text-amber-200 whitespace-nowrap">
                      {item.txCode || item.id.slice(0, 8)}
                    </td>
                    <td
                      className="px-2 py-2 font-mono text-white/80 whitespace-nowrap tabular-nums"
                      title={formatEthiopianReadable(item.transactionDate)}
                    >
                      {formatEthiopianNumeric(item.transactionDate)}
                    </td>
                    <td
                      className={
                        item.type === 'income'
                          ? 'px-2 py-2 text-emerald-300 font-semibold'
                          : 'px-2 py-2 text-rose-300 font-semibold'
                      }
                    >
                      {item.type === 'income' ? 'ገቢ' : 'ወጪ'}
                    </td>
                    <td className="px-2 py-2 text-white/80">
                      <p className="font-medium">{accountLabelMap[item.accountId || ''] || 'ካዝና'}</p>
                      <p className="text-[11px] text-white/60">{categoryLabelMap[item.category] || item.category}</p>
                    </td>
                    <td className="px-2 py-2">
                      <p className={`text-white ${isVoided ? 'line-through' : ''}`}>{item.description || '—'}</p>
                      {item.partyName && <p className="text-[11px] text-white/60">{item.partyName}</p>}
                    </td>
                    <td className="px-2 py-2 text-right font-mono font-semibold text-white tabular-nums">
                      {money(item.amount)}
                    </td>
                    <td className="px-2 py-2">
                      <span
                        className={`text-[11px] font-semibold ${
                          item.status === 'approved'
                            ? 'text-emerald-300'
                            : item.status === 'pending'
                            ? 'text-amber-300'
                            : 'text-rose-300'
                        }`}
                      >
                        {item.status === 'approved'
                          ? 'ጸድቋል'
                          : item.status === 'pending'
                          ? 'Pending'
                          : 'Voided'}
                      </span>
                    </td>
                    <td className="px-2 py-2">
                      {item.receiptFileName ? (
                        <a
                          className="text-amber-200 underline"
                          href={`/api/files/download?kind=finance&id=${item.id}`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {item.receiptFileName}
                        </a>
                      ) : (
                        '—'
                      )}
                    </td>
                    {canWrite && (
                      <td className="px-2 py-2 text-right">
                        <div className="inline-flex items-center gap-1">
                          {item.status === 'pending' && (
                            <button
                              onClick={() => approveTransaction(item)}
                              type="button"
                              title="አጽድቅ"
                              className="inline-flex items-center gap-1 rounded-lg border border-emerald-400/35 bg-emerald-500/20 px-2 py-1 text-[11px] text-emerald-100 hover:bg-emerald-500/35"
                            >
                              <CheckCircle2 className="h-3 w-3" />
                              <span>አጽድቅ</span>
                            </button>
                          )}
                          {item.status !== 'voided' && (
                            <button
                              onClick={() => {
                                setReversingTx(item);
                                setReverseReason('የመዝገብ ማስተካከያ');
                              }}
                              type="button"
                              title="በተቃራኒ ማስተካከያ አርም (Reversal)"
                              className="inline-flex items-center gap-1 rounded-lg border border-amber-400/35 bg-amber-500/15 px-2 py-1 text-[11px] text-amber-100 hover:bg-amber-500/30"
                            >
                              <RotateCcw className="h-3 w-3" />
                              <span>አርም</span>
                            </button>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!loading && visibleTransactions.length === 0 && (
            <p className="py-6 text-center text-xs text-white/55">የሂሳብ መዝገብ አልተገኘም።</p>
          )}
        </div>
      </section>

      {/* Finance Audit Logs Toggle */}
      <section className="glass-card rounded-2xl p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-xs font-bold text-white">
            <FileClock className="h-4 w-4 text-amber-300" />
            <span>የሂሳብ ኦዲት መዝገብ (Audit Logs · {data?.auditLogs?.length || 0})</span>
          </div>
          <button
            type="button"
            onClick={() => setShowAuditLogs((v) => !v)}
            className="glass-btn-secondary px-3 py-1 text-[11px]"
          >
            {showAuditLogs ? 'ደብቅ' : 'አሳይ'}
          </button>
        </div>

        {showAuditLogs && (
          <div className="overflow-x-auto max-h-64 overflow-y-auto">
            <table className="w-full text-left text-[11px]">
              <thead className="text-white/60 border-b border-white/10">
                <tr>
                  <th className="px-2 py-1.5">ቀን</th>
                  <th className="px-2 py-1.5">ፈጻሚ</th>
                  <th className="px-2 py-1.5">ድርጊት</th>
                  <th className="px-2 py-1.5">ዝርዝር</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10">
                {(data?.auditLogs || []).map((log) => (
                  <tr key={log.id}>
                    <td className="px-2 py-1.5 font-mono text-white/75 whitespace-nowrap tabular-nums">
                      {formatEthiopianDateTime(log.created_at, true, { compact: true })}
                    </td>
                    <td className="px-2 py-1.5 text-white">{log.actor_name}</td>
                    <td className="px-2 py-1.5 font-mono text-amber-200">{log.action}</td>
                    <td className="px-2 py-1.5 text-white/75">{log.details}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Reversal Modal */}
      {reversingTx && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
        >
          <form onSubmit={submitReverseTransaction} className="glass-window w-full max-w-md rounded-2xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-white/15 pb-3">
              <div>
                <h3 className="text-sm font-bold text-white">በተቃራኒ ማስተካከያ (Ledger Reversal)</h3>
                <p className="text-[11px] text-white/65">
                  ግብይት {reversingTx.txCode || reversingTx.id} · {money(reversingTx.amount)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReversingTx(null)}
                className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-white/20 bg-white/10 text-white hover:bg-white/20"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="text-xs text-white/80 leading-relaxed">
              ይህ መዝገብ አይሰረዝም (Immutable Ledger)፤ በምትኩ የዚህ ግብይት ተቃራኒ (Reversal) መዝገብ ተፈጥሮ ሂሳቡ ይስተካከላል።
            </p>
            <div>
              <label className="block text-xs font-semibold text-white/80">የማስተካከያ ምክንያት</label>
              <input
                type="text"
                required
                value={reverseReason}
                onChange={(e) => setReverseReason(e.target.value)}
                className="glass-input mt-1 w-full px-3 py-2 text-xs"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setReversingTx(null)} className="glass-btn-secondary">
                ተወው
              </button>
              <button type="submit" className="glass-btn-primary">
                <RotateCcw className="h-3.5 w-3.5" /> Reversal ፈጽም
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
