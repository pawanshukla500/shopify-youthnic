export type BrandTheme = 'light' | 'dark'
export type BrandCategory = 'payment' | 'courier' | 'platform'
export type BrandAssetVariant = 'logo' | 'icon' | 'symbol'

export type BrandKey =
  | 'phonepe'
  | 'gokwik'
  | 'easebuzz'
  | 'razorpay'
  | 'cashfree'
  | 'delhivery'
  | 'velocity'
  | 'amazon'
  | 'bluedart'
  | 'dtdc'
  | 'xpressbees'
  | 'ekart'
  | 'shadowfax'
  | 'ecomexpress'
  | 'shopify'
  | 'postgresql'
  | 'nodejs'
  | 'resend'
  | 'whatsapp'
  | 'firebase'
  | 'google'
  | 'meta'
  | 'google-ads'
  | 'search-console'
  | 'youthnic'

export interface BrandThemeAsset {
  local: string
  cdnLogo?: string
  cdnSymbol?: string
  cdnIcon?: string
  needsContrastWell?: boolean
}

export interface BrandDefinition {
  key: BrandKey
  name: string
  domain: string
  brandfetchId: string | null
  verified: boolean
  category: BrandCategory
  role: string
  accentHex: string
  summary: string
  details: {
    railOrMode: string
    feeAndTax?: string
    settlementOrCycle: string
    trackedIds: string[]
    highlights: string[]
  }
  assets: {
    light: BrandThemeAsset
    dark: BrandThemeAsset
  }
}

export const BRANDFETCH_CLIENT_ID = '1idZyD0yYjDvVLHmjFX'

const bfLogo = (domain: string, bfTheme: 'light' | 'dark') =>
  `https://cdn.brandfetch.io/${domain}/theme/${bfTheme}/fallback/404/type/logo?c=${BRANDFETCH_CLIENT_ID}`

const bfSymbol = (domain: string, bfTheme: 'light' | 'dark') =>
  `https://cdn.brandfetch.io/${domain}/theme/${bfTheme}/fallback/404/type/symbol?c=${BRANDFETCH_CLIENT_ID}`

const bfIcon = (domain: string, bfTheme: 'light' | 'dark') =>
  `https://cdn.brandfetch.io/${domain}/theme/${bfTheme}/fallback/404?c=${BRANDFETCH_CLIENT_ID}`

/**
 * Brandfetch CDN uses `theme=dark` for dark-ink marks (light UI backgrounds)
 * and `theme=light` for white/light-ink marks (dark UI backgrounds).
 * Verified in browser matrix against all 21 ecosystem domains; brands whose
 * CDN variant returns 404 use local theme-matched SVGs directly.
 */
export const BRAND_CATALOG: Record<BrandKey, BrandDefinition> = {
  phonepe: {
    key: 'phonepe',
    name: 'PhonePe',
    domain: 'phonepe.com',
    brandfetchId: 'idcE0OdG8i',
    verified: true,
    category: 'payment',
    role: 'Direct Payment Gateway (PG v2)',
    accentHex: '#5F259F',
    summary: 'Direct UPI Intent, QR, and PG v2 acquiring rail with T+1/T+2 UTR settlement batches.',
    details: {
      railOrMode: 'PhonePe PG / UPI_FULFILMENT / PG v2 OAuth',
      feeAndTax: '1.85% MDR + 18% IGST (negative Fee & IGST columns in settlement export)',
      settlementOrCycle: 'Per-UTR batches (BankReferenceNo e.g. AXNPN...) settled T+1 / T+2',
      trackedIds: ['MerchantReferenceId', 'PhonePeReferenceId (T26...)', 'PhonePe Order ID (OMO...)', 'BankReferenceNo (UTR)'],
      highlights: [
        '15-col settlement XLSX & CSV import with US Excel M/D/YYYY date correction',
        'Order-wise Gross, MDR, IGST, Net Credit, Payment Instrument & UTR tracking',
        'Monthly pack & FinancialEvent sync attribute PhonePe fees by settlement date',
      ],
    },
    assets: {
      light: {
        local: '/logos/phonepe-light.svg',
        cdnLogo: bfLogo('phonepe.com', 'dark'),
        cdnSymbol: bfSymbol('phonepe.com', 'dark'),
        cdnIcon: bfIcon('phonepe.com', 'dark'),
      },
      dark: {
        local: '/logos/phonepe-dark.svg',
        cdnSymbol: bfSymbol('phonepe.com', 'dark'),
        cdnIcon: bfIcon('phonepe.com', 'dark'),
      },
    },
  },
  gokwik: {
    key: 'gokwik',
    name: 'GoKwik',
    domain: 'gokwik.co',
    brandfetchId: 'idOPkt8Wn5',
    verified: true,
    category: 'payment',
    role: '1-Click Checkout, RTO Risk & KwikEngage',
    accentHex: '#F09819',
    summary: 'Checkout aggregator routing prepaid payments to Easebuzz, screening COD RTO risk, and powering KwikEngage WhatsApp.',
    details: {
      railOrMode: 'GoKwik Checkout Aggregator & KwikEngage API',
      feeAndTax: 'Settled via acquiring partner (Easebuzz MDR + 18% GST)',
      settlementOrCycle: 'Captured on checkout; bank payouts reconciled through Easebuzz UTRs',
      trackedIds: ['GoKwik Payment ID (KWIK...)', 'Payment Reference ID', 'RTO Risk Score', 'KwikEngage WABA ID'],
      highlights: [
        'Automated COD confirmation tags & RTO risk assessment',
        'Headless checkout routing to Easebuzz acquiring rail',
        'KwikEngage WhatsApp dispatch, OFD & NDR customer notifications',
      ],
    },
    assets: {
      light: {
        local: '/logos/gokwik-light.svg',
        cdnLogo: bfLogo('gokwik.co', 'dark'),
        cdnSymbol: bfSymbol('gokwik.co', 'light'),
        cdnIcon: bfIcon('gokwik.co', 'light'),
      },
      dark: {
        local: '/logos/gokwik-dark.svg',
        cdnLogo: bfLogo('gokwik.co', 'light'),
        cdnSymbol: bfSymbol('gokwik.co', 'dark'),
        cdnIcon: bfIcon('gokwik.co', 'dark'),
      },
    },
  },
  easebuzz: {
    key: 'easebuzz',
    name: 'Easebuzz',
    domain: 'easebuzz.in',
    brandfetchId: 'id1_ejsPh1',
    verified: false,
    category: 'payment',
    role: 'Acquiring & Settlement Partner',
    accentHex: '#6D44E5',
    summary: 'Primary prepaid acquiring partner behind GoKwik checkout for UPI, cards, netbanking, and bank settlement payouts.',
    details: {
      railOrMode: 'Easebuzz Acquiring PG & Gmail Payout Reports',
      feeAndTax: 'Service Charge (MDR) + 18% GST itemized per settled order',
      settlementOrCycle: 'Daily payout batches (PT... IDs) matched to bank UTRs (HDFC/NEFT)',
      trackedIds: ['Easepay / Easebuzz Trxn ID (E26...)', 'Merchant Trxn ID (KWIK...)', 'Payout Batch ID', 'Settlement UTR'],
      highlights: [
        'Automated Gmail settlement email ingestion & payout API verification',
        'Exact split of Service Charge + GST for Monthly Pack & GST Input Credit',
        'Prepaid refund debit & ARN/RRN lifecycle tracking',
      ],
    },
    assets: {
      light: {
        local: '/logos/easebuzz-light.svg',
        cdnLogo: bfLogo('easebuzz.in', 'dark'),
        cdnIcon: bfIcon('easebuzz.in', 'dark'),
      },
      dark: {
        local: '/logos/easebuzz-dark.svg',
        cdnIcon: bfIcon('easebuzz.in', 'dark'),
      },
    },
  },
  razorpay: {
    key: 'razorpay',
    name: 'Razorpay',
    domain: 'razorpay.com',
    brandfetchId: 'idHc4m3b7C',
    verified: true,
    category: 'payment',
    role: 'Cards, UPI & Instant Refunds Rail',
    accentHex: '#3395FF',
    summary: 'Payment gateway support for card/netbanking fallback, automated refund RRN sync, and international card support.',
    details: {
      railOrMode: 'Razorpay Payment Gateway & Refund Sync',
      feeAndTax: 'Standard MDR + 18% GST (gateway settlement reconciliation supported)',
      settlementOrCycle: 'T+2 standard settlement & instant refund RRN extraction',
      trackedIds: ['pay_... Payment ID', 'Order Receipt', 'Refund RRN'],
      highlights: [
        'Instant refunds & RRN sync from gateway receipts',
        'Multi-bank netbanking & 3DS card processing support',
        'Compatible with generic PG settlement reconciliation',
      ],
    },
    assets: {
      light: {
        local: '/logos/razorpay-light.svg',
        cdnLogo: bfLogo('razorpay.com', 'dark'),
        cdnIcon: bfIcon('razorpay.com', 'dark'),
      },
      dark: {
        local: '/logos/razorpay-dark.svg',
        cdnLogo: bfLogo('razorpay.com', 'light'),
        cdnIcon: bfIcon('razorpay.com', 'dark'),
      },
    },
  },
  cashfree: {
    key: 'cashfree',
    name: 'Cashfree Payments',
    domain: 'cashfree.com',
    brandfetchId: 'idLecjUPYL',
    verified: true,
    category: 'payment',
    role: 'Payouts & API Banking Rail',
    accentHex: '#04AB61',
    summary: 'API banking and payout rail for automated COD customer refunds and beneficiary verification.',
    details: {
      railOrMode: 'Cashfree Payouts & IMPS/UPI Transfer',
      feeAndTax: 'Per-transfer IMPS/UPI payout fee + GST',
      settlementOrCycle: 'Real-time 24x7 IMPS / UPI disbursements',
      trackedIds: ['Transfer ID', 'Bank RRN / UTR', 'Bene ID'],
      highlights: [
        '24x7 IMPS/UPI COD customer refund rail',
        'Bank account & VPA beneficiary validation',
        'Audit trail linked with Return & Refund RRN workflows',
      ],
    },
    assets: {
      light: {
        local: '/logos/cashfree-light.svg',
        cdnLogo: bfLogo('cashfree.com', 'dark'),
        cdnIcon: bfIcon('cashfree.com', 'dark'),
      },
      dark: {
        local: '/logos/cashfree-dark.svg',
        cdnLogo: bfLogo('cashfree.com', 'light'),
        cdnSymbol: bfSymbol('cashfree.com', 'dark'),
        cdnIcon: bfIcon('cashfree.com', 'dark'),
      },
    },
  },
  delhivery: {
    key: 'delhivery',
    name: 'Delhivery',
    domain: 'delhivery.com',
    brandfetchId: 'idz2dv9TsL',
    verified: false,
    category: 'courier',
    role: 'Primary Express B2C & COD Carrier',
    accentHex: '#EA4333',
    summary: 'Direct B2C express shipping, thermal labels, EPOD, COD remittance ledger, and Delhivery ONE wallet freight billing.',
    details: {
      railOrMode: 'Delhivery B2C Express API & Delhivery ONE Panel',
      feeAndTax: 'Actual forward, RTO & reverse freight debits (incl. 18% GST) from Wallet Ledger',
      settlementOrCycle: 'CRN COD remittance ZIP/CSV reconciliation by AWB',
      trackedIds: ['Waybill / AWB', 'CRN Remittance No.', 'Wallet Txn ID (MTX...)', 'Pickup Request ID'],
      highlights: [
        'Live rate & serviceability check, 4x6 thermal labels & pickup requests',
        'Wallet Ledger XLSX import reconciles actual forward & RTO charges',
        'COD remittance report import closes order-level bank UTRs',
      ],
    },
    assets: {
      light: {
        local: '/logos/delhivery-light.svg',
        cdnLogo: bfLogo('delhivery.com', 'dark'),
        cdnIcon: bfIcon('delhivery.com', 'dark'),
      },
      dark: {
        local: '/logos/delhivery-dark.svg',
        cdnIcon: bfIcon('delhivery.com', 'dark'),
      },
    },
  },
  velocity: {
    key: 'velocity',
    name: 'Velocity Shipping',
    domain: 'velocity.in',
    brandfetchId: 'idn7degElj',
    verified: false,
    category: 'courier',
    role: 'Multi-Carrier Logistics Aggregator',
    accentHex: '#0077F7',
    summary: 'API-first shipping aggregator (Shazam) orchestrating Blue Dart, Amazon, Ekart, DTDC, Delhivery, XpressBees & Shadowfax.',
    details: {
      railOrMode: 'Shazam / Velocity Multi-Carrier API',
      feeAndTax: 'Live API freight charges & weight adjustments per AWB',
      settlementOrCycle: 'Automated COD remittance API sync with UTR & collection status',
      trackedIds: ['Velocity Order ID', 'Carrier AWB', 'COD Remittance Ref'],
      highlights: [
        'Live courier failover & serviceability rate comparison across 6+ carriers',
        'Automated live tracking & COD remittance sync without CSV uploads',
        'Powers reverse exchanges & multi-carrier dispatch selection',
      ],
    },
    assets: {
      light: {
        local: '/logos/velocity-light.svg',
        cdnLogo: bfLogo('velocity.in', 'dark'),
        cdnIcon: bfIcon('velocity.in', 'dark'),
      },
      dark: {
        local: '/logos/velocity-dark.svg',
        cdnIcon: bfIcon('velocity.in', 'dark'),
      },
    },
  },
  amazon: {
    key: 'amazon',
    name: 'Amazon Shipping (ATS)',
    domain: 'amazon.com',
    brandfetchId: 'idawOgYOsG',
    verified: true,
    category: 'courier',
    role: 'Aggregator & Marketplace Surface Partner',
    accentHex: '#FF6201',
    summary: 'Amazon Transportation Services (ATS) carrier routed via Velocity & external remittance imports.',
    details: {
      railOrMode: 'ATS / Velocity Aggregated Surface Network',
      settlementOrCycle: 'Synced via Velocity remittance or generic carrier remittance import',
      trackedIds: ['ATS Tracking ID', 'Velocity Sub-Carrier Ref'],
      highlights: ['Pan-India B2C surface delivery & carrier remittance import support'],
    },
    assets: {
      light: {
        local: '/logos/amazon-light.svg',
        cdnLogo: bfLogo('amazon.com', 'dark'),
        cdnIcon: bfIcon('amazon.com', 'light'),
      },
      dark: {
        local: '/logos/amazon-dark.svg',
        cdnLogo: bfLogo('amazon.com', 'light'),
        cdnIcon: bfIcon('amazon.com', 'dark'),
      },
    },
  },
  bluedart: {
    key: 'bluedart',
    name: 'Blue Dart',
    domain: 'bluedart.com',
    brandfetchId: null,
    verified: false,
    category: 'courier',
    role: 'Priority Air & Surface Carrier',
    accentHex: '#003087',
    summary: 'Priority express air and surface courier available inside Velocity multi-carrier dispatch options.',
    details: {
      railOrMode: 'Blue Dart via Velocity Aggregator',
      settlementOrCycle: 'Synced through Velocity tracking & COD remittance pipeline',
      trackedIds: ['Blue Dart Waybill'],
      highlights: ['Metro priority air SLA & Velocity carrier fallback support'],
    },
    assets: {
      light: { local: '/logos/bluedart.png' },
      dark: { local: '/logos/bluedart.png', needsContrastWell: true },
    },
  },
  dtdc: {
    key: 'dtdc',
    name: 'DTDC Express',
    domain: 'dtdc.com',
    brandfetchId: 'iddqzROTdw',
    verified: false,
    category: 'courier',
    role: 'Domestic Courier Partner',
    accentHex: '#0C2D6B',
    summary: 'Domestic express courier supported for label attribution, tracking links, and Velocity carrier selection.',
    details: {
      railOrMode: 'DTDC Surface / Velocity Sub-Carrier',
      settlementOrCycle: 'Tracked via AWB & Velocity settlement sync',
      trackedIds: ['DTDC Waybill'],
      highlights: ['Tier-2/3 pincode coverage & public tracking URL resolution'],
    },
    assets: {
      light: {
        local: '/logos/dtdc.png',
        cdnLogo: bfLogo('dtdc.com', 'dark'),
        cdnIcon: bfIcon('dtdc.com', 'dark'),
      },
      dark: {
        local: '/logos/dtdc.png',
        cdnIcon: bfIcon('dtdc.com', 'dark'),
        needsContrastWell: true,
      },
    },
  },
  xpressbees: {
    key: 'xpressbees',
    name: 'XpressBees',
    domain: 'xpressbees.com',
    brandfetchId: 'id3Wnmm8UV',
    verified: true,
    category: 'courier',
    role: 'E-Commerce Express Partner',
    accentHex: '#F7941D',
    summary: 'High-volume e-commerce carrier supported via Velocity dispatch & generic carrier remittance import.',
    details: {
      railOrMode: 'XpressBees Surface & Air (via Velocity)',
      settlementOrCycle: 'Velocity live remittance & tracking API',
      trackedIds: ['XpressBees AWB'],
      highlights: ['D2C parcel fulfillment & carrier remittance attribution'],
    },
    assets: {
      light: {
        local: '/logos/xpressbees.png',
        cdnLogo: bfLogo('xpressbees.com', 'dark'),
        cdnIcon: bfIcon('xpressbees.com', 'dark'),
      },
      dark: {
        local: '/logos/xpressbees.png',
        cdnIcon: bfIcon('xpressbees.com', 'dark'),
        needsContrastWell: true,
      },
    },
  },
  ekart: {
    key: 'ekart',
    name: 'Ekart Logistics',
    domain: 'ekartlogistics.com',
    brandfetchId: 'idsCz7qb6f',
    verified: false,
    category: 'courier',
    role: 'Pan-India Surface Partner',
    accentHex: '#2874F0',
    summary: 'Ekart Logistics delivery network integrated via Velocity & carrier remittance imports.',
    details: {
      railOrMode: 'Ekart Logistics (via Velocity / Proship)',
      settlementOrCycle: 'Velocity COD sync & carrier remittance CSV/XLSX',
      trackedIds: ['Ekart Tracking ID (FMPC...)'],
      highlights: ['Wide pin-code serviceability & reverse logistics option'],
    },
    assets: {
      light: {
        local: '/logos/ekart.png',
        cdnLogo: bfLogo('ekartlogistics.com', 'dark'),
        cdnIcon: bfIcon('ekartlogistics.com', 'dark'),
      },
      dark: {
        local: '/logos/ekart.png',
        cdnIcon: bfIcon('ekartlogistics.com', 'dark'),
        needsContrastWell: true,
      },
    },
  },
  shadowfax: {
    key: 'shadowfax',
    name: 'Shadowfax',
    domain: 'shadowfax.in',
    brandfetchId: 'id0OmBVeZh',
    verified: true,
    category: 'courier',
    role: 'Hyperlocal & Reverse Pickup Partner',
    accentHex: '#12B5B0',
    summary: 'Express & reverse pickup courier supported for shipping rate options and public tracking.',
    details: {
      railOrMode: 'Shadowfax B2C & Reverse Pickup',
      settlementOrCycle: 'Synced via Velocity aggregator',
      trackedIds: ['Shadowfax AWB'],
      highlights: ['Fast doorstep QC reverse pickups & metro deliveries'],
    },
    assets: {
      light: {
        local: '/logos/shadowfax.png',
        cdnLogo: bfLogo('shadowfax.in', 'light'),
        cdnIcon: bfIcon('shadowfax.in', 'light'),
      },
      dark: {
        local: '/logos/shadowfax.svg',
        cdnLogo: bfLogo('shadowfax.in', 'light'),
        cdnIcon: bfIcon('shadowfax.in', 'dark'),
        needsContrastWell: true,
      },
    },
  },
  ecomexpress: {
    key: 'ecomexpress',
    name: 'Ecom Express',
    domain: 'ecomexpress.in',
    brandfetchId: 'idsMaBN0jb',
    verified: false,
    category: 'courier',
    role: 'Surface Courier Partner',
    accentHex: '#E30175',
    summary: 'Nationwide D2C surface logistics partner supported for courier attribution and tracking.',
    details: {
      railOrMode: 'Ecom Express B2C Surface',
      settlementOrCycle: 'Carrier remittance CSV / Velocity sync',
      trackedIds: ['Ecom AWB'],
      highlights: ['Rural & tier-3 COD delivery network'],
    },
    assets: {
      light: {
        local: '/logos/ecomexpress-light.svg',
        cdnIcon: bfIcon('ecomexpress.in', 'light'),
      },
      dark: {
        local: '/logos/ecomexpress-dark.svg',
        cdnLogo: bfLogo('ecomexpress.in', 'light'),
        cdnIcon: bfIcon('ecomexpress.in', 'dark'),
      },
    },
  },
  shopify: {
    key: 'shopify',
    name: 'Shopify',
    domain: 'shopify.com',
    brandfetchId: 'idAgPm7IvG',
    verified: true,
    category: 'platform',
    role: 'Storefront, Order & Refund Source of Truth',
    accentHex: '#95BF47',
    summary: 'Shopify Admin REST & GraphQL v2026-07 API syncing orders, transactions, fulfillments, tags & refunds.',
    details: {
      railOrMode: 'Shopify Admin API 2026-07 + Webhooks',
      settlementOrCycle: 'Real-time webhooks + hourly incremental reconciliation sync',
      trackedIds: ['Shopify Order ID', '#26YOU... Order Name', 'Transaction Payment ID', 'Fulfillment ID'],
      highlights: [
        'Syncs capture receipts (MerchantReferenceId & OMO... network IDs)',
        'Preserves imported PhonePe/Easebuzz settlement metadata across updates',
        'Pushes #DISPATCH_THIS, Payment_Received & Return_Window_Closed tags',
      ],
    },
    assets: {
      light: {
        local: '/logos/shopify-light.svg',
        cdnLogo: bfLogo('shopify.com', 'dark'),
        cdnSymbol: bfSymbol('shopify.com', 'light'),
        cdnIcon: bfIcon('shopify.com', 'light'),
      },
      dark: {
        local: '/logos/shopify-dark.svg',
        cdnLogo: bfLogo('shopify.com', 'light'),
        cdnSymbol: bfSymbol('shopify.com', 'dark'),
        cdnIcon: bfIcon('shopify.com', 'dark'),
      },
    },
  },
  postgresql: {
    key: 'postgresql',
    name: 'PostgreSQL',
    domain: 'postgresql.org',
    brandfetchId: 'idjSeCeMle',
    verified: false,
    category: 'platform',
    role: 'Primary Relational Ledger & OMS Store',
    accentHex: '#336791',
    summary: 'PostgreSQL 17 transactional database backing Orders, GatewaySettlementBatch, FinancialEvent & Audit Trails.',
    details: {
      railOrMode: 'PostgreSQL 17 + Prisma ORM',
      settlementOrCycle: 'ACID-compliant financial ledger & order reconciliation tables',
      trackedIds: ['Order ID', 'GatewaySettlementBatch.batchId', 'ReconciliationImport.id'],
      highlights: [
        'Relational settlement batches linked order-wise to Orders & Returns',
        'Double-entry FinancialEvent & JournalEntry bookkeeping',
      ],
    },
    assets: {
      light: {
        local: '/logos/postgresql.png',
        cdnLogo: bfLogo('postgresql.org', 'dark'),
        cdnIcon: bfIcon('postgresql.org', 'light'),
      },
      dark: {
        local: '/logos/postgresql.png',
        cdnIcon: bfIcon('postgresql.org', 'dark'),
      },
    },
  },
  nodejs: {
    key: 'nodejs',
    name: 'Node.js & Express',
    domain: 'nodejs.org',
    brandfetchId: 'id7JRtQEAa',
    verified: true,
    category: 'platform',
    role: 'OMS API, Cron Jobs & Reconciliation Engine',
    accentHex: '#5AAD45',
    summary: 'Node.js runtime powering scheduled Shopify/tracking/Gmail sync jobs and Express REST endpoints.',
    details: {
      railOrMode: 'Node 20 LTS + TypeScript + Express',
      settlementOrCycle: 'Continuous cron automation + real-time webhook ingestion',
      trackedIds: ['Health Check /api/health', 'Cron Locks'],
      highlights: [
        'Runs hourly Shopify sync, tracking polls & automated accounts close',
        'Serves compiled Vite React SPA & protected API routes',
      ],
    },
    assets: {
      light: {
        local: '/logos/nodejs.svg',
        cdnLogo: bfLogo('nodejs.org', 'dark'),
        cdnIcon: bfIcon('nodejs.org', 'light'),
      },
      dark: {
        local: '/logos/nodejs-dark.svg',
        cdnIcon: bfIcon('nodejs.org', 'dark'),
      },
    },
  },
  resend: {
    key: 'resend',
    name: 'Resend',
    domain: 'resend.com',
    brandfetchId: 'id0BqaqET6',
    verified: true,
    category: 'platform',
    role: 'Transactional Customer & Accounts Email',
    accentHex: '#111827',
    summary: 'Transactional email API delivering dispatch updates, refund RRN receipts, and Monthly Accounts Packs.',
    details: {
      railOrMode: 'Resend REST Email API v1',
      settlementOrCycle: 'Real-time dispatch/refund alerts + 12th monthly accounts pack mail',
      trackedIds: ['EmailLog ID', 'Template Type'],
      highlights: [
        'Customer refund RRN/ARN confirmation receipts',
        'Automated monthly tax & reconciliation ZIP packs',
      ],
    },
    assets: {
      light: {
        local: '/logos/resend-light.svg',
        cdnLogo: bfLogo('resend.com', 'dark'),
        cdnSymbol: bfSymbol('resend.com', 'light'),
        cdnIcon: bfIcon('resend.com', 'light'),
      },
      dark: {
        local: '/logos/resend-dark.svg',
        cdnLogo: bfLogo('resend.com', 'light'),
        cdnSymbol: bfSymbol('resend.com', 'dark'),
        cdnIcon: bfIcon('resend.com', 'dark'),
      },
    },
  },
  whatsapp: {
    key: 'whatsapp',
    name: 'WhatsApp Business',
    domain: 'whatsapp.com',
    brandfetchId: 'id6Zq084G_',
    verified: true,
    category: 'platform',
    role: 'Order Alerts & COD Confirmation Channel',
    accentHex: '#25D366',
    summary: 'Meta WhatsApp Business messaging integrated through KwikEngage for dispatch, OFD & NDR flows.',
    details: {
      railOrMode: 'WhatsApp Cloud / KwikEngage Templates',
      settlementOrCycle: 'Event-triggered transit & NDR customer updates',
      trackedIds: ['WABA ID', 'Template Message ID'],
      highlights: ['COD confirmation triggers, live tracking links & NDR recovery'],
    },
    assets: {
      light: {
        local: '/logos/whatsapp-light.svg',
        cdnLogo: bfLogo('whatsapp.com', 'dark'),
        cdnSymbol: bfSymbol('whatsapp.com', 'light'),
        cdnIcon: bfIcon('whatsapp.com', 'light'),
      },
      dark: {
        local: '/logos/whatsapp-dark.svg',
        cdnLogo: bfLogo('whatsapp.com', 'light'),
        cdnSymbol: bfSymbol('whatsapp.com', 'dark'),
        cdnIcon: bfIcon('whatsapp.com', 'dark'),
      },
    },
  },
  firebase: {
    key: 'firebase',
    name: 'Firebase',
    domain: 'firebase.com',
    brandfetchId: 'idvERYZHDl',
    verified: false,
    category: 'platform',
    role: 'Operator Auth & Proof Artifact Storage',
    accentHex: '#FFCA28',
    summary: 'Firebase Authentication and Storage bucket securing staff login and signed refund/pod evidence.',
    details: {
      railOrMode: 'Firebase Auth + Cloud Storage',
      settlementOrCycle: 'Signed proof storage URLs & operator RBAC tokens',
      trackedIds: ['Firebase UID', 'Storage Object Path'],
      highlights: ['Secures manual refund proofs & staff session authentication'],
    },
    assets: {
      light: {
        local: '/logos/firebase-light.svg',
        cdnLogo: bfLogo('firebase.com', 'dark'),
        cdnIcon: bfIcon('firebase.com', 'light'),
      },
      dark: {
        local: '/logos/firebase-dark.svg',
        cdnIcon: bfIcon('firebase.com', 'dark'),
      },
    },
  },
  google: {
    key: 'google',
    name: 'Google & Gmail',
    domain: 'google.com',
    brandfetchId: 'id6O2oGzv-',
    verified: true,
    category: 'platform',
    role: 'Settlement Email Ingestion & Workspace Auth',
    accentHex: '#4285F4',
    summary: 'Google OAuth & Gmail API scanning automated Easebuzz/PhonePe settlement attachments and operator sign-in.',
    details: {
      railOrMode: 'Gmail API & Google Sign-In',
      settlementOrCycle: 'Scheduled Gmail attachment scan for gateway payout reports',
      trackedIds: ['Gmail Message ID', 'Thread ID'],
      highlights: ['Auto-ingests gateway payout CSV/XLSX attachments into Reconciliation'],
    },
    assets: {
      light: {
        local: '/logos/google-light.svg',
        cdnLogo: bfLogo('google.com', 'dark'),
        cdnIcon: 'https://cdn.brandfetch.io/id6O2oGzv-/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1798549690260idZyD0yYjD0K3q5qQU',
      },
      dark: {
        local: '/logos/google-dark.svg',
        cdnLogo: bfLogo('google.com', 'light'),
        cdnSymbol: bfSymbol('google.com', 'dark'),
        cdnIcon: 'https://cdn.brandfetch.io/id6O2oGzv-/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1798549690260idZyD0yYjD0K3q5qQU',
      },
    },
  },
  meta: {
    key: 'meta',
    name: 'Meta Ads',
    domain: 'meta.com',
    brandfetchId: 'idWvz5T3V7',
    verified: true,
    category: 'platform',
    role: 'Paid Social & Marketing API Attribution',
    accentHex: '#0064E0',
    summary: 'Official Meta Marketing API integration tracking ad spend, CTR, purchases, and ROAS.',
    details: {
      railOrMode: 'Meta Graph Marketing API v21.0',
      settlementOrCycle: 'Daily spend & purchase attribution window',
      trackedIds: ['Ad Account ID (act_...)', 'Pixel / Dataset ID'],
      highlights: ['Encrypted System User token', 'Campaign-level spend, CTR & ROAS'],
    },
    assets: {
      light: {
        local: '/logos/meta-light.svg',
        cdnIcon: 'https://cdn.brandfetch.io/idWvz5T3V7/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1798549689590idZyD0yYjD5CqfUQ05',
      },
      dark: {
        local: '/logos/meta-dark.svg',
        cdnIcon: 'https://cdn.brandfetch.io/idWvz5T3V7/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1798549689590idZyD0yYjD5CqfUQ05',
      },
    },
  },
  'google-ads': {
    key: 'google-ads',
    name: 'Google Ads',
    domain: 'ads.google.com',
    brandfetchId: 'id6O2oGzv-',
    verified: true,
    category: 'platform',
    role: 'Search & Shopping Paid Acquisition',
    accentHex: '#4285F4',
    summary: 'Google Ads API v18 integration tracking spend, clicks, conversions, and ROAS.',
    details: {
      railOrMode: 'Google Ads API v18 (GAQL)',
      settlementOrCycle: 'Rolling 7d / 30d campaign summary',
      trackedIds: ['Customer ID', 'Manager Account ID (MCC)'],
      highlights: ['Encrypted Developer Token & OAuth refresh token', 'Live campaign ROAS reporting'],
    },
    assets: {
      light: { local: '/logos/google-ads.svg' },
      dark: { local: '/logos/google-ads.svg', needsContrastWell: true },
    },
  },
  'search-console': {
    key: 'search-console',
    name: 'Search Console',
    domain: 'search.google.com',
    brandfetchId: 'id6O2oGzv-',
    verified: true,
    category: 'platform',
    role: 'Organic Search Analytics & SEO',
    accentHex: '#34A853',
    summary: 'Google Search Console API integration for organic clicks, impressions, CTR, and top queries.',
    details: {
      railOrMode: 'Google Search Console Webmasters API v3',
      settlementOrCycle: 'Rolling 7d / 30d query analytics',
      trackedIds: ['Property URL (sc-domain / https)'],
      highlights: ['Encrypted OAuth refresh token', 'Top 20 organic search queries'],
    },
    assets: {
      light: { local: '/logos/search-console.svg' },
      dark: { local: '/logos/search-console.svg', needsContrastWell: true },
    },
  },
  youthnic: {
    key: 'youthnic',
    name: 'Youthnic',
    domain: 'youthnic.shop',
    brandfetchId: 'idf-svffqw',
    verified: false,
    category: 'platform',
    role: 'D2C Storefront & Operations Hub',
    accentHex: '#1D4ED8',
    summary: 'Youthnic D2C OMS operations hub for fulfillment, courier tracking, returns & accounts reconciliation.',
    details: {
      railOrMode: 'Youthnic OMS Platform (Surat Origin Hub)',
      settlementOrCycle: 'Monthly tax, GST & 3-way gateway/COD reconciliation packs',
      trackedIds: ['Shopify Order #26YOU...', 'Accounts Pack YYYY-MM'],
      highlights: ['Unified order, logistics, returns & financial settlement command center'],
    },
    assets: {
      light: { local: '/logos/youthnic-logo.png', cdnIcon: '/logos/youthnic-bag.png' },
      dark: { local: '/logos/youthnic-logo-white.png', cdnIcon: '/logos/youthnic-bag.png' },
    },
  },
}

export const ALL_BRANDS: BrandDefinition[] = Object.values(BRAND_CATALOG)

export function resolveBrandKey(nameOrDomain?: string | null): BrandKey | null {
  const s = (nameOrDomain || '').trim().toLowerCase()
  if (!s) return null
  if (s.includes('phonepe') || s.includes('phone_pe')) return 'phonepe'
  if (s.includes('gokwik') || s.includes('kwikengage') || s.includes('kwik')) return 'gokwik'
  if (s.includes('easebuzz')) return 'easebuzz'
  if (s.includes('razorpay')) return 'razorpay'
  if (s.includes('cashfree')) return 'cashfree'
  if (s.includes('amazon') || s.includes('ats')) return 'amazon'
  if (s.includes('bluedart') || s.includes('blue dart')) return 'bluedart'
  if (s.includes('dtdc')) return 'dtdc'
  if (s.includes('xpressbee')) return 'xpressbees'
  if (s.includes('ekart') || s.includes('proship')) return 'ekart'
  if (s.includes('shadowfax')) return 'shadowfax'
  if (s.includes('ecom')) return 'ecomexpress'
  if (s.includes('velocity') || s.includes('shipfastt') || s.includes('shazam')) return 'velocity'
  if (s.includes('delhivery')) return 'delhivery'
  if (s.includes('shopify')) return 'shopify'
  if (s.includes('postgres')) return 'postgresql'
  if (s.includes('node')) return 'nodejs'
  if (s.includes('resend')) return 'resend'
  if (s.includes('whatsapp') || s.includes('waba')) return 'whatsapp'
  if (s.includes('firebase')) return 'firebase'
  if (s.includes('search console') || s.includes('search-console') || s.includes('gsc')) return 'search-console'
  if (s.includes('google ads') || s.includes('google-ads') || s.includes('adwords')) return 'google-ads'
  if (s.includes('meta') || s.includes('facebook ads')) return 'meta'
  if (s.includes('google') || s.includes('gmail')) return 'google'
  if (s.includes('youthnic')) return 'youthnic'
  return null
}

export function getBrandDefinition(brand: BrandKey | string | null | undefined): BrandDefinition | null {
  if (!brand) return null
  if (brand in BRAND_CATALOG) return BRAND_CATALOG[brand as BrandKey]
  const resolved = resolveBrandKey(brand)
  return resolved ? BRAND_CATALOG[resolved] : null
}

/**
 * Returns ordered image candidates for a brand in the active theme/variant:
 * 1) Brandfetch CDN URL when Brandfetch has that theme/variant, 2) local theme-aware fallback.
 */
export function getBrandLogoCandidates(
  brand: BrandKey | string | null | undefined,
  theme: BrandTheme = 'light',
  variant: BrandAssetVariant = 'logo'
): string[] {
  const def = getBrandDefinition(brand)
  if (!def) return []
  const t = def.assets[theme]
  const candidates: Array<string | undefined> =
    variant === 'icon'
      ? [t.cdnIcon, t.cdnSymbol, t.cdnLogo, t.local]
      : variant === 'symbol'
        ? [t.cdnSymbol, t.cdnIcon, t.cdnLogo, t.local]
        : [t.cdnLogo, t.local, t.cdnIcon]
  return Array.from(new Set(candidates.filter((u): u is string => Boolean(u))))
}
