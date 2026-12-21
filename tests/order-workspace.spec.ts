import { describe, expect, it } from 'vitest';
import { compactOrderDate, contactPhone, displayTrackingEvents, hasCustomerDelivery, resolveOrderSettlementBrand } from '../frontend/src/shared/order-workspace';
import type { Order, TrackingLog } from '../frontend/src/shared/types';

const scan = (id: number, overrides: Partial<TrackingLog> = {}): TrackingLog => ({
  id, status: 'In Transit', location: 'Bhiwandi', remark: 'Trip Arrived', scannedAt: '2026-10-17T05:03:00Z', ...overrides,
} as TrackingLog);

describe('order workspace presentation', () => {
  it('deduplicates webhook/poll events without mutating stored history', () => {
    const original = [scan(1), scan(2, { status: 'UD:In Transit', scannedAt: '2026-10-17T10:33:00+05:30' })];
    expect(displayTrackingEvents(original)).toHaveLength(1);
    expect(original).toHaveLength(2);
  });
  it('retains distinct carrier remarks, locations and timestamps', () => {
    expect(displayTrackingEvents([scan(1), scan(2, { remark: 'Vehicle Departed' }), scan(3, { location: 'Surat' }), scan(4, { scannedAt: '2026-10-16T05:03:00Z' })])).toHaveLength(4);
  });
  it('sorts newest first and handles empty and invalid date histories', () => {
    expect(displayTrackingEvents()).toEqual([]);
    expect(displayTrackingEvents([scan(1, { scannedAt: 'bad' }), scan(2)])[0].id).toBe(2);
  });
  it.each([
    ['9999999999', '919999999999'], ['+91 99999 99999', '919999999999'],
    ['919999999999', '919999999999'], ['+44 7700 900123', '447700900123'], ['', ''],
  ])('formats contact %s without duplicating a country prefix', (input, expected) => {
    expect(contactPhone(input)).toBe(expected);
  });
  it.each(['RTO_DELIVERED', 'RTO_INITIATED', 'CANCELLED', 'REFUNDED'])('does not allow customer returns for %s', (status) => {
    expect(hasCustomerDelivery({ status, deliveredAt: null, shipment: { status: 'RTO_DELIVERED', trackingStatus: 'RTO Delivered' } } as Order)).toBe(false);
  });
  it('requires actual customer delivery, not matching a tracking description', () => {
    expect(hasCustomerDelivery({ status: 'IN_TRANSIT', shipment: { trackingStatus: 'Not delivered' } } as Order)).toBe(false);
    expect(hasCustomerDelivery({ status: 'DELIVERED' } as Order)).toBe(true);
    expect(hasCustomerDelivery({ status: 'RETURN_REQUESTED', deliveredAt: '2026-10-17T00:00:00Z' } as Order)).toBe(true);
  });
  it('resolves COD settlement brand to the shipping carrier instead of checkout aggregator', () => {
    expect(resolveOrderSettlementBrand({
      paymentMethod: 'COD',
      paymentGateway: 'gokwik',
      paymentAggregator: 'GoKwik',
      shipment: { paymentMode: 'COD', courier: 'Delhivery Express', waybillNumber: '12345' },
    } as Order)).toBe('delhivery');

    expect(resolveOrderSettlementBrand({
      paymentMethod: 'COD',
      paymentGateway: 'gokwik',
      shipment: { paymentMode: 'COD', courier: 'Velocity (Amazon Transportation)', waybillNumber: 'VELP0910897018' },
    } as Order)).toBe('velocity');

    expect(resolveOrderSettlementBrand({
      paymentMethod: 'Prepaid',
      paymentGateway: 'phonepe_pg',
      paymentProvider: 'PhonePe',
      paymentReceivedSource: 'PHONEPE_SETTLEMENT',
    } as Order)).toBe('phonepe');

    expect(resolveOrderSettlementBrand({
      paymentMethod: 'COD',
      paymentReceivedSource: 'MANUAL',
      shipment: { paymentMode: 'COD', courier: 'Delhivery Express', waybillNumber: '12345' },
    } as Order)).toBe('delhivery');

    expect(resolveOrderSettlementBrand({
      paymentMethod: 'Prepaid',
      paymentGateway: 'phonepe_pg',
      paymentProvider: 'PhonePe',
      paymentReceivedSource: 'PG_SETTLEMENT_REPORT',
    } as Order)).toBe('phonepe');
  });
  it('formats compact order timestamps without verbose year noise and preserves invalid input safely', () => {
    expect(compactOrderDate('2026-12-18T14:53:00Z')).toMatch(/18\s+Dec/);
    expect(compactOrderDate(null)).toBe('—');
    expect(compactOrderDate('not-a-date')).toBe('not-a-date');
  });
});
