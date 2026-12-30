import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { useParams } from 'react-router-dom'
import { Button, FormField, Icon, LoadingState, Modal, useDocumentTitle } from '../components/UI'
import { UPI_PATTERN, isUpiReadyForPreview } from '../shared/lib'
import './ReturnPortal.css'

/** What GET /api/portal/returns/:token returns (src/modules/returns/return-portal.ts buildPortalView). */
interface PortalView {
  orderName: string
  customerFirstName: string
  status: string
  returnStatusCode?: string
  returnAwb: string | null
  carrier: string | null
  isExchange: boolean
  orderTotal?: number
  items?: Array<{
    title: string
    variantTitle?: string | null
    quantity: number
    imageUrl?: string | null
  }>
  pickup: {
    canRespond: boolean
    issue: string | null
    response: { action: string; preferredDate: string | null; at: string } | null
  }
  refund: {
    cod: boolean
    refunded: boolean
    detailsLocked?: boolean
    canShareDetails: boolean
    shared: { masked: string; at: string } | null
    amount?: number | null
    rrn?: string | null
    arn?: string | null
    source?: string | null
    gatewayStatus?: string | null
    processedAt?: string | null
    creditedAt?: string | null
    referenceNote?: string | null
  }
}

type PickupAction = 'CONFIRM_AVAILABLE' | 'UPDATE_CONTACT' | 'RESCHEDULE'

const ACTION_TEXT: Record<PickupAction, string> = {
  CONFIRM_AVAILABLE: 'I am available, please try again',
  UPDATE_CONTACT: 'Change my phone number or address',
  RESCHEDULE: 'Pick up on another date',
}

const IFSC_PATTERN = /^[A-Z]{4}0[A-Z0-9]{6}$/

async function portalCall<T = PortalView>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/portal/returns/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong. Please try again.'), { status: res.status })
  return data
}

function istDate(offsetDays: number): string {
  return new Date(Date.now() + 5.5 * 3600_000 + offsetDays * 86400_000).toISOString().slice(0, 10)
}

/** How many of the four progress steps are finished. */
function stepsDone(code?: string, refunded?: boolean): number {
  if (refunded || code === 'REFUNDED') return 4
  if (code === 'QC_APPROVED' || code === 'REFUND_PENDING') return 3
  if (['PICKED_UP', 'IN_TRANSIT', 'RECEIVED', 'QC_PENDING', 'QC_REJECTED'].includes(code || '')) return 2
  return 1
}

/** One line on what happens now, or what the customer has to do. */
function nextStep(view: PortalView): string {
  const { refund, pickup } = view
  if (view.returnStatusCode === 'CANCELLED') return 'This return was cancelled.'
  if (view.returnStatusCode === 'QC_REJECTED') return 'We could not accept this return. Email contact@youthnic.com and we will explain why.'
  if (refund.refunded) return 'Your refund has been sent.'
  if (pickup.canRespond && pickup.issue && !pickup.response) return 'The courier could not collect your parcel. Tell us how to try again.'
  if (refund.canShareDetails) return 'Add your UPI ID or bank account so we can send your refund.'
  if (pickup.canRespond) return pickup.response ? 'We have your pickup request. Please keep the parcel packed.' : 'Please keep the parcel packed for the courier.'
  const passed = view.returnStatusCode === 'QC_APPROVED' || view.returnStatusCode === 'REFUND_PENDING'
  if (view.isExchange) return passed ? 'We are getting your replacement ready.' : 'We will send your replacement once we have checked your parcel.'
  const saved = refund.cod && refund.shared ? 'Your payout details are saved. ' : ''
  return saved + (passed ? 'We are processing your refund.' : 'We will send your refund once we have checked your parcel.')
}

function fmtInr(amount?: number | null): string {
  if (!amount || amount <= 0) return '—'
  return `₹${Number(amount).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function ReturnPortal() {
  useDocumentTitle('Your Youthnic Order & Refund Status')
  const { token = '' } = useParams()
  const [view, setView] = useState<PortalView | null>(null)
  const [loadError, setLoadError] = useState('')
  const [issueOpen, setIssueOpen] = useState(false)
  const [copiedRrn, setCopiedRrn] = useState(false)

  useEffect(() => {
    let current = true
    setView(null)
    setLoadError('')
    portalCall(encodeURIComponent(token))
      .then((v) => {
        if (!current) return
        setView(v)
        setIssueOpen(Boolean(v.pickup.issue && !v.pickup.response))
      })
      .catch((err) => current && setLoadError(err.message))
    return () => {
      current = false
    }
  }, [token])

  if (loadError) {
    return (
      <PortalShell>
        <div className="portal-card portal-alert" role="alert">
          <Icon name="alert" size={18} />
          <p>{loadError}</p>
        </div>
      </PortalShell>
    )
  }
  if (!view) {
    return (
      <PortalShell>
        <LoadingState label="Loading your order details…" />
      </PortalShell>
    )
  }

  const done = stepsDone(view.returnStatusCode, view.refund.refunded)
  const cancelled = view.returnStatusCode === 'CANCELLED'
  const rejected = view.returnStatusCode === 'QC_REJECTED'
  const hasRrnReceipt = Boolean(view.refund.rrn || view.refund.arn || view.refund.refunded)
  const codRefund = view.refund.cod && !view.isExchange

  const pickup = view.pickup.canRespond ? <PickupSection key="pickup" token={token} view={view} onSaved={setView} /> : null
  const payout = !codRefund ? null : view.refund.canShareDetails ? (
    <RefundSection key="refund" token={token} view={view} onSaved={setView} />
  ) : view.refund.shared ? (
    <section key="saved" className="portal-card" role="status">
      <h2 className="portal-heading">Refund details saved</h2>
      <p className="portal-muted">
        Your payout details were submitted once and locked. When your refund is sent, the bank reference number (RRN) appears at the top of this page.
      </p>
      <div className="portal-locked-box">
        <strong style={{ fontSize: '13.5px', color: '#171513' }}>{view.refund.shared.masked}</strong>
        <span style={{ fontSize: '12px', color: '#57534e' }}>
          Submitted on {new Date(view.refund.shared.at).toLocaleDateString('en-IN', { dateStyle: 'medium' })} · Need a correction? Email contact@youthnic.com
        </span>
      </div>
    </section>
  ) : null
  const hasActions = Boolean(pickup || payout)

  return (
    <PortalShell wide={hasActions}>
      {/* Highlighted Refund RRN / Reference Card */}
      {hasRrnReceipt && (
        <section className="portal-card portal-card-rrn" aria-live="polite">
          <span className="portal-rrn-badge">
            {view.refund.refunded ? 'Refund completed' : 'Refund reference updated'}
          </span>
          <p className="portal-heading" style={{ color: '#14532d' }}>
            {view.refund.amount ? `${fmtInr(view.refund.amount)} refund processed` : 'Your refund is processed'}
          </p>
          {view.refund.rrn && (
            <div className="portal-rrn-box">
              <div>
                <div style={{ fontSize: '11.5px', color: '#166534', fontWeight: 600 }}>Bank / UPI Refund RRN</div>
                <div className="portal-rrn-value">{view.refund.rrn}</div>
              </div>
              <button
                type="button"
                className="portal-copy-btn"
                onClick={() => {
                  navigator.clipboard
                    ?.writeText(view.refund.rrn || '')
                    .then(() => {
                      setCopiedRrn(true)
                      setTimeout(() => setCopiedRrn(false), 2000)
                    })
                    .catch(() => {})
                }}
              >
                {copiedRrn ? 'Copied' : 'Copy RRN'}
              </button>
            </div>
          )}
          <dl className="portal-facts" style={{ borderTopColor: '#bbf7d0' }}>
            {view.refund.arn && (
              <div>
                <dt>Gateway ARN / Ref</dt>
                <dd>{view.refund.arn}</dd>
              </div>
            )}
            {view.refund.source && (
              <div>
                <dt>Sent to</dt>
                <dd>{view.refund.source}</dd>
              </div>
            )}
            {view.refund.creditedAt && (
              <div>
                <dt>Updated on</dt>
                <dd>{new Date(view.refund.creditedAt).toLocaleDateString('en-IN', { dateStyle: 'medium' })}</dd>
              </div>
            )}
            {view.refund.referenceNote && (
              <div>
                <dt>Reference note</dt>
                <dd>{view.refund.referenceNote}</dd>
              </div>
            )}
          </dl>
          <p className="portal-muted" style={{ marginTop: '10px', marginBottom: 0, color: '#166534' }}>
            UPI refunds typically appear within 2 hours; bank/card refunds take 2–5 business days.
          </p>
        </section>
      )}

      <div className={hasActions ? 'portal-columns' : undefined}>
        {/* Order & Return Status Card */}
        <section className="portal-card">
          <p className="portal-eyebrow">
            {view.isExchange ? 'Exchange' : 'Return'} for order {view.orderName}
          </p>
          <h1 className="portal-title">Hi {view.customerFirstName},</h1>
          <p className="portal-next">{nextStep(view)}</p>

          <ol className="portal-stepper" aria-label="Return progress">
            {['Requested', 'Pickup', 'Quality check', view.isExchange ? 'Replacement' : 'Refund'].map((label, i) => {
              const current = i === done && !cancelled
              return (
                <li key={label} className={`portal-step ${i < done ? 'is-done' : current ? (rejected ? 'is-failed' : 'is-current') : ''}`} aria-current={current ? 'step' : undefined}>
                  <span className="portal-step-bar" />
                  <span>
                    {label}
                    {i < done && <span className="sr-only">, done</span>}
                    {current && rejected && <span className="sr-only">, not accepted</span>}
                  </span>
                </li>
              )
            })}
          </ol>

          <dl className="portal-facts">
            <div>
              <dt>Current status</dt>
              <dd>{view.status}</dd>
            </div>
            {view.refund.amount ? (
              <div>
                <dt>Refund amount</dt>
                <dd>{fmtInr(view.refund.amount)}</dd>
              </div>
            ) : view.orderTotal ? (
              <div>
                <dt>Order amount</dt>
                <dd>{fmtInr(view.orderTotal)}{view.refund.cod ? ' (Cash on Delivery)' : ''}</dd>
              </div>
            ) : null}
            {view.returnAwb && (
              <div>
                <dt>Return tracking number</dt>
                <dd className="portal-mono">
                  {view.returnAwb}
                  {view.carrier ? ` · ${view.carrier}` : ''}
                </dd>
              </div>
            )}
          </dl>

          {Array.isArray(view.items) && view.items.length > 0 && (
            <ul className="portal-items" aria-label="Items in this order">
              {view.items.map((item, idx) => (
                <li key={`${item.title}-${idx}`} className="portal-item-row">
                  {item.imageUrl ? (
                    <img src={item.imageUrl} alt={item.title} className="portal-item-thumb" loading="lazy" />
                  ) : (
                    <div className="portal-item-thumb portal-item-thumb-fallback" aria-hidden="true">
                      <Icon name="package" size={16} />
                    </div>
                  )}
                  <div className="portal-item-meta">
                    <div className="portal-item-title">{item.title}</div>
                    <div className="portal-item-sub">
                      {item.variantTitle ? `Size / Variant: ${item.variantTitle} · ` : ''}Qty {item.quantity}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        {hasActions && (
          // A failed pickup comes first; otherwise the refund form is the thing to do.
          <div className="portal-column">{view.pickup.issue ? [pickup, payout] : [payout, pickup]}</div>
        )}
      </div>

      <Modal
        isOpen={issueOpen}
        onClose={() => setIssueOpen(false)}
        title="Your pickup was not completed"
        description={`The courier could not pick up your return for order ${view.orderName}.`}
        footer={
          <Button
            className="button-primary portal-submit-btn"
            onClick={() => {
              setIssueOpen(false)
              const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
              document.getElementById('pickup-section')?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth' })
            }}
          >
            Fix my pickup
          </Button>
        }
      >
        <p style={{ margin: 0, fontSize: '14px' }}>
          Confirm you are available, share an updated phone number or address, or choose another pickup date below.
        </p>
      </Modal>
    </PortalShell>
  )
}

function PortalShell({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  const [logoFailed, setLogoFailed] = useState(false)
  return (
    <main className="portal-page">
      <header className="portal-topbar">
        <a href="https://youthnic.com" target="_blank" rel="noreferrer" className="portal-brand-link" aria-label="Youthnic">
          {!logoFailed ? (
            <img
              src="/logos/youthnic-horizontal.png"
              alt="Youthnic"
              className="portal-brand-logo"
              onError={() => setLogoFailed(true)}
            />
          ) : (
            <span className="portal-brand">Youthnic</span>
          )}
        </a>
        <div className="portal-tagline">Modernly Ethnic · Surat</div>
      </header>
      <div className={`portal-stack ${wide ? 'is-wide' : ''}`}>{children}</div>
      <footer className="portal-footer">
        Questions? Email <a href="mailto:contact@youthnic.com">contact@youthnic.com</a> · Visit <a href="https://youthnic.com" target="_blank" rel="noreferrer">youthnic.com</a>
        <br />
        This link is permanent for your order. Bookmark it to check your refund any time, and do not share it.
      </footer>
    </main>
  )
}

function useSubmit(onSaved: (v: PortalView) => void) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState('')
  const run = async (call: () => Promise<PortalView>, success: string) => {
    setBusy(true)
    setError('')
    setDone('')
    try {
      onSaved(await call())
      setDone(success)
    } catch (err: any) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, done, run }
}

/** The name a UPI ID is registered to, looked up once typing pauses. Pass '' to look nothing up. */
function useUpiName(token: string, upiId: string) {
  const [found, setFound] = useState<{ upiId: string; name: string | null; error: string } | null>(null)
  useEffect(() => {
    if (!upiId) return
    let current = true
    const timer = setTimeout(() => {
      portalCall<{ name: string | null }>(`${encodeURIComponent(token)}/upi-name`, { upiId })
        .then(({ name }) => current && setFound({ upiId, name, error: '' }))
        // Only "no such UPI ID" stops the customer; a lookup that could not run does not.
        .catch((err) => current && setFound({ upiId, name: null, error: err.status === 400 ? err.message : '' }))
    }, 1500)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [token, upiId])
  const match = found && found.upiId === upiId ? found : null
  return { name: match?.name || null, error: match?.error || '', checking: Boolean(upiId) && !match }
}

function PickupSection({ token, view, onSaved }: { token: string; view: PortalView; onSaved: (v: PortalView) => void }) {
  const [action, setAction] = useState<PickupAction>((view.pickup.response?.action as PickupAction) || 'CONFIRM_AVAILABLE')
  const [phone, setPhone] = useState('')
  const [address, setAddress] = useState('')
  const [pincode, setPincode] = useState('')
  const [preferredDate, setPreferredDate] = useState('')
  const [note, setNote] = useState('')
  const { busy, error, done, run } = useSubmit(onSaved)

  const submit = (e: FormEvent) => {
    e.preventDefault()
    run(
      () =>
        portalCall(`${encodeURIComponent(token)}/pickup`, {
          action,
          note: note || undefined,
          preferredDate: preferredDate || undefined,
          ...(action === 'UPDATE_CONTACT' ? { phone: phone || undefined, address: address || undefined, pincode: pincode || undefined } : {}),
        }),
      'Thank you. Our team will update the courier pickup shortly.'
    )
  }

  return (
    <section className={`portal-card ${view.pickup.issue ? 'portal-card-warning' : ''}`} id="pickup-section">
      <h2 className="portal-heading">{view.pickup.issue ? 'Fix your pickup' : 'Pickup preferences'}</h2>
      {view.pickup.issue && <p className="portal-warning-text">{view.pickup.issue}</p>}
      <form onSubmit={submit} className="portal-form">
        <fieldset className="portal-options">
          <legend>How should we proceed?</legend>
          {(Object.keys(ACTION_TEXT) as PickupAction[]).map((key) => (
            <label key={key} className={`portal-option ${action === key ? 'active' : ''}`}>
              <input
                type="radio"
                className="portal-radio-input"
                name="pickup-action"
                value={key}
                checked={action === key}
                onChange={() => setAction(key)}
              />
              <span className="portal-radio-dot" aria-hidden="true" />
              <span className="portal-option-label">{ACTION_TEXT[key]}</span>
            </label>
          ))}
        </fieldset>
        {action === 'UPDATE_CONTACT' && (
          <>
            <FormField label="New mobile number" htmlFor="portal-phone">
              <input id="portal-phone" inputMode="tel" autoComplete="tel" maxLength={10} value={phone} onChange={(e) => setPhone(e.target.value.replace(/\D/g, '').slice(0, 10))} />
            </FormField>
            <FormField label="New pickup address" htmlFor="portal-address">
              <textarea id="portal-address" rows={3} maxLength={250} value={address} onChange={(e) => setAddress(e.target.value)} />
            </FormField>
            {address.trim() && (
              <FormField label="Pincode" required htmlFor="portal-pincode">
                <input id="portal-pincode" inputMode="numeric" maxLength={6} value={pincode} onChange={(e) => setPincode(e.target.value.replace(/\D/g, '').slice(0, 6))} />
              </FormField>
            )}
          </>
        )}
        <FormField label={action === 'RESCHEDULE' ? 'Pickup date' : 'Preferred date (optional)'} required={action === 'RESCHEDULE'} htmlFor="portal-date">
          <input id="portal-date" type="date" min={istDate(0)} max={istDate(7)} value={preferredDate} onChange={(e) => setPreferredDate(e.target.value)} />
        </FormField>
        <FormField label="Note for courier (optional)" htmlFor="portal-note">
          <input id="portal-note" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Call before arriving" />
        </FormField>
        {error && <p className="portal-error" role="alert">{error}</p>}
        {done && <p className="portal-success" role="status">{done}</p>}
        <Button type="submit" className="button-primary portal-submit-btn" loading={busy} disabled={busy}>
          Save pickup request
        </Button>
      </form>
    </section>
  )
}

function RefundSection({ token, view, onSaved }: { token: string; view: PortalView; onSaved: (v: PortalView) => void }) {
  const [method, setMethod] = useState<'UPI' | 'BANK'>('UPI')
  const [holder, setHolder] = useState('')
  const [upiId, setUpiId] = useState('')
  const [accountNumber, setAccountNumber] = useState('')
  const [accountNumberConfirm, setAccountNumberConfirm] = useState('')
  const [ifsc, setIfsc] = useState('')
  const { busy, error, done, run } = useSubmit(onSaved)

  const upiValid = UPI_PATTERN.test(upiId)
  const upi = useUpiName(token, method === 'UPI' && isUpiReadyForPreview(upiId) ? upiId : '')
  // Said once they leave the field, not while they are still typing.
  const [upiLeft, setUpiLeft] = useState(false)
  const upiError = upi.error || (upiLeft && upiId && !upiValid ? 'Enter the UPI ID like name@okaxis.' : '')
  const ready =
    method === 'UPI'
      ? upiValid && !upi.checking && !upi.error
      : holder.trim().length >= 2 && /^\d{9,18}$/.test(accountNumber) && accountNumberConfirm === accountNumber && IFSC_PATTERN.test(ifsc)

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!ready) {
      if (method === 'UPI' && upiId && !upiValid) setUpiLeft(true)
      return
    }
    run(
      () =>
        portalCall(`${encodeURIComponent(token)}/refund-details`, {
          method,
          ...(method === 'UPI' ? { upiId } : { accountHolder: holder, accountNumber, accountNumberConfirm, ifsc }),
        }),
      'Thank you. Your payout details are saved.'
    )
  }

  return (
    <section className="portal-card">
      <h2 className="portal-heading">Where should we send your refund?</h2>
      <p className="portal-muted">Your details are stored encrypted. You can save them only once.</p>
      <form onSubmit={submit} className="portal-form" autoComplete="off">
        <fieldset className="portal-options portal-options-row">
          <legend>Refund method</legend>
          {(['UPI', 'BANK'] as const).map((m) => (
            <label key={m} className={`portal-option portal-option-card ${method === m ? 'active' : ''}`}>
              <input
                type="radio"
                className="portal-radio-input"
                name="refund-method"
                value={m}
                checked={method === m}
                onChange={() => setMethod(m)}
              />
              <span className="portal-radio-dot" aria-hidden="true" />
              <span className="portal-option-copy">
                <span className="portal-option-title">{m === 'UPI' ? 'UPI ID' : 'Bank account'}</span>
                <span className="portal-option-sub">{m === 'UPI' ? 'Fastest · within 2 hrs' : 'NEFT / IMPS · 1–3 days'}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {method === 'UPI' ? (
          <>
            <FormField label="UPI ID" required htmlFor="portal-upi" hint="Example: name@okaxis or 98xxxxxx@ybl" error={upiError || undefined}>
              <input
                id="portal-upi"
                aria-invalid={Boolean(upiError)}
                onBlur={() => setUpiLeft(true)}
                onFocus={() => setUpiLeft(false)}
                inputMode="email"
                maxLength={100}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={upiId}
                onChange={(e) => setUpiId(e.target.value.replace(/\s/g, '').toLowerCase())}
              />
            </FormField>
            <p className="portal-name-check" role="status">
              {upi.checking ? (
                'Checking the name…'
              ) : upi.name ? (
                <>
                  <Icon name="check" size={15} />
                  <span>Registered to <strong>{upi.name}</strong></span>
                </>
              ) : null}
            </p>
          </>
        ) : (
          <>
            <FormField label="Account holder name" required htmlFor="portal-holder" hint="As it appears in your bank records">
              <input id="portal-holder" maxLength={100} value={holder} onChange={(e) => setHolder(e.target.value)} />
            </FormField>
            <FormField label="Bank account number" required htmlFor="portal-acct">
              <input id="portal-acct" inputMode="numeric" maxLength={18} value={accountNumber} onChange={(e) => setAccountNumber(e.target.value.replace(/\D/g, ''))} />
            </FormField>
            <FormField
              label="Confirm account number"
              required
              htmlFor="portal-acct2"
              error={accountNumberConfirm && !accountNumber.startsWith(accountNumberConfirm) ? 'The two account numbers do not match.' : undefined}
            >
              <input id="portal-acct2" aria-invalid={Boolean(accountNumberConfirm) && !accountNumber.startsWith(accountNumberConfirm)} inputMode="numeric" maxLength={18} value={accountNumberConfirm} onChange={(e) => setAccountNumberConfirm(e.target.value.replace(/\D/g, ''))} onPaste={(e) => e.preventDefault()} />
            </FormField>
            <FormField label="IFSC code" required htmlFor="portal-ifsc" error={ifsc.length === 11 && !IFSC_PATTERN.test(ifsc) ? 'Check the IFSC code, like HDFC0001234.' : undefined}>
              <input id="portal-ifsc" aria-invalid={ifsc.length === 11 && !IFSC_PATTERN.test(ifsc)} maxLength={11} autoCapitalize="characters" value={ifsc} onChange={(e) => setIfsc(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} />
            </FormField>
          </>
        )}
        {ready && (
          <p className="portal-review">
            {view.refund.amount ? `${fmtInr(view.refund.amount)} will go to ` : 'Your refund will go to '}
            <strong>{method === 'UPI' ? upiId : `account ending ${accountNumber.slice(-4)}, ${ifsc}`}</strong>. Check it once more: it cannot be changed after you save.
          </p>
        )}
        {error && <p className="portal-error" role="alert">{error}</p>}
        {done && <p className="portal-success" role="status">{done}</p>}
        <Button type="submit" className="button-primary portal-submit-btn" loading={busy} disabled={busy || !ready}>
          {method === 'UPI' ? 'Save UPI ID' : 'Save bank account'}
        </Button>
      </form>
    </section>
  )
}
