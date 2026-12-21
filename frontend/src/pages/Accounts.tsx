import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  apiError,
  auditGmailSettlements,
  downloadAccountsReport,
  downloadTallyXml,
  downloadTallyMastersXml,
  emailAccountsReport,
  getAccountsOverview,
  getStateMonthlyAccounting,
  getTrialBalance,
  getJournalVouchers,
  getClosingHistory,
  closeMonthNow,
  getBankStatementLines,
  getGatewayBatches,
  getFreightBills,
  getProviderBills,
  saveProviderBill,
  deleteProviderBill,
  syncProviderBills,
  syncGmailSettlements,
  downloadGstRegister,
  getPackChecks,
  downloadPack,
  downloadPackFile,
  sendPack,
  PACK_FILE_NAMES,
  importAccountsFile,
  runAccountsNow,
  saveAccountsRecipients,
  type AccountsImportKind,
  type AccountsImportResult,
  type ProviderCode,
} from '../api'
import {
  Button,
  ErrorBox,
  FormField,
  Icon,
  LoadingState,
  PageIntro,
  Panel,
  PanelHeading,
  useDocumentTitle,
  useToast,
} from '../components/UI'
import { formatDate, formatMoney } from '../lib'

function defaultMonth(): string {
  const ist = new Date(Date.now() + 5.5 * 3600 * 1000)
  const year = ist.getUTCMonth() === 0 ? ist.getUTCFullYear() - 1 : ist.getUTCFullYear()
  const month = ist.getUTCMonth() === 0 ? 12 : ist.getUTCMonth()
  return `${year}-${String(month).padStart(2, '0')}`
}


type AccountsTab = 'reports' | 'sales' | 'charges' | 'payments' | 'tally'

const UPLOADS: Array<{
  kind: AccountsImportKind
  title: string
  what: string
  where: string
  withRemittanceFields?: boolean
}> = [
  {
    kind: 'DELHIVERY_REMITTANCE',
    title: 'Delhivery COD remittance',
    what: 'Marks Delhivery COD orders as paid into the bank, with the UTR.',
    where: 'Delhivery One → Finances → Remittance → open a remittance → download the AWB list (.xlsx or .csv).',
    withRemittanceFields: true,
  },
  {
    kind: 'VELOCITY_REMITTANCE',
    title: 'Velocity COD remittance',
    what: 'Marks Velocity COD orders as paid into the bank with UTR.',
    where: 'Velocity Shipping Dashboard → Remittances → download remittance details.',
    withRemittanceFields: true,
  },
  {
    kind: 'DELHIVERY_CHARGES',
    title: 'Delhivery shipping charges',
    what: 'Replaces estimated shipping with actual billed freight: forward, RTO and reverse pickup.',
    where: 'Delhivery One → Finances → Wallet → Transactions → Download Ledger.',
  },
  {
    kind: 'PG_SETTLEMENT',
    title: 'Prepaid settlement & Bank Statement',
    what: 'Reconciles Easebuzz, PhonePe & GoKwik settlements with bank statement lines.',
    where: 'Gateway dashboard → Settlements or Net Banking Statement (.csv / .xlsx).',
  },
]

function UploadCard({ upload, onDone }: { upload: (typeof UPLOADS)[number]; onDone: () => void }) {
  const toast = useToast()
  const [file, setFile] = useState<File | null>(null)
  const [utr, setUtr] = useState('')
  const [remittanceRef, setRemittanceRef] = useState('')
  const [remittedAt, setRemittedAt] = useState('')
  const [result, setResult] = useState<AccountsImportResult | null>(null)

  const mutation = useMutation({
    mutationFn: () => {
      if (!file) throw new Error('Choose a file first.')
      return importAccountsFile(
        upload.kind,
        file,
        upload.withRemittanceFields ? { utr: utr.trim() || undefined, remittanceRef: remittanceRef.trim() || undefined, remittedAt: remittedAt || undefined } : undefined
      )
    },
    onSuccess: (data) => {
      setResult(data)
      toast.toast(
        data.matchedCount > 0 ? 'success' : 'error',
        `${upload.title}: ${data.matchedCount} of ${data.rowCount} rows matched${data.closedNow ? ` · ${data.closedNow} order(s) moved to Payment Received` : ''}.`
      )
      onDone()
    },
    onError: (error) => toast.toast('error', apiError(error)),
  })

  return (
    <Panel style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
      <div>
        <h3 style={{ margin: 0, fontSize: '15px' }}>{upload.title}</h3>
        <p style={{ margin: '4px 0 0', fontSize: '12px', color: 'var(--muted)' }}>{upload.what}</p>
        <p style={{ margin: '6px 0 0', fontSize: '12px', color: 'var(--muted)' }}>
          <strong>Source:</strong> {upload.where}
        </p>
      </div>

      <input
        type="file"
        accept=".csv,.xlsx,.xls"
        onChange={(e) => setFile(e.target.files?.[0] || null)}
        style={{ fontSize: '13px' }}
      />

      {upload.withRemittanceFields && (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
          <FormField label="Bank UTR" hint="Optional if inside file">
            <input value={utr} onChange={(e) => setUtr(e.target.value)} placeholder="e.g. 427218392182" />
          </FormField>
          <FormField label="Remittance Ref" hint="Optional">
            <input value={remittanceRef} onChange={(e) => setRemittanceRef(e.target.value)} placeholder="e.g. REMIT-1234" />
          </FormField>
        </div>
      )}

      <Button
        className="button-primary button-small"
        loading={mutation.isPending}
        disabled={!file}
        onClick={() => mutation.mutate()}
      >
        Upload &amp; Reconcile
      </Button>

      {result && (
        <div style={{ fontSize: '12px', background: 'var(--bg-subtle, rgba(0,0,0,0.02))', padding: '8px', borderRadius: '6px' }}>
          Matched: <strong>{result.matchedCount}</strong> / {result.rowCount} rows
          {result.unmatched && result.unmatched.length > 0 && (
            <span style={{ color: 'var(--muted)', display: 'block', marginTop: '2px' }}>
              Unmatched: {result.unmatched.slice(0, 3).join(', ')}{result.unmatched.length > 3 ? '…' : ''}
            </span>
          )}
        </div>
      )}
    </Panel>
  )
}

const BILL_STATUS: Record<string, { label: string; color: string }> = {
  MATCHED: { label: 'Matched', color: 'var(--tone-success-fg)' },
  VARIANCE: { label: 'Variance: check', color: 'var(--tone-danger-fg)' },
  INVOICE_PENDING: { label: 'Bill not entered', color: 'var(--muted)' },
}

const EMPTY_BILL = { provider: 'EASEBUZZ' as ProviderCode, invoiceNumber: '', invoiceDate: '', taxableAmount: '', igst: '', cgst: '', sgst: '', totalAmount: '' }

/** Provider monthly bills (Easebuzz, PhonePe, Velocity, Delhivery) against the charges already in our books. */
function ProviderBillsTab({ month }: { month: string }) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [form, setForm] = useState(EMPTY_BILL)
  const bills = useQuery({ queryKey: ['provider-bills', month], queryFn: () => getProviderBills(month) })
  const set = (key: keyof typeof EMPTY_BILL) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [key]: e.target.value }))
  const num = (v: string) => (v.trim() === '' ? 0 : Number(v))

  const save = useMutation({
    mutationFn: () => saveProviderBill({
      provider: form.provider,
      period: month,
      invoiceNumber: form.invoiceNumber.trim(),
      invoiceDate: form.invoiceDate,
      taxableAmount: num(form.taxableAmount),
      igst: num(form.igst),
      cgst: num(form.cgst),
      sgst: num(form.sgst),
      totalAmount: num(form.totalAmount),
    }),
    onSuccess: () => {
      toast.toast('success', `Bill ${form.invoiceNumber} saved for ${month}.`)
      setForm(EMPTY_BILL)
      queryClient.invalidateQueries({ queryKey: ['provider-bills'] })
    },
    onError: (error) => toast.toast('error', apiError(error)),
  })

  const remove = useMutation({
    mutationFn: deleteProviderBill,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['provider-bills'] }),
    onError: (error) => toast.toast('error', apiError(error)),
  })

  const syncBills = useMutation({
    mutationFn: () => syncProviderBills({ month, syncVelocityApiCharges: true }),
    onSuccess: ({ sync }) => {
      const msg = sync.configured
        ? `Synced via API: ${sync.imported} new, ${sync.updated} updated${sync.velocityChargesSynced ? `, ${sync.velocityChargesSynced} Velocity AWBs audited` : ''}.`
        : 'Gmail API is not configured.'
      toast.toast(sync.errors.length && !sync.imported && !sync.updated ? 'error' : 'success', msg)
      queryClient.invalidateQueries({ queryKey: ['provider-bills'] })
      queryClient.invalidateQueries({ queryKey: ['pack-checks'] })
    },
    onError: (error) => toast.toast('error', apiError(error)),
  })

  return (
    <>
      <Panel style={{ marginBottom: '16px' }}>
        <PanelHeading
          eyebrow={`Bills for ${month}`}
          title="Enter or fetch a provider's monthly tax invoice"
          action={
            <Button className="button-secondary" loading={syncBills.isPending} onClick={() => syncBills.mutate()}>
              Fetch Easebuzz &amp; Velocity bills (API)
            </Button>
          }
        />
        <p style={{ margin: '0 0 12px', fontSize: '13px', color: 'var(--muted)' }}>
          Copy the totals from the invoice PDF (e.g. Easebuzz: Base 4426.11, IGST 796.70, Total 5222.81). The month's Tally Excel then carries a
          Purchase voucher for the bill and a Journal that cancels it against the charges already deducted, so the provider ledger closes to zero.
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '8px', alignItems: 'end' }}>
          <FormField label="Provider">
            <select value={form.provider} onChange={set('provider')}>
              <option value="EASEBUZZ">Easebuzz</option>
              <option value="PHONEPE">PhonePe</option>
              <option value="VELOCITY">Velocity</option>
              <option value="DELHIVERY">Delhivery</option>
            </select>
          </FormField>
          <FormField label="Invoice no">
            <input value={form.invoiceNumber} onChange={set('invoiceNumber')} placeholder="N2627/000099618" />
          </FormField>
          <FormField label="Invoice date">
            <input type="date" value={form.invoiceDate} onChange={set('invoiceDate')} />
          </FormField>
          <FormField label="Taxable (₹)">
            <input inputMode="decimal" value={form.taxableAmount} onChange={set('taxableAmount')} />
          </FormField>
          <FormField label="IGST (₹)">
            <input inputMode="decimal" value={form.igst} onChange={set('igst')} />
          </FormField>
          <FormField label="CGST (₹)">
            <input inputMode="decimal" value={form.cgst} onChange={set('cgst')} />
          </FormField>
          <FormField label="SGST (₹)">
            <input inputMode="decimal" value={form.sgst} onChange={set('sgst')} />
          </FormField>
          <FormField label="Invoice total (₹)">
            <input inputMode="decimal" value={form.totalAmount} onChange={set('totalAmount')} />
          </FormField>
          <Button
            className="button-primary"
            loading={save.isPending}
            disabled={!form.invoiceNumber.trim() || !form.invoiceDate || !form.totalAmount}
            onClick={() => save.mutate()}
          >
            Save bill
          </Button>
        </div>
      </Panel>

      <Panel className="table-panel">
        <PanelHeading eyebrow="Reconciliation" title="Bill vs charges in our books" />
        {bills.isLoading && <LoadingState label="Reconciling provider bills…" />}
        {bills.isError && <ErrorBox message={apiError(bills.error)} />}
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Provider</th>
                <th>Bill(s)</th>
                <th style={{ textAlign: 'right' }}>Bill total</th>
                <th style={{ textAlign: 'right' }}>Our books (taxable + GST)</th>
                <th style={{ textAlign: 'right' }}>Our books total</th>
                <th style={{ textAlign: 'right' }}>Variance</th>
                <th>Status</th>
                <th>Basis</th>
              </tr>
            </thead>
            <tbody>
              {bills.data?.rows.map((row) => (
                <tr key={row.provider}>
                  <td><strong>{row.label}</strong></td>
                  <td>
                    {row.invoices.length === 0 && <span style={{ color: 'var(--muted)' }}>None</span>}
                    {row.invoices.map((inv) => (
                      <div key={inv.id} style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                        <code>{inv.invoiceNumber}</code>
                        <span className="tabular-nums">{formatMoney(Number(inv.totalAmount))}</span>
                        <button
                          type="button"
                          aria-label={`Delete bill ${inv.invoiceNumber}`}
                          style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--tone-danger-fg)' }}
                          onClick={() => window.confirm(`Delete bill ${inv.invoiceNumber}?`) && remove.mutate(inv.id)}
                        >
                          <Icon name="close" size={13} />
                        </button>
                      </div>
                    ))}
                  </td>
                  <td className="amount-cell">{row.invoices.length ? formatMoney(row.invoiceTotal) : '—'}</td>
                  <td className="amount-cell">{formatMoney(row.consumption.taxable)} + {formatMoney(row.consumption.gst)}</td>
                  <td className="amount-cell" style={{ fontWeight: 700 }}>{formatMoney(row.consumption.total)}</td>
                  <td className="amount-cell" style={{ color: row.status === 'VARIANCE' ? 'var(--tone-danger-fg)' : undefined }}>
                    {row.variance === null ? '—' : formatMoney(row.variance)}
                  </td>
                  <td><span style={{ color: BILL_STATUS[row.status].color, fontWeight: 600, fontSize: '12px' }}>{BILL_STATUS[row.status].label}</span></td>
                  <td style={{ fontSize: '12px', color: 'var(--muted)' }}>
                    {row.consumption.basis} · {row.consumption.lines} line(s)
                    {row.consumption.estimated > 0 && <span style={{ color: 'var(--tone-danger-fg)' }}> · {row.consumption.estimated} still on estimate</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
    </>
  )
}

const PACK_FILE_LABELS = ['Sales (state-wise)', 'Returns (state-wise)', 'Net sales (state-wise)', 'Other charges', 'Order level', 'Reconciliation']

/** The monthly accounts pack: checks, downloads (same as the 12th email) and send. */
function MonthlyReportsTab({ month }: { month: string }) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const checks = useQuery({ queryKey: ['pack-checks', month], queryFn: () => getPackChecks(month), staleTime: 60_000 })
  const zip = useMutation({
    mutationFn: () => downloadPack(month),
    onError: (error) => toast.toast('error', apiError(error)),
  })
  const file = useMutation({
    mutationFn: (n: number) => downloadPackFile(month, n),
    onError: (error) => toast.toast('error', apiError(error)),
  })
  const send = useMutation({
    mutationFn: (force: boolean) => sendPack(month, force),
    onSuccess: (r) => {
      toast.toast(r.held ? 'error' : 'success', r.held
        ? `Checks failed: pack held and sent to ${r.sentTo.join(', ')} for review.`
        : `Pack sent to ${r.sentTo.join(', ')}${r.ccTo.length ? ` (CC ${r.ccTo.join(', ')})` : ''}.`)
      queryClient.invalidateQueries({ queryKey: ['pack-checks', month] })
    },
    onError: (error) => toast.toast('error', apiError(error)),
  })
  const d = checks.data
  const confirmSend = () => {
    if (!d) return
    const failed = d.checks.filter((c) => !c.passed).length
    const msg = failed
      ? `${failed} check(s) failed for ${d.label}. Send to the accounts team anyway (marked "sent with failed checks")?`
      : `Send the ${d.label} pack to ${d.recipients.to.join(', ')}${d.recipients.cc.length ? ` (CC ${d.recipients.cc.join(', ')})` : ''}?`
    if (window.confirm(msg)) send.mutate(failed > 0)
  }
  const roll = d ? [
    ['Opening outstanding', d.roll.opening], ['+ Sales', d.roll.sales], ['− Returns', d.roll.returns],
    ['− Deductions from payouts', d.roll.deductions], ['− Payments received (net of refunds)', d.roll.receipts], ['= Closing outstanding', d.roll.closing],
  ] as Array<[string, number]> : []

  return (
    <div style={{ display: 'grid', gap: '16px' }}>
      <Panel>
        <PanelHeading
          eyebrow={`Accounts pack · ${month}`}
          title={d ? (d.passed ? 'All checks passed' : `${d.checks.filter((c) => !c.passed).length} check(s) failed`) : 'Checking the month…'}
          action={
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <Button className="button-secondary" loading={zip.isPending} onClick={() => zip.mutate()}>
                <Icon name="download" size={14} />
                Download ZIP
              </Button>
              <Button className="button-primary" loading={send.isPending} disabled={!d} onClick={confirmSend}>
                <Icon name="mail" size={14} />
                Send to accounts team
              </Button>
            </div>
          }
        />
        {checks.isLoading && <LoadingState label="Building the six reports and running the checks…" />}
        {checks.isError && <ErrorBox message={apiError(checks.error)} />}
        {d && (
          <>
            <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: '6px', fontSize: '13px' }}>
              {d.checks.map((c) => (
                <li key={c.id} style={{ display: 'flex', gap: '8px' }}>
                  <strong style={{ color: c.passed ? 'var(--tone-success-fg)' : 'var(--tone-danger-fg)', minWidth: '38px' }}>{c.passed ? 'PASS' : 'FAIL'}</strong>
                  <span>{c.name}<span style={{ color: 'var(--muted)' }}> · {c.detail}</span></span>
                </li>
              ))}
            </ul>
            {d.warnings.length > 0 && (
              <ul style={{ margin: '12px 0 0', paddingLeft: '18px', fontSize: '12px', color: 'var(--muted)' }}>
                {d.warnings.map((w) => <li key={w}>{w}</li>)}
              </ul>
            )}
            <p style={{ margin: '12px 0 0', fontSize: '12px', color: 'var(--muted)' }}>
              {d.status.sent
                ? `Sent to the accounts team on ${formatDate(d.status.sent.sentAt)} (${d.status.sent.to.join(', ')})${d.status.sent.forced ? ', with failed checks' : ''}.`
                : d.status.held
                  ? `Held on ${formatDate(d.status.held.heldAt)}: sent to ${d.status.held.to.join(', ')} for review, not to the accounts team.`
                  : `Not sent yet. Goes out automatically on the ${d.reportDay}th at 09:00 IST to ${d.recipients.to.join(', ')}${d.recipients.cc.length ? ` (CC ${d.recipients.cc.join(', ')})` : ''}; if a check fails it is held and sent to ${d.recipients.hold.join(', ')} only.`}
            </p>
          </>
        )}
      </Panel>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '16px' }}>
        <Panel>
          <PanelHeading eyebrow="Reports" title="Download one report" />
          <div style={{ display: 'grid', gap: '8px' }}>
            {PACK_FILE_NAMES.map((name, i) => (
              <div key={name} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
                <span>{String(i + 1).padStart(2, '0')} · {PACK_FILE_LABELS[i]}</span>
                <Button className="button-secondary button-small" loading={file.isPending && file.variables === i + 1} onClick={() => file.mutate(i + 1)}>
                  <Icon name="download" size={13} />
                  .xlsx
                </Button>
              </div>
            ))}
          </div>
        </Panel>
        <Panel>
          <PanelHeading eyebrow="Reconciliation" title="Roll-forward" />
          {d ? (
            <table className="data-table">
              <tbody>
                {roll.map(([label, value]) => (
                  <tr key={label}>
                    <td style={{ fontWeight: label.startsWith('=') ? 700 : 400 }}>{label}</td>
                    <td className="amount-cell" style={{ fontWeight: label.startsWith('=') ? 700 : 400 }}>{formatMoney(value)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p style={{ fontSize: '13px', color: 'var(--muted)' }}>Waiting for the checks.</p>
          )}
        </Panel>
      </div>
    </div>
  )
}

export default function AccountsPage() {
  useDocumentTitle('Payments & Accounts (Tally ERP)')
  const toast = useToast()
  const queryClient = useQueryClient()
  const [month, setMonth] = useState(defaultMonth)
  const [activeTab, setActiveTab] = useState<AccountsTab>('reports')
  const [matrixView, setMatrixView] = useState<'bridge' | 'ledger' | 'expenses' | 'contribution'>('bridge')
  const [stateFilter, setStateFilter] = useState<string>('')

  const overview = useQuery({
    queryKey: ['accounts-overview', month],
    queryFn: () => getAccountsOverview(month),
  })

  const stateAccounting = useQuery({
    queryKey: ['state-monthly-accounting', month],
    queryFn: () => getStateMonthlyAccounting(month),
  })

  const trialBalanceQuery = useQuery({
    queryKey: ['trial-balance', month],
    queryFn: () => getTrialBalance(month),
    enabled: activeTab === 'tally',
  })

  const vouchersQuery = useQuery({
    queryKey: ['journal-vouchers', month],
    queryFn: () => getJournalVouchers(month),
    enabled: activeTab === 'tally',
  })

  const closingHistoryQuery = useQuery({
    queryKey: ['closing-history'],
    queryFn: getClosingHistory,
    enabled: activeTab === 'tally',
  })

  const bankLinesQuery = useQuery({
    queryKey: ['bank-statement-lines'],
    queryFn: () => getBankStatementLines(50),
    enabled: activeTab === 'payments',
  })

  const gatewayBatchesQuery = useQuery({
    queryKey: ['gateway-batches'],
    queryFn: getGatewayBatches,
    enabled: activeTab === 'charges',
  })

  const freightBillsQuery = useQuery({
    queryKey: ['freight-bills'],
    queryFn: getFreightBills,
    enabled: activeTab === 'charges',
  })

  const [recipients, setRecipients] = useState('')
  const [ccRecipients, setCcRecipients] = useState('')

  useEffect(() => {
    if (stateAccounting.data?.recipients) {
      setRecipients(stateAccounting.data.recipients.to.join(', '))
      setCcRecipients(stateAccounting.data.recipients.cc.join(', '))
    }
  }, [stateAccounting.data?.recipients])

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['accounts-overview'] })
    queryClient.invalidateQueries({ queryKey: ['state-monthly-accounting'] })
    queryClient.invalidateQueries({ queryKey: ['trial-balance'] })
    queryClient.invalidateQueries({ queryKey: ['journal-vouchers'] })
    queryClient.invalidateQueries({ queryKey: ['closing-history'] })
    queryClient.invalidateQueries({ queryKey: ['bank-statement-lines'] })
    queryClient.invalidateQueries({ queryKey: ['gateway-batches'] })
    queryClient.invalidateQueries({ queryKey: ['freight-bills'] })
  }

  const syncGmailBatches = useMutation({
    mutationFn: () => syncGmailSettlements({ auditMissed: true }),
    onSuccess: (res) => {
      const msg = res.configured
        ? `Easebuzz Gmail sync: ${res.settlementsImported} new batch(es) from ${res.emailsScanned} emails (${res.siblingMessagesFound || 0} thread siblings), ${res.matchedOrdersCount} matched orders.`
        : 'Gmail API is not configured.'
      toast.toast(res.errors?.length && !res.settlementsImported ? 'error' : 'success', msg)
      refresh()
    },
    onError: (error) => toast.toast('error', apiError(error)),
  })

  const auditGmailBatches = useMutation({
    mutationFn: () => auditGmailSettlements(),
    onSuccess: (report) => {
      if (report.healthy) {
        toast.toast('success', `Easebuzz Gmail audit clean: ${report.gmail.messagesChecked} messages (${report.gmail.multiMessageThreads} multi-email threads), 0 missed batches.`)
      } else {
        toast.toast('error', `Audit found ${report.gmail.missingCount} missed Gmail batch(es) and ${report.oms.unsettledPrepaidOrdersCount} unsettled Easebuzz order(s). Click Sync Easebuzz Gmail to recover.`)
      }
    },
    onError: (error) => toast.toast('error', apiError(error)),
  })

  const downloadExcel = useMutation({
    mutationFn: () => downloadAccountsReport(month),
    onSuccess: () => toast.toast('success', `Tally Excel report for ${month} downloaded.`),
    onError: (error) => toast.toast('error', apiError(error)),
  })

  const downloadRegister = useMutation({
    mutationFn: () => downloadGstRegister(month),
    onSuccess: () => toast.toast('success', `Sales & Returns register for ${month} downloaded.`),
    onError: (error) => toast.toast('error', apiError(error)),
  })

  const downloadXml = useMutation({
    mutationFn: () => downloadTallyXml(month),
    onSuccess: () => toast.toast('success', `TallyPrime XML voucher file for ${month} downloaded.`),
    onError: (error) => toast.toast('error', apiError(error)),
  })

  const downloadMasters = useMutation({
    mutationFn: () => downloadTallyMastersXml(),
    onSuccess: () => toast.toast('success', 'Tally Masters XML downloaded successfully.'),
    onError: (error) => toast.toast('error', apiError(error)),
  })

  const email = useMutation({
    mutationFn: () => emailAccountsReport(month, recipients, ccRecipients),
    onSuccess: (data) => {
      toast.toast('success', `Tally report emailed to ${data.sentTo.join(', ')}${data.ccTo?.length ? ` (CC: ${data.ccTo.join(', ')})` : ''}.`)
      refresh()
    },
    onError: (error) => toast.toast('error', apiError(error)),
  })

  const saveRecipientsMutation = useMutation({
    mutationFn: () => saveAccountsRecipients(recipients, ccRecipients),
    onSuccess: (data) => {
      toast.toast('success', `Recipients updated: To: ${data.recipients.join(', ')} · CC: ${data.ccRecipients?.join(', ') || 'None'}`)
      refresh()
    },
    onError: (error) => toast.toast('error', apiError(error)),
  })

  const closeMonthMutation = useMutation({
    mutationFn: () => closeMonthNow(month, false),
    onSuccess: (data) => {
      toast.toast('success', `Month ${data.period} closed! Net Sales: ₹${data.netSales}, Net Bank: ₹${data.netBankReceipts}.`)
      refresh()
    },
    onError: (error) => toast.toast('error', apiError(error)),
  })

  const runNow = useMutation({
    mutationFn: runAccountsNow,
    onSuccess: (data) => {
      toast.toast('success', `${data.closed} order(s) moved to Payment Received · ${data.shippingEstimates} shipping estimate(s) fetched.`)
      refresh()
    },
    onError: (error) => toast.toast('error', apiError(error)),
  })

  const stateData = stateAccounting.data
  const tbData = trialBalanceQuery.data

  const tabs: Array<{ key: AccountsTab; label: string; icon: any }> = [
    { key: 'reports', label: 'Monthly Reports', icon: 'download' },
    { key: 'sales', label: 'Sales & Returns', icon: 'table' },
    { key: 'charges', label: 'Charges & Bills', icon: 'truck' },
    { key: 'payments', label: 'Payments', icon: 'check-circle' },
    { key: 'tally', label: 'Tally & Ledger', icon: 'file-text' },
  ]

  const tiles = stateData ? [
    { label: 'Orders placed', value: stateData.totals.totalOrders, tone: 'var(--ink)' },
    { label: 'Opening balance (B/F)', value: formatMoney(stateData.totals.openingBalance || 0), tone: 'var(--muted-light)' },
    { label: 'Gross sales in period', value: formatMoney(stateData.totals.grossSales), tone: 'var(--ink)' },
    { label: 'Returns deducted', value: `-${formatMoney(stateData.totals.returnsDeducted)}`, tone: 'var(--tone-danger-fg)' },
    { label: 'Net period sales', value: formatMoney(stateData.totals.netSales), tone: 'var(--tone-success-fg)' },
    { label: 'Received in bank', value: formatMoney(stateData.totals.paymentReceived), tone: 'var(--tone-info-fg)' },
    { label: 'Closing balance (C/F)', value: formatMoney(stateData.totals.closingBalance !== undefined ? stateData.totals.closingBalance : stateData.totals.outstanding), tone: (stateData.totals.closingBalance !== undefined ? stateData.totals.closingBalance : stateData.totals.outstanding) > 0 ? 'var(--tone-danger-fg)' : 'var(--tone-success-fg)' },
  ] : []

  return (
    <>
      <PageIntro
        eyebrow="Financial Operations & Tally ERP"
        title="Accounts"
        description="Monthly reports for the accounts team, charges and provider bills, payments, and Tally."
        action={
          <FormField label="Accounting month">
            <input type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} />
          </FormField>
        }
      />

      {/* KPI Header Tiles */}
      {activeTab === 'sales' && tiles.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '12px', marginBottom: '16px' }}>
          {tiles.map((tile) => (
            <div key={tile.label} style={{ background: 'var(--panel)', border: '1px solid var(--line)', borderRadius: '10px', padding: '14px 16px' }}>
              <span style={{ fontSize: '12px', color: 'var(--muted)', fontWeight: 700, textTransform: 'uppercase' }}>{tile.label}</span>
              <strong className="tabular-nums" style={{ display: 'block', fontSize: '19px', color: tile.tone, fontWeight: 800, marginTop: '4px' }}>
                {tile.value}
              </strong>
            </div>
          ))}
        </div>
      )}

      {/* Tab Navigation */}
      <div style={{ display: 'flex', gap: '4px', borderBottom: '2px solid var(--line)', marginBottom: '20px', overflowX: 'auto' }}>
        {tabs.map((t) => (
          <button
            key={t.key}
            onClick={() => setActiveTab(t.key)}
            style={{
              padding: '10px 16px',
              border: 'none',
              background: 'none',
              cursor: 'pointer',
              fontWeight: activeTab === t.key ? 700 : 500,
              fontSize: '13px',
              color: activeTab === t.key ? 'var(--tone-info-fg)' : 'var(--muted)',
              borderBottom: activeTab === t.key ? '2px solid var(--tone-info-fg)' : '2px solid transparent',
              marginBottom: '-2px',
              whiteSpace: 'nowrap',
            }}
          >
            {t.label}
          </button>
        ))}
      </div>

      {activeTab === 'reports' && (
        <div style={{ display: 'grid', gap: '16px' }}>
          <MonthlyReportsTab month={month} />
          <Panel>
            <PanelHeading eyebrow="Recipients" title="Who gets the pack on the 12th" />
            <FormField label="To" hint="Accounts team">
              <input value={recipients} onChange={(e) => setRecipients(e.target.value)} placeholder="accounts2@vbexports.co.in" />
            </FormField>
            <FormField label="CC" hint="Comma-separated">
              <input value={ccRecipients} onChange={(e) => setCcRecipients(e.target.value)} placeholder="returnorders@vbexports.co.in, vaibhav@vbexports.co.in" />
            </FormField>
            <Button className="button-secondary button-small" style={{ marginTop: '8px' }} loading={saveRecipientsMutation.isPending} onClick={() => saveRecipientsMutation.mutate()}>
              Save recipients
            </Button>
          </Panel>
        </div>
      )}

      {activeTab === 'sales' && (overview.isLoading || stateAccounting.isLoading) && <LoadingState label="Loading accounting ledger…" />}
      {activeTab === 'sales' && (overview.isError || stateAccounting.isError) && <ErrorBox message={apiError(overview.error || stateAccounting.error)} />}

      {/* TAB 1: State-Wise Matrix & Settlement Bridge */}
      {activeTab === 'sales' && stateData && (
        <Panel className="table-panel" style={{ marginBottom: '20px', border: '1px solid var(--tone-info-border)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '16px 20px', borderBottom: '1px solid var(--border)', flexWrap: 'wrap', gap: '12px' }}>
            <div>
              <div style={{ fontSize: '12px', textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--muted)', fontWeight: 600 }}>
                Reconciliation & Financial Operations ({stateData.label})
              </div>
              <h3 style={{ margin: '4px 0 0', fontSize: '18px', fontWeight: 700, color: 'var(--ink)' }}>
                {matrixView === 'bridge' && 'State-Wise Settlement Bridge (Actual Bank & Payout Reconcile)'}
                {matrixView === 'ledger' && 'State-Wise Tally Ledger Matrix (GST POS & Sales)'}
                {matrixView === 'expenses' && 'Monthly Operational Expense Report (View B: Fees & Logistics)'}
                {matrixView === 'contribution' && 'Monthly Contribution & Unit Economics (View C: Contribution before COGS)'}
              </h3>
            </div>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', background: 'var(--surface-elevated)', padding: '2px', borderRadius: '6px' }}>
                <button
                  type="button"
                  onClick={() => setMatrixView('bridge')}
                  style={{
                    padding: '6px 12px',
                    borderRadius: '4px',
                    border: 'none',
                    fontSize: '12px',
                    fontWeight: matrixView === 'bridge' ? 700 : 500,
                    background: matrixView === 'bridge' ? 'var(--blue)' : 'transparent',
                    color: matrixView === 'bridge' ? '#ffffff' : 'var(--muted)',
                    cursor: 'pointer',
                  }}
                >
                  Settlement Bridge (View A)
                </button>
                <button
                  type="button"
                  onClick={() => setMatrixView('ledger')}
                  style={{
                    padding: '6px 12px',
                    borderRadius: '4px',
                    border: 'none',
                    fontSize: '12px',
                    fontWeight: matrixView === 'ledger' ? 700 : 500,
                    background: matrixView === 'ledger' ? 'var(--blue)' : 'transparent',
                    color: matrixView === 'ledger' ? '#ffffff' : 'var(--muted)',
                    cursor: 'pointer',
                  }}
                >
                  Tally Ledger Matrix
                </button>
                <button
                  type="button"
                  onClick={() => setMatrixView('expenses')}
                  style={{
                    padding: '6px 12px',
                    borderRadius: '4px',
                    border: 'none',
                    fontSize: '12px',
                    fontWeight: matrixView === 'expenses' ? 700 : 500,
                    background: matrixView === 'expenses' ? 'var(--blue)' : 'transparent',
                    color: matrixView === 'expenses' ? '#ffffff' : 'var(--muted)',
                    cursor: 'pointer',
                  }}
                >
                  Expenses (View B)
                </button>
                <button
                  type="button"
                  onClick={() => setMatrixView('contribution')}
                  style={{
                    padding: '6px 12px',
                    borderRadius: '4px',
                    border: 'none',
                    fontSize: '12px',
                    fontWeight: matrixView === 'contribution' ? 700 : 500,
                    background: matrixView === 'contribution' ? 'var(--blue)' : 'transparent',
                    color: matrixView === 'contribution' ? '#ffffff' : 'var(--muted)',
                    cursor: 'pointer',
                  }}
                >
                  Contribution (View C)
                </button>
              </div>
              <input
                type="text"
                placeholder="Filter by state..."
                value={stateFilter}
                onChange={(e) => setStateFilter(e.target.value)}
                style={{ padding: '6px 10px', fontSize: '12px', borderRadius: '4px', border: '1px solid var(--border)', width: '150px' }}
              />
            </div>
          </div>

          {/* VIEW A: State Settlement Bridge */}
          {matrixView === 'bridge' && (
            <div className="table-wrap">
              <div style={{ padding: '8px 16px', background: 'var(--tone-info-bg)', fontSize: '12px', color: 'var(--tone-info-fg)', borderBottom: '1px solid var(--tone-info-border)' }}>
                <strong>Formula:</strong> Expected Gross = Opening (B/F) + Gross Sales − Cancellations − RTO − Returns | Net Expected = Expected Gross − Gateway Fees − COD Deductions | Outstanding (C/F) = Net Expected − Verified Received
              </div>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>State</th>
                    <th style={{ textAlign: 'center' }}>POS</th>
                    <th style={{ textAlign: 'center' }}>Orders</th>
                    <th style={{ textAlign: 'right' }}>Opening (B/F)</th>
                    <th style={{ textAlign: 'right' }}>Gross Sales</th>
                    <th style={{ textAlign: 'right' }}>Cancelled</th>
                    <th style={{ textAlign: 'right' }}>RTO</th>
                    <th style={{ textAlign: 'right' }}>Returns</th>
                    <th style={{ textAlign: 'right' }}>Expected Gross</th>
                    <th style={{ textAlign: 'right' }}>Gateway Fees</th>
                    <th style={{ textAlign: 'right' }}>COD Deduct</th>
                    <th style={{ textAlign: 'right' }}>Net Expected</th>
                    <th style={{ textAlign: 'right' }}>Verified Bank</th>
                    <th style={{ textAlign: 'right' }}>Outstanding (C/F)</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {stateData.states
                    .filter((s) => !stateFilter || s.state.toLowerCase().includes(stateFilter.toLowerCase()))
                    .map((s) => {
                      const out = s.outstandingSettlement !== undefined ? s.outstandingSettlement : (s.closingBalance !== undefined ? s.closingBalance : s.outstanding);
                      const gwFees = (s.gokwikEasebuzzFeeDeducted || 0) + (s.phonepeFeeDeducted || 0);
                      return (
                        <tr key={s.state}>
                          <td><strong>{s.state}</strong></td>
                          <td style={{ textAlign: 'center', fontSize: '12px', color: 'var(--muted)' }}>{s.gstStateCode || '—'}</td>
                          <td style={{ textAlign: 'center' }}>{s.orderCount}</td>
                          <td className="amount-cell" style={{ color: 'var(--muted)' }}>{formatMoney(s.openingOutstanding || s.openingBalance || 0)}</td>
                          <td className="amount-cell">{formatMoney(s.grossOrderSales || s.grossSales)}</td>
                          <td className="amount-cell" style={{ color: (s.cancelledOrders || 0) > 0 ? 'var(--tone-warning-fg)' : 'inherit' }}>
                            {(s.cancelledOrders || 0) > 0 ? ('-' + formatMoney(s.cancelledOrders || 0)) : '₹0.00'}
                          </td>
                          <td className="amount-cell" style={{ color: (s.rtoAdjustments || 0) > 0 ? 'var(--tone-danger-fg)' : 'inherit' }}>
                            {(s.rtoAdjustments || 0) > 0 ? ('-' + formatMoney(s.rtoAdjustments || 0)) : '₹0.00'}
                          </td>
                          <td className="amount-cell" style={{ color: (s.customerReturns || s.returnsDeducted) > 0 ? 'var(--tone-danger-fg)' : 'inherit' }}>
                            {(s.customerReturns || s.returnsDeducted) > 0 ? ('-' + formatMoney(s.customerReturns || s.returnsDeducted)) : '₹0.00'}
                          </td>
                          <td className="amount-cell" style={{ fontWeight: 600 }}>{formatMoney(s.expectedGrossSettlement || 0)}</td>
                          <td className="amount-cell" style={{ color: gwFees > 0 ? 'var(--tone-warning-fg)' : 'inherit' }}>
                            {gwFees > 0 ? ('-' + formatMoney(gwFees)) : '₹0.00'}
                          </td>
                          <td className="amount-cell" style={{ color: (s.codSettlementDeductions || 0) > 0 ? 'var(--tone-warning-fg)' : 'inherit' }}>
                            {(s.codSettlementDeductions || 0) > 0 ? ('-' + formatMoney(s.codSettlementDeductions || 0)) : '₹0.00'}
                          </td>
                          <td className="amount-cell" style={{ fontWeight: 700, color: 'var(--tone-success-fg)' }}>{formatMoney(s.netExpectedBankSettlement || 0)}</td>
                          <td className="amount-cell" style={{ color: 'var(--tone-success-fg)', fontWeight: 600 }}>{formatMoney(s.verifiedPaymentReceived || s.paymentReceived)}</td>
                          <td className="amount-cell" style={{ fontWeight: 700, color: out > 0 ? 'var(--tone-danger-fg)' : 'var(--tone-success-fg)' }}>
                            {formatMoney(out)}
                          </td>
                          <td style={{ fontSize: '12px' }}>
                            {Math.abs(out) <= 0.05 ? (
                              <span style={{ color: 'var(--tone-success-fg)', fontWeight: 600, background: 'var(--tone-success-bg)', padding: '2px 6px', borderRadius: '4px' }}>Settled</span>
                            ) : (
                              <span style={{ color: 'var(--tone-danger-fg)', fontWeight: 600, background: 'var(--tone-danger-bg)', padding: '2px 6px', borderRadius: '4px' }}>Pending</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>
          )}

          {/* VIEW: Tally Ledger Matrix */}
          {matrixView === 'ledger' && (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>State</th>
                    <th style={{ textAlign: 'center' }}>GST POS</th>
                    <th style={{ textAlign: 'center' }}>Orders</th>
                    <th style={{ textAlign: 'right' }}>Opening (B/F)</th>
                    <th style={{ textAlign: 'right' }}>Gross Sales</th>
                    <th style={{ textAlign: 'right' }}>Taxable</th>
                    <th style={{ textAlign: 'right' }}>Output GST</th>
                    <th style={{ textAlign: 'right' }}>Returns</th>
                    <th style={{ textAlign: 'right' }}>Net Sales</th>
                    <th style={{ textAlign: 'right' }}>Payment Received</th>
                    <th style={{ textAlign: 'right' }}>Closing (C/F)</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {stateData.states
                    .filter((s) => !stateFilter || s.state.toLowerCase().includes(stateFilter.toLowerCase()))
                    .map((s) => {
                      const closing = s.closingBalance !== undefined ? s.closingBalance : s.outstanding;
                      return (
                        <tr key={s.state}>
                          <td><strong>{s.state}</strong></td>
                          <td style={{ textAlign: 'center', fontSize: '12px', color: 'var(--muted)' }}>{s.gstStateCode || '—'}</td>
                          <td style={{ textAlign: 'center' }}>{s.orderCount}</td>
                          <td className="amount-cell" style={{ color: 'var(--muted)' }}>{formatMoney(s.openingBalance || 0)}</td>
                          <td className="amount-cell">{formatMoney(s.grossSales)}</td>
                          <td className="amount-cell">{formatMoney(s.taxableSales || 0)}</td>
                          <td className="amount-cell">{formatMoney(s.gstAmount || 0)}</td>
                          <td className="amount-cell" style={{ color: s.returnsDeducted > 0 ? 'var(--tone-danger-fg)' : 'inherit' }}>
                            {s.returnsDeducted > 0 ? ('-' + formatMoney(s.returnsDeducted)) : '₹0.00'}
                          </td>
                          <td className="amount-cell" style={{ fontWeight: 700 }}>{formatMoney(s.netSales)}</td>
                          <td className="amount-cell" style={{ color: 'var(--tone-success-fg)' }}>{formatMoney(s.paymentReceived)}</td>
                          <td className="amount-cell" style={{ fontWeight: 700, color: closing > 0 ? 'var(--tone-danger-fg)' : 'var(--tone-success-fg)' }}>
                            {formatMoney(closing)}
                          </td>
                          <td style={{ fontSize: '12px' }}>
                            {Math.abs(closing) <= 0.05 ? <span style={{ color: 'var(--tone-success-fg)', fontWeight: 600 }}>Settled</span> : <span style={{ color: 'var(--tone-danger-fg)' }}>Carried Fwd</span>}
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>
          )}

          {/* VIEW B: Monthly Expenses Breakdown */}
          {matrixView === 'expenses' && (
            <div style={{ padding: '20px' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '16px', marginBottom: '20px' }}>
                <div style={{ background: 'var(--surface-elevated)', padding: '16px', borderRadius: '8px', border: '1px solid var(--line)' }}>
                  <div style={{ fontSize: '12px', color: 'var(--muted-light)' }}>MDR Payment Fees</div>
                  <div style={{ fontSize: '20px', fontWeight: 700, color: 'var(--ink)', marginTop: '4px' }}>
                    {formatMoney(
                      stateData.monthlyExpenses
                        ? (stateData.monthlyExpenses.gokwikFees.mdr + stateData.monthlyExpenses.easebuzzFees.mdr + stateData.monthlyExpenses.phonepeFees.mdr)
                        : (stateData.totals.gokwikEasebuzzFeeDeducted || 0)
                    )}
                  </div>
                </div>
                <div style={{ background: 'var(--surface-elevated)', padding: '16px', borderRadius: '8px', border: '1px solid var(--line)' }}>
                  <div style={{ fontSize: '12px', color: 'var(--muted-light)' }}>Platform Fees</div>
                  <div style={{ fontSize: '20px', fontWeight: 700, color: 'var(--ink)', marginTop: '4px' }}>
                    {formatMoney(stateData.monthlyExpenses?.gokwikFees.platform ?? 0)}
                  </div>
                </div>
                <div style={{ background: 'var(--surface-elevated)', padding: '16px', borderRadius: '8px', border: '1px solid var(--line)' }}>
                  <div style={{ fontSize: '12px', color: 'var(--muted-light)' }}>Forward Freight</div>
                  <div style={{ fontSize: '20px', fontWeight: 700, color: 'var(--ink)', marginTop: '4px' }}>
                    {formatMoney(
                      stateData.monthlyExpenses
                        ? (stateData.monthlyExpenses.delhiveryFreight.forward + stateData.monthlyExpenses.velocityFreight.forward)
                        : (stateData.totals.actualFreightExpenses || 0)
                    )}
                  </div>
                </div>
                <div style={{ background: 'var(--surface-elevated)', padding: '16px', borderRadius: '8px', border: '1px solid var(--line)' }}>
                  <div style={{ fontSize: '12px', color: 'var(--muted-light)' }}>RTO Freight Expense</div>
                  <div style={{ fontSize: '20px', fontWeight: 700, color: 'var(--tone-danger-fg)', marginTop: '4px' }}>
                    {formatMoney(
                      stateData.monthlyExpenses
                        ? (stateData.monthlyExpenses.delhiveryFreight.rto + stateData.monthlyExpenses.velocityFreight.rto)
                        : 0
                    )}
                  </div>
                </div>
                <div style={{ background: 'var(--surface-elevated)', padding: '16px', borderRadius: '8px', border: '1px solid var(--line)' }}>
                  <div style={{ fontSize: '12px', color: 'var(--muted-light)' }}>Exchange Freight (Reverse + Forward)</div>
                  <div style={{ fontSize: '20px', fontWeight: 700, color: 'var(--tone-purple-fg)', marginTop: '4px' }}>
                    {formatMoney(
                      stateData.monthlyExpenses?.exchangeFreight?.netFreightExpense ?? (stateData.totals.exchangeFreightExpenses || 0)
                    )}
                  </div>
                </div>
                <div style={{ background: 'var(--surface-elevated)', padding: '16px', borderRadius: '8px', border: '1px solid var(--line)' }}>
                  <div style={{ fontSize: '12px', color: 'var(--muted-light)' }}>Total Monthly Expenses</div>
                  <div style={{ fontSize: '20px', fontWeight: 700, color: 'var(--ink)', marginTop: '4px' }}>
                    {formatMoney(stateData.monthlyExpenses?.totalOperatingExpenses ?? 0)}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* VIEW C: Monthly Contribution & Unit Economics */}
          {matrixView === 'contribution' && (
            <div style={{ padding: '20px' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '16px', marginBottom: '20px' }}>
                <div style={{ background: 'var(--tone-success-bg)', padding: '16px', borderRadius: '8px', border: '1px solid var(--tone-success-border)' }}>
                  <div style={{ fontSize: '12px', color: 'var(--tone-success-fg)' }}>Net Sales (Gross − Returns)</div>
                  <div style={{ fontSize: '22px', fontWeight: 700, color: 'var(--tone-success-fg)', marginTop: '4px' }}>
                    {formatMoney(stateData.monthlyContribution?.netRecognizedRevenue ?? (stateData.totals.netSales || 0))}
                  </div>
                </div>
                <div style={{ background: 'var(--tone-danger-bg)', padding: '16px', borderRadius: '8px', border: '1px solid var(--tone-danger-border)' }}>
                  <div style={{ fontSize: '12px', color: 'var(--tone-danger-fg)' }}>Total Logistics &amp; Gateway Costs</div>
                  <div style={{ fontSize: '22px', fontWeight: 700, color: 'var(--tone-danger-fg)', marginTop: '4px' }}>
                    -{formatMoney(stateData.monthlyContribution?.totalVariableExpenses ?? 0)}
                  </div>
                </div>
                <div style={{ background: 'var(--tone-info-bg)', padding: '16px', borderRadius: '8px', border: '1px solid var(--tone-info-border)' }}>
                  <div style={{ fontSize: '12px', color: 'var(--tone-info-fg)' }}>Contribution Before COGS</div>
                  <div style={{ fontSize: '22px', fontWeight: 700, color: 'var(--tone-info-fg)', marginTop: '4px' }}>
                    {formatMoney(stateData.monthlyContribution?.contributionBeforeCogs ?? 0)}
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--tone-info-fg)', marginTop: '4px' }}>
                    Margin: {stateData.monthlyContribution?.contributionMarginPercent ?? 0}%
                  </div>
                </div>
              </div>
            </div>
          )}
        </Panel>
      )}

      {/* Charges & Bills: provider bills, gateway batches, freight invoices */}
      {activeTab === 'charges' && (
        <div style={{ display: 'grid', gap: '16px' }}>
          <ProviderBillsTab month={month} />
        <Panel className="table-panel">
          <PanelHeading
            eyebrow="Payment Processing Deductions"
            title="Easebuzz, GoKwik & PhonePe Settlement Batches"
            action={
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <Button className="button-secondary" loading={auditGmailBatches.isPending} onClick={() => auditGmailBatches.mutate()}>
                  Audit missed Gmail
                </Button>
                <Button className="button-primary" loading={syncGmailBatches.isPending} onClick={() => syncGmailBatches.mutate()}>
                  Sync Easebuzz Gmail
                </Button>
              </div>
            }
          />
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Batch ID</th>
                  <th>Gateway</th>
                  <th>Settlement Date</th>
                  <th style={{ textAlign: 'right' }}>Gross Collection</th>
                  <th style={{ textAlign: 'right' }}>MDR Fee</th>
                  <th style={{ textAlign: 'right' }}>Input GST (18%)</th>
                  <th style={{ textAlign: 'right' }}>Net Bank Credit</th>
                  <th>Bank UTR</th>
                  <th>Verification</th>
                </tr>
              </thead>
              <tbody>
                {gatewayBatchesQuery.data && gatewayBatchesQuery.data.length > 0 ? (
                  gatewayBatchesQuery.data.map((b: any) => (
                    <tr key={b.id}>
                      <td><code>{b.batchId}</code></td>
                      <td><strong>{b.gateway}</strong></td>
                      <td>{formatDate(b.settlementDate)}</td>
                      <td className="amount-cell">{formatMoney(Number(b.grossAmount))}</td>
                      <td className="amount-cell" style={{ color: 'var(--tone-danger-fg)' }}>{formatMoney(Number(b.feeAmount))}</td>
                      <td className="amount-cell">{formatMoney(Number(b.gstAmount))}</td>
                      <td className="amount-cell" style={{ color: 'var(--tone-success-fg)', fontWeight: 700 }}>{formatMoney(Number(b.netAmount))}</td>
                      <td><code>{b.bankUtr || '—'}</code></td>
                      <td>
                        <span style={{ color: b.verificationStatus === 'VERIFIED' ? 'var(--tone-success-fg)' : 'var(--tone-warning-fg)', fontWeight: 600, fontSize: '12px' }}>
                          {b.verificationStatus}
                        </span>
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr><td colSpan={9} style={{ textAlign: 'center', color: 'var(--muted)' }}>No settlement batches recorded yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </Panel>

        <Panel className="table-panel">
          <PanelHeading eyebrow="Logistics Invoicing" title="Delhivery & Velocity Freight Invoices" />
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Invoice No</th>
                  <th>Carrier</th>
                  <th>Period</th>
                  <th style={{ textAlign: 'right' }}>Forward Freight</th>
                  <th style={{ textAlign: 'right' }}>RTO Freight</th>
                  <th style={{ textAlign: 'right' }}>Reverse Freight</th>
                  <th style={{ textAlign: 'right' }}>Surcharges</th>
                  <th style={{ textAlign: 'right' }}>Input GST</th>
                  <th style={{ textAlign: 'right' }}>Total Billed</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {freightBillsQuery.data && freightBillsQuery.data.length > 0 ? (
                  freightBillsQuery.data.map((f: any) => (
                    <tr key={f.id}>
                      <td><code>{f.invoiceNumber}</code></td>
                      <td><strong>{f.carrier}</strong></td>
                      <td>{f.period}</td>
                      <td className="amount-cell">{formatMoney(Number(f.forwardFreight))}</td>
                      <td className="amount-cell">{formatMoney(Number(f.rtoFreight))}</td>
                      <td className="amount-cell">{formatMoney(Number(f.reverseFreight))}</td>
                      <td className="amount-cell">{formatMoney(Number(f.surcharges))}</td>
                      <td className="amount-cell">{formatMoney(Number(f.gstAmount))}</td>
                      <td className="amount-cell" style={{ fontWeight: 700, color: 'var(--tone-danger-fg)' }}>{formatMoney(Number(f.totalBilled))}</td>
                      <td><span style={{ color: 'var(--tone-success-fg)', fontWeight: 600, fontSize: '12px' }}>{f.reconciliationStatus}</span></td>
                    </tr>
                  ))
                ) : (
                  <tr><td colSpan={10} style={{ textAlign: 'center', color: 'var(--muted)' }}>No freight invoices recorded yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </Panel>
        </div>
      )}

      {/* Payments: bank & UTR reconcile, uploads */}
      {activeTab === 'payments' && (
        <Panel className="table-panel">
          <PanelHeading eyebrow="Authorized Bank Statements" title="Bank Credit & UTR Verification Lines" />
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Bank / Statement</th>
                  <th>Description</th>
                  <th>Reference / UTR</th>
                  <th style={{ textAlign: 'right' }}>Credit (Deposit)</th>
                  <th>Match Status</th>
                  <th>Matched Ref</th>
                </tr>
              </thead>
              <tbody>
                {bankLinesQuery.data && bankLinesQuery.data.length > 0 ? (
                  bankLinesQuery.data.map((l: any) => (
                    <tr key={l.id}>
                      <td>{formatDate(l.transactionDate)}</td>
                      <td>{l.statement?.bankName || 'HDFC Bank'}</td>
                      <td style={{ fontSize: '12px', maxWidth: '300px' }}>{l.description}</td>
                      <td><code>{l.referenceNo || '—'}</code></td>
                      <td className="amount-cell" style={{ color: 'var(--tone-success-fg)', fontWeight: 700 }}>{formatMoney(Number(l.credit))}</td>
                      <td>
                        <span style={{
                          color: l.status === 'VERIFIED' ? 'var(--tone-success-fg)' : (l.status === 'AMOUNT_MISMATCH' ? 'var(--tone-danger-fg)' : 'var(--muted-light)'),
                          fontWeight: 600,
                          fontSize: '12px',
                        }}>
                          {l.status}
                        </span>
                      </td>
                      <td><code>{l.matchedRef || '—'}</code></td>
                    </tr>
                  ))
                ) : (
                  <tr><td colSpan={7} style={{ textAlign: 'center', color: 'var(--muted)' }}>No bank statement lines uploaded yet. Upload statement in Bring In Payments section below.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      {/* Tally & Ledger */}
      {activeTab === 'tally' && (
        <div style={{ display: 'grid', gap: '16px' }}>
          <Panel>
            <PanelHeading eyebrow="Tally" title="Exports" />
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <Button className="button-secondary" loading={downloadXml.isPending} onClick={() => downloadXml.mutate()}>
                <Icon name="download" size={14} />
                TallyPrime XML
              </Button>
              <Button className="button-secondary" loading={downloadMasters.isPending} onClick={() => downloadMasters.mutate()}>
                <Icon name="download" size={14} />
                Tally Masters
              </Button>
              <Button className="button-secondary" loading={downloadExcel.isPending} onClick={() => downloadExcel.mutate()}>
                <Icon name="download" size={14} />
                Ledger workbook
              </Button>
              <Button className="button-secondary" loading={downloadRegister.isPending} onClick={() => downloadRegister.mutate()}>
                <Icon name="download" size={14} />
                Sales &amp; Returns Register
              </Button>
              <Button className="button-secondary" loading={email.isPending} onClick={() => email.mutate()}>
                <Icon name="mail" size={14} />
                Email ledger workbook
              </Button>
              <Button className="button-primary" loading={closeMonthMutation.isPending} onClick={() => closeMonthMutation.mutate()}>
                <Icon name="check" size={14} />
                Close month
              </Button>
            </div>
          </Panel>
      {tbData && (
        <Panel style={{ padding: '24px' }}>
          <PanelHeading eyebrow="Operating Statement" title={`Monthly Profit & Loss (${month})`} />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '24px', marginTop: '16px' }}>
            <div style={{ border: '1px solid var(--line)', borderRadius: '8px', padding: '16px' }}>
              <h4 style={{ margin: '0 0 12px', color: 'var(--tone-success-fg)' }}>Income &amp; Net Turnover</h4>
              <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', borderBottom: '1px solid var(--line)' }}>
                <span>Gross Apparel Sales</span>
                <strong>{formatMoney(stateData?.totals.grossSales || 0)}</strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', borderBottom: '1px solid var(--line)', color: 'var(--tone-danger-fg)' }}>
                <span>Less: Sales Returns &amp; Credit Notes</span>
                <strong>-{formatMoney(stateData?.totals.returnsDeducted || 0)}</strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', fontWeight: 800, fontSize: '15px' }}>
                <span>Net Operating Turnover</span>
                <span>{formatMoney(stateData?.totals.netSales || 0)}</span>
              </div>
            </div>

            <div style={{ border: '1px solid var(--line)', borderRadius: '8px', padding: '16px' }}>
              <h4 style={{ margin: '0 0 12px', color: 'var(--tone-danger-fg)' }}>Direct Operational Expenses</h4>
              <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', borderBottom: '1px solid var(--line)' }}>
                <span>Gateway Processing Fees (Easebuzz/GoKwik/PhonePe)</span>
                <strong>{formatMoney(tbData.rows.filter(r => r.accountCode.startsWith('EXPENSE_PG')).reduce((a, b) => a + b.periodDebit, 0))}</strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', borderBottom: '1px solid var(--line)' }}>
                <span>Logistics &amp; Freight (Delhivery/Velocity)</span>
                <strong>{formatMoney(tbData.rows.filter(r => r.accountCode.startsWith('EXPENSE_FREIGHT')).reduce((a, b) => a + b.periodDebit, 0))}</strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', fontWeight: 800, fontSize: '15px', color: 'var(--tone-danger-fg)' }}>
                <span>Total Operational Deductions</span>
                <span>{formatMoney(tbData.rows.filter(r => r.accountType === 'EXPENSE').reduce((a, b) => a + b.periodDebit, 0))}</span>
              </div>
            </div>
          </div>
        </Panel>
      )}

      {tbData && (
        <Panel className="table-panel">
          <PanelHeading
            eyebrow="Double-Entry Financial Accounting"
            title={`General Ledger Trial Balance (${month})`}
            action={
              <span style={{ fontSize: '13px', fontWeight: 700, color: tbData.isBalanced ? 'var(--tone-success-fg)' : 'var(--tone-danger-fg)' }}>
                {tbData.isBalanced ? '✓ Balanced (Total Debits == Total Credits)' : '⚠ Imbalanced'}
              </span>
            }
          />
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Account Code</th>
                  <th>Account Name</th>
                  <th>Classification</th>
                  <th style={{ textAlign: 'right' }}>Period Debit (₹)</th>
                  <th style={{ textAlign: 'right' }}>Period Credit (₹)</th>
                  <th style={{ textAlign: 'right' }}>Closing Balance</th>
                </tr>
              </thead>
              <tbody>
                {tbData.rows.map((row) => (
                  <tr key={row.accountCode}>
                    <td><code>{row.accountCode}</code></td>
                    <td><strong>{row.accountName}</strong></td>
                    <td style={{ fontSize: '12px', color: 'var(--muted)' }}>{row.accountType} ({row.subType})</td>
                    <td className="amount-cell">{row.periodDebit ? formatMoney(row.periodDebit) : '—'}</td>
                    <td className="amount-cell">{row.periodCredit ? formatMoney(row.periodCredit) : '—'}</td>
                    <td className="amount-cell" style={{ fontWeight: 600 }}>
                      {row.closingDebit > 0 ? `${formatMoney(row.closingDebit)} Dr` : (row.closingCredit > 0 ? `${formatMoney(row.closingCredit)} Cr` : '₹0.00')}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr style={{ background: 'var(--panel)', fontWeight: 800, borderTop: '2px solid var(--line)' }}>
                  <td colSpan={3}>TOTAL</td>
                  <td className="amount-cell">{formatMoney(tbData.totalDebit)}</td>
                  <td className="amount-cell">{formatMoney(tbData.totalCredit)}</td>
                  <td>{tbData.isBalanced ? '✓ BALANCED' : 'IMBALANCE'}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </Panel>
      )}

      {(
        <Panel className="table-panel">
          <PanelHeading
            eyebrow="TallyPrime Vouchers"
            title={`Balanced Double-Entry Vouchers (${month})`}
            action={
              <div style={{ display: 'flex', gap: '8px' }}>
                <Button className="button-secondary button-small" loading={downloadMasters.isPending} onClick={() => downloadMasters.mutate()}>
                  <Icon name="download" size={13} />
                  Export Masters XML
                </Button>
                <Button className="button-primary button-small" loading={downloadXml.isPending} onClick={() => downloadXml.mutate()}>
                  <Icon name="download" size={13} />
                  Export Vouchers XML
                </Button>
              </div>
            }
          />
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Voucher No</th>
                  <th>Type</th>
                  <th>Date</th>
                  <th>Reference</th>
                  <th style={{ textAlign: 'right' }}>Debit (₹)</th>
                  <th style={{ textAlign: 'right' }}>Credit (₹)</th>
                  <th>Narration</th>
                </tr>
              </thead>
              <tbody>
                {vouchersQuery.data && vouchersQuery.data.length > 0 ? (
                  vouchersQuery.data.map((v: any) => (
                    <tr key={v.id}>
                      <td><code>{v.entryNumber}</code></td>
                      <td><strong>{v.voucherType}</strong></td>
                      <td>{formatDate(v.documentDate)}</td>
                      <td>{v.reference || '—'}</td>
                      <td className="amount-cell">{formatMoney(Number(v.totalDebit))}</td>
                      <td className="amount-cell">{formatMoney(Number(v.totalCredit))}</td>
                      <td style={{ fontSize: '12px' }}>{v.narration}</td>
                    </tr>
                  ))
                ) : (
                  <tr><td colSpan={7} style={{ textAlign: 'center', color: 'var(--muted)' }}>No vouchers posted for this period yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      {(
        <Panel className="table-panel">
          <PanelHeading eyebrow="Audit & Compliance" title="Immutable Monthly Closing Snapshots" />
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Period</th>
                  <th>Status</th>
                  <th>Closed On</th>
                  <th>Closed By</th>
                  <th style={{ textAlign: 'right' }}>Net Sales</th>
                  <th style={{ textAlign: 'right' }}>Bank Received</th>
                  <th style={{ textAlign: 'right' }}>Closing Receivable</th>
                </tr>
              </thead>
              <tbody>
                {closingHistoryQuery.data && closingHistoryQuery.data.length > 0 ? (
                  closingHistoryQuery.data.map((s: any) => (
                    <tr key={s.id}>
                      <td><strong>{s.period}</strong></td>
                      <td>
                        <span style={{ color: s.status === 'CLOSED' ? 'var(--tone-success-fg)' : 'var(--tone-warning-fg)', fontWeight: 700, fontSize: '12px' }}>
                          {s.status}
                        </span>
                      </td>
                      <td>{formatDate(s.closedAt)}</td>
                      <td>{s.closedBy || 'SYSTEM'}</td>
                      <td className="amount-cell">{formatMoney(Number(s.netSales))}</td>
                      <td className="amount-cell" style={{ color: 'var(--tone-success-fg)' }}>{formatMoney(Number(s.netBankReceipts))}</td>
                      <td className="amount-cell" style={{ fontWeight: 700 }}>{formatMoney(Number(s.closingReceivable))}</td>
                    </tr>
                  ))
                ) : (
                  <tr><td colSpan={7} style={{ textAlign: 'center', color: 'var(--muted)' }}>No closed monthly snapshots recorded yet. Click "Close Month" above to finalize {month}.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

        </div>
      )}

      {activeTab === 'payments' && (
        <div style={{ display: 'grid', gap: '16px', marginTop: '16px' }}>
          <h2 style={{ fontSize: '16px', margin: '8px 0 0' }}>Bring in payments, settlements &amp; shipping charges</h2>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '12px' }}>
            {UPLOADS.map((upload) => (
              <UploadCard key={upload.kind} upload={upload} onDone={refresh} />
            ))}
          </div>
        <Panel>
          <PanelHeading eyebrow="Connections" title="Active Financial Integrations" />
          <ul style={{ margin: 0, paddingLeft: '18px', fontSize: '13px', lineHeight: 1.7 }}>
            <li>Delhivery Rate API: <strong>{overview.data?.connectors?.delhiveryRateApi ? 'on (live)' : 'off (missing token)'}</strong></li>
            <li>PhonePe Settlement API &amp; Report Reconciler: <strong>{overview.data?.connectors?.phonepeSettlementApi ? 'on (live)' : 'off (unconfigured)'}</strong></li>
            <li>Easebuzz &amp; GoKwik Payout API / Deduplication: <strong>{overview.data?.connectors?.easebuzzPayoutApi ? 'on (live)' : 'off (unconfigured)'}</strong></li>
            <li>Velocity Shipping &amp; COD Remittance: <strong>on</strong></li>
            <li>Double-Entry General Ledger: <strong>active (Debits == Credits)</strong></li>
            <li>TallyPrime XML Export: <strong>ready</strong></li>
          </ul>
        </Panel>
        </div>
      )}
    </>
  )
}
