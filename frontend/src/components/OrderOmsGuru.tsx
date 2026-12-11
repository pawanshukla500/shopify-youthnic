import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiError, checkOrderOmsGuru, getOrderOmsGuru } from '../api'
import { formatDate, labelize } from '../lib'
import { omsGuruPanelState } from '../omsguru-status'
import type { Order } from '../types'
import { Button, ErrorBox, Icon, LoadingState, Panel, PanelHeading } from './UI'
import './OrderOmsGuru.css'

export function OrderOmsGuru({ order }: { order: Order }) {
  const cache = useQueryClient()
  const key = ['order-omsguru', String(order.id)]
  const query = useQuery({
    queryKey: key, queryFn: () => getOrderOmsGuru(order.id),
    staleTime: 30_000, retry: false, refetchOnWindowFocus: false,
  })
  const check = useMutation({
    mutationFn: () => checkOrderOmsGuru(order.id),
    onSuccess: async () => {
      await Promise.all([
        cache.invalidateQueries({ queryKey: key }),
        cache.invalidateQueries({ queryKey: ['order-activity', String(order.id)] }),
      ])
    },
  })
  const view = query.data
  const state = view ? omsGuruPanelState(view) : null
  const link = view?.omsGuru
  const awbLabels = {
    NOT_CHECKED: 'Not checked',
    NOT_APPLICABLE: 'No shipment to compare',
    MISSING_LOCAL: 'No local AWB',
    MISSING_REMOTE: 'AWB missing in OMS Guru',
    MATCH: 'AWBs match',
    CONFLICT: 'AWBs differ',
  }
  return <Panel className="order-omsguru" id="order-omsguru">
    <PanelHeading title="OMS Guru" action={
      <Button type="button" className="button-secondary" loading={check.isPending}
        disabled={query.isPending || (!query.isError && !view?.enabled)}
        onClick={() => { if (query.isError) void query.refetch(); else check.mutate() }}>
        <Icon name="refresh" size={14} />{query.isError ? 'Reload status' : 'Check again'}
      </Button>
    } />
    {query.isPending && <LoadingState label="Loading OMS Guru status…" />}
    {query.isError && <ErrorBox compact message={apiError(query.error)} />}
    {check.isError && <ErrorBox compact message={apiError(check.error)} />}
    {view && state && <>
      <div className="omsguru-feedback" role="status" aria-live="polite">
        <span className={`status-badge status-${state.tone}`}>{check.isPending ? 'Checking OMS Guru…' : state.label}</span>
        <p>{state.message}</p>
      </div>
      <dl className="omsguru-comparison">
        <div><dt>Youthnic · expected</dt><dd>{view.expectedStatus}</dd><span>{labelize(order.status)}</span></div>
        <div><dt>OMS Guru · observed</dt><dd>{link?.observedStatus || 'Not checked'}</dd><span>{link?.updatedAt ? `Checked ${formatDate(link.updatedAt)}` : 'No remote check recorded'}</span></div>
      </dl>
      <dl className="omsguru-facts">
        <div><dt>AWB comparison</dt><dd>{awbLabels[view.awbMatch]}</dd></div>
        <div><dt>Local AWB</dt><dd className="mono">{view.shipment?.waybillMasked || 'None'}</dd></div>
        <div><dt>OMS Guru AWB</dt><dd className="mono">{link?.shipmentTracker || 'None'}</dd></div>
        <div><dt>Courier</dt><dd>{view.shipment?.courier || 'Not assigned'}</dd></div>
        <div><dt>Channel</dt><dd>{link?.channel || 'Not matched'}</dd></div>
        <div><dt>Warehouse</dt><dd>{link?.warehouse || 'Not matched'}</dd></div>
        <div><dt>Linked sub-orders</dt><dd>{link?.channelSubOrderIds?.length ?? 0}</dd></div>
      </dl>
      <a className="omsguru-doc-link" href="https://app.swaggerhub.com/apis-docs/ketan9/OMSGuruAPI/1.0.1?view=elementsDocs" target="_blank" rel="noreferrer">
        Review the published API <Icon name="external" size={13} />
      </a>
      {!!link?.history?.length && <details className="omsguru-history">
        <summary>Recent checks ({link.history.length})</summary>
        <ol>{link.history.slice(-8).reverse().map((entry, index) => <li key={`${entry.at}-${index}`}>
          <time dateTime={entry.at}>{formatDate(entry.at)}</time>
          <strong>{labelize(entry.outcome)}</strong>
          <span>Expected: {entry.expected || '—'} · Observed: {entry.observed || '—'}</span>
          {entry.note && <span>{entry.note}</span>}
        </li>)}</ol>
      </details>}
    </>}
  </Panel>
}
