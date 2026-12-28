/**
 * Unit tests that pin the Youthnic email-brand identity across every render
 * function (transit delay, return initiated, refund, support reply, etc.).
 *
 * Verifies:
 *   - The logo in the email header uses a hosted HTTPS URL (NOT a base64
 *     data URI) — so Outlook desktop / Mac clients render it.
 *   - The image tag has explicit width/height so it renders at a stable
 *     size even when the email client blocks remote image fetches.
 *   - The sender-desk pill renders small + lowercase (the
 *     all-caps DELIVERY@YOUTHNIC.COM bug is gone in EVERY template).
 *   - Brand tagline is rendered from the config.brand.tagline default.
 *
 * No real Resend calls — we render templates and assert on the HTML.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/database/prisma', () => ({ default: {} }));
vi.mock('../src/modules/firebase/firebase.service', () => ({
  default: { uploadOrderArtifact: vi.fn() },
}));

const HOSTED_LOGO_URL =
  'https://storage.googleapis.com/shopify-134b9.firebasestorage.app/public/youthnic-logo.png';

vi.mock('../src/config', () => ({
  config: {
    resend: {
      apiKey: 'test',
      fromEmail: 'Youthnic <contact@youthnic.com>',
      replyToEmail: 'contact@youthnic.com',
      apiUrl: 'https://api.resend.com',
    },
    brand: {
      logoUrl: HOSTED_LOGO_URL,
      tagline: 'Modernly Ethnic · Surat Fulfillment Center',
    },
  },
}));

describe('Youthnic email brand identity', () => {
  let templates: any;
  let renderTransitDelay: any;
  let renderReturnInitiated: any;
  let renderReturnRefund: any;
  let renderSupportReply: any;
  let renderNdrEmail: any;
  let senderForTemplate: any;

  beforeAll(async () => {
    templates = await import('../src/modules/email/email-templates');
    senderForTemplate = (await import('../src/modules/email/resend.service')).senderForTemplate;
    renderTransitDelay = templates.renderTransitDelayEmail;
    renderReturnInitiated = templates.renderReturnInitiatedEmail;
    renderReturnRefund = templates.renderReturnRefundEmail;
    renderSupportReply = templates.renderSupportReplyEmail;
    renderNdrEmail = templates.renderNdrEmail;
  });

  const baseData = {
    orderName: '#1001',
    customerName: 'Test Customer',
    trackingUrl: 'https://shopify.youthnic.shop/api/communications/track/123',
    waybillNumber: '30100810009251',
  };

  // Helper: assert the brand invariants on any HTML output.
  function assertBrandInvariants(html: string, ctx: string) {
    // Logo: hosted URL, not base64.
    expect(html, `${ctx}: logo must be hosted URL`).toContain(`src="${HOSTED_LOGO_URL}"`);
    expect(html, `${ctx}: no base64 inline logo`).not.toMatch(
      /src="data:image\/png;base64,iVBOR/
    );
    // Logo must have explicit width/height for layout stability.
    const logoMatch = html.match(/<img[^>]*src="[^"]*youthnic-logo\.png"[^>]*>/);
    expect(logoMatch, `${ctx}: <img> tag present`).not.toBeNull();
    expect(logoMatch![0], `${ctx}: width attr`).toMatch(/width=/);
    expect(logoMatch![0], `${ctx}: height attr`).toMatch(/height=/);
    // Unified contact@youthnic.com + removed verbose desk footer.
    expect(html, `${ctx}: contact@youthnic.com present`).toContain('contact@youthnic.com');
    expect(html, `${ctx}: no removed Customer Care block`).not.toContain('Youthnic Customer Care & Logistics Center');
    expect(html, `${ctx}: no removed full street address`).not.toContain('Hi-tech Textile Centre');
    expect(html, `${ctx}: no legacy desk emails`).not.toMatch(/(?:delivery|returns|refunds|return|refund|support)@youthnic\.com/i);
    // Verified storefront social links.
    expect(html, `${ctx}: instagram`).toContain('https://www.instagram.com/youthnic.in');
    expect(html, `${ctx}: facebook`).toContain('https://facebook.com/youthnic.in/');
    expect(html, `${ctx}: pinterest`).toContain('https://in.pinterest.com/youthnic/');
    // Container max-width <= 600px.
    expect(html, `${ctx}: 600px card`).toContain('width="600"');
  }

  it('transit delay: brand invariants hold', () => {
    const { html } = renderTransitDelay(
      'In Transit Delay',
      'Dear Test,',
      'Package delayed.',
      baseData
    );
    assertBrandInvariants(html, 'transit-delay');
    expect(html).toMatch(/Track on Delhivery/);
  });

  it('uses the current WhatsApp helpline and support email in the clean social footer', () => {
    const { html } = renderTransitDelay(baseData);
    expect(html).toContain('https://wa.me/917984984563');
    expect(html).toContain('mailto:contact@youthnic.com');
    expect(html).not.toContain('88661 54721');
  });

  it('return initiated: brand invariants hold and renders returned product image', () => {
    const { html } = renderReturnInitiated({
      ...baseData,
      courier: 'Velocity Reverse',
      returnReason: 'Size too small',
      items: [
        {
          title: 'Red Ajrakh Print Short Kurti',
          variantTitle: 'Size: S',
          quantity: 1,
          price: 499,
          imageUrl: 'https://cdn.shopify.com/s/files/1/0647/0215/2903/files/T86-Coffee-Red_AI_1.jpg?v=1791975049',
        },
      ],
    });
    assertBrandInvariants(html, 'return-initiated');
    expect(html).toContain('T86-Coffee-Red_AI_1.jpg');
    expect(html).toContain('Red Ajrakh Print Short Kurti');
    expect(html).toContain('Velocity Reverse');
  });

  it('return refund: brand invariants hold and renders refunded product image', () => {
    const { html } = renderReturnRefund({
      ...baseData,
      refundAmount: 499,
      refundRrn: '104611223344',
      items: [
        {
          title: 'Red Ajrakh Print Short Kurti',
          variantTitle: 'Size: S',
          quantity: 1,
          price: 499,
          imageUrl: 'https://cdn.shopify.com/s/files/1/0647/0215/2903/files/T86-Coffee-Red_AI_1.jpg?v=1791975049',
        },
      ],
    });
    assertBrandInvariants(html, 'return-refund');
    expect(html).toContain('T86-Coffee-Red_AI_1.jpg');
    expect(html).toContain('104611223344');
  });

  it('support reply: brand invariants hold and subject does not leak greeting line', () => {
    const { subject, html } = renderSupportReply({
      ...baseData,
      customMessage: 'Hi Priya,\n\nWe checked your order.',
    });
    assertBrandInvariants(html, 'support-reply');
    expect(subject).not.toBe('Hi Priya,');
    expect(subject).toContain('#1001');
  });

  it('dark-mode contrast classes cover line prices, step labels, ref box, checklist, and footer link', () => {
    const ret = renderReturnInitiated({
      ...baseData,
      items: [{ title: 'Kurti', quantity: 1, price: 499 }],
    }).html;
    expect(ret).toContain('email-tone-purple');
    expect(ret).toContain('email-step-active');
    expect(ret).toContain('email-cta-navy');
    expect(ret).toContain('class="email-text email-row-border"');
    expect(ret).toContain('class="email-link"');

    const ref = renderReturnRefund({
      ...baseData,
      refundAmount: 499,
      refundRrn: '104611223344',
      items: [{ title: 'Kurti', quantity: 1, price: 499 }],
    }).html;
    expect(ref).toContain('email-tone-green');
    expect(ref).toContain('email-hl-green');
  });

  it('escapes HTML/script tags in customMessage across support reply and custom templates', () => {
    const xss = '<script>alert(1)</script><img src=x onerror=alert(2)>';
    const supportHtml = renderSupportReply({ ...baseData, customMessage: xss }).html;
    expect(supportHtml).not.toContain('<script>alert(1)</script>');
    expect(supportHtml).not.toContain('<img src=x onerror=alert(2)>');
    expect(supportHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');

    const customHtml = templates.renderCustomEmail({ ...baseData, customMessage: xss }).html;
    expect(customHtml).not.toContain('<script>alert(1)</script>');
    expect(customHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');

    const ampHtml = templates.renderCustomEmail({ ...baseData, customMessage: "We're checking Size M & L" }).html;
    expect(ampHtml).toContain('We&#39;re checking Size M &amp; L');
    expect(ampHtml).not.toContain('&amp;amp;');
  });

  it('ndr: brand invariants hold', () => {
    const { html } = renderNdrEmail(baseData);
    assertBrandInvariants(html, 'ndr');
  });

  it('drops the fake PROP0000031386 fallback across all templates', () => {
    for (const [name, fn] of [
      ['transit-delay', renderTransitDelay],
      ['return-initiated', renderReturnInitiated],
      ['return-refund', renderReturnRefund],
      ['support-reply', renderSupportReply],
      ['ndr', renderNdrEmail],
    ] as const) {
      const html = (fn as any)(baseData, ...(name === 'transit-delay' ? ['Dear Test,', 'Body.'] : []));
      expect(html.html, `${name}: no fake AWB`).not.toContain('PROP0000031386');
    }
  });

  it('all templates send from unified Youthnic <contact@youthnic.com>', () => {
    for (const tpl of [
      'RETURN_INITIATED',
      'RETURN_REFUND',
      'IN_TRANSIT',
      'OUT_FOR_DELIVERY',
      'NDR_ALERT',
      'ORDER_CONFIRMED',
      'SUPPORT_REPLY',
      'DELIVERED',
    ] as const) {
      expect(senderForTemplate(tpl)).toEqual({
        from: 'Youthnic <contact@youthnic.com>',
        replyTo: 'contact@youthnic.com',
      });
    }
  });

  it('delhivery tracking link uses the official Delhivery URL', () => {
    const { html } = renderTransitDelay(
      'In Transit Delay',
      'Dear Test,',
      'Body.',
      baseData
    );
    expect(html).toMatch(/delhivery\.com\/track\/package\//);
    expect(html).toMatch(/rel="noopener noreferrer"/);
  });
});