import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  downloadOrderLabelFile,
  downloadSingleInvoiceFile,
  downloadSingleLabelAndInvoiceFile,
  downloadSingleLabelPdf,
  openPrintableOrderInvoice,
  openPrintableOrderLabel,
  openPrintableOrderLabelAndInvoice,
  refreshOrderLabel,
  syncExternalOrderFulfillment,
} from '../shared/api'
import { carrierTrackingUrl, isVelocityCourier, normalizeCourierName } from '../shared/lib'
import { isActiveNdrOrder, isApprovedForDispatch, isHighRtoCancel, isManifestRejected, isPrepaidOrder } from '../../../src/modules/orders/order-tabs'
import type { NdrActionType, Order } from '../shared/types'
import { Icon } from './UI'
import { BrandLogo } from './BrandLogo'

type Toast = (kind: 'success' | 'error', message: string) => void

export function OrderLogisticsActions({
  order,
  needsDispatch,
  isCodConfirmed,
  dispatching,
  confirmingCod,
  refunding,
  onDispatch,
  onConfirmCod,
  onCancel,
  onDelete,
  onNdr,
  onNdrQuickAction,
  onRefund,
  onEmail,
  onChanged,
  toast,
}: {
  order: Order
  needsDispatch: boolean
  isCodConfirmed: boolean
  dispatching: boolean
  confirmingCod: boolean
  refunding: boolean
  onDispatch: () => void
  onConfirmCod: () => void
  onCancel: () => void
  onDelete: () => void
  onNdr: () => void
  onNdrQuickAction?: (action: NdrActionType) => void
  onRefund: () => void
  onEmail: () => void
  onChanged: () => void
  toast: Toast
}) {
  const [open, setOpen] = useState(false)
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  // A low-wallet manifest stores a reserved AWB that Delhivery never created.
  // Hide it so the row stays a dispatch action, not a carrier tracking link.
  const manifestRejected = isManifestRejected(order)
  const waybill = manifestRejected ? undefined : order.shipment?.waybillNumber
  const activeReturn = (order.returns || []).find((row) => !['REFUNDED', 'CANCELLED'].includes(row.returnStatus))
  const showNdr = isActiveNdrOrder(order)
  const isRtoInitiated = order.status === 'RTO_INITIATED' || order.shipment?.status === 'RTO'
  const showRtoRefund = order.status === 'RTO_DELIVERED' && order.paymentMethod !== 'COD' && order.financialStatus !== 'refunded'
  const showRestocked = order.status === 'RTO_DELIVERED' && !showRtoRefund
  const canCancel = waybill
    ? !['CANCELLED', 'DELIVERED', 'RTO_DELIVERED', 'REFUNDED'].includes(order.status)
    : !['CANCELLED', 'REFUNDED'].includes(order.status)
  const awaitingPickup = Boolean(
    waybill && (order.shipment?.status === 'CREATED' || /manifest/i.test(order.shipment?.trackingStatus || ''))
  )

  useEffect(() => {
    if (!open) return
    const close = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node) && !buttonRef.current?.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setOpen(false)
        buttonRef.current?.focus()
      }
    }
    const dismiss = () => setOpen(false)
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', dismiss)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
    }
  }, [open])

  const toggleMenu = () => {
    if (open) {
      setOpen(false)
      return
    }
    const rect = buttonRef.current?.getBoundingClientRect()
    if (!rect) return
    setMenuPos({ top: rect.bottom + 4, left: Math.max(8, rect.right - 188) })
    setOpen(true)
  }

  const run = async (label: string, action: () => Promise<void>) => {
    try {
      await action()
    } catch (err: any) {
      toast('error', err?.message || `Could not ${label}`)
    }
  }

  const isVel = isVelocityCourier(order.shipment?.courier, order.shipment?.labelUrl, waybill)
  const displayCourier = isVel ? 'Velocity' : 'Delhivery'

  return (
    <div className="logistics-cell" onClick={(event) => event.stopPropagation()}>
      {waybill ? (
        <a
          href={carrierTrackingUrl(order.shipment?.courier, waybill)}
          target="_blank"
          rel="noreferrer"
          className="waybill-track-link logistics-awb"
          title={`Track ${waybill} on ${displayCourier}`}
        >
          <BrandLogo
            brand={isVel ? 'velocity' : (order.shipment?.courier || 'delhivery')}
            variant="logo"
            className="logistics-carrier-mark"
          />
          <span className="mono">{waybill}</span>
        </a>
      ) : null}

      {activeReturn?.returnWaybillNumber ? (
        <a
          href={carrierTrackingUrl(activeReturn.carrier, activeReturn.returnWaybillNumber)}
          target="_blank"
          rel="noreferrer"
          className="reverse-awb"
          title="Reverse pickup. Delhivery updates this from carrier scans."
        >
          <Icon name="return" size={11} />
          <span className="mono">{activeReturn.returnWaybillNumber}</span>
          <span>{activeReturn.trackingStatus || activeReturn.returnStatus.toLowerCase().replace(/_/g, ' ')}</span>
        </a>
      ) : null}

      {order.shipment?.status === 'ERROR' && order.shipment.errorMessage ? (
        <div className="manifest-error" title={order.shipment.errorMessage}>
          {order.shipment.errorMessage.toLowerCase().includes('insufficient balance')
            ? 'Low Delhivery wallet'
            : 'Manifest failed'}
        </div>
      ) : null}

      <div className="logistics-actions">
        {waybill ? (
          <>
            <button
              type="button"
              className="btn-pack btn-pack-primary"
              title="Print label, then invoice"
              onClick={() => openPrintableOrderLabelAndInvoice(order.id)}
            >
              Print
            </button>
            <button
              type="button"
              className="btn-pack"
              title="Download label, then invoice"
              onClick={() =>
                run('download the pack', async () => {
                  await downloadSingleLabelAndInvoiceFile(order.id, waybill)
                  toast('success', `Downloaded label and invoice for ${order.shopifyOrderName}`)
                })
              }
            >
              <Icon name="download" size={13} />
            </button>
          </>
        ) : needsDispatch ? (
          <button type="button" className="btn-pack btn-pack-primary" disabled={dispatching} onClick={onDispatch}>
            {dispatching ? 'Booking…' : 'Dispatch'}
          </button>
        ) : !isApprovedForDispatch(order) && !isHighRtoCancel(order) && ['NEW', 'DISPATCH_PENDING'].includes(order.status) ? (
          <button
            type="button"
            className="btn-pack btn-pack-amber"
            disabled={confirmingCod}
            title={isPrepaidOrder(order) ? 'Confirm prepaid order and add #CONFIRMED tag' : 'Confirm COD order and add #CONFIRMED tag'}
            onClick={onConfirmCod}
          >
            {confirmingCod ? 'Confirming…' : isPrepaidOrder(order) ? 'Confirm order' : 'Confirm COD'}
          </button>
        ) : null}

        {showNdr ? (
          <button
            type="button"
            className="btn-pack btn-pack-danger"
            title={order.ndrReason || order.shipment?.trackingStatus || 'View NDR failure details & trigger courier action'}
            onClick={onNdr}
          >
            Resolve NDR
          </button>
        ) : null}

        <div className="row-more" ref={menuRef}>
          <button
            type="button"
            className="btn-pack"
            ref={buttonRef}
            aria-expanded={open}
            aria-haspopup="menu"
            onClick={toggleMenu}
          >
            More
          </button>
          {open && menuPos ? (
            <div className="row-more-menu" role="menu" style={{ position: 'fixed', top: menuPos.top, left: menuPos.left }}>
              {waybill ? (
                <>
                  <button type="button" role="menuitem" onClick={() => { setOpen(false); openPrintableOrderLabel(order.id) }}>
                    Print label
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpen(false)
                      run('download the label', async () => {
                        await downloadOrderLabelFile(order.id, waybill)
                        toast('success', `Downloaded label for ${order.shopifyOrderName}`)
                      })
                    }}
                  >
                    Download label
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpen(false)
                      run('refetch the label', async () => {
                        const res = await refreshOrderLabel(order.id)
                        toast(res.pdfReady ? 'success' : 'error', res.message || `Refetched label for ${order.shopifyOrderName}`)
                        onChanged()
                      })
                    }}
                  >
                    Refetch label
                  </button>
                  {!isVel ? (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setOpen(false)
                        run('download the Delhivery PDF', async () => {
                          await downloadSingleLabelPdf(waybill)
                          toast('success', `Downloaded label for ${waybill}`)
                        })
                      }}
                    >
                      Delhivery PDF
                    </button>
                  ) : null}
                  <button type="button" role="menuitem" onClick={() => { setOpen(false); openPrintableOrderInvoice(order.id) }}>
                    Print invoice
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpen(false)
                      run('download the invoice', async () => {
                        await downloadSingleInvoiceFile(order.id, order.shopifyOrderName)
                        toast('success', `Downloaded invoice for ${order.shopifyOrderName}`)
                      })
                    }}
                  >
                    Download invoice
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOpen(false)
                    run('fetch the AWB', async () => {
                      const res = await syncExternalOrderFulfillment(order.id)
                      if (res.found && res.waybillNumber) {
                        toast('success', `Found AWB ${res.waybillNumber}`)
                        onChanged()
                      } else {
                        toast('error', res.message || 'No external fulfillment found yet.')
                      }
                    })
                  }}
                >
                  Fetch AWB
                </button>
              )}
              {showNdr ? (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpen(false)
                      if (onNdrQuickAction) onNdrQuickAction('RE-ATTEMPT')
                      else onNdr()
                    }}
                  >
                    Schedule re-attempt
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpen(false)
                      if (onNdrQuickAction) onNdrQuickAction('EDIT_DETAILS')
                      else onNdr()
                    }}
                  >
                    {isVel ? 'Update phone / street' : 'Correct phone / address'}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="is-danger"
                    onClick={() => {
                      setOpen(false)
                      if (onNdrQuickAction) onNdrQuickAction('RTO')
                      else onNdr()
                    }}
                  >
                    Initiate RTO
                  </button>
                </>
              ) : null}
              {order.status === 'DELIVERED' && !activeReturn ? (
                <Link role="menuitem" to={`/orders/${order.id}#return-panel`} onClick={() => setOpen(false)}>
                  Create reverse pickup
                </Link>
              ) : null}
              <button type="button" role="menuitem" onClick={() => { setOpen(false); onEmail() }}>
                Email customer
              </button>
              {showRtoRefund ? (
                <button type="button" role="menuitem" disabled={refunding} onClick={() => { setOpen(false); onRefund() }}>
                  {refunding ? 'Refunding…' : 'Auto-refund'}
                </button>
              ) : null}
              {showRestocked ? <span className="row-more-note">COD restocked</span> : null}
              {canCancel && !isRtoInitiated ? (
                <button type="button" role="menuitem" className="is-danger" onClick={() => { setOpen(false); onCancel() }}>
                  Cancel order
                </button>
              ) : null}
              {order.status === 'CANCELLED' ? (
                <button type="button" role="menuitem" className="is-danger" onClick={() => { setOpen(false); onDelete() }}>
                  Delete order
                </button>
              ) : null}
              {awaitingPickup ? <span className="row-more-note">Awaiting courier pickup</span> : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
