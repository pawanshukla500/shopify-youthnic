import { useEffect, useState, type FormEvent } from 'react'
import { useParams } from 'react-router-dom'
import { Button, FormField, Icon, LoadingState, Modal, useDocumentTitle } from '../components/UI'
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
  locked: boolean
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

async function portalCall(path: string, body?: unknown): Promise<PortalView> {
  const res = await fetch(`/api/portal/returns/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || 'Something went wrong. Please try again.')
  return data
}

function istDate(offsetDays: number): string {
  return new Date(Date.now() + 5.5 * 3600_000 + offsetDays * 86400_000).toISOString().slice(0, 10)
}

function stepIndex(code?: string, refunded?: boolean): number {
  if (refunded || code === 'REFUNDED') return 4
  if (code === 'QC_APPROVED' || code === 'REFUND_PENDING') return 3
  if (code === 'RECEIVED' || code === 'QC_PENDING') return 3
  if (code === 'PICKED_UP' || code === 'IN_TRANSIT') return 2
  return 1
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

  const stage = stepIndex(view.returnStatusCode, view.refund.refunded)
  const hasRrnReceipt = Boolean(view.refund.rrn || view.refund.arn || view.refund.refunded)

  return (
    <PortalShell>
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

      {/* Order & Return Status Card */}
      <section className="portal-card">
        <p className="portal-eyebrow">
          {view.isExchange ? 'Exchange' : 'Return'} for order {view.orderName}
        </p>
        <h1 className="portal-title">Hi {view.customerFirstName},</h1>

        <div className="portal-stepper" aria-label="Return progress">
          {['Requested', 'Picked up', 'Quality check', 'Refund sent'].map((label, i) => (
            <div key={label} className={`portal-step ${i + 1 <= stage ? 'is-done' : ''}`}>
              <span className="portal-step-bar" />
              <span>{label}</span>
            </div>
          ))}
        </div>

        <dl className="portal-facts">
          <div>
            <dt>Current status</dt>
            <dd>{view.status}</dd>
          </div>
          {view.orderTotal ? (
            <div>
              <dt>Order amount</dt>
              <dd>{fmtInr(view.orderTotal)}{view.refund.cod ? ' (Cash on Delivery)' : ''}</dd>
            </div>
          ) : null}
          {view.returnAwb && (
            <div>
              <dt>Reverse AWB</dt>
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

      {view.locked && (
        <div className="portal-card portal-alert" role="alert">
          <Icon name="alert" size={18} />
          <p>Too many wrong attempts. Please reply to our email at contact@youthnic.com and our team will assist you.</p>
        </div>
      )}

      {view.pickup.canRespond && <PickupSection token={token} view={view} onSaved={setView} />}
      {view.refund.cod && !view.isExchange && (
        view.refund.shared && !view.refund.canShareDetails ? (
          <section className="portal-card">
            <h2 className="portal-heading">Refund details saved</h2>
            <p className="portal-muted">
              Your payout details were submitted once and locked securely. As soon as your refund is sent, your bank RRN will appear highlighted at the top of this page.
            </p>
            <div className="portal-locked-box">
              <strong style={{ fontSize: '13.5px', color: '#171513' }}>{view.refund.shared.masked}</strong>
              <span style={{ fontSize: '12px', color: '#78716c' }}>
                Submitted on {new Date(view.refund.shared.at).toLocaleDateString('en-IN', { dateStyle: 'medium' })} · Need a correction? Email contact@youthnic.com
              </span>
            </div>
          </section>
        ) : view.refund.canShareDetails ? (
          <RefundSection token={token} view={view} onSaved={setView} />
        ) : null
      )}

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

function PortalShell({ children }: { children: React.ReactNode }) {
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
      <div className="portal-stack">{children}</div>
      <footer className="portal-footer">
        Questions? Email <a href="mailto:contact@youthnic.com">contact@youthnic.com</a> · Visit <a href="https://youthnic.com" target="_blank" rel="noreferrer">youthnic.com</a>
        <br />
        This link is permanent for your order — bookmark it anytime to check your refund &amp; RRN status.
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

function PhoneDigits({ value, onChange, id }: { value: string; onChange: (v: string) => void; id: string }) {
  return (
    <FormField label="Last 4 digits of the phone number on your order" required htmlFor={id}>
      <input
        id={id}
        inputMode="numeric"
        autoComplete="off"
        maxLength={4}
        placeholder="e.g. 4321"
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 4))}
      />
    </FormField>
  )
}

function PickupSection({ token, view, onSaved }: { token: string; view: PortalView; onSaved: (v: PortalView) => void }) {
  const [action, setAction] = useState<PickupAction>((view.pickup.response?.action as PickupAction) || 'CONFIRM_AVAILABLE')
  const [phone, setPhone] = useState('')
  const [address, setAddress] = useState('')
  const [pincode, setPincode] = useState('')
  const [preferredDate, setPreferredDate] = useState('')
  const [note, setNote] = useState('')
  const [digits, setDigits] = useState('')
  const { busy, error, done, run } = useSubmit(onSaved)

  const submit = (e: FormEvent) => {
    e.preventDefault()
    run(
      () =>
        portalCall(`${encodeURIComponent(token)}/pickup`, {
          action,
          phoneLast4: digits,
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
        <PhoneDigits id="portal-digits-pickup" value={digits} onChange={setDigits} />
        {error && <p className="portal-error" role="alert">{error}</p>}
        {done && <p className="portal-success" role="status">{done}</p>}
        <Button type="submit" className="button-primary portal-submit-btn" loading={busy} disabled={busy || digits.length !== 4 || view.locked}>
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
  const [digits, setDigits] = useState('')
  const { busy, error, done, run } = useSubmit(onSaved)

  const submit = (e: FormEvent) => {
    e.preventDefault()
    run(
      () =>
        portalCall(`${encodeURIComponent(token)}/refund-details`, {
          method,
          accountHolder: holder,
          phoneLast4: digits,
          ...(method === 'UPI' ? { upiId } : { accountNumber, accountNumberConfirm, ifsc }),
        }),
      'Thank you. Your payout details are saved securely and locked.'
    )
  }

  return (
    <section className="portal-card">
      <h2 className="portal-heading">COD refund payout details</h2>
      <p className="portal-muted">
        Please enter your UPI ID or bank account once. Details are encrypted (AES-256-GCM) and locked after submission for your safety.
      </p>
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
        <FormField label="Account holder name" required htmlFor="portal-holder">
          <input id="portal-holder" maxLength={100} value={holder} onChange={(e) => setHolder(e.target.value)} />
        </FormField>
        {method === 'UPI' ? (
          <FormField label="UPI ID" required htmlFor="portal-upi" hint="Example: name@okaxis or 98xxxxxx@ybl">
            <input id="portal-upi" maxLength={100} autoCapitalize="none" value={upiId} onChange={(e) => setUpiId(e.target.value.trim())} />
          </FormField>
        ) : (
          <>
            <FormField label="Bank account number" required htmlFor="portal-acct">
              <input id="portal-acct" inputMode="numeric" maxLength={18} value={accountNumber} onChange={(e) => setAccountNumber(e.target.value.replace(/\D/g, ''))} />
            </FormField>
            <FormField label="Confirm account number" required htmlFor="portal-acct2">
              <input id="portal-acct2" inputMode="numeric" maxLength={18} value={accountNumberConfirm} onChange={(e) => setAccountNumberConfirm(e.target.value.replace(/\D/g, ''))} onPaste={(e) => e.preventDefault()} />
            </FormField>
            <FormField label="IFSC code" required htmlFor="portal-ifsc">
              <input id="portal-ifsc" maxLength={11} autoCapitalize="characters" value={ifsc} onChange={(e) => setIfsc(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} />
            </FormField>
          </>
        )}
        <PhoneDigits id="portal-digits-refund" value={digits} onChange={setDigits} />
        {error && <p className="portal-error" role="alert">{error}</p>}
        {done && <p className="portal-success" role="status">{done}</p>}
        <Button type="submit" className="button-primary portal-submit-btn" loading={busy} disabled={busy || digits.length !== 4 || view.locked}>
          Submit once &amp; lock securely
        </Button>
      </form>
    </section>
  )
}
