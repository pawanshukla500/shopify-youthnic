import type { SupportActionType, SupportCaseFile } from '../shared/types'
import { formatDate, formatMoney } from '../shared/lib'

const STAGE_LABELS: Record<SupportCaseFile['facts']['stage'], string> = {
  NOT_DISPATCHED: 'Not dispatched yet',
  IN_TRANSIT: 'In transit',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERY_FAILED: 'Delivery attempt failed',
  DELIVERED: 'Delivered',
  RTO_IN_TRANSIT: 'Returning to us (RTO)',
  RTO_RECEIVED: 'Returned and received (RTO)',
  CANCELLED: 'Cancelled',
}

const REASON_LABELS = {
  UNREACHABLE: 'Customer not reachable',
  ADDRESS: 'Address problem',
  REFUSED: 'Declined at the door',
  PAYMENT: 'Cash not ready',
  UNSERVICEABLE: 'Address not serviceable',
}

const RESHIP_LABELS = {
  OFFERED: 'Asked, waiting for the customer',
  CONFIRMED: 'Customer said yes',
  DECLINED: 'Customer said no',
  NEEDS_AGENT: 'Their answer needs your check',
  CREATED: 'New order created',
}

const ACTION_LABELS: Record<SupportActionType, string> = {
  RESHIP: 'Create new order',
  RETURN: 'Book return pickup',
  EXCHANGE: 'Book exchange',
}

function confirmText(type: SupportActionType, facts: SupportCaseFile['facts']): string {
  if (type === 'RESHIP') {
    return `Has the customer agreed to the same address? This creates a new Cash on Delivery order for ${formatMoney(facts.payment.amount)} to replace ${facts.orderName}.`
  }
  return type === 'RETURN'
    ? `Book a reverse pickup for ${facts.orderName}?`
    : `Book the exchange the customer asked for on ${facts.orderName}?`
}

function Line({ label, value }: { label: string; value: string }) {
  return (
    <div className="hd-order-line">
      <span className="hd-kv-label" style={{ flexShrink: 0 }}>{label}</span>
      <span style={{ textAlign: 'right', overflowWrap: 'anywhere' }}>{value}</span>
    </div>
  )
}

/** What the records say about this order, what disagrees, and what can be done about it. */
export function SupportCasePanel({
  caseFile,
  onRunAction,
  running,
}: {
  caseFile: SupportCaseFile
  onRunAction: (type: SupportActionType) => void
  running: SupportActionType | null
}) {
  const { facts } = caseFile
  const failed = ['DELIVERY_FAILED', 'RTO_IN_TRANSIT', 'RTO_RECEIVED'].includes(facts.stage)
  const relevant: SupportActionType[] = facts.stage.startsWith('RTO_')
    ? ['RESHIP']
    : facts.stage === 'DELIVERED'
      ? ['RETURN', 'EXCHANGE']
      : []
  // By what stands now, not by what was done once: a cancelled booking is offered again.
  const offered = relevant.filter((type) => (type === 'RESHIP' ? !facts.replacement : !facts.customerReturn))

  return (
    <div className="hd-order-card">
      <Line label="Parcel" value={STAGE_LABELS[facts.stage]} />
      {facts.lastScan && (
        <Line
          label="Last courier scan"
          value={[facts.lastScan.text, facts.lastScan.location, facts.lastScan.at ? formatDate(facts.lastScan.at) : null]
            .filter(Boolean)
            .join(' · ')}
        />
      )}
      {failed && (
        <Line
          label="Why it failed"
          value={facts.nonDelivery.reason ? REASON_LABELS[facts.nonDelivery.reason] : 'Not confirmed by the courier'}
        />
      )}
      <Line label="Payment" value={[facts.payment.method, facts.payment.financialStatus].filter(Boolean).join(' · ')} />
      <Line
        label="Refund"
        value={facts.refund ? [facts.refund.status, facts.refund.reference].filter(Boolean).join(' · ') : 'None recorded'}
      />
      <Line
        label={facts.customerReturn?.exchange ? 'Exchange' : 'Customer return'}
        value={facts.customerReturn ? facts.customerReturn.status : 'None'}
      />
      {facts.replacement && (
        <Line label="New order" value={`${facts.replacement.orderName} · ${facts.replacement.status}`} />
      )}
      {caseFile.reshipStage && <Line label="Send again?" value={RESHIP_LABELS[caseFile.reshipStage]} />}

      {facts.discrepancies.length > 0 && (
        <div className="hd-meta" style={{ color: 'var(--tone-warning-fg)' }}>
          <strong>Check before replying</strong>
          <ul className="hd-fact-list" style={{ color: 'inherit' }}>
            {facts.discrepancies.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      )}
      {caseFile.actionBlocked && (
        <div className="hd-meta" style={{ color: 'var(--tone-danger-fg)' }}>
          {caseFile.actionBlocked}
        </div>
      )}
      {caseFile.actions.map((action) => (
        <div key={`${action.type}-${action.at}`} className="hd-meta">
          {formatDate(action.at)} · {action.by}: {action.detail}
        </div>
      ))}

      {offered.map((type) => {
        const blocker = caseFile.blockers[type]
        const blocked = Boolean(blocker)
        return (
          <div key={type} style={{ display: 'grid', gap: '3px' }}>
            <button
              type="button"
              className={caseFile.pendingAction === type ? 'hd-send-btn' : 'hd-icon-btn'}
              style={{ justifyContent: 'center' }}
              disabled={Boolean(running)}
              aria-disabled={blocked && !running ? 'true' : undefined}
              aria-describedby={blocker ? `blocker-${type}` : undefined}
              onClick={() => {
                if (running || blocked) return
                if (window.confirm(confirmText(type, facts))) onRunAction(type)
              }}
            >
              {running === type ? 'Working…' : ACTION_LABELS[type]}
            </button>
            {blocker && <span id={`blocker-${type}`} className="hd-meta">{blocker}</span>}
          </div>
        )
      })}
    </div>
  )
}
