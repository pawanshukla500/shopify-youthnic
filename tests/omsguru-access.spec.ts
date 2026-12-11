import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const client = vi.hoisted(() => ({
  isConfigured: vi.fn(() => true),
  listChannels: vi.fn(),
  listWarehouses: vi.fn(),
  orderDetails: vi.fn(),
  packLogs: vi.fn(),
}));
vi.mock('../src/config', () => ({
  config: { omsguru: { warehouseId: '6688', warehouseName: 'DEFAULT 33299', channelId: '' } },
}));
vi.mock('../src/modules/omsguru/omsguru.client', () => ({ default: client }));

import { checkOmsGuruAccess } from '../scripts/check-omsguru-access';

describe('read-only OMS Guru check', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    client.listChannels.mockResolvedValue([
      { id: '43072', name: 'VB EXPORT - Shopify', channel_name: 'Shopify', company_name: 'VB EXPORT' },
    ]);
    client.listWarehouses.mockResolvedValue([{ id: '6688', name: 'DEFAULT 33299' }]);
    client.orderDetails.mockResolvedValue({
      shipment_tracker: '141199998888',
      order_items: [{ channel_order_id: '26YOU6825', status: 'New' }],
    });
    client.packLogs.mockResolvedValue([]);
  });
  afterEach(() => vi.restoreAllMocks());

  it('tests read endpoints without claiming stage synchronization or printing raw AWBs', async () => {
    expect(await checkOmsGuruAccess('#26YOU6825')).toBe(true);
    expect(client.orderDetails).toHaveBeenCalledWith({ orderId: '26YOU6825' });
    expect(client.packLogs).toHaveBeenCalledWith(undefined, undefined, '43072');
    const output = JSON.stringify(vi.mocked(console.log).mock.calls);
    expect(output).toContain('NOT_VERIFIED_BY_READ_ACCESS');
    expect(output).toContain('1411***');
    expect(output).not.toContain('141199998888');
  });

  it('reports a failed request without leaking authorization headers', async () => {
    client.listChannels.mockRejectedValueOnce({
      response: { status: 401 },
      config: { headers: { Authorization: 'secret-never-log' } },
    });
    expect(await checkOmsGuruAccess('26YOU6825')).toBe(false);
    const output = JSON.stringify(vi.mocked(console.log).mock.calls);
    expect(output).toContain('401');
    expect(output).not.toContain('secret-never-log');
  });

  it('fails if the returned order is not the requested order', async () => {
    client.orderDetails.mockResolvedValueOnce({ order_items: [{ channel_order_id: 'OTHER' }] });
    expect(await checkOmsGuruAccess('26YOU6825')).toBe(false);
  });

  it('rejects missing identifiers before making requests', async () => {
    await expect(checkOmsGuruAccess('')).rejects.toThrow(/Usage/);
    expect(client.listChannels).not.toHaveBeenCalled();
  });
});
