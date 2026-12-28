/**
 * Youthnic Transactional Email Design System
 * Built following email-template-builder standards:
 * - 600px table-based layout (Outlook Windows / Gmail / Apple Mail compatible)
 * - 100% inline styles + mobile breakpoint + prefers-color-scheme: dark support
 * - Hidden preheader, explicit img width/height & alt text, zero flex/grid/vars
 * - Plain-text companion generator for stronger deliverability
 * - Verified Youthnic storefront palette (#06162f navy, #ede700 accent) & socials
 */

import { config } from '../../config';
import { getTrackingUrl, isVelocityCourier } from '../../utils/courier';

export interface EmailTemplateItem {
  title: string;
  variantTitle?: string | null;
  quantity: number;
  price: number;
  imageUrl?: string | null;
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
  items?: EmailTemplateItem[];
  totalAmount?: number;
  paymentMethod?: string;
  customerAddress?: string;
  customMessage?: string;
  customHtml?: string;
  actionUrl?: string;
  // Specific return, exchange & refund fields
  isExchange?: boolean;
  exchangeTitle?: string;
  exchangeSku?: string;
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

// ─── Brand Constants (verified against live youthnic.com) ────────
const BRAND_NAME = 'Youthnic';
const BRAND_NAVY = '#06162f';
const BRAND_YELLOW = '#ede700';
const SUPPORT_EMAIL = 'contact@youthnic.com';
const SUPPORT_PHONE = '+91 79849 84563';
const STORE_URL = 'https://youthnic.com';

const YOUTHNIC_LOGO_BLACK_URL = config.brand.logoUrl;
const DARK_LOGO_FILTER = 'filter: invert(1) hue-rotate(180deg) saturate(0.6) brightness(1.05);';

const ICON_BASE = 'https://storage.googleapis.com/shopify-134b9.firebasestorage.app/public/email-icons';
export const YOUTHNIC_SOCIALS = [
  {
    name: 'Facebook',
    url: 'https://facebook.com/youthnic.in/',
    icon: `${ICON_BASE}/facebook.png`,
    alt: 'Youthnic on Facebook',
  },
  {
    name: 'Instagram',
    url: 'https://www.instagram.com/youthnic.in',
    icon: `${ICON_BASE}/instagram.png`,
    alt: 'Youthnic on Instagram',
  },
  {
    name: 'Pinterest',
    url: 'https://in.pinterest.com/youthnic/',
    icon: `${ICON_BASE}/pinterest.png`,
    alt: 'Youthnic on Pinterest',
  },
  {
    name: 'WhatsApp',
    url: 'https://wa.me/917984984563',
    icon: `${ICON_BASE}/whatsapp.png`,
    alt: 'Chat with Youthnic on WhatsApp',
  },
  {
    name: 'Email',
    url: `mailto:${SUPPORT_EMAIL}`,
    icon: `${ICON_BASE}/email.png`,
    alt: `Email ${SUPPORT_EMAIL}`,
  },
] as const;

// ─── Helpers ─────────────────────────────────────────────────────
export function escapeEmailHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHttpUrl(url: unknown): string | null {
  const raw = String(url ?? '').trim();
  if (!/^https?:\/\//i.test(raw)) return null;
  return escapeEmailHtml(raw);
}

function formatInrAmount(amount: number): string {
  const n = Number.isFinite(amount) ? amount : 0;
  return n.toLocaleString('en-IN', {
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

function resolveTrackingLink(data: any): { url: string; courierName: string; isVelocity: boolean } {
  const d: Partial<EmailTemplateData> = data && typeof data === 'object' ? data : {};
  const isVel = isVelocityCourier(d.courier, d.trackingUrl, d.waybillNumber);
  const fallbackUrl =
    getTrackingUrl(d.courier, d.waybillNumber, d.trackingUrl) ||
    (isVel && d.waybillNumber
      ? `https://www.velocityshipping.in/track/${encodeURIComponent(d.waybillNumber)}`
      : `https://www.delhivery.com/track/package/${encodeURIComponent(d.waybillNumber || '')}`);
  const url = d.trackingUrl || fallbackUrl;
  const courierName = isVel ? 'Velocity' : d.courier || 'Delhivery';
  return { url, courierName, isVelocity: isVel };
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

function formatDateIst(value?: string): string {
  const date = value && !Number.isNaN(Date.parse(value)) ? new Date(value) : new Date();
  return date.toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
}

/** Generate clean plain-text companion body for multipart deliverability. */
export function htmlToPlainText(html: string): string {
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const body = bodyMatch ? bodyMatch[1] : html;
  return body
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<div[^>]*class="preheader"[^>]*>[\s\S]*?<\/div>/gi, '')
    .replace(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href, label) => {
      const cleanLabel = label.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      return cleanLabel && href.startsWith('http') ? `${cleanLabel} (${href})` : cleanLabel;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h1|h2|h3|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ─── Layout Primitives (table-based, 600px, dark-mode safe) ──────
interface BaseLayoutOptions {
  badgeText?: string;
  badgeBg?: string;
  badgeColor?: string;
  badgeBorder?: string;
  accentColor?: string;
}

function toneClassForBg(bg: string): 'green' | 'purple' | 'amber' | 'blue' | 'red' | 'slate' {
  const low = bg.toLowerCase();
  if (low === '#ecfdf5' || low === '#f0fdf4') return 'green';
  if (low === '#f5f3ff' || low === '#faf5ff') return 'purple';
  if (low === '#fffbeb') return 'amber';
  if (low === '#eff6ff') return 'blue';
  if (low === '#fef2f2') return 'red';
  return 'slate';
}

function highlightClassForColor(color?: string): string {
  const low = String(color || '').toLowerCase();
  if (low === '#059669' || low === '#065f46' || low === '#047857') return 'email-hl-green';
  if (low === '#5b21b6' || low === '#6d28d9') return 'email-hl-purple';
  if (low === '#92400e' || low === '#b45309') return 'email-hl-amber';
  if (low === '#1d4ed8' || low === '#1e3a8a') return 'email-hl-blue';
  return 'email-text';
}

function renderPrimaryButton(label: string, href: string, bg = BRAND_NAVY): string {
  const safeHref = safeHttpUrl(href) || escapeEmailHtml(href);
  const isNavy = bg.toLowerCase() === BRAND_NAVY;
  const tdClass = isNavy ? ' class="email-cta-navy"' : '';
  const aClass = isNavy ? ' class="email-cta-navy-link"' : '';
  return `
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" align="center" style="margin: 0 auto;">
    <tr>
      <td${tdClass} align="center" bgcolor="${bg}" style="border-radius: 8px; background-color: ${bg};">
        <a${aClass} href="${safeHref}" target="_blank" rel="noopener noreferrer" style="display: inline-block; padding: 13px 28px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 14px; font-weight: 700; color: #ffffff; text-decoration: none; border-radius: 8px; line-height: 1.2;">
          ${label}
        </a>
      </td>
    </tr>
  </table>`;
}

function renderStatusBanner(opts: {
  eyebrow: string;
  title: string;
  subtitle?: string;
  bg: string;
  border: string;
  eyebrowColor: string;
  titleColor: string;
  subColor: string;
  center?: boolean;
}): string {
  const align = opts.center ? 'center' : 'left';
  const tone = toneClassForBg(opts.bg);
  return `
  <table role="presentation" class="email-tone-${tone}" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: ${opts.bg}; border: 1px solid ${opts.border}; border-radius: 10px; margin-bottom: 22px;">
    <tr>
      <td align="${align}" style="padding: 16px 20px;">
        <div class="email-tone-${tone}-sub" style="font-size: 11px; font-weight: 700; letter-spacing: 0.8px; text-transform: uppercase; color: ${opts.eyebrowColor}; margin-bottom: 4px;">
          ${opts.eyebrow}
        </div>
        <div class="hero-title email-tone-${tone}-title" style="font-size: 20px; font-weight: 800; color: ${opts.titleColor}; line-height: 1.25;">
          ${opts.title}
        </div>
        ${
          opts.subtitle
            ? `<div class="email-tone-${tone}-sub" style="font-size: 13px; color: ${opts.subColor}; line-height: 1.5; margin-top: 6px;">${opts.subtitle}</div>`
            : ''
        }
      </td>
    </tr>
  </table>`;
}

function renderKeyValueRows(rows: Array<{ label: string; value: string; mono?: boolean; highlight?: string }>): string {
  const filtered = rows.filter((r) => r.value !== '');
  return filtered
    .map((row, idx) => {
      const border = idx < filtered.length - 1 ? 'border-bottom: 1px solid #eef2f6;' : '';
      const borderCls = idx < filtered.length - 1 ? ' email-row-border' : '';
      const font = row.mono
        ? "font-family: 'SFMono-Regular', Menlo, Consolas, monospace; font-size: 12.5px;"
        : 'font-size: 13px;';
      const color = row.highlight || '#0f172a';
      const valCls = highlightClassForColor(row.highlight);
      return `
      <tr>
        <td class="email-muted${borderCls}" style="padding: 10px 0; ${border} font-size: 12.5px; color: #64748b; vertical-align: top;">
          ${row.label}
        </td>
        <td class="${valCls}${borderCls}" align="right" style="padding: 10px 0 10px 12px; ${border} ${font} font-weight: 700; color: ${color}; vertical-align: top;">
          ${row.value}
        </td>
      </tr>`;
    })
    .join('');
}

function renderDetailCard(title: string, rows: Array<{ label: string; value: string; mono?: boolean; highlight?: string }>, borderColor = '#e5e7eb'): string {
  return `
  <table role="presentation" class="email-subcard" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f8fafc; border: 1px solid ${borderColor}; border-radius: 10px; margin-bottom: 22px;">
    <tr>
      <td style="padding: 16px 20px;">
        <div class="email-muted" style="font-size: 11px; font-weight: 700; letter-spacing: 0.7px; text-transform: uppercase; color: #64748b; margin-bottom: 6px;">
          ${title}
        </div>
        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
          ${renderKeyValueRows(rows)}
        </table>
      </td>
    </tr>
  </table>`;
}

function renderStepProgress(steps: Array<{ label: string; state: 'done' | 'active' | 'pending' }>): string {
  const widthPct = Math.floor(100 / Math.max(1, steps.length));
  const cells = steps
    .map((s, idx) => {
      const circleBg = s.state === 'done' ? '#059669' : s.state === 'active' ? BRAND_NAVY : '#e2e8f0';
      const circleFg = s.state === 'pending' ? '#64748b' : '#ffffff';
      const circleCls = s.state === 'active' ? ' class="email-step-active"' : '';
      const textColor = s.state === 'pending' ? '#94a3b8' : BRAND_NAVY;
      const textCls = s.state === 'pending' ? 'email-muted' : 'email-text';
      const weight = s.state === 'active' ? '700' : '600';
      const mark = s.state === 'done' ? '&#10003;' : String(idx + 1);
      return `
      <td width="${widthPct}%" align="center" valign="top" style="padding: 0 4px;">
        <table role="presentation" border="0" cellpadding="0" cellspacing="0" align="center" style="margin: 0 auto 6px auto;">
          <tr>
            <td${circleCls} width="24" height="24" align="center" valign="middle" bgcolor="${circleBg}" style="width: 24px; height: 24px; border-radius: 12px; background-color: ${circleBg}; color: ${circleFg}; font-size: 11px; font-weight: 700; line-height: 24px;">
              ${mark}
            </td>
          </tr>
        </table>
        <div class="${textCls}" style="font-size: 11px; font-weight: ${weight}; color: ${textColor}; line-height: 1.3;">
          ${s.label}
        </div>
      </td>`;
    })
    .join('');

  return `
  <table role="presentation" class="email-subcard" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f8fafc; border: 1px solid #e5e7eb; border-radius: 10px; margin-bottom: 22px;">
    <tr>
      <td style="padding: 16px 12px;">
        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
          <tr>${cells}</tr>
        </table>
      </td>
    </tr>
  </table>`;
}

function renderSocialFooterIcons(): string {
  const cells = YOUTHNIC_SOCIALS.map(
    (s) => `
    <td align="center" valign="middle" style="padding: 0 6px;">
      <a href="${s.url}" target="_blank" rel="noopener noreferrer" title="${s.name}" style="text-decoration: none; display: inline-block;">
        <img src="${s.icon}" alt="${s.alt}" width="36" height="36" style="width: 36px; height: 36px; display: block; border: 0; outline: none; border-radius: 18px;" />
      </a>
    </td>`
  ).join('');

  return `
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" align="center" style="margin: 0 auto;">
    <tr>${cells}</tr>
  </table>`;
}

function baseEmailLayout(content: string, preheader = '', options: BaseLayoutOptions = {}): string {
  const badgeText = options.badgeText || 'Order Update';
  const badgeBg = options.badgeBg || '#f1f5f9';
  const badgeColor = options.badgeColor || BRAND_NAVY;
  const badgeBorder = options.badgeBorder || '#e2e8f0';
  const safePreheader = escapeEmailHtml(preheader);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <title>${BRAND_NAME}</title>
  <!--[if mso]>
  <style type="text/css">
    body, table, td { font-family: Arial, sans-serif !important; }
  </style>
  <![endif]-->
  <style>
    @media only screen and (max-width: 600px) {
      .outer-pad { padding: 12px 8px !important; }
      .email-container { width: 100% !important; border-radius: 10px !important; }
      .brand-header-td { padding: 18px 20px !important; }
      .body-td { padding: 22px 20px !important; }
      .footer-td { padding: 22px 20px !important; }
      .hero-title { font-size: 18px !important; }
    }
    @media (prefers-color-scheme: dark) {
      .email-body { background-color: #0b1120 !important; }
      .email-container { background-color: #111827 !important; border-color: #1f2937 !important; }
      .brand-header-td { background-color: #111827 !important; border-bottom-color: #1f2937 !important; }
      .email-subcard { background-color: #1f2937 !important; border-color: #374151 !important; }
      .email-text { color: #f1f5f9 !important; }
      .email-muted { color: #94a3b8 !important; }
      .email-link { color: #93c5fd !important; }
      .email-row-border { border-bottom-color: #374151 !important; }
      .email-section-top { border-top-color: #374151 !important; }
      .email-step-active { background-color: #f1f5f9 !important; color: #06162f !important; }
      .email-cta-navy { background-color: #f8fafc !important; }
      .email-cta-navy-link { color: #06162f !important; }
      .email-hl-green { color: #6ee7b7 !important; }
      .email-hl-purple { color: #c4b5fd !important; }
      .email-hl-amber { color: #fcd34d !important; }
      .email-hl-blue { color: #93c5fd !important; }
      .email-tone-green { background-color: #052e16 !important; border-color: #047857 !important; }
      .email-tone-green-title { color: #6ee7b7 !important; }
      .email-tone-green-sub { color: #a7f3d0 !important; }
      .email-tone-purple { background-color: #1e1b4b !important; border-color: #5b21b6 !important; }
      .email-tone-purple-title { color: #ddd6fe !important; }
      .email-tone-purple-sub { color: #c4b5fd !important; }
      .email-tone-amber { background-color: #422006 !important; border-color: #a16207 !important; }
      .email-tone-amber-title { color: #fde68a !important; }
      .email-tone-amber-sub { color: #fcd34d !important; }
      .email-tone-blue { background-color: #172554 !important; border-color: #1d4ed8 !important; }
      .email-tone-blue-title { color: #bfdbfe !important; }
      .email-tone-blue-sub { color: #93c5fd !important; }
      .email-tone-red { background-color: #450a0a !important; border-color: #b91c1c !important; }
      .email-tone-red-title { color: #fecaca !important; }
      .email-tone-red-sub { color: #fca5a5 !important; }
      .email-tone-slate { background-color: #1f2937 !important; border-color: #374151 !important; }
      .email-tone-slate-title { color: #f1f5f9 !important; }
      .email-tone-slate-sub { color: #cbd5e1 !important; }
      .footer-td { background-color: #0f172a !important; border-top-color: #1f2937 !important; }
      .light-logo { display: none !important; }
      .dark-logo-wrap { display: block !important; }
    }
  </style>
</head>
<body class="email-body" style="margin: 0; padding: 0; background-color: #f4f5f7; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b; -webkit-font-smoothing: antialiased;">
  <div class="preheader" style="display: none !important; visibility: hidden; mso-hide: all; font-size: 1px; line-height: 1px; max-height: 0; max-width: 0; opacity: 0; overflow: hidden;">
    ${safePreheader}
  </div>

  <table role="presentation" class="email-body" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f4f5f7;">
    <tr>
      <td class="outer-pad" align="center" style="padding: 28px 12px;">
        <table role="presentation" class="email-container" border="0" cellpadding="0" cellspacing="0" width="600" style="width: 600px; max-width: 600px; background-color: #ffffff; border: 1px solid #e5e7eb; border-radius: 12px; overflow: hidden;">
          <!-- Signature Youthnic accent stripe -->
          <tr>
            <td bgcolor="${BRAND_NAVY}" style="background-color: ${BRAND_NAVY}; height: 4px; font-size: 1px; line-height: 4px; padding: 0;">&nbsp;</td>
          </tr>
          <tr>
            <td bgcolor="${BRAND_YELLOW}" style="background-color: ${BRAND_YELLOW}; height: 3px; font-size: 1px; line-height: 3px; padding: 0;">&nbsp;</td>
          </tr>

          <!-- Minimal Brand Header -->
          <tr>
            <td class="brand-header-td" style="background-color: #ffffff; padding: 20px 28px; border-bottom: 1px solid #eef2f6;">
              <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
                <tr>
                  <td valign="middle" align="left">
                    <a href="${STORE_URL}" target="_blank" rel="noopener noreferrer" style="text-decoration: none; display: inline-block;">
                      <img class="light-logo" src="${YOUTHNIC_LOGO_BLACK_URL}" alt="Youthnic" width="156" height="31" style="width: 156px; height: 31px; display: block; border: 0; outline: none;" />
                      <!--[if !mso]><!-->
                      <div class="dark-logo-wrap" style="display: none; mso-hide: all;">
                        <img src="${YOUTHNIC_LOGO_BLACK_URL}" alt="Youthnic" width="156" height="31" style="width: 156px; height: 31px; display: block; border: 0; outline: none; ${DARK_LOGO_FILTER}" />
                      </div>
                      <!--<![endif]-->
                    </a>
                  </td>
                  <td valign="middle" align="right">
                    <span style="display: inline-block; padding: 5px 10px; background-color: ${badgeBg}; border: 1px solid ${badgeBorder}; border-radius: 20px; font-size: 10px; font-weight: 700; letter-spacing: 0.6px; text-transform: uppercase; color: ${badgeColor}; line-height: 12px;">
                      ${badgeText}
                    </span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Body -->
          <tr>
            <td class="body-td" style="padding: 28px;">
              ${content}
            </td>
          </tr>

          <!-- Clean Theme-Matched Social Footer -->
          <tr>
            <td class="footer-td" align="center" style="background-color: #f8fafc; padding: 26px 28px; border-top: 1px solid #eef2f6;">
              <div class="email-text" style="font-size: 12.5px; font-weight: 600; color: ${BRAND_NAVY}; margin-bottom: 10px;">
                Surat, Gujarat &middot; V B Export
              </div>
              <div class="email-muted" style="font-size: 11px; color: #64748b; margin-bottom: 12px;">
                Connect with us
              </div>
              ${renderSocialFooterIcons()}
              <div class="email-muted" style="font-size: 11px; color: #94a3b8; line-height: 1.6; margin-top: 16px;">
                Need help? Reply to <a class="email-link" href="mailto:${SUPPORT_EMAIL}" style="color: ${BRAND_NAVY}; text-decoration: underline; font-weight: 600;">${SUPPORT_EMAIL}</a><br>
                &copy; ${new Date().getFullYear()} <a class="email-muted" href="${STORE_URL}" target="_blank" rel="noopener noreferrer" style="color: #64748b; text-decoration: none; font-weight: 600;">youthnic.com</a> &middot; All rights reserved.
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

// ─── Item Summary With Product Thumbnails ────────────────────────
function renderItemsSummary(
  items?: EmailTemplateItem[],
  totalAmount?: number,
  options: { heading?: string; totalLabel?: string } = {}
): string {
  if (!items || items.length === 0) return '';
  const heading = options.heading || 'Order Items';
  const totalLabel = options.totalLabel || 'Total';

  const rows = items
    .map((item) => {
      const safeTitle = escapeEmailHtml(item.title);
      const safeVariant = item.variantTitle ? escapeEmailHtml(item.variantTitle) : '';
      const imgUrl = safeHttpUrl(item.imageUrl);
      const lineTotal = (Number(item.price) || 0) * (Number(item.quantity) || 1);

      const thumb = imgUrl
        ? `<img src="${imgUrl}" alt="${safeTitle}" width="64" height="80" style="width: 64px; height: 80px; object-fit: cover; display: block; border: 1px solid #e5e7eb; border-radius: 8px; background-color: #f4f5f7;" />`
        : `<table role="presentation" border="0" cellpadding="0" cellspacing="0" width="64" style="width: 64px;"><tr><td width="64" height="80" align="center" valign="middle" bgcolor="#f1f5f9" style="width: 64px; height: 80px; border: 1px solid #e2e8f0; border-radius: 8px; background-color: #f1f5f9; font-size: 10px; font-weight: 700; color: #64748b; letter-spacing: 0.5px;">ITEM</td></tr></table>`;

      return `
      <tr>
        <td class="email-row-border" width="76" valign="top" style="padding: 12px 12px 12px 0; border-bottom: 1px solid #eef2f6;">
          ${thumb}
        </td>
        <td class="email-row-border" valign="middle" style="padding: 12px 8px 12px 0; border-bottom: 1px solid #eef2f6;">
          <div class="email-text" style="font-size: 13px; font-weight: 700; color: #0f172a; line-height: 1.4;">
            ${safeTitle}
          </div>
          ${safeVariant ? `<div class="email-muted" style="font-size: 11.5px; color: #64748b; margin-top: 3px;">${safeVariant}</div>` : ''}
          <div class="email-muted" style="font-size: 11.5px; color: #64748b; margin-top: 3px;">
            Qty: ${Number(item.quantity) || 1}
          </div>
        </td>
        <td class="email-text email-row-border" valign="middle" align="right" style="padding: 12px 0; border-bottom: 1px solid #eef2f6; font-size: 13px; font-weight: 700; color: #0f172a; white-space: nowrap;">
          &#8377;${formatInrAmount(lineTotal)}
        </td>
      </tr>`;
    })
    .join('');

  return `
  <table role="presentation" class="email-section-top" border="0" cellpadding="0" cellspacing="0" width="100%" style="margin-top: 6px; border-top: 1px solid #e5e7eb;">
    <tr>
      <td style="padding-top: 18px;">
        <div class="email-muted" style="font-size: 11px; font-weight: 700; letter-spacing: 0.7px; text-transform: uppercase; color: #64748b; margin-bottom: 4px;">
          ${heading}
        </div>
        <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
          ${rows}
          ${
            totalAmount !== undefined
              ? `
          <tr>
            <td colspan="2" class="email-text" style="padding-top: 14px; font-size: 13.5px; font-weight: 700; color: ${BRAND_NAVY};">
              ${totalLabel}
            </td>
            <td align="right" class="email-text" style="padding-top: 14px; font-size: 15px; font-weight: 800; color: ${BRAND_NAVY}; white-space: nowrap;">
              &#8377;${formatInrAmount(totalAmount)}
            </td>
          </tr>`
              : ''
          }
        </table>
      </td>
    </tr>
  </table>`;
}

// ─── Templates ───────────────────────────────────────────────────

/** 1. IN-TRANSIT DELAY */
export function renderTransitDelayEmail(data: EmailTemplateData): { subject: string; html: string } {
  const { url: trackingUrl, isVelocity } = resolveTrackingLink(data);
  const courierLabel = isVelocity ? 'Velocity' : 'Delhivery';
  const courierFull = isVelocity ? 'Velocity Shipping Network' : 'Delhivery Express';
  const safeOrderName = escapeEmailHtml(data.orderName);
  const safeCustomerName = escapeEmailHtml(data.customerName || 'Valued Customer');

  const subject = `Delivery Delay Update · Order ${data.orderName}`;
  const preheader = `Order ${data.orderName} is delayed in transit with ${courierFull}. Here is your revised delivery window.`;

  const content = `
    ${renderStatusBanner({
      eyebrow: 'Transit Update',
      title: 'Brief Delivery Delay',
      subtitle: `Your parcel is in safe transit with ${courierFull} and actively monitored.`,
      bg: '#fffbeb',
      border: '#fde68a',
      eyebrowColor: '#92400e',
      titleColor: '#78350f',
      subColor: '#92400e',
    })}

    <p class="email-text" style="margin: 0 0 10px 0; font-size: 15px; font-weight: 700; color: #0f172a;">
      Hi ${safeCustomerName},
    </p>
    <p class="email-text" style="margin: 0 0 20px 0; font-size: 13.5px; line-height: 1.6; color: #334155;">
      Your order <strong>${safeOrderName}</strong> is experiencing a brief routing delay. Our Surat team has escalated the shipment with ${courierLabel} to prioritize delivery.
    </p>

    ${renderDetailCard('Shipment Status', [
      { label: 'AWB Tracking', value: data.waybillNumber ? escapeEmailHtml(data.waybillNumber) : '', mono: true },
      { label: 'Courier Partner', value: courierLabel },
      { label: 'Current Hub', value: escapeEmailHtml(data.currentLocation || `${courierLabel} transit hub`) },
      { label: 'Revised Delivery', value: escapeEmailHtml(data.newEstimatedDelivery || 'Expected in 2–3 business days'), highlight: '#92400e' },
    ])}

    <div style="text-align: center; margin: 22px 0 20px 0;">
      ${renderPrimaryButton(`Track on ${courierLabel} →`, trackingUrl, BRAND_NAVY)}
      <div class="email-muted" style="font-size: 11px; color: #64748b; margin-top: 8px;">
        Live tracking powered by ${courierFull}
      </div>
    </div>

    ${renderItemsSummary(data.items, data.totalAmount)}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'Delivery Delay',
      badgeBg: '#fffbeb',
      badgeColor: '#92400e',
      badgeBorder: '#fde68a',
    }),
  };
}

/** 2. RETURN / EXCHANGE CREATED (includes product thumbnail images) */
export function renderReturnInitiatedEmail(data: EmailTemplateData): { subject: string; html: string } {
  const { url: trackingUrl, isVelocity } = resolveTrackingLink(data);
  const reverseCourier = data.courier || (isVelocity ? 'Velocity Reverse' : 'Delhivery Surface Reverse');
  const reverseBrand = isVelocity ? 'Velocity' : 'Delhivery';
  const safeOrderName = escapeEmailHtml(data.orderName);
  const safeCustomerName = escapeEmailHtml(data.customerName || 'Valued Customer');
  const isExchange = Boolean(data.isExchange);
  const actionNoun = isExchange ? 'Exchange' : 'Return';

  const subject = `${actionNoun} Pickup Scheduled · Order ${data.orderName}`;
  const preheader = `Your ${actionNoun.toLowerCase()} for order ${data.orderName} is approved. ${reverseBrand} pickup is scheduled.`;

  const detailRows: Array<{ label: string; value: string; mono?: boolean; highlight?: string }> = [
    { label: 'Return AWB', value: escapeEmailHtml(data.waybillNumber || 'Assigned at pickup'), mono: true },
    { label: 'Courier Partner', value: escapeEmailHtml(reverseCourier), highlight: '#5b21b6' },
    { label: `${actionNoun} Reason`, value: escapeEmailHtml(data.returnReason || 'Size / Return Request') },
  ];
  if (isExchange && (data.exchangeTitle || data.exchangeSku)) {
    detailRows.push({
      label: 'Replacement Item',
      value: escapeEmailHtml([data.exchangeTitle, data.exchangeSku ? `(${data.exchangeSku})` : ''].filter(Boolean).join(' ')),
    });
  }
  detailRows.push({
    label: 'Pickup Address',
    value: escapeEmailHtml(data.customerAddress || 'Your registered delivery address'),
  });

  const content = `
    ${renderStatusBanner({
      eyebrow: `${actionNoun} Confirmed`,
      title: `${actionNoun} Pickup Scheduled`,
      subtitle: `${reverseCourier} will collect your parcel within 24–48 business hours.`,
      bg: '#f5f3ff',
      border: '#ddd6fe',
      eyebrowColor: '#6d28d9',
      titleColor: '#4c1d95',
      subColor: '#5b21b6',
    })}

    <p class="email-text" style="margin: 0 0 10px 0; font-size: 15px; font-weight: 700; color: #0f172a;">
      Hi ${safeCustomerName},
    </p>
    <p class="email-text" style="margin: 0 0 20px 0; font-size: 13.5px; line-height: 1.6; color: #334155;">
      Your ${actionNoun.toLowerCase()} request for order <strong>${safeOrderName}</strong> has been created and approved. Here are the reverse pickup details and the item scheduled for collection.
    </p>

    ${renderStepProgress([
      { label: 'Pickup Scheduled', state: 'active' },
      { label: 'Quality Check', state: 'pending' },
      { label: isExchange ? 'Replacement Sent' : 'Refund Issued', state: 'pending' },
    ])}

    ${renderDetailCard('Reverse Pickup Details', detailRows, '#ddd6fe')}

    ${renderItemsSummary(data.items, data.totalAmount, {
      heading: isExchange ? 'Item Being Returned for Exchange' : 'Returned Item(s)',
      totalLabel: isExchange ? 'Order Value' : 'Estimated Refund Value',
    })}

    <table role="presentation" class="email-tone-purple" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #faf5ff; border: 1px solid #e9d5ff; border-radius: 10px; margin: 22px 0;">
      <tr>
        <td style="padding: 16px 20px;">
          <div class="email-tone-purple-title" style="font-size: 12px; font-weight: 700; color: #5b21b6; margin-bottom: 8px;">
            Quick Handover Checklist
          </div>
          <table role="presentation" class="email-tone-purple-sub" border="0" cellpadding="0" cellspacing="0" width="100%" style="font-size: 12.5px; color: #4c1d95; line-height: 1.55;">
            <tr>
              <td width="20" valign="top" style="font-weight: 700; padding-bottom: 6px;">1.</td>
              <td style="padding-bottom: 6px;">Keep the garment neatly folded in its original polybag with all brand tags attached.</td>
            </tr>
            <tr>
              <td width="20" valign="top" style="font-weight: 700; padding-bottom: 6px;">2.</td>
              <td style="padding-bottom: 6px;">The ${reverseBrand} executive will scan the item and provide a pickup confirmation receipt.</td>
            </tr>
            <tr>
              <td width="20" valign="top" style="font-weight: 700;">3.</td>
              <td>Once received and checked at our Surat hub, your ${isExchange ? 'replacement order is dispatched promptly' : 'refund is initiated to your original payment source'}.</td>
            </tr>
          </table>
        </td>
      </tr>
    </table>

    ${
      data.trackingUrl || data.waybillNumber
        ? `<div style="text-align: center; margin: 22px 0 4px 0;">
            ${renderPrimaryButton(`Track ${actionNoun} Pickup →`, trackingUrl, BRAND_NAVY)}
          </div>`
        : ''
    }
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: `${actionNoun} Scheduled`,
      badgeBg: '#f5f3ff',
      badgeColor: '#5b21b6',
      badgeBorder: '#ddd6fe',
    }),
  };
}

/** 3. REFUND PROCESSED RECEIPT (with Bank RRN/ARN, Source & Product Images) */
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
    (data.paymentMethod && !/^(cod|cash)/i.test(data.paymentMethod)
      ? `Original Payment Method (${data.paymentMethod})`
      : 'Original Payment Method');
  const safeSource = escapeEmailHtml(resolvedSource);
  const safeWaybill = escapeEmailHtml(data.returnWaybill || data.waybillNumber || '');
  const context = data.refundContext || 'RETURN';
  const isManualCod = context === 'MANUAL_COD' || data.refundGatewayStatus === 'MANUAL_RECORDED';
  const isCredited =
    Boolean(safeRrn || safeArn) ||
    ['CREDITED', 'SETTLED', 'MANUAL_RECORDED'].includes(String(data.refundGatewayStatus || '').toUpperCase());

  const dateDisplay = formatDateIst(data.refundProcessedAt);

  const subject = safeRrn
    ? `Refund Processed: ₹${refundFormatted} (RRN ${data.refundRrn}) · Order ${data.orderName}`
    : `Refund Processed: ₹${refundFormatted} · Order ${data.orderName}`;

  const primaryRefLabel = safeRrn
    ? `Refund RRN: ${safeRrn}`
    : safeArn
      ? `Refund ARN: ${safeArn}`
      : safeRefundId
        ? `Refund ID: ${safeRefundId}`
        : `Order ${safeOrderName}`;
  const preheader = `Refund of ₹${refundFormatted} for order ${safeOrderName} sent to ${safeSource}. ${primaryRefLabel}.`;

  const bannerTitle = isCredited
    ? isManualCod
      ? 'COD Refund Transferred'
      : 'Refund Processed & Confirmed'
    : 'Refund Initiated';
  const bannerSub =
    context === 'RTO'
      ? 'Your undelivered parcel arrived back at our Surat hub. Funds have been released.'
      : context === 'MANUAL_COD'
        ? 'Your manual refund has been remitted directly to your bank or UPI account.'
        : context === 'ORDER'
          ? 'Your refund has been routed to your original payment source.'
          : 'Your returned item cleared quality inspection. Funds have been released.';

  const introText =
    context === 'RTO'
      ? `Your undelivered package for order <strong>${safeOrderName}</strong> returned to our Surat hub. We have processed your refund of <strong>&#8377;${refundFormatted}</strong> to <strong>${safeSource}</strong>.`
      : context === 'MANUAL_COD'
        ? `We have transferred your refund of <strong>&#8377;${refundFormatted}</strong> for order <strong>${safeOrderName}</strong> via <strong>${safeSource}</strong>. Please keep the reference below for your records.`
        : context === 'ORDER'
          ? `We have processed a refund of <strong>&#8377;${refundFormatted}</strong> for order <strong>${safeOrderName}</strong> back to <strong>${safeSource}</strong>.`
          : `Your return for order <strong>${safeOrderName}</strong> arrived safely at our Surat hub and cleared quality inspection. We have processed your refund of <strong>&#8377;${refundFormatted}</strong> to <strong>${safeSource}</strong>.`;

  const statusText = isManualCod
    ? 'Transferred Directly'
    : isCredited
      ? 'Credited / Confirmed by Gateway'
      : 'Initiated (Bank RRN Generating)';

  const refHighlightBox =
    safeRrn || safeArn
      ? `
      <table role="presentation" class="email-tone-green" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f0fdf4; border: 1.5px solid #34d399; border-radius: 10px; margin-bottom: 20px;">
        <tr>
          <td style="padding: 14px 18px;">
            <div class="email-tone-green-title" style="font-size: 11px; font-weight: 700; letter-spacing: 0.7px; text-transform: uppercase; color: #047857; margin-bottom: 6px;">
              Bank / Gateway Tracking Reference
            </div>
            <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
              ${renderKeyValueRows([
                ...(safeRrn ? [{ label: isManualCod ? 'Bank UTR / UPI RRN' : 'Bank / UPI Refund RRN', value: safeRrn, mono: true, highlight: '#065f46' }] : []),
                ...(safeArn ? [{ label: 'Gateway Refund ARN', value: safeArn, mono: true, highlight: '#0f172a' }] : []),
              ])}
            </table>
          </td>
        </tr>
      </table>`
      : '';

  const receiptRows: Array<{ label: string; value: string; mono?: boolean; highlight?: string }> = [
    { label: 'Refunded Amount', value: `&#8377;${refundFormatted}`, highlight: '#059669' },
    { label: 'Credited To', value: safeSource, highlight: BRAND_NAVY },
    { label: 'Refund Status', value: statusText, highlight: '#065f46' },
    ...(safeRrn
      ? [{ label: isManualCod ? 'Bank UTR / RRN' : 'Refund RRN', value: safeRrn, mono: true, highlight: '#065f46' }]
      : !isManualCod
        ? [{ label: 'Refund RRN', value: 'Generating via bank network (emailed once confirmed)', highlight: '#92400e' }]
        : []),
    ...(safeArn ? [{ label: 'Gateway Refund ARN', value: safeArn, mono: true }] : []),
    ...(safeRefundId ? [{ label: 'Shopify Refund ID', value: safeRefundId, mono: true }] : []),
    ...(safeWaybill ? [{ label: 'Return AWB', value: safeWaybill, mono: true }] : []),
    ...(context === 'RETURN'
      ? [{ label: 'Quality Check', value: data.qcStatus === 'PARTIAL' ? 'Approved (Partial Return)' : 'Passed & Approved', highlight: '#065f46' }]
      : []),
    { label: 'Refund Date', value: dateDisplay },
    { label: 'Credit Timeline', value: escapeEmailHtml(data.settlementTimeline || resolveRefundCreditTimeline(resolvedSource)), highlight: '#047857' },
  ];

  const quoteParts: string[] = [];
  if (safeRrn) quoteParts.push(`<strong>${isManualCod ? 'Bank UTR / RRN' : 'Refund RRN'}: ${safeRrn}</strong>`);
  if (safeArn) quoteParts.push(`<strong>Refund ARN: ${safeArn}</strong>`);
  if (safeRefundId) quoteParts.push(`<strong>Refund ID: ${safeRefundId}</strong>`);
  const quoteSummary = quoteParts.length > 0 ? quoteParts.join(' &middot; ') : `<strong>Order ${safeOrderName}</strong>`;

  const content = `
    ${renderStatusBanner({
      eyebrow: 'Refund Receipt',
      title: bannerTitle,
      subtitle: bannerSub,
      bg: '#ecfdf5',
      border: '#a7f3d0',
      eyebrowColor: '#047857',
      titleColor: '#065f46',
      subColor: '#047857',
    })}

    <p class="email-text" style="margin: 0 0 10px 0; font-size: 15px; font-weight: 700; color: #0f172a;">
      Hi ${safeCustomerName},
    </p>
    <p class="email-text" style="margin: 0 0 20px 0; font-size: 13.5px; line-height: 1.6; color: #334155;">
      ${introText}
    </p>

    ${refHighlightBox}
    ${renderDetailCard(`Official Refund Summary · ${dateDisplay}`, receiptRows, '#a7f3d0')}

    <table role="presentation" class="email-tone-green" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f0fdf4; border-left: 4px solid #059669; border-radius: 6px; margin-bottom: 22px;">
      <tr>
        <td class="email-tone-green-sub" style="padding: 12px 16px; font-size: 12.5px; color: #166534; line-height: 1.55;">
          <strong>How to track this credit:</strong> Search your UPI or bank statement using ${quoteSummary}. Reply to this email if you need assistance.
        </td>
      </tr>
    </table>

    ${renderItemsSummary(data.items, numericAmount, { heading: 'Refunded Item(s)', totalLabel: 'Refund Total' })}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'Refund Receipt',
      badgeBg: '#ecfdf5',
      badgeColor: '#065f46',
      badgeBorder: '#a7f3d0',
    }),
  };
}

/** 3b. REFUND RRN / CREDIT CONFIRMATION */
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
  const dateDisplay = formatDateIst(data.refundProcessedAt);

  const subject = safeRrn
    ? `Refund Credited · Bank RRN ${data.refundRrn} for Order ${data.orderName} · Youthnic`
    : safeArn
      ? `Refund Credited · Ref ${data.refundArn} for Order ${data.orderName} · Youthnic`
      : `Refund Credit Confirmed for Order ${data.orderName} · Youthnic`;

  const preheader = `Bank confirmation received for your ₹${refundFormatted} refund on order ${safeOrderName} to ${safeSource}.${safeRrn ? ` Refund RRN: ${safeRrn}.` : ''}${safeArn ? ` Refund ARN: ${safeArn}.` : ''}`;

  const content = `
    ${renderStatusBanner({
      eyebrow: 'Bank Confirmation',
      title: 'Refund Credited · Reference Confirmed',
      subtitle: `Your payment gateway confirmed credit to ${safeSource}.`,
      bg: '#ecfdf5',
      border: '#6ee7b7',
      eyebrowColor: '#047857',
      titleColor: '#065f46',
      subColor: '#047857',
    })}

    <p class="email-text" style="margin: 0 0 10px 0; font-size: 15px; font-weight: 700; color: #0f172a;">
      Hi ${safeCustomerName},
    </p>
    <p class="email-text" style="margin: 0 0 20px 0; font-size: 13.5px; line-height: 1.6; color: #334155;">
      Your refund of <strong>&#8377;${refundFormatted}</strong> for order <strong>${safeOrderName}</strong> is confirmed as credited to <strong>${safeSource}</strong>.
    </p>

    ${renderDetailCard(
      'Official Bank Credit Reference',
      [
        ...(safeRrn ? [{ label: 'Bank / UPI Refund RRN', value: safeRrn, mono: true, highlight: '#065f46' }] : []),
        ...(safeArn ? [{ label: 'Gateway Refund ARN', value: safeArn, mono: true }] : []),
        { label: 'Refunded Amount', value: `&#8377;${refundFormatted}`, highlight: '#059669' },
        { label: 'Credited Source', value: safeSource, highlight: BRAND_NAVY },
        ...(safeRefundId ? [{ label: 'Shopify Refund ID', value: safeRefundId, mono: true }] : []),
        { label: 'Refund Date', value: dateDisplay },
      ],
      '#34d399'
    )}

    <table role="presentation" class="email-subcard" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f8fafc; border-left: 4px solid ${BRAND_NAVY}; border-radius: 6px; margin-bottom: 22px;">
      <tr>
        <td class="email-text" style="padding: 12px 16px; font-size: 12.5px; color: #334155; line-height: 1.55;">
          Search your bank or UPI statement for <strong>${safeRrn || safeArn || safeRefundId || safeOrderName}</strong>, or share this reference with your bank if needed.
        </td>
      </tr>
    </table>

    ${renderItemsSummary(data.items, numericAmount, { heading: 'Refunded Item(s)', totalLabel: 'Refund Total' })}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'Refund Credited',
      badgeBg: '#ecfdf5',
      badgeColor: '#065f46',
      badgeBorder: '#6ee7b7',
    }),
  };
}

/** 4. CUSTOMER SUPPORT REPLY */
export function renderSupportReplyEmail(data: EmailTemplateData): { subject: string; html: string } {
  const safeOrderName = escapeEmailHtml(data.orderName);
  const safeCustomerName = escapeEmailHtml(data.customerName || 'Valued Customer');
  const subject = data.orderName ? `Re: Order ${data.orderName} · Youthnic Support` : `Support Update · ${BRAND_NAME}`;
  const preheader = `Response from Youthnic Support regarding order ${data.orderName}.`;

  const content = `
    ${renderStatusBanner({
      eyebrow: 'Youthnic Support',
      title: 'Update on Your Inquiry',
      subtitle: `Regarding order ${safeOrderName}`,
      bg: '#f1f5f9',
      border: '#cbd5e1',
      eyebrowColor: BRAND_NAVY,
      titleColor: BRAND_NAVY,
      subColor: '#475569',
    })}

    <p class="email-text" style="margin: 0 0 12px 0; font-size: 15px; font-weight: 700; color: #0f172a;">
      Hi ${safeCustomerName},
    </p>

    <table role="presentation" class="email-subcard" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #ffffff; border: 1px solid #cbd5e1; border-radius: 10px; margin-bottom: 20px;">
      <tr>
        <td class="email-text" style="padding: 18px 20px; font-size: 14px; color: #1e293b; line-height: 1.65; white-space: pre-wrap;">${escapeEmailHtml(data.customMessage || 'Thank you for reaching out to Youthnic. Our team has reviewed your request and is happy to help.')}</td>
      </tr>
    </table>

    ${
      data.waybillNumber
        ? renderDetailCard('Quick Tracking', [
            { label: 'Courier', value: escapeEmailHtml(resolveTrackingLink(data).courierName) },
            { label: 'AWB Number', value: escapeEmailHtml(data.waybillNumber), mono: true },
          ]) +
          `<div style="text-align: center; margin-bottom: 22px;">
            ${renderPrimaryButton('Track Shipment Live →', resolveTrackingLink(data).url, BRAND_NAVY)}
          </div>`
        : ''
    }

    ${data.items && data.items.length > 0 ? renderItemsSummary(data.items, data.totalAmount) : ''}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'Support Reply',
      badgeBg: '#eff6ff',
      badgeColor: '#1e3a8a',
      badgeBorder: '#bfdbfe',
    }),
  };
}

/** 5. RETURN RECEIVED */
export function renderReturnReceivedEmail(data: EmailTemplateData): { subject: string; html: string } {
  const safeOrderName = escapeEmailHtml(data.orderName);
  const safeCustomerName = escapeEmailHtml(data.customerName || 'Valued Customer');
  const subject = `Return Received at Surat Hub · Order ${data.orderName}`;
  const preheader = `We received your return for order ${data.orderName}. Quality check is now in progress.`;

  const content = `
    ${renderStatusBanner({
      eyebrow: 'Warehouse Check-In',
      title: 'Return Parcel Received',
      subtitle: 'Our team is now completing the quality check at our Surat hub.',
      bg: '#ecfdf5',
      border: '#a7f3d0',
      eyebrowColor: '#047857',
      titleColor: '#065f46',
      subColor: '#047857',
    })}

    ${renderStepProgress([
      { label: 'Pickup Completed', state: 'done' },
      { label: 'Quality Check', state: 'active' },
      { label: 'Refund Issued', state: 'pending' },
    ])}

    <p class="email-text" style="margin: 0 0 10px 0; font-size: 15px; font-weight: 700; color: #0f172a;">
      Hi ${safeCustomerName},
    </p>
    <p class="email-text" style="margin: 0 0 20px 0; font-size: 13.5px; line-height: 1.6; color: #334155;">
      Your returned parcel for order <strong>${safeOrderName}</strong> has arrived safely at our Surat hub. Our quality team will inspect it within 24 hours, and once approved your refund will be issued directly to your original payment source.
    </p>

    ${renderItemsSummary(data.items, data.totalAmount, { heading: 'Returned Item(s)', totalLabel: 'Estimated Refund Value' })}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'Return Received',
      badgeBg: '#ecfdf5',
      badgeColor: '#065f46',
      badgeBorder: '#a7f3d0',
    }),
  };
}

/** 6. DISPATCH SLA DELAY */
export function renderDispatchDelayEmail(data: EmailTemplateData): { subject: string; html: string } {
  const safeOrderName = escapeEmailHtml(data.orderName);
  const safeCustomerName = escapeEmailHtml(data.customerName || 'Customer');
  const subject = `Dispatch Update · Order ${data.orderName}`;
  const preheader = `Your order ${data.orderName} is completing final quality inspection before dispatch.`;

  const content = `
    ${renderStatusBanner({
      eyebrow: 'Dispatch Update',
      title: 'Quality Check in Progress',
      subtitle: 'Every garment passes a final inspection at our Surat hub before leaving.',
      bg: '#f5f3ff',
      border: '#ddd6fe',
      eyebrowColor: '#6d28d9',
      titleColor: '#4c1d95',
      subColor: '#5b21b6',
    })}

    <p class="email-text" style="margin: 0 0 10px 0; font-size: 15px; font-weight: 700; color: #0f172a;">
      Hi ${safeCustomerName},
    </p>
    <p class="email-text" style="margin: 0 0 20px 0; font-size: 13.5px; line-height: 1.6; color: #334155;">
      Thank you for your patience on order <strong>${safeOrderName}</strong>. Our specialists are completing finishing and packing checks so your pieces arrive ready to wear.
    </p>

    ${renderDetailCard('Dispatch Schedule', [
      { label: 'Current Stage', value: 'Final Quality Check &amp; Packing', highlight: '#5b21b6' },
      { label: 'Origin Hub', value: 'Surat, Gujarat' },
      { label: 'Expected Dispatch', value: escapeEmailHtml(data.newEstimatedDelivery || 'Within 24–36 hours'), highlight: '#059669' },
    ])}

    ${renderItemsSummary(data.items, data.totalAmount)}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'Dispatch Update',
      badgeBg: '#f5f3ff',
      badgeColor: '#5b21b6',
      badgeBorder: '#ddd6fe',
    }),
  };
}

/** 7. IN-TRANSIT UPDATE */
export function renderInTransitEmail(data: EmailTemplateData): { subject: string; html: string } {
  const { url: trackingUrl, courierName, isVelocity } = resolveTrackingLink(data);
  const safeOrderName = escapeEmailHtml(data.orderName);
  const subject = `Order ${data.orderName} is on Its Way`;
  const preheader = `Order ${data.orderName} departed Surat and is in transit with ${courierName}.`;

  const content = `
    ${renderStatusBanner({
      eyebrow: 'In Transit',
      title: 'Your Package Is on the Move',
      subtitle: `Order ${safeOrderName} departed our Surat hub and is en route to you.`,
      bg: '#eff6ff',
      border: '#bfdbfe',
      eyebrowColor: '#1d4ed8',
      titleColor: BRAND_NAVY,
      subColor: '#334155',
      center: true,
    })}

    ${renderStepProgress([
      { label: 'Packed', state: 'done' },
      { label: 'In Transit', state: 'active' },
      { label: 'Delivered', state: 'pending' },
    ])}

    ${renderDetailCard('Live Tracking Details', [
      { label: 'AWB Tracking', value: escapeEmailHtml(data.waybillNumber || '—'), mono: true },
      { label: 'Courier', value: escapeEmailHtml(courierName) },
      { label: 'Latest Hub', value: escapeEmailHtml(data.currentLocation || 'In Transit'), highlight: '#1d4ed8' },
    ])}

    <div style="text-align: center; margin: 22px 0 22px 0;">
      ${renderPrimaryButton('Track Shipment Live →', trackingUrl, BRAND_NAVY)}
      <div class="email-muted" style="font-size: 11px; color: #64748b; margin-top: 8px;">
        Live tracking powered by ${isVelocity ? 'Velocity Shipping' : 'Delhivery Express'}
      </div>
    </div>

    ${renderItemsSummary(data.items, data.totalAmount)}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'In Transit',
      badgeBg: '#eff6ff',
      badgeColor: '#1d4ed8',
      badgeBorder: '#bfdbfe',
    }),
  };
}

/** 8. OUT FOR DELIVERY */
export function renderOutForDeliveryEmail(data: EmailTemplateData): { subject: string; html: string } {
  const { url: trackingUrl, isVelocity } = resolveTrackingLink(data);
  const courierLabel = isVelocity ? 'Velocity' : 'Delhivery';
  const courierFull = isVelocity ? 'Velocity Shipping' : 'Delhivery Express';
  const isCod = Boolean(data.paymentMethod?.toLowerCase().includes('cod'));
  const subject = `Out for Delivery Today · Order ${data.orderName}`;
  const preheader = `Order ${data.orderName} is out for delivery today with ${courierFull}.`;

  const codBlock = isCod
    ? `
    <table role="presentation" class="email-tone-amber" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #fffbeb; border: 1.5px dashed #f59e0b; border-radius: 10px; margin-bottom: 20px;">
      <tr>
        <td align="center" style="padding: 16px 20px;">
          <div class="email-tone-amber-sub" style="font-size: 11px; font-weight: 700; letter-spacing: 0.7px; text-transform: uppercase; color: #b45309;">
            Pay on Delivery
          </div>
          <div class="email-tone-amber-title" style="font-size: 24px; font-weight: 800; color: #78350f; margin: 4px 0;">
            &#8377;${formatInrAmount(data.totalAmount || 0)}
          </div>
          <div class="email-tone-amber-sub" style="font-size: 12.5px; color: #92400e;">
            Please keep the payable amount ready via UPI or exact change for the delivery executive.
          </div>
        </td>
      </tr>
    </table>`
    : '';

  const content = `
    ${renderStatusBanner({
      eyebrow: 'Arriving Today',
      title: 'Out for Delivery',
      subtitle: `The ${courierLabel} delivery executive will arrive at your address today.`,
      bg: '#ecfdf5',
      border: '#a7f3d0',
      eyebrowColor: '#047857',
      titleColor: '#065f46',
      subColor: '#047857',
      center: true,
    })}

    ${codBlock}

    ${renderDetailCard('Delivery Details', [
      { label: 'Order', value: escapeEmailHtml(data.orderName) },
      { label: 'Courier', value: courierFull },
      { label: 'Delivery Address', value: escapeEmailHtml(data.customerAddress || 'Your address on record') },
    ])}

    <div style="text-align: center; margin: 22px 0 22px 0;">
      ${renderPrimaryButton('View Delivery Status →', trackingUrl, '#065f46')}
    </div>

    ${renderItemsSummary(data.items, data.totalAmount)}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'Arriving Today',
      badgeBg: '#ecfdf5',
      badgeColor: '#065f46',
      badgeBorder: '#a7f3d0',
    }),
  };
}

/** 9. NDR / DELIVERY ATTEMPT UNSUCCESSFUL */
export function renderNdrEmail(data: EmailTemplateData): { subject: string; html: string } {
  const { url: trackingUrl, courierName } = resolveTrackingLink(data);
  const safeOrderName = escapeEmailHtml(data.orderName);
  const safeCustomerName = escapeEmailHtml(data.customerName || 'Customer');
  const subject = `Delivery Attempt Unsuccessful · Order ${data.orderName}`;
  const preheader = `${courierName} could not complete delivery today. Confirm your details to schedule a re-attempt.`;

  const content = `
    ${renderStatusBanner({
      eyebrow: 'Action Needed',
      title: 'Delivery Attempt Unsuccessful',
      subtitle: `Reason: ${escapeEmailHtml(data.delayReason || 'Customer unavailable or phone unanswered')}.`,
      bg: '#fef2f2',
      border: '#fecaca',
      eyebrowColor: '#b91c1c',
      titleColor: '#991b1b',
      subColor: '#b91c1c',
    })}

    <p class="email-text" style="margin: 0 0 18px 0; font-size: 13.5px; line-height: 1.6; color: #334155;">
      Hi ${safeCustomerName}, ${courierName} attempted to deliver your order <strong>${safeOrderName}</strong> today but could not complete the handover. Please confirm your address or request a re-attempt to prevent the parcel from returning to Surat.
    </p>

    ${
      data.waybillNumber
        ? renderDetailCard('Shipment Reference', [
            { label: 'AWB Tracking', value: escapeEmailHtml(data.waybillNumber), mono: true },
            { label: 'Courier', value: escapeEmailHtml(courierName) },
          ])
        : ''
    }

    <div style="text-align: center; margin: 22px 0 20px 0;">
      ${renderPrimaryButton('Confirm Address &amp; Request Re-Attempt →', data.actionUrl || trackingUrl, '#991b1b')}
    </div>

    <div class="email-subcard email-text" style="background-color: #f8fafc; border: 1px solid #e5e7eb; border-radius: 8px; padding: 12px 16px; font-size: 12.5px; color: #475569; line-height: 1.5;">
      Need help right away? Reply to this email or message us on WhatsApp at <strong>${SUPPORT_PHONE}</strong> with your preferred delivery slot.
    </div>

    ${renderItemsSummary(data.items, data.totalAmount)}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'Action Needed',
      badgeBg: '#fef2f2',
      badgeColor: '#991b1b',
      badgeBorder: '#fecaca',
    }),
  };
}

/** 10. DELIVERED */
export function renderDeliveredEmail(data: EmailTemplateData): { subject: string; html: string } {
  const { courierName } = resolveTrackingLink(data);
  const safeOrderName = escapeEmailHtml(data.orderName);
  const subject = `Order Delivered · ${data.orderName}`;
  const preheader = `Order ${data.orderName} has been delivered by ${courierName}. Easy 7-day size exchange available.`;
  const exchangeUrl = `https://wa.me/917984984563?text=${encodeURIComponent(`Hi Youthnic, I would like to request a size exchange for order ${data.orderName}`)}`;

  const content = `
    ${renderStatusBanner({
      eyebrow: 'Delivered',
      title: 'Your Package Has Arrived',
      subtitle: `Order ${safeOrderName} was successfully delivered by ${courierName}.`,
      bg: '#ecfdf5',
      border: '#a7f3d0',
      eyebrowColor: '#047857',
      titleColor: '#065f46',
      subColor: '#047857',
      center: true,
    })}

    ${renderStepProgress([
      { label: 'Packed', state: 'done' },
      { label: 'In Transit', state: 'done' },
      { label: 'Delivered', state: 'done' },
    ])}

    <table role="presentation" class="email-subcard" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f8fafc; border: 1px solid #e5e7eb; border-radius: 10px; margin-bottom: 22px;">
      <tr>
        <td align="center" style="padding: 18px 20px;">
          <div class="email-text" style="font-size: 14px; font-weight: 700; color: ${BRAND_NAVY};">Easy 7-Day Size Exchange</div>
          <div class="email-muted" style="font-size: 12.5px; color: #64748b; margin: 4px 0 14px 0;">
            Need a different fit? Our team can arrange a quick size swap for you.
          </div>
          ${renderPrimaryButton('Request Exchange on WhatsApp →', exchangeUrl, BRAND_NAVY)}
        </td>
      </tr>
    </table>

    ${renderItemsSummary(data.items, data.totalAmount)}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'Delivered',
      badgeBg: '#ecfdf5',
      badgeColor: '#065f46',
      badgeBorder: '#a7f3d0',
    }),
  };
}

/** 11. ORDER CONFIRMED */
export function renderOrderConfirmedEmail(data: EmailTemplateData): { subject: string; html: string } {
  const safeOrderName = escapeEmailHtml(data.orderName);
  const safeCustomerName = escapeEmailHtml(data.customerName || 'Customer');
  const subject = `Order Confirmed · ${data.orderName}`;
  const preheader = `Thank you for ordering from Youthnic. Order ${data.orderName} is confirmed and being prepared.`;

  const content = `
    ${renderStatusBanner({
      eyebrow: 'Order Confirmed',
      title: `Thank You, ${safeCustomerName}`,
      subtitle: `Order ${safeOrderName} is confirmed and queued for dispatch from Surat.`,
      bg: '#f8fafc',
      border: '#cbd5e1',
      eyebrowColor: BRAND_NAVY,
      titleColor: BRAND_NAVY,
      subColor: '#475569',
    })}

    ${renderDetailCard('Order Summary', [
      { label: 'Order Number', value: safeOrderName },
      { label: 'Payment Mode', value: escapeEmailHtml(data.paymentMethod || 'Prepaid') },
      { label: 'Shipping To', value: escapeEmailHtml(data.customerAddress || 'India') },
    ])}

    ${renderItemsSummary(data.items, data.totalAmount)}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: 'Order Confirmed',
      badgeBg: '#f1f5f9',
      badgeColor: BRAND_NAVY,
      badgeBorder: '#cbd5e1',
    }),
  };
}

/** 12. CUSTOM EMAIL */
export function renderCustomEmail(data: EmailTemplateData): { subject: string; html: string } {
  const safeCustomerName = escapeEmailHtml(data.customerName || 'Customer');
  const subject = data.orderName ? `Update on Order ${data.orderName} · Youthnic` : `Message from ${BRAND_NAME}`;
  const preheader = data.customMessage?.slice(0, 100) || `Order update from ${BRAND_NAME}`;

  const content = `
    <p class="email-text" style="margin: 0 0 12px 0; font-size: 16px; font-weight: 700; color: ${BRAND_NAVY};">
      Hi ${safeCustomerName},
    </p>
    <div class="email-text" style="font-size: 14px; line-height: 1.65; color: #334155; margin-bottom: 22px;">
      ${data.customHtml ? data.customHtml : `<div style="white-space: pre-line;">${escapeEmailHtml(data.customMessage || 'Thank you for shopping with Youthnic.')}</div>`}
    </div>

    ${
      data.actionUrl
        ? `<div style="text-align: center; margin: 22px 0 22px 0;">
            ${renderPrimaryButton('View Details →', data.actionUrl, BRAND_NAVY)}
          </div>`
        : ''
    }

    ${data.items && data.items.length > 0 ? renderItemsSummary(data.items, data.totalAmount) : ''}
  `;

  return {
    subject,
    html: baseEmailLayout(content, preheader, {
      badgeText: data.badgeText || 'Order Update',
    }),
  };
}
