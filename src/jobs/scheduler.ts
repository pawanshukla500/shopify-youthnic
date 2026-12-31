import cron from 'node-cron';
import { config } from '../config';
import orderService from '../modules/orders/order.service';
import trackingService from '../modules/tracking/tracking.service';
import returnService from '../modules/returns/return.service';
import shopifyService from '../modules/shopify/shopify.service';
import delhiveryDocumentFetcher from '../modules/delhivery/delhivery-document-fetcher.service';
import { runAccountsMaintenance } from '../modules/accounts/accounts.service';
import { backfillMissingRefundTrailEvents } from '../modules/accounts/account-trail.service';
import { sendDueMonthlyPack } from '../modules/accounts/monthly-pack.service';
import { estimatePendingShippingCosts } from '../modules/accounts/shipping-cost.service';
import { syncGatewaySettlements } from '../modules/accounts/gateway-settlement.service';
import gmailSettlementService from '../modules/accounts/gmail-settlement.service';
import supportGmailSyncService from '../modules/support/support-gmail-sync.service';
import { runCodPayouts } from '../modules/payouts/cod-payout.service';
import logger from '../utils/logger';
import { processPickupBatches } from '../modules/delhivery/pickup-batch.service';
import returnScanService from '../modules/returns/return-scan.service';
import { syncPendingRefundDetails } from '../modules/returns/refund-details';
import omsGuruSyncService from '../modules/omsguru/omsguru-sync.service';
import vmsService from '../modules/vms/vms.service';

/**
 * Scheduler
 * Manages all background cron jobs for automated sync operations.
 */
class Scheduler {
  private jobs: cron.ScheduledTask[] = [];

  /**
   * Start all scheduled jobs.
   */
  start(): void {
    logger.info('Starting scheduler...');

    // 1. Order sync — fetch new orders from Shopify
    this.jobs.push(
      cron.schedule(config.cron.orderSync, async () => {
        logger.info('[CRON] Running order sync...');
        try {
          const count = await orderService.syncOrdersFromShopify();
          logger.info('[CRON] Order sync completed', { count });
        } catch (error: any) {
          logger.error('[CRON] Order sync failed', { error: error.message });
        }
      })
    );

// 2. Tracking sync — pull tracking updates from Delhivery
    this.jobs.push(
      cron.schedule(config.cron.trackingSync, async () => {
        logger.info('[CRON] Running tracking sync...');
        try {
          await trackingService.syncAllTracking();
        } catch (error: any) {
          logger.error('[CRON] Tracking sync failed', { error: error.message });
        }
      })
    );

    // 2b. OMS Guru match / stage reconciliation (import delays + blocked writes)
    this.jobs.push(
      cron.schedule(config.omsguru.retryCron, async () => {
        if (!omsGuruSyncService.isEnabled()) return;
        try {
          const res = await omsGuruSyncService.retryPending();
          if (res.attempted > 0) logger.info('[CRON] OMS Guru sync retry', res);
        } catch (error: any) {
          logger.error('[CRON] OMS Guru sync retry failed', { error: error.message });
        }
      })
    );

    this.jobs.push(cron.schedule('*/5 * * * *', async () => {
      try { await processPickupBatches(); }
      catch (error: any) { logger.error('[CRON] Pickup batching failed', { error: error.message }); }
    }, { timezone: 'Asia/Kolkata' }));

    // COD refunds through Cashfree: follow up sent transfers, pay the ones that need no person.
    this.jobs.push(
      cron.schedule(config.cron.codPayouts, async () => {
        try {
          const res = await runCodPayouts();
          if (res.checked || res.sent || res.waiting) logger.info('[CRON] COD payouts', res);
        } catch (error: any) {
          logger.error('[CRON] COD payouts failed', { error: error.message });
        }
      })
    );

    // 3. Retry failed syncs/refunds
    this.jobs.push(
      cron.schedule(config.cron.retryFailed, async () => {
        logger.info('[CRON] Running retry failed operations...');
        try {
          await returnService.retryFailedRefunds();
        } catch (error: any) {
          logger.error('[CRON] Retry failed operations error', { error: error.message });
        }
        try {
          // A PROCESSED return whose trail write was lost is retried above
          // never (it is not FAILED); recreate its audit entry instead.
          const backfilled = await backfillMissingRefundTrailEvents();
          if (backfilled > 0) {
            logger.info('[CRON] Backfilled missing refund trail events', { backfilled });
          }
        } catch (error: any) {
          logger.error('[CRON] Refund trail backfill error', { error: error.message });
        }
        try {
          await orderService.retryFailedRtoRefunds();
        } catch (error: any) {
          logger.error('[CRON] Retry failed RTO refunds error', { error: error.message });
        }
        // Pull async Bank Refund RRN / Gateway Refund ARN updates from Shopify
        // for recent refunded prepaid orders and notify customers when RRN arrives.
        try {
          const rrnRes = await syncPendingRefundDetails();
          if (rrnRes.updated > 0 || rrnRes.emailed > 0) {
            logger.info('[CRON] Synced pending refund RRN/ARN details', rrnRes);
          }
        } catch (error: any) {
          logger.error('[CRON] Pending refund details sync error', { error: error.message });
        }
        try {
          await orderService.backfillDispatchThisTags(100);
        } catch (error: any) {
          logger.error('[CRON] Ready to Dispatch #DISPATCH_THIS tag backfill error', { error: error.message });
        }
        // Accounts: fill delivery dates, close orders that reached Payment
        // Received, and send last month's accounts pack if the 12th was missed.
        try {
          await runAccountsMaintenance();
        } catch (error: any) {
          logger.error('[CRON] Accounts closing failed', { error: error.message });
        }
        try {
          await sendDueMonthlyPack();
        } catch (error: any) {
          logger.error('[CRON] Monthly accounts pack catch-up failed', { error: error.message });
        }
      })
    );

    // 5. Monthly accounts pack: last month's five reports zipped, emailed on the 12th (IST); held if checks fail.
    this.jobs.push(
      cron.schedule(
        config.accounts.reportCron,
        async () => {
          logger.info('[CRON] Sending monthly accounts pack...');
          try {
            const result = await sendDueMonthlyPack();
            logger.info('[CRON] Monthly accounts pack', result ? { month: result.month, held: result.held, to: result.sentTo } : { result: 'not due, or already sent/held' });
          } catch (error: any) {
            logger.error('[CRON] Monthly accounts pack failed', { error: error.message });
          }
        },
        { timezone: 'Asia/Kolkata' }
      )
    );

    // 6. Shipping-cost estimates from Delhivery's rate API, a few per run (rate limit).
    this.jobs.push(
      cron.schedule(config.cron.shippingCostEstimate, async () => {
        try {
          await estimatePendingShippingCosts();
        } catch (error: any) {
          logger.error('[CRON] Shipping cost estimates failed', { error: error.message });
        }
      })
    );

    // 7. Gateway settlement UTRs (PhonePe / Easebuzz), when their API keys are set.
    this.jobs.push(
      cron.schedule(
        config.cron.gatewaySettlementSync,
        async () => {
          try {
            await syncGatewaySettlements();
          } catch (error: any) {
            logger.error('[CRON] Gateway settlement sync failed', { error: error.message });
          }
        },
        { timezone: 'Asia/Kolkata' }
      )
    );

    // 7b. Gmail Settlement Sync (Easebuzz / GoKwik payout emails with attached CSV)
    if (config.gmail.enabled) {
      this.jobs.push(
        cron.schedule(
          config.cron.gmailSettlementSync || '30 12,16,23 * * *',
          async () => {
            logger.info('[CRON] Running automated Gmail settlement sync...');
            try {
              if (gmailSettlementService.isConfigured()) {
                const res = await gmailSettlementService.syncSettlementEmails({ auditMissed: true });
                logger.info('[CRON] Gmail settlement sync finished', {
                  scanned: res.emailsScanned,
                  processed: res.emailsProcessed,
                  imported: res.settlementsImported,
                  threadsExpanded: res.threadsExpanded,
                  siblingsFound: res.siblingMessagesFound,
                  matchedOrders: res.matchedOrdersCount,
                  refundsDebited: res.refundsDebitedCount,
                  errorsCount: res.errors.length,
                });
                if (res.errors.length > 0) {
                  logger.warn('[CRON] Gmail settlement sync reported errors; failed emails left retryable', {
                    errors: res.errors,
                    failedMessages: res.failedMessages,
                  });
                }
                const { syncProviderBillsFromGmail } = await import('../modules/accounts/provider-bill-sync.service');
                const billRes = await syncProviderBillsFromGmail().catch((err: any) => ({ error: err.message }));
                logger.info('[CRON] Provider bills Gmail sync finished', billRes);
              } else {
                logger.debug('[CRON] Gmail settlement sync skipped: credentials not set');
              }
            } catch (error: any) {
              logger.error('[CRON] Gmail settlement sync error', { error: error.message });
            }
          },
          { timezone: 'Asia/Kolkata' }
        )
      );
    }

    // 7c. Support Gmail Sync (read-only contact@youthnic.com -> Support Desk)
    if (config.supportGmail.enabled) {
      this.jobs.push(
        cron.schedule(
          config.cron.supportGmailSync || '*/5 * * * *',
          async () => {
            try {
              if (!(await supportGmailSyncService.hasCredentials())) return;
              const res = await supportGmailSyncService.syncSupportEmails();
              if (res.ingested > 0 || res.errors.length > 0 || res.initialized) {
                logger.info('[CRON] Support Gmail sync finished', res);
              }
            } catch (error: any) {
              logger.error('[CRON] Support Gmail sync error', { error: error.message });
            }
          },
          { timezone: 'Asia/Kolkata' }
        )
      );
    }

    // 8. Return scan sync (reads read-only RETURN_SCAN_DATABASE and updates Return Delivered / auto-refunds)
    this.jobs.push(
      cron.schedule(config.cron.returnScanSync || '*/30 * * * *', async () => {
        logger.info('[CRON] Running warehouse return scan sync...');
        try {
          const res = await returnScanService.syncReturnScans();
          logger.info('[CRON] Return scan sync completed', res);
        } catch (error: any) {
          logger.error('[CRON] Return scan sync failed', { error: error.message });
        }
      })
    );

    // 9. Daily manual COD refund digest to listings@vbexports.co.in (10:00 AM IST)
    this.jobs.push(
      cron.schedule(
        config.cron.codRefundDigest || '0 10 * * *',
        async () => {
          logger.info('[CRON] Running daily manual COD refund digest...');
          try {
            await returnScanService.sendDailyCodManualRefundDigest();
          } catch (error: any) {
            logger.error('[CRON] Daily COD refund digest failed', { error: error.message });
          }
        },
        { timezone: 'Asia/Kolkata' }
      )
    );

    // 10. Velocity direct financial, remittance & ledger charges sync (automated API sync)
    this.jobs.push(
      cron.schedule(
        config.cron.velocityFinancialSync || '15 */2 * * *',
        async () => {
          if (!config.velocity.apiToken || config.velocity.enabled === false) return;
          logger.info('[CRON] Running Velocity financial and remittance auto-sync...');
          try {
            const { velocityFinancialSyncService } = await import(
              '../modules/velocity/velocity-financial-sync.service'
            );
            const res = await velocityFinancialSyncService.syncVelocityFinancials();
            logger.info('[CRON] Velocity financial sync completed', {
              matchedOrders: res.matchedCount,
              remittancesMatched: res.remittancesMatched,
              chargesAudited: res.chargesAudited,
              totalRemittance: res.totalRemittanceAmount,
              totalCharges: res.totalBilledCharges,
            });
          } catch (error: any) {
            logger.error('[CRON] Velocity financial sync failed', { error: error.message });
          }
        },
        { timezone: 'Asia/Kolkata' }
      )
    );

    // 11. VMS packing video sync — map recent completed recordings to orders & cache playback links
    this.jobs.push(
      cron.schedule(
        config.cron.vmsVideoSync || '*/15 * * * *',
        async () => {
          if (!vmsService.isConfigured()) return;
          logger.info('[CRON] Running VMS packing video sync...');
          try {
            const res = await vmsService.syncRecentVideos(100);
            logger.info('[CRON] VMS packing video sync completed', res);
          } catch (error: any) {
            logger.error('[CRON] VMS packing video sync failed', { error: error.message });
          }
        },
        { timezone: 'Asia/Kolkata' }
      )
    );

    logger.info('Scheduler started successfully', {
      orderSync: config.cron.orderSync,
      trackingSync: config.cron.trackingSync,
      retryFailed: config.cron.retryFailed,
      delhiveryDocFetch: config.cron.delhiveryDocFetch || '*/30 * * * *',
      accountsReport: `${config.accounts.reportCron} (IST)`,
      shippingCostEstimate: config.cron.shippingCostEstimate,
      gatewaySettlementSync: `${config.cron.gatewaySettlementSync} (IST)`,
      velocityFinancialSync: `${config.cron.velocityFinancialSync || '15 */2 * * *'} (IST)`,
    });

    // Run a one-time non-blocking reconciliation shortly after boot so any orders in NEW that
    // are paid Prepaid, Confirmed, or COD_CONFIRMED move to Ready to Dispatch without waiting.
    const startupTimer = setTimeout(async () => {
      try {
        const reconciled = await orderService.reconcileOpenNewOrdersFromShopify();
        const tagged = await orderService.backfillDispatchThisTags(250);
        if (reconciled.updated > 0 || tagged.updated > 0) {
          logger.info('[STARTUP] Reconciled open orders and New -> Dispatch promotions', {
            reconciled,
            tagged,
          });
        }
      } catch (error: any) {
        logger.warn('[STARTUP] Initial open-order Dispatch reconciliation error', {
          error: error?.message,
        });
      }
    }, 10_000);
    if (typeof startupTimer.unref === 'function') {
      startupTimer.unref();
    }
  }

  /**
   * Stop all scheduled jobs (for graceful shutdown).
   */
  stop(): void {
    this.jobs.forEach((job) => job.stop());
    this.jobs = [];
    logger.info('Scheduler stopped');
  }
}

export default new Scheduler();
