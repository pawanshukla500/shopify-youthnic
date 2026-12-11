import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/config', () => ({
  config: {
    omsguru: {
      token: 'test-token',
      cid: 'test-cid',
      baseUrl: 'https://client.omsguru.com',
      warehouseId: '6688',
      channelId: '',
    },
  },
}));
vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import client from '../src/modules/omsguru/omsguru.client';

const mock = new MockAdapter(axios);
beforeEach(() => mock.reset());
afterAll(() => mock.restore());

describe('OMS Guru HTTP request contract', () => {
  it('sends bearer and client headers and a normalized form order ID', async () => {
    mock.onPost('/order_api/order_details').reply((request) => {
      expect(request.headers?.Authorization).toBe('Bearer test-token');
      expect(request.headers?.['Oms-Cid']).toBe('test-cid');
      expect(request.headers?.['Content-Type']).toBe('application/x-www-form-urlencoded');
      expect(request.data).toBe('order_id=26YOU6825');
      return [200, { error: 0, data: { last_id: '1', order_items: [] } }];
    });
    expect(await client.orderDetails({ orderId: ' #26you6825 ' })).toHaveProperty('last_id', '1');
  });

  it.each([
    {},
    { orderId: '   ' },
    { orderId: '#' },
    { id: ' ' },
    { orderId: '26YOU6825', subOrderId: '2' },
  ])('rejects invalid or ambiguous identifiers before sending: %j', async (params) => {
    mock.onAny().reply(200, { error: 0, data: {} });
    await expect(client.orderDetails(params)).rejects.toThrow(/exactly one/i);
    expect(mock.history.post).toHaveLength(0);
  });

  it('sends only the requested sub-order identifier', async () => {
    mock.onPost('/order_api/order_details').reply(200, { error: 0, data: [{ last_id: '2' }] });
    expect(await client.orderDetails({ subOrderId: ' 2 ' })).toHaveProperty('last_id', '2');
    expect(mock.history.post[0].data).toBe('sub_order_id=2');
  });

  it('includes the warehouse and a bounded date window in packing-evidence requests', async () => {
    mock.onPost('/order_api/pack_logs').reply(200, { error: 0, data: [] });
    expect(await client.packLogs()).toEqual([]);
    const body = new URLSearchParams(mock.history.post[0].data);
    expect(body.get('warehouse_id')).toBe('6688');
    expect(Number(body.get('start_date'))).toBeGreaterThan(0);
    expect(Number(body.get('end_date')) - Number(body.get('start_date'))).toBe(7 * 86400);
  });

  it('sends explicit Unix-second bounds and rejects ranges beyond 45 days', async () => {
    mock.onPost('/order_api/pack_logs').reply(200, { error: 0, data: [] });
    await client.packLogs('6688', { start: 1796428800, end: 1797033600 });
    const body = new URLSearchParams(mock.history.post[0].data);
    expect(body.get('start_date')).toBe('1796428800');
    expect(body.get('end_date')).toBe('1797033600');
    await expect(client.packLogs('6688', { start: 1796428800, end: 1796428800 + 46 * 86400 })).rejects.toThrow(/45 days/);
    expect(mock.history.post).toHaveLength(1);
  });

  it('scopes packing logs to a supplied channel company', async () => {
    mock.onPost('/order_api/pack_logs').reply(200, { error: 0, data: [] });
    await client.packLogs('6688', undefined, '43072');
    expect(new URLSearchParams(mock.history.post[0].data).get('channel_company_id')).toBe('43072');
  });

  it.each([
    { start: 2, end: 1 },
    { start: Number.NaN, end: 1797033600 },
    { start: 1796428800000, end: 1797033600000 },
  ])('rejects invalid date bounds before requesting: %j', async (range) => {
    await expect(client.packLogs('6688', range)).rejects.toThrow(/date|timestamp/i);
    expect(mock.history.post).toHaveLength(0);
  });

  it.each([1, '1'])('rejects vendor errors delivered with HTTP 200: %j', async (error) => {
    mock.onPost('/order_api/order_details').reply(200, { error, message: 'Invalid API Details' });
    await expect(client.orderDetails({ id: '1' })).rejects.toThrow('Invalid API Details');
  });

  it('does not interpret null order data as a matching order', async () => {
    mock.onPost('/order_api/order_details').reply(200, { error: 0, data: null });
    expect(await client.orderDetails({ id: '1' })).toBeNull();
  });

  it('retries a transient server failure', async () => {
    mock.onGet('/order_api/warehouses').replyOnce(503);
    mock.onGet('/order_api/warehouses').reply(200, { error: 0, data: [{ id: 6688, name: 'DEFAULT 33299' }] });
    expect(await client.listWarehouses()).toEqual([{ id: '6688', name: 'DEFAULT 33299' }]);
    expect(mock.history.get).toHaveLength(2);
  });

  it('never exposes Shopify order creation', () => {
    expect(() => client.assertNoShopifyCreateOrder()).toThrow(/offline\/custom/i);
    expect(mock.history.post).toHaveLength(0);
  });
});
