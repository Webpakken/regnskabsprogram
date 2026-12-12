import { useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import clsx from 'clsx'
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { supabase } from '@/lib/supabase'
import { useApp, accessOk } from '@/context/AppProvider'
import {
  APP_TIMEZONE,
  copenhagenLastNDaysInclusive,
  copenhagenYearMonth,
  copenhagenYear,
  daysBetweenYmd,
  eachCopenhagenYmdInRange,
  eachYearMonthInRange,
  formatDate,
  formatDateOnly,
  formatDkk,
  formatDateTime,
  formatYearMonth,
} from '@/lib/format'
import {
  ButtonSpinner,
  useStripeCheckoutLauncher,
} from '@/lib/useStripeCheckoutLauncher'
import { activityDisplayTitle, activityLooksLikeCreditNote } from '@/lib/activityDisplay'
import { activityEventHref } from '@/lib/activityNavigation'
import { AppPageLayout } from '@/components/AppPageLayout'
import { CheckoutResultNotice } from '@/components/CheckoutResultNotice'
import type { Database, IncomeKind } from '@/types/database'

const DASHBOARD_ACTIVITY_PREVIEW = 7
const INVOICE_FETCH_DAYS = 1825

type Invoice = Database['public']['Tables']['invoices']['Row']
type Activity = Database['public']['Tables']['activity_events']['Row']
type VoucherLite = { gross_cents: number; expense_date: string }
type IncomeLite = { amount_cents: number; entry_date: string; kind: IncomeKind }

const INCOME_KIND_LABEL: Record<IncomeKind, string> = {
  kommunalt_tilskud: 'Kommunalt tilskud',
  fondsbevilling: 'Fondsbevilling',
  medlemskontingent: 'Kontingent',
  donation: 'Donation',
  event: 'Eventindtægt',
  andet: 'Andet',
}

const INCOME_KIND_COLOR: Record<IncomeKind, string> = {
  kommunalt_tilskud: '#4338ca', // indigo-700
  fondsbevilling: '#7c3aed', // violet-600
  medlemskontingent: '#059669', // emerald-600
  donation: '#0891b2', // cyan-600
  event: '#d97706', // amber-600
  andet: '#64748b', // slate-500
}

type PeriodMode = 'month' | 'ytd' | 'all' | 'custom'

const MONTHLY_AGG_THRESHOLD_DAYS = 60
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/

function quarterRange(year: number, q: 1 | 2 | 3 | 4): { from: string; to: string } {
  const startMonth = (q - 1) * 3 + 1
  const endMonth = startMonth + 2
  const lastDay = new Date(Date.UTC(year, endMonth, 0)).getUTCDate()
  const mm = (n: number) => (n < 10 ? '0' + n : String(n))
  return {
    from: `${year}-${mm(startMonth)}-01`,
    to: `${year}-${mm(endMonth)}-${mm(lastDay)}`,
  }
}

function monthRangeYm(ym: string): { from: string; to: string } {
  const from = `${ym}-01`
  const y = parseInt(ym.slice(0, 4), 10)
  const m = parseInt(ym.slice(5, 7), 10)
  const last = new Date(Date.UTC(y, m, 0, 12, 0, 0)).getUTCDate()
  const to = `${ym}-${String(last).padStart(2, '0')}`
  return { from, to }
}

function monthNameShort(ym: string): string {
  const [y, mo] = ym.split('-').map(Number)
  const raw = new Intl.DateTimeFormat('da-DK', {
    timeZone: APP_TIMEZONE,
    month: 'short',
  }).format(new Date(Date.UTC(y, mo - 1, 15, 12, 0, 0)))
  // Dansk Intl returnerer fx "maj" / "apr." — start altid med stort bogstav.
  return raw.charAt(0).toUpperCase() + raw.slice(1)
}

function invoiceMetrics(rows: Invoice[]) {
  const active = rows.filter((i) => i.status !== 'cancelled')
  let invoicedPos = 0
  let creditAbs = 0
  let net = 0
  for (const i of active) {
    const g = i.gross_cents
    net += g
    if (g > 0) invoicedPos += g
    if (g < 0) creditAbs += -g
  }
  return { invoicedPos, creditAbs, net }
}

export function DashboardPage() {
  const { currentCompany, subscription, refresh } = useApp()
  const checkout = useStripeCheckoutLauncher()
  const [searchParams, setSearchParams] = useSearchParams()
  const checkoutResult = searchParams.get('checkout')
  const hasAccess = accessOk(currentCompany, subscription)
  const isForening = currentCompany?.entity_type === 'forening'
  const [invoices, setInvoices] = useState<Invoice[]>([])
  const [overdue, setOverdue] = useState<{ count: number; cents: number }>({ count: 0, cents: 0 })
  const [unpaidVoucherCount, setUnpaidVoucherCount] = useState(0)
  const [uncategorizedVoucherCount, setUncategorizedVoucherCount] = useState(0)
  const [activity, setActivity] = useState<Activity[]>([])
  const [voucherCount, setVoucherCount] = useState(0)
  const [vouchers, setVouchers] = useState<VoucherLite[]>([])
  const [incomeEntries, setIncomeEntries] = useState<IncomeLite[]>([])
  const [loading, setLoading] = useState(true)
  const [periodMode, setPeriodMode] = useState<PeriodMode>(() => {
    const m = searchParams.get('period')
    if (m === 'ytd' || m === 'all' || m === 'custom') return m
    return 'month'
  })
  const [customRange, setCustomRange] = useState<{ from: string; to: string }>(() => {
    const f = searchParams.get('from') ?? ''
    const t = searchParams.get('to') ?? ''
    return {
      from: YMD_RE.test(f) ? f : '',
      to: YMD_RE.test(t) ? t : '',
    }
  })

  useEffect(() => {
    if (checkoutResult === 'success') {
      void refresh()
    }
  }, [checkoutResult, refresh])

  useEffect(() => {
    if (!currentCompany) return
    let cancelled = false
    void (async () => {
      setLoading(true)
      const { from, to } = copenhagenLastNDaysInclusive(INVOICE_FETCH_DAYS)
      const [inv, openSent, act, vc, vouchAmt, incomes, unpaidV, uncatV] = await Promise.all([
        supabase
          .from('invoices')
          .select('*')
          .eq('company_id', currentCompany.id)
          .gte('issue_date', from)
          .lte('issue_date', to)
          .order('issue_date', { ascending: true }),
        supabase
          .from('invoices')
          .select('gross_cents, due_date')
          .eq('company_id', currentCompany.id)
          .eq('status', 'sent'),
        supabase
          .from('activity_events')
          .select('*')
          .eq('company_id', currentCompany.id)
          .order('created_at', { ascending: false })
          .limit(DASHBOARD_ACTIVITY_PREVIEW),
        supabase
          .from('vouchers')
          .select('id', { count: 'exact', head: true })
          .eq('company_id', currentCompany.id),
        supabase
          .from('vouchers')
          .select('gross_cents, expense_date')
          .eq('company_id', currentCompany.id)
          .gte('expense_date', from)
          .lte('expense_date', to),
        supabase
          .from('income_entries')
          .select('amount_cents, entry_date, kind')
          .eq('company_id', currentCompany.id)
          .gte('entry_date', from)
          .lte('entry_date', to),
        supabase
          .from('vouchers')
          .select('id', { count: 'exact', head: true })
          .eq('company_id', currentCompany.id)
          .eq('payment_status', 'unpaid'),
        supabase
          .from('vouchers')
          .select('id', { count: 'exact', head: true })
          .eq('company_id', currentCompany.id)
          .is('category', null),
      ])
      if (cancelled) return
      setInvoices(inv.data ?? [])
      const todayYmd = copenhagenLastNDaysInclusive(1).to
      const overdueRows = ((openSent.data ?? []) as { gross_cents: number; due_date: string }[]).filter(
        (r) => r.due_date && r.due_date < todayYmd,
      )
      setOverdue({
        count: overdueRows.length,
        cents: overdueRows.reduce((s, r) => s + Number(r.gross_cents ?? 0), 0),
      })
      setUnpaidVoucherCount(unpaidV.count ?? 0)
      setUncategorizedVoucherCount(uncatV.count ?? 0)
      setActivity(act.data ?? [])
      setVoucherCount(vc.count ?? 0)
      setVouchers((vouchAmt.data ?? []) as VoucherLite[])
      setIncomeEntries((incomes.data ?? []) as IncomeLite[])
      setLoading(false)
    })()
    return () => {
      cancelled = true
    }
  }, [currentCompany])

  const ym = copenhagenYearMonth()
  const today = useMemo(() => copenhagenLastNDaysInclusive(1).to, [])
  const currentYear = useMemo(() => copenhagenYear(), [])
  // "Hele tiden" skal dække alt loaded data — tager min af bog-datoer (kan være ældre end created_at,
  // fx for foreninger der bogfører gamle bilag), og falder tilbage til fetch-vinduet.
  const allDataFromYmd = useMemo(() => {
    const fetchFrom = copenhagenLastNDaysInclusive(INVOICE_FETCH_DAYS).from
    let earliest = fetchFrom
    for (const i of invoices) if (i.issue_date && i.issue_date < earliest) earliest = i.issue_date
    for (const v of vouchers) if (v.expense_date && v.expense_date < earliest) earliest = v.expense_date
    for (const e of incomeEntries) if (e.entry_date && e.entry_date < earliest) earliest = e.entry_date
    return earliest
  }, [invoices, vouchers, incomeEntries])

  const customValid =
    customRange.from !== '' &&
    customRange.to !== '' &&
    YMD_RE.test(customRange.from) &&
    YMD_RE.test(customRange.to) &&
    customRange.from <= customRange.to

  const periodRange = useMemo(() => {
    if (periodMode === 'ytd') {
      const year = ym.slice(0, 4)
      return { from: `${year}-01-01`, to: today }
    }
    if (periodMode === 'all') {
      return { from: allDataFromYmd, to: today }
    }
    if (periodMode === 'custom' && customValid) {
      return { from: customRange.from, to: customRange.to }
    }
    return monthRangeYm(ym)
  }, [periodMode, ym, today, allDataFromYmd, customRange, customValid])

  // Synker periodevalg til URL så reload/deep-link husker det.
  useEffect(() => {
    const next = new URLSearchParams(searchParams)
    if (periodMode === 'month') {
      next.delete('period')
      next.delete('from')
      next.delete('to')
    } else if (periodMode === 'custom') {
      next.set('period', 'custom')
      if (customRange.from) next.set('from', customRange.from)
      else next.delete('from')
      if (customRange.to) next.set('to', customRange.to)
      else next.delete('to')
    } else {
      next.set('period', periodMode)
      next.delete('from')
      next.delete('to')
    }
    if (next.toString() !== searchParams.toString()) {
      setSearchParams(next, { replace: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [periodMode, customRange.from, customRange.to])

  const periodLabel = useMemo(() => {
    if (periodMode === 'ytd') {
      return `År til dato (${ym.slice(0, 4)})`
    }
    if (periodMode === 'all') {
      return 'Hele tiden'
    }
    if (periodMode === 'custom') {
      return 'Tilpasset periode'
    }
    const monthLong = new Intl.DateTimeFormat('da-DK', {
      timeZone: APP_TIMEZONE,
      month: 'long',
      year: 'numeric',
    }).format(new Date(Date.UTC(parseInt(ym.slice(0, 4), 10), parseInt(ym.slice(5, 7), 10) - 1, 15, 12, 0, 0)))
    return monthLong.charAt(0).toUpperCase() + monthLong.slice(1)
  }, [periodMode, ym])

  const periodSubLabel = useMemo(() => {
    const { from, to } = periodRange
    if (periodMode === 'all') {
      return `Til og med ${formatDateOnly(to)}`
    }
    if (periodMode === 'custom' && !customValid) {
      return 'Vælg en gyldig periode'
    }
    return `${formatDateOnly(from)} – ${formatDateOnly(to)}`
  }, [periodMode, periodRange, customValid])

  const periodInvoices = useMemo(() => {
    const { from, to } = periodRange
    return invoices.filter((i) => i.issue_date >= from && i.issue_date <= to)
  }, [invoices, periodRange])

  const { net } = useMemo(
    () => invoiceMetrics(periodInvoices),
    [periodInvoices],
  )

  const periodVouchers = useMemo(() => {
    const { from, to } = periodRange
    return vouchers.filter((v) => v.expense_date >= from && v.expense_date <= to)
  }, [vouchers, periodRange])

  const periodIncome = useMemo(() => {
    const { from, to } = periodRange
    return incomeEntries.filter((i) => i.entry_date >= from && i.entry_date <= to)
  }, [incomeEntries, periodRange])

  const incomeCents = useMemo(
    () => periodIncome.reduce((s, i) => s + i.amount_cents, 0),
    [periodIncome],
  )
  const expenseCents = useMemo(
    () => periodVouchers.reduce((s, v) => s + v.gross_cents, 0),
    [periodVouchers],
  )
  /** Forening: indtægtsposter. Virksomhed: fakturaer (netto efter kreditnotaer) + evt. indtægtsposter. */
  const heroIncomeCents = isForening ? incomeCents : net + incomeCents
  const heroLeftCents = heroIncomeCents - expenseCents
  const spentPct =
    heroIncomeCents > 0
      ? Math.min(100, Math.max(0, (expenseCents / heroIncomeCents) * 100))
      : expenseCents > 0
        ? 100
        : 0

  const incomeByKind = useMemo(() => {
    const map = new Map<IncomeKind, number>()
    for (const e of periodIncome) {
      map.set(e.kind, (map.get(e.kind) ?? 0) + e.amount_cents)
    }
    return [...map.entries()]
      .map(([kind, value]) => ({ kind, value, label: INCOME_KIND_LABEL[kind] }))
      .sort((a, b) => b.value - a.value)
  }, [periodIncome])

  /** Linje-data til "Indtægter vs udgifter" for foreninger. Aggregerer pr. måned ved lange perioder. */
  const foreningChartData = useMemo(() => {
    const { from, to } = periodRange
    const aggMonthly = daysBetweenYmd(from, to) > MONTHLY_AGG_THRESHOLD_DAYS
    const incomeMap = new Map<string, number>()
    const expenseMap = new Map<string, number>()
    if (aggMonthly) {
      for (const key of eachYearMonthInRange(from, to)) {
        incomeMap.set(key, 0)
        expenseMap.set(key, 0)
      }
      for (const e of periodIncome) {
        const k = e.entry_date.slice(0, 7)
        if (incomeMap.has(k)) incomeMap.set(k, (incomeMap.get(k) ?? 0) + e.amount_cents)
      }
      if (!isForening) {
        for (const inv of periodInvoices) {
          if (inv.status === 'cancelled') continue
          const k = inv.issue_date.slice(0, 7)
          if (incomeMap.has(k)) incomeMap.set(k, (incomeMap.get(k) ?? 0) + inv.gross_cents)
        }
      }
      for (const v of periodVouchers) {
        const k = v.expense_date.slice(0, 7)
        if (expenseMap.has(k)) expenseMap.set(k, (expenseMap.get(k) ?? 0) + v.gross_cents)
      }
      return [...incomeMap.keys()].map((key) => ({
        date: key,
        label: formatYearMonth(key),
        indtaegter: (incomeMap.get(key) ?? 0) / 100,
        udgifter: (expenseMap.get(key) ?? 0) / 100,
      }))
    }
    for (const key of eachCopenhagenYmdInRange(from, to)) {
      incomeMap.set(key, 0)
      expenseMap.set(key, 0)
    }
    for (const e of periodIncome) {
      if (incomeMap.has(e.entry_date)) {
        incomeMap.set(e.entry_date, (incomeMap.get(e.entry_date) ?? 0) + e.amount_cents)
      }
    }
    if (!isForening) {
      for (const inv of periodInvoices) {
        if (inv.status === 'cancelled') continue
        if (incomeMap.has(inv.issue_date)) {
          incomeMap.set(inv.issue_date, (incomeMap.get(inv.issue_date) ?? 0) + inv.gross_cents)
        }
      }
    }
    for (const v of periodVouchers) {
      if (expenseMap.has(v.expense_date)) {
        expenseMap.set(v.expense_date, (expenseMap.get(v.expense_date) ?? 0) + v.gross_cents)
      }
    }
    return [...incomeMap.keys()].map((date) => ({
      date,
      label: formatDate(date),
      indtaegter: (incomeMap.get(date) ?? 0) / 100,
      udgifter: (expenseMap.get(date) ?? 0) / 100,
    }))
  }, [periodIncome, periodVouchers, periodInvoices, periodRange, isForening])

  const momsCalendarMonth = useMemo(() => {
    return invoices
      .filter((i) => i.issue_date.startsWith(ym) && i.status !== 'cancelled')
      .reduce((s, i) => s + i.vat_cents, 0)
  }, [invoices, ym])

  const monthTabLabel = monthNameShort(ym)

  if (!currentCompany) {
    return (
      <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm">
        <p className="text-slate-600">Opret først en virksomhed under onboarding.</p>
        <Link
          className="mt-4 inline-block text-sm font-medium text-indigo-600"
          to="/onboarding"
        >
          Gå til onboarding
        </Link>
      </div>
    )
  }

  return (
    <AppPageLayout maxWidth="full" className="space-y-6 md:space-y-8">
      <CheckoutResultNotice result={checkoutResult} />
      <section className="space-y-6">
        <div className="flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="text-lg font-semibold tracking-tight text-slate-900 md:text-xl">
              {currentCompany.name}
            </p>
            <p className="mt-1 text-sm text-slate-600">
              <span className="text-slate-500">Viser data for: </span>
              <span className="font-semibold text-slate-900">{periodLabel}</span>
              <span className="text-slate-500"> · {periodSubLabel}</span>
            </p>
          </div>
          <div className="flex w-full shrink-0 rounded-lg border border-slate-200 bg-slate-50 p-1 sm:w-auto">
            <button
              type="button"
              onClick={() => setPeriodMode('month')}
              className={clsx(
                'min-h-[40px] flex-1 rounded-md px-3 py-2 text-center text-xs font-semibold transition sm:flex-none sm:px-4',
                periodMode === 'month'
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'text-slate-600 hover:bg-white/90 hover:text-slate-900',
              )}
            >
              {monthTabLabel}
            </button>
            <button
              type="button"
              onClick={() => setPeriodMode('ytd')}
              className={clsx(
                'min-h-[40px] flex-1 rounded-md px-3 py-2 text-center text-xs font-semibold transition sm:flex-none sm:px-4',
                periodMode === 'ytd'
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'text-slate-600 hover:bg-white/90 hover:text-slate-900',
              )}
            >
              År til dato
            </button>
            <button
              type="button"
              onClick={() => {
                if (!customRange.from || !customRange.to) {
                  setCustomRange(monthRangeYm(ym))
                }
                setPeriodMode('custom')
              }}
              className={clsx(
                'min-h-[40px] flex-1 rounded-md px-3 py-2 text-center text-xs font-semibold transition sm:flex-none sm:px-4',
                periodMode === 'custom'
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'text-slate-600 hover:bg-white/90 hover:text-slate-900',
              )}
            >
              Tilpas
            </button>
          </div>
        </div>

        {periodMode === 'custom' ? (
          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm md:p-5">
            <div className="flex flex-wrap gap-2">
              {([1, 2, 3, 4] as const).map((q) => (
                <button
                  key={`q${q}`}
                  type="button"
                  onClick={() => setCustomRange(quarterRange(currentYear, q))}
                  className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                >
                  {`Q${q} ${currentYear}`}
                </button>
              ))}
              <button
                type="button"
                onClick={() =>
                  setCustomRange({
                    from: `${currentYear - 1}-01-01`,
                    to: `${currentYear - 1}-12-31`,
                  })
                }
                className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
              >
                {`Hele ${currentYear - 1}`}
              </button>
            </div>
            <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-end">
              <label className="flex flex-1 flex-col text-xs font-medium text-slate-600">
                Fra
                <input
                  type="date"
                  value={customRange.from}
                  max={customRange.to || today}
                  onChange={(e) =>
                    setCustomRange((r) => ({ ...r, from: e.target.value }))
                  }
                  className="mt-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900"
                />
              </label>
              <label className="flex flex-1 flex-col text-xs font-medium text-slate-600">
                Til
                <input
                  type="date"
                  value={customRange.to}
                  min={customRange.from || undefined}
                  max={today}
                  onChange={(e) =>
                    setCustomRange((r) => ({ ...r, to: e.target.value }))
                  }
                  className="mt-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900"
                />
              </label>
            </div>
            {!customValid ? (
              <p className="mt-2 text-xs text-rose-600">
                Vælg en gyldig periode (Fra skal være før eller lig med Til).
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm md:p-8">
          <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
            <div className="min-w-0">
              <p className="text-sm font-semibold text-slate-600">Tilbage · {periodLabel}</p>
              <p
                className={clsx(
                  'mt-1 text-4xl font-extrabold tabular-nums tracking-tight md:text-6xl',
                  heroLeftCents < 0 ? 'text-rose-600' : 'text-slate-900',
                )}
              >
                {loading ? '…' : formatDkk(heroLeftCents)}
              </p>
              {!loading && heroIncomeCents > 0 ? (
                <p
                  className={clsx(
                    'mt-2 text-sm font-semibold',
                    heroLeftCents < 0 ? 'text-rose-700' : 'text-emerald-700',
                  )}
                >
                  {heroLeftCents < 0
                    ? 'Udgifterne er højere end indtægterne'
                    : `Du har brugt ${Math.round(spentPct)} % af det, der er kommet ind`}
                </p>
              ) : null}
            </div>
            <div className="grid grid-cols-2 gap-3 lg:flex lg:gap-10">
              <Link
                to={isForening ? '/app/income' : '/app/invoices'}
                className="rounded-xl border border-slate-200 p-4 transition hover:border-emerald-300 lg:border-0 lg:p-0"
              >
                <span className="flex items-center gap-2 text-sm text-slate-600">
                  <span className="h-2.5 w-2.5 rounded-sm bg-emerald-600" aria-hidden />
                  Indtægter
                </span>
                <span className="mt-1 block text-lg font-bold tabular-nums text-emerald-700 md:text-2xl lg:text-slate-900">
                  {formatDkk(heroIncomeCents)}
                </span>
              </Link>
              <Link
                to="/app/vouchers"
                className="rounded-xl border border-slate-200 p-4 transition hover:border-rose-300 lg:border-0 lg:p-0"
              >
                <span className="flex items-center gap-2 text-sm text-slate-600">
                  <span className="h-2.5 w-2.5 rounded-sm bg-rose-600" aria-hidden />
                  Udgifter
                </span>
                <span className="mt-1 block text-lg font-bold tabular-nums text-rose-700 md:text-2xl lg:text-slate-900">
                  {formatDkk(expenseCents)}
                </span>
              </Link>
            </div>
          </div>
          <div className="mt-6">
            <div
              className="flex h-4 overflow-hidden rounded-full bg-emerald-100 md:h-5"
              role="img"
              aria-label={`Udgifter udgør ${Math.round(spentPct)} % af indtægterne`}
            >
              <div className="bg-rose-600" style={{ width: `${spentPct}%` }} />
              <div className="bg-emerald-600" style={{ width: `${100 - spentPct}%` }} />
            </div>
            <div className="mt-2 flex justify-between text-xs text-slate-600 md:text-sm">
              <span>Udgifter {Math.round(spentPct)} %</span>
              <span>Tilbage {Math.round(100 - spentPct)} %</span>
            </div>
          </div>
          <div className="mt-5 grid grid-cols-2 gap-3 sm:hidden">
            <Link
              to="/app/vouchers/scan"
              className="rounded-xl bg-slate-900 px-4 py-3 text-center text-sm font-semibold text-white"
            >
              + Bilag
            </Link>
            <Link
              to={isForening ? '/app/income' : '/app/invoices/new'}
              className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-center text-sm font-semibold text-slate-900"
            >
              {isForening ? '+ Indtægt' : '+ Faktura'}
            </Link>
          </div>
        </div>
      </section>

      {!hasAccess ? (
        <div className="rounded-2xl border border-indigo-100 bg-indigo-50 p-6 md:p-7">
          <h2 className="text-base font-semibold text-indigo-900">
            Din prøveperiode er slut
          </h2>
          <p className="mt-1 text-sm text-indigo-800">
            Du kan se oversigten, men fakturaer, bilag og bank kræver aktivt abonnement.
          </p>
          <button
            type="button"
            disabled={checkout.loading}
            className="mt-3 inline-flex items-center justify-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-80"
            onClick={() => void checkout.launch(currentCompany.id)}
          >
            {checkout.loading ? <ButtonSpinner /> : null}
            {checkout.loading ? 'Åbner Stripe…' : 'Start abonnement'}
          </button>
        </div>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="flex flex-col rounded-2xl border border-slate-200 bg-white p-6 shadow-sm md:p-8 lg:col-span-2">
          <h2 className="text-base font-semibold text-slate-900">
            {daysBetweenYmd(periodRange.from, periodRange.to) > MONTHLY_AGG_THRESHOLD_DAYS
              ? 'Måned for måned'
              : 'Dag for dag'}
          </h2>
          <p className="mt-1 flex items-center gap-4 text-xs text-slate-600">
            <span className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-sm bg-emerald-600" aria-hidden />
              Indtægter
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-sm bg-rose-600" aria-hidden />
              Udgifter
            </span>
          </p>
          <div className="mt-6 h-56 sm:h-64 lg:h-auto lg:min-h-64 lg:flex-1">
            {loading ? (
              <div className="flex h-full items-center justify-center text-slate-400">
                Indlæser…
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={foreningChartData} barGap={2}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                  <XAxis dataKey="label" tick={{ fontSize: 10 }} stroke="#94a3b8" />
                  <YAxis
                    tick={{ fontSize: 10 }}
                    stroke="#94a3b8"
                    width={44}
                    tickFormatter={(v: number) =>
                      Math.abs(v) >= 1000 ? `${Math.round(v / 1000)}k` : String(v)
                    }
                  />
                  <Tooltip
                    cursor={{ fill: '#f1f5f9' }}
                    formatter={(value, name) => [
                      formatDkk(Math.round((typeof value === 'number' ? value : 0) * 100)),
                      name === 'indtaegter' ? 'Indtægter' : 'Udgifter',
                    ]}
                  />
                  <Bar dataKey="indtaegter" fill="#059669" radius={[4, 4, 0, 0]} isAnimationActive={false} />
                  <Bar dataKey="udgifter" fill="#e11d48" radius={[4, 4, 0, 0]} isAnimationActive={false} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        <div className="space-y-6">
          <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm md:p-8">
            <h2 className="text-base font-semibold text-slate-900">Kræver din handling</h2>
            <div className="mt-4 space-y-2.5">
              {overdue.count > 0 ? (
                <ActionRow
                  to="/app/invoices"
                  tone="orange"
                  label={`${overdue.count} ${overdue.count === 1 ? 'faktura er forfalden' : 'fakturaer er forfaldne'}`}
                  detail={formatDkk(overdue.cents)}
                />
              ) : null}
              {unpaidVoucherCount > 0 ? (
                <ActionRow
                  to="/app/vouchers"
                  tone="rose"
                  label={`${unpaidVoucherCount} ${unpaidVoucherCount === 1 ? 'regning er ikke betalt' : 'regninger er ikke betalt'}`}
                />
              ) : null}
              {uncategorizedVoucherCount > 0 ? (
                <ActionRow
                  to="/app/vouchers"
                  tone="indigo"
                  label={`${uncategorizedVoucherCount} bilag mangler kategori`}
                />
              ) : null}
              {!isForening && momsCalendarMonth !== 0 ? (
                <ActionRow
                  to="/app/vat"
                  tone="slate"
                  label="Moms af fakturaer denne måned"
                  detail={formatDkk(momsCalendarMonth)}
                />
              ) : null}
              {!loading &&
              overdue.count === 0 &&
              unpaidVoucherCount === 0 &&
              uncategorizedVoucherCount === 0 ? (
                <p className="rounded-xl bg-emerald-50 px-4 py-3 text-sm font-medium text-emerald-800">
                  Alt er på plads lige nu.
                </p>
              ) : null}
            </div>
            <div className="mt-5 hidden gap-2.5 sm:grid sm:grid-cols-2">
              <Link
                to="/app/vouchers/scan"
                className="rounded-xl bg-indigo-600 px-4 py-3 text-center text-sm font-semibold text-white hover:bg-indigo-700"
              >
                + Bilag
              </Link>
              <Link
                to={isForening ? '/app/income' : '/app/invoices/new'}
                className="rounded-xl border border-slate-200 px-4 py-3 text-center text-sm font-semibold text-slate-900 hover:border-indigo-200"
              >
                {isForening ? '+ Indtægt' : '+ Faktura'}
              </Link>
            </div>
            <p className="mt-4 text-xs text-slate-500">
              {voucherCount} bilag uploadet i alt
            </p>
          </div>
        </div>
      </div>

      <div className={clsx('grid items-start gap-6', isForening && 'lg:grid-cols-2')}>
          {isForening ? (
            <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm md:p-8">
              <h2 className="text-sm font-semibold text-slate-900">Indtægter pr. type</h2>
              <p className="mt-1 text-xs text-slate-500">Fordeling i valgt periode</p>
              {incomeByKind.length === 0 ? (
                <p className="mt-6 py-8 text-center text-sm text-slate-500">
                  Ingen indtægter i perioden.
                </p>
              ) : (
                <>
                  <div className="mt-4 h-44">
                    <ResponsiveContainer width="100%" height="100%">
                      <PieChart>
                        <Pie
                          data={incomeByKind}
                          dataKey="value"
                          nameKey="label"
                          innerRadius={42}
                          outerRadius={72}
                          stroke="none"
                          isAnimationActive={false}
                        >
                          {incomeByKind.map((entry) => (
                            <Cell key={entry.kind} fill={INCOME_KIND_COLOR[entry.kind]} />
                          ))}
                        </Pie>
                        <Tooltip
                          formatter={(value) => [
                            formatDkk(typeof value === 'number' ? value : 0),
                            'Beløb',
                          ]}
                        />
                      </PieChart>
                    </ResponsiveContainer>
                  </div>
                  <ul className="mt-4 space-y-1.5 text-xs">
                    {incomeByKind.map((entry) => {
                      const pct = incomeCents > 0 ? (entry.value / incomeCents) * 100 : 0
                      return (
                        <li
                          key={entry.kind}
                          className="flex items-center justify-between gap-2"
                        >
                          <span className="flex items-center gap-2">
                            <span
                              className="inline-block h-2.5 w-2.5 shrink-0 rounded-full"
                              style={{ backgroundColor: INCOME_KIND_COLOR[entry.kind] }}
                            />
                            <span className="font-medium text-slate-700">{entry.label}</span>
                          </span>
                          <span className="tabular-nums text-slate-600">
                            {formatDkk(entry.value)} ({pct.toFixed(0)}%)
                          </span>
                        </li>
                      )
                    })}
                  </ul>
                </>
              )}
            </div>
          ) : null}

        <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm md:p-8">
          <h2 className="text-sm font-semibold text-slate-900">Seneste aktivitet</h2>
          <ul className="mt-4 divide-y divide-slate-100 text-sm">
            {activity.length === 0 ? (
              <li className="py-6 text-slate-500">Ingen hændelser endnu.</li>
            ) : (
              activity.slice(0, 4).map((a) => {
                const credit = activityLooksLikeCreditNote(a)
                const href = activityEventHref(a)

                const inner = (
                  <div className="flex items-start gap-3">
                    {credit ? (
                      <span
                        className="mt-0.5 shrink-0 rounded bg-rose-600 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white"
                        title="Kreditnota"
                      >
                        Kredit
                      </span>
                    ) : null}
                    <div className="min-w-0 flex-1">
                      <div className={`font-semibold ${credit ? 'text-rose-950' : 'text-slate-800'}`}>
                        {activityDisplayTitle(a)}
                      </div>
                      <div className={`mt-1 text-xs ${credit ? 'text-rose-800/90' : 'text-slate-500'}`}>
                        {formatDateTime(a.created_at)}
                      </div>
                    </div>
                    {href ? (
                      <span
                        className="mt-0.5 shrink-0 text-xs font-semibold text-indigo-600"
                        aria-hidden
                      >
                        →
                      </span>
                    ) : null}
                  </div>
                )

                const rowShell = href ? (
                  <Link
                    to={href}
                    aria-label={`${activityDisplayTitle(a)} — åbn`}
                    className={clsx(
                      'block rounded-xl px-3 py-3.5 transition md:px-4',
                      credit
                        ? 'border border-rose-200/80 bg-rose-50/80 shadow-sm hover:border-rose-300 hover:bg-rose-50'
                        : 'hover:bg-indigo-50/60',
                    )}
                  >
                    {inner}
                  </Link>
                ) : (
                  <div
                    className={clsx(
                      'rounded-xl px-3 py-3.5 md:px-4',
                      credit ? 'border border-rose-200/80 bg-rose-50/80 shadow-sm' : '',
                    )}
                  >
                    {inner}
                  </div>
                )

                return (
                  <li key={a.id} className="py-1 first:pt-0">
                    {rowShell}
                  </li>
                )
              })
            )}
          </ul>
          {activity.length > 0 ? (
            <div className="mt-5 border-t border-slate-100 pt-5">
              <Link
                to="/app/activity"
                className="text-sm font-medium text-indigo-600 hover:text-indigo-800"
              >
                Se hele aktivitetsloggen
              </Link>
            </div>
          ) : null}
        </div>
      </div>
    </AppPageLayout>
  )
}

const ACTION_TONE: Record<'orange' | 'rose' | 'indigo' | 'slate', string> = {
  orange: 'bg-orange-50 text-orange-900 hover:bg-orange-100',
  rose: 'bg-rose-50 text-rose-900 hover:bg-rose-100',
  indigo: 'bg-indigo-50 text-indigo-900 hover:bg-indigo-100',
  slate: 'bg-slate-100 text-slate-900 hover:bg-slate-200',
}

function ActionRow({
  to,
  tone,
  label,
  detail,
}: {
  to: string
  tone: keyof typeof ACTION_TONE
  label: string
  detail?: string
}) {
  return (
    <Link
      to={to}
      className={clsx(
        'flex min-h-[48px] items-center justify-between gap-3 rounded-xl px-4 py-3 text-sm font-semibold transition',
        ACTION_TONE[tone],
      )}
    >
      <span>{label}</span>
      <span className="flex shrink-0 items-center gap-2 tabular-nums">
        {detail ? <span className="font-medium">{detail}</span> : null}
        <span aria-hidden>›</span>
      </span>
    </Link>
  )
}
