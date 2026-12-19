import { useEffect, useState } from 'react'
import { detectEntityTypeFromCvr, lookupCVR, type EntityType } from '@/lib/cvrLookup'
import { Link, Navigate, useSearchParams } from 'react-router-dom'
import { supabase } from '@/lib/supabase'
import { useApp, subscriptionOk } from '@/context/AppProvider'
import { LoadingCentered } from '@/components/LoadingIndicator'
import { startStripeCheckout } from '@/lib/edge'
import { CheckoutResultNotice } from '@/components/CheckoutResultNotice'
import {
  companyNameHint,
  isPostgresUniqueViolation,
  normalizeCvrDigits,
  requiredCvrHint,
} from '@/lib/cvr'

type CvrLookupStatus = 'idle' | 'loading' | 'found' | 'notfound' | 'error'

export function OnboardingPage() {
  const {
    session,
    loading,
    companies,
    currentCompany,
    subscription,
    refresh,
    user,
    platformRole,
    tenantCompanyCount,
  } = useApp()
  const [searchParams] = useSearchParams()
  const selectedPlanSlug = searchParams.get('plan')?.trim() || undefined
  const checkoutResult = searchParams.get('checkout')
  const [name, setName] = useState('')
  const [cvr, setCvr] = useState('')
  const [entityType, setEntityType] = useState<EntityType>('virksomhed')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [cvrStatus, setCvrStatus] = useState<CvrLookupStatus>('idle')
  const cvrDigits = normalizeCvrDigits(cvr)

  /* Slå automatisk op i CVR-registret når der er indtastet 8 cifre, og udfyld navn og type. */
  useEffect(() => {
    if (!cvrDigits || cvrDigits.length !== 8) {
      setCvrStatus('idle')
      return
    }
    let cancelled = false
    setCvrStatus('loading')
    setError(null)
    lookupCVR(cvrDigits)
      .then((data) => {
        if (cancelled) return
        if (data && data.name) {
          setName(data.name)
          setEntityType(detectEntityTypeFromCvr(data))
          setCvrStatus('found')
        } else {
          setCvrStatus('notfound')
        }
      })
      .catch(() => {
        // Opslags-API'en er nede eller rate-limited: lad brugeren skrive navnet selv.
        if (!cancelled) setCvrStatus('error')
      })
    return () => {
      cancelled = true
    }
  }, [cvrDigits])

  useEffect(() => {
    if (checkoutResult === 'success') {
      void refresh()
    }
  }, [checkoutResult, refresh])

  if (loading) {
    return (
      <LoadingCentered
        minHeight="min-h-screen"
        className="bg-slate-50"
        caption="Indlæser…"
        srLabel="Indlæser"
      />
    )
  }

  if (!session) {
    return <Navigate to="/login" replace />
  }

  /* Platform-staff uden eget medlemskab skal ikke sidde fast her (RPC/RLS kan have fejlet før). */
  if (
    platformRole &&
    tenantCompanyCount === 0 &&
    searchParams.get('opret') !== '1'
  ) {
    return <Navigate to="/platform/dashboard" replace />
  }

  if (companies.length > 0 && subscriptionOk(subscription)) {
    const suffix = checkoutResult ? `?checkout=${encodeURIComponent(checkoutResult)}` : ''
    return <Navigate to={`/app/dashboard${suffix}`} replace />
  }

  async function createCompany(e: React.FormEvent) {
    e.preventDefault()
    if (!user) return
    setBusy(true)
    setError(null)
    const hint =
      requiredCvrHint(cvrDigits) ??
      (cvrStatus === 'loading' ? 'Vent et øjeblik, vi slår CVR op…' : null) ??
      (cvrStatus === 'notfound' ? 'Vi kan ikke finde en virksomhed med dette CVR.' : null) ??
      companyNameHint(name)
    if (hint) {
      setError(hint)
      setBusy(false)
      return
    }
    const { data: companyId, error: cErr } = await supabase.rpc('create_company_with_owner', {
      p_name: name.trim(),
      p_cvr: cvrDigits,
      p_entity_type: entityType,
    })
    if (cErr || !companyId) {
      setBusy(false)
      if (isPostgresUniqueViolation(cErr)) {
        setError(
          'Dette CVR er allerede registreret. Én virksomhed kan kun have én konto.',
        )
      } else {
        setError(cErr?.message ?? 'Kunne ikke oprette virksomhed')
      }
      return
    }
    setBusy(false)
    await refresh()
  }

  async function goPay() {
    if (!currentCompany) return
    setBusy(true)
    setError(null)
    try {
      const url = await startStripeCheckout(currentCompany.id, {
        returnPath: 'onboarding',
        billingPlanSlug: selectedPlanSlug,
      })
      window.location.href = url
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Checkout fejlede')
      setBusy(false)
    }
  }

  const needsCompany = companies.length === 0

  return (
    <div className="mx-auto max-w-lg px-4 py-16">
      <div className="mb-6">
        <Link
          to="/?forside=1"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-indigo-600 hover:text-indigo-800 hover:underline"
        >
          <span aria-hidden>←</span> Gå til forsiden
        </Link>
      </div>
      <h1 className="text-2xl font-semibold text-slate-900">Kom i gang</h1>
      <p className="mt-2 text-sm text-slate-600">
        Opret din virksomhed og aktiver månedsabonnement. Data er isoleret per
        virksomhed.
      </p>

      <CheckoutResultNotice result={checkoutResult} className="mt-4" />

      {needsCompany ? (
        <form
          className="mt-8 space-y-4 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm"
          onSubmit={(e) => void createCompany(e)}
        >
          <h2 className="text-lg font-medium text-slate-900">Virksomhed</h2>
          <div>
            <label className="text-sm font-medium text-slate-700" htmlFor="cvr">
              CVR
            </label>
            <input
              id="cvr"
              required
              className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
              value={cvr}
              onChange={(e) => setCvr(e.target.value)}
              placeholder="12345678"
              inputMode="numeric"
              autoComplete="off"
            />
            {cvrStatus === 'loading' ? (
              <p className="mt-1 text-xs text-slate-500">Slår op i CVR-registret…</p>
            ) : cvrStatus === 'found' ? (
              <p className="mt-1 text-xs text-emerald-700">Fundet i CVR-registret.</p>
            ) : cvrStatus === 'notfound' ? (
              <p className="mt-1 text-xs text-red-600">
                Vi kan ikke finde en virksomhed med dette CVR.
              </p>
            ) : cvrStatus === 'error' ? (
              <p className="mt-1 text-xs text-amber-700">
                CVR-opslag fejlede. Skriv virksomhedens navn selv.
              </p>
            ) : null}
          </div>
          <div>
            <label className="text-sm font-medium text-slate-700" htmlFor="cname">
              Navn
            </label>
            <input
              id="cname"
              required
              className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Udfyldes automatisk fra CVR"
              readOnly={cvrStatus === 'found'}
            />
          </div>
          <fieldset>
            <legend className="text-sm font-medium text-slate-700">Type</legend>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <label
                className={
                  'flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2.5 text-sm ' +
                  (entityType === 'virksomhed'
                    ? 'border-indigo-300 bg-indigo-50 text-indigo-950 ring-1 ring-indigo-200'
                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50')
                }
              >
                <input
                  type="radio"
                  name="entity_type"
                  value="virksomhed"
                  checked={entityType === 'virksomhed'}
                  onChange={() => setEntityType('virksomhed')}
                  className="mt-0.5 h-4 w-4 text-indigo-600"
                />
                <span>
                  <span className="block font-medium">Virksomhed</span>
                  <span className="mt-0.5 block text-xs text-slate-500">
                    Aps, A/S, enkeltmand m.fl. Bruger moms og kunde-fakturering.
                  </span>
                </span>
              </label>
              <label
                className={
                  'flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2.5 text-sm ' +
                  (entityType === 'forening'
                    ? 'border-indigo-300 bg-indigo-50 text-indigo-950 ring-1 ring-indigo-200'
                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50')
                }
              >
                <input
                  type="radio"
                  name="entity_type"
                  value="forening"
                  checked={entityType === 'forening'}
                  onChange={() => setEntityType('forening')}
                  className="mt-0.5 h-4 w-4 text-indigo-600"
                />
                <span>
                  <span className="block font-medium">Forening</span>
                  <span className="mt-0.5 block text-xs text-slate-500">
                    Bruger tilskud, bevillinger og medlemskontingent. Typisk uden moms.
                  </span>
                </span>
              </label>
            </div>
          </fieldset>
          {error ? <p className="text-sm text-red-600">{error}</p> : null}
          <button
            type="submit"
            disabled={busy || cvrStatus === 'loading' || cvrStatus === 'notfound'}
            className="w-full rounded-lg bg-indigo-600 py-2.5 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
          >
            {busy ? 'Gemmer…' : 'Opret virksomhed'}
          </button>
        </form>
      ) : (
        <div className="mt-8 space-y-4 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
          <h2 className="text-lg font-medium text-slate-900">Abonnement</h2>
          <p className="text-sm text-slate-600">
            Virksomhed:{' '}
            <span className="font-medium text-slate-900">
              {currentCompany?.name}
            </span>
          </p>
          <p className="text-sm text-slate-600">
            Næste skridt er sikker betaling via Stripe (månedligt).
          </p>
          {error ? <p className="text-sm text-red-600">{error}</p> : null}
          <button
            type="button"
            disabled={busy}
            onClick={() => void goPay()}
            className="w-full rounded-lg bg-indigo-600 py-2.5 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
          >
            {busy ? 'Åbner Stripe…' : 'Gå til betaling'}
          </button>
        </div>
      )}
    </div>
  )
}
