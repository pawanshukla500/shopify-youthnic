function cleanStr(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s.length > 0 ? s : null;
}

export function formatManualModeLabel(refundMode: string | null | undefined): string {
  switch ((refundMode || '').toUpperCase()) {
    case 'UPI':
      return 'UPI';
    case 'BANK_TRANSFER':
      return 'Bank Transfer';
    case 'CASH':
      return 'Cash';
    case 'ORIGINAL_PAYMENT_METHOD':
      return 'Original Payment Method';
    default:
      return 'Payout';
  }
}

export function formatManualRefundSource(refundMode: string | null | undefined, accountUsed?: string | null): string {
  const modeLabel = formatManualModeLabel(refundMode);
  const acct = cleanStr(accountUsed);
  return acct ? `Manual ${modeLabel} · ${acct}` : `Manual ${modeLabel}`;
}
