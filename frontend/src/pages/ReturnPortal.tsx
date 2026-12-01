import { useEffect, useState, type FormEvent } from 'react'
import { useParams } from 'react-router-dom'
import { Button, FormField, Icon, LoadingState, Modal, useDocumentTitle } from '../components/UI'
import './ReturnPortal.css'

/** What GET /api/portal/returns/:token returns (src/modules/returns/return-portal.ts buildPortalView). */
interface PortalView {
  orderName: string
  customerFirstName: string
  status: string
  returnAwb: string | null
  carrier: string | null
  isExchange: boolean
  locked: boolean
  pickup: {
    canRespond: boolean
    issue: string | null
    response: { action: string; preferredDate: string | null; at: string } | null
  }
  refund: {
    cod: boolean
    refunded: boolean
    canShareDetails: boolean
    shared: { masked: string; at: string } | null
  }
}

type PickupAction = 'CONFIRM_AVAILABLE' | 'UPDATE_CONTACT' | 'RESCHEDULE'

const ACTION_TEXT: Record<PickupAction, string> = {
  CONFIRM_AVAILABLE: 'I am available, please try again',
  UPDATE_CONTACT: 'Change my phone number or address',
  RESCHEDULE: 'Pick up on another date',
}

/** Plain fetch: this page is public, so it must not use the staff API client and its sign-in token. */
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

export function ReturnPortal() {
  useDocumentTitle('Your Youthnic return')
  const { token = '' } = useParams()
  const [view, setView] = useState<PortalView | null>(null)
  const [loadError, setLoadError] = useState('')
  const [issueOpen, setIssueOpen] = useState(false)

  useEffect(() => {
    // A slower response for an earlier token must not overwrite this one.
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
        <LoadingState label="Loading your return…" />
      </PortalShell>
    )
  }

  return (
    <PortalShell>
      <section className="portal-card">
        <p className="portal-eyebrow">Return for order {view.orderName}</p>
        <h1 className="portal-title">Hi {view.customerFirstName}</h1>
        <dl className="portal-facts">
          <div>
            <dt>Status</dt>
            <dd>{view.status}</dd>
          </div>
          {view.returnAwb && (
            <div>
              <dt>Return AWB</dt>
              <dd className="mono">
                {view.returnAwb}
                {view.carrier ? ` · ${view.carrier}` : ''}
              </dd>
            </div>
          )}
        </dl>
      </section>

      {view.locked && (
        <div className="portal-card portal-alert" role="alert">
          <Icon name="alert" size={18} />
          <p>Too many wrong attempts. Please reply to our WhatsApp message and we will help you.</p>
        </div>
      )}

      {view.pickup.canRespond && <PickupSection token={token} view={view} onSaved={setView} />}
      {view.refund.canShareDetails && <RefundSection token={token} view={view} onSaved={setView} />}
      {view.refund.cod && view.refund.shared && !view.refund.canShareDetails && !view.refund.refunded && (
        <section className="portal-card">
          <h2 className="portal-heading">Refund details received</h2>
          <p className="portal-muted">{view.refund.shared.masked}</p>
        </section>
      )}
      {view.refund.refunded && (
        <section className="portal-card portal-done">
          <Icon name="check" size={18} />
          <p>Your refund has been sent. Thank you for shopping with Youthnic.</p>
        </section>
      )}

      <Modal
        isOpen={issueOpen}
        onClose={() => setIssueOpen(false)}
        title="Your pickup was not completed"
        description={`The courier could not pick up your return for order ${view.orderName}.`}
        footer={
          <Button
            className="button-primary"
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
          Tell us you are available, give us a new phone number or address, or pick another date, and we will arrange the pickup again.
        </p>
      </Modal>
    </PortalShell>
  )
}

function PortalShell({ children }: { children: React.ReactNode }) {
  return (
    <main className="portal-page">
      <header className="portal-brand">youthnic</header>
      <div className="portal-stack">{children}</div>
      <footer className="portal-footer">Need help? Reply to our WhatsApp message or write to support@youthnic.com</footer>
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
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 4))}
      />
    </FormField>
  )
}

function PickupSection({ token, view, onSaved }: { token: string; view: PortalView; onSaved: (v: PortalView) => void }) {
  const [action, setAction] = useState<PickupAction>(view.pickup.response?.action as PickupAction || 'CONFIRM_AVAILABLE')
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
      'Thank you. Our team will arrange the pickup and message you the details.'
    )
  }

  return (
    <section className={`portal-card ${view.pickup.issue ? 'portal-card-warning' : ''}`} id="pickup-section">
      <h2 className="portal-heading">{view.pickup.issue ? 'Fix your pickup' : 'Your pickup'}</h2>
      {view.pickup.issue && <p className="portal-warning-text">{view.pickup.issue}</p>}
      {view.pickup.response && (
        <p className="portal-muted">
          You asked: {ACTION_TEXT[view.pickup.response.action as PickupAction] || view.pickup.response.action}
          {view.pickup.response.preferredDate ? ` (${view.pickup.response.preferredDate})` : ''}. You can change it below.
        </p>
      )}
      <form onSubmit={submit} className="portal-form">
        <fieldset className="portal-options">
          <legend>What should we do?</legend>
          {(Object.keys(ACTION_TEXT) as PickupAction[]).map((key) => (
            <label key={key} className={`portal-option ${action === key ? 'active' : ''}`}>
              <input type="radio" name="pickup-action" value={key} checked={action === key} onChange={() => setAction(key)} />
              {ACTION_TEXT[key]}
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
        <FormField label="Anything the courier should know? (optional)" htmlFor="portal-note">
          <input id="portal-note" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Call before coming, available after 4 pm" />
        </FormField>
        <PhoneDigits id="portal-digits-pickup" value={digits} onChange={setDigits} />
        {error && <p className="portal-error" role="alert">{error}</p>}
        {done && <p className="portal-success" role="status">{done}</p>}
        <Button type="submit" className="button-primary" loading={busy} disabled={busy || digits.length !== 4 || view.locked}>
          Send
        </Button>
      </form>
    </section>
  )
}

function RefundSection({ token, view, onSaved }: { token: string; view: PortalView; onSaved: (v: PortalView) => void }) {
  const [editing, setEditing] = useState(!view.refund.shared)
  const [method, setMethod] = useState<'UPI' | 'BANK'>('UPI')
  const [holder, setHolder] = useState('')
  const [upiId, setUpiId] = useState('')
  const [accountNumber, setAccountNumber] = useState('')
  const [accountNumberConfirm, setAccountNumberConfirm] = useState('')
  const [ifsc, setIfsc] = useState('')
  const [digits, setDigits] = useState('')
  const { busy, error, done, run } = useSubmit((v) => {
    onSaved(v)
    setEditing(false)
  })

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
      'Thank you. We will send your refund to these details.'
    )
  }

  return (
    <section className="portal-card">
      <h2 className="portal-heading">Where should we send your refund?</h2>
      <p className="portal-muted">You paid cash on delivery, so we refund to your bank account or UPI. Your details are encrypted and used only for this refund.</p>
      {done && <p className="portal-success" role="status">{done}</p>}
      {view.refund.shared && !editing ? (
        <div className="portal-shared">
          <span>{view.refund.shared.masked}</span>
          <Button className="button-secondary button-small" onClick={() => setEditing(true)}>
            Change
          </Button>
        </div>
      ) : (
        <form onSubmit={submit} className="portal-form" autoComplete="off">
          <fieldset className="portal-options portal-options-row">
            <legend>Refund to</legend>
            {(['UPI', 'BANK'] as const).map((m) => (
              <label key={m} className={`portal-option ${method === m ? 'active' : ''}`}>
                <input type="radio" name="refund-method" value={m} checked={method === m} onChange={() => setMethod(m)} />
                {m === 'UPI' ? 'UPI' : 'Bank account'}
              </label>
            ))}
          </fieldset>
          <FormField label="Account holder name" required htmlFor="portal-holder">
            <input id="portal-holder" maxLength={100} value={holder} onChange={(e) => setHolder(e.target.value)} />
          </FormField>
          {method === 'UPI' ? (
            <FormField label="UPI ID" required htmlFor="portal-upi" hint="Like name@okaxis or 98xxxxxx@ybl">
              <input id="portal-upi" maxLength={100} autoCapitalize="none" value={upiId} onChange={(e) => setUpiId(e.target.value.trim())} />
            </FormField>
          ) : (
            <>
              <FormField label="Account number" required htmlFor="portal-acct">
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
          <Button type="submit" className="button-primary" loading={busy} disabled={busy || digits.length !== 4 || view.locked}>
            Save refund details
          </Button>
        </form>
      )}
    </section>
  )
}
