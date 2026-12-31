import dotenv from 'dotenv';

dotenv.config();

function required(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

function optional(key: string, fallback: string): string {
  return process.env[key] || fallback;
}

/**
 * Resolve the earliest order creation date this OMS will import.
 *
 * Accepts a plain `YYYY-MM-DD` (interpreted as local midnight, so an Indian
 * server treats it as IST midnight) or any full ISO timestamp. An empty or
 * unparseable value falls back to midnight of the day the process starts, which
 * keeps a fresh install from importing Shopify history.
 */
function parseSyncStartDate(raw: string): Date {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);

  if (!raw) {
    return startOfToday;
  }

  // Date-only values must be parsed with Indian Standard Time (+05:30) offset
  // so that midnight IST is accurately represented across all host environments (e.g. Docker UTC containers).
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw.trim());
  const parsed = dateOnly ? new Date(`${raw.trim()}T00:00:00+05:30`) : new Date(raw.trim());

  if (Number.isNaN(parsed.getTime())) {
    // eslint-disable-next-line no-console
    console.warn(
      `ORDER_SYNC_START_DATE="${raw}" is not a valid date, using start of today instead.`
    );
    return startOfToday;
  }

  return parsed;
}

export const config = {
  // Server
  port: parseInt(optional('PORT', '3000'), 10),
  nodeEnv: optional('NODE_ENV', 'development'),
  appBaseUrl: optional('APP_BASE_URL', 'http://localhost:3000'),

  // Database
  databaseUrl: required('DATABASE_URL'),
  // Return Scan Database (Read-only warehouse return scan database)
  returnScanDatabase: optional('RETURN_SCAN_DATABASE', ''),
  codRefundEmail: optional('COD_REFUND_EMAIL', 'listings@vbexports.co.in'),

  // Shopify
  shopify: {
    shopDomain: required('SHOPIFY_SHOP_DOMAIN'),
    // Two authentication modes, one must be configured:
    //   1. Dev Dashboard app client credentials (new apps after Jan 1, 2026):
    //      SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET. Tokens are fetched from
    //      Shopify's token endpoint, last 24 hours, and refresh automatically.
    //   2. Legacy static token (admin-created custom app — no longer creatable):
    //      SHOPIFY_ACCESS_TOKEN. Returned as-is by the token provider.
    clientId: optional('SHOPIFY_CLIENT_ID', ''),
    clientSecret: optional('SHOPIFY_CLIENT_SECRET', ''),
    accessToken: optional('SHOPIFY_ACCESS_TOKEN', ''),
    // Fetch a fresh token this many seconds before the cached one expires.
    tokenRefreshSkew: parseInt(optional('SHOPIFY_TOKEN_REFRESH_SKEW', '300'), 10),
    // Shopify signs webhook bodies with the app's client secret. Dev Dashboard
    // apps have no separate webhook secret, so fall back to the client secret.
    webhookSecret:
      optional('SHOPIFY_WEBHOOK_SECRET', '') || optional('SHOPIFY_CLIENT_SECRET', ''),
    apiVersion: optional('SHOPIFY_API_VERSION', '2026-07'),
    // Hard floor on which orders this OMS will take in. Orders created before
    // this date are never imported, so a fresh database does not pull in months
    // of Shopify history. Orders already in the database keep receiving updates
    // regardless of this date. Set it once (YYYY-MM-DD) and leave it alone:
    // moving it forward would stop updates for orders created before the new
    // value that are not yet in the database. Defaults to the day the process
    // starts, which keeps a brand-new install to today onward.
    syncStartDate: parseSyncStartDate(optional('ORDER_SYNC_START_DATE', '')),
  },

  // Background cron jobs. Disable for local testing to avoid scheduled runs
  // failing against services that are not configured yet.
  cronEnabled: optional('CRON_ENABLED', 'true') === 'true',

  // Delhivery
  delhivery: {
    // Not required at boot so the server can start while other integrations are
    // still being configured. Delhivery calls fail with a clear error instead.
    apiToken: optional('DELHIVERY_API_TOKEN', ''),
    // All B2C APIs use a single base URL in production.
    // Staging uses https://staging-express.delhivery.com
    baseUrl: optional('DELHIVERY_BASE_URL', 'https://track.delhivery.com'),
    apiBaseUrl: optional('DELHIVERY_API_BASE_URL', 'https://track.delhivery.com'),
    // Must be the exact registered warehouse/pickup-location name from Delhivery.
    // Do not use a client profile such as "Domestic" here.
    pickupLocation: required('DELHIVERY_PICKUP_LOCATION'),
    // Shipping mode: Surface or Express
    shippingMode: optional('DELHIVERY_SHIPPING_MODE', 'Surface'),
    // Default label size: A4 or 4R
    labelSize: optional('DELHIVERY_LABEL_SIZE', '4R'),
    // ─── Package dimensions / declared weight ───────────────────────────────
    // Tuned for minimal logistic cost on Youthnic's current product mix
    // (cotton kurtas, light ethnic wear, poly-blend dresses).
    // Single-piece shipment  → 22 × 20 × 3 cm, 500 g (within the 500g slab)
    // Multi-piece shipment   → 22 × 20 × 5 cm, 500 g (capped — most items are
    //                          actually 350-450 g; capping avoids an extra
    //                          weight slab surcharge from Delhivery).
    // Override via env vars if SKU profile changes.
    singleItemLengthCm: parseInt(optional('DELHIVERY_SINGLE_ITEM_LENGTH_CM', '22'), 10),
    singleItemBreadthCm: parseInt(optional('DELHIVERY_SINGLE_ITEM_BREADTH_CM', '20'), 10),
    singleItemHeightCm: parseInt(optional('DELHIVERY_SINGLE_ITEM_HEIGHT_CM', '3'), 10),
    multiItemLengthCm: parseInt(optional('DELHIVERY_MULTI_ITEM_LENGTH_CM', '22'), 10),
    multiItemBreadthCm: parseInt(optional('DELHIVERY_MULTI_ITEM_BREADTH_CM', '20'), 10),
    multiItemHeightCm: parseInt(optional('DELHIVERY_MULTI_ITEM_HEIGHT_CM', '5'), 10),
    declaredWeightGrams: parseInt(optional('DELHIVERY_DECLARED_WEIGHT_GRAMS', '500'), 10),
    // Forward warehouse pickups (POST /fm/request/new/) are created automatically
    // after manifest, one open request per location. Set DELHIVERY_AUTO_PICKUP=false
    // to keep the manual Schedule Pickup button as the only trigger.
    // Reverse customer pickups are NOT this API — Delhivery schedules those when
    // a return is manifested with payment_mode Pickup.
    autoPickup: optional('DELHIVERY_AUTO_PICKUP', 'true') === 'true',
    pickupTime: optional('DELHIVERY_PICKUP_TIME', '14:00:00'),
    // Optional shared secret for Delhivery scan-push webhooks.
    // When set, /webhooks/delhivery requires ?secret= or x-delhivery-secret header.
    // When empty (default), webhooks stay open for backward compatibility.
    webhookSecret: optional('DELHIVERY_WEBHOOK_SECRET', ''),
    seller: {
      name: optional('DELHIVERY_SELLER_NAME', 'Store Name'),
      address: optional('DELHIVERY_SELLER_ADDRESS', 'Warehouse Address'),
      city: optional('DELHIVERY_SELLER_CITY', 'Mumbai'),
      state: optional('DELHIVERY_SELLER_STATE', 'Maharashtra'),
      pincode: optional('DELHIVERY_SELLER_PINCODE', '400001'),
      phone: optional('DELHIVERY_SELLER_PHONE', '9999999999'),
      gstin: optional('DELHIVERY_SELLER_GSTIN', optional('COMPANY_GSTIN', '24AERPB8666E1ZB')),
    },
  },

  // Company & Invoicing details (Legal entity, brand, and GSTIN)
  company: {
    legalName: optional('COMPANY_LEGAL_NAME', 'VB EXPORTS'),
    brandName: optional('COMPANY_BRAND_NAME', 'YOUTHNIC'),
    address: optional('COMPANY_ADDRESS', '7004, HTC Market-1, Surat, Gujarat - 395002'),
    city: optional('COMPANY_CITY', 'Surat'),
    state: optional('COMPANY_STATE', 'Gujarat'),
    stateCode: optional('COMPANY_STATE_CODE', '24'),
    pincode: optional('COMPANY_PINCODE', '395002'),
    gstin: optional('COMPANY_GSTIN', optional('SELLER_GSTIN', '24AERPB8666E1ZB')),
    phone: optional('COMPANY_PHONE', '+91 7984984563'),
  },

  // OMS Guru (native Shopify channel mirror). Read/reconcile via public API;
  // pack / ready-to-ship / external-AWB writes are not in API v1.0.1.
  omsguru: {
    enabled: optional('OMSGURU_ENABLED', 'true') === 'true',
    token: optional('OMSGURU_TOKEN', ''),
    cid: optional('OMSGURU_CID', ''),
    warehouseId: optional('OMSGURU_WAREHOUSE_ID', ''),
    warehouseName: optional('OMSGURU_WAREHOUSE_NAME', 'DEFAULT 33299'),
    channelId: optional('OMSGURU_CHANNEL_ID', ''),
    baseUrl: optional('OMSGURU_BASE_URL', 'https://client.omsguru.com'),
    retryCron: optional('CRON_OMSGURU_SYNC', '*/10 * * * *'),
  },

  // Velocity Shipping (Aggregator / Secondary Shipping Partner)
  // Base URL: https://shazam.velocity.in
  velocity: {
    apiToken: optional('VELOCITY_API_TOKEN', optional('VELOCITY_API_KEY', '')),
    baseUrl: optional('VELOCITY_BASE_URL', 'https://shazam.velocity.in'),
    warehouseId: optional('VELOCITY_WAREHOUSE_ID', 'WHGSYR'),
    pickupLocation: optional('VELOCITY_PICKUP_LOCATION', 'Surat Warehouse'),
    webhookSecret: optional('VELOCITY_WEBHOOK_SECRET', ''),
    enabled: optional('VELOCITY_ENABLED', 'true') === 'true',
    autoFinancialSync: optional('VELOCITY_AUTO_FINANCIAL_SYNC', 'true') === 'true',
  },

  // Multi-carrier Shipping Configuration & Priority
  shipping: {
    defaultPriority: (optional('SHIPPING_CARRIER_PRIORITY', 'VELOCITY_FIRST') as
      | 'DELHIVERY_FIRST'
      | 'VELOCITY_FIRST'),
  },

  // KwikEngage WhatsApp Platform (Official GoKwik Customer Engagement API)
  // Base URL: https://api.kwikengage.ai/send-message/v2
  kwikengage: {
    apiUrl: optional('KWIKENGAGE_API_URL', optional('KWIKENAGE_API_URL', 'https://api.kwikengage.ai/send-message/v2')),
    apiKey: optional('KWIKENGAGE_API_KEY', optional('KWIKENAGE_API_KEY', '')),
    merchantId: optional('KWIKENGAGE_MERCHANT_ID', optional('KWIKENAGE_MERCHANT_ID', optional('GOKWIK_MERCHANT_ID', ''))),
    senderPhone: optional('KWIKENGAGE_SENDER_PHONE', optional('KWIKENAGE_SENDER_PHONE', '+91 79849 84563')),
    wabaId: optional('KWIKENGAGE_WABA_ID', '1173075567986214'),
    enabled: optional('KWIKENGAGE_ENABLED', 'true') === 'true',
    dispatchDelivered: optional('KWIKENGAGE_DISPATCH_DELIVERED', 'true') === 'true',
    flowOrderDeliveredActive: optional('KWIKENGAGE_FLOW_ORDER_DELIVERED_ACTIVE', 'true') === 'true',
    flowOrderConfirmedActive: optional('KWIKENGAGE_FLOW_ORDER_CONFIRMED_ACTIVE', 'true') === 'true',
    flowOrderShippedActive: optional('KWIKENGAGE_FLOW_ORDER_SHIPPED_ACTIVE', 'true') === 'true',
    templates: {
      orderConfirmed: optional('KWIKENGAGE_TEMPLATE_ORDER_CONFIRMED', optional('KWIKENAGE_TEMPLATE_ORDER_CONFIRMED', 'youthnic_order_confirmed')),
      codConfirmation: optional('KWIKENGAGE_TEMPLATE_COD_CONFIRMATION', 'youthnic_cod_confirmation'),
      orderDispatched: optional('KWIKENGAGE_TEMPLATE_ORDER_SHIPPED', optional('KWIKENAGE_TEMPLATE_ORDER_SHIPPED', 'youthnic_order_dispatched')),
      inTransit: optional('KWIKENGAGE_TEMPLATE_IN_TRANSIT', 'youthnic_in_transit'),
      transitDelay: optional('KWIKENGAGE_TEMPLATE_TRANSIT_DELAY', 'apologies'),
      dispatchDelay: optional('KWIKENGAGE_TEMPLATE_DISPATCH_DELAY', 'apologies'),
      outForDelivery: optional('KWIKENGAGE_TEMPLATE_OUT_FOR_DELIVERY', optional('KWIKENAGE_TEMPLATE_OUT_FOR_DELIVERY', 'youthnic_out_for_delivery')),
      delivered: optional('KWIKENGAGE_TEMPLATE_DELIVERED', optional('KWIKENAGE_TEMPLATE_DELIVERED', 'youthnic_order_delivered')),
      ndrAttempt: optional('KWIKENGAGE_TEMPLATE_NDR', optional('KWIKENAGE_TEMPLATE_NDR', 'youthnic_ndr_reschedule')),
      rtoInitiated: optional('KWIKENGAGE_TEMPLATE_RTO', 'youthnic_rto_alert'),
      returnInitiated: optional('KWIKENGAGE_TEMPLATE_RETURN', optional('KWIKENAGE_TEMPLATE_RETURN_INITIATED', 'youthnic_return_update')),
      returnCreatedPrepaid: optional('KWIKENGAGE_TEMPLATE_RETURN_PREPAID', 'youthnic_return_created_prepaid'),
      returnCreatedCod: optional('KWIKENGAGE_TEMPLATE_RETURN_COD', 'youthnic_return_created_cod'),
      exchangeCreated: optional('KWIKENGAGE_TEMPLATE_EXCHANGE_CREATED', 'youthnic_exchange_created'),
      returnReceived: optional('KWIKENGAGE_TEMPLATE_RETURN_RECEIVED', 'youthnic_return_received'),
      returnPickupFailed: optional('KWIKENGAGE_TEMPLATE_RETURN_PICKUP_FAILED', 'youthnic_return_pickup_failed'),
      forwardPickupFailed: optional('KWIKENGAGE_TEMPLATE_FORWARD_PICKUP_FAILED', 'youthnic_pickup_delayed'),
      returnDecision: optional('KWIKENGAGE_TEMPLATE_RETURN_DECISION', 'youthnic_return_decision'),
      codRefundForm: optional('KWIKENGAGE_TEMPLATE_COD_REFUND_FORM', 'youthnic_cod_refund_form'),
      refundProcessed: optional('KWIKENGAGE_TEMPLATE_REFUND', optional('KWIKENAGE_TEMPLATE_REFUND_PROCESSED', 'youthnic_refund_processed')),
      refundRrnUpdate: optional('KWIKENGAGE_TEMPLATE_REFUND_RRN_UPDATE', 'youthnic_refund_rrn_update'),
      supportReply: optional('KWIKENGAGE_TEMPLATE_SUPPORT_REPLY', 'youthnic_support_reply'),
    },
  },

  // Alias for backward compatibility
  get kwikenage() {
    return this.kwikengage;
  },

  // Operations WhatsApp Gateway (Self-hosted GoWA multi-device gateway on OCI Mumbai instance)
  // Used for internal operations alerts (Ekta Bhayani return & refund dispatch)
  whatsappGateway: {
    apiUrl: optional('WHATSAPP_GATEWAY_URL', ''),
    auth: optional('WHATSAPP_GATEWAY_AUTH', ''),
    ektaJid: optional('EKTA_WHATSAPP_JID', '918866077404@s.whatsapp.net'),
    enabled: optional('WHATSAPP_GATEWAY_ENABLED', 'false') === 'true',
  },

  // GoKwik (primary payment gateway)
  gokwik: {
    merchantId: optional('GOKWIK_MERCHANT_ID', optional('MERCHANT_ID', '')),
    appId: optional('GOKWIK_APP_ID', ''),
    appSecret: optional('GOKWIK_APP_SECRET', ''),
    gokwikId: optional('GOKWIK_ID', ''),
    apiUrl: optional('GOKWIK_API_URL', 'https://api.gokwik.co'),
    orderApiUrl: optional('GOKWIK_ORDER_API_URL', 'https://gkx.gokwik.co'),
    // GoKwik does not publish a universal payment-status path for every product.
    // Keep this empty until the account team confirms the endpoint for the merchant.
    statusPath: optional('GOKWIK_STATUS_PATH', ''),
    refundPath: optional('GOKWIK_REFUND_PATH', '/v2/order/refund/initiate'),
    verifyEnabled: optional('GOKWIK_VERIFY_ENABLED', 'true') === 'true',
  },

  // PhonePe (secondary payment gateway)
  phonepe: {
    merchantId: optional('PHONEPE_MERCHANT_ID', ''),
    saltKey: optional('PHONEPE_SALT_KEY', ''),
    saltIndex: optional('PHONEPE_SALT_INDEX', '1'),
    apiUrl: optional('PHONEPE_API_URL', 'https://api.phonepe.com/apis/hermes'),
    env: optional('PHONEPE_ENV', 'PRODUCTION'),
    verifyEnabled: optional('PHONEPE_VERIFY_ENABLED', 'false') === 'true',
    // Payment Gateway v2 (OAuth) credentials, issued by PhonePe to the
    // merchant. Used for the settlement APIs (settlement UTR per order).
    clientId: optional('PHONEPE_CLIENT_ID', ''),
    clientSecret: optional('PHONEPE_CLIENT_SECRET', ''),
    clientVersion: optional('PHONEPE_CLIENT_VERSION', '1'),
  },

  // Easebuzz payment gateway: Payout (settlement) API credentials.
  easebuzz: {
    key: optional('EASEBUZZ_KEY', ''),
    salt: optional('EASEBUZZ_SALT', ''),
    apiUrl: optional('EASEBUZZ_DASHBOARD_URL', 'https://dashboard.easebuzz.in'),
    // Verification Suite (UPI ID name lookup on the COD refund page); its own key and salt.
    verifyKey: optional('EASEBUZZ_VERIFY_KEY', ''),
    verifySalt: optional('EASEBUZZ_VERIFY_SALT', ''),
    verifyUrl: optional('EASEBUZZ_VERIFY_URL', 'https://api.easebuzz.in'),
  },

  // Cashfree Payouts: refunds to COD customers by UPI or bank (cod-payout.service.ts).
  // Off until CASHFREE_PAYOUTS_ENABLED=true; production keys only pay from NODE_ENV=production.
  cashfree: {
    clientId: optional('CASHFREE_CLIENT_ID', ''),
    clientSecret: optional('CASHFREE_CLIENT_SECRET', ''),
    env: (optional('CASHFREE_ENV', 'sandbox') === 'production' ? 'production' : 'sandbox') as 'sandbox' | 'production',
    // PEM public key for x-cf-signature; leave empty when the server IP is whitelisted.
    publicKey: optional('CASHFREE_PUBLIC_KEY', ''),
    fundSourceId: optional('CASHFREE_FUNDSOURCE_ID', ''),
    payoutsEnabled: optional('CASHFREE_PAYOUTS_ENABLED', 'false') === 'true',
    // Above this a person approves the payout; 0 = a person approves every payout.
    autoPayoutLimit: Number(optional('CASHFREE_AUTO_PAYOUT_LIMIT', '5000')) || 0,
    // Hard cap on money sent per India-time day, automatic and approved together.
    dailyPayoutLimit: Number(optional('CASHFREE_DAILY_PAYOUT_LIMIT', '25000')) || 0,
  },

  // Monthly accounts closing report (Excel), emailed on the 8th of each month
  // for the previous month's orders. Recipients can also be set on the
  // Payments & Accounts page, which overrides this list.
  accounts: {
    reportRecipients: optional('ACCOUNTS_REPORT_EMAILS', 'accounts2@vbexports.co.in'),
    reportCcRecipients: optional('ACCOUNTS_REPORT_CC_EMAILS', 'returnorders@vbexports.co.in,vaibhav@vbexports.co.in,accounts@vbexports.co.in'),
    // Monthly accounts pack (ZIP of 5 reports) goes out on the 12th; failed checks hold it for this address.
    reportCron: optional('CRON_ACCOUNTS_REPORT', '0 9 12 * *'),
    reportDayOfMonth: parseInt(optional('ACCOUNTS_REPORT_DAY', '12'), 10),
    packHoldEmails: optional('ACCOUNTS_PACK_HOLD_EMAILS', 'returnorders@vbexports.co.in'),
  },

  // Resend Email API — all outbound emails send from Youthnic <contact@youthnic.com>.
  resend: {
    apiKey: optional('RESEND_API_KEY', ''),
    fromEmail: optional('RESEND_FROM_EMAIL', 'Youthnic <contact@youthnic.com>'),
    replyToEmail: optional('RESEND_REPLY_TO_EMAIL', 'contact@youthnic.com'),
    apiUrl: optional('RESEND_API_URL', 'https://api.resend.com'),
  },

  // Brand identity — used in customer email templates.
  brand: {
    // Public HTTPS URL to the Youthnic logo PNG stored on Firebase Storage.
    // Many email clients (Outlook desktop, older Outlook for Mac) refuse to
    // render base64 inline images, so the logo must be hosted on a public URL.
    // Re-run scripts/upload-email-logo.ts to refresh the binary; then update
    // BRAND_LOGO_URL or set BRAND_LOGO_URL in the .env.
    logoUrl: optional(
      'BRAND_LOGO_URL',
      'https://storage.googleapis.com/shopify-134b9.firebasestorage.app/public/youthnic-logo.png'
    ),
    // Mobile-friendly copy shown beneath the logo in the email header.
    tagline: optional('BRAND_TAGLINE', 'Modernly Ethnic · Surat Fulfillment Center'),
  },

  // Gmail API for automated settlement reconciliation (Easebuzz / GoKwik payout emails)
  gmail: {
    clientId: optional('GMAIL_CLIENT_ID', ''),
    clientSecret: optional('GMAIL_CLIENT_SECRET', ''),
    refreshToken: optional('GMAIL_REFRESH_TOKEN', ''),
    userEmail: optional('GMAIL_USER_EMAIL', 'me'),
    settlementQuery: optional(
      'GMAIL_SETTLEMENT_QUERY',
      'from:(info@easebuzz.com OR info@easebuzz.in OR easebuzz.com OR easebuzz.in) ("Settlement Report" OR "Payout") has:attachment'
    ),
    syncCron: optional('CRON_GMAIL_SETTLEMENT_SYNC', '30 12,16,23 * * *'),
    startDate: optional('GMAIL_SETTLEMENT_START_DATE', '2026-09-24'),
    enabled: optional('GMAIL_SETTLEMENT_ENABLED', 'true') === 'true',
  },

  // Separate read-only Gmail OAuth token for Support Desk (contact@youthnic.com).
  // Reuses GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET; keeps settlement mailbox isolated.
  supportGmail: {
    refreshToken: optional('SUPPORT_GMAIL_REFRESH_TOKEN', ''),
    userEmail: optional('SUPPORT_GMAIL_USER_EMAIL', 'contact@youthnic.com'),
    query: optional('SUPPORT_GMAIL_QUERY', 'in:inbox -from:me'),
    enabled: optional('SUPPORT_GMAIL_ENABLED', 'true') === 'true',
  },

  // Cron schedules
  cron: {
    orderSync: optional('CRON_ORDER_SYNC', '*/5 * * * *'),
    trackingSync: optional('CRON_TRACKING_SYNC', '*/30 * * * *'),
    retryFailed: optional('CRON_RETRY_FAILED', '0 * * * *'),
    // Backfill POD / signature / QC / sorter images into Firebase Storage.
    // Every 30 minutes by default; rows already populated are skipped (idempotent).
    delhiveryDocFetch: optional('CRON_DELHIVERY_DOC_FETCH', '*/30 * * * *'),
    // Delhivery shipping-cost estimates, a few spaced calls per run (rate limit).
    shippingCostEstimate: optional('CRON_SHIPPING_COST_ESTIMATE', '*/15 * * * *'),
    // Pull PhonePe / Easebuzz settlements (when credentials are set), daily.
    gatewaySettlementSync: optional('CRON_GATEWAY_SETTLEMENT_SYNC', '30 7 * * *'),
    // Automated Gmail settlement reconciliation (Easebuzz / GoKwik payout emails)
    gmailSettlementSync: optional('CRON_GMAIL_SETTLEMENT_SYNC', '30 12,16,23 * * *'),
    // Read-only Support Gmail sync (contact@youthnic.com -> Support Desk)
    supportGmailSync: optional('CRON_SUPPORT_GMAIL_SYNC', '*/5 * * * *'),
    // Sync warehouse return scans from read-only RETURN_SCAN_DATABASE
    returnScanSync: optional('CRON_RETURN_SCAN_SYNC', '*/30 * * * *'),
    // Send daily manual COD refund digest email to listings@vbexports.co.in
    codRefundDigest: optional('CRON_COD_REFUND_DIGEST', '0 10 * * *'),
    // Cashfree COD payouts: check open transfers and send the eligible ones.
    codPayouts: optional('CRON_COD_PAYOUTS', '*/10 * * * *'),
    // Velocity direct financial & remittance sync (COD remittances, bank UTRs, and freight charges)
    velocityFinancialSync: optional('CRON_VELOCITY_FINANCIAL_SYNC', '15 */2 * * *'),
    // Packing Video (VMS) recent recording sync
    vmsVideoSync: optional('CRON_VMS_VIDEO_SYNC', '*/15 * * * *'),
  },

  // Video Management System (VMS) Packing Video API
  vms: {
    apiKey: optional('VMS_API_KEY', ''),
    endpointUrl: optional('VMS_API_ENDPOINT_URL', 'https://vms.youthnic.shop/api/v1').replace(/\/+$/, ''),
    enabled: optional('VMS_ENABLED', 'true') === 'true',
  },

  // Customer return portal (/r/:token). Without RETURN_PORTAL_SECRET no links
  // are sent; without REFUND_DETAILS_KEY (base64, 32 bytes) COD bank/UPI
  // details cannot be collected.
  returnPortal: {
    secret: optional('RETURN_PORTAL_SECRET', ''),
    refundDetailsKey: optional('REFUND_DETAILS_KEY', ''),
    linkDays: parseInt(optional('RETURN_PORTAL_LINK_DAYS', '30'), 10) || 30,
  },

  // Tracking sync resilience — prevents Delhivery 429 fallback during large backlogs.
  // Stale-first + batch cap + min-interval skip keeps each cron cycle bounded.
  tracking: {
    batchLimit: parseInt(optional('TRACKING_SYNC_BATCH_LIMIT', '200'), 10),
    minIntervalMinutes: parseInt(optional('TRACKING_SYNC_MIN_INTERVAL_MINUTES', '10'), 10),
    // A scheduled reverse pickup not done within this many hours is a pickup issue.
    returnPickupSlaHours: parseInt(optional('RETURN_PICKUP_SLA_HOURS', '72'), 10) || 72,
  },

  // Meta Model API (Muse Spark 1.3 Contributor)
  metaLlm: {
    apiKey: optional('MODEL_API_KEY', '') || optional('META_API_KEY', ''),
    baseUrl: optional('META_LLM_BASE_URL', 'https://api.meta.ai/v1'),
    model: optional('META_LLM_MODEL', 'muse-spark-1.3-contributor'),
    fallbackModel: optional('META_LLM_FALLBACK_MODEL', 'muse-spark-1.3'),
  },

  // Firebase Realtime Database & Cloud Storage
  firebase: {
    rtdbUrl: optional('FIREBASE_RTDB_URL', 'https://shopify-134b9-default-rtdb.firebaseio.com'),
    storageBucket: optional('FIREBASE_STORAGE_BUCKET', 'shopify-134b9.firebasestorage.app'),
    serviceAccountPath: optional('FIREBASE_SERVICE_ACCOUNT_PATH', 'firebase-service-account.json'),
    serviceAccountJson: optional('FIREBASE_SERVICE_ACCOUNT_JSON', ''),
  },

  // Logging
  logLevel: optional('LOG_LEVEL', 'info'),
};

export default config;

