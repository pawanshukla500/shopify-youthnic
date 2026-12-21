import { useEffect, useRef, useState } from 'react'
import { apiError, getOrderNdrDetails, handleNdrAction } from '../api'
import { carrierTrackingUrl, formatDate, formatMoney, isVelocityCourier } from '../lib'
import { isActiveNdrOrder } from '../../../src/modules/orders/order-tabs'
import type { NdrActionType, Order, OrderNdrDetails } from '../types'
import { ErrorBox, FormField, Icon } from './UI'
import './NdrResolutionModal.css'

export interface NdrResolutionModalProps {
  order: Order | null
  initialAction?: NdrActionType
  onClose: () => void
  onSuccess?: (message: string) => Promise<void> | void
  onSendWhatsAppAlert?: (order: Order) => void
  toast: (kind: 'success' | 'error', message: string) => void
}

export function NdrResolutionModal({
  order,
  initialAction,
  onClose,
  onSuccess,
  onSendWhatsAppAlert,
  toast,
}: NdrResolutionModalProps) {
  const isVelFallback = order
    ? isVelocityCourier(order.shipment?.courier, order.shipment?.labelUrl, order.shipment?.waybillNumber)
    : false

  const [details, setDetails] = useState<OrderNdrDetails | null>(null)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [actionType, setActionType] = useState<NdrActionType>('RE-ATTEMPT')
  const [notes, setNotes] = useState('')
  const [deferDate, setDeferDate] = useState(() => new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10))
  const [editPhone, setEditPhone] = useState('')
  const [editAddress, setEditAddress] = useState('')
  const [editLandmark, setEditLandmark] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)

  const cardRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // Initialize form state and pull live Velocity / Delhivery NDR details on open.
  useEffect(() => {
    if (!order) {
      setDetails(null)
      setSubmitError(null)
      return
    }

    const defaultAct =
      initialAction && (!isVelFallback || initialAction !== 'DEFER_DLV')
        ? initialAction
        : 'RE-ATTEMPT'
    setActionType(defaultAct)
    setNotes('')
    setSubmitError(null)
    setDeferDate(new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10))
    setEditPhone(order.customerPhone || '')
    setEditAddress(
      isVelFallback
        ? order.customerAddress || ''
        : [order.customerAddress, order.customerCity, order.customerState, order.customerPincode]
            .filter(Boolean)
            .join(', ')
    )
    setEditLandmark('')

    let active = true
    setIsRefreshing(true)
    getOrderNdrDetails(order.id, true)
      .then((res) => {
        if (!active || !res || typeof res !== 'object' || !('orderId' in res)) return
        setDetails(res as OrderNdrDetails)
        if ((res as OrderNdrDetails).courier === 'Velocity') {
          setEditAddress((res as OrderNdrDetails).customer.address || order.customerAddress || '')
          setActionType((prev) => (prev === 'DEFER_DLV' ? 'RE-ATTEMPT' : prev))
        }
      })
      .catch(() => {
        // Silent fallback so mock/offline tests and quick actions stay usable.
      })
      .finally(() => {
        if (active) setIsRefreshing(false)
      })

    return () => {
      active = false
    }
  }, [order?.id, initialAction, isVelFallback])

  // Escape key, focus trap, and focus restoration when dialog opens/closes.
  useEffect(() => {
    if (!order) return
    const previous = document.activeElement as HTMLElement | null
    const dialog = cardRef.current
    const focusables = () =>
      Array.from(
        dialog?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), a[href]'
        ) ?? []
      )
    focusables()[0]?.focus()

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (!isSubmitting) {
          event.preventDefault()
          onCloseRef.current()
        }
        return
      }
      if (event.key === 'Tab') {
        const items = focusables()
        if (!items.length) return
        const first = items[0]
        const last = items[items.length - 1]
        const outside = !dialog?.contains(document.activeElement)
        if (event.shiftKey && (document.activeElement === first || outside)) {
          event.preventDefault()
          last?.focus()
        } else if (!event.shiftKey && (document.activeElement === last || outside)) {
          event.preventDefault()
          first?.focus()
        }
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      previous?.focus()
    }
  }, [order?.id, isSubmitting])

  if (!order) return null

  const courier = details?.courier ?? (isVelFallback ? 'Velocity' : 'Delhivery')
  const isVelocity = courier === 'Velocity'
  const waybill = details?.waybillNumber ?? order.shipment?.waybillNumber ?? ''
  const activeNdr = details ? details.isActiveNdr : isActiveNdrOrder(order)
  const customer = details?.customer ?? {
    name: order.customerName,
    phone: order.customerPhone,
    address: order.customerAddress,
    city: order.customerCity,
    state: order.customerState,
    pincode: order.customerPincode,
  }
  const ndrReason =
    details?.ndrReason || order.ndrReason || order.shipment?.trackingStatus || 'Delivery attempt failed'
  const trackingLocation = details?.trackingLocation || order.shipment?.trackingLocation || 'Destination hub'
  const attemptsCount = details?.attemptsCount ?? order.ndrAttempts ?? 1
  const maxReattempts = details?.maxReattempts ?? (isVelocity ? 2 : 3)
  const isCod = (details?.payment.method ?? order.paymentMethod) === 'COD'
  const phoneDigits = (customer.phone || '').replace(/\D/g, '').slice(-10)
  const recentScans = details?.recentScans ?? []

  const refreshLive = async () => {
    setIsRefreshing(true)
    setSubmitError(null)
    try {
      const fresh = await getOrderNdrDetails(order.id, true)
      if (fresh && typeof fresh === 'object' && 'orderId' in fresh) {
        setDetails(fresh as OrderNdrDetails)
        if (!(fresh as OrderNdrDetails).isActiveNdr) {
          toast('success', `${order.shopifyOrderName} updated to ${(fresh as OrderNdrDetails).orderStatus}.`)
          await onSuccess?.('NDR status refreshed')
        } else {
          toast('success', `Synced live ${courier} status for ${order.shopifyOrderName}.`)
        }
      }
    } catch (err) {
      toast('error', apiError(err))
    } finally {
      setIsRefreshing(false)
    }
  }

  const handleSubmit = async () => {
    setSubmitError(null)
    if (actionType === 'DEFER_DLV' && !/^\d{4}-\d{2}-\d{2}$/.test(deferDate)) {
      setSubmitError('Select a valid deferred delivery date (YYYY-MM-DD).')
      return
    }
    if (actionType === 'EDIT_DETAILS' && !editPhone.trim() && !editAddress.trim() && !editLandmark.trim()) {
      setSubmitError('Enter a corrected 10-digit phone number and/or street address.')
      return
    }

    setIsSubmitting(true)
    try {
      const res = await handleNdrAction(order.id, actionType, {
        notes: notes.trim() || undefined,
        deferredDate: actionType === 'DEFER_DLV' ? deferDate : undefined,
        phone: actionType === 'EDIT_DETAILS' ? editPhone.trim() || undefined : undefined,
        address: actionType === 'EDIT_DETAILS' ? editAddress.trim() || undefined : undefined,
        landmark: actionType === 'EDIT_DETAILS' && isVelocity ? editLandmark.trim() || undefined : undefined,
      })
      const successMsg = res.message || 'NDR action submitted successfully.'
      toast('success', successMsg)
      await onSuccess?.(successMsg)
      onClose()
    } catch (err) {
      const msg = apiError(err)
      setSubmitError(msg)
      toast('error', msg)
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <div
      className="modal-backdrop ndr-modal-backdrop"
      onClick={() => !isSubmitting && onClose()}
    >
      <div
        ref={cardRef}
        className="modal-card ndr-modal-card"
        role="dialog"
        aria-modal="true"
        aria-label="Resolve NDR"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div className="modal-header-left">
            <div className="modal-icon-badge danger">
              <Icon name="alert" size={20} />
            </div>
            <div>
              <h3 id="ndr-modal-title" className="modal-title">
                NDR exception: {order.shopifyOrderName}
              </h3>
              <p className="modal-desc">
                {courier}
                {details?.subCarrier ? ` (${details.subCarrier})` : ''}
                {waybill ? ` · AWB ${waybill}` : ''} · {activeNdr ? 'Choose recovery action' : 'Closed / RTO status'}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="modal-close-btn"
            aria-label="Close NDR dialog"
            disabled={isSubmitting}
            onClick={onClose}
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        <div className="modal-body ndr-modal-body">
          {/* Customer & payment context */}
          <div className="ndr-customer-box">
            <div className="ndr-customer-main">
              <span className="ndr-customer-title">
                {order.shopifyOrderName} · {customer.name}
              </span>
              <span className="ndr-customer-address">
                {[customer.address, customer.city, customer.state].filter(Boolean).join(', ')}
                {customer.pincode ? ` (${customer.pincode})` : ''}
              </span>
              <div className="ndr-customer-contacts">
                {phoneDigits ? (
                  <>
                    <a
                      href={`tel:+91${phoneDigits}`}
                      className="ndr-contact-chip"
                      title="Call customer"
                    >
                      <Icon name="phone" size={12} />
                      {customer.phone}
                    </a>
                    {onSendWhatsAppAlert ? (
                      <button
                        type="button"
                        className="ndr-contact-chip is-whatsapp"
                        onClick={() => onSendWhatsAppAlert(order)}
                      >
                        <Icon name="message" size={12} />
                        WhatsApp NDR Alert
                      </button>
                    ) : (
                      <a
                        href={`https://wa.me/91${phoneDigits}?text=${encodeURIComponent(
                          `Hi ${customer.name}, delivery for your Youthnic order ${order.shopifyOrderName} failed. Please confirm your availability and address so we can arrange a re-attempt.`
                        )}`}
                        target="_blank"
                        rel="noreferrer"
                        className="ndr-contact-chip is-whatsapp"
                      >
                        <Icon name="message" size={12} />
                        WhatsApp buyer
                      </a>
                    )}
                  </>
                ) : (
                  <span className="ndr-customer-address">No phone on order</span>
                )}
              </div>
            </div>

            <div className="ndr-payment-col">
              <span className="ndr-amount">{formatMoney(order.totalAmount, order.currency)}</span>
              <span className={`ndr-pay-pill ${isCod ? 'is-cod' : ''}`}>
                {isCod ? 'COD collect at door' : 'Prepaid'}
              </span>
            </div>
          </div>

          {/* Live NDR Reason, Attempts & Sync */}
          <div className={`ndr-diagnostics-card ${activeNdr ? '' : 'is-closed'}`}>
            <div className="ndr-diag-top">
              <div className="ndr-diag-carrier">
                <span>
                  {courier}
                  {details?.subCarrier ? ` · ${details.subCarrier}` : ''}
                </span>
                {waybill && (
                  <a
                    href={carrierTrackingUrl(courier, waybill)}
                    target="_blank"
                    rel="noreferrer"
                    className="ndr-awb-mono"
                    style={{ color: 'inherit', textDecoration: 'underline' }}
                  >
                    {waybill}
                  </a>
                )}
              </div>

              <div className="ndr-diag-meta-row">
                {attemptsCount > 0 && (
                  <span className="ndr-attempt-pill">
                    Attempt {attemptsCount} / {maxReattempts}
                  </span>
                )}
                <button
                  type="button"
                  className="ndr-sync-inline-btn"
                  onClick={refreshLive}
                  disabled={isRefreshing || isSubmitting}
                >
                  <Icon name="refresh" size={12} />
                  {isRefreshing ? 'Syncing…' : `Sync ${courier}`}
                </button>
              </div>
            </div>

            <div className="ndr-reason-line">{ndrReason}</div>

            <div className="ndr-location-line">
              <span>Location: {trackingLocation}</span>
              {(details?.trackingUpdatedAt || order.shipment?.trackingUpdatedAt) && (
                <span>
                  Updated {formatDate(details?.trackingUpdatedAt || order.shipment?.trackingUpdatedAt || '')}
                </span>
              )}
              {details && details.ndrNotificationsCount > 0 && (
                <span>
                  {details.ndrNotificationsCount} NDR WhatsApp alert{details.ndrNotificationsCount === 1 ? '' : 's'} sent
                </span>
              )}
            </div>

            {isVelocity && activeNdr && attemptsCount >= 2 && (
              <div style={{ fontSize: '12px', color: 'var(--tone-warning-fg)', fontWeight: 600 }}>
                2+ delivery attempts recorded. Velocity re-attempt API rejects parcels after max courier attempts — confirm buyer commitment before retrying or initiate RTO.
              </div>
            )}
          </div>

          {/* Scan timeline */}
          {recentScans.length > 0 && (
            <div className="ndr-scans-box">
              <div className="ndr-scans-title">Latest courier scans</div>
              <ul className="ndr-scans-list">
                {recentScans.slice(0, 4).map((scan, idx) => (
                  <li className="ndr-scan-item" key={`${scan.scannedAt || idx}-${scan.status}`}>
                    <div className="ndr-scan-main">
                      <strong>{scan.status}</strong>
                      {(scan.remark || scan.location) && (
                        <span style={{ color: 'var(--muted)' }}>
                          {[scan.remark, scan.location].filter(Boolean).join(' · ')}
                        </span>
                      )}
                    </div>
                    {scan.scannedAt && <span className="ndr-scan-time">{formatDate(scan.scannedAt)}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {!activeNdr ? (
            <div className="orders-modal-note is-danger" style={{ borderColor: 'var(--tone-warning-border)', background: 'var(--tone-warning-bg)', color: 'var(--tone-warning-fg)' }}>
              <Icon name="alert" size={16} />
              <span>
                This shipment is currently marked <strong>{details?.orderStatus || order.status}</strong> and is no longer an active NDR. Click Sync {courier} above or close this dialog.
              </span>
            </div>
          ) : (
            <>
              <fieldset className="ndr-fieldset">
                <legend className="ndr-fieldset-legend">
                  Select {courier} NDR action
                </legend>
                <div className={`ndr-actions-grid ${isVelocity ? 'is-three' : ''}`}>
                  <label className={`ndr-choice-card ${actionType === 'RE-ATTEMPT' ? 'is-selected' : ''}`}>
                    <div className="ndr-choice-head">
                      <input
                        type="radio"
                        name="ndrAction"
                        value="RE-ATTEMPT"
                        aria-label="Re-attempt delivery"
                        checked={actionType === 'RE-ATTEMPT'}
                        onChange={() => setActionType('RE-ATTEMPT')}
                      />
                      <span>Re-attempt delivery</span>
                    </div>
                    <p>
                      {isVelocity
                        ? 'Trigger Velocity Re-attempt API and notify customer via WhatsApp.'
                        : 'Request Delhivery re-attempt tomorrow and notify customer via WhatsApp.'}
                    </p>
                  </label>

                  {!isVelocity && (
                    <label className={`ndr-choice-card ${actionType === 'DEFER_DLV' ? 'is-selected' : ''}`}>
                      <div className="ndr-choice-head">
                        <input
                          type="radio"
                          name="ndrAction"
                          value="DEFER_DLV"
                          aria-label="Defer delivery date"
                          checked={actionType === 'DEFER_DLV'}
                          onChange={() => setActionType('DEFER_DLV')}
                        />
                        <span>Defer delivery date</span>
                      </div>
                      <p>Schedule delivery up to 6 days out via Delhivery async NDR API.</p>
                    </label>
                  )}

                  <label className={`ndr-choice-card ${actionType === 'EDIT_DETAILS' ? 'is-selected' : ''}`}>
                    <div className="ndr-choice-head">
                      <input
                        type="radio"
                        name="ndrAction"
                        value="EDIT_DETAILS"
                        aria-label={isVelocity ? 'Update phone or street' : 'Correct phone or address'}
                        checked={actionType === 'EDIT_DETAILS'}
                        onChange={() => setActionType('EDIT_DETAILS')}
                      />
                      <span>{isVelocity ? 'Update phone / street' : 'Correct phone / address'}</span>
                    </div>
                    <p>
                      {isVelocity
                        ? 'Send updated phone & street address via Velocity Re-attempt API.'
                        : 'Push corrected consignee details to Delhivery while parcel is pending.'}
                    </p>
                  </label>

                  <label className={`ndr-choice-card is-danger ${actionType === 'RTO' ? 'is-selected' : ''}`}>
                    <div className="ndr-choice-head">
                      <input
                        type="radio"
                        name="ndrAction"
                        value="RTO"
                        aria-label="Return to origin"
                        checked={actionType === 'RTO'}
                        onChange={() => setActionType('RTO')}
                      />
                      <span>Return to origin (RTO)</span>
                    </div>
                    <p>
                      {isVelocity
                        ? 'Initiate RTO via Velocity API and move shipment back to warehouse.'
                        : 'Cancel delivery and return parcel to Surat warehouse.'}
                    </p>
                  </label>
                </div>
              </fieldset>

              {!isVelocity && actionType === 'DEFER_DLV' && (
                <FormField label="Deferred delivery date (max 6 days out)">
                  <input
                    type="date"
                    value={deferDate}
                    min={new Date().toISOString().slice(0, 10)}
                    max={new Date(Date.now() + 6 * 86400000).toISOString().slice(0, 10)}
                    onChange={(e) => setDeferDate(e.target.value)}
                    disabled={isSubmitting}
                  />
                </FormField>
              )}

              {actionType === 'EDIT_DETAILS' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  <div className={isVelocity ? 'ndr-fields-grid' : ''}>
                    <FormField label="Corrected phone">
                      <input
                        type="text"
                        placeholder="10-digit customer phone"
                        value={editPhone}
                        onChange={(e) => setEditPhone(e.target.value)}
                        disabled={isSubmitting}
                      />
                    </FormField>
                    {isVelocity && (
                      <FormField label="Landmark (optional)">
                        <input
                          type="text"
                          placeholder="Near metro, temple, society gate…"
                          value={editLandmark}
                          onChange={(e) => setEditLandmark(e.target.value)}
                          disabled={isSubmitting}
                        />
                      </FormField>
                    )}
                  </div>
                  <FormField label={isVelocity ? 'Updated street address' : 'Corrected full address'}>
                    <input
                      type="text"
                      placeholder={
                        isVelocity
                          ? 'House/flat, building, street line'
                          : 'Full corrected delivery address with pincode'
                      }
                      value={editAddress}
                      onChange={(e) => setEditAddress(e.target.value)}
                      disabled={isSubmitting}
                    />
                  </FormField>
                  {isVelocity && (
                    <p className="ndr-field-hint">
                      Velocity Re-attempt API keeps destination city ({customer.city}) and pincode ({customer.pincode}) fixed.
                    </p>
                  )}
                </div>
              )}

              <FormField label="Courier remarks (optional)">
                <input
                  type="text"
                  placeholder="e.g. Customer requested evening delivery / Verified alternate phone"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  disabled={isSubmitting}
                />
              </FormField>
            </>
          )}

          {submitError && <ErrorBox message={submitError} />}
        </div>

        <div className="modal-footer">
          <button
            type="button"
            className="modal-btn-cancel"
            disabled={isSubmitting}
            onClick={onClose}
          >
            Cancel
          </button>
          {activeNdr && (
            <button
              type="button"
              className={actionType === 'RTO' ? 'modal-btn-danger' : 'button button-primary'}
              disabled={isSubmitting}
              onClick={handleSubmit}
            >
              {isSubmitting
                ? 'Submitting action…'
                : actionType === 'RE-ATTEMPT'
                  ? 'Schedule Courier Re-Attempt'
                  : actionType === 'DEFER_DLV'
                    ? 'Defer Delivery'
                    : actionType === 'EDIT_DETAILS'
                      ? isVelocity
                        ? 'Update & Re-Attempt'
                        : 'Push Corrected Details'
                      : 'Mark Return to Origin (RTO)'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
