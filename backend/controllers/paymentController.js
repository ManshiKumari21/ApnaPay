const db = require("../config/db");
const crypto = require("crypto");
const { randomUUID } = require("crypto");
const razorpayService = require("../services/razorpayService");
const razorpaySettlement = require("../services/razorpaySettlementService");
const { verifyUserMpin } = require("../services/mpinService");

// Fallback demo user and provider IDs
const DEMO_USER_ID = 1;
const DEMO_PROVIDER_ID = 1;

const validId = (value) =>
  Number.isInteger(Number(value)) && Number(value) > 0;

const validAmount = (value) =>
  Number.isFinite(Number(value)) && Number(value) > 0;

// =====================================
// 1. CREATE PAYMENT
// POST /payments
// =====================================
exports.createPayment = async (req, res) => {
  try {
    const userId = req.user?.userId || req.user?.id || req.body?.user_id || DEMO_USER_ID;
    const {
      payment_method,
      amount,
      currency = "INR",
      description = null
    } = req.body;

    if (!payment_method || !validAmount(amount)) {
      return res.status(400).json({
        success: false,
        message: "payment_method and valid amount are required"
      });
    }

    const [result] = await db.execute(
      `INSERT INTO payments
      (public_id, user_id, provider_id, payment_method,
       amount, currency, status, description)
      VALUES (?, ?, ?, ?, ?, ?, 'initiated', ?)`,
      [
        randomUUID(),
        userId,
        DEMO_PROVIDER_ID,
        payment_method,
        Number(amount),
        String(currency).toUpperCase(),
        description
      ]
    );

    const [rows] = await db.execute(
      "SELECT * FROM payments WHERE id = ?",
      [result.insertId]
    );

    res.status(201).json({
      success: true,
      message: "Payment created successfully",
      payment: rows[0]
    });

  } catch (error) {
    console.error("Create Payment Error:", error.message);

    res.status(500).json({
      success: false,
      message: "Unable to create payment"
    });
  }
};

// =====================================
// 2. GET PAYMENT DETAILS
// GET /payments/:id
// =====================================
exports.getPayment = async (req, res) => {
  try {
    const id = req.params.id;
    const userId = req.user?.userId || req.user?.id || req.query?.user_id || DEMO_USER_ID;
    const isAdmin = req.user?.isAdmin || false;

    if (!validId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment ID"
      });
    }

    let query = "SELECT * FROM payments WHERE id = ?";
    let params = [Number(id)];

    if (!isAdmin) {
      query += " AND user_id = ?";
      params.push(userId);
    }

    const [rows] = await db.execute(query, params);

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Payment not found"
      });
    }

    const [attempts] = await db.execute(
      `SELECT id, attempt_number, provider_reference, status, error_code, error_message, created_at
       FROM payment_attempts
       WHERE payment_id = ?
       ORDER BY attempt_number DESC`,
      [Number(id)]
    );

    res.status(200).json({
      success: true,
      payment: rows[0],
      attempts
    });

  } catch (error) {
    console.error("Get Payment Error:", error.message);

    res.status(500).json({
      success: false,
      message: "Unable to fetch payment"
    });
  }
};

// =====================================
// 3. CONFIRM PAYMENT
// POST /payments/:id/confirm
// =====================================
exports.confirmPayment = async (req, res) => {
  let connection;

  try {
    const id = req.params.id;
    const userId = req.user?.userId || req.user?.id || DEMO_USER_ID;
    const isAdmin = req.user?.isAdmin || false;

    if (!validId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment ID"
      });
    }

    connection = await db.getConnection();
    await connection.beginTransaction();

    let query = `SELECT id, status, gateway_order_id, provider_id FROM payments WHERE id = ?`;
    let params = [Number(id)];

    if (!isAdmin) {
      query += ` AND user_id = ?`;
      params.push(userId);
    }

    query += ` FOR UPDATE`;

    const [rows] = await connection.execute(query, params);

    if (rows.length === 0) {
      await connection.rollback();

      return res.status(404).json({
        success: false,
        message: "Payment not found"
      });
    }

    if (rows[0].gateway_order_id) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message: "Razorpay payments cannot be confirmed manually. Use /payment/razorpay/verify or gateway status sync."
      });
    }

    const currentStatus = String(rows[0].status).toLowerCase();

    if (["cancelled", "failed"].includes(currentStatus)) {
      await connection.rollback();

      return res.status(409).json({
        success: false,
        message: "Payment cannot be confirmed"
      });
    }

    if (["success", "succeeded"].includes(currentStatus)) {
      await connection.rollback();

      return res.status(200).json({
        success: true,
        message: "Payment is already completed"
      });
    }

    await connection.execute(
      "UPDATE payments SET status = 'success' WHERE id = ?",
      [Number(id)]
    );

    await connection.commit();

    const [updated] = await db.execute(
      "SELECT * FROM payments WHERE id = ?",
      [Number(id)]
    );

    res.status(200).json({
      success: true,
      message: "Payment confirmed successfully",
      payment: updated[0]
    });

  } catch (error) {
    if (connection) await connection.rollback();

    console.error("Confirm Payment Error:", error.message);

    res.status(500).json({
      success: false,
      message: "Unable to confirm payment"
    });

  } finally {
    if (connection) connection.release();
  }
};

// =====================================
// 4. GET PAYMENT STATUS
// GET /payments/:id/status
// =====================================
exports.getPaymentStatus = async (req, res) => {
  try {
    const id = req.params.id;
    const userId = req.user?.userId || req.user?.id || DEMO_USER_ID;
    const isAdmin = req.user?.isAdmin || false;

    if (!validId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment ID"
      });
    }

    let query = `SELECT id, public_id, amount, currency, status, gateway_order_id, gateway_payment_id, gateway_status, gateway_mode, wallet_credited, updated_at FROM payments WHERE id = ?`;
    let params = [Number(id)];

    if (!isAdmin) {
      query += ` AND user_id = ?`;
      params.push(userId);
    }

    const [rows] = await db.execute(query, params);

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Payment not found"
      });
    }

    const [attempts] = await db.execute(
      `SELECT id, attempt_number, provider_reference, status, error_code, error_message, created_at
       FROM payment_attempts
       WHERE payment_id = ?
       ORDER BY attempt_number DESC`,
      [Number(id)]
    );

    res.status(200).json({
      success: true,
      payment: rows[0],
      attempts
    });

  } catch (error) {
    console.error("Payment Status Error:", error.message);

    res.status(500).json({
      success: false,
      message: "Unable to fetch payment status"
    });
  }
};

// =====================================
// 5. CREATE MONEY TRANSFER
// POST /transfers
// =====================================
exports.createTransfer = async (req, res) => {
  let connection;

  try {
    const senderUserId = req.user?.userId || req.user?.id || DEMO_USER_ID;
    const {
      receiver_user_id = null,
      receiver_upi_id = null,
      receiver_account_last4 = null,
      amount
    } = req.body;

    if (!validAmount(amount)) {
      return res.status(400).json({
        success: false,
        message: "Valid amount is required"
      });
    }

    if (
      !receiver_user_id &&
      !receiver_upi_id &&
      !receiver_account_last4
    ) {
      return res.status(400).json({
        success: false,
        message: "Receiver details are required"
      });
    }

    if (
      receiver_account_last4 &&
      !/^\d{4}$/.test(String(receiver_account_last4))
    ) {
      return res.status(400).json({
        success: false,
        message: "Account last 4 digits must be numeric"
      });
    }

    if (
      receiver_user_id &&
      Number(receiver_user_id) === Number(senderUserId)
    ) {
      return res.status(400).json({
        success: false,
        message: "Sender and receiver cannot be same"
      });
    }

    connection = await db.getConnection();
    await connection.beginTransaction();

    // First create payment record
    const [payment] = await connection.execute(
      `INSERT INTO payments
      (public_id, user_id, provider_id, payment_method,
       amount, currency, status, description)
      VALUES (?, ?, ?, 'upi', ?, 'INR', 'initiated',
      'Money transfer')`,
      [
        randomUUID(),
        senderUserId,
        DEMO_PROVIDER_ID,
        Number(amount)
      ]
    );

    // Then create transfer record
    const [transfer] = await connection.execute(
      `INSERT INTO transfers
      (payment_id, sender_user_id, receiver_user_id,
       receiver_upi_id, receiver_account_last4,
       amount, status)
      VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
      [
        payment.insertId,
        senderUserId,
        receiver_user_id ? Number(receiver_user_id) : null,
        receiver_upi_id ? String(receiver_upi_id).trim() : null,
        receiver_account_last4
          ? String(receiver_account_last4)
          : null,
        Number(amount)
      ]
    );

    await connection.commit();

    res.status(201).json({
      success: true,
      message: "Transfer request created successfully",
      transfer_id: transfer.insertId,
      payment_id: payment.insertId,
      status: "pending"
    });

  } catch (error) {
    if (connection) await connection.rollback();

    console.error("Create Transfer Error:", error.message);

    res.status(500).json({
      success: false,
      message: "Unable to create transfer"
    });

  } finally {
    if (connection) connection.release();
  }
};

// =====================================
// 6. GET TRANSFER DETAILS
// GET /transfers/:id
// =====================================
exports.getTransfer = async (req, res) => {
  try {
    const id = req.params.id;
    const userId = req.user?.userId || req.user?.id || DEMO_USER_ID;
    const isAdmin = req.user?.isAdmin || false;

    if (!validId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid transfer ID"
      });
    }

    let query = `
      SELECT
        t.*,
        p.public_id,
        p.status AS payment_status,
        p.currency,
        p.provider_reference AS payment_provider_reference,
        COALESCE(u_sender.full_name, 'Sender User') AS sender_name,
        u_sender.email AS sender_email,
        u_sender.phone AS sender_phone,
        COALESCE(t.beneficiary_name, u_recv.full_name, 'Beneficiary') AS resolved_beneficiary_name,
        u_recv.email AS receiver_email,
        u_recv.phone AS receiver_phone
       FROM transfers t
       LEFT JOIN payments p ON p.id = t.payment_id
       LEFT JOIN users u_sender ON u_sender.id = t.sender_user_id
       LEFT JOIN users u_recv ON u_recv.id = t.receiver_user_id
       WHERE t.id = ?
    `;
    let params = [Number(id)];

    if (!isAdmin) {
      query += ` AND (t.sender_user_id = ? OR t.receiver_user_id = ?)`;
      params.push(userId, userId);
    }

    const [rows] = await db.query(query, params);

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Transfer not found"
      });
    }

    const item = rows[0];
    const createdAt = new Date(item.created_at);
    const completedAt = item.completed_at ? new Date(item.completed_at) : null;
    const currentStatus = String(item.status || "initiated").toLowerCase();

    // Construct detailed timeline
    const timeline = [
      {
        step: 1,
        title: "Transfer Initiated",
        description: `Customer ${item.sender_name} initiated ${item.transfer_mode || "UPI"} transfer of ₹${Number(item.amount).toLocaleString("en-IN")}`,
        status: "completed",
        timestamp: createdAt.toISOString()
      },
      {
        step: 2,
        title: "Bank Switch Routing",
        description: `Routed via ApnaPay Gateway / NPCI Switch (${item.provider_reference || item.payment_provider_reference || "REF_SWITCH"})`,
        status: currentStatus === "initiated" ? "in_progress" : "completed",
        timestamp: new Date(createdAt.getTime() + 1500).toISOString()
      }
    ];

    if (["successful", "success", "completed"].includes(currentStatus)) {
      timeline.push({
        step: 3,
        title: "Beneficiary Settlement Confirmed",
        description: `Credited successfully to ${item.resolved_beneficiary_name} (A/C ending with ${item.receiver_account_last4 || "UPI"})`,
        status: "completed",
        timestamp: completedAt ? completedAt.toISOString() : new Date(createdAt.getTime() + 4500).toISOString()
      });
    } else if (["failed", "cancelled"].includes(currentStatus)) {
      timeline.push({
        step: 3,
        title: "Transfer Failed / Cancelled",
        description: item.failure_reason || "Transaction rejected or timed out by beneficiary banking host.",
        status: "failed",
        timestamp: completedAt ? completedAt.toISOString() : new Date(createdAt.getTime() + 3000).toISOString()
      });
    } else if (currentStatus === "reversed") {
      timeline.push({
        step: 3,
        title: "Amount Reversed to Sender",
        description: item.failure_reason || "Funds reversed back to sender wallet/bank account.",
        status: "reversed",
        timestamp: completedAt ? completedAt.toISOString() : new Date(createdAt.getTime() + 5000).toISOString()
      });
    } else {
      timeline.push({
        step: 3,
        title: "Awaiting Settlement",
        description: "Processing response from beneficiary institution switch.",
        status: "in_progress",
        timestamp: null
      });
    }

    return res.status(200).json({
      success: true,
      transfer: {
        ...item,
        transfer_id: item.id,
        beneficiary_name: item.resolved_beneficiary_name,
        transfer_mode: (item.transfer_mode || "UPI").toUpperCase(),
        amount: Number(item.amount),
        fee: Number(item.fee || 0),
        timeline
      }
    });

  } catch (error) {
    console.error("Get Transfer Error:", error.message);
    res.status(500).json({
      success: false,
      message: "Unable to fetch transfer"
    });
  }
};

// =====================================
// 6.1 GET ALL TRANSFERS (Filtered & Paginated for Admin)
// GET /transfers
// =====================================
exports.getAllTransfers = async (req, res) => {
  try {
    const {
      transfer_id,
      user_id,
      reference_id,
      beneficiary_name,
      mode,
      transfer_mode,
      status,
      min_amount,
      max_amount,
      start_date,
      end_date,
      search,
      page = 1,
      limit = 10
    } = req.query;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
    const offset = (pageNum - 1) * limitNum;

    let whereConditions = ["1=1"];
    let params = [];

    // 1. Search across multiple fields
    if (search && search.trim()) {
      const s = `%${search.trim()}%`;
      whereConditions.push(`(
        t.id LIKE ? OR 
        t.provider_reference LIKE ? OR 
        p.provider_reference LIKE ? OR
        t.beneficiary_name LIKE ? OR 
        u_recv.full_name LIKE ? OR 
        u_sender.full_name LIKE ? OR 
        t.receiver_upi_id LIKE ? OR
        t.receiver_account_last4 LIKE ?
      )`);
      params.push(s, s, s, s, s, s, s, s);
    }

    // 2. Specific filters
    if (transfer_id && String(transfer_id).trim()) {
      whereConditions.push("t.id = ?");
      params.push(Number(transfer_id));
    }

    if (user_id && String(user_id).trim()) {
      whereConditions.push("(t.sender_user_id = ? OR t.receiver_user_id = ?)");
      params.push(Number(user_id), Number(user_id));
    }

    if (reference_id && String(reference_id).trim()) {
      const ref = `%${reference_id.trim()}%`;
      whereConditions.push("(t.provider_reference LIKE ? OR p.provider_reference LIKE ?)");
      params.push(ref, ref);
    }

    if (beneficiary_name && String(beneficiary_name).trim()) {
      const bn = `%${beneficiary_name.trim()}%`;
      whereConditions.push("(t.beneficiary_name LIKE ? OR u_recv.full_name LIKE ?)");
      params.push(bn, bn);
    }

    const selectedMode = mode || transfer_mode;
    if (selectedMode && selectedMode.toLowerCase() !== "all") {
      whereConditions.push("LOWER(COALESCE(t.transfer_mode, 'UPI')) = ?");
      params.push(selectedMode.trim().toLowerCase());
    }

    if (status && status.toLowerCase() !== "all") {
      const st = status.trim().toLowerCase();
      if (st === "successful" || st === "success") {
        whereConditions.push("LOWER(t.status) IN ('successful', 'success', 'completed')");
      } else if (st === "pending") {
        whereConditions.push("LOWER(t.status) = 'pending'");
      } else if (st === "initiated") {
        whereConditions.push("LOWER(t.status) = 'initiated'");
      } else if (st === "processing") {
        whereConditions.push("LOWER(t.status) = 'processing'");
      } else if (st === "failed") {
        whereConditions.push("LOWER(t.status) = 'failed'");
      } else if (st === "reversed") {
        whereConditions.push("LOWER(t.status) = 'reversed'");
      } else if (st === "cancelled") {
        whereConditions.push("LOWER(t.status) = 'cancelled'");
      } else {
        whereConditions.push("LOWER(t.status) = ?");
        params.push(st);
      }
    }

    if (min_amount && !isNaN(Number(min_amount))) {
      whereConditions.push("t.amount >= ?");
      params.push(Number(min_amount));
    }

    if (max_amount && !isNaN(Number(max_amount))) {
      whereConditions.push("t.amount <= ?");
      params.push(Number(max_amount));
    }

    if (start_date && String(start_date).trim()) {
      whereConditions.push("t.created_at >= ?");
      params.push(new Date(start_date));
    }

    if (end_date && String(end_date).trim()) {
      whereConditions.push("t.created_at <= ?");
      const endD = new Date(end_date);
      endD.setHours(23, 59, 59, 999);
      params.push(endD);
    }

    const whereClause = whereConditions.join(" AND ");

    // Count total filtered
    const countQuery = `
      SELECT COUNT(*) as total 
      FROM transfers t
      LEFT JOIN payments p ON p.id = t.payment_id
      LEFT JOIN users u_sender ON u_sender.id = t.sender_user_id
      LEFT JOIN users u_recv ON u_recv.id = t.receiver_user_id
      WHERE ${whereClause}
    `;
    const [countRows] = await db.query(countQuery, params);
    const total = countRows[0]?.total || 0;

    // Fetch paginated records
    const selectQuery = `
      SELECT 
        t.id, t.payment_id, t.sender_user_id, t.receiver_user_id,
        t.receiver_upi_id, t.receiver_account_last4, t.amount, t.status,
        COALESCE(t.transfer_mode, 'UPI') AS transfer_mode,
        COALESCE(t.beneficiary_name, u_recv.full_name, 'Beneficiary') AS beneficiary_name,
        COALESCE(t.ifsc_code, 'N/A') AS ifsc_code,
        COALESCE(t.fee, 0.00) AS fee,
        COALESCE(t.provider_reference, p.provider_reference, CONCAT('TRF_', t.id)) AS provider_reference,
        t.failure_reason, t.created_at, t.completed_at,
        p.public_id, p.status AS payment_status, p.currency,
        COALESCE(u_sender.full_name, 'Customer') AS sender_name,
        u_sender.email AS sender_email, u_sender.phone AS sender_phone
      FROM transfers t
      LEFT JOIN payments p ON p.id = t.payment_id
      LEFT JOIN users u_sender ON u_sender.id = t.sender_user_id
      LEFT JOIN users u_recv ON u_recv.id = t.receiver_user_id
      WHERE ${whereClause}
      ORDER BY t.created_at DESC
      LIMIT ? OFFSET ?
    `;

    const [rows] = await db.query(selectQuery, [...params, limitNum, offset]);

    // Format transfers
    const transfers = rows.map((r) => ({
      id: r.id,
      transfer_id: r.id,
      payment_id: r.payment_id,
      public_id: r.public_id,
      sender_user_id: r.sender_user_id,
      sender_name: r.sender_name,
      sender_email: r.sender_email,
      sender_phone: r.sender_phone,
      beneficiary_name: r.beneficiary_name,
      receiver_user_id: r.receiver_user_id,
      receiver_upi_id: r.receiver_upi_id,
      receiver_account_last4: r.receiver_account_last4,
      ifsc_code: r.ifsc_code,
      amount: Number(r.amount || 0),
      fee: Number(r.fee || 0),
      transfer_mode: (r.transfer_mode || "UPI").toUpperCase(),
      reference_id: r.provider_reference,
      provider_reference: r.provider_reference,
      status: (r.status || "initiated").toLowerCase(),
      failure_reason: r.failure_reason,
      created_at: r.created_at,
      completed_at: r.completed_at,
      payment_status: r.payment_status,
      currency: r.currency || "INR"
    }));

    // Calculate overall stats from whole dataset
    const [statsRows] = await db.query(`
      SELECT
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN LOWER(status) IN ('successful', 'success', 'completed') THEN 1 ELSE 0 END), 0) AS successful,
        COALESCE(SUM(CASE WHEN LOWER(status) IN ('pending', 'initiated', 'processing') THEN 1 ELSE 0 END), 0) AS pending,
        COALESCE(SUM(CASE WHEN LOWER(status) IN ('failed', 'cancelled', 'reversed') THEN 1 ELSE 0 END), 0) AS failed,
        COALESCE(SUM(amount), 0) AS totalAmount,
        COALESCE(SUM(fee), 0) AS totalFees
      FROM transfers
    `);

    const stats = {
      total: Number(statsRows[0]?.total || 0),
      successful: Number(statsRows[0]?.successful || 0),
      pending: Number(statsRows[0]?.pending || 0),
      failed: Number(statsRows[0]?.failed || 0),
      totalAmount: Number(statsRows[0]?.totalAmount || 0),
      totalFees: Number(statsRows[0]?.totalFees || 0)
    };

    return res.status(200).json({
      success: true,
      transfers,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum) || 1
      },
      stats
    });
  } catch (error) {
    console.error("Get All Transfers Error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to fetch transfer records",
      error: error.message
    });
  }
};

// =====================================
// 6.2 GET TRANSFER STATS
// GET /transfers/stats
// =====================================
exports.getTransferStats = async (req, res) => {
  try {
    const [statsRows] = await db.query(`
      SELECT
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN LOWER(status) IN ('successful', 'success', 'completed') THEN 1 ELSE 0 END), 0) AS successful,
        COALESCE(SUM(CASE WHEN LOWER(status) IN ('pending', 'initiated', 'processing') THEN 1 ELSE 0 END), 0) AS pending,
        COALESCE(SUM(CASE WHEN LOWER(status) IN ('failed', 'cancelled', 'reversed') THEN 1 ELSE 0 END), 0) AS failed,
        COALESCE(SUM(amount), 0) AS totalAmount,
        COALESCE(SUM(fee), 0) AS totalFees
      FROM transfers
    `);

    const stats = {
      total: Number(statsRows[0]?.total || 0),
      successful: Number(statsRows[0]?.successful || 0),
      pending: Number(statsRows[0]?.pending || 0),
      failed: Number(statsRows[0]?.failed || 0),
      totalAmount: Number(statsRows[0]?.totalAmount || 0),
      totalFees: Number(statsRows[0]?.totalFees || 0)
    };

    return res.status(200).json({
      success: true,
      stats
    });
  } catch (error) {
    console.error("Get Transfer Stats Error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to fetch transfer statistics"
    });
  }
};

// =====================================
// 6.3 GET TRANSFER ANALYTICS
// GET /transfers/analytics
// =====================================
exports.getTransferAnalytics = async (req, res) => {
  try {
    const { range = "30d", startDate, endDate } = req.query;

    let dateCondition = "1=1";
    let params = [];

    if (range === "today") {
      dateCondition = "DATE(created_at) = CURDATE()";
    } else if (range === "7d") {
      dateCondition = "created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)";
    } else if (range === "30d") {
      dateCondition = "created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)";
    } else if (range === "custom" && startDate && endDate) {
      dateCondition = "created_at >= ? AND created_at <= ?";
      params = [new Date(startDate), new Date(endDate)];
    }

    // Daily volume
    const [dailyRows] = await db.query(`
      SELECT 
        DATE_FORMAT(created_at, '%Y-%m-%d') as date,
        COUNT(*) as count,
        COALESCE(SUM(amount), 0) as amount,
        COALESCE(SUM(fee), 0) as fee
      FROM transfers
      WHERE ${dateCondition}
      GROUP BY DATE_FORMAT(created_at, '%Y-%m-%d')
      ORDER BY date ASC
    `, params);

    // Weekly volume
    const [weeklyRows] = await db.query(`
      SELECT 
        DATE_FORMAT(created_at, 'Week %u, %Y') as week,
        COUNT(*) as count,
        COALESCE(SUM(amount), 0) as amount
      FROM transfers
      GROUP BY week
      ORDER BY MIN(created_at) ASC
    `);

    // Monthly volume
    const [monthlyRows] = await db.query(`
      SELECT 
        DATE_FORMAT(created_at, '%b %Y') as month,
        COUNT(*) as count,
        COALESCE(SUM(amount), 0) as amount
      FROM transfers
      GROUP BY month
      ORDER BY MIN(created_at) ASC
    `);

    // Mode-wise distribution
    const [modeRows] = await db.query(`
      SELECT 
        UPPER(COALESCE(transfer_mode, 'UPI')) as mode,
        COUNT(*) as count,
        COALESCE(SUM(amount), 0) as amount,
        COALESCE(SUM(fee), 0) as fee
      FROM transfers
      WHERE ${dateCondition}
      GROUP BY UPPER(COALESCE(transfer_mode, 'UPI'))
    `, params);

    // Status breakdown
    const [statusRows] = await db.query(`
      SELECT 
        LOWER(status) as status,
        COUNT(*) as count,
        COALESCE(SUM(amount), 0) as amount
      FROM transfers
      WHERE ${dateCondition}
      GROUP BY LOWER(status)
    `, params);

    const totalTransfersInRange = modeRows.reduce((acc, m) => acc + Number(m.count || 0), 0) || 1;
    const modeDistribution = modeRows.map(m => ({
      mode: m.mode,
      count: Number(m.count),
      amount: Number(m.amount),
      fee: Number(m.fee),
      percentage: Number(((Number(m.count) / totalTransfersInRange) * 100).toFixed(1))
    }));

    // Successful vs failed
    let successfulCount = 0;
    let failedCount = 0;
    let pendingCount = 0;
    let reversedCount = 0;

    statusRows.forEach(s => {
      const st = String(s.status).toLowerCase();
      const cnt = Number(s.count);
      if (["successful", "success", "completed"].includes(st)) successfulCount += cnt;
      else if (["failed", "cancelled"].includes(st)) failedCount += cnt;
      else if (["reversed"].includes(st)) reversedCount += cnt;
      else pendingCount += cnt;
    });

    const totalResolved = successfulCount + failedCount + reversedCount;
    const successRate = totalResolved > 0 ? Number(((successfulCount / totalResolved) * 100).toFixed(1)) : 100;

    // Fee revenue
    const totalFeeRevenue = modeRows.reduce((acc, m) => acc + Number(m.fee || 0), 0);
    const avgFee = totalTransfersInRange > 0 ? Number((totalFeeRevenue / totalTransfersInRange).toFixed(2)) : 0;
    const sortedModesByFee = [...modeRows].sort((a, b) => Number(b.fee) - Number(a.fee));
    const topModeByFee = sortedModesByFee[0]?.mode || "IMPS";

    return res.status(200).json({
      success: true,
      analytics: {
        range,
        dailyVolume: dailyRows.map(d => ({
          date: d.date,
          count: Number(d.count),
          amount: Number(d.amount),
          fee: Number(d.fee)
        })),
        weeklyVolume: weeklyRows.map(w => ({
          week: w.week,
          count: Number(w.count),
          amount: Number(w.amount)
        })),
        monthlyVolume: monthlyRows.map(m => ({
          month: m.month,
          count: Number(m.count),
          amount: Number(m.amount)
        })),
        modeDistribution,
        statusDistribution: statusRows.map(s => ({
          status: s.status,
          count: Number(s.count),
          amount: Number(s.amount)
        })),
        successVsFailed: {
          successful: successfulCount,
          failed: failedCount,
          reversed: reversedCount,
          pending: pendingCount,
          successRate
        },
        feeRevenue: {
          totalFee: totalFeeRevenue,
          avgFee,
          topModeByFee
        }
      }
    });
  } catch (error) {
    console.error("Get Transfer Analytics Error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to fetch transfer analytics"
    });
  }
};

// =====================================
// 7. CANCEL TRANSFER
// POST /transfers/:id/cancel
// =====================================
exports.cancelTransfer = async (req, res) => {
  let connection;

  try {
    const id = req.params.id;
    const userId = req.user?.userId || req.user?.id || DEMO_USER_ID;
    const isAdmin = req.user?.isAdmin || false;

    if (!validId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid transfer ID"
      });
    }

    connection = await db.getConnection();
    await connection.beginTransaction();

    let query = `SELECT id, payment_id, status FROM transfers WHERE id = ?`;
    let params = [Number(id)];

    if (!isAdmin) {
      query += ` AND sender_user_id = ?`;
      params.push(userId);
    }

    query += ` FOR UPDATE`;

    const [rows] = await connection.execute(query, params);

    if (rows.length === 0) {
      await connection.rollback();

      return res.status(404).json({
        success: false,
        message: "Transfer not found"
      });
    }

    const currentStatus = String(rows[0].status).toLowerCase();

    if (currentStatus !== "pending") {
      await connection.rollback();

      return res.status(409).json({
        success: false,
        message: "Only pending transfers can be cancelled"
      });
    }

    await connection.execute(
      "UPDATE transfers SET status = 'cancelled' WHERE id = ?",
      [Number(id)]
    );

    if (rows[0].payment_id) {
      await connection.execute(
        "UPDATE payments SET status = 'cancelled' WHERE id = ?",
        [rows[0].payment_id]
      );
    }

    await connection.commit();

    res.status(200).json({
      success: true,
      message: "Transfer cancelled successfully"
    });

  } catch (error) {
    if (connection) await connection.rollback();

    console.error("Cancel Transfer Error:", error.message);

    res.status(500).json({
      success: false,
      message: "Unable to cancel transfer"
    });

  } finally {
    if (connection) connection.release();
  }
};

// =====================================
// 8. GET USER PAYMENT METHODS
// GET /payment-methods
// =====================================
exports.getPaymentMethods = async (req, res) => {
  try {
    const userId = req.user?.userId || req.user?.id || DEMO_USER_ID;

    const [rows] = await db.execute(
      `SELECT id, user_id, method_type,
       display_label, is_default, status, created_at
       FROM payment_methods
       WHERE user_id = ?
       ORDER BY id DESC`,
      [userId]
    );

    res.status(200).json({
      success: true,
      payment_methods: rows
    });

  } catch (error) {
    console.error("Get Payment Methods Error:", error.message);

    res.status(500).json({
      success: false,
      message: "Unable to fetch payment methods"
    });
  }
};

// =====================================
// 9. ADD PAYMENT METHOD
// POST /payment-methods
// =====================================
exports.createPaymentMethod = async (req, res) => {
  let connection;

  try {
    const userId = req.user?.userId || req.user?.id || DEMO_USER_ID;
    const {
      method_type,
      display_label = null,
      is_default = false
    } = req.body;

    if (
      !method_type ||
      typeof method_type !== "string" ||
      !method_type.trim()
    ) {
      return res.status(400).json({
        success: false,
        message: "method_type is required"
      });
    }

    connection = await db.getConnection();
    await connection.beginTransaction();

    const makeDefault =
      is_default === true ||
      is_default === 1 ||
      is_default === "1";

    if (makeDefault) {
      await connection.execute(
        "UPDATE payment_methods SET is_default = 0 WHERE user_id = ?",
        [userId]
      );
    }

    const [result] = await connection.execute(
      `INSERT INTO payment_methods
      (user_id, method_type, provider_token,
       display_label, is_default, status)
      VALUES (?, ?, NULL, ?, ?, 'active')`,
      [
        userId,
        method_type.trim(),
        display_label,
        makeDefault ? 1 : 0
      ]
    );

    await connection.commit();

    res.status(201).json({
      success: true,
      message: "Payment method added successfully",
      payment_method_id: result.insertId
    });

  } catch (error) {
    if (connection) await connection.rollback();

    console.error("Create Payment Method Error:", error.message);

    res.status(500).json({
      success: false,
      message: "Unable to add payment method"
    });

  } finally {
    if (connection) connection.release();
  }
};

// =====================================
// 9.1 DELETE PAYMENT METHOD
// DELETE /payment-methods/:id
// =====================================
exports.deletePaymentMethod = async (req, res) => {
  try {
    const id = req.params.id;
    const userId = req.user?.userId || req.user?.id || DEMO_USER_ID;

    if (!validId(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid payment method ID'
      });
    }

    const [result] = await db.execute(
      `DELETE FROM payment_methods WHERE id = ? AND user_id = ?`,
      [Number(id), userId]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({
        success: false,
        message: 'Payment method not found'
      });
    }

    res.status(200).json({
      success: true,
      message: 'Payment method deleted successfully'
    });

  } catch (error) {
    console.error('Delete Payment Method Error:', error.message);

    res.status(500).json({
      success: false,
      message: 'Unable to delete payment method'
    });
  }
};

// =====================================
// 10. PAYMENT PROVIDER WEBHOOK
// POST /webhooks/payment-provider
// =====================================
exports.receivePaymentWebhook = async (req, res) => {
  try {
    const { event_id, event_type } = req.body;

    if (!event_id || !event_type) {
      return res.status(400).json({
        success: false,
        message: "event_id and event_type are required"
      });
    }

    const [result] = await db.execute(
      `INSERT INTO provider_webhook_events
      (provider_id, event_id, event_type,
       payload, processing_status)
      VALUES (?, ?, ?, ?, 'received')`,
      [
        DEMO_PROVIDER_ID,
        String(event_id),
        String(event_type),
        JSON.stringify(req.body)
      ]
    );

    res.status(201).json({
      success: true,
      message: "Webhook event stored successfully",
      webhook_event_id: result.insertId,
      processing_status: "received"
    });

  } catch (error) {
    console.error("Payment Webhook Error:", error.message);

    res.status(500).json({
      success: false,
      message: "Unable to store webhook event"
    });
  }
};

// =====================================
// 11. RAZORPAY PUBLIC CONFIG
// GET /payment/razorpay/config
// =====================================
exports.getRazorpayPublicConfig = async (req, res) => {
  try {
    const config = razorpayService.getPublicRazorpayConfig();
    return res.status(200).json({
      success: true,
      data: config
    });
  } catch (error) {
    console.error("Razorpay Config Error:", error.message);
    return res.status(500).json({
      success: false,
      message: "Unable to load Razorpay configuration"
    });
  }
};

// =====================================
// 12. CREATE RAZORPAY ORDER (ADD MONEY)
// POST /payment/razorpay/orders
// =====================================
exports.createRazorpayOrder = async (req, res) => {
  let connection;
  try {
    const userId = req.user?.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required."
      });
    }

    const rawAmount = req.body?.amount;
    const amount = Number(rawAmount);
    const currency = String(req.body?.currency || "INR").trim().toUpperCase();
    const preferredMethod = String(req.body?.paymentMethod || "razorpay").trim();
    const mpin = req.body?.mpin;

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid positive amount greater than ₹0."
      });
    }

    const normalizedAmount = razorpaySettlement.toDecimal(amount);
    if (Math.abs(normalizedAmount - amount) > 0.0001) {
      return res.status(400).json({
        success: false,
        message: "Amount can have at most 2 decimal places."
      });
    }

    if (normalizedAmount < 1) {
      return res.status(400).json({
        success: false,
        message: "Minimum top-up amount is ₹1.00."
      });
    }

    if (normalizedAmount > 100000) {
      return res.status(400).json({
        success: false,
        message: "Maximum top-up amount per transaction is ₹1,00,000."
      });
    }

    if (currency !== "INR") {
      return res.status(400).json({
        success: false,
        message: "Only INR currency is supported for ApnaPay wallet top-up."
      });
    }

    await razorpaySettlement.ensureSchemaOnce();
    connection = await db.getConnection();
    await connection.beginTransaction();

    // Verify user exists and check MPIN if user has set MPIN or MPIN was submitted
    const [users] = await connection.execute(
      `SELECT id, full_name, email, phone, status, mpin_set FROM users WHERE id = ? LIMIT 1`,
      [userId]
    );
    if (users.length === 0 || users[0].status !== "active") {
      await connection.rollback();
      return res.status(403).json({
        success: false,
        message: "User account is inactive or unavailable."
      });
    }
    const user = users[0];

    if (user.mpin_set === 1 || (mpin !== undefined && mpin !== null && String(mpin).trim() !== "")) {
      const mpinCheck = await verifyUserMpin(userId, mpin, connection);
      if (!mpinCheck.ok) {
        await connection.rollback();
        return res.status(mpinCheck.status).json({
          success: false,
          code: mpinCheck.code,
          isLocked: Boolean(mpinCheck.isLocked),
          lockedUntil: mpinCheck.lockedUntil || null,
          remainingSeconds: mpinCheck.remainingSeconds || 0,
          remainingAttempts: mpinCheck.remainingAttempts,
          message: mpinCheck.message
        });
      }
    }

    // Validate wallet KYC capacity before calling Razorpay
    await razorpaySettlement.checkWalletTopupEligibility(connection, userId, normalizedAmount);

    const providerId = await razorpaySettlement.getRazorpayProviderId(connection);
    const publicId = randomUUID();
    const receipt = `apna_${userId}_${Date.now()}`;
    const amountPaise = razorpaySettlement.toPaise(normalizedAmount);
    const cfg = razorpayService.getRazorpayConfig();

    // Release DB lock before external Razorpay network call
    await connection.commit();
    connection.release();
    connection = null;

    const rzpOrder = await razorpayService.createOrder({
      amountPaise,
      currency,
      receipt,
      notes: {
        userId: String(userId),
        publicId,
        purpose: "wallet_topup",
        preferredMethod
      }
    });

    // Save internal payment, transaction, and order mapping
    connection = await db.getConnection();
    await connection.beginTransaction();

    const [payRes] = await connection.execute(
      `INSERT INTO payments
       (public_id, user_id, provider_id, payment_method, amount, currency, status, purpose,
        provider_reference, gateway_order_id, gateway_mode, gateway_status, wallet_credited, description, metadata)
       VALUES (?, ?, ?, ?, ?, ?, 'initiated', 'wallet_topup', ?, ?, ?, ?, 0, ?, ?)`,
      [
        publicId,
        userId,
        providerId,
        preferredMethod.toLowerCase().slice(0, 30) || "razorpay",
        normalizedAmount,
        currency,
        rzpOrder.id,
        rzpOrder.id,
        cfg.mode,
        rzpOrder.status || "created",
        `Razorpay Wallet Top-up (Order: ${rzpOrder.id})`,
        JSON.stringify(
          razorpayService.sanitizeGatewayPayload({
            orderId: rzpOrder.id,
            receipt: rzpOrder.receipt,
            preferredMethod,
            mode: cfg.mode
          })
        )
      ]
    );
    const paymentId = payRes.insertId;

    const [txRes] = await connection.execute(
      `INSERT INTO transactions (user_id, payment_id, transaction_type, amount, status, description)
       VALUES (?, ?, 'deposit', ?, 'initiated', ?)`,
      [userId, paymentId, normalizedAmount, `Razorpay Wallet Top-up (Order: ${rzpOrder.id})`]
    );

    await razorpaySettlement.recordPaymentAttempt(connection, {
      paymentId,
      providerReference: rzpOrder.id,
      status: "order_created"
    });

    await razorpaySettlement.upsertProviderTransaction(connection, {
      providerId,
      internalReference: publicId,
      providerReference: rzpOrder.id,
      amount: normalizedAmount,
      currency,
      status: rzpOrder.status || "created",
      payload: rzpOrder
    });

    await connection.commit();

    return res.status(201).json({
      success: true,
      message: "Razorpay order created successfully.",
      data: {
        paymentId,
        transactionId: txRes.insertId,
        publicId,
        orderId: rzpOrder.id,
        amount: normalizedAmount,
        amountPaise: Number(rzpOrder.amount || amountPaise),
        currency: rzpOrder.currency || currency,
        keyId: cfg.keyId,
        mode: cfg.mode,
        receipt: rzpOrder.receipt || receipt,
        prefill: {
          name: user.full_name || "ApnaPay User",
          email: user.email || "",
          contact: user.phone || ""
        },
        complianceNotice: razorpayService.WALLET_FUNDING_COMPLIANCE_NOTICE
      }
    });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    console.error("Create Razorpay Order Error:", error.message);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || undefined,
      message: error.message || "Unable to create Razorpay order."
    });
  } finally {
    if (connection) connection.release();
  }
};

// =====================================
// 13. VERIFY RAZORPAY PAYMENT CALLBACK
// POST /payment/razorpay/verify
// =====================================
exports.verifyRazorpayPayment = async (req, res) => {
  try {
    const userId = req.user?.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Authentication required." });
    }

    const razorpay_order_id = String(req.body?.razorpay_order_id || "").trim();
    const razorpay_payment_id = String(req.body?.razorpay_payment_id || "").trim();
    const razorpay_signature = String(req.body?.razorpay_signature || "").trim();

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({
        success: false,
        message: "razorpay_order_id, razorpay_payment_id, and razorpay_signature are required."
      });
    }

    await razorpaySettlement.ensureSchemaOnce();

    // 1. Verify internal order exists & belongs to authenticated user
    const [payRows] = await db.execute(
      `SELECT id, user_id, amount, currency, gateway_order_id, status, wallet_credited
       FROM payments
       WHERE gateway_order_id = ?
       LIMIT 1`,
      [razorpay_order_id]
    );
    if (payRows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Payment order not found."
      });
    }

    const internalPayment = payRows[0];
    if (Number(internalPayment.user_id) !== Number(userId) && !req.user?.isAdmin) {
      return res.status(403).json({
        success: false,
        message: "Forbidden: You do not own this payment order."
      });
    }

    // 2. Verify Razorpay signature server-side
    const isSignatureValid = razorpayService.verifyCheckoutSignature({
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      signature: razorpay_signature
    });

    if (!isSignatureValid) {
      const conn = await db.getConnection();
      try {
        await razorpaySettlement.recordPaymentAttempt(conn, {
          paymentId: internalPayment.id,
          providerReference: razorpay_payment_id,
          status: "invalid_signature",
          errorCode: "INVALID_SIGNATURE",
          errorMessage: "Razorpay checkout HMAC signature verification failed."
        });
      } finally {
        conn.release();
      }
      return res.status(400).json({
        success: false,
        code: "INVALID_SIGNATURE",
        message: "Payment signature verification failed. Wallet was not credited."
      });
    }

    // 3. Fetch authoritative payment status from Razorpay API (never trust frontend callback alone)
    const rzpPayment = await razorpayService.fetchPayment(razorpay_payment_id);

    // 4. Reconcile & credit wallet ONLY if captured and amount/order/currency match
    const result = await razorpaySettlement.reconcileRazorpayPayment({
      internalPaymentId: internalPayment.id,
      razorpayOrderId: razorpay_order_id,
      rzpPayment,
      signature: razorpay_signature,
      source: "verify_callback"
    });

    if (result.pending) {
      return res.status(202).json({
        success: true,
        pending: true,
        message: "Payment is authorized and awaiting capture confirmation from Razorpay. Wallet will be credited once captured.",
        data: result
      });
    }

    if (result.failed) {
      return res.status(402).json({
        success: false,
        code: result.errorCode || "PAYMENT_FAILED",
        message: result.errorDescription || "Payment failed at Razorpay. Wallet was not credited.",
        data: result
      });
    }

    return res.status(200).json({
      success: true,
      message: result.alreadyProcessed
        ? "Payment already verified and credited to wallet."
        : `₹${result.amount.toLocaleString("en-IN", { minimumFractionDigits: 2 })} verified, captured, and credited to your wallet!`,
      data: result
    });
  } catch (error) {
    console.error("Verify Razorpay Payment Error:", error.message);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || undefined,
      message: error.message || "Unable to verify Razorpay payment."
    });
  }
};

// =====================================
// 14. RECORD CHECKOUT FAILURE / CANCELLATION
// POST /payment/razorpay/failure | /payment/razorpay/cancel
// =====================================
async function handleNonSuccessCheckout(req, res, targetStatus) {
  let connection;
  try {
    const userId = req.user?.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Authentication required." });
    }

    const orderId = String(req.body?.orderId || req.body?.razorpay_order_id || "").trim();
    const paymentIdParam = req.body?.paymentId ? Number(req.body.paymentId) : null;
    const gatewayPaymentId = req.body?.razorpay_payment_id ? String(req.body.razorpay_payment_id).trim() : null;
    const errorCode = req.body?.error?.code || (targetStatus === "cancelled" ? "CHECKOUT_CANCELLED" : "PAYMENT_FAILED");
    const errorDesc =
      req.body?.error?.description ||
      req.body?.reason ||
      (targetStatus === "cancelled" ? "User dismissed Razorpay checkout." : "Payment failed during checkout.");

    if (!orderId && !paymentIdParam) {
      return res.status(400).json({
        success: false,
        message: "orderId or paymentId is required."
      });
    }

    await razorpaySettlement.ensureSchemaOnce();
    connection = await db.getConnection();
    await connection.beginTransaction();

    const [rows] = await connection.execute(
      orderId
        ? `SELECT * FROM payments WHERE gateway_order_id = ? LIMIT 1 FOR UPDATE`
        : `SELECT * FROM payments WHERE id = ? LIMIT 1 FOR UPDATE`,
      [orderId || paymentIdParam]
    );

    if (rows.length === 0) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: "Payment order not found." });
    }

    const payment = rows[0];
    if (Number(payment.user_id) !== Number(userId) && !req.user?.isAdmin) {
      await connection.rollback();
      return res.status(403).json({ success: false, message: "Forbidden: Order does not belong to this user." });
    }

    // Never overwrite an already captured/credited payment
    if (payment.wallet_credited === 1 || String(payment.status).toLowerCase() === "success") {
      await connection.commit();
      return res.status(200).json({
        success: true,
        message: "Payment is already completed and credited.",
        data: { paymentId: payment.id, status: payment.status, walletCredited: true }
      });
    }

    await connection.execute(
      `UPDATE payments
       SET status = ?,
           gateway_status = ?,
           gateway_payment_id = COALESCE(gateway_payment_id, ?),
           error_code = ?,
           error_description = ?
       WHERE id = ?`,
      [
        targetStatus,
        targetStatus,
        gatewayPaymentId,
        String(errorCode).slice(0, 100),
        String(errorDesc).slice(0, 500),
        payment.id
      ]
    );

    await connection.execute(
      `UPDATE transactions SET status = ? WHERE payment_id = ? AND status IN ('initiated', 'pending')`,
      [targetStatus, payment.id]
    );

    await razorpaySettlement.recordPaymentAttempt(connection, {
      paymentId: payment.id,
      providerReference: gatewayPaymentId || payment.gateway_order_id,
      status: targetStatus,
      errorCode,
      errorMessage: errorDesc
    });

    await connection.commit();

    return res.status(200).json({
      success: true,
      message: targetStatus === "cancelled" ? "Payment checkout cancelled." : "Payment failure recorded.",
      data: {
        paymentId: payment.id,
        orderId: payment.gateway_order_id,
        status: targetStatus,
        walletCredited: false
      }
    });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    console.error(`Record Razorpay ${targetStatus} Error:`, error.message);
    return res.status(500).json({
      success: false,
      message: `Unable to record payment ${targetStatus}.`
    });
  } finally {
    if (connection) connection.release();
  }
}

exports.recordRazorpayFailure = (req, res) => handleNonSuccessCheckout(req, res, "failed");
exports.recordRazorpayCancel = (req, res) => handleNonSuccessCheckout(req, res, "cancelled");

// =====================================
// 15. FETCH LIVE PAYMENT STATUS FROM RAZORPAY
// GET /payment/razorpay/payments/:id/status
// =====================================
exports.getRazorpayPaymentStatus = async (req, res) => {
  try {
    const userId = req.user?.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Authentication required." });
    }

    const identifier = String(req.params.id || "").trim();
    if (!identifier) {
      return res.status(400).json({ success: false, message: "Payment identifier is required." });
    }

    await razorpaySettlement.ensureSchemaOnce();

    const isNumeric = /^\d+$/.test(identifier);
    const [rows] = await db.execute(
      isNumeric
        ? `SELECT * FROM payments WHERE id = ? LIMIT 1`
        : `SELECT * FROM payments WHERE gateway_order_id = ? OR gateway_payment_id = ? OR public_id = ? LIMIT 1`,
      isNumeric ? [Number(identifier)] : [identifier, identifier, identifier]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: "Payment record not found." });
    }

    let payment = rows[0];
    if (Number(payment.user_id) !== Number(userId) && !req.user?.isAdmin) {
      return res.status(403).json({ success: false, message: "Forbidden: You do not have access to this payment." });
    }

    // Sync live from Razorpay if not yet settled or if requested
    let liveSync = null;
    if (payment.gateway_payment_id || payment.gateway_order_id) {
      try {
        let rzpPayment = null;
        if (payment.gateway_payment_id) {
          rzpPayment = await razorpayService.fetchPayment(payment.gateway_payment_id);
        } else if (payment.gateway_order_id) {
          const orderPayments = await razorpayService.fetchOrderPayments(payment.gateway_order_id);
          const items = orderPayments?.items || [];
          rzpPayment =
            items.find((p) => p.status === "captured") ||
            items.find((p) => p.status === "authorized") ||
            items[0] ||
            null;
        }

        if (rzpPayment && rzpPayment.id) {
          liveSync = await razorpaySettlement.reconcileRazorpayPayment({
            internalPaymentId: payment.id,
            razorpayOrderId: payment.gateway_order_id,
            rzpPayment,
            source: "status_poll"
          });
          const [refreshed] = await db.execute(`SELECT * FROM payments WHERE id = ? LIMIT 1`, [payment.id]);
          if (refreshed.length > 0) payment = refreshed[0];
        }
      } catch (syncErr) {
        // Return DB state with sync warning if gateway unreachable
        liveSync = { syncError: syncErr.message };
      }
    }

    const [refunds] = await db.execute(
      `SELECT id, refund_code, amount, currency, status, gateway_refund_id, gateway_payment_id, acquirer_rrn, failure_reason, initiated_at, completed_at, created_at
       FROM refunds
       WHERE payment_id = ?
       ORDER BY id DESC`,
      [payment.id]
    );

    return res.status(200).json({
      success: true,
      data: {
        paymentId: payment.id,
        publicId: payment.public_id,
        orderId: payment.gateway_order_id,
        gatewayPaymentId: payment.gateway_payment_id,
        mode: payment.gateway_mode,
        amount: razorpaySettlement.toDecimal(payment.amount),
        currency: payment.currency,
        status: payment.status,
        gatewayStatus: payment.gateway_status,
        paymentMethod: payment.payment_method,
        walletCredited: Boolean(payment.wallet_credited),
        capturedAt: payment.captured_at,
        creditedAt: payment.credited_at,
        errorCode: payment.error_code,
        errorDescription: payment.error_description,
        refunds,
        liveSync
      }
    });
  } catch (error) {
    console.error("Get Razorpay Payment Status Error:", error.message);
    return res.status(500).json({
      success: false,
      message: "Unable to fetch Razorpay payment status."
    });
  }
};

// =====================================
// 16. RAZORPAY WEBHOOK HANDLER (RAW BODY SIGNATURE VERIFIED)
// POST /payment/webhooks/razorpay
// =====================================
exports.receiveRazorpayWebhook = async (req, res) => {
  try {
    const signature = req.headers["x-razorpay-signature"];
    const rawBody = req.rawBody;

    if (!signature) {
      return res.status(401).json({
        success: false,
        message: "Missing X-Razorpay-Signature header."
      });
    }

    let isValid = false;
    try {
      isValid = razorpayService.verifyWebhookSignature({
        rawBodyBuffer: rawBody,
        signature: String(signature)
      });
    } catch (cfgErr) {
      console.error("Razorpay Webhook Config Error:", cfgErr.message);
      return res.status(cfgErr.statusCode || 500).json({
        success: false,
        message: cfgErr.message
      });
    }

    if (!isValid) {
      return res.status(401).json({
        success: false,
        message: "Invalid Razorpay webhook signature."
      });
    }

    await razorpaySettlement.ensureSchemaOnce();
    const providerId = await razorpaySettlement.getRazorpayProviderId(db);

    const payload = req.body || {};
    const eventType = String(payload.event || "unknown");
    const headerEventId = req.headers["x-razorpay-event-id"];
    const eventId =
      headerEventId && String(headerEventId).trim()
        ? String(headerEventId).trim()
        : `sha256_${crypto.createHash("sha256").update(rawBody).digest("hex")}`;

    // Idempotent insert into provider_webhook_events (uq_provider_event)
    let webhookEventDbId;
    try {
      const [ins] = await db.execute(
        `INSERT INTO provider_webhook_events (provider_id, event_id, event_type, payload, processing_status)
         VALUES (?, ?, ?, ?, 'processing')`,
        [
          providerId,
          eventId,
          eventType,
          JSON.stringify(razorpayService.sanitizeGatewayPayload(payload))
        ]
      );
      webhookEventDbId = ins.insertId;
    } catch (dupErr) {
      if (dupErr.code === "ER_DUP_ENTRY") {
        return res.status(200).json({
          success: true,
          duplicate: true,
          message: "Duplicate webhook event ignored idempotently.",
          eventId,
          eventType
        });
      }
      throw dupErr;
    }

    let outcome = { eventType, handled: false };
    try {
      if (["payment.captured", "payment.authorized", "payment.failed", "order.paid"].includes(eventType)) {
        const payEntity = payload?.payload?.payment?.entity;
        const orderEntity = payload?.payload?.order?.entity;
        let rzpPayment = null;

        if (payEntity?.id) {
          try {
            rzpPayment = await razorpayService.fetchPayment(payEntity.id);
          } catch (_) {
            rzpPayment = payEntity;
          }
        } else if (orderEntity?.id) {
          const orderPayments = await razorpayService.fetchOrderPayments(orderEntity.id);
          const items = orderPayments?.items || [];
          rzpPayment = items.find((p) => p.status === "captured") || items[0] || null;
        }

        if (rzpPayment && rzpPayment.id) {
          // Only settle if matching internal payment exists
          const [exists] = await db.execute(
            `SELECT id FROM payments WHERE gateway_order_id = ? OR gateway_payment_id = ? LIMIT 1`,
            [rzpPayment.order_id || orderEntity?.id || "", rzpPayment.id]
          );
          if (exists.length > 0) {
            outcome = await razorpaySettlement.reconcileRazorpayPayment({
              internalPaymentId: exists[0].id,
              razorpayOrderId: rzpPayment.order_id || orderEntity?.id || null,
              rzpPayment,
              source: `webhook_${eventType}`
            });
            outcome.handled = true;
          }
        }
      } else if (["refund.created", "refund.processed", "refund.failed"].includes(eventType)) {
        const rfEntity = payload?.payload?.refund?.entity;
        if (rfEntity?.id) {
          let rzpRefund = rfEntity;
          try {
            rzpRefund = await razorpayService.fetchRefund(rfEntity.id);
          } catch (_) {
            rzpRefund = rfEntity;
          }
          const [refRows] = await db.execute(
            `SELECT id FROM refunds WHERE gateway_refund_id = ? LIMIT 1`,
            [rzpRefund.id]
          );
          if (refRows.length > 0) {
            outcome = await razorpaySettlement.reconcileRazorpayRefund({
              internalRefundId: refRows[0].id,
              rzpRefund
            });
            outcome.handled = true;
          }
        }
      }

      await db.execute(
        `UPDATE provider_webhook_events SET processing_status = 'processed', processed_at = NOW() WHERE id = ?`,
        [webhookEventDbId]
      );

      await db.execute(
        `INSERT INTO webhook_delivery_logs (provider_event_id, attempt_number, delivery_status, response_code, response_excerpt)
         VALUES (?, 1, 'delivered', 200, ?)`,
        [webhookEventDbId, JSON.stringify({ eventType, handled: Boolean(outcome.handled) }).slice(0, 1000)]
      );
    } catch (procErr) {
      await db.execute(
        `UPDATE provider_webhook_events SET processing_status = 'failed' WHERE id = ?`,
        [webhookEventDbId]
      );
      await db.execute(
        `INSERT INTO webhook_delivery_logs (provider_event_id, attempt_number, delivery_status, response_code, response_excerpt)
         VALUES (?, 1, 'failed', 500, ?)`,
        [webhookEventDbId, String(procErr.message).slice(0, 1000)]
      );
      throw procErr;
    }

    return res.status(200).json({
      success: true,
      duplicate: false,
      eventId,
      eventType,
      outcome
    });
  } catch (error) {
    console.error("Razorpay Webhook Error:", error.message);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Unable to process Razorpay webhook."
    });
  }
};
