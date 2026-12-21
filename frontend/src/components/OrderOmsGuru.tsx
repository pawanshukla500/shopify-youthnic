import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiError, getOrderOmsGuruStatus, syncExternalOrderFulfillment, syncOrderOmsGuru } from '../shared/api'
import { formatDate, isVelocityCourier, labelize } from '../shared/lib'
import type { Order } from '../shared/types'
import { Button, ErrorBox, Icon, LoadingState, Panel, PanelHeading, useToast } from './UI'
import './OrderOmsGuru.css'

export function OrderOmsGuru({ order, id = 'order-omsguru' }: { order: Order; id?: string }) {
  const cache = useQueryClient()
  const toast = useToast()
  const key = ['order-omsguru', String(order.id)]

  const query = useQuery({
    queryKey: key,
    queryFn: () => getOrderOmsGuruStatus(order.id),
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  })

  const refreshOrderData = async () => {
    await Promise.all([
      cache.invalidateQueries({ queryKey: key }),
      cache.invalidateQueries({ queryKey: ['order', String(order.id)] }),
      cache.invalidateQueries({ queryKey: ['orders'] }),
      cache.invalidateQueries({ queryKey: ['order-activity', String(order.id)] }),
    ])
  }

  const syncMutation = useMutation({
    mutationFn: async () => {
      const ext = await syncExternalOrderFulfillment(order.id)
      let guru: any = null
      let guruError: string | null = null
      if (query.data?.enabled) {
        try {
          guru = await syncOrderOmsGuru(order.id)
        } catch (err) {
          guruError = apiError(err)
        }
      }
      return { ext, guru, guruError }
    },
    onSuccess: async ({ ext, guru, guruError }) => {
      if (ext.found && ext.waybillNumber) {
        toast.toast('success', ext.message || `Synced tracking ID ${ext.waybillNumber} (${ext.courier || 'Velocity'})`)
        if (guruError) {
          toast.toast('error', `OMS Guru sync failed: ${guruError}`)
        }
      } else if (guruError) {
        toast.toast('error', `OMS Guru sync failed: ${guruError}`)
      } else if (guru?.omsGuru?.lastOutcome) {
        toast.toast('success', `Synced external status (OMS Guru: ${labelize(guru.omsGuru.lastOutcome)}).`)
      } else {
        toast.toast('success', 'Checked Velocity, Shopify, and Delhivery ONE.')
      }
      await refreshOrderData()
    },
    onError: (err) => toast.toast('error', apiError(err)),
  })

  const view = query.data
  const link = view?.omsGuru
  const isVel = isVelocityCourier(order.shipment?.courier, order.shipment?.labelUrl, order.shipment?.waybillNumber)
  const localAwb = order.shipment?.waybillNumber || null
  const hasLiveLocalAwb = Boolean(
    localAwb && !['ERROR', 'CANCELLED'].includes(String(order.shipment?.status || ''))
  )
  const guruAwb = link?.shipmentTracker || null
  const outcomeTone =
    link?.lastOutcome === 'VERIFIED' || link?.lastOutcome === 'MATCHED'
      ? 'is-success'
      : link?.lastOutcome === 'CONFLICT' || link?.lastOutcome === 'ERROR'
      ? 'is-danger'
      : 'is-neutral'

  return (
    <Panel className="order-omsguru" id={id}>
      <PanelHeading
        title="External OMS & Velocity sync"
        action={
          <Button
            type="button"
            className="button-secondary button-small"
            loading={syncMutation.isPending}
            onClick={() => syncMutation.mutate()}
          >
            <Icon name="refresh" size={13} />
            Sync OMS Guru & tracking
          </Button>
        }
      />

      {query.isPending ? (
        <LoadingState label="Checking external OMS status…" />
      ) : query.isError ? (
        <ErrorBox compact message={apiError(query.error)} />
      ) : (
        <>
          <div className="omsguru-summary-bar" role="status">
            <span className={`omsguru-status-pill ${outcomeTone}`}>
              {!view?.enabled
                ? 'OMS Guru disabled'
                : link?.lastOutcome
                ? labelize(link.lastOutcome)
                : 'Not checked yet'}
            </span>
            <span className="omsguru-summary-note">
              {link?.pendingReason ||
                link?.lastError ||
                (hasLiveLocalAwb
                  ? `Local shipment linked (${isVel ? 'Velocity' : order.shipment?.courier || 'Carrier'}: ${localAwb}).`
                  : 'Reconciles external shipments created via OMS Guru or Velocity API and pulls live tracking scans.')}
            </span>
          </div>

          <dl className="omsguru-facts-grid">
            <div>
              <dt>Shopify & order ID link</dt>
              <dd>
                {order.shopifyOrderName}
                {view?.shopifyOrderNumber && !order.shopifyOrderName.includes(String(view.shopifyOrderNumber))
                  ? ` (#${view.shopifyOrderNumber})`
                  : ''}{' '}
                · {(view?.shopifyFulfillmentStatus || order.fulfillmentStatus) === 'fulfilled' ? 'Fulfilled' : 'Unfulfilled'}
              </dd>
            </div>
            <div>
              <dt>AWB generation state</dt>
              <dd>
                {(view?.awbGenerated ?? hasLiveLocalAwb)
                  ? `Generated (${isVel ? 'Velocity' : order.shipment?.courier || 'Courier'})`
                  : guruAwb
                  ? 'Generated in OMS Guru (syncing)'
                  : view?.enabled && view?.velocityEnabled
                  ? 'Not generated yet (Velocity & OMS Guru ready)'
                  : view?.velocityEnabled
                  ? 'Not generated yet (Velocity ready)'
                  : 'Not generated yet'}
              </dd>
            </div>
            <div>
              <dt>Youthnic order stage</dt>
              <dd>{labelize(order.status)}</dd>
            </div>
            <div>
              <dt>OMS Guru observed stage</dt>
              <dd>{link?.observedStatus || 'Not checked'}</dd>
            </div>
            <div>
              <dt>Local tracking AWB</dt>
              <dd className="mono">{localAwb || 'Not assigned'}</dd>
            </div>
            <div>
              <dt>OMS Guru tracker AWB</dt>
              <dd className="mono">{guruAwb || 'None'}</dd>
            </div>
            <div>
              <dt>Courier partner</dt>
              <dd>{order.shipment?.courier || link?.shippingCompany || 'Not assigned'}</dd>
            </div>
            <div>
              <dt>Last external check</dt>
              <dd>{link?.updatedAt ? formatDate(link.updatedAt) : 'Not synced yet'}</dd>
            </div>
          </dl>
        </>
      )}
    </Panel>
  )
}
