require('tsx/cjs');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const frontend = Module.createRequire(path.resolve(__dirname, '../frontend/package.json'));
const React = frontend('react');
const { renderToStaticMarkup } = frontend('react-dom/server');
const { QueryClient, QueryClientProvider } = frontend('@tanstack/react-query');

// Standalone CommonJS JSX and CSS loading, isolated to this diagnostic process.
globalThis.React = React;
require.extensions['.css'] = () => {};

let requests = 0;
const unexpectedRequest = () => {
  requests++;
  throw new Error('Render checks must not make API requests');
};
const apiPath = require.resolve('../frontend/src/api.ts');
const apiStub = new Module(apiPath);
apiStub.filename = apiPath;
apiStub.loaded = true;
apiStub.exports = {
  apiError: (error) => String(error),
  checkOrderOmsGuru: unexpectedRequest,
  getOrderOmsGuru: unexpectedRequest,
};
require.cache[apiPath] = apiStub;

const { OrderOmsGuru } = require('../frontend/src/components/OrderOmsGuru.tsx');
const base = {
  enabled: true, expectedStatus: 'Ready To Ship', expectedStatusCode: 1,
  verified: false, awbMatch: 'MISSING_REMOTE', appStatus: 'DISPATCHED',
  shipment: { courier: 'Velocity', status: 'CREATED', waybillMasked: '1411***' },
  omsGuru: {
    matched: true, observedStatus: 'New', lastOutcome: 'BLOCKED_WRITE',
    updatedAt: '2026-12-11T09:00:00Z', channel: 'VB EXPORT - Shopify', warehouse: 'DEFAULT 33299',
  },
};
const cases = [
  [base, 'Update blocked'],
  [{ ...base, enabled: false }, 'Not configured'],
  [{
    ...base, verified: true, awbMatch: 'MATCH',
    omsGuru: { ...base.omsGuru, observedStatus: 'Ready To Ship', lastOutcome: 'VERIFIED', shipmentTracker: '1411***' },
  }, 'Verified'],
];

for (const [view, label] of cases) {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  try {
    cache.setQueryData(['order-omsguru', '26'], view);
    const html = renderToStaticMarkup(React.createElement(
      QueryClientProvider, { client: cache },
      React.createElement(OrderOmsGuru, { order: { id: 26, status: 'DISPATCHED' } }),
    ));
    assert.ok(html.includes(label), `Missing panel state: ${label}`);
    assert.ok(html.includes('Youthnic') && html.includes('Check again'), 'Missing panel controls');
    assert.ok(!html.includes('141199998888'), 'Unmasked AWB in output');
    assert.equal(requests, 0, 'Unexpected API request');
    console.log(`PASS: ${label}`);
  } finally {
    cache.clear();
  }
}
console.log('PASS: 3 panel render checks; no live API requests. This is not OMS Guru write verification.');
