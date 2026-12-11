/**
 * Live process for #26YOU6825:
 *   NEW → COD confirm (Ready to Dispatch) → Dispatch (AWB) → OMS Guru sync/verify
 *
 * Run: npx tsx scripts/process-26you6825.ts
 * Secrets stay in .env; AWB is masked in logs.
 */
import dotenv from 'dotenv';
dotenv.config();

import prisma from '../src/database/prisma';
import orderService from '../src/modules/orders/order.service';
import shopifyService from '../src/modules/shopify/shopify.service';
import omsGuruSyncService from '../src/modules/omsguru/omsguru-sync.service';
import omsGuruClient from '../src/modules/omsguru/omsguru.client';
import { maskAwb, normalizeOrderName, parseStatusCode, statusLabel } from '../src/modules/omsguru/omsguru.types';
import { recordAccountTrailEvent } from '../src/modules/accounts/account-trail.service';

const ORDER_NAME = '#26YOU6825';

async function loadLocal() {
  return prisma.order.findFirst({
    where: {
      OR: [
        { shopifyOrderName: ORDER_NAME },
        { shopifyOrderName: '26YOU6825' },
        { shopifyOrderName: { contains: '26YOU6825' } },
      ],
    },
    include: { items: true, shipment: true },
  });
}

async function readOmsGuru() {
  if (!omsGuruClient.isConfigured()) return { error: 'OMS Guru not configured' };
  try {
    const details = await omsGuruClient.orderDetails({ orderId: '26YOU6825' });
    if (!details) return { matched: false };
    const items = Array.isArray(details.order_items) ? details.order_items : [];
    const first = items[0] || {};
    return {
      matched: true,
      channel: details.channel,
      warehouse: details.warehouse,
      company: details.company,
      shipping_company: details.shipping_company,
      shipment_tracker_masked: maskAwb(details.shipment_tracker ? String(details.shipment_tracker) : null),
      item_status: first.status || null,
      item_status_code: parseStatusCode((first as any).status_id ?? first.status),
      item_status_label: statusLabel(parseStatusCode((first as any).status_id ?? first.status), first.status ? String(first.status) : null),
      channel_order_id: first.channel_order_id || null,
      channel_sub_order_id: first.channel_sub_order_id || null,
      last_id: details.last_id != null ? String(details.last_id) : null,
    };
  } catch (e: any) {
    return { error: e.message };
  }
}

function snap(order: Awaited<ReturnType<typeof loadLocal>>) {
  if (!order) return null;
  return {
    id: order.id,
    name: order.shopifyOrderName,
    status: order.status,
    tags: order.tags,
    fulfillmentStatus: order.fulfillmentStatus,
    awb: maskAwb(order.shipment?.waybillNumber),
    courier: order.shipment?.courier || null,
    shipmentStatus: order.shipment?.status || null,
    trackingStatus: order.shipment?.trackingStatus || null,
    omsGuruLink: (order.additionalDetails as any)?.omsGuru || null,
  };
}

async function confirmCod(orderId: number) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { shipment: true } });
  if (!order) throw new Error('Order not found');
  if (order.paymentMethod !== 'COD') throw new Error(`Expected COD, got ${order.paymentMethod}`);
  if (!['NEW', 'DISPATCH_PENDING'].includes(order.status)) {
    throw new Error(`Not confirmable in status ${order.status}`);
  }
  if (order.shipment?.waybillNumber) throw new Error('Already has AWB');

  const tagSet = new Set((order.tags || '').split(',').map((t) => t.trim()).filter(Boolean));
  tagSet.add('COD_CONFIRMED');
  tagSet.add('Confirmed');
  const updatedTags = Array.from(tagSet).join(', ');

  try {
    await shopifyService.updateOrderTags(order.shopifyOrderId, Array.from(tagSet));
  } catch (e: any) {
    console.warn('Shopify tag update failed (continuing with DB):', e.message);
  }

  const claimed = await prisma.order.updateMany({
    where: { id: orderId, status: order.status, tags: order.tags },
    data: { tags: updatedTags, status: 'DISPATCH_PENDING' },
  });
  if (claimed.count !== 1) throw new Error('COD confirm race — reload and retry');

  await recordAccountTrailEvent({
    orderId,
    eventType: 'COD_APPROVED',
    externalReference: 'COD_CONFIRMED',
    actorType: 'SYSTEM',
    actor: { name: 'process-26you6825 script', role: 'SYSTEM' },
    source: 'OMS_SCRIPT',
    status: 'COMPLETED',
    note: 'COD confirmed for live OMS Guru verification of #26YOU6825',
  }).catch(() => undefined);

  return true;
}

async function main() {
  console.log('=== #26YOU6825 live process + OMS Guru verify ===\n');

  let order = await loadLocal();
  if (!order) {
    console.error('Order not in local DB. Import from Shopify first.');
    process.exit(1);
  }

  console.log('1) BEFORE local:', JSON.stringify(snap(order), null, 2));
  console.log('1) BEFORE OMS Guru:', JSON.stringify(await readOmsGuru(), null, 2));

  // Import match
  console.log('\n2) OMS Guru import match...');
  const importSync = await omsGuruSyncService.syncOrder(order.id, 'shopify_import');
  console.log(
    '   outcome=',
    importSync.lastOutcome,
    'matched=',
    importSync.matched,
    'observed=',
    importSync.observedStatus,
    'pending=',
    importSync.pendingReason || null
  );

  // COD confirm → Ready to Dispatch
  order = await loadLocal();
  if (order && order.status === 'NEW') {
    console.log('\n3) Confirm COD → Ready to Dispatch...');
    await confirmCod(order.id);
  } else {
    console.log('\n3) Skip COD confirm (status=', order?.status, ')');
  }

  order = await loadLocal();
  console.log('   local after confirm:', JSON.stringify(snap(order), null, 2));

  console.log('\n4) OMS Guru ready_to_dispatch (expect Packed or BLOCKED_WRITE)...');
  const packSync = await omsGuruSyncService.syncOrder(order!.id, 'ready_to_dispatch');
  console.log(
    '   outcome=',
    packSync.lastOutcome,
    'observed=',
    packSync.observedStatus,
    'blocked=',
    packSync.blockedCapabilities || null,
    'err=',
    packSync.lastError || null
  );
  console.log('   OMS Guru after pack attempt:', JSON.stringify(await readOmsGuru(), null, 2));

  // Dispatch if still no AWB
  order = await loadLocal();
  if (order && !order.shipment?.waybillNumber && ['NEW', 'DISPATCH_PENDING'].includes(order.status)) {
    console.log('\n5) Dispatch order (carrier booking)...');
    try {
      const result = await orderService.dispatchOrder(order.id, {
        name: 'process-26you6825 script',
        role: 'SYSTEM',
      });
      console.log('   dispatched awb=', maskAwb(result.waybillNumber), 'courier=', result.courier || 'Delhivery');
    } catch (e: any) {
      console.error('   DISPATCH FAILED:', e.message);
      process.exit(2);
    }
  } else {
    console.log('\n5) Skip dispatch (already has AWB or not dispatchable)');
  }

  // Wait briefly then verify OMS Guru + Shopify fulfillment path
  await new Promise((r) => setTimeout(r, 2500));

  console.log('\n6) OMS Guru dispatch_awb verify...');
  order = await loadLocal();
  const awb = order?.shipment?.waybillNumber || undefined;
  const rtsSync = await omsGuruSyncService.syncOrder(order!.id, 'dispatch_awb', {
    awb,
    courier: order?.shipment?.courier || undefined,
  });
  console.log(
    '   outcome=',
    rtsSync.lastOutcome,
    'observed=',
    rtsSync.observedStatus,
    'tracker=',
    rtsSync.shipmentTracker ? maskAwb(rtsSync.shipmentTracker) : null,
    'shippingCompany=',
    rtsSync.shippingCompany,
    'err=',
    rtsSync.lastError || null
  );

  // Second read-back after possible Shopify channel import lag
  await new Promise((r) => setTimeout(r, 3000));
  const omsAfter = await readOmsGuru();
  order = await loadLocal();

  console.log('\n7) AFTER local:', JSON.stringify(snap(order), null, 2));
  console.log('7) AFTER OMS Guru:', JSON.stringify(omsAfter, null, 2));

  const awbMatch =
    awb &&
    (omsAfter as any).shipment_tracker_masked &&
    maskAwb(awb) === (omsAfter as any).shipment_tracker_masked;

  const summary = {
    order: normalizeOrderName(ORDER_NAME),
    localStatus: order?.status,
    localAwbMasked: maskAwb(awb),
    localCourier: order?.shipment?.courier || null,
    omsMatched: (omsAfter as any).matched === true,
    omsStatus: (omsAfter as any).item_status_label || (omsAfter as any).item_status || null,
    omsAwbMasked: (omsAfter as any).shipment_tracker_masked || null,
    awbMatch: Boolean(awbMatch),
    importOutcome: importSync.lastOutcome,
    packOutcome: packSync.lastOutcome,
    rtsOutcome: rtsSync.lastOutcome,
    writeBlocked: packSync.lastOutcome === 'BLOCKED_WRITE' || rtsSync.lastOutcome === 'BLOCKED_WRITE',
  };
  console.log('\n=== SUMMARY ===');
  console.log(JSON.stringify(summary, null, 2));
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
