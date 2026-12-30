import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { apiError, saveOtherExpenses, type OtherExpense, type StatementRow } from '../shared/api'
import { formatMoney } from '../shared/lib'
import { Button, FormField, Panel, PanelHeading, useToast } from './UI'

const COLUMNS: Array<{ key: keyof StatementRow; label: string; always?: boolean }> = [
  { key: 'opening', label: 'Opening', always: true },
  { key: 'collected', label: 'Collected', always: true },
  { key: 'gatewayFees', label: 'Gateway fees (MDR)', always: true },
  { key: 'codShortfall', label: 'COD shortfall' },
  { key: 'refunds', label: 'Refunds' },
  { key: 'forward', label: 'Forward freight', always: true },
  { key: 'rto', label: 'RTO freight', always: true },
  { key: 'returnFreight', label: 'Return and exchange freight' },
  { key: 'otherFreight', label: 'Other courier charges' },
  { key: 'otherExpenses', label: 'Ads and other', always: true },
  { key: 'net', label: 'Net for month', always: true },
  { key: 'closing', label: 'Closing balance', always: true },
  { key: 'outstanding', label: 'Still to be received', always: true },
  { key: 'unbilledFreight', label: 'Freight not billed yet' },
]

const monthName = (month: string) =>
  new Date(`${month}-15T00:00:00Z`).toLocaleString('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' })

/** Cumulative month-by-month statement, with the hand-entered expenses for the selected month. */
export function MonthStatement({ rows, month }: { rows: StatementRow[]; month: string }) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [label, setLabel] = useState('Meta ads')
  const [amount, setAmount] = useState('')
  const items = rows.find((row) => row.month === month)?.otherItems ?? []
  const columns = COLUMNS.filter((column) => column.always || rows.some((row) => row[column.key]))

  const save = useMutation({
    mutationFn: (next: OtherExpense[]) => saveOtherExpenses(month, next),
    onSuccess: () => {
      setAmount('')
      queryClient.invalidateQueries({ queryKey: ['month-statement'] })
    },
    onError: (error) => toast.toast('error', apiError(error)),
  })

  return (
    <Panel className="table-panel">
      <PanelHeading eyebrow="Month by month" title="Money collected, expenses and net" />
      <p style={{ margin: '0 22px 10px', fontSize: '13px', color: 'var(--muted)' }}>
        Closing balance = opening + collected − all expenses, and becomes the next month's opening. Freight counts only billed charges.
      </p>
      <div className="table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>Month</th>
              {columns.map((column) => (
                <th key={column.key} style={{ textAlign: 'right' }}>{column.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.month} aria-current={row.month === month ? 'true' : undefined}>
                <td style={{ fontWeight: row.month === month ? 700 : 500, whiteSpace: 'nowrap' }}>{monthName(row.month)}</td>
                {columns.map((column) => (
                  <td key={column.key} className="amount-cell" style={{ fontWeight: column.key === 'net' || column.key === 'closing' ? 700 : undefined }}>
                    {formatMoney(row[column.key] as number)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div style={{ padding: '0 22px 18px' }}>
      <h3 style={{ margin: '14px 0 8px', fontSize: '14px' }}>Ads and other expenses for {monthName(month)}</h3>
      {items.map((item, index) => (
        <div key={`${item.label}-${index}`} style={{ display: 'flex', gap: '10px', alignItems: 'center', fontSize: '13px', marginBottom: '4px' }}>
          <span>{item.label}</span>
          <strong>{formatMoney(item.amount)}</strong>
          <Button className="button-secondary button-small" aria-label={`Remove ${item.label}`} disabled={save.isPending} onClick={() => save.mutate(items.filter((_, i) => i !== index))}>
            Remove
          </Button>
        </div>
      ))}
      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <FormField label="Expense">
          <input value={label} onChange={(e) => setLabel(e.target.value)} />
        </FormField>
        <FormField label="Amount (₹, including GST)">
          <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </FormField>
        <Button
          className="button-primary button-small"
          loading={save.isPending}
          disabled={!label.trim() || !(Number(amount) > 0)}
          onClick={() => save.mutate([...items, { label: label.trim(), amount: Number(amount) }])}
        >
          Add expense
        </Button>
      </div>
      </div>
    </Panel>
  )
}
