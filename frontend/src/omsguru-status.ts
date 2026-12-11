import type { OmsGuruOrderView } from '../../src/modules/omsguru/omsguru.types'

export function omsGuruPanelState(view: OmsGuruOrderView) {
  if (!view.enabled) return { label: 'Not configured', tone: 'neutral', message: 'OMS Guru is disabled or its server credentials are not configured.' }
  if (!view.omsGuru) return { label: 'Not checked', tone: 'neutral', message: 'Check the existing Shopify-channel order in OMS Guru. No new order or shipment will be created.' }
  if (view.verified) return { label: 'Verified', tone: 'success', message: 'The last check confirmed the expected remote stage and any required AWB match. This is read-back evidence, not proof that Youthnic performed a remote write.' }
  const outcome = view.omsGuru.lastOutcome
  if (outcome === 'BLOCKED_WRITE') return { label: 'Update blocked', tone: 'warning', message: 'OMS Guru has not reached the expected state. Its published API does not provide the required existing-order stage/AWB write. Checking again only reads remote state.' }
  if (outcome === 'CONFLICT') return { label: 'Conflict', tone: 'danger', message: view.omsGuru.pendingReason || view.omsGuru.lastError || 'The remote order, warehouse, channel or AWB does not match. Review it before taking action.' }
  if (outcome === 'ERROR') return { label: 'Check failed', tone: 'danger', message: view.omsGuru.lastError || 'The OMS Guru request failed. Check the connection and try again.' }
  if (outcome === 'PENDING_MATCH') return { label: 'Waiting for OMS Guru', tone: 'warning', message: view.omsGuru.pendingReason || 'The expected remote order or tracking update has not appeared yet.' }
  return { label: 'Check required', tone: 'warning', message: 'An earlier match does not verify the current order stage. Check again to compare the latest state.' }
}
