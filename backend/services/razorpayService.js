const crypto = require('crypto');
const Razorpay = require('razorpay');

const WALLET_FUNDING_COMPLIANCE_NOTICE =
  'Stored-wallet funding and subsequent transfers must be permitted under your Razorpay merchant account terms and applicable RBI PPI / regulatory requirements.';

let testClientFactory = null;

/**
 * Resolves Razorpay configuration from environment variables.
 * Supports separate Test & Live configurations with Test Mode as default in development.
 * Never exposes secrets outside server-side SDK / signature verification.
 */
function getRazorpayConfig() {
  const rawMode = String(process.env.RAZORPAY_MODE || '').trim().toLowerCase();
  const mode = rawMode === 'live' ? 'live' : 'test';

  const keyId =
    mode === 'live'
      ? String(process.env.RAZORPAY_LIVE_KEY_ID || process.env.RAZORPAY_KEY_ID || '').trim()
      : String(process.env.RAZORPAY_TEST_KEY_ID || process.env.RAZORPAY_KEY_ID || '').trim();

  const keySecret =
    mode === 'live'
      ? String(process.env.RAZORPAY_LIVE_KEY_SECRET || process.env.RAZORPAY_KEY_SECRET || '').trim()
      : String(process.env.RAZORPAY_TEST_KEY_SECRET || process.env.RAZORPAY_KEY_SECRET || '').trim();

  const webhookSecret =
    mode === 'live'
      ? String(process.env.RAZORPAY_LIVE_WEBHOOK_SECRET || process.env.RAZORPAY_WEBHOOK_SECRET || '').trim()
      : String(process.env.RAZORPAY_TEST_WEBHOOK_SECRET || process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();

  let modeMismatch = false;
  let mismatchReason = null;
  if (keyId) {
    if (mode === 'test' && keyId.startsWith('rzp_live_')) {
      modeMismatch = true;
      mismatchReason =
        "RAZORPAY_MODE is 'test' but the configured key ID starts with 'rzp_live_'. Provide a 'rzp_test_' key (or RAZORPAY_TEST_KEY_ID / RAZORPAY_TEST_KEY_SECRET) for Test Mode.";
    } else if (mode === 'live' && keyId.startsWith('rzp_test_')) {
      modeMismatch = true;
      mismatchReason =
        "RAZORPAY_MODE is 'live' but the configured key ID starts with 'rzp_test_'. Provide a 'rzp_live_' key (or RAZORPAY_LIVE_KEY_ID / RAZORPAY_LIVE_KEY_SECRET) for Live Mode.";
    }
  }

  const walletFundingApproved =
    mode === 'live'
      ? String(process.env.RAZORPAY_WALLET_FUNDING_APPROVED || '').trim().toLowerCase() === 'true'
      : String(process.env.RAZORPAY_WALLET_FUNDING_APPROVED || '').trim().toLowerCase() !== 'false';

  const isConfigured = Boolean(keyId && keySecret);

  return {
    mode,
    keyId,
    keySecret,
    webhookSecret,
    isConfigured,
    modeMismatch,
    mismatchReason,
    webhookConfigured: Boolean(webhookSecret),
    walletFundingApproved
  };
}

/**
 * Returns non-secret configuration safe to expose to authenticated customer/admin frontends.
 */
function getPublicRazorpayConfig() {
  const cfg = getRazorpayConfig();
  return {
    mode: cfg.mode,
    keyId: cfg.modeMismatch ? null : cfg.keyId || null,
    currency: 'INR',
    isConfigured: cfg.isConfigured && !cfg.modeMismatch,
    modeMismatch: cfg.modeMismatch,
    mismatchReason: cfg.mismatchReason,
    webhookConfigured: cfg.webhookConfigured,
    walletFundingApproved: cfg.walletFundingApproved,
    complianceNotice: WALLET_FUNDING_COMPLIANCE_NOTICE
  };
}

/**
 * Validates and instantiates the official Razorpay Node.js SDK client.
 */
function getRazorpayClient({ requireWalletCompliance = false } = {}) {
  const cfg = getRazorpayConfig();

  if (testClientFactory) {
    return testClientFactory(cfg);
  }

  if (!cfg.isConfigured) {
    const err = new Error('Razorpay credentials (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET) are not configured.');
    err.statusCode = 503;
    err.code = 'RAZORPAY_NOT_CONFIGURED';
    throw err;
  }

  if (cfg.modeMismatch) {
    const err = new Error(cfg.mismatchReason);
    err.statusCode = 503;
    err.code = 'RAZORPAY_MODE_MISMATCH';
    throw err;
  }

  if (requireWalletCompliance && !cfg.walletFundingApproved) {
    const err = new Error(
      `Stored-wallet funding is disabled. ${WALLET_FUNDING_COMPLIANCE_NOTICE} Set RAZORPAY_WALLET_FUNDING_APPROVED=true after verifying compliance.`
    );
    err.statusCode = 403;
    err.code = 'WALLET_FUNDING_NOT_APPROVED';
    throw err;
  }

  return new Razorpay({
    key_id: cfg.keyId,
    key_secret: cfg.keySecret
  });
}

/**
 * Allows automated tests to inject a deterministic Razorpay SDK client stub.
 */
function _setClientFactoryForTests(factory) {
  testClientFactory = typeof factory === 'function' ? factory : null;
}

/**
 * Constant-time HMAC-SHA256 verification helper.
 */
function safeCompareHex(expectedHex, actualHex) {
  if (!expectedHex || !actualHex || typeof actualHex !== 'string') return false;
  const cleanActual = actualHex.trim().toLowerCase();
  const cleanExpected = expectedHex.trim().toLowerCase();
  if (cleanActual.length !== cleanExpected.length) return false;
  if (!/^[0-9a-f]+$/.test(cleanActual)) return false;
  return crypto.timingSafeEqual(Buffer.from(cleanExpected, 'hex'), Buffer.from(cleanActual, 'hex'));
}

/**
 * Verifies Razorpay Checkout signature: HMAC_SHA256(orderId + "|" + paymentId, keySecret).
 */
function verifyCheckoutSignature({ orderId, paymentId, signature }) {
  const cfg = getRazorpayConfig();
  if (!cfg.keySecret || !orderId || !paymentId || !signature) {
    return false;
  }
  const payload = `${String(orderId).trim()}|${String(paymentId).trim()}`;
  const expected = crypto.createHmac('sha256', cfg.keySecret).update(payload).digest('hex');
  return safeCompareHex(expected, signature);
}

/**
 * Verifies Razorpay Webhook signature using the ORIGINAL raw request body Buffer.
 */
function verifyWebhookSignature({ rawBodyBuffer, signature }) {
  const cfg = getRazorpayConfig();
  if (!cfg.webhookSecret) {
    const err = new Error('RAZORPAY_WEBHOOK_SECRET is not configured.');
    err.statusCode = 500;
    err.code = 'WEBHOOK_SECRET_MISSING';
    throw err;
  }
  if (!rawBodyBuffer || !Buffer.isBuffer(rawBodyBuffer) || rawBodyBuffer.length === 0 || !signature) {
    return false;
  }
  const expected = crypto.createHmac('sha256', cfg.webhookSecret).update(rawBodyBuffer).digest('hex');
  return safeCompareHex(expected, signature);
}

/**
 * Strips any potentially sensitive fields before storing or logging gateway responses.
 */
function sanitizeGatewayPayload(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const clone = JSON.parse(JSON.stringify(payload));
  const sensitiveKeys = ['key_secret', 'secret', 'webhook_secret', 'authorization', 'razorpay_signature'];
  const scrub = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    for (const k of Object.keys(obj)) {
      if (sensitiveKeys.includes(k.toLowerCase())) {
        delete obj[k];
      } else if (typeof obj[k] === 'object') {
        scrub(obj[k]);
      }
    }
  };
  scrub(clone);
  return clone;
}

async function createOrder({ amountPaise, currency = 'INR', receipt, notes = {} }) {
  const client = getRazorpayClient({ requireWalletCompliance: true });
  return client.orders.create({
    amount: Math.round(Number(amountPaise)),
    currency: String(currency || 'INR').toUpperCase(),
    receipt: String(receipt).slice(0, 40),
    payment_capture: 1,
    notes
  });
}

async function fetchOrder(orderId) {
  const client = getRazorpayClient();
  return client.orders.fetch(orderId);
}

async function fetchOrderPayments(orderId) {
  const client = getRazorpayClient();
  return client.orders.fetchPayments(orderId);
}

async function fetchPayment(paymentId) {
  const client = getRazorpayClient();
  return client.payments.fetch(paymentId);
}

async function createRefund({ paymentId, amountPaise, speed = 'normal', notes = {}, receipt }) {
  const client = getRazorpayClient();
  const params = {
    amount: Math.round(Number(amountPaise)),
    speed: speed === 'optimum' ? 'optimum' : 'normal',
    notes
  };
  if (receipt) {
    params.receipt = String(receipt).slice(0, 40);
  }
  return client.payments.refund(paymentId, params);
}

async function fetchRefund(refundId) {
  const client = getRazorpayClient();
  return client.refunds.fetch(refundId);
}

module.exports = {
  WALLET_FUNDING_COMPLIANCE_NOTICE,
  getRazorpayConfig,
  getPublicRazorpayConfig,
  getRazorpayClient,
  verifyCheckoutSignature,
  verifyWebhookSignature,
  sanitizeGatewayPayload,
  createOrder,
  fetchOrder,
  fetchOrderPayments,
  fetchPayment,
  createRefund,
  fetchRefund,
  _setClientFactoryForTests
};
