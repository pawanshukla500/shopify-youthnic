import { describe, it, expect, vi, beforeEach } from 'vitest';
import axios from 'axios';
import { extractEasebuzzPayoutId, gmailSettlementService } from '../src/modules/accounts/gmail-settlement.service';
import { config } from '../src/config';
import prisma from '../src/database/prisma';
import * as reconciliationService from '../src/modules/accounts/reconciliation.service';

vi.mock('axios');
const mockedAxios = vi.mocked(axios);

describe('Gmail Settlement Service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    config.gmail.clientId = 'test-client-id';
    config.gmail.clientSecret = 'test-client-secret';
    config.gmail.refreshToken = 'test-refresh-token';
    config.gmail.userEmail = 'me';
    config.gmail.settlementQuery = 'from:info@easebuzz.com "Settlement Report" has:attachment';
    config.gmail.startDate = '2026-09-24';
    (gmailSettlementService as any).cachedToken = null;
    vi.spyOn(prisma.gatewaySettlementBatch, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.gatewaySettlementBatch, 'count').mockResolvedValue(0);
    vi.spyOn(prisma.gatewaySettlementBatch, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.gatewaySettlementOrder, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.order, 'findMany').mockResolvedValue([]);
  });

  describe('Configuration & Authentication', () => {
    it('detects when Gmail API is configured', () => {
      expect(gmailSettlementService.isConfigured()).toBe(true);

      config.gmail.clientId = '';
      expect(gmailSettlementService.isConfigured()).toBe(false);
    });

    it('fetches and caches Google OAuth2 access token via refresh token', async () => {
      mockedAxios.post.mockResolvedValueOnce({
        data: {
          access_token: 'mock-access-token-123',
          expires_in: 3600,
          token_type: 'Bearer',
        },
      });

      const token = await gmailSettlementService.getAccessToken();
      expect(token).toBe('mock-access-token-123');

      expect(mockedAxios.post).toHaveBeenCalledWith(
        'https://oauth2.googleapis.com/token',
        expect.any(URLSearchParams),
        expect.objectContaining({ headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })
      );

      // Second call uses cache without calling token endpoint again
      const cached = await gmailSettlementService.getAccessToken();
      expect(cached).toBe('mock-access-token-123');
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });
  });

  describe('Message Deduplication', () => {
    it('checks if a message was already processed via prisma setting or imports', async () => {
      const findUniqueSpy = vi.spyOn(prisma.setting, 'findUnique').mockResolvedValueOnce({
        id: 1,
        key: 'gmail_processed_msg_101',
        value: JSON.stringify({ processedAt: new Date().toISOString() }),
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      const isProcessed = await gmailSettlementService.isMessageProcessed('msg_101');
      expect(isProcessed).toBe(true);
      expect(findUniqueSpy).toHaveBeenCalledWith({ where: { key: 'gmail_processed_msg_101' } });
    });

    it('marks message as processed in database', async () => {
      const upsertSpy = vi.spyOn(prisma.setting, 'upsert').mockResolvedValueOnce({} as any);

      await gmailSettlementService.markMessageProcessed('msg_102', { subject: 'Settlement Report' });
      expect(upsertSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { key: 'gmail_processed_msg_102' },
        })
      );
    });
  });

  describe('Full Automated Ingestion & Reconciliation', () => {
    it('queries Gmail, downloads CSV attachment, and calls importGatewaySettlement', async () => {
      // 1. Mock OAuth token
      mockedAxios.post.mockResolvedValueOnce({
        data: { access_token: 'mock-token', expires_in: 3600 },
      });

      // 2. Mock client.get responses
      const mockGet = vi.fn();
      const mockPost = vi.fn().mockResolvedValue({ data: {} });
      mockedAxios.create.mockReturnValue({
        get: mockGet,
        post: mockPost,
      } as any);

      // List messages response
      mockGet.mockResolvedValueOnce({
        data: {
          messages: [{ id: 'msg_test_001', threadId: 'thread_001' }],
        },
      });

      // Message detail response
      mockGet.mockResolvedValueOnce({
        data: {
          id: 'msg_test_001',
          snippet: 'Your payout has been made successfully. Payout ID : PT7WVA6KEQ Amount Paid: 5633.01',
          payload: {
            headers: [
              { name: 'Subject', value: 'Settlement Report for 2026-11-12 - MID-159037' },
              { name: 'Date', value: 'Thu, 12 Nov 2026 11:27:00 +0530' },
            ],
            parts: [
              {
                filename: '2026-11-12-PT7WVA6KEQ-MID-159037.csv',
                mimeType: 'text/csv',
                body: { attachmentId: 'att_999' },
              },
            ],
          },
        },
      });

      // Attachment download response (Base64url CSV data)
      const sampleCsv = [
        '"PAYOUTS - PT7WVA6KEQ"',
        '"BANK DETAILS","","","TRANSACTION DETAILS"',
        '"NEFT Ref. No.","YESF263166456982"',
        '"SETTLED TRANSACTIONS"',
        '"#","Easebuzz Trxn ID","Merchant Trxn ID","Transaction Date","Transaction Amount","Settlement Amount"',
        '"1","E2611111A8MBE1","KWIKBTV1GPNP7802938MP","2026-11-11","1052.52","1021.47"',
        '"SPLIT REFUND TRANSACTIONS"',
        '"#","Refund ID","Easebuzz Trxn ID"',
      ].join('\r\n');

      const base64UrlData = Buffer.from(sampleCsv, 'utf8')
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');

      mockGet.mockResolvedValueOnce({
        data: { data: base64UrlData },
      });

      // Mock isMessageProcessed to false
      vi.spyOn(prisma.setting, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.reconciliationImport, 'findFirst').mockResolvedValue(null);
      vi.spyOn(prisma.setting, 'upsert').mockResolvedValue({} as any);

      // Mock importGatewaySettlement
      const importSpy = vi.spyOn(reconciliationService, 'importGatewaySettlement').mockResolvedValueOnce({
        kind: 'GOKWIK_SETTLEMENT',
        fileName: '2026-11-12-PT7WVA6KEQ-MID-159037.csv#msg_test_001',
        rowCount: 1,
        matchedCount: 1,
        unmatched: [],
        columns: { order: 'Merchant Trxn ID', date: 'Transaction Date', amount: 'Settlement Amount' },
        notes: [],
        totalRemittance: 1021.47,
        bankTransactionId: 'YESF263166456982',
        state: 'Completed',
        matchedOrders: [
          { orderId: 2290, shopifyOrderName: '#26YOU6456', amount: 1021.47, utr: 'YESF263166456982' },
        ],
        extractedFiles: [],
        storageMode: 'POSTGRESQL_RELATIONAL_DATA',
        zipStoredOnDisk: false,
        bankTransactionIds: ['YESF263166456982'],
        missingUtrCount: 0,
        settlementRefs: ['PT7WVA6KEQ'],
        singleSettlement: true,
      });

      const syncResult = await gmailSettlementService.syncSettlementEmails({
        query: 'from:info@easebuzz.com "Settlement Report"',
      });

      expect(syncResult.success).toBe(true);
      expect(syncResult.emailsScanned).toBe(1);
      expect(syncResult.emailsProcessed).toBe(1);
      expect(syncResult.settlementsImported).toBe(1);
      expect(syncResult.matchedOrdersCount).toBe(1);
      expect(syncResult.totalAmountSettled).toBe(1021.47);
      expect(importSpy).toHaveBeenCalledWith(
        '2026-11-12-PT7WVA6KEQ-MID-159037.csv#msg_test_001',
        expect.any(Array),
        'gmail-settlement-automation',
        'GOKWIK_SETTLEMENT',
        expect.any(Object),
        expect.objectContaining({ remittanceRef: 'PT7WVA6KEQ' })
      );

      // Check that UNREAD label was removed
      expect(mockPost).toHaveBeenCalledWith(
        '/me/messages/msg_test_001/modify',
        { removeLabelIds: ['UNREAD'] }
      );
    });

    it('handles multiple payout messages within the same email thread independently', async () => {
      mockedAxios.post.mockResolvedValueOnce({
        data: { access_token: 'mock-token', expires_in: 3600 },
      });

      const mockGet = vi.fn();
      const mockPost = vi.fn().mockResolvedValue({ data: {} });
      mockedAxios.create.mockReturnValue({
        get: mockGet,
        post: mockPost,
      } as any);

      // Thread has 2 distinct payout messages on the same day (9:50 AM and 10:01 AM)
      mockGet.mockResolvedValueOnce({
        data: {
          messages: [
            { id: 'msg_payout_1', threadId: 'thread_multi' },
            { id: 'msg_payout_2', threadId: 'thread_multi' },
          ],
        },
      });

      // Message 1 detail: Payout PTNZB9BN8C
      mockGet.mockResolvedValueOnce({
        data: {
          id: 'msg_payout_1',
          snippet: 'Payout ID : PTNZB9BN8C Amount Paid : 7735.97',
          payload: {
            headers: [{ name: 'Subject', value: 'Settlement Report for 2026-11-16 - MID-159037' }],
            parts: [{ filename: '2026-11-16-PTNZB9BN8C-MID-159037.csv', mimeType: 'text/csv', body: { attachmentId: 'att_1' } }],
          },
        },
      });

      const csvData1 = Buffer.from('"PAYOUTS - PTNZB9BN8C"\r\n"NEFT Ref. No.","YESF111"\r\n"SETTLED TRANSACTIONS"\r\n"#","Merchant Trxn ID","Settlement Amount"\r\n"1","KWIK1","7735.97"')
        .toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
      mockGet.mockResolvedValueOnce({ data: { data: csvData1 } });

      // Message 2 detail: Payout PTXOPPF8CU
      mockGet.mockResolvedValueOnce({
        data: {
          id: 'msg_payout_2',
          snippet: 'Payout ID : PTXOPPF8CU Amount Paid : 7362.27',
          payload: {
            headers: [{ name: 'Subject', value: 'Settlement Report for 2026-11-16 - MID-159037' }],
            parts: [{ filename: '2026-11-16-PTXOPPF8CU-MID-159037.csv', mimeType: 'text/csv', body: { attachmentId: 'att_2' } }],
          },
        },
      });

      const csvData2 = Buffer.from('"PAYOUTS - PTXOPPF8CU"\r\n"NEFT Ref. No.","YESF222"\r\n"SETTLED TRANSACTIONS"\r\n"#","Merchant Trxn ID","Settlement Amount"\r\n"1","KWIK2","7362.27"')
        .toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
      mockGet.mockResolvedValueOnce({ data: { data: csvData2 } });

      vi.spyOn(prisma.setting, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.gatewaySettlementBatch, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.setting, 'upsert').mockResolvedValue({} as any);

      const importSpy = vi.spyOn(reconciliationService, 'importGatewaySettlement')
        .mockResolvedValueOnce({
          kind: 'GOKWIK_SETTLEMENT',
          fileName: '2026-11-16-PTNZB9BN8C-MID-159037.csv#msg_payout_1',
          rowCount: 1,
          matchedCount: 1,
          unmatched: [],
          columns: {} as any,
          notes: [],
          totalRemittance: 7735.97,
          bankTransactionId: 'YESF111',
          state: 'Completed',
          matchedOrders: [],
          extractedFiles: [],
          storageMode: 'POSTGRESQL_RELATIONAL_DATA',
          zipStoredOnDisk: false,
        })
        .mockResolvedValueOnce({
          kind: 'GOKWIK_SETTLEMENT',
          fileName: '2026-11-16-PTXOPPF8CU-MID-159037.csv#msg_payout_2',
          rowCount: 1,
          matchedCount: 1,
          unmatched: [],
          columns: {} as any,
          notes: [],
          totalRemittance: 7362.27,
          bankTransactionId: 'YESF222',
          state: 'Completed',
          matchedOrders: [],
          extractedFiles: [],
          storageMode: 'POSTGRESQL_RELATIONAL_DATA',
          zipStoredOnDisk: false,
        });

      const syncResult = await gmailSettlementService.syncSettlementEmails({
        unreadOnly: true,
      });

      expect(syncResult.success).toBe(true);
      expect(syncResult.emailsProcessed).toBe(2);
      expect(syncResult.settlementsImported).toBe(2);
      expect(syncResult.totalAmountSettled).toBe(15098.24);
      expect(importSpy).toHaveBeenCalledTimes(2);
      expect(mockPost).toHaveBeenCalledWith('/me/messages/msg_payout_1/modify', { removeLabelIds: ['UNREAD'] });
      expect(mockPost).toHaveBeenCalledWith('/me/messages/msg_payout_2/modify', { removeLabelIds: ['UNREAD'] });
    });

    it('expands single Gmail thread to recover missed sibling payout, parses HTML body Payout ID & inline MIME data across pagination', async () => {
      mockedAxios.post.mockResolvedValueOnce({ data: { access_token: 'mock-token', expires_in: 3600 } });

      const csvPayout1 = Buffer.from('"PAYOUTS - PTV179J56Z"\r\n"NEFT Ref. No.","YESF11"\r\n"SETTLED TRANSACTIONS"\r\n"#","Merchant Trxn ID","Settlement Amount"\r\n"1","ORD1","1079.37"').toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
      const csvPayout2 = Buffer.from('"PAYOUTS - PTGN2GD6CO"\r\n"NEFT Ref. No.","YESF22"\r\n"SETTLED TRANSACTIONS"\r\n"#","Merchant Trxn ID","Settlement Amount"\r\n"1","ORD2","8468.50"').toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
      const bodyHtml2 = Buffer.from('<p>Your payout has been made successfully.</p><p>Payout ID : PTGN2GD6CO</p><p>Payout Date : 2026-12-07</p>', 'utf8')
        .toString('base64').replace(/\+/g, '-').replace(/\//g, '_');

      const mockGet = vi.fn(async (url: string) => {
        if (url === '/me/messages') {
          // Only returns msg_dec07_1 (misses sibling msg_dec07_2 inside the SAME thread_dec07!)
          return { data: { messages: [{ id: 'msg_dec07_1', threadId: 'thread_dec07' }] } };
        }
        if (url === '/me/messages/msg_dec07_1') {
          return {
            data: {
              id: 'msg_dec07_1',
              threadId: 'thread_dec07',
              payload: {
                headers: [
                  { name: 'Subject', value: 'Settlement Report for 2026-12-07 - MID-159037' },
                  { name: 'Date', value: 'Mon, 07 Dec 2026 07:39:00 +0530' },
                ],
                parts: [{ filename: '2026-12-07-PTV179J56Z-MID-159037.csv', mimeType: 'text/csv', body: { attachmentId: 'att_p1' } }],
              },
            },
          };
        }
        if (url === '/me/messages/msg_dec07_1/attachments/att_p1') {
          return { data: { data: csvPayout1 } };
        }
        if (url === '/me/threads/thread_dec07') {
          return {
            data: {
              id: 'thread_dec07',
              messages: [
                { id: 'msg_dec07_1', threadId: 'thread_dec07' },
                {
                  id: 'msg_dec07_2',
                  threadId: 'thread_dec07',
                  snippet: 'Hi Youthnic, Your payout has been made...',
                  payload: {
                    headers: [
                      { name: 'Subject', value: 'Settlement Report for 2026-12-07 - MID-159037' },
                      { name: 'Date', value: 'Mon, 07 Dec 2026 11:49:00 +0530' },
                    ],
                    parts: [
                      { mimeType: 'text/html', body: { data: bodyHtml2 } },
                      {
                        mimeType: 'application/octet-stream',
                        headers: [{ name: 'Content-Disposition', value: 'attachment; filename="SettlementReceipt2026.csv"' }],
                        body: { data: csvPayout2 },
                      },
                    ],
                  },
                },
              ],
            },
          };
        }
        return { data: {} };
      });
      const mockPost = vi.fn().mockResolvedValue({ data: {} });
      mockedAxios.create.mockReturnValue({ get: mockGet, post: mockPost } as any);

      vi.spyOn(prisma.setting, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.reconciliationImport, 'findFirst').mockResolvedValue(null);
      vi.spyOn(prisma.setting, 'upsert').mockResolvedValue({} as any);

      const importSpy = vi.spyOn(reconciliationService, 'importGatewaySettlement').mockResolvedValue({
        kind: 'GOKWIK_SETTLEMENT',
        fileName: 'mock.csv',
        rowCount: 1,
        matchedCount: 1,
        unmatched: [],
        columns: {} as any,
        notes: [],
        totalRemittance: 100,
        bankTransactionId: 'YESF11',
        state: 'Completed',
        matchedOrders: [],
        extractedFiles: [],
        storageMode: 'POSTGRESQL_RELATIONAL_DATA',
        zipStoredOnDisk: false,
      });

      const res = await gmailSettlementService.syncSettlementEmails({ unreadOnly: true });

      expect(extractEasebuzzPayoutId('SettlementReceipt2026.csv')).toBeNull();
      expect(extractEasebuzzPayoutId('Payout ID: receipt123')).toBeNull();
      expect(extractEasebuzzPayoutId('Payout ID: PTV179J56Z')).toBe('PTV179J56Z');
      expect(res.siblingMessagesFound).toBe(1);
      expect(res.threadsExpanded).toBe(1);
      expect(res.settlementsImported).toBe(2);
      expect(importSpy).toHaveBeenNthCalledWith(1, '2026-12-07-PTV179J56Z-MID-159037.csv#msg_dec07_1', expect.any(Array), expect.any(String), 'GOKWIK_SETTLEMENT', expect.any(Object), { remittanceRef: 'PTV179J56Z' });
      expect(importSpy).toHaveBeenNthCalledWith(2, 'SettlementReceipt2026.csv#msg_dec07_2', expect.any(Array), expect.any(String), 'GOKWIK_SETTLEMENT', expect.any(Object), { remittanceRef: 'PTGN2GD6CO' });
    });

    it('keeps email unmarked & UNREAD on partial attachment failure so missed attachment retries without duplicating batch 1', async () => {
      mockedAxios.post.mockResolvedValueOnce({ data: { access_token: 'mock-token', expires_in: 3600 } });

      const csv1 = Buffer.from('"PAYOUTS - PTAAA11111"\r\n"NEFT Ref. No.","YESF1"\r\n"SETTLED TRANSACTIONS"\r\n"#","Merchant Trxn ID","Settlement Amount"\r\n"1","ORD1","500"').toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
      const csv2 = Buffer.from('"PAYOUTS - PTBBB22222"\r\n"NEFT Ref. No.","YESF2"\r\n"SETTLED TRANSACTIONS"\r\n"#","Merchant Trxn ID","Settlement Amount"\r\n"1","ORD2","900"').toString('base64').replace(/\+/g, '-').replace(/\//g, '_');

      const mockGet = vi.fn(async (url: string) => {
        if (url === '/me/messages') return { data: { messages: [{ id: 'msg_partial', threadId: 't_partial' }] } };
        if (url === '/me/messages/msg_partial') {
          return {
            data: {
              id: 'msg_partial',
              threadId: 't_partial',
              payload: {
                headers: [
                  { name: 'Subject', value: 'Settlement Report' },
                  { name: 'Date', value: 'Thu, 24 Sep 2026 00:30:00 +0530' }, // boundary IST midnight check!
                ],
                parts: [
                  { filename: '2026-09-24-PTAAA11111.csv', mimeType: 'text/csv', body: { data: csv1 } },
                  { filename: '2026-09-24-PTBBB22222.csv', mimeType: 'text/csv', body: { attachmentId: 'att_fail' } },
                ],
              },
            },
          };
        }
        if (url === '/me/messages/msg_partial/attachments/att_fail') throw new Error('Gmail 503 temporary error');
        return { data: {} };
      });
      const mockPost = vi.fn().mockResolvedValue({ data: {} });
      mockedAxios.create.mockReturnValue({ get: mockGet, post: mockPost } as any);

      vi.spyOn(prisma.setting, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.reconciliationImport, 'findFirst').mockResolvedValue(null);
      const upsertSpy = vi.spyOn(prisma.setting, 'upsert').mockResolvedValue({} as any);
      vi.spyOn(reconciliationService, 'importGatewaySettlement').mockResolvedValue({
        kind: 'GOKWIK_SETTLEMENT', fileName: 'ok.csv', rowCount: 1, matchedCount: 1, unmatched: [], columns: {} as any, notes: [], totalRemittance: 500, bankTransactionId: 'YESF1', state: 'Completed', matchedOrders: [], extractedFiles: [], storageMode: 'POSTGRESQL_RELATIONAL_DATA', zipStoredOnDisk: false,
      });

      const firstRun = await gmailSettlementService.syncSettlementEmails({ expandThreads: false });
      expect(firstRun.settlementsImported).toBe(1);
      expect(firstRun.emailsProcessed).toBe(0);
      expect(firstRun.failedMessages).toHaveLength(1);
      expect(upsertSpy).not.toHaveBeenCalledWith(expect.objectContaining({ where: { key: 'gmail_processed_msg_partial' } }));
      expect(mockPost).not.toHaveBeenCalledWith('/me/messages/msg_partial/modify', expect.anything());

      // Retry: PTAAA11111 already exists in DB; PTBBB22222 now succeeds
      vi.spyOn(prisma.gatewaySettlementBatch, 'findUnique').mockImplementation(async ({ where }: any) =>
        where.batchId === 'PTAAA11111' ? ({ id: 1, batchId: 'PTAAA11111' } as any) : null
      );
      mockGet.mockImplementation(async (url: string) => {
        if (url === '/me/messages') return { data: { messages: [{ id: 'msg_partial', threadId: 't_partial' }] } };
        if (url === '/me/messages/msg_partial') {
          return {
            data: {
              id: 'msg_partial',
              threadId: 't_partial',
              payload: {
                headers: [{ name: 'Subject', value: 'Settlement Report' }, { name: 'Date', value: 'Thu, 24 Sep 2026 00:30:00 +0530' }],
                parts: [
                  { filename: '2026-09-24-PTAAA11111.csv', mimeType: 'text/csv', body: { data: csv1 } },
                  { filename: '2026-09-24-PTBBB22222.csv', mimeType: 'text/csv', body: { attachmentId: 'att_fail' } },
                ],
              },
            },
          };
        }
        if (url === '/me/messages/msg_partial/attachments/att_fail') return { data: { data: csv2 } };
        return { data: {} };
      });

      const secondRun = await gmailSettlementService.syncSettlementEmails({ expandThreads: false });
      expect(secondRun.settlementsImported).toBe(1);
      expect(secondRun.emailsProcessed).toBe(1);
      expect(upsertSpy).toHaveBeenCalledWith(expect.objectContaining({ where: { key: 'gmail_processed_msg_partial' } }));
    });

    it('audits Gmail multi-thread coverage & detects marked messages missing GatewaySettlementBatch and unsettled Easebuzz orders', async () => {
      mockedAxios.post.mockResolvedValueOnce({ data: { access_token: 'mock-token', expires_in: 3600 } });

      const mockGet = vi.fn(async (url: string) => {
        if (url === '/me/messages') return { data: { messages: [{ id: 'm1', threadId: 't_dec7' }] } };
        if (url === '/me/threads/t_dec7') {
          return {
            data: {
              id: 't_dec7',
              messages: [
                {
                  id: 'm1',
                  threadId: 't_dec7',
                  payload: {
                    headers: [{ name: 'Subject', value: 'Settlement Report for 2026-12-07 - MID-159037' }],
                    parts: [{ filename: '2026-12-07-PTV179J56Z-MID-159037.csv', mimeType: 'text/csv', body: { attachmentId: 'a1' } }],
                  },
                },
                {
                  id: 'm2',
                  threadId: 't_dec7',
                  payload: {
                    headers: [{ name: 'Subject', value: 'Settlement Report for 2026-12-07 - MID-159037' }],
                    parts: [{ filename: '2026-12-07-PTGN2GD6CO-MID-159037.csv', mimeType: 'text/csv', body: { attachmentId: 'a2' } }],
                  },
                },
              ],
            },
          };
        }
        return { data: {} };
      });
      mockedAxios.create.mockReturnValue({ get: mockGet } as any);

      vi.spyOn(prisma.gatewaySettlementBatch, 'findMany').mockResolvedValue([{ batchId: 'PTV179J56Z' }] as any);
      vi.spyOn(prisma.setting, 'findUnique').mockImplementation(async ({ where }: any) =>
        where.key === 'gmail_processed_m2' ? ({ key: 'gmail_processed_m2', value: '{}' } as any) : null
      );
      vi.spyOn(prisma.order, 'findMany').mockResolvedValue([
        { id: 99, shopifyOrderName: '#26YOU9999', customerName: 'Test Buyer', totalAmount: 1099, status: 'DELIVERED', paymentGateway: 'gokwik', shopifyCreatedAt: new Date('2026-12-01T10:00:00Z'), deliveredAt: new Date('2026-12-05T10:00:00Z') } as any,
      ]);

      const audit = await gmailSettlementService.auditSettlementCoverage();
      expect(audit.gmail.multiMessageThreads).toBe(1);
      expect(audit.gmail.messagesChecked).toBe(2);
      expect(audit.gmail.importedCount).toBe(1);
      expect(audit.gmail.missingCount).toBe(1);
      expect(audit.gmail.missingFromDb[0]).toMatchObject({
        messageId: 'm2',
        payoutIds: ['PTGN2GD6CO'],
        reason: 'MARKED_PROCESSED_WITHOUT_BATCH',
      });
      expect(audit.oms.unsettledPrepaidOrdersCount).toBe(1);
      expect(audit.healthy).toBe(false);
    });

    it('uses canonical PT batchId over SP split header and recognizes legacy SP batches without re-importing', async () => {
      mockedAxios.post.mockResolvedValueOnce({ data: { access_token: 'mock-token', expires_in: 3600 } });
      const csvSpHeader = Buffer.from([
        '"PAYOUTS - SPB34WNO56"',
        '"NEFT Ref. No.","YESF262857105016"',
        '"Bank Label","GKMERCHANT"',
        '"SETTLED TRANSACTIONS"',
        '"#","Easebuzz Trxn ID","Merchant Trxn ID","Settlement Amount"',
        '"1","E261011183YO7P","KWIK4LV9AX775073755MP","972.97"',
      ].join('\r\n')).toString('base64').replace(/\+/g, '-').replace(/\//g, '_');

      const mockGet = vi.fn(async (url: string) => {
        if (url === '/me/messages') return { data: { messages: [{ id: 'msg_pt6', threadId: 't_pt6' }] } };
        if (url === '/me/messages/msg_pt6') {
          return {
            data: {
              id: 'msg_pt6',
              threadId: 't_pt6',
              payload: {
                headers: [
                  { name: 'Subject', value: 'Settlement Report for 2026-10-12 - MID-159037' },
                  { name: 'Date', value: 'Mon, 12 Oct 2026 04:42:57 +0000' },
                ],
                parts: [{ filename: '2026-10-12-PT6ZWGBNB6-MID-159037.csv', mimeType: 'text/csv', body: { data: csvSpHeader } }],
              },
            },
          };
        }
        return { data: {} };
      });
      mockedAxios.create.mockReturnValue({ get: mockGet, post: vi.fn().mockResolvedValue({ data: {} }) } as any);
      vi.spyOn(prisma.setting, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.reconciliationImport, 'findFirst').mockResolvedValue(null);
      const upsertSpy = vi.spyOn(prisma.setting, 'upsert').mockResolvedValue({} as any);
      vi.spyOn(prisma.gatewaySettlementBatch, 'findUnique').mockImplementation(async ({ where }: any) =>
        where.batchId === 'SPB34WNO56' ? ({ id: 7, batchId: 'SPB34WNO56' } as any) : null
      );
      const importSpy = vi.spyOn(reconciliationService, 'importGatewaySettlement');

      const res = await gmailSettlementService.syncSettlementEmails({ expandThreads: false });
      expect(importSpy).not.toHaveBeenCalled();
      expect(res.skippedAlreadyImported).toBe(1);
      expect(upsertSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { key: 'gmail_processed_msg_pt6' },
          create: expect.objectContaining({ value: expect.stringContaining('SPB34WNO56') }),
        })
      );
    });
  });
});
