import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { apiError, reraiseReturnPickup, rescheduleReturnPickup } from '../shared/api'
import type { ReturnRecord } from '../shared/types'
import { Button, FormField, Icon, Modal, useToast } from './UI'

/** Confirmation for Cancel & Re-raise / Reschedule. The button locks while the request runs. */
export function PickupActionModal({
  target,
  onClose,
  onDone,
}: {
  target: { item: ReturnRecord; mode: 'reraise' | 'reschedule' }
  onClose: () => void
  onDone: () => void
}) {
  const toast = useToast()
  const [reason, setReason] = useState('')
  const reraise = target.mode === 'reraise'
  const item = target.item
  const mutation = useMutation({
    mutationFn: () => (reraise ? reraiseReturnPickup(item.id, reason.trim()) : rescheduleReturnPickup(item.id, reason.trim())),
    onSuccess: (res: any) => {
      toast.toast(
        'success',
        reraise ? `Pickup re-raised: new AWB ${res.newWaybill} (${res.oldWaybill} cancelled).` : `Pickup rescheduled for AWB ${res.waybill}.`
      )
      onDone()
    },
    onError: (err) => toast.toast('error', apiError(err)),
  })
  const busy = mutation.isPending

  return (
    <Modal
      isOpen
      onClose={busy ? () => undefined : onClose}
      title={reraise ? 'Cancel and re-raise this pickup?' : 'Reschedule this pickup?'}
      description={`${item.order?.shopifyOrderName || `Return #${item.id}`} · ${item.carrier || 'Courier'} AWB ${item.returnWaybillNumber}`}
      footer={
        <>
          <Button className="button-secondary" onClick={onClose} disabled={busy}>
            Keep as is
          </Button>
          <Button className="button-primary" loading={busy} disabled={busy || !reason.trim()} onClick={() => mutation.mutate()}>
            {reraise ? 'Cancel & Re-raise' : 'Reschedule'}
          </Button>
        </>
      }
    >
      <p style={{ margin: '0 0 10px', fontSize: '13px' }}>
        <strong>Pickup issue:</strong> {item.pickupAction?.issue || 'Not recorded'}
      </p>
      {reraise ? (
        <ol style={{ margin: '0 0 12px', paddingLeft: '18px', fontSize: '13px', lineHeight: 1.6 }}>
          <li>Cancel AWB {item.returnWaybillNumber} with {item.carrier || 'the courier'}.</li>
          <li>Book a new reverse pickup and get the new AWB.</li>
          <li>Save the new AWB in Shopify and here; the old one stays in history as "Cancelled (Re-raised)".</li>
          <li>Write who did it, when and why to the audit log, and message the customer the new AWB.</li>
        </ol>
      ) : (
        <p style={{ margin: '0 0 12px', fontSize: '13px' }}>Delhivery will attempt the pickup again on the same AWB.</p>
      )}
      <FormField label="Reason (saved in the audit log)" required>
        <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} maxLength={500} placeholder="e.g. Customer confirmed availability on call" />
      </FormField>
    </Modal>
  )
}

/**
 * Pickup Issue badge plus Cancel & Re-raise / Reschedule for one return, with
 * the confirmation modal. Enabled only when the server says so
 * (`pickupAction`); otherwise disabled with the reason as tooltip.
 */
export function PickupActionButtons({ item, orderName }: { item: ReturnRecord; orderName?: string }) {
  const queryClient = useQueryClient()
  const [mode, setMode] = useState<'reraise' | 'reschedule' | null>(null)
  const action = item.pickupAction
  if (!action) return null
  const target = { ...item, order: item.order ?? ({ shopifyOrderName: orderName } as ReturnRecord['order']) } as ReturnRecord
  return (
    <div className="pickup-actions">
      {action.issue && (
        <span className="badge-pill badge-pickup-issue" title={action.issue}>
          <Icon name="alert" size={11} />
          Pickup Issue: {action.issue}
        </span>
      )}
      <div className="pickup-actions-buttons">
        <span title={action.reraise.enabled ? 'Cancel this pickup and book a new one' : action.reraise.reason}>
          <Button className="button-small button-secondary" disabled={!action.reraise.enabled} onClick={() => setMode('reraise')}>
            <Icon name="refresh" size={12} />
            Cancel & Re-raise
          </Button>
        </span>
        <span title={action.reschedule.enabled ? 'Ask the courier to attempt the pickup again' : action.reschedule.reason}>
          <Button className="button-small button-secondary" disabled={!action.reschedule.enabled} onClick={() => setMode('reschedule')}>
            <Icon name="clock" size={12} />
            Reschedule
          </Button>
        </span>
      </div>
      {!action.reraise.enabled && <span className="pickup-actions-hint">{action.reraise.reason}</span>}
      {mode && (
        <PickupActionModal
          target={{ item: target, mode }}
          onClose={() => setMode(null)}
          onDone={async () => {
            setMode(null)
            await Promise.all([
              queryClient.invalidateQueries({ queryKey: ['order'] }),
              queryClient.invalidateQueries({ queryKey: ['returns'] }),
              queryClient.invalidateQueries({ queryKey: ['orders'] }),
            ])
          }}
        />
      )}
    </div>
  )
}
