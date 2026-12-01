const db = require("../config/db");
const razorpayService = require("../services/razorpayService");
const razorpaySettlement = require("../services/razorpaySettlementService");

// CREATE REFUND REQUEST
exports.createRefund = async (req, res) => {
    let connection;

    try {
        const { payment_id, amount, reason } = req.body;

        if (!payment_id || !amount || !reason) {
            return res.status(400).json({
                success: false,
                message: "payment_id, amount and reason are required"
            });
        }

        const refundAmount = Number(amount);

        if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
            return res.status(400).json({
                success: false,
                message: "Invalid refund amount"
            });
        }

        await razorpaySettlement.ensureSchemaOnce();
        connection = await db.getConnection();
        await connection.beginTransaction();

        // Payment lock and validation
        const [payments] = await connection.execute(
            `SELECT id, user_id, provider_id, gateway_payment_id, amount, currency, status
             FROM payments
             WHERE id = ?
             FOR UPDATE`,
            [payment_id]
        );

        if (payments.length === 0) {
            await connection.rollback();

            return res.status(404).json({
                success: false,
                message: "Payment not found"
            });
        }

        const payment = payments[0];

        // Ensure user can only refund their own payment unless admin
        const activeUserId = req.user?.userId || req.user?.id;
        if (activeUserId && !req.user?.isAdmin && Number(payment.user_id) !== Number(activeUserId)) {
            await connection.rollback();
            return res.status(403).json({
                success: false,
                message: "You can only request a refund for your own payments"
            });
        }

        if (!["success", "succeeded"].includes(String(payment.status).toLowerCase())) {
            await connection.rollback();

            return res.status(400).json({
                success: false,
                message: "Only successful/captured payments can be refunded"
            });
        }

        // Calculate previously requested refunds
        const [refundRows] = await connection.execute(
            `SELECT COALESCE(SUM(amount), 0) AS total_refunded
             FROM refunds
             WHERE payment_id = ?
             AND LOWER(status) NOT IN ('failed', 'rejected')`,
            [payment_id]
        );

        const alreadyRefunded = Number(refundRows[0].total_refunded);
        const originalAmount = Number(payment.amount);

        if (alreadyRefunded + refundAmount > originalAmount) {
            await connection.rollback();

            return res.status(400).json({
                success: false,
                message: "Refund amount exceeds remaining payment amount",
                remaining_amount: Math.max(
                    0,
                    originalAmount - alreadyRefunded
                )
            });
        }

        const refundCode = `RF-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;

        const [result] = await connection.execute(
            `INSERT INTO refunds
             (user_id, refund_code, payment_id, provider_id, amount, currency, reason,
              provider_refund_reference, gateway_payment_id, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                payment.user_id,
                refundCode,
                payment_id,
                payment.provider_id || null,
                refundAmount,
                payment.currency || 'INR',
                reason,
                null,
                payment.gateway_payment_id || null,
                "pending"
            ]
        );

        await connection.commit();

        return res.status(201).json({
            success: true,
            message: "Refund request created",
            data: {
                refund_id: result.insertId,
                refund_code: refundCode,
                payment_id,
                gateway_payment_id: payment.gateway_payment_id || null,
                amount: refundAmount,
                reason,
                status: "pending"
            }
        });

    } catch (error) {
        if (connection) {
            await connection.rollback();
        }

        console.error("CREATE REFUND ERROR:", error);

        return res.status(500).json({
            success: false,
            message: "Refund request failed",
            error: error.message
        });

    } finally {
        if (connection) connection.release();
    }
};


// GET REFUND DETAILS
exports.getRefund = async (req, res) => {
    try {
        const { id } = req.params;
        await razorpaySettlement.ensureSchemaOnce();

        const [rows] = await db.execute(
            `SELECT r.*, p.user_id AS payment_user_id, p.gateway_order_id
             FROM refunds r
             LEFT JOIN payments p ON p.id = r.payment_id
             WHERE r.id = ? OR r.refund_code = ? OR r.gateway_refund_id = ?
             LIMIT 1`,
            [id, id, id]
        );

        if (rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Refund not found"
            });
        }

        const row = rows[0];
        const ownerId = row.user_id || row.payment_user_id;
        const activeUserId = req.user?.userId || req.user?.id;
        if (!req.user?.isAdmin && ownerId && Number(ownerId) !== Number(activeUserId)) {
            return res.status(403).json({
                success: false,
                message: "Forbidden: You do not have access to this refund."
            });
        }

        return res.json({
            success: true,
            data: row
        });

    } catch (error) {
        console.error("GET REFUND ERROR:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to fetch refund",
            error: error.message
        });
    }
};


// GET REFUNDS BY PAYMENT ID
exports.getRefundsByPayment = async (req, res) => {
    try {
        const { paymentId } = req.params;
        await razorpaySettlement.ensureSchemaOnce();

        const [payRows] = await db.execute(
            `SELECT id, user_id FROM payments WHERE id = ? LIMIT 1`,
            [paymentId]
        );
        if (payRows.length > 0) {
            const activeUserId = req.user?.userId || req.user?.id;
            if (!req.user?.isAdmin && Number(payRows[0].user_id) !== Number(activeUserId)) {
                return res.status(403).json({
                    success: false,
                    message: "Forbidden: You do not have access to refunds for this payment."
                });
            }
        }

        const [rows] = await db.execute(
            `SELECT *
             FROM refunds
             WHERE payment_id = ?
             ORDER BY created_at DESC`,
            [paymentId]
        );

        return res.json({
            success: true,
            count: rows.length,
            data: rows
        });

    } catch (error) {
        console.error("GET REFUNDS ERROR:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to fetch refunds",
            error: error.message
        });
    }
};

// FETCH LIVE REFUND STATUS (SYNC WITH RAZORPAY IF GATEWAY REFUND ID EXISTS)
exports.getRefundStatus = async (req, res) => {
    try {
        const { id } = req.params;
        await razorpaySettlement.ensureSchemaOnce();

        const [rows] = await db.execute(
            `SELECT r.*, p.user_id AS payment_user_id, p.gateway_order_id
             FROM refunds r
             LEFT JOIN payments p ON p.id = r.payment_id
             WHERE r.id = ? OR r.refund_code = ? OR r.gateway_refund_id = ?
             LIMIT 1`,
            [id, id, id]
        );

        if (rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Refund not found"
            });
        }

        let refund = rows[0];
        const ownerId = refund.user_id || refund.payment_user_id;
        const activeUserId = req.user?.userId || req.user?.id;
        if (!req.user?.isAdmin && ownerId && Number(ownerId) !== Number(activeUserId)) {
            return res.status(403).json({
                success: false,
                message: "Forbidden: You do not have access to this refund."
            });
        }

        if (refund.gateway_refund_id) {
            try {
                const rzpRefund = await razorpayService.fetchRefund(refund.gateway_refund_id);
                const reconciled = await razorpaySettlement.reconcileRazorpayRefund({
                    internalRefundId: refund.id,
                    rzpRefund
                });
                if (reconciled?.refund) {
                    refund = {
                        ...reconciled.refund,
                        gateway_order_id: refund.gateway_order_id
                    };
                }
            } catch (syncErr) {
                return res.status(200).json({
                    success: true,
                    syncWarning: syncErr.message,
                    data: refund
                });
            }
        }

        return res.status(200).json({
            success: true,
            data: refund
        });
    } catch (error) {
        console.error("GET REFUND STATUS ERROR:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to fetch refund status",
            error: error.message
        });
    }
};