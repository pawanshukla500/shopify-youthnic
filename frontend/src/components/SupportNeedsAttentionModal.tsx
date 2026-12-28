import { useEffect } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import type { SupportNeedsAttentionResponse } from '../shared/types'
import { formatDate } from '../shared/lib'
import { Modal, Icon } from './UI'

const DISMISS_PREFIX = 'youthnic_support_popup_dismissed_'

export function isDismissedToday(dateKey: string): boolean {
  try {
    return localStorage.getItem(`${DISMISS_PREFIX}${dateKey}`) === '1'
  } catch {
    return false
  }
}

export function dismissForToday(dateKey: string): void {
  try {
    localStorage.setItem(`${DISMISS_PREFIX}${dateKey}`, '1')
  } catch {
    // ignore storage quota errors
  }
}

export function SupportNeedsAttentionModal({
  data,
  isOpen,
  onClose,
  onSnoozeToday,
}: {
  data: SupportNeedsAttentionResponse | undefined
  isOpen: boolean
  onClose: () => void
  onSnoozeToday: () => void
}) {
  const navigate = useNavigate()

  useEffect(() => {
    if (!isOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isOpen, onClose])

  const items = Array.isArray(data?.items) ? data.items : []
  if (!data || items.length === 0) return null

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={`${data.total || items.length} ticket${(data.total || items.length) === 1 ? '' : 's'} need human intervention`}
      description="LLM handles routine order status, transit, and refund checks automatically. Review these escalated customer inquiries today."
      maxWidth={620}
    >
      <div className="attention-modal-list">
        {items.map((item) => {
          const isUrgent = item.urgency === 'URGENT'
          return (
            <div key={item.id} className={`attention-row ${isUrgent ? 'is-urgent' : ''}`}>
              <div className="attention-row-main">
                <div className="attention-row-top">
                  <span className={`tone-chip ${isUrgent ? 'tone-chip--danger' : 'tone-chip--warning'}`}>
                    {isUrgent ? 'Urgent' : item.urgency === 'HIGH' ? 'High' : 'Review'}
                  </span>
                  {item.orderId && item.shopifyOrderName ? (
                    <Link
                      to={`/orders/${item.orderId}`}
                      className="attention-order-link"
                      onClick={onClose}
                    >
                      {item.shopifyOrderName}
                    </Link>
                  ) : (
                    <span className="attention-unmatched">Unmatched order</span>
                  )}
                  <span className="attention-row-date">{formatDate(item.createdAt)}</span>
                </div>
                <div className="attention-row-subject">
                  <strong>{item.fromName}</strong> — {item.subject}
                </div>
                {item.reason && (
                  <div className="attention-row-reason">
                    <Icon name="alert" size={12} />
                    <span>{item.reason}</span>
                  </div>
                )}
                {item.preview && <p className="attention-row-preview">{item.preview}</p>}
              </div>
              <button
                type="button"
                className="button button-primary button-small"
                onClick={() => {
                  onClose()
                  navigate(`/support?ticket=${item.id}`)
                }}
              >
                Reply now
              </button>
            </div>
          )
        })}
      </div>

      <div className="attention-modal-footer">
        <button type="button" className="button button-secondary" onClick={onSnoozeToday}>
          Remind me tomorrow
        </button>
        <button
          type="button"
          className="button button-primary"
          onClick={() => {
            onClose()
            navigate('/support?filter=HUMAN')
          }}
        >
          Open Support desk
        </button>
      </div>
    </Modal>
  )
}
