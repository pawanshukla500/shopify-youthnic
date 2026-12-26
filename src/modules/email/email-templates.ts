/**
 * 21st.dev Inspired Logistics & Brand Email Templates for Youthnic
 * High-polish, mobile-responsive HTML templates compatible with all major email clients.
 * Official Youthnic Black Logo hosted on Firebase Storage (see config.brand.logoUrl).
 */

import { config } from '../../config';
import { getTrackingUrl, isVelocityCourier } from '../../utils/courier';

function resolveTrackingLink(data: any): { url: string; courierName: string; isVelocity: boolean } {
  const d: Partial<EmailTemplateData> = (data && typeof data === 'object') ? data : {};
  const isVel = isVelocityCourier(d.courier, d.trackingUrl, d.waybillNumber);
  const fallbackUrl = getTrackingUrl(d.courier, d.waybillNumber, d.trackingUrl) ||
    (isVel && d.waybillNumber
      ? `https://www.velocityshipping.in/track/${encodeURIComponent(d.waybillNumber)}`
      : `https://www.delhivery.com/track/package/${encodeURIComponent(d.waybillNumber || '')}`);
  const url = d.trackingUrl || fallbackUrl;
  const courierName = isVel ? 'Velocity' : (d.courier || 'Delhivery');
  return { url, courierName, isVelocity: isVel };
}

export interface EmailTemplateData {
  orderName: string;
  customerName: string;
  recipientEmail?: string;
  waybillNumber?: string;
  courier?: string;
  currentLocation?: string;
  delayReason?: string;
  newEstimatedDelivery?: string;
  originalEstimatedDelivery?: string;
  daysInTransit?: number;
  trackingUrl?: string;
  items?: Array<{
    title: string;
    variantTitle?: string | null;
    quantity: number;
    price: number;
    imageUrl?: string | null;
  }>;
  totalAmount?: number;
  paymentMethod?: string;
  customerAddress?: string;
  customMessage?: string;
  customHtml?: string;
  actionUrl?: string;
  // Specific return & refund fields
  refundId?: string;
  refundRrn?: string;
  refundArn?: string;
  refundSource?: string;
  refundTransactionId?: string;
  refundGatewayStatus?: string;
  refundProcessedAt?: string;
  refundContext?: 'RETURN' | 'RTO' | 'ORDER' | 'MANUAL_COD';
  returnWaybill?: string;
  refundAmount?: number;
  settlementGateway?: string;
  settlementTimeline?: string;
  returnReason?: string;
  qcStatus?: string;
  qcRemark?: string;
  ticketId?: number;
  ticketCategory?: string;
  ticketUrgency?: string;
  badgeText?: string;
}

export function escapeEmailHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatInrAmount(amount: number): string {
  const n = Number.isFinite(amount) ? amount : 0;
  return n.toLocaleString('en-IN', {
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

function resolveRefundCreditTimeline(source: string): string {
  const low = source.toLowerCase();
  if (low.includes('upi')) return 'UPI: Instant to 2 hours (reflects in linked bank statement)';
  if (low.includes('card') || low.includes('visa') || low.includes('mastercard') || low.includes('rupay')) {
    return 'Cards: 2–5 business days depending on your issuing bank';
  }
  if (low.includes('bank transfer') || low.includes('imps') || low.includes('neft')) {
    return 'IMPS: Instant · NEFT: Within 2–24 business hours';
  }
  return 'UPI: Instant to 2 hrs · Cards/NetBanking: 2–5 business days';
}

const BRAND_NAME = 'Youthnic';
const BRAND_TAGLINE = config.brand.tagline;
const SUPPORT_PHONE = '+91 79849 84563';
const CONTACT_EMAIL = 'support@youthnic.com';
const RETURN_EMAIL = 'returns@youthnic.com';
const REFUND_EMAIL = 'refunds@youthnic.com';
const DELIVERY_EMAIL = 'delivery@youthnic.com';

// Public HTTPS URL to the Youthnic wordmark logo hosted on Firebase Storage.
// Many email clients (Outlook desktop, older Outlook for Mac) silently refuse to
// render base64 inline images, so the logo MUST live on a public URL.
const YOUTHNIC_LOGO_BLACK_URL = config.brand.logoUrl;
// For dark-mode clients (Apple Mail, iOS Mail) we apply CSS filter on the same
// hosted PNG. This avoids shipping a second PNG asset.
const DARK_LOGO_FILTER = 'filter: invert(1) hue-rotate(180deg) saturate(0.6) brightness(1.05);';



interface BaseLayoutOptions {
  badgeText?: string;
  badgeBg?: string;
  badgeColor?: string;
  badgeBorder?: string;
}

function baseEmailLayout(content: string, preheader: string = '', options: BaseLayoutOptions = {}): string {
  const badgeText = options.badgeText || 'Official Logistics Update';
  const badgeBg = options.badgeBg || '#f8fafc';
  const badgeColor = options.badgeColor || '#334155';
  const badgeBorder = options.badgeBorder || '#e2e8f0';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <title>${BRAND_NAME} Logistics Notification</title>
  <!--[if mso]>
  <style type="text/css">
    body, table, td { font-family: Arial, sans-serif !important; }
  </style>
  <![endif]-->
  <style>
    :root {
      color-scheme: light dark;
      supported-color-schemes: light dark;
    }
    @media only screen and (max-width: 600px) {
      .container { width: 100% !important; padding: 12px !important; }
      .mobile-stack { display: block !important; width: 100% !important; }
      .mobile-center { text-align: center !important; }
      .hero-title { font-size: 20px !important; }
      .brand-header-td { padding: 18px 20px !important; }
      .body-td { padding: 20px 18px !important; }
    }
    @media (prefers-color-scheme: dark) {
      .light-logo { display: none !important; }
      .dark-logo-wrap { display: block !important; }
      .brand-header-td { background-color: #0f172a !important; border-bottom: 1px solid #1e293b !important; }
      .container { background-color: #0f172a !important; border-color: #334155 !important; }
      .brand-tagline { color: #94a3b8 !important; }
      .footer-td { background-color: #1e293b !important; border-top: 1px solid #334155 !important; }
    }
  </style>
</head>
<body style="margin: 0; padding: 0; background-color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; -webkit-font-smoothing: antialiased; color: #1e293b;">
  <span style="display: none !important; visibility: hidden; mso-hide: all; font-size: 1px; line-height: 1px; max-height: 0; max-width: 0; opacity: 0; overflow: hidden;">
    ${preheader}
  </span>
  
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f8fafc; padding: 28px 0;">
    <tr>
      <td align="center">
        <!-- Main Card (21st.dev Modern Container) -->
        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="620" class="container" style="max-width: 620px; width: 100%; background-color: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 25px rgba(0, 0, 0, 0.05);">
          
          <!-- Brand Header Card with Full Youthnic Logo & Sender Desk Pill (Auto-adjusting responsive wordmark) -->
          <tr>
            <td class="brand-header-td" style="background-color: #ffffff; padding: 22px 32px; border-bottom: 1px solid #f1f5f9; text-align: left;">
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
                <tr>
                  <td valign="middle">
                    <div style="line-height: 1;">
                      <!-- Light Mode: Youthnic wordmark logo. Hosted URL so it
                           renders in Outlook desktop / Mac (base64 inline
                           images are silently dropped by many email clients). -->
                      <img class="light-logo" src="${YOUTHNIC_LOGO_BLACK_URL}" alt="Youthnic" width="210" height="42" style="max-width: 210px; width: 100%; height: auto; display: block; border: 0; outline: none; text-decoration: none;" />
                      <!-- Dark Mode: same hosted URL but apply CSS filter so it
                           inverts to white on dark backgrounds. We ship one
                           asset and filter it instead of maintaining two. -->
                      <!--[if !mso]><!-->
                      <div class="dark-logo-wrap" style="display: none; mso-hide: all;">
                        <img class="dark-logo" src="${YOUTHNIC_LOGO_BLACK_URL}" alt="Youthnic" width="210" height="42" style="max-width: 210px; width: 100%; height: auto; display: block; border: 0; outline: none; text-decoration: none; ${DARK_LOGO_FILTER}" />
                      </div>
                      <!--<![endif]-->
                      <div class="brand-tagline" style="font-size: 11px; color: #64748b; margin-top: 6px; letter-spacing: 0.3px; font-weight: 500;">
                        ${BRAND_TAGLINE}
                      </div>
                    </div>
                  </td>
                  <td align="right" valign="top">
                    <!-- Right-aligned sender desk pill badge (lowercase, small) -->
                    <span style="display: inline-block; padding: 4px 10px; background-color: ${badgeBg}; border: 1px solid ${badgeBorder}; border-radius: 6px; font-size: 10.5px; font-weight: 500; color: ${badgeColor}; letter-spacing: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; mso-line-height-rule: exactly; line-height: 14px;">
                      ${badgeText}
                    </span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Dynamic Body Content -->
          <tr>
            <td class="body-td" style="padding: 32px;">
              ${content}
            </td>
          </tr>

          <!-- 21st.dev Support & Fulfillment Center Footer -->
          <tr>
            <td style="background-color: #f8fafc; padding: 24px 32px; border-top: 1px solid #e2e8f0; font-size: 12px; color: #64748b; line-height: 1.6;">
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
                <tr>
                  <td>
                    <div style="font-size: 13px; font-weight: 800; color: #0f172a; margin-bottom: 6px;">Youthnic Customer Care & Logistics Center</div>
                    <div style="font-size: 12px; color: #475569; margin-bottom: 6px; line-height: 1.7;">
                      • Official Website: <a href="https://youthnic.com" style="color: #2563eb; text-decoration: none; font-weight: 600;">youthnic.com</a><br>
                      • General Support: <a href="mailto:${CONTACT_EMAIL}" style="color: #2563eb; text-decoration: none; font-weight: 600;">${CONTACT_EMAIL}</a><br>
                      • Returns Desk: <a href="mailto:${RETURN_EMAIL}" style="color: #7c3aed; text-decoration: none; font-weight: 600;">${RETURN_EMAIL}</a><br>
                      • Refunds Desk: <a href="mailto:${REFUND_EMAIL}" style="color: #059669; text-decoration: none; font-weight: 600;">${REFUND_EMAIL}</a><br>
                      • Dispatch Desk: <a href="mailto:${DELIVERY_EMAIL}" style="color: #d97706; text-decoration: none; font-weight: 600;">${DELIVERY_EMAIL}</a><br>
                      • WhatsApp Helpline: <a href="https://wa.me/917984984563" style="color: #059669; text-decoration: none; font-weight: 700;">${SUPPORT_PHONE}</a> (Mon-Sat, 10 AM - 7 PM IST)
                    </div>
                    <div style="margin-top: 8px; font-size: 11px; color: #94a3b8; border-top: 1px dashed #e2e8f0; padding-top: 8px;">
                      Surat Fulfillment Center: 7004, Hi-tech Textile Centre, Anjana Farm, Near Raghukul Market, Surat, Gujarat 395002
                    </div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

        </table>
        
        <!-- Legal & Signature Remark Note -->
        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="620" class="container" style="max-width: 620px; width: 100%; margin-top: 16px;">
          <tr>
            <td align="center" style="font-size: 11px; color: #94a3b8; line-height: 1.5;">
              You received this official notification regarding your order on <a href="https://youthnic.com" style="color: #64748b; text-decoration: underline;">youthnic.com</a>.<br>
              © ${new Date().getFullYear()} <a href="https://youthnic.com" style="color: #64748b; text-decoration: none; font-weight: 600;">youthnic.com</a> · All rights reserved. Surat Fulfillment Center, Gujarat, India.
            </td>
          </tr>
        </table>

      </td>
    </tr>
  </table>
</body>
</html>`;
}

/**
 * 1. IN-TRANSIT DELAY EMAIL TEMPLATE (From: delivery@youthnic.com)
 * Sent when a dispatched order is delayed in transit or has crossed expected delivery date.
 */
export function renderTransitDelayEmail(data: EmailTemplateData): { subject: string; html: string } {
  const { url: trackingUrl, isVelocity } = resolveTrackingLink(data);
  const courierLabel = isVelocity ? 'Velocity' : 'Delhivery';
  const courierFull = isVelocity ? 'Velocity Shipping Network' : 'Delhivery Express';
  const subject = `Logistics Notice: Delivery Delay Update for Order ${data.orderName}`;
  const preheader = `Your Youthnic package ${data.orderName} is in safe transit with ${courierFull}. Here is your revised expected delivery.`;

  const content = `
    <!-- Amber Alert Notice matching media_1790339742746.png -->
    <div style="background-color: #fefce8; border: 1.5px solid #fef08a; border-radius: 10px; padding: 14px 18px; margin-bottom: 22px;">
      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
        <tr>
          <td width="28" valign="top" style="font-size: 20px; line-height: 1.2;">⚠️</td>
          <td style="padding-left: 8px;">
            <div style="font-size: 14.5px; font-weight: 800; color: #92400e; line-height: 1.3;">Logistics Routing Notice: In-Transit Delivery Delay</div>
            <div style="font-size: 12px; color: #92400e; margin-top: 3px; line-height: 1.45;">
              Package in safe transit with ${courierFull} but delayed due to hub rescheduling.
            </div>
          </td>
        </tr>
      </table>
    </div>

    <!-- Salutation & Dispatch Notice matching media_1790339742746.png -->
    <p style="margin: 0 0 12px 0; font-size: 15px; font-weight: 700; color: #111827;">
      Dear ${data.customerName || 'Valued Customer'},
    </p>
    <p style="margin: 0 0 20px 0; font-size: 13.5px; line-height: 1.6; color: #374151;">
      Your order <strong>${data.orderName}</strong> is actively monitored. Our Surat dispatch team has escalated routing with ${courierLabel}.
    </p>

    <!-- Telemetry Details Box matching media_1790339742746.png -->
    <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 16px 20px; margin-bottom: 24px;">
      ${data.waybillNumber ? `
      <div style="margin-bottom: 8px; font-size: 13px; color: #1e293b;">
        <strong>AWB:</strong> <span style="font-family: 'JetBrains Mono', 'SF Mono', Menlo, Consolas, monospace; font-size: 12.5px;">${data.waybillNumber}</span>
      </div>` : ''}
      <div style="margin-bottom: 8px; font-size: 13px; color: #1e293b;">
        <strong>Current Hub:</strong> <span>${data.currentLocation || `${courierLabel} transit hub`}</span>
      </div>
      <div style="font-size: 13px; color: #1e293b;">
        <strong>Revised Expected Delivery:</strong> <span>${data.newEstimatedDelivery || 'We will confirm a revised date shortly'}</span>
      </div>
    </div>

    <!-- Centered Blue CTA Button matching media_1790339742746.png -->
    <div style="text-align: center; margin: 24px 0 8px 0;">
      <a href="${trackingUrl}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background-color: #2563eb; color: #ffffff; font-size: 13.5px; font-weight: 700; text-decoration: none; padding: 12px 28px; border-radius: 8px; box-shadow: 0 2px 6px rgba(37, 99, 235, 0.25); font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;">
        Track on ${courierLabel} →
      </a>
      <div style="font-size: 11px; color: #64748b; margin-top: 8px;">
        Live tracking powered by ${courierFull}
      </div>
    </div>

    ${renderItemsSummary(data.items, data.totalAmount)}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'delivery@youthnic.com',
      badgeBg: '#f1f5f9',
      badgeColor: '#475569',
      badgeBorder: '#e2e8f0',
    }),
  };
}

/**
 * 2. RETURN INITIATED EMAIL TEMPLATE (From: returns@youthnic.com)
 * Sent ONLY when a return is created by our side.
 */
export function renderReturnInitiatedEmail(data: EmailTemplateData): { subject: string; html: string } {
  const { isVelocity } = resolveTrackingLink(data);
  const reverseCourier = data.courier || (isVelocity ? 'Velocity Reverse' : 'Delhivery Surface Reverse');
  const reverseBrand = isVelocity ? 'Velocity' : 'Delhivery';
  const subject = `Return Pickup Scheduled for Order ${data.orderName} · Youthnic`;
  const preheader = `Your return request for order ${data.orderName} has been approved. Reverse pickup is scheduled with ${reverseBrand}.`;

  const content = `
    <!-- Purple Header Banner -->
    <div style="background-color: #f5f3ff; border: 1px solid #ddd6fe; border-radius: 12px; padding: 16px 20px; margin-bottom: 24px;">
      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
        <tr>
          <td width="36" valign="middle" style="font-size: 24px;">🔄</td>
          <td>
            <div style="font-size: 14px; font-weight: 800; color: #5b21b6;">Return Approved & Reverse Pickup Scheduled</div>
            <div style="font-size: 12px; color: #7c3aed; margin-top: 2px;">
              ${reverseCourier} logistics pickup is booked for your doorstep.
            </div>
          </td>
        </tr>
      </table>
    </div>

    <!-- Salutation -->
    <h2 class="hero-title" style="margin: 0 0 12px 0; font-size: 22px; font-weight: 800; color: #0f172a; line-height: 1.3;">
      Dear ${data.customerName || 'Valued Customer'},
    </h2>
    <p style="margin: 0 0 20px 0; font-size: 14px; line-height: 1.6; color: #475569;">
      We have approved and initiated your return request for order <strong>${data.orderName}</strong>. Our reverse logistics partner <strong>${reverseCourier}</strong> has been scheduled to collect the return parcel from your address within <strong>24-48 business hours</strong>.
    </p>

    <!-- Return Details Card -->
    <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 14px; padding: 22px; margin-bottom: 24px; box-shadow: 0 1px 3px rgba(0,0,0,0.02);">
      <div style="font-size: 11.5px; font-weight: 800; color: #64748b; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 14px;">
        Reverse Logistics Details
      </div>
      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="font-size: 13px;">
        <tr>
          <td style="color: #64748b; padding-bottom: 12px;">Return Waybill (AWB):</td>
          <td align="right" style="font-weight: 700; color: #0f172a; padding-bottom: 12px;">
            <code style="background: #e2e8f0; padding: 3px 8px; border-radius: 5px; font-size: 12.5px; font-family: monospace;">${data.waybillNumber || 'Will be assigned at pickup'}</code>
          </td>
        </tr>
        <tr>
          <td style="color: #64748b; padding-bottom: 12px;">Courier Partner:</td>
          <td align="right" style="font-weight: 700; color: #7c3aed; padding-bottom: 12px;">
            ${reverseCourier}
          </td>
        </tr>
        <tr>
          <td style="color: #64748b; padding-bottom: 12px;">Reason for Return:</td>
          <td align="right" style="font-weight: 600; color: #334155; padding-bottom: 12px;">
            ${data.returnReason || 'Customer Exchange / Return Request'}
          </td>
        </tr>
        <tr style="border-top: 1px dashed #cbd5e1;">
          <td style="color: #0f172a; font-weight: 750; padding-top: 12px;">Pickup Address:</td>
          <td align="right" style="font-weight: 600; color: #334155; padding-top: 12px; font-size: 12.5px; line-height: 1.4;">
            ${data.customerAddress || 'Your registered delivery address'}
          </td>
        </tr>
      </table>
    </div>

    <!-- 21st.dev Style Reverse Pickup Guidelines Checklist -->
    <div style="background: #faf5ff; border: 1px solid #e9d5ff; border-radius: 12px; padding: 18px 20px; margin-bottom: 24px;">
      <div style="font-size: 13px; font-weight: 800; color: #6b21a8; margin-bottom: 10px;">
        Reverse Pickup Checklist for Handover:
      </div>
      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="font-size: 12.5px; color: #4c1d95; line-height: 1.6;">
        <tr>
          <td width="24" valign="top" style="font-weight: 700;">1.</td>
          <td style="padding-bottom: 8px;"><strong>Original Packing:</strong> Keep the garment folded neatly in its original polybag with all brand tags and labels intact.</td>
        </tr>
        <tr>
          <td width="24" valign="top" style="font-weight: 700;">2.</td>
          <td style="padding-bottom: 8px;"><strong>Executive Verification:</strong> The ${reverseBrand} pickup executive will verify the item and handover a physical or digital receipt.</td>
        </tr>
        <tr>
          <td width="24" valign="top" style="font-weight: 700;">3.</td>
          <td style="padding-bottom: 8px;"><strong>Direct Refund:</strong> Once the parcel reaches our Surat warehouse and clears inspection, your 100% refund is initiated immediately via <strong>refunds@youthnic.com</strong>.</td>
        </tr>
      </table>
    </div>

    ${
      data.trackingUrl
        ? `
    <div style="text-align: center; margin-bottom: 28px;">
      <a href="${data.trackingUrl}" target="_blank" style="display: inline-block; background-color: #7c3aed; color: #ffffff; font-size: 14px; font-weight: 750; text-decoration: none; padding: 14px 30px; border-radius: 8px; box-shadow: 0 4px 14px rgba(124, 58, 237, 0.25);">
        Track Reverse Pickup Progress →
      </a>
    </div>
    `
        : ''
    }

    ${renderItemsSummary(data.items, data.totalAmount)}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'returns@youthnic.com',
      badgeBg: '#f5f3ff',
      badgeColor: '#6d28d9',
      badgeBorder: '#ddd6fe',
    }),
  };
}

/**
 * 3. RETURN REFUND EMAIL TEMPLATE (From: refunds@youthnic.com)
 * Sent when a return, RTO, order, or manual COD refund is processed.
 * Highlights exact Refund RRN, Gateway Refund ARN, Shopify Refund ID, and Refund Source.
 */
export function renderReturnRefundEmail(data: EmailTemplateData): { subject: string; html: string } {
  const numericAmount = data.refundAmount ?? data.totalAmount ?? 0;
  const refundFormatted = formatInrAmount(numericAmount);
  const safeOrderName = escapeEmailHtml(data.orderName);
  const safeCustomerName = escapeEmailHtml(data.customerName || 'Valued Customer');
  const safeRefundId = data.refundId ? escapeEmailHtml(data.refundId) : '';
  const safeRrn = data.refundRrn ? escapeEmailHtml(data.refundRrn) : '';
  const safeArn = data.refundArn ? escapeEmailHtml(data.refundArn) : '';
  const resolvedSource =
    data.refundSource ||
    data.settlementGateway ||
    (data.paymentMethod && !/^(cod|cash)/i.test(data.paymentMethod) ? `Original Payment Method (${data.paymentMethod})` : 'Original Payment Method');
  const safeSource = escapeEmailHtml(resolvedSource);
  const safeWaybill = escapeEmailHtml(data.returnWaybill || data.waybillNumber || '');
  const context = data.refundContext || 'RETURN';
  const isManualCod = context === 'MANUAL_COD' || data.refundGatewayStatus === 'MANUAL_RECORDED';
  const hasBankRef = Boolean(safeRrn || safeArn);
  const isCredited =
    hasBankRef ||
    ['CREDITED', 'SETTLED', 'MANUAL_RECORDED'].includes(String(data.refundGatewayStatus || '').toUpperCase());

  const dateDisplay = data.refundProcessedAt && !Number.isNaN(Date.parse(data.refundProcessedAt))
    ? new Date(data.refundProcessedAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' })
    : new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });

  const subject = safeRrn
    ? `Refund Processed: ₹${refundFormatted} (RRN ${data.refundRrn}) · Order ${data.orderName} · Youthnic`
    : `Refund Processed: ₹${refundFormatted} for Order ${data.orderName} · Youthnic`;

  const primaryRefLabel = safeRrn
    ? `Refund RRN: ${safeRrn}`
    : safeArn
      ? `Refund ARN: ${safeArn}`
      : safeRefundId
        ? `Refund ID: ${safeRefundId}`
        : `Order ${safeOrderName}`;
  const preheader = `Your refund of ₹${refundFormatted} for order ${safeOrderName} has been processed to ${safeSource}. ${primaryRefLabel}.`;

  const bannerTitle = isCredited
    ? isManualCod
      ? 'COD Refund Transferred & Confirmed'
      : 'Refund Processed & Reference Confirmed'
    : 'Refund Initiated & Sent to Payment Gateway';

  const bannerSub =
    context === 'RTO'
      ? 'Undelivered parcel arrived back at our Surat hub. Funds have been released to your payment source.'
      : context === 'MANUAL_COD'
        ? 'Your manual COD refund has been remitted directly to your bank / UPI account.'
        : context === 'ORDER'
          ? 'Your refund has been processed and routed directly to your original payment source.'
          : 'Returned item passed quality inspection at our Surat hub. Funds have been released to your payment source.';

  const introParagraph =
    context === 'RTO'
      ? `Your undelivered package for order <strong>${safeOrderName}</strong> has safely returned to our Surat fulfillment center. We have processed a refund of <strong>₹${refundFormatted}</strong> back to <strong>${safeSource}</strong>.`
      : context === 'MANUAL_COD'
        ? `We have transferred your refund of <strong>₹${refundFormatted}</strong> for order <strong>${safeOrderName}</strong> via <strong>${safeSource}</strong>. Please find your official transaction reference below.`
        : context === 'ORDER'
          ? `We have processed a refund of <strong>₹${refundFormatted}</strong> for order <strong>${safeOrderName}</strong> back to <strong>${safeSource}</strong>. Please find your official refund details below.`
          : `Great news! Your returned package for order <strong>${safeOrderName}</strong> has arrived safely at our Surat fulfillment center and cleared quality inspection. We have processed your refund of <strong>₹${refundFormatted}</strong> to <strong>${safeSource}</strong>.`;

  const statusText = isManualCod
    ? 'Transferred Directly'
    : isCredited
      ? 'Credited / Confirmed by Gateway'
      : 'Initiated (Bank RRN Generating)';

  const quoteParts: string[] = [];
  if (safeRrn) quoteParts.push(`<strong>${isManualCod ? 'Bank UTR / RRN' : 'Refund RRN'}: ${safeRrn}</strong>`);
  if (safeArn) quoteParts.push(`<strong>Refund ARN: ${safeArn}</strong>`);
  if (safeRefundId) quoteParts.push(`<strong>Refund ID: ${safeRefundId}</strong>`);
  const quoteSummary = quoteParts.length > 0 ? quoteParts.join(' · ') : `<strong>Order ${safeOrderName}</strong>`;

  const content = `
    <!-- Emerald Success Banner -->
    <div style="background-color: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 12px; padding: 16px 20px; margin-bottom: 24px;">
      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
        <tr>
          <td width="38" valign="middle" style="font-size: 24px;">✓</td>
          <td>
            <div style="font-size: 14.5px; font-weight: 800; color: #065f46;">${bannerTitle}</div>
            <div style="font-size: 12px; color: #047857; margin-top: 2px;">
              ${bannerSub}
            </div>
          </td>
        </tr>
      </table>
    </div>

    <!-- Salutation -->
    <h2 class="hero-title" style="margin: 0 0 12px 0; font-size: 22px; font-weight: 800; color: #0f172a; line-height: 1.3;">
      Dear ${safeCustomerName},
    </h2>
    <p style="margin: 0 0 20px 0; font-size: 14px; line-height: 1.6; color: #475569;">
      ${introParagraph}
    </p>

    ${
      safeRrn || safeArn
        ? `
    <!-- Highlighted Bank Tracking Reference Box -->
    <div style="background-color: #f0fdf4; border: 1.5px solid #34d399; border-radius: 12px; padding: 16px 20px; margin-bottom: 20px;">
      <div style="font-size: 11px; font-weight: 800; color: #047857; text-transform: uppercase; letter-spacing: 0.6px; margin-bottom: 8px;">
        Bank / Gateway Tracking Reference
      </div>
      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
        ${
          safeRrn
            ? `
        <tr>
          <td style="font-size: 12.5px; color: #065f46; font-weight: 600; padding-bottom: ${safeArn ? '8px' : '0'};">
            ${isManualCod ? 'Bank UTR / UPI RRN' : 'Bank / UPI Refund RRN'}
          </td>
          <td align="right" style="padding-bottom: ${safeArn ? '8px' : '0'};">
            <code style="background: #ffffff; border: 1px solid #6ee7b7; padding: 5px 12px; border-radius: 6px; font-weight: 800; color: #065f46; font-size: 14px; letter-spacing: 0.4px; font-family: 'JetBrains Mono', Menlo, Consolas, monospace;">
              ${safeRrn}
            </code>
          </td>
        </tr>`
            : ''
        }
        ${
          safeArn
            ? `
        <tr>
          <td style="font-size: 12.5px; color: #065f46; font-weight: 600;">
            Gateway Refund ARN / Ref ID
          </td>
          <td align="right">
            <code style="background: #ffffff; border: 1px solid #a7f3d0; padding: 4px 10px; border-radius: 6px; font-weight: 700; color: #0f172a; font-size: 13px; letter-spacing: 0.3px; font-family: 'JetBrains Mono', Menlo, Consolas, monospace;">
              ${safeArn}
            </code>
          </td>
        </tr>`
            : ''
        }
      </table>
    </div>`
        : ''
    }

    <!-- Official Settlement Receipt Card -->
    <div style="background-color: #ffffff; border: 2px solid #a7f3d0; border-radius: 14px; padding: 22px; margin-bottom: 24px; box-shadow: 0 4px 15px rgba(5, 150, 105, 0.06);">
      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="border-bottom: 1px dashed #cbd5e1; margin-bottom: 16px;">
        <tr>
          <td style="font-size: 12px; font-weight: 800; color: #059669; text-transform: uppercase; letter-spacing: 0.5px; padding-bottom: 12px;">
            Official Refund Receipt
          </td>
          <td align="right" style="font-size: 12px; color: #64748b; padding-bottom: 12px;">
            ${dateDisplay}
          </td>
        </tr>
      </table>

      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="font-size: 13px;">
        <tr>
          <td style="color: #64748b; padding-bottom: 12px;">Refunded Amount:</td>
          <td align="right" style="font-weight: 900; color: #059669; font-size: 18px; padding-bottom: 12px;">
            ₹${refundFormatted}
          </td>
        </tr>
        <tr>
          <td style="color: #64748b; padding-bottom: 12px;">Refund Source / Credited To:</td>
          <td align="right" style="font-weight: 700; color: #1d4ed8; padding-bottom: 12px;">
            ${safeSource}
          </td>
        </tr>
        <tr>
          <td style="color: #64748b; padding-bottom: 12px;">Refund Status:</td>
          <td align="right" style="font-weight: 700; color: #065f46; padding-bottom: 12px;">
            ${statusText}
          </td>
        </tr>
        ${
          safeRrn
            ? `
        <tr>
          <td style="color: #64748b; padding-bottom: 12px;">${isManualCod ? 'Bank UTR / RRN:' : 'Refund RRN (Bank / UPI):'}</td>
          <td align="right" style="padding-bottom: 12px;">
            <code style="background: #ecfdf5; border: 1px solid #a7f3d0; padding: 3px 9px; border-radius: 6px; font-weight: 800; color: #065f46; font-size: 13px; font-family: 'JetBrains Mono', Menlo, Consolas, monospace;">
              ${safeRrn}
            </code>
          </td>
        </tr>`
            : !isManualCod
              ? `
        <tr>
          <td style="color: #64748b; padding-bottom: 12px;">Refund RRN (Bank / UPI):</td>
          <td align="right" style="font-size: 12px; color: #b45309; font-weight: 600; padding-bottom: 12px;">
            Generating via bank network (emailed once confirmed)
          </td>
        </tr>`
              : ''
        }
        ${
          safeArn
            ? `
        <tr>
          <td style="color: #64748b; padding-bottom: 12px;">Gateway Refund ARN:</td>
          <td align="right" style="padding-bottom: 12px;">
            <code style="background: #f1f5f9; border: 1px solid #cbd5e1; padding: 3px 9px; border-radius: 6px; font-weight: 700; color: #0f172a; font-size: 12.5px; font-family: 'JetBrains Mono', Menlo, Consolas, monospace;">
              ${safeArn}
            </code>
          </td>
        </tr>`
            : ''
        }
        ${
          safeRefundId
            ? `
        <tr>
          <td style="color: #64748b; padding-bottom: 12px;">Shopify Refund ID:</td>
          <td align="right" style="padding-bottom: 12px;">
            <code style="background: #f8fafc; border: 1px solid #e2e8f0; padding: 3px 9px; border-radius: 6px; font-weight: 700; color: #334155; font-size: 12.5px; font-family: 'JetBrains Mono', Menlo, Consolas, monospace;">
              ${safeRefundId}
            </code>
          </td>
        </tr>`
            : ''
        }
        ${
          safeWaybill
            ? `
        <tr>
          <td style="color: #64748b; padding-bottom: 12px;">Return Waybill (AWB):</td>
          <td align="right" style="font-weight: 600; color: #334155; font-family: 'JetBrains Mono', Menlo, Consolas, monospace; font-size: 12.5px; padding-bottom: 12px;">
            ${safeWaybill}
          </td>
        </tr>`
            : ''
        }
        ${
          context === 'RETURN'
            ? `
        <tr>
          <td style="color: #64748b; padding-bottom: 12px;">Quality Control (QC):</td>
          <td align="right" style="font-weight: 700; color: #065f46; padding-bottom: 12px;">
            ${data.qcStatus === 'PARTIAL' ? 'Approved (Partial Return)' : 'Passed & Approved'}
          </td>
        </tr>`
            : ''
        }
        <tr style="border-top: 1px dashed #cbd5e1;">
          <td style="color: #0f172a; font-weight: 750; padding-top: 12px;">Credit Timeline:</td>
          <td align="right" style="font-weight: 700; color: #047857; padding-top: 12px; font-size: 12.5px;">
            ${escapeEmailHtml(data.settlementTimeline || resolveRefundCreditTimeline(resolvedSource))}
          </td>
        </tr>
      </table>
    </div>

    <!-- Assurance Callout -->
    <div style="background: #f0fdf4; border-left: 4px solid #059669; border-radius: 6px; padding: 14px 18px; margin-bottom: 24px; font-size: 12.5px; color: #166534; line-height: 1.6;">
      <strong>How to track your refund:</strong> You can trace this credit directly in your UPI / bank app using ${quoteSummary}. If you do not see the credit within the expected window, reply to this email or contact us at <strong>${CONTACT_EMAIL}</strong> / WhatsApp <strong>${SUPPORT_PHONE}</strong>.
    </div>

    <p style="margin: 0 0 20px 0; font-size: 13.5px; color: #64748b; line-height: 1.6;">
      We truly appreciate your patronage and hope to welcome you back soon on Youthnic!
    </p>

    ${renderItemsSummary(data.items, numericAmount)}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'refunds@youthnic.com',
      badgeBg: '#ecfdf5',
      badgeColor: '#059669',
      badgeBorder: '#a7f3d0',
    }),
  };
}

/**
 * 3b. REFUND RRN / CREDIT CONFIRMATION EMAIL TEMPLATE (From: refunds@youthnic.com)
 * Sent automatically when the payment gateway / bank confirms the Bank Refund RRN
 * or Acquirer Refund ARN after a refund was initially initiated.
 */
export function renderRefundRrnUpdateEmail(data: EmailTemplateData): { subject: string; html: string } {
  const numericAmount = data.refundAmount ?? data.totalAmount ?? 0;
  const refundFormatted = formatInrAmount(numericAmount);
  const safeOrderName = escapeEmailHtml(data.orderName);
  const safeCustomerName = escapeEmailHtml(data.customerName || 'Valued Customer');
  const safeRrn = data.refundRrn ? escapeEmailHtml(data.refundRrn) : '';
  const safeArn = data.refundArn ? escapeEmailHtml(data.refundArn) : '';
  const safeRefundId = data.refundId ? escapeEmailHtml(data.refundId) : '';
  const resolvedSource = data.refundSource || data.settlementGateway || 'Original Payment Method';
  const safeSource = escapeEmailHtml(resolvedSource);

  const subject = safeRrn
    ? `Refund Credited · Bank RRN ${data.refundRrn} for Order ${data.orderName} · Youthnic`
    : safeArn
      ? `Refund Credited · Ref ${data.refundArn} for Order ${data.orderName} · Youthnic`
      : `Refund Credit Confirmed for Order ${data.orderName} · Youthnic`;

  const preheader = `Bank confirmation received for your ₹${refundFormatted} refund on order ${safeOrderName} to ${safeSource}.${safeRrn ? ` Refund RRN: ${safeRrn}.` : ''}${safeArn ? ` Refund ARN: ${safeArn}.` : ''}`;

  const dateDisplay = data.refundProcessedAt && !Number.isNaN(Date.parse(data.refundProcessedAt))
    ? new Date(data.refundProcessedAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' })
    : new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });

  const content = `
    <!-- Confirmed Bank Reference Banner -->
    <div style="background-color: #ecfdf5; border: 1px solid #6ee7b7; border-radius: 12px; padding: 16px 20px; margin-bottom: 24px;">
      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
        <tr>
          <td width="38" valign="middle" style="font-size: 24px;">✓</td>
          <td>
            <div style="font-size: 14.5px; font-weight: 800; color: #065f46;">Refund Credited · Bank Reference Confirmed</div>
            <div style="font-size: 12px; color: #047857; margin-top: 2px;">
              Your payment gateway has confirmed credit to ${safeSource}.
            </div>
          </td>
        </tr>
      </table>
    </div>

    <h2 class="hero-title" style="margin: 0 0 12px 0; font-size: 22px; font-weight: 800; color: #0f172a; line-height: 1.3;">
      Dear ${safeCustomerName},
    </h2>
    <p style="margin: 0 0 20px 0; font-size: 14px; line-height: 1.6; color: #475569;">
      Your refund of <strong>₹${refundFormatted}</strong> for order <strong>${safeOrderName}</strong> has been confirmed as credited to <strong>${safeSource}</strong>. Here are your official bank tracking reference numbers for your records.
    </p>

    <!-- Primary RRN / ARN Highlight Box -->
    <div style="background-color: #f0fdf4; border: 2px solid #10b981; border-radius: 14px; padding: 20px; margin-bottom: 24px;">
      <div style="font-size: 11px; font-weight: 800; color: #047857; text-transform: uppercase; letter-spacing: 0.6px; margin-bottom: 12px;">
        Official Bank Credit Reference
      </div>
      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="font-size: 13px;">
        ${
          safeRrn
            ? `
        <tr>
          <td style="color: #065f46; font-weight: 700; padding-bottom: 10px;">Bank / UPI Refund RRN:</td>
          <td align="right" style="padding-bottom: 10px;">
            <code style="background: #ffffff; border: 1.5px solid #34d399; padding: 5px 12px; border-radius: 6px; font-weight: 800; color: #065f46; font-size: 15px; letter-spacing: 0.4px; font-family: 'JetBrains Mono', Menlo, Consolas, monospace;">
              ${safeRrn}
            </code>
          </td>
        </tr>`
            : ''
        }
        ${
          safeArn
            ? `
        <tr>
          <td style="color: #065f46; font-weight: 600; padding-bottom: 10px;">Gateway Refund ARN / ID:</td>
          <td align="right" style="padding-bottom: 10px;">
            <code style="background: #ffffff; border: 1px solid #a7f3d0; padding: 4px 10px; border-radius: 6px; font-weight: 700; color: #0f172a; font-size: 13px; font-family: 'JetBrains Mono', Menlo, Consolas, monospace;">
              ${safeArn}
            </code>
          </td>
        </tr>`
            : ''
        }
        <tr>
          <td style="color: #475569; padding-bottom: 10px;">Refunded Amount:</td>
          <td align="right" style="font-weight: 900; color: #059669; font-size: 17px; padding-bottom: 10px;">
            ₹${refundFormatted}
          </td>
        </tr>
        <tr>
          <td style="color: #475569; padding-bottom: 10px;">Credited Source:</td>
          <td align="right" style="font-weight: 700; color: #1d4ed8; padding-bottom: 10px;">
            ${safeSource}
          </td>
        </tr>
        ${
          safeRefundId
            ? `
        <tr>
          <td style="color: #475569; padding-bottom: 10px;">Shopify Refund ID:</td>
          <td align="right" style="font-family: 'JetBrains Mono', Menlo, Consolas, monospace; font-size: 12.5px; font-weight: 700; color: #334155; padding-bottom: 10px;">
            ${safeRefundId}
          </td>
        </tr>`
            : ''
        }
        <tr>
          <td style="color: #475569;">Refund Date:</td>
          <td align="right" style="font-weight: 600; color: #334155;">${dateDisplay}</td>
        </tr>
      </table>
    </div>

    <div style="background: #f8fafc; border-left: 4px solid #2563eb; border-radius: 6px; padding: 14px 18px; margin-bottom: 20px; font-size: 12.5px; color: #334155; line-height: 1.6;">
      <strong>Need help locating the credit?</strong> Search your bank or UPI statement for <strong>${safeRrn || safeArn || safeRefundId || safeOrderName}</strong>. You can also share this reference with your bank's support desk, or reach us at <strong>${CONTACT_EMAIL}</strong> / WhatsApp <strong>${SUPPORT_PHONE}</strong>.
    </div>

    ${renderItemsSummary(data.items, numericAmount)}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'refunds@youthnic.com',
      badgeBg: '#ecfdf5',
      badgeColor: '#059669',
      badgeBorder: '#a7f3d0',
    }),
  };
}

/**
 * 4. CUSTOMER SUPPORT REPLY TEMPLATE (From: support@youthnic.com)
 * Sent for support inquiries, customer care responses, and general helpdesk tickets.
 */
export function renderSupportReplyEmail(data: EmailTemplateData): { subject: string; html: string } {
  const subject = data.customMessage?.split('\n')[0]?.substring(0, 80) || `Regarding Order ${data.orderName} — Youthnic Customer Care`;
  const preheader = `Official response from Youthnic Customer Care regarding order ${data.orderName}.`;

  const content = `
    <!-- Support Badge Banner -->
    <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 16px 20px; margin-bottom: 24px;">
      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
        <tr>
          <td width="36" valign="middle" style="font-size: 24px;">💬</td>
          <td>
            <div style="font-size: 14px; font-weight: 800; color: #0f172a;">Official Message from Youthnic Customer Support</div>
            <div style="font-size: 12px; color: #64748b; margin-top: 2px;">
              Regarding order ${data.orderName} · Surat Customer Care Desk
            </div>
          </td>
        </tr>
      </table>
    </div>

    <!-- Salutation -->
    <h2 class="hero-title" style="margin: 0 0 12px 0; font-size: 22px; font-weight: 800; color: #0f172a; line-height: 1.3;">
      Dear ${data.customerName || 'Valued Customer'},
    </h2>

    <!-- Agent Response Message Box -->
    <div style="background: #ffffff; border: 1.5px solid #cbd5e1; border-radius: 12px; padding: 22px; margin-bottom: 24px; font-size: 14px; color: #1e293b; line-height: 1.7; white-space: pre-wrap; box-shadow: 0 2px 8px rgba(0,0,0,0.02);">
${data.customMessage || 'Thank you for contacting Youthnic. Our customer care desk has reviewed your inquiry and is happy to assist you.'}
    </div>

    ${
      data.waybillNumber
        ? `
    <!-- Tracking Quick Reference -->
    <div style="background: #f1f5f9; border-radius: 10px; padding: 14px 18px; margin-bottom: 24px; font-size: 13px; color: #475569;">
      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
        <tr>
          <td>
            <strong>Shipment Tracking:</strong> ${resolveTrackingLink(data).courierName} AWB <code style="background: #e2e8f0; padding: 2px 6px; border-radius: 4px; font-family: monospace;">${data.waybillNumber}</code>
          </td>
          <td align="right">
            <a href="${resolveTrackingLink(data).url}" target="_blank" style="color: #2563eb; text-decoration: none; font-weight: 750;">
              Track Live ↗
            </a>
          </td>
        </tr>
      </table>
    </div>
    `
        : ''
    }

    <!-- Reply Guidance Callout -->
    <div style="background: #eff6ff; border-radius: 10px; padding: 14px 18px; margin-bottom: 24px; font-size: 12.5px; color: #1e40af; line-height: 1.6;">
      <strong>Need more assistance?</strong> Simply reply directly to this email at <strong>${CONTACT_EMAIL}</strong> or message our dedicated WhatsApp desk at <strong>${SUPPORT_PHONE}</strong>.
    </div>

    ${data.items && data.items.length > 0 ? renderItemsSummary(data.items, data.totalAmount) : ''}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'support@youthnic.com',
      badgeBg: '#eff6ff',
      badgeColor: '#1d4ed8',
      badgeBorder: '#bfdbfe',
    }),
  };
}

/**
 * 5. RETURN RECEIVED EMAIL TEMPLATE (From: returns@youthnic.com)
 */
export function renderReturnReceivedEmail(data: EmailTemplateData): { subject: string; html: string } {
  const subject = `Return Package Received at Surat Hub: Order ${data.orderName}`;
  const preheader = `Your returned parcel for order ${data.orderName} has arrived safely at our Surat hub and is undergoing inspection.`;

  const content = `
    <div style="background-color: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 12px; padding: 16px 20px; margin-bottom: 24px;">
      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
        <tr>
          <td width="36" valign="middle" style="font-size: 24px;">📦</td>
          <td>
            <div style="font-size: 14px; font-weight: 800; color: #065f46;">Return Item Safely Received at Surat Hub</div>
            <div style="font-size: 12px; color: #047857; margin-top: 2px;">
              Our warehouse quality control team has checked in your package.
            </div>
          </td>
        </tr>
      </table>
    </div>

    <h2 class="hero-title" style="margin: 0 0 12px 0; font-size: 22px; font-weight: 800; color: #0f172a; line-height: 1.3;">
      Dear ${data.customerName || 'Valued Customer'},
    </h2>
    <p style="margin: 0 0 20px 0; font-size: 14px; line-height: 1.6; color: #475569;">
      We have safely received your returned package for order <strong>${data.orderName}</strong> at our Surat Fulfillment Center.
    </p>

    <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 18px; margin-bottom: 20px; font-size: 13px; color: #334155; line-height: 1.6;">
      Our quality control team will inspect the item within the next 24 hours. Once verified free of issues, your 100% refund will be disbursed immediately to your original payment mode via <strong>refunds@youthnic.com</strong>.
    </div>

    ${renderItemsSummary(data.items, data.totalAmount)}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'returns@youthnic.com',
      badgeBg: '#ecfdf5',
      badgeColor: '#065f46',
      badgeBorder: '#a7f3d0',
    }),
  };
}

/**
 * 6. DISPATCH SLA DELAY TEMPLATE
 */
export function renderDispatchDelayEmail(data: EmailTemplateData): { subject: string; html: string } {
  const subject = `Order ${data.orderName}: Handcrafted Quality Inspection & Dispatch Update`;
  const preheader = `Your Youthnic order is currently undergoing final quality inspection before express dispatch.`;

  const content = `
    <div style="background-color: #f5f3ff; border: 1px solid #ddd6fe; border-radius: 12px; padding: 16px 20px; margin-bottom: 24px;">
      <div style="font-size: 13.5px; font-weight: 750; color: #6d28d9;">Quality Inspection & Dispatch Schedule</div>
      <div style="font-size: 12px; color: #7c3aed; margin-top: 2px;">
        Every garment undergoes detailed hand-inspection at our Surat center before dispatch.
      </div>
    </div>

    <h2 class="hero-title" style="margin: 0 0 12px 0; font-size: 22px; font-weight: 800; color: #0f172a; line-height: 1.3;">
      Dear ${data.customerName || 'Customer'},
    </h2>
    <p style="margin: 0 0 18px 0; font-size: 14px; line-height: 1.6; color: #475569;">
      Thank you for your order <strong>${data.orderName}</strong>. Our artisans and quality specialists in Surat are completing the final finishing and sizing inspection for your garments.
    </p>

    <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 18px; margin-bottom: 24px; font-size: 13px;">
      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
        <tr>
          <td style="color: #64748b; padding-bottom: 8px;">Current Stage:</td>
          <td align="right" style="font-weight: 700; color: #6d28d9; padding-bottom: 8px;">Final Quality Check & Packaging</td>
        </tr>
        <tr>
          <td style="color: #64748b; padding-bottom: 8px;">Origin Center:</td>
          <td align="right" style="font-weight: 600; color: #0f172a; padding-bottom: 8px;">Surat Hub, Gujarat</td>
        </tr>
        <tr>
          <td style="color: #64748b;">Expected Dispatch Date:</td>
          <td align="right" style="font-weight: 800; color: #059669;">${data.newEstimatedDelivery || 'Within 24-36 Hours'}</td>
        </tr>
      </table>
    </div>

    ${renderItemsSummary(data.items, data.totalAmount)}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'delivery@youthnic.com',
      badgeBg: '#f5f3ff',
      badgeColor: '#6d28d9',
      badgeBorder: '#ddd6fe',
    }),
  };
}

/**
 * 7. IN-TRANSIT REGULAR UPDATE
 */
export function renderInTransitEmail(data: EmailTemplateData): { subject: string; html: string } {
  const subject = `Your Youthnic Order ${data.orderName} is on Its Way!`;
  const preheader = `Live tracking update: Order ${data.orderName} is in transit with ${data.courier || 'Delhivery'}.`;

  const content = `
    <div style="text-align: center; margin-bottom: 24px;">
      <span style="display: inline-block; background-color: #eff6ff; color: #2563eb; font-weight: 700; font-size: 12px; padding: 4px 12px; border-radius: 20px; margin-bottom: 8px;">
        IN TRANSIT
      </span>
      <h2 style="margin: 0; font-size: 22px; font-weight: 800; color: #0f172a;">
        Your Package is on the Move!
      </h2>
      <p style="margin: 6px 0 0 0; font-size: 14px; color: #64748b;">
        Order <strong>${data.orderName}</strong> has departed our Surat center and is en route.
      </p>
    </div>

    <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; margin-bottom: 24px; font-size: 13px;">
      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
        <tr>
          <td style="color: #64748b; padding-bottom: 8px;">AWB Tracking:</td>
          <td align="right" style="font-weight: 700; color: #0f172a; padding-bottom: 8px;">${data.waybillNumber || '—'}</td>
        </tr>
        <tr>
          <td style="color: #64748b; padding-bottom: 8px;">Courier:</td>
          <td align="right" style="font-weight: 600; color: #0f172a; padding-bottom: 8px;">${resolveTrackingLink(data).courierName}</td>
        </tr>
        <tr>
          <td style="color: #64748b;">Latest Hub Location:</td>
          <td align="right" style="font-weight: 600; color: #2563eb;">${data.currentLocation || 'In Transit'}</td>
        </tr>
      </table>
    </div>

    <div style="text-align: center; margin-bottom: 28px;">
      <a href="${resolveTrackingLink(data).url}" target="_blank" style="display: inline-block; background-color: #2563eb; color: #ffffff; font-size: 14px; font-weight: 700; text-decoration: none; padding: 14px 28px; border-radius: 8px;">
        Track Shipment Live →
      </a>
    </div>

    ${renderItemsSummary(data.items, data.totalAmount)}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'delivery@youthnic.com',
      badgeBg: '#eff6ff',
      badgeColor: '#2563eb',
      badgeBorder: '#bfdbfe',
    }),
  };
}

/**
 * 8. OUT FOR DELIVERY
 */
export function renderOutForDeliveryEmail(data: EmailTemplateData): { subject: string; html: string } {
  const { url: trackingUrl, isVelocity } = resolveTrackingLink(data);
  const courierLabel = isVelocity ? 'Velocity' : 'Delhivery';
  const courierFull = isVelocity ? 'Velocity Shipping' : 'Delhivery Express';
  const isCod = data.paymentMethod?.toLowerCase().includes('cod');
  const subject = `🚚 Out for Delivery Today: Order ${data.orderName}`;
  const preheader = `Your order is out for delivery today with ${courierFull}!`;

  const content = `
    <div style="background-color: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 12px; padding: 18px 20px; margin-bottom: 24px; text-align: center;">
      <div style="font-size: 12px; font-weight: 800; color: #059669; letter-spacing: 1px; text-transform: uppercase;">
        ARRIVING TODAY
      </div>
      <h2 style="margin: 4px 0 0 0; font-size: 22px; font-weight: 800; color: #065f46;">
        Your Package is Out for Delivery!
      </h2>
      <div style="font-size: 13.5px; color: #047857; margin-top: 4px;">
        The ${courierLabel} delivery executive will arrive at your address today.
      </div>
    </div>

    ${
      isCod
        ? `
    <div style="background-color: #fef3c7; border: 2px dashed #f59e0b; border-radius: 12px; padding: 16px 20px; margin-bottom: 24px; text-align: center;">
      <div style="font-size: 11.5px; font-weight: 800; color: #b45309; text-transform: uppercase;">Cash on Delivery Notice</div>
      <div style="font-size: 24px; font-weight: 900; color: #92400e; margin: 4px 0;">
        ₹${data.totalAmount || 0}
      </div>
      <div style="font-size: 12.5px; color: #78350f;">
        Please keep cash or your UPI app ready for the courier agent upon arrival.
      </div>
    </div>`
        : ''
    }

    <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 16px 20px; margin-bottom: 24px; font-size: 13px;">
      <div style="color: #64748b; margin-bottom: 4px;">Delivery Address:</div>
      <div style="font-weight: 600; color: #0f172a; line-height: 1.4;">${data.customerAddress || 'Customer Address on Record'}</div>
    </div>

    <div style="text-align: center; margin-bottom: 28px;">
      <a href="${trackingUrl}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background-color: #059669; color: #ffffff; font-size: 14px; font-weight: 700; text-decoration: none; padding: 14px 28px; border-radius: 8px;">
        View Delivery Agent Status →
      </a>
    </div>

    ${renderItemsSummary(data.items, data.totalAmount)}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'delivery@youthnic.com',
      badgeBg: '#ecfdf5',
      badgeColor: '#059669',
      badgeBorder: '#a7f3d0',
    }),
  };
}

/**
 * 9. NDR / RESCHEDULE
 */
export function renderNdrEmail(data: EmailTemplateData): { subject: string; html: string } {
  const { url: trackingUrl, courierName } = resolveTrackingLink(data);
  const subject = `⚠️ Delivery Attempt Unsuccessful: Order ${data.orderName}`;
  const preheader = `${courierName} could not complete delivery today. Confirm your address to reschedule.`;

  const content = `
    <div style="background-color: #fef2f2; border: 1px solid #fecaca; border-radius: 12px; padding: 18px 20px; margin-bottom: 24px;">
      <div style="font-size: 12px; font-weight: 800; color: #dc2626; text-transform: uppercase;">Action Requested</div>
      <h2 style="margin: 4px 0 0 0; font-size: 20px; font-weight: 800; color: #991b1b;">
        Delivery Attempt Unsuccessful
      </h2>
      <div style="font-size: 13px; color: #b91c1c; margin-top: 4px;">
        Reason: ${data.delayReason || 'Customer unavailable or contact number unanswered'}.
      </div>
    </div>

    <p style="font-size: 14px; line-height: 1.6; color: #475569; margin-bottom: 20px;">
      Hi ${data.customerName || 'Customer'}, ${courierName} attempted to deliver your order <strong>${data.orderName}</strong> today but was unable to complete the handover.
      To prevent this order from being returned to our Surat warehouse, please verify your details or request a re-attempt.
    </p>

    ${data.waybillNumber ? `
    <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px 18px; margin-bottom: 20px; font-size: 13px;">
      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
        <tr>
          <td style="color: #64748b; padding-bottom: 6px;">AWB Tracking:</td>
          <td align="right" style="font-weight: 700; color: #0f172a; padding-bottom: 6px;">${data.waybillNumber}</td>
        </tr>
        <tr>
          <td style="color: #64748b;">Courier:</td>
          <td align="right" style="font-weight: 600; color: #0f172a;">${courierName}</td>
        </tr>
      </table>
    </div>` : ''}

    <div style="text-align: center; margin-bottom: 24px;">
      <a href="${data.actionUrl || trackingUrl}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background-color: #dc2626; color: #ffffff; font-size: 14px; font-weight: 700; text-decoration: none; padding: 14px 28px; border-radius: 8px;">
        Confirm Address & Request Re-Attempt →
      </a>
    </div>

    <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 14px; font-size: 12.5px; color: #64748b;">
      Need immediate help? Reply to this email or message our WhatsApp desk at <strong>${SUPPORT_PHONE}</strong> with your preferred delivery time.
    </div>
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'delivery@youthnic.com',
      badgeBg: '#fef2f2',
      badgeColor: '#dc2626',
      badgeBorder: '#fecaca',
    }),
  };
}

/**
 * 10. DELIVERED
 */
export function renderDeliveredEmail(data: EmailTemplateData): { subject: string; html: string } {
  const { courierName } = resolveTrackingLink(data);
  const subject = `🎉 Order Delivered: Enjoy Your Youthnic Wear! (${data.orderName})`;
  const preheader = `Your order ${data.orderName} has been delivered. Easy 7-day size exchange available.`;

  const content = `
    <div style="text-align: center; margin-bottom: 24px;">
      <div style="font-size: 40px; margin-bottom: 8px;">🌸</div>
      <h2 style="margin: 0; font-size: 22px; font-weight: 800; color: #0f172a;">
        Your Package Has Arrived!
      </h2>
      <p style="margin: 8px 0 0 0; font-size: 14px; color: #64748b;">
        Your order <strong>${data.orderName}</strong> was successfully delivered by ${courierName}.
      </p>
    </div>

    <div style="background-color: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 12px; padding: 18px 20px; margin-bottom: 24px; text-align: center;">
      <div style="font-size: 13.5px; font-weight: 750; color: #065f46;">Hassle-Free 7-Day Size Exchange</div>
      <div style="font-size: 12px; color: #047857; margin-top: 4px;">
        Garment too loose or tight? Our Surat team offers instant size swaps.
      </div>
      <div style="margin-top: 12px;">
        <a href="https://wa.me/917984984563?text=Hi%20Youthnic,%20I%20would%20like%20to%20request%20a%20size%20exchange%20for%20order%20${data.orderName}" target="_blank" style="display: inline-block; background-color: #059669; color: #ffffff; font-size: 12px; font-weight: 700; text-decoration: none; padding: 8px 18px; border-radius: 6px;">
          Request Exchange on WhatsApp →
        </a>
      </div>
    </div>

    ${renderItemsSummary(data.items, data.totalAmount)}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'delivery@youthnic.com',
      badgeBg: '#ecfdf5',
      badgeColor: '#059669',
      badgeBorder: '#a7f3d0',
    }),
  };
}

/**
 * 11. ORDER CONFIRMED
 */
export function renderOrderConfirmedEmail(data: EmailTemplateData): { subject: string; html: string } {
  const subject = `Order Confirmed: ${data.orderName} — Thank You for Choosing Youthnic`;
  const preheader = `We have received your order ${data.orderName}. Our Surat team is preparing your package.`;

  const content = `
    <h2 style="margin: 0 0 12px 0; font-size: 22px; font-weight: 800; color: #0f172a;">
      Thank You for Your Order, ${data.customerName || 'Customer'}!
    </h2>
    <p style="margin: 0 0 20px 0; font-size: 14px; line-height: 1.6; color: #475569;">
      We have confirmed your order <strong>${data.orderName}</strong>. Our Surat fulfillment center will carefully pack and dispatch your garments shortly.
    </p>

    <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 18px; margin-bottom: 24px; font-size: 13px;">
      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
        <tr>
          <td style="color: #64748b; padding-bottom: 8px;">Payment Mode:</td>
          <td align="right" style="font-weight: 600; color: #0f172a; padding-bottom: 8px;">${data.paymentMethod || 'Prepaid'}</td>
        </tr>
        <tr>
          <td style="color: #64748b;">Shipping Destination:</td>
          <td align="right" style="font-weight: 600; color: #0f172a;">${data.customerAddress || 'India'}</td>
        </tr>
      </table>
    </div>

    ${renderItemsSummary(data.items, data.totalAmount)}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'support@youthnic.com',
      badgeBg: '#f8fafc',
      badgeColor: '#0f172a',
      badgeBorder: '#e2e8f0',
    }),
  };
}

/**
 * 12. CUSTOM EMAIL
 */
export function renderCustomEmail(data: EmailTemplateData): { subject: string; html: string } {
  const subject = data.orderName ? `Important Update regarding Order ${data.orderName}` : `A Message from ${BRAND_NAME}`;
  const preheader = data.customMessage?.slice(0, 100) || `Updates from ${BRAND_NAME} Customer Desk`;

  const content = `
    <h2 style="margin: 0 0 16px 0; font-size: 20px; font-weight: 800; color: #0f172a;">
      Dear ${data.customerName || 'Customer'},
    </h2>
    <div style="font-size: 14px; line-height: 1.7; color: #334155; margin-bottom: 24px;">
      ${data.customHtml ? data.customHtml : `<div style="white-space: pre-line;">${data.customMessage || 'We hope you are enjoying your experience with Youthnic.'}</div>`}
    </div>

    ${
      data.actionUrl
        ? `
    <div style="text-align: center; margin-bottom: 28px;">
      <a href="${data.actionUrl}" target="_blank" style="display: inline-block; background-color: #2563eb; color: #ffffff; font-size: 14px; font-weight: 700; text-decoration: none; padding: 14px 28px; border-radius: 8px;">
        View Details →
      </a>
    </div>`
        : ''
    }

    ${data.items && data.items.length > 0 ? renderItemsSummary(data.items, data.totalAmount) : ''}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: data.badgeText || 'Customer Notification',
    }),
  };
}

// ─── Itemized Summary Helper ─────────────────────────────
function renderItemsSummary(items?: EmailTemplateData['items'], totalAmount?: number): string {
  if (!items || items.length === 0) return '';

  const rows = items
    .map(
      (item) => `
    <tr>
      <td style="padding: 10px 0; border-bottom: 1px solid #f1f5f9;">
        <strong style="color: #0f172a; font-size: 12.5px; display: block;">${item.title}</strong>
        ${item.variantTitle ? `<span style="font-size: 11px; color: #64748b;">Variant: ${item.variantTitle}</span>` : ''}
      </td>
      <td align="center" style="padding: 10px 0; border-bottom: 1px solid #f1f5f9; color: #64748b; font-size: 12.5px;">
        × ${item.quantity}
      </td>
      <td align="right" style="padding: 10px 0; border-bottom: 1px solid #f1f5f9; font-weight: 700; color: #0f172a; font-size: 12.5px;">
        ₹${(item.price * item.quantity).toLocaleString('en-IN')}
      </td>
    </tr>`
    )
    .join('');

  return `
    <div style="margin-top: 24px; border-top: 1px solid #e2e8f0; padding-top: 18px;">
      <div style="font-size: 12px; font-weight: 750; color: #475569; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 12px;">
        Order Items Summary
      </div>
      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
        ${rows}
        ${
          totalAmount !== undefined
            ? `
        <tr>
          <td colspan="2" style="padding-top: 12px; font-size: 13.5px; font-weight: 750; color: #0f172a;">
            Total Order Value
          </td>
          <td align="right" style="padding-top: 12px; font-size: 15px; font-weight: 900; color: #0f172a;">
            ₹${totalAmount.toLocaleString('en-IN')}
          </td>
        </tr>`
            : ''
        }
      </table>
    </div>
  `;
}
