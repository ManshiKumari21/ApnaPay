/**
 * ApnaPay Database Migration Script: Razorpay Payment Gateway Support
 * Safely extends existing payment_providers, payments, and refunds tables without duplicating tables.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const db = require('../config/db');

async function getExistingColumns(connection, tableName) {
  const [rows] = await connection.query(`DESCRIBE \`${tableName}\``);
  return new Set(rows.map((r) => r.Field));
}

async function getExistingIndexes(connection, tableName) {
  const [rows] = await connection.query(`SHOW INDEX FROM \`${tableName}\``);
  return new Set(rows.map((r) => r.Key_name));
}

async function addMissingColumns(connection, tableName, columnsDef) {
  const existing = await getExistingColumns(connection, tableName);
  for (const [colName, colSql] of columnsDef) {
    if (!existing.has(colName)) {
      await connection.query(`ALTER TABLE \`${tableName}\` ADD COLUMN \`${colName}\` ${colSql}`);
      console.log(`  + Added column ${tableName}.${colName}`);
    }
  }
}

async function addMissingIndex(connection, tableName, indexName, indexSql) {
  const existing = await getExistingIndexes(connection, tableName);
  if (!existing.has(indexName)) {
    await connection.query(`ALTER TABLE \`${tableName}\` ADD ${indexSql}`);
    console.log(`  + Added index ${indexName} on ${tableName}`);
  }
}

async function ensureRazorpaySchema(externalConnection = null) {
  const connection = externalConnection || (await db.getConnection());
  const shouldRelease = !externalConnection;

  try {
    // 1. Ensure Razorpay exists in payment_providers
    const [providers] = await connection.query(
      `SELECT id FROM payment_providers WHERE LOWER(provider_name) = 'razorpay' LIMIT 1`
    );
    let razorpayProviderId;
    if (providers.length === 0) {
      const [ins] = await connection.query(
        `INSERT INTO payment_providers (provider_name, provider_type, status)
         VALUES ('Razorpay', 'payment_gateway', 'active')`
      );
      razorpayProviderId = ins.insertId;
      console.log(`  + Seeded Razorpay provider in payment_providers (id=${razorpayProviderId})`);
    } else {
      razorpayProviderId = providers[0].id;
    }

    // 2. Extend payments table with Razorpay order/payment mapping & idempotency columns
    await addMissingColumns(connection, 'payments', [
      ['purpose', 'VARCHAR(255) NULL AFTER status'],
      ['provider_transaction_id', 'VARCHAR(150) NULL AFTER provider_reference'],
      ['gateway_order_id', 'VARCHAR(100) NULL AFTER provider_transaction_id'],
      ['gateway_payment_id', 'VARCHAR(100) NULL AFTER gateway_order_id'],
      ['gateway_signature', 'VARCHAR(255) NULL AFTER gateway_payment_id'],
      ['gateway_mode', 'VARCHAR(16) NULL AFTER gateway_signature'],
      ['gateway_status', 'VARCHAR(40) NULL AFTER gateway_mode'],
      ['wallet_credited', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER gateway_status'],
      ['credited_at', 'DATETIME NULL AFTER wallet_credited'],
      ['captured_at', 'DATETIME NULL AFTER credited_at'],
      ['error_code', 'VARCHAR(100) NULL AFTER captured_at'],
      ['error_description', 'VARCHAR(500) NULL AFTER error_code'],
      ['metadata', 'JSON NULL AFTER error_description']
    ]);

    await addMissingIndex(
      connection,
      'payments',
      'uq_payments_gateway_order',
      'UNIQUE INDEX uq_payments_gateway_order (gateway_order_id)'
    );
    await addMissingIndex(
      connection,
      'payments',
      'uq_payments_gateway_payment',
      'UNIQUE INDEX uq_payments_gateway_payment (gateway_payment_id)'
    );
    await addMissingIndex(
      connection,
      'payments',
      'idx_payments_provider_status',
      'INDEX idx_payments_provider_status (provider_id, status, created_at)'
    );

    // 3. Extend refunds table with Razorpay refund tracking columns
    await addMissingColumns(connection, 'refunds', [
      ['user_id', 'BIGINT UNSIGNED NULL AFTER id'],
      ['refund_code', 'VARCHAR(50) NULL AFTER user_id'],
      ['dispute_id', 'BIGINT UNSIGNED NULL AFTER payment_id'],
      ['provider_id', 'BIGINT UNSIGNED NULL AFTER dispute_id'],
      ['gateway_payment_id', 'VARCHAR(100) NULL AFTER provider_refund_reference'],
      ['gateway_refund_id', 'VARCHAR(100) NULL AFTER gateway_payment_id'],
      ['currency', "CHAR(3) NOT NULL DEFAULT 'INR' AFTER amount"],
      ['speed_requested', 'VARCHAR(30) NULL AFTER currency'],
      ['speed_processed', 'VARCHAR(30) NULL AFTER speed_requested'],
      ['acquirer_rrn', 'VARCHAR(100) NULL AFTER speed_processed'],
      ['receipt', 'VARCHAR(100) NULL AFTER acquirer_rrn'],
      ['failure_reason', 'VARCHAR(500) NULL AFTER receipt'],
      ['initiated_by_admin_id', 'BIGINT UNSIGNED NULL AFTER failure_reason'],
      ['idempotency_key', 'VARCHAR(120) NULL AFTER initiated_by_admin_id'],
      ['initiated_at', 'DATETIME NULL AFTER status'],
      ['processed_at', 'DATETIME NULL AFTER initiated_at'],
      ['completed_at', 'DATETIME NULL AFTER processed_at'],
      ['gateway_payload', 'JSON NULL AFTER completed_at']
    ]);

    await addMissingIndex(
      connection,
      'refunds',
      'uq_refunds_gateway_refund',
      'UNIQUE INDEX uq_refunds_gateway_refund (gateway_refund_id)'
    );
    await addMissingIndex(
      connection,
      'refunds',
      'idx_refunds_gateway_payment',
      'INDEX idx_refunds_gateway_payment (gateway_payment_id)'
    );
    await addMissingIndex(
      connection,
      'refunds',
      'idx_refunds_user',
      'INDEX idx_refunds_user (user_id, created_at)'
    );

    // 4. Ensure refund/razorpay admin permissions exist
    await connection.query(
      `INSERT IGNORE INTO roles_permissions (role_name, permission_key)
       VALUES
         ('superadmin', 'manage_refunds'),
         ('finance_lead', 'manage_transactions'),
         ('finance_lead', 'manage_refunds'),
         ('manager', 'manage_refunds')`
    );

    return { razorpayProviderId };
  } finally {
    if (shouldRelease && connection) {
      connection.release();
    }
  }
}

if (require.main === module) {
  (async () => {
    console.log('Running ApnaPay Razorpay schema migration...');
    try {
      const result = await ensureRazorpaySchema();
      console.log('Razorpay schema migration completed successfully:', result);
      process.exit(0);
    } catch (err) {
      console.error('Razorpay schema migration failed:', err.message);
      process.exit(1);
    }
  })();
}

module.exports = { ensureRazorpaySchema };
