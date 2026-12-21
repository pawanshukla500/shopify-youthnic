import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { getCourierLogoUrl, getPaymentLogoUrl } from '../frontend/src/shared/lib';
import {
  ALL_BRANDS,
  BRAND_CATALOG,
  BRANDFETCH_CLIENT_ID,
  getBrandDefinition,
  getBrandLogoCandidates,
  resolveBrandKey,
} from '../frontend/src/shared/brands';

describe('Brandfetch Logos & Payment Partner Mapping', () => {
  it('maps all supported couriers to their official Brandfetch logos', () => {
    expect(getCourierLogoUrl('Amazon Transportation')).toBe('/logos/amazon.svg');
    expect(getCourierLogoUrl('ATS')).toBe('/logos/amazon.svg');
    expect(getCourierLogoUrl('Velocity')).toBe('/logos/velocity.svg');
    expect(getCourierLogoUrl('Velocity (Amazon Transportation)')).toBe('/logos/amazon.svg');
    expect(getCourierLogoUrl('BlueDart Standard')).toBe('/logos/bluedart.png');
    expect(getCourierLogoUrl('Blue Dart Express')).toBe('/logos/bluedart.png');
    expect(getCourierLogoUrl('Velocity (Blue Dart)')).toBe('/logos/bluedart.png');
    expect(getCourierLogoUrl('DTDC Express')).toBe('/logos/dtdc.png');
    expect(getCourierLogoUrl('XpressBees Air')).toBe('/logos/xpressbees.png');
    expect(getCourierLogoUrl('Ekart Standard')).toBe('/logos/ekart.png');
    expect(getCourierLogoUrl('Shadowfax Standard')).toBe('/logos/shadowfax.svg');
    expect(getCourierLogoUrl('Ecom Express')).toBe('/logos/ecomexpress.svg');
    expect(getCourierLogoUrl('Delhivery Express')).toBe('/logos/delhivery.svg');
    expect(getCourierLogoUrl(null)).toBe('/logos/delhivery.svg');
  });

  it('returns theme-specific courier and payment gateway logo paths when theme is passed', () => {
    expect(getCourierLogoUrl('Delhivery Express', 'light')).toBe('/logos/delhivery-light.svg');
    expect(getCourierLogoUrl('Delhivery Express', 'dark')).toBe('/logos/delhivery-dark.svg');
    expect(getCourierLogoUrl('Amazon Transportation', 'dark')).toBe('/logos/amazon-dark.svg');
    expect(getCourierLogoUrl('Shadowfax Standard', 'light')).toBe('/logos/shadowfax.png');
    expect(getCourierLogoUrl('Shadowfax Standard', 'dark')).toBe('/logos/shadowfax.svg');

    expect(getPaymentLogoUrl('PhonePe', 'phonepe_pg', 'UPI', undefined, 'light')).toBe('/logos/phonepe-light.svg');
    expect(getPaymentLogoUrl('PhonePe', 'phonepe_pg', 'UPI', undefined, 'dark')).toBe('/logos/phonepe-dark.svg');
    expect(getPaymentLogoUrl('GoKwik', 'gokwik', 'UPI', undefined, 'light')).toBe('/logos/gokwik-light.svg');
    expect(getPaymentLogoUrl('GoKwik', 'gokwik', 'UPI', undefined, 'dark')).toBe('/logos/gokwik-dark.svg');
    expect(getPaymentLogoUrl('Easebuzz', 'easebuzz', 'UPI', undefined, 'light')).toBe('/logos/easebuzz-light.svg');
    expect(getPaymentLogoUrl('Easebuzz', 'easebuzz', 'UPI', undefined, 'dark')).toBe('/logos/easebuzz-dark.svg');
  });

  it('maps payment gateways and remittance sources to their official Brandfetch logos', () => {
    // GoKwik
    expect(getPaymentLogoUrl('GoKwik', 'gokwik', 'UPI')).toBe('/logos/gokwik.svg');
    expect(getPaymentLogoUrl(undefined, undefined, undefined, 'GoKwik')).toBe('/logos/gokwik.svg');

    // PhonePe
    expect(getPaymentLogoUrl('PhonePe', 'phonepe_pg', 'UPI')).toBe('/logos/phonepe.svg');
    expect(getPaymentLogoUrl(undefined, undefined, undefined, 'PhonePe')).toBe('/logos/phonepe.svg');

    // Velocity COD Remittance
    expect(getPaymentLogoUrl(undefined, undefined, undefined, 'Velocity')).toBe('/logos/velocity.svg');
    expect(getPaymentLogoUrl('Velocity', undefined, 'COD')).toBe('/logos/velocity.svg');

    // Easebuzz
    expect(getPaymentLogoUrl('Easebuzz', 'easebuzz', 'UPI')).toBe('/logos/easebuzz.svg');

    // Fallback
    expect(getPaymentLogoUrl('Unknown', 'manual', 'cash')).toBe(null);
  });

  it('resolves full A-Z brand catalog entries, CDN theme polarity, and local fallback files on disk', () => {
    expect(ALL_BRANDS.length).toBe(22);
    expect(resolveBrandKey('PhonePe PG')).toBe('phonepe');
    expect(resolveBrandKey('KwikEngage')).toBe('gokwik');
    expect(resolveBrandKey('Easebuzz')).toBe('easebuzz');
    expect(resolveBrandKey('Razorpay')).toBe('razorpay');
    expect(resolveBrandKey('Cashfree')).toBe('cashfree');
    expect(resolveBrandKey('Velocity (Amazon Transportation)')).toBe('amazon');
    expect(resolveBrandKey('Proship')).toBe('ekart');
    expect(resolveBrandKey('Unknown Vendor')).toBeNull();

    expect(getBrandDefinition('phonepe')?.brandfetchId).toBe('idcE0OdG8i');
    expect(getBrandDefinition('gokwik')?.brandfetchId).toBe('idOPkt8Wn5');
    expect(getBrandDefinition('easebuzz')?.brandfetchId).toBe('id1_ejsPh1');

    // Brandfetch CDN convention: light UI uses /theme/dark/, dark UI uses /theme/light/
    const gokwikLight = getBrandLogoCandidates('gokwik', 'light');
    expect(gokwikLight[0]).toBe(
      `https://cdn.brandfetch.io/gokwik.co/theme/dark/fallback/404/type/logo?c=${BRANDFETCH_CLIENT_ID}`
    );
    expect(gokwikLight).toContain('/logos/gokwik-light.svg');

    const gokwikDark = getBrandLogoCandidates('gokwik', 'dark');
    expect(gokwikDark[0]).toBe(
      `https://cdn.brandfetch.io/gokwik.co/theme/light/fallback/404/type/logo?c=${BRANDFETCH_CLIENT_ID}`
    );
    expect(gokwikDark).toContain('/logos/gokwik-dark.svg');

    // PhonePe only publishes /theme/dark on Brandfetch CDN; dark UI prefers local light-ink SVG first
    expect(getBrandLogoCandidates('phonepe', 'light')[0]).toContain('/phonepe.com/theme/dark/');
    expect(getBrandLogoCandidates('phonepe', 'dark')[0]).toBe('/logos/phonepe-dark.svg');

    // Every local asset referenced across light & dark themes must exist in frontend/public
    const publicDir = resolve(__dirname, '../frontend/public');
    for (const def of Object.values(BRAND_CATALOG)) {
      for (const theme of ['light', 'dark'] as const) {
        const asset = def.assets[theme];
        expect(asset.local.startsWith('/')).toBe(true);
        const filePath = resolve(publicDir, asset.local.replace(/^\/+/, ''));
        expect(existsSync(filePath), `Missing local logo asset: ${filePath}`).toBe(true);
        if (asset.cdnLogo) {
          // Brandfetch upstream serves shadowfax.in dark-ink wordmark under /theme/light (dark background uses contrast well)
          const expectedCdnSegment = def.key === 'shadowfax' || theme === 'dark' ? '/theme/light/' : '/theme/dark/';
          expect(asset.cdnLogo).toContain(expectedCdnSegment);
        }
      }
    }
  });
});
