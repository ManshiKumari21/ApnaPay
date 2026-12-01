require('dotenv').config({ path: __dirname + '/../.env' });
const http = require('http');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const db = require('../config/db');
const app = require('../app');
const razorpayService = require('../services/razorpayService');
const { ensureRazorpaySchema } = require('../scripts/migrateRazorpay');

const PORT = 5009;
const TEST_KEY_ID = 'rzp_test_apnapay_unit_01';
const TEST_KEY_SECRET = 'test_secret_apnapay_9876543210';
const TEST_WEBHOOK_SECRET = 'whsec_test_apnapay_1234567890';

let server;
let baseUrl;
let passedTests = 0;
let totalTests = 0;

// Dynamic mock state for simulated Razorpay API responses
const mockGatewayState = {
  orders: new Map(),
  payments: new Map(),
  refunds: new Map(),
  nextOrderSeq: 1,
  nextPaySeq: 1,
  nextRefundSeq: 1,
  forceRefundError: null
};

function setupMockRazorpayClient() {
  process.env.RAZORPAY_MODE = 'test';
  process.env.RAZORPAY_TEST_KEY_ID = TEST_KEY_ID;
  process.env.RAZORPAY_TEST_KEY_SECRET = TEST_KEY_SECRET;
  process.env.RAZORPAY_TEST_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
  process.env.RAZORPAY_WALLET_FUNDING_APPROVED = 'true';

  razorpayService._setClientFactoryForTests(() => ({
    orders: {
      create: async (params) => {
        const orderId = `order_test_${Date.now()}_${mockGatewayState.nextOrderSeq++}`;
        const order = {
          id: orderId,
          entity: 'order',
          amount: params.amount,
          amount_paid: 0,
          amount_due: params.amount,
          currency: params.currency || 'INR',
          receipt: params.receipt,
          status: 'created',
          attempts: 0,
          notes: params.notes || {},
          created_at: Math.floor(Date.now() / 1000)
        };
        mockGatewayState.orders.set(orderId, order);
        return order;
      },
      fetch: async (orderId) => {
        const ord = mockGatewayState.orders.get(orderId);
        if (!ord) throw new Error(`Order ${orderId} not found in mock`);
        return ord;
      },
      fetchPayments: async (orderId) => {
        const items = Array.from(mockGatewayState.payments.values()).filter((p) => p.order_id === orderId);
        return { entity: 'collection', count: items.length, items };
      }
    },
    payments: {
      fetch: async (paymentId) => {
        const pay = mockGatewayState.payments.get(paymentId);
        if (!pay) throw new Error(`Payment ${paymentId} not found in mock`);
        return pay;
      },
      refund: async (paymentId, params) => {
        if (mockGatewayState.forceRefundError) {
          const err = new Error(mockGatewayState.forceRefundError);
          err.statusCode = 400;
          throw err;
        }
        const pay = mockGatewayState.payments.get(paymentId);
        if (!pay) throw new Error(`Payment ${paymentId} not found in mock`);
        const rfndId = `rfnd_test_${Date.now()}_${mockGatewayState.nextRefundSeq++}`;
        const rfnd = {
          id: rfndId,
          entity: 'refund',
          amount: params.amount,
          currency: pay.currency || 'INR',
          payment_id: paymentId,
          notes: params.notes || {},
          receipt: params.receipt || null,
          acquirer_data: { rrn: null, arn: null },
          created_at: Math.floor(Date.now() / 1000),
          status: 'pending',
          speed_requested: params.speed || 'normal',
          speed_processed: params.speed || 'normal'
        };
        mockGatewayState.refunds.set(rfndId, rfnd);
        return rfnd;
      }
    },
    refunds: {
      fetch: async (refundId) => {
        const rfnd = mockGatewayState.refunds.get(refundId);
        if (!rfnd) throw new Error(`Refund ${refundId} not found in mock`);
        return rfnd;
      }
    }
  }));
}

function assert(condition, message) {
  totalTests++;
  if (!condition) {
    console.error(`  [FAIL] ${message}`);
    throw new Error(`Assertion failed: ${message}`);
  }
  passedTests++;
  console.log(`  [PASS] ${message}`);
}

function signCheckout(orderId, paymentId, secret = TEST_KEY_SECRET) {
  return crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
}

function signWebhookRaw(rawStr, secret = TEST_WEBHOOK_SECRET) {
  return crypto.createHmac('sha256', secret).update(Buffer.from(rawStr, 'utf8')).digest('hex');
}

async function apiRequest(method, path, body = null, token = null, extraHeaders = {}) {
  const url = new URL(path, baseUrl);
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const rawBody = body === null ? null : typeof body === 'string' ? body : JSON.stringify(body);
  const res = await fetch(url.toString(), {
    method,
    headers,
    body: rawBody
  });

  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function runTests() {
  console.log('==================================================================');
  console.log('RUNNING COMPREHENSIVE RAZORPAY PAYMENT GATEWAY INTEGRATION SUITE');
  console.log('==================================================================\n');

  const ts = Date.now();
  const userAEmail = `rzp_test_a_${ts}@example.com`;
  const userAPhone = `91${String(ts).slice(-8)}`;
  const userBEmail = `rzp_test_b_${ts}@example.com`;
  const userBPhone = `92${String(ts).slice(-8)}`;
  const adminEmail = `rzp_admin_${ts}@apnapay.com`;
  const password = 'RzpTest@123456';
  const passwordHash = await bcrypt.hash(password, 10);

  let userAId;
  let userBId;
  let adminId;
  let tokenA;
  let tokenB;
  let adminToken;
  const createdPaymentIds = [];

  try {
    await ensureRazorpaySchema();
    setupMockRazorpayClient();

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(PORT, resolve));
    baseUrl = `http://127.0.0.1:${PORT}`;

    // Setup test users & admin
    const [uARes] = await db.execute(
      `INSERT INTO users (full_name, email, phone, password_hash, email_verified_at, status)
       VALUES (?, ?, ?, ?, NOW(), 'active')`,
      ['Razorpay User A', userAEmail, userAPhone, passwordHash]
    );
    userAId = uARes.insertId;
    await db.execute(
      `INSERT INTO wallets (user_id, currency, available_balance, status) VALUES (?, 'INR', 100.0000, 'active')`,
      [userAId]
    );
    await db.execute(
      `INSERT INTO kyc_records (user_id, verification_status) VALUES (?, 'verified')`,
      [userAId]
    );

    const [uBRes] = await db.execute(
      `INSERT INTO users (full_name, email, phone, password_hash, email_verified_at, status)
       VALUES (?, ?, ?, ?, NOW(), 'active')`,
      ['Razorpay User B', userBEmail, userBPhone, passwordHash]
    );
    userBId = uBRes.insertId;
    await db.execute(
      `INSERT INTO wallets (user_id, currency, available_balance, status) VALUES (?, 'INR', 50.0000, 'active')`,
      [userBId]
    );

    const [admRes] = await db.execute(
      `INSERT INTO admins (full_name, email, password_hash, role, status)
       VALUES (?, ?, ?, 'superadmin', 'active')`,
      ['Razorpay Test Admin', adminEmail, passwordHash]
    );
    adminId = admRes.insertId;

    // Authenticate User A, User B, Admin
    const loginA = await apiRequest('POST', '/api/v1/auth/login', { identifier: userAEmail, password });
    tokenA = loginA.data.token || loginA.data.accessToken || loginA.data.data?.token;
    assert(Boolean(tokenA), 'User A authenticated with JWT');

    const loginB = await apiRequest('POST', '/api/v1/auth/login', { identifier: userBEmail, password });
    tokenB = loginB.data.token || loginB.data.accessToken || loginB.data.data?.token;
    assert(Boolean(tokenB), 'User B authenticated with JWT');

    const loginAdmin = await apiRequest('POST', '/api/v1/admin/auth/login', { email: adminEmail, password });
    adminToken = loginAdmin.data.data?.accessToken;
    assert(Boolean(adminToken), 'Admin authenticated with Admin JWT');

    // ====================================================
    // 1. Config & Security checks (Never expose secrets!)
    // ====================================================
    console.log('\n--- 1. Configuration, Auth & Mode Mismatch Guards ---');
    const unauthCfg = await apiRequest('GET', '/api/v1/payment/razorpay/config');
    assert(unauthCfg.status === 401, 'Unauthenticated /razorpay/config rejected with 401');

    const cfgRes = await apiRequest('GET', '/api/v1/payment/razorpay/config', null, tokenA);
    assert(cfgRes.status === 200 && cfgRes.data.success, 'Authenticated /razorpay/config returns 200');
    assert(cfgRes.data.data.keyId === TEST_KEY_ID, 'Returns public test keyId');
    assert(cfgRes.data.data.mode === 'test', 'Mode defaults to test');
    const cfgStr = JSON.stringify(cfgRes.data);
    assert(!cfgStr.includes(TEST_KEY_SECRET) && !cfgStr.includes(TEST_WEBHOOK_SECRET), 'Secrets never exposed in config API response');

    // Mode mismatch detection test
    process.env.RAZORPAY_TEST_KEY_ID = 'rzp_live_forbidden_in_test_mode';
    const mismatchCfg = razorpayService.getPublicRazorpayConfig();
    assert(mismatchCfg.modeMismatch === true && mismatchCfg.keyId === null, 'Detects and blocks rzp_live_ key when RAZORPAY_MODE=test');
    process.env.RAZORPAY_TEST_KEY_ID = TEST_KEY_ID;

    // Invalid amount rejection
    const badAmtRes = await apiRequest('POST', '/api/v1/payment/razorpay/orders', { amount: -50 }, tokenA);
    assert(badAmtRes.status === 400, 'Rejects negative top-up amount with 400');

    // ====================================================
    // 2. Successful Payment + Duplicate Callback Idempotency
    // ====================================================
    console.log('\n--- 2. Successful Payment, Ownership & Duplicate Callback ---');
    const ord1Res = await apiRequest('POST', '/api/v1/payment/razorpay/orders', { amount: 500, paymentMethod: 'UPI' }, tokenA);
    assert(ord1Res.status === 201 && ord1Res.data.data.orderId, 'Created Razorpay order for ₹500');
    const ord1 = ord1Res.data.data;
    createdPaymentIds.push(ord1.paymentId);
    assert(!JSON.stringify(ord1Res.data).includes(TEST_KEY_SECRET), 'Order response never exposes key secret');

    // Balance must NOT be credited yet before payment verification!
    let balA = await apiRequest('GET', '/api/v1/wallet/balance', null, tokenA);
    assert(balA.data.data.availableBalance === 100, 'Wallet balance remains ₹100.00 before payment capture');

    // Mock captured Razorpay payment
    const pay1Id = `pay_test_${Date.now()}_${mockGatewayState.nextPaySeq++}`;
    mockGatewayState.payments.set(pay1Id, {
      id: pay1Id,
      entity: 'payment',
      amount: 50000,
      currency: 'INR',
      status: 'captured',
      order_id: ord1.orderId,
      method: 'upi',
      vpa: 'user@okicici',
      acquirer_data: { rrn: '633512345678' }
    });

    // Cross-user ownership check (User B tries to verify User A's order)
    const sig1 = signCheckout(ord1.orderId, pay1Id);
    const hijackRes = await apiRequest('POST', '/api/v1/payment/razorpay/verify', {
      razorpay_order_id: ord1.orderId,
      razorpay_payment_id: pay1Id,
      razorpay_signature: sig1
    }, tokenB);
    assert(hijackRes.status === 403, 'User B cannot verify User A payment order (403 Forbidden)');

    // Invalid signature check
    const badSigRes = await apiRequest('POST', '/api/v1/payment/razorpay/verify', {
      razorpay_order_id: ord1.orderId,
      razorpay_payment_id: pay1Id,
      razorpay_signature: 'deadbeef'.repeat(8)
    }, tokenA);
    assert(badSigRes.status === 400 && badSigRes.data.code === 'INVALID_SIGNATURE', 'Invalid signature rejected with 400 INVALID_SIGNATURE');

    balA = await apiRequest('GET', '/api/v1/wallet/balance', null, tokenA);
    assert(balA.data.data.availableBalance === 100, 'Wallet balance untouched after invalid signature');

    // Valid verification & capture
    const ver1Res = await apiRequest('POST', '/api/v1/payment/razorpay/verify', {
      razorpay_order_id: ord1.orderId,
      razorpay_payment_id: pay1Id,
      razorpay_signature: sig1
    }, tokenA);
    assert(ver1Res.status === 200 && ver1Res.data.data.walletCredited === true, 'Valid verified + captured payment credited wallet');
    assert(ver1Res.data.data.availableBalance === 600, 'Wallet balance updated accurately to ₹600.00');

    // Duplicate callback check
    const dupCallbackRes = await apiRequest('POST', '/api/v1/payment/razorpay/verify', {
      razorpay_order_id: ord1.orderId,
      razorpay_payment_id: pay1Id,
      razorpay_signature: sig1
    }, tokenA);
    assert(dupCallbackRes.status === 200 && dupCallbackRes.data.data.alreadyProcessed === true, 'Duplicate callback handled idempotently');
    balA = await apiRequest('GET', '/api/v1/wallet/balance', null, tokenA);
    assert(balA.data.data.availableBalance === 600, 'Wallet balance still ₹600.00 after duplicate callback (credited only once)');

    // ====================================================
    // 3. Incorrect Amount Detection
    // ====================================================
    console.log('\n--- 3. Incorrect Amount Mismatch Protection ---');
    const ordAmtRes = await apiRequest('POST', '/api/v1/payment/razorpay/orders', { amount: 300 }, tokenA);
    const ordAmt = ordAmtRes.data.data;
    createdPaymentIds.push(ordAmt.paymentId);
    const payWrongAmtId = `pay_test_${Date.now()}_${mockGatewayState.nextPaySeq++}`;
    mockGatewayState.payments.set(payWrongAmtId, {
      id: payWrongAmtId,
      entity: 'payment',
      amount: 10000, // ₹100 instead of ₹300!
      currency: 'INR',
      status: 'captured',
      order_id: ordAmt.orderId,
      method: 'card'
    });
    const wrongAmtVer = await apiRequest('POST', '/api/v1/payment/razorpay/verify', {
      razorpay_order_id: ordAmt.orderId,
      razorpay_payment_id: payWrongAmtId,
      razorpay_signature: signCheckout(ordAmt.orderId, payWrongAmtId)
    }, tokenA);
    assert(wrongAmtVer.status === 400 && wrongAmtVer.data.code === 'AMOUNT_MISMATCH', 'Incorrect Razorpay payment amount rejected with AMOUNT_MISMATCH');
    balA = await apiRequest('GET', '/api/v1/wallet/balance', null, tokenA);
    assert(balA.data.data.availableBalance === 600, 'Wallet balance unchanged after amount mismatch');

    // ====================================================
    // 4. Failed Payment & Checkout Cancellation
    // ====================================================
    console.log('\n--- 4. Failed Payment & Checkout Cancellation ---');
    const ordFailRes = await apiRequest('POST', '/api/v1/payment/razorpay/orders', { amount: 250 }, tokenA);
    const ordFail = ordFailRes.data.data;
    createdPaymentIds.push(ordFail.paymentId);
    const failRes = await apiRequest('POST', '/api/v1/payment/razorpay/failure', {
      orderId: ordFail.orderId,
      paymentId: ordFail.paymentId,
      razorpay_payment_id: `pay_fail_${Date.now()}`,
      error: { code: 'BAD_REQUEST_ERROR', description: 'Insufficient funds in bank account' }
    }, tokenA);
    assert(failRes.status === 200 && failRes.data.data.status === 'failed' && failRes.data.data.walletCredited === false, 'Failed payment recorded without crediting wallet');

    const ordCancelRes = await apiRequest('POST', '/api/v1/payment/razorpay/orders', { amount: 200 }, tokenA);
    const ordCancel = ordCancelRes.data.data;
    createdPaymentIds.push(ordCancel.paymentId);
    const cancelRes = await apiRequest('POST', '/api/v1/payment/razorpay/cancel', {
      orderId: ordCancel.orderId,
      paymentId: ordCancel.paymentId
    }, tokenA);
    assert(cancelRes.status === 200 && cancelRes.data.data.status === 'cancelled' && cancelRes.data.data.walletCredited === false, 'Checkout cancellation recorded without crediting wallet');

    balA = await apiRequest('GET', '/api/v1/wallet/balance', null, tokenA);
    assert(balA.data.data.availableBalance === 600, 'Wallet balance remains ₹600.00 after failed & cancelled payments');

    // ====================================================
    // 5. Pending (Authorized) -> Later Captured Payment + Status Fetch
    // ====================================================
    console.log('\n--- 5. Pending (Authorized) Payment -> Capture Transition ---');
    const ordPendRes = await apiRequest('POST', '/api/v1/payment/razorpay/orders', { amount: 400 }, tokenA);
    const ordPend = ordPendRes.data.data;
    createdPaymentIds.push(ordPend.paymentId);
    const payPendId = `pay_test_${Date.now()}_${mockGatewayState.nextPaySeq++}`;
    mockGatewayState.payments.set(payPendId, {
      id: payPendId,
      entity: 'payment',
      amount: 40000,
      currency: 'INR',
      status: 'authorized',
      order_id: ordPend.orderId,
      method: 'netbanking'
    });

    const verPendRes = await apiRequest('POST', '/api/v1/payment/razorpay/verify', {
      razorpay_order_id: ordPend.orderId,
      razorpay_payment_id: payPendId,
      razorpay_signature: signCheckout(ordPend.orderId, payPendId)
    }, tokenA);
    assert(verPendRes.status === 202 && verPendRes.data.pending === true, 'Authorized payment returns 202 pending');
    balA = await apiRequest('GET', '/api/v1/wallet/balance', null, tokenA);
    assert(balA.data.data.availableBalance === 600, 'Wallet NOT credited while payment is only authorized/pending');

    // Now Razorpay captures the payment; polling status reconciles & credits once!
    mockGatewayState.payments.set(payPendId, {
      ...mockGatewayState.payments.get(payPendId),
      status: 'captured'
    });
    const statusSyncRes = await apiRequest('GET', `/api/v1/payment/razorpay/payments/${ordPend.paymentId}/status`, null, tokenA);
    assert(statusSyncRes.status === 200 && statusSyncRes.data.data.walletCredited === true && statusSyncRes.data.data.status === 'success', 'Status fetch confirms capture & credits wallet');
    balA = await apiRequest('GET', '/api/v1/wallet/balance', null, tokenA);
    assert(balA.data.data.availableBalance === 1000, 'Wallet balance accurately updated to ₹1,000.00');

    // ====================================================
    // 6. Webhook Signature Verification & Duplicate Webhook Idempotency
    // ====================================================
    console.log('\n--- 6. Webhook Verification (Raw Body) & Duplicate Webhook ---');
    const ordHookRes = await apiRequest('POST', '/api/v1/payment/razorpay/orders', { amount: 250 }, tokenA);
    const ordHook = ordHookRes.data.data;
    createdPaymentIds.push(ordHook.paymentId);
    const payHookId = `pay_test_${Date.now()}_${mockGatewayState.nextPaySeq++}`;
    const rzpHookPay = {
      id: payHookId,
      entity: 'payment',
      amount: 25000,
      currency: 'INR',
      status: 'captured',
      order_id: ordHook.orderId,
      method: 'upi'
    };
    mockGatewayState.payments.set(payHookId, rzpHookPay);

    const hookPayloadStr = JSON.stringify({
      entity: 'event',
      account_id: 'acc_test_1',
      event: 'payment.captured',
      payload: { payment: { entity: rzpHookPay } }
    });
    const eventId = `evt_test_${Date.now()}`;

    // Reject invalid webhook signature
    const badHook = await apiRequest('POST', '/api/v1/payment/webhooks/razorpay', hookPayloadStr, null, {
      'X-Razorpay-Signature': '0'.repeat(64),
      'X-Razorpay-Event-Id': eventId
    });
    assert(badHook.status === 401, 'Webhook with invalid signature rejected with 401');

    // Accept valid raw-body webhook
    const validSig = signWebhookRaw(hookPayloadStr);
    const goodHook = await apiRequest('POST', '/api/v1/payment/webhooks/razorpay', hookPayloadStr, null, {
      'X-Razorpay-Signature': validSig,
      'X-Razorpay-Event-Id': eventId
    });
    assert(goodHook.status === 200 && goodHook.data.duplicate === false && goodHook.data.outcome?.walletCredited === true, 'Valid payment.captured webhook settled & credited wallet');

    // Send duplicate webhook with same event ID
    const dupHook = await apiRequest('POST', '/api/v1/payment/webhooks/razorpay', hookPayloadStr, null, {
      'X-Razorpay-Signature': validSig,
      'X-Razorpay-Event-Id': eventId
    });
    assert(dupHook.status === 200 && dupHook.data.duplicate === true, 'Duplicate webhook ignored idempotently');

    balA = await apiRequest('GET', '/api/v1/wallet/balance', null, tokenA);
    assert(balA.data.data.availableBalance === 1250, 'Wallet balance accurately ₹1,250.00 after webhook (credited once)');

    // ====================================================
    // 7. Admin Auth & Partial + Full Refunds + Failed Refund
    // ====================================================
    console.log('\n--- 7. Admin Viewing, Partial/Full Refunds & Failed Refund ---');
    // Customer token must NOT access admin Razorpay routes
    const nonAdminList = await apiRequest('GET', '/api/v1/admin/razorpay/payments', null, tokenA);
    assert(nonAdminList.status === 401 || nonAdminList.status === 403, 'Customer JWT blocked from admin Razorpay endpoints');

    const adminList = await apiRequest('GET', '/api/v1/admin/razorpay/payments', null, adminToken);
    assert(adminList.status === 200 && adminList.data.payments.length >= 4, 'Admin lists Razorpay payments');

    // Partial refund on ord1 (₹500 -> refund ₹200)
    const partRef1 = await apiRequest('POST', '/api/v1/admin/razorpay/refunds', {
      paymentId: ord1.paymentId,
      amount: 200,
      reason: 'Partial refund test 1'
    }, adminToken);
    assert(partRef1.status === 201 && partRef1.data.refund?.gateway_refund_id, 'Partial refund ₹200 initiated on ₹500 payment');
    assert(partRef1.data.refund.acquirer_rrn === null, 'No fake UTR/RRN created before acquirer settles');

    balA = await apiRequest('GET', '/api/v1/wallet/balance', null, tokenA);
    assert(balA.data.data.availableBalance === 1050, 'Wallet balance reduced to ₹1,050.00 after ₹200 refund');

    // Sync refund status after Razorpay marks it processed with real RRN
    const rf1Id = partRef1.data.refund.gateway_refund_id;
    mockGatewayState.refunds.set(rf1Id, {
      ...mockGatewayState.refunds.get(rf1Id),
      status: 'processed',
      acquirer_data: { rrn: 'REAL_RRN_99887766' }
    });
    const rfSyncRes = await apiRequest('GET', `/api/v1/admin/razorpay/refunds/${partRef1.data.refund.id}/status`, null, adminToken);
    assert(rfSyncRes.status === 200 && rfSyncRes.data.refund.status === 'processed' && rfSyncRes.data.refund.acquirer_rrn === 'REAL_RRN_99887766', 'Refund status synced with real acquirer RRN');

    // Block refund exceeding remaining ₹300
    const overRef = await apiRequest('POST', '/api/v1/admin/razorpay/refunds', {
      paymentId: ord1.paymentId,
      amount: 350,
      reason: 'Exceeding remaining'
    }, adminToken);
    assert(overRef.status === 400, 'Blocks refund exceeding remaining payment amount');

    // Remaining partial refund ₹300 (completes full ₹500 refund on ord1)
    const partRef2 = await apiRequest('POST', '/api/v1/admin/razorpay/refunds', {
      paymentId: ord1.paymentId,
      amount: 300,
      reason: 'Final partial refund'
    }, adminToken);
    assert(partRef2.status === 201, 'Second partial refund ₹300 succeeded');
    const rf2Id = partRef2.data.refund.gateway_refund_id;
    // Simulate refund.processed webhook for rf2
    const rfHookPayload = JSON.stringify({
      entity: 'event',
      event: 'refund.processed',
      payload: {
        refund: {
          entity: {
            ...mockGatewayState.refunds.get(rf2Id),
            status: 'processed',
            acquirer_data: { rrn: 'REAL_RRN_55443322' }
          }
        }
      }
    });
    mockGatewayState.refunds.set(rf2Id, {
      ...mockGatewayState.refunds.get(rf2Id),
      status: 'processed',
      acquirer_data: { rrn: 'REAL_RRN_55443322' }
    });
    const rfHookRes = await apiRequest('POST', '/api/v1/payment/webhooks/razorpay', rfHookPayload, null, {
      'X-Razorpay-Signature': signWebhookRaw(rfHookPayload),
      'X-Razorpay-Event-Id': `evt_rf_${Date.now()}`
    });
    assert(rfHookRes.status === 200 && rfHookRes.data.outcome?.refund?.status === 'processed', 'refund.processed webhook updated refund & payment status');

    // Full refund on ordPend (₹400)
    const fullRef = await apiRequest('POST', '/api/v1/admin/razorpay/refunds', {
      paymentId: ordPend.paymentId,
      reason: 'Full refund test'
    }, adminToken);
    assert(fullRef.status === 201 && Number(fullRef.data.refund.amount) === 400, 'Full refund ₹400 initiated');
    balA = await apiRequest('GET', '/api/v1/wallet/balance', null, tokenA);
    assert(balA.data.data.availableBalance === 350, 'Wallet balance accurately ₹350.00 after ₹200 + ₹300 + ₹400 refunds');

    // Failed refund via Razorpay error -> wallet debit must be reversed!
    mockGatewayState.forceRefundError = 'Gateway bank rejected refund';
    const failRef = await apiRequest('POST', '/api/v1/admin/razorpay/refunds', {
      paymentId: ordHook.paymentId,
      amount: 100,
      reason: 'Failed refund test'
    }, adminToken);
    mockGatewayState.forceRefundError = null;
    assert(failRef.status === 400 || failRef.status === 502, 'Failed Razorpay refund returned gateway error');
    balA = await apiRequest('GET', '/api/v1/wallet/balance', null, tokenA);
    assert(balA.data.data.availableBalance === 350, 'Wallet balance restored to ₹350.00 after failed refund reversal');

    // Also test refund.failed webhook on a processing refund (fullRef) -> restores ₹400!
    const fullRfId = fullRef.data.refund.gateway_refund_id;
    mockGatewayState.refunds.set(fullRfId, {
      ...mockGatewayState.refunds.get(fullRfId),
      status: 'failed',
      error_description: 'Acquirer bank timeout'
    });
    const rfFailHookPayload = JSON.stringify({
      entity: 'event',
      event: 'refund.failed',
      payload: { refund: { entity: mockGatewayState.refunds.get(fullRfId) } }
    });
    const rfFailHookRes = await apiRequest('POST', '/api/v1/payment/webhooks/razorpay', rfFailHookPayload, null, {
      'X-Razorpay-Signature': signWebhookRaw(rfFailHookPayload),
      'X-Razorpay-Event-Id': `evt_rf_fail_${Date.now()}`
    });
    assert(rfFailHookRes.status === 200 && rfFailHookRes.data.outcome?.refund?.status === 'failed', 'refund.failed webhook updated refund status to failed');
    balA = await apiRequest('GET', '/api/v1/wallet/balance', null, tokenA);
    assert(balA.data.data.availableBalance === 750, 'Wallet balance restored to ₹750.00 after refund.failed webhook');

    // ====================================================
    // 8. Ledger & Transaction History Accuracy Check
    // ====================================================
    console.log('\n--- 8. Ledger & Transaction History Accuracy ---');
    const ledgerRes = await apiRequest('GET', '/api/v1/wallet/ledger?limit=50', null, tokenA);
    const ledgerCredits = ledgerRes.data.data.records
      .filter((r) => r.entryType === 'credit')
      .reduce((s, r) => s + r.amount, 0);
    const ledgerDebits = ledgerRes.data.data.records
      .filter((r) => r.entryType === 'debit')
      .reduce((s, r) => s + r.amount, 0);
    // Initial balance was 100, so 100 + ledgerCredits - ledgerDebits must equal 750
    assert(100 + ledgerCredits - ledgerDebits === 750, `Ledger net flow matches wallet balance (100 + ${ledgerCredits} - ${ledgerDebits} = 750)`);

    const txRes = await apiRequest('GET', '/api/v1/transactions?limit=50', null, tokenA);
    assert(txRes.status === 200 && txRes.data.data.transactions.length >= 6, 'Transaction history lists completed, pending/failed/cancelled, and refund entries');
    const completedOrd1Tx = txRes.data.data.transactions.find((t) => t.gatewayOrderId === ord1.orderId);
    assert(completedOrd1Tx && completedOrd1Tx.gatewayPaymentId === pay1Id && completedOrd1Tx.status === 'completed', 'Transaction history contains Razorpay Order & Payment IDs');

    const txDetailRes = await apiRequest('GET', `/api/v1/transactions/${completedOrd1Tx.id}`, null, tokenA);
    assert(txDetailRes.status === 200 && txDetailRes.data.data.gatewayOrderId === ord1.orderId, 'Transaction detail endpoint returns Razorpay metadata');

    const txSummaryRes = await apiRequest('GET', '/api/v1/transactions/summary', null, tokenA);
    assert(txSummaryRes.status === 200, 'Transaction summary retrieved');
    assert(
      txSummaryRes.data.data.totalCredit === ledgerCredits && txSummaryRes.data.data.totalDebit === ledgerDebits,
      `Transaction summary (${txSummaryRes.data.data.totalCredit} / ${txSummaryRes.data.data.totalDebit}) matches ledger (${ledgerCredits} / ${ledgerDebits})`
    );

    const adminPayDet = await apiRequest('GET', `/api/v1/admin/razorpay/payments/${ord1.paymentId}`, null, adminToken);
    assert(adminPayDet.status === 200 && adminPayDet.data.payment.gateway_status === 'refunded' && adminPayDet.data.refunds.length === 2, 'Admin payment details shows refunded status and both partial refunds');

    console.log('\n==================================================================');
    console.log(`RAZORPAY TEST RESULTS: ${passedTests} OF ${totalTests} TESTS PASSED (100%)`);
    console.log('==================================================================\n');
  } finally {
    razorpayService._setClientFactoryForTests(null);
    // Cleanup all test rows created in MySQL
    try {
      if (createdPaymentIds.length > 0) {
        const placeholders = createdPaymentIds.map(() => '?').join(',');
        await db.execute(
          `DELETE FROM ledger_entries WHERE ledger_transaction_id IN (
             SELECT id FROM ledger_transactions WHERE (reference_type = 'razorpay_topup' AND reference_id IN (${placeholders}))
             OR (reference_type IN ('razorpay_refund', 'razorpay_refund_reversal') AND reference_id IN (SELECT id FROM refunds WHERE payment_id IN (${placeholders})))
           )`,
          [...createdPaymentIds, ...createdPaymentIds]
        );
        await db.execute(
          `DELETE FROM ledger_transactions WHERE (reference_type = 'razorpay_topup' AND reference_id IN (${placeholders}))
           OR (reference_type IN ('razorpay_refund', 'razorpay_refund_reversal') AND reference_id IN (SELECT id FROM refunds WHERE payment_id IN (${placeholders})))`,
          [...createdPaymentIds, ...createdPaymentIds]
        );
        await db.execute(`DELETE FROM transactions WHERE payment_id IN (${placeholders})`, createdPaymentIds);
        await db.execute(`DELETE FROM refunds WHERE payment_id IN (${placeholders})`, createdPaymentIds);
        await db.execute(`DELETE FROM payment_attempts WHERE payment_id IN (${placeholders})`, createdPaymentIds);
        await db.execute(`DELETE FROM payments WHERE id IN (${placeholders})`, createdPaymentIds);
      }
      if (userAId || userBId) {
        const uids = [userAId, userBId].filter(Boolean);
        const up = uids.map(() => '?').join(',');
        await db.execute(`DELETE FROM notifications WHERE user_id IN (${up})`, uids);
        await db.execute(`DELETE FROM kyc_records WHERE user_id IN (${up})`, uids);
        await db.execute(`DELETE FROM wallets WHERE user_id IN (${up})`, uids);
        await db.execute(`DELETE FROM sessions WHERE user_id IN (${up})`, uids);
        await db.execute(`DELETE FROM users WHERE id IN (${up})`, uids);
      }
      if (adminId) {
        await db.execute(`DELETE FROM audit_logs WHERE action LIKE 'RAZORPAY_%'`);
        await db.execute(`DELETE FROM admin_sessions WHERE admin_id = ?`, [adminId]);
        await db.execute(`DELETE FROM admins WHERE id = ?`, [adminId]);
      }
      await db.execute(
        `DELETE FROM webhook_delivery_logs WHERE provider_event_id IN (SELECT id FROM provider_webhook_events WHERE event_id LIKE 'evt_%')`
      );
      await db.execute(`DELETE FROM provider_webhook_events WHERE event_id LIKE 'evt_%'`);
      await db.execute(`DELETE FROM provider_transactions WHERE provider_reference LIKE 'order_test_%' OR provider_reference LIKE 'pay_test_%'`);
    } catch (cleanErr) {
      console.warn('Cleanup warning:', cleanErr.message);
    }
    if (server) server.close();
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Test Suite Error:', err);
    process.exit(1);
  });
