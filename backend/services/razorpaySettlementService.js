const db = require('../config/db');
const { randomUUID } = require('crypto');
const razorpayService = require('./razorpayService');
const { ensureRazorpaySchema } = require('../scripts/migrateRazorpay');

let schemaReadyPromise = null;
async function ensureSchemaOnce() {
  if (!schemaReadyPromise) {
    schemaReadyPromise = ensureRazorpaySchema().catch((err) => {
      schemaReadyPromise = null;
      throw err;
    });
  }
  return schemaReadyPromise;
}

const toDecimal = (val) => parseFloat(Number(val || 0).toFixed(2));
const toPaise = (rupees) => Math.round(toDecimal(rupees) * 100);

async function getRazorpayProviderId(connection = db) {
  await ensureSchemaOnce();
  const [rows] = await connection.execute(
    `SELECT id FROM payment_providers WHERE LOWER(provider_name) = 'razorpay' LIMIT 1`
  );
  if (rows.length > 0) return rows[0].id;
  const [ins] = await connection.execute(
    `INSERT INTO payment_providers (provider_name, provider_type, status)
     VALUES ('Razorpay', 'payment_gateway', 'active')`
  );
  return ins.insertId;
}

async function recordPaymentAttempt(connection, { paymentId, providerReference, status, errorCode = null, errorMessage = null }) {
  const [rows] = await connection.execute(
    `SELECT COALESCE(MAX(attempt_number), 0) AS max_attempt FROM payment_attempts WHERE payment_id = ?`,
    [paymentId]
  );
  const nextAttempt = Number(rows[0]?.max_attempt || 0) + 1;
  await connection.execute(
    `INSERT INTO payment_attempts (payment_id, attempt_number, provider_reference, status, error_code, error_message)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      paymentId,
      nextAttempt,
      providerReference || null,
      String(status).slice(0, 30),
      errorCode ? String(errorCode).slice(0, 100) : null,
      errorMessage ? String(errorMessage).slice(0, 500) : null
    ]
  );
}

async function upsertProviderTransaction(connection, { providerId, internalReference, providerReference, amount, currency, status, payload }) {
  const sanitized = payload ? JSON.stringify(razorpayService.sanitizeGatewayPayload(payload)) : null;
  await connection.execute(
    `INSERT INTO provider_transactions (provider_id, internal_reference, provider_reference, amount, currency, status, provider_payload)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       provider_reference = COALESCE(VALUES(provider_reference), provider_reference),
       status = VALUES(status),
       provider_payload = COALESCE(VALUES(provider_payload), provider_payload)`,
    [
      providerId,
      internalReference,
      providerReference || null,
      toDecimal(amount),
      String(currency || 'INR').toUpperCase(),
      String(status).slice(0, 30),
      sanitized
    ]
  );
}

/**
 * Validates wallet KYC capacity before order creation.
 */
async function checkWalletTopupEligibility(connection, userId, amount) {
  let [wallets] = await connection.execute(
    `SELECT id, currency, available_balance, status FROM wallets WHERE user_id = ? LIMIT 1 FOR UPDATE`,
    [userId]
  );
  if (wallets.length === 0) {
    await connection.execute(
      `INSERT INTO wallets (user_id, currency, available_balance, status) VALUES (?, 'INR', 0.0000, 'active')`,
      [userId]
    );
    [wallets] = await connection.execute(
      `SELECT id, currency, available_balance, status FROM wallets WHERE user_id = ? LIMIT 1 FOR UPDATE`,
      [userId]
    );
  }
  const wallet = wallets[0];
  if (wallet.status !== 'active') {
    const err = new Error('Wallet is not active.');
    err.statusCode = 403;
    throw err;
  }

  const prevBal = toDecimal(wallet.available_balance);
  const newBal = toDecimal(prevBal + amount);

  const [kycRows] = await connection.execute(
    `SELECT verification_status FROM kyc_records WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`,
    [userId]
  );
  const kycStatus = kycRows.length > 0 ? kycRows[0].verification_status : 'unverified';
  const maxCap = kycStatus === 'verified' ? 200000 : 100000;

  if (newBal > maxCap) {
    const headroom = toDecimal(Math.max(0, maxCap - prevBal));
    const err = new Error(
      `Wallet capacity exceeded (₹${maxCap.toLocaleString('en-IN')} max). You can add up to ₹${headroom.toLocaleString('en-IN', { minimumFractionDigits: 2 })}.`
    );
    err.statusCode = 400;
    throw err;
  }

  return { wallet, prevBal, newBal, maxCap, kycStatus };
}

/**
 * Settles a Razorpay payment based on a VERIFIED live Razorpay Payment object.
 * Guarantees idempotency via FOR UPDATE + wallet_credited guard + uq_ledger_reference.
 */
async function reconcileRazorpayPayment({
  internalPaymentId = null,
  razorpayOrderId = null,
  rzpPayment,
  signature = null,
  source = 'verify_callback'
}) {
  if (!rzpPayment || !rzpPayment.id) {
    const err = new Error('Valid Razorpay payment payload is required.');
    err.statusCode = 400;
    throw err;
  }

  await ensureSchemaOnce();
  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    let query = `SELECT * FROM payments WHERE `;
    const params = [];
    if (internalPaymentId) {
      query += `id = ?`;
      params.push(Number(internalPaymentId));
    } else if (razorpayOrderId || rzpPayment.order_id) {
      query += `gateway_order_id = ?`;
      params.push(razorpayOrderId || rzpPayment.order_id);
    } else {
      query += `gateway_payment_id = ?`;
      params.push(rzpPayment.id);
    }
    query += ` LIMIT 1 FOR UPDATE`;

    const [payRows] = await connection.execute(query, params);
    if (payRows.length === 0) {
      await connection.rollback();
      const err = new Error('Internal payment order mapping not found.');
      err.statusCode = 404;
      throw err;
    }

    const payment = payRows[0];
    const providerId = payment.provider_id || (await getRazorpayProviderId(connection));

    // Validate order ID consistency
    const expectedOrderId = payment.gateway_order_id;
    if (expectedOrderId && rzpPayment.order_id && rzpPayment.order_id !== expectedOrderId) {
      await recordPaymentAttempt(connection, {
        paymentId: payment.id,
        providerReference: rzpPayment.id,
        status: 'failed',
        errorCode: 'ORDER_ID_MISMATCH',
        errorMessage: `Expected order ${expectedOrderId} but Razorpay payment belongs to ${rzpPayment.order_id}`
      });
      await connection.commit();
      const err = new Error('Razorpay payment order_id does not match internal order.');
      err.statusCode = 400;
      err.code = 'ORDER_ID_MISMATCH';
      throw err;
    }

    // Validate exact amount and currency match
    const expectedPaise = toPaise(payment.amount);
    const actualPaise = Number(rzpPayment.amount);
    const expectedCurrency = String(payment.currency || 'INR').toUpperCase();
    const actualCurrency = String(rzpPayment.currency || 'INR').toUpperCase();

    if (!Number.isFinite(actualPaise) || actualPaise !== expectedPaise || actualCurrency !== expectedCurrency) {
      await connection.execute(
        `UPDATE payments
         SET status = IF(wallet_credited = 1, status, 'failed'),
             gateway_status = 'amount_mismatch',
             gateway_payment_id = COALESCE(gateway_payment_id, ?),
             error_code = 'AMOUNT_CURRENCY_MISMATCH',
             error_description = ?
         WHERE id = ?`,
        [
          rzpPayment.id,
          `Expected ${expectedPaise} ${expectedCurrency}, got ${actualPaise} ${actualCurrency}`,
          payment.id
        ]
      );
      if (!payment.wallet_credited) {
        await connection.execute(
          `UPDATE transactions SET status = 'failed' WHERE payment_id = ? AND status IN ('initiated', 'pending')`,
          [payment.id]
        );
      }
      await recordPaymentAttempt(connection, {
        paymentId: payment.id,
        providerReference: rzpPayment.id,
        status: 'failed',
        errorCode: 'AMOUNT_CURRENCY_MISMATCH',
        errorMessage: `Expected ${expectedPaise} ${expectedCurrency}, received ${actualPaise} ${actualCurrency}`
      });
      await connection.commit();
      const err = new Error('Payment amount or currency mismatch detected.');
      err.statusCode = 400;
      err.code = 'AMOUNT_MISMATCH';
      throw err;
    }

    const rzpStatus = String(rzpPayment.status || '').toLowerCase();
    const rzpMethod = rzpPayment.method ? String(rzpPayment.method).toLowerCase() : payment.payment_method;
    const sanitizedMeta = JSON.stringify(
      razorpayService.sanitizeGatewayPayload({
        method: rzpPayment.method || null,
        bank: rzpPayment.bank || null,
        wallet: rzpPayment.wallet || null,
        vpa: rzpPayment.vpa || null,
        card_id: rzpPayment.card_id || null,
        email: rzpPayment.email || null,
        contact: rzpPayment.contact || null,
        fee: rzpPayment.fee ?? null,
        tax: rzpPayment.tax ?? null,
        acquirer_data: rzpPayment.acquirer_data || null,
        source
      })
    );

    // Case A: Already credited / settled -> return idempotent success without re-crediting
    if (payment.wallet_credited === 1 || String(payment.status).toLowerCase() === 'success') {
      const [wallets] = await connection.execute(
        `SELECT id, available_balance FROM wallets WHERE user_id = ? LIMIT 1`,
        [payment.user_id]
      );
      const currentBal = wallets.length > 0 ? toDecimal(wallets[0].available_balance) : 0;
      await connection.commit();
      return {
        alreadyProcessed: true,
        walletCredited: true,
        status: 'success',
        gatewayStatus: payment.gateway_status || rzpStatus,
        paymentId: payment.id,
        orderId: payment.gateway_order_id,
        gatewayPaymentId: payment.gateway_payment_id || rzpPayment.id,
        amount: toDecimal(payment.amount),
        availableBalance: currentBal,
        paymentMethod: payment.payment_method
      };
    }

    // Case B: Captured on Razorpay -> Credit wallet atomically ONCE
    if (rzpStatus === 'captured') {
      const topupAmount = toDecimal(payment.amount);
      const { wallet, prevBal, newBal } = await checkWalletTopupEligibility(connection, payment.user_id, topupAmount);

      await connection.execute(`UPDATE wallets SET available_balance = ? WHERE id = ?`, [newBal, wallet.id]);

      await connection.execute(
        `UPDATE payments
         SET status = 'success',
             payment_method = ?,
             provider_reference = ?,
             provider_transaction_id = ?,
             gateway_payment_id = ?,
             gateway_signature = COALESCE(?, gateway_signature),
             gateway_status = 'captured',
             wallet_credited = 1,
             captured_at = COALESCE(captured_at, NOW()),
             credited_at = NOW(),
             error_code = NULL,
             error_description = NULL,
             metadata = ?
         WHERE id = ?`,
        [
          rzpMethod || 'razorpay',
          rzpPayment.id,
          rzpPayment.id,
          rzpPayment.id,
          signature || null,
          sanitizedMeta,
          payment.id
        ]
      );

      // Update or create transaction record
      const txnDesc = `Wallet top-up via Razorpay (${(rzpMethod || 'checkout').toUpperCase()}) [${rzpPayment.id}]`;
      const [existingTx] = await connection.execute(
        `SELECT id FROM transactions WHERE payment_id = ? LIMIT 1 FOR UPDATE`,
        [payment.id]
      );
      let transactionId;
      if (existingTx.length > 0) {
        transactionId = existingTx[0].id;
        await connection.execute(
          `UPDATE transactions SET status = 'completed', description = ? WHERE id = ?`,
          [txnDesc, transactionId]
        );
      } else {
        const [txRes] = await connection.execute(
          `INSERT INTO transactions (user_id, payment_id, transaction_type, amount, status, description)
           VALUES (?, ?, 'deposit', ?, 'completed', ?)`,
          [payment.user_id, payment.id, topupAmount, txnDesc]
        );
        transactionId = txRes.insertId;
      }

      // Double-entry ledger with UNIQUE KEY uq_ledger_reference (reference_type, reference_id, transaction_type)
      const [ltRes] = await connection.execute(
        `INSERT INTO ledger_transactions (reference_type, reference_id, transaction_type, status, description)
         VALUES ('razorpay_topup', ?, 'wallet_credit', 'completed', ?)`,
        [payment.id, txnDesc]
      );
      await connection.execute(
        `INSERT INTO ledger_entries (ledger_transaction_id, wallet_id, entry_type, amount)
         VALUES (?, ?, 'credit', ?)`,
        [ltRes.insertId, wallet.id, topupAmount]
      );

      await recordPaymentAttempt(connection, {
        paymentId: payment.id,
        providerReference: rzpPayment.id,
        status: 'captured'
      });

      await upsertProviderTransaction(connection, {
        providerId,
        internalReference: payment.public_id,
        providerReference: rzpPayment.id,
        amount: topupAmount,
        currency: payment.currency,
        status: 'captured',
        payload: rzpPayment
      });

      await connection.commit();

      // Best-effort notification outside DB lock
      try {
        const NotificationService = require('./notificationService');
        await NotificationService.notify({
          userId: payment.user_id,
          title: 'Money Added via Razorpay',
          message: `₹${topupAmount.toLocaleString('en-IN', { minimumFractionDigits: 2 })} has been credited to your ApnaPay Wallet (Payment ID: ${rzpPayment.id}).`,
          category: 'wallet',
          type: 'success'
        });
      } catch (_) {}

      return {
        alreadyProcessed: false,
        walletCredited: true,
        status: 'success',
        gatewayStatus: 'captured',
        paymentId: payment.id,
        transactionId,
        orderId: payment.gateway_order_id,
        gatewayPaymentId: rzpPayment.id,
        amount: topupAmount,
        previousBalance: prevBal,
        availableBalance: newBal,
        paymentMethod: rzpMethod || 'razorpay',
        acquirerRrn: rzpPayment.acquirer_data?.rrn || rzpPayment.acquirer_data?.upi_transaction_id || null
      };
    }

    // Case C: Pending / Authorized / Created -> DO NOT credit wallet
    if (['created', 'authorized'].includes(rzpStatus)) {
      await connection.execute(
        `UPDATE payments
         SET status = 'pending',
             payment_method = COALESCE(?, payment_method),
             provider_reference = COALESCE(?, provider_reference),
             provider_transaction_id = COALESCE(?, provider_transaction_id),
             gateway_payment_id = COALESCE(?, gateway_payment_id),
             gateway_signature = COALESCE(?, gateway_signature),
             gateway_status = ?,
             metadata = ?
         WHERE id = ?`,
        [
          rzpMethod || null,
          rzpPayment.id,
          rzpPayment.id,
          rzpPayment.id,
          signature || null,
          rzpStatus,
          sanitizedMeta,
          payment.id
        ]
      );
      await connection.execute(
        `UPDATE transactions SET status = 'pending' WHERE payment_id = ? AND status IN ('initiated', 'pending')`,
        [payment.id]
      );
      await recordPaymentAttempt(connection, {
        paymentId: payment.id,
        providerReference: rzpPayment.id,
        status: rzpStatus
      });
      await upsertProviderTransaction(connection, {
        providerId,
        internalReference: payment.public_id,
        providerReference: rzpPayment.id,
        amount: payment.amount,
        currency: payment.currency,
        status: rzpStatus,
        payload: rzpPayment
      });
      await connection.commit();

      return {
        alreadyProcessed: false,
        walletCredited: false,
        pending: true,
        status: 'pending',
        gatewayStatus: rzpStatus,
        paymentId: payment.id,
        orderId: payment.gateway_order_id,
        gatewayPaymentId: rzpPayment.id,
        amount: toDecimal(payment.amount),
        paymentMethod: rzpMethod || 'razorpay'
      };
    }

    // Case D: Failed or other terminal non-captured status -> DO NOT credit wallet
    const errCode = rzpPayment.error_code || 'PAYMENT_FAILED';
    const errDesc = rzpPayment.error_description || rzpPayment.error_reason || `Payment status is ${rzpStatus}`;
    await connection.execute(
      `UPDATE payments
       SET status = 'failed',
           payment_method = COALESCE(?, payment_method),
           provider_reference = COALESCE(?, provider_reference),
           provider_transaction_id = COALESCE(?, provider_transaction_id),
           gateway_payment_id = COALESCE(?, gateway_payment_id),
           gateway_status = ?,
           error_code = ?,
           error_description = ?,
           metadata = ?
       WHERE id = ?`,
      [
        rzpMethod || null,
        rzpPayment.id,
        rzpPayment.id,
        rzpPayment.id,
        rzpStatus || 'failed',
        String(errCode).slice(0, 100),
        String(errDesc).slice(0, 500),
        sanitizedMeta,
        payment.id
      ]
    );
    await connection.execute(
      `UPDATE transactions SET status = 'failed' WHERE payment_id = ? AND status IN ('initiated', 'pending')`,
      [payment.id]
    );
    await recordPaymentAttempt(connection, {
      paymentId: payment.id,
      providerReference: rzpPayment.id,
      status: 'failed',
      errorCode: errCode,
      errorMessage: errDesc
    });
    await upsertProviderTransaction(connection, {
      providerId,
      internalReference: payment.public_id,
      providerReference: rzpPayment.id,
      amount: payment.amount,
      currency: payment.currency,
      status: 'failed',
      payload: rzpPayment
    });
    await connection.commit();

    return {
      alreadyProcessed: false,
      walletCredited: false,
      failed: true,
      status: 'failed',
      gatewayStatus: rzpStatus || 'failed',
      paymentId: payment.id,
      orderId: payment.gateway_order_id,
      gatewayPaymentId: rzpPayment.id,
      amount: toDecimal(payment.amount),
      errorCode: errCode,
      errorDescription: errDesc
    };
  } catch (err) {
    await connection.rollback().catch(() => {});
    throw err;
  } finally {
    connection.release();
  }
}

/**
 * Initiates a full or partial Razorpay refund for an eligible captured payment.
 * Atomically locks payment + wallet, creates Razorpay refund, and updates DB state.
 * Never fabricates UTR/ARN or success status.
 */
async function initiateRazorpayRefund({
  paymentId,
  amount = null,
  reason = 'Customer / Admin requested refund',
  speed = 'normal',
  adminId = null,
  disputeId = null,
  idempotencyKey = null
}) {
  await ensureSchemaOnce();

  // Phase 1: Validate eligibility and reserve/check wallet & payment under lock
  let connection = await db.getConnection();
  let payment;
  let refundAmount;
  let alreadyRefunded;
  let refundRowId;
  let refundCode;

  try {
    await connection.beginTransaction();

    const [payRows] = await connection.execute(
      `SELECT * FROM payments WHERE id = ? LIMIT 1 FOR UPDATE`,
      [Number(paymentId)]
    );
    if (payRows.length === 0) {
      const err = new Error('Payment not found.');
      err.statusCode = 404;
      throw err;
    }
    payment = payRows[0];

    if (!payment.gateway_payment_id) {
      const err = new Error('This payment does not have a Razorpay payment ID.');
      err.statusCode = 400;
      throw err;
    }

    if (String(payment.status).toLowerCase() !== 'success') {
      const err = new Error('Only captured/successful Razorpay payments are eligible for refund.');
      err.statusCode = 400;
      throw err;
    }

    // Idempotency check if idempotencyKey supplied
    if (idempotencyKey) {
      const [existingIdemp] = await connection.execute(
        `SELECT * FROM refunds WHERE idempotency_key = ? LIMIT 1`,
        [String(idempotencyKey)]
      );
      if (existingIdemp.length > 0) {
        await connection.commit();
        return { duplicate: true, refund: existingIdemp[0] };
      }
    }

    const [sumRows] = await connection.execute(
      `SELECT COALESCE(SUM(amount), 0) AS total_refunded
       FROM refunds
       WHERE payment_id = ? AND LOWER(status) NOT IN ('failed', 'rejected')`,
      [payment.id]
    );
    alreadyRefunded = toDecimal(sumRows[0]?.total_refunded || 0);
    const originalAmount = toDecimal(payment.amount);
    const remaining = toDecimal(originalAmount - alreadyRefunded);

    if (remaining <= 0) {
      const err = new Error('Payment is already fully refunded.');
      err.statusCode = 400;
      throw err;
    }

    refundAmount = amount !== null && amount !== undefined && amount !== '' ? toDecimal(amount) : remaining;
    if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
      const err = new Error('Valid positive refund amount is required.');
      err.statusCode = 400;
      throw err;
    }
    if (refundAmount > remaining) {
      const err = new Error(`Refund amount ₹${refundAmount.toFixed(2)} exceeds remaining refundable amount ₹${remaining.toFixed(2)}.`);
      err.statusCode = 400;
      throw err;
    }

    // If this payment funded the wallet, ensure wallet has sufficient balance to reverse the top-up
    if (payment.wallet_credited === 1) {
      const [wallets] = await connection.execute(
        `SELECT id, available_balance FROM wallets WHERE user_id = ? LIMIT 1 FOR UPDATE`,
        [payment.user_id]
      );
      if (wallets.length === 0 || toDecimal(wallets[0].available_balance) < refundAmount) {
        const avail = wallets.length > 0 ? toDecimal(wallets[0].available_balance) : 0;
        const err = new Error(
          `Insufficient wallet balance to refund top-up (Available: ₹${avail.toFixed(2)}, Required: ₹${refundAmount.toFixed(2)}).`
        );
        err.statusCode = 400;
        throw err;
      }
    }

    refundCode = `RF-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
    const providerId = payment.provider_id || (await getRazorpayProviderId(connection));

    const [ins] = await connection.execute(
      `INSERT INTO refunds
       (user_id, refund_code, payment_id, dispute_id, provider_id, amount, currency, reason, speed_requested, gateway_payment_id, status, initiated_by_admin_id, idempotency_key, initiated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'processing', ?, ?, NOW())`,
      [
        payment.user_id,
        refundCode,
        payment.id,
        disputeId || null,
        providerId,
        refundAmount,
        payment.currency || 'INR',
        String(reason || 'Refund requested').slice(0, 255),
        speed === 'optimum' ? 'optimum' : 'normal',
        payment.gateway_payment_id,
        adminId || null,
        idempotencyKey || null
      ]
    );
    refundRowId = ins.insertId;

    // Debit wallet immediately on initiation to prevent concurrent double-spend; reversed if Razorpay refund fails
    if (payment.wallet_credited === 1) {
      const [wallets] = await connection.execute(
        `SELECT id, available_balance FROM wallets WHERE user_id = ? LIMIT 1 FOR UPDATE`,
        [payment.user_id]
      );
      const wallet = wallets[0];
      const newBal = toDecimal(toDecimal(wallet.available_balance) - refundAmount);
      await connection.execute(`UPDATE wallets SET available_balance = ? WHERE id = ?`, [newBal, wallet.id]);

      const desc = `Wallet debit for Razorpay refund (${payment.gateway_payment_id})`;
      const [txRes] = await connection.execute(
        `INSERT INTO transactions (user_id, payment_id, refund_id, transaction_type, amount, status, description)
         VALUES (?, ?, ?, 'wallet_refund_debit', ?, 'completed', ?)`,
        [payment.user_id, payment.id, refundRowId, refundAmount, desc]
      );
      const [ltRes] = await connection.execute(
        `INSERT INTO ledger_transactions (reference_type, reference_id, transaction_type, status, description)
         VALUES ('razorpay_refund', ?, 'wallet_debit', 'completed', ?)`,
        [refundRowId, desc]
      );
      await connection.execute(
        `INSERT INTO ledger_entries (ledger_transaction_id, wallet_id, entry_type, amount)
         VALUES (?, ?, 'debit', ?)`,
        [ltRes.insertId, wallet.id, refundAmount]
      );
      void txRes;
    }

    await connection.commit();
  } catch (err) {
    await connection.rollback().catch(() => {});
    throw err;
  } finally {
    connection.release();
  }

  // Phase 2: Call Razorpay Refund API outside DB lock
  let rzpRefund;
  try {
    rzpRefund = await razorpayService.createRefund({
      paymentId: payment.gateway_payment_id,
      amountPaise: toPaise(refundAmount),
      speed,
      receipt: refundCode,
      notes: {
        internalPaymentId: String(payment.id),
        internalRefundId: String(refundRowId),
        reason: String(reason || '').slice(0, 120)
      }
    });
  } catch (gatewayErr) {
    // Razorpay API rejected refund -> mark failed & reverse wallet debit
    const failMsg =
      gatewayErr?.error?.description || gatewayErr?.message || 'Razorpay refund API error';
    await reconcileRazorpayRefund({
      internalRefundId: refundRowId,
      rzpRefund: {
        id: null,
        payment_id: payment.gateway_payment_id,
        amount: toPaise(refundAmount),
        status: 'failed',
        error_description: failMsg
      }
    });
    const err = new Error(failMsg);
    err.statusCode = gatewayErr?.statusCode || 502;
    throw err;
  }

  // Phase 3: Persist verified Razorpay refund response
  return reconcileRazorpayRefund({
    internalRefundId: refundRowId,
    rzpRefund
  });
}

/**
 * Updates refund record & parent payment/wallet state using a VERIFIED Razorpay refund object.
 */
async function reconcileRazorpayRefund({ internalRefundId = null, rzpRefund }) {
  await ensureSchemaOnce();
  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    let query = `SELECT * FROM refunds WHERE `;
    const params = [];
    if (internalRefundId) {
      query += `id = ?`;
      params.push(Number(internalRefundId));
    } else if (rzpRefund?.id) {
      query += `gateway_refund_id = ?`;
      params.push(rzpRefund.id);
    } else {
      const err = new Error('Refund identifier is required.');
      err.statusCode = 400;
      throw err;
    }
    query += ` LIMIT 1 FOR UPDATE`;

    const [refRows] = await connection.execute(query, params);
    if (refRows.length === 0) {
      await connection.rollback();
      const err = new Error('Refund record not found.');
      err.statusCode = 404;
      throw err;
    }

    const refund = refRows[0];
    const [payRows] = await connection.execute(
      `SELECT * FROM payments WHERE id = ? LIMIT 1 FOR UPDATE`,
      [refund.payment_id]
    );
    const payment = payRows[0];

    const rzpStatus = String(rzpRefund?.status || 'pending').toLowerCase();
    const mappedStatus =
      rzpStatus === 'processed' ? 'processed' : rzpStatus === 'failed' ? 'failed' : 'processing';

    // Real acquirer RRN / ARN only when Razorpay actually provides it
    const realRrn =
      rzpRefund?.acquirer_data?.rrn ||
      rzpRefund?.acquirer_data?.arn ||
      refund.acquirer_rrn ||
      null;

    const sanitizedPayload = rzpRefund ? JSON.stringify(razorpayService.sanitizeGatewayPayload(rzpRefund)) : refund.gateway_payload;
    const failureReason =
      mappedStatus === 'failed'
        ? rzpRefund?.error_description || rzpRefund?.failure_reason || 'Refund failed at Razorpay/acquirer'
        : null;

    await connection.execute(
      `UPDATE refunds
       SET gateway_refund_id = COALESCE(?, gateway_refund_id),
           provider_refund_reference = COALESCE(?, provider_refund_reference),
           speed_processed = COALESCE(?, speed_processed),
           acquirer_rrn = COALESCE(?, acquirer_rrn),
           status = ?,
           failure_reason = ?,
           processed_at = CASE WHEN ? = 'processed' THEN COALESCE(processed_at, NOW()) ELSE processed_at END,
           completed_at = CASE WHEN ? = 'processed' THEN COALESCE(completed_at, NOW()) ELSE completed_at END,
           gateway_payload = COALESCE(?, gateway_payload)
       WHERE id = ?`,
      [
        rzpRefund?.id || null,
        rzpRefund?.id || null,
        rzpRefund?.speed_processed || null,
        realRrn,
        mappedStatus,
        failureReason,
        mappedStatus,
        mappedStatus,
        sanitizedPayload,
        refund.id
      ]
    );

    if (mappedStatus === 'processed') {
      if (payment) {
        const [sumRows] = await connection.execute(
          `SELECT COALESCE(SUM(amount), 0) AS total_refunded
           FROM refunds
           WHERE payment_id = ? AND LOWER(status) IN ('processed', 'processing', 'completed', 'successful')`,
          [payment.id]
        );
        const totalRefunded = toDecimal(sumRows[0]?.total_refunded || 0);
        const nextGatewayStatus = totalRefunded >= toDecimal(payment.amount) ? 'refunded' : 'partially_refunded';
        await connection.execute(`UPDATE payments SET gateway_status = ? WHERE id = ?`, [
          nextGatewayStatus,
          payment.id
        ]);
      }
    } else if (mappedStatus === 'failed') {
      // Reverse the wallet debit if a debit ledger entry was previously posted and not yet reversed
      if (payment && payment.wallet_credited === 1) {
        const [debitRows] = await connection.execute(
          `SELECT id FROM ledger_transactions WHERE reference_type = 'razorpay_refund' AND reference_id = ? AND transaction_type = 'wallet_debit' LIMIT 1`,
          [refund.id]
        );
        const [revRows] = await connection.execute(
          `SELECT id FROM ledger_transactions WHERE reference_type = 'razorpay_refund_reversal' AND reference_id = ? AND transaction_type = 'wallet_credit' LIMIT 1`,
          [refund.id]
        );
        if (debitRows.length > 0 && revRows.length === 0) {
          const [wallets] = await connection.execute(
            `SELECT id, available_balance FROM wallets WHERE user_id = ? LIMIT 1 FOR UPDATE`,
            [payment.user_id]
          );
          if (wallets.length > 0) {
            const wallet = wallets[0];
            const refundAmt = toDecimal(refund.amount);
            const restoredBal = toDecimal(toDecimal(wallet.available_balance) + refundAmt);
            await connection.execute(`UPDATE wallets SET available_balance = ? WHERE id = ?`, [restoredBal, wallet.id]);

            const revDesc = `Refund failed reversal (${rzpRefund?.id || refund.refund_code})`;
            const [revTx] = await connection.execute(
              `INSERT INTO transactions (user_id, payment_id, refund_id, transaction_type, amount, status, description)
               VALUES (?, ?, ?, 'deposit', ?, 'completed', ?)`,
              [payment.user_id, payment.id, refund.id, refundAmt, revDesc]
            );
            const [revLt] = await connection.execute(
              `INSERT INTO ledger_transactions (reference_type, reference_id, transaction_type, status, description)
               VALUES ('razorpay_refund_reversal', ?, 'wallet_credit', 'completed', ?)`,
              [refund.id, revDesc]
            );
            await connection.execute(
              `INSERT INTO ledger_entries (ledger_transaction_id, wallet_id, entry_type, amount)
               VALUES (?, ?, 'credit', ?)`,
              [revLt.insertId, wallet.id, refundAmt]
            );
            void revTx;
          }
        }
      }
    }

    const [updatedRows] = await connection.execute(`SELECT * FROM refunds WHERE id = ? LIMIT 1`, [refund.id]);
    await connection.commit();
    return { duplicate: false, refund: updatedRows[0] };
  } catch (err) {
    await connection.rollback().catch(() => {});
    throw err;
  } finally {
    connection.release();
  }
}

module.exports = {
  ensureSchemaOnce,
  toDecimal,
  toPaise,
  getRazorpayProviderId,
  recordPaymentAttempt,
  upsertProviderTransaction,
  checkWalletTopupEligibility,
  reconcileRazorpayPayment,
  initiateRazorpayRefund,
  reconcileRazorpayRefund
};
