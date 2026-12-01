import React, { useState, useEffect } from "react";
import { CreditCard, RefreshCw } from "lucide-react";
import api from "../../services/api";
import PaymentStats from "../../components/payments/PaymentStats";
import PaymentsTable from "../../components/payments/PaymentsTable";
import PaymentDetails from "./PaymentDetails";

export default function Payments() {
  const [selectedPayment, setSelectedPayment] = useState(null);
  const [payments, setPayments] = useState([]);
  const [gatewayConfig, setGatewayConfig] = useState(null);
  const [stats, setStats] = useState({
    total: 0,
    successful: 0,
    pending: 0,
    failed: 0,
    totalAmount: 0,
    refundAmount: 0
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // Fetch payments list and dashboard financial statistics
  const fetchPaymentsData = async () => {
    setLoading(true);
    setError(null);

    let fetchedList = [];
    let razorpayPayments = [];
    let fetchedStats = null;
    let fetchedFinancials = null;

    // 1a. Fetch dedicated Razorpay payments with order/payment/refund metadata
    try {
      const resRzp = await api.get("/admin/razorpay/payments");
      if (resRzp.data?.success && Array.isArray(resRzp.data.payments)) {
        razorpayPayments = resRzp.data.payments;
        if (resRzp.data.gatewayConfig) {
          setGatewayConfig(resRzp.data.gatewayConfig);
        }
      }
    } catch (err) {
      console.log("Razorpay admin payments fetch info:", err.response?.data?.message || err.message);
    }

    // 1b. Fetch general transactions from /admin/transactions
    try {
      const res = await api.get("/admin/transactions");
      if (res.data?.success && Array.isArray(res.data.transactions)) {
        fetchedList = res.data.transactions;
      }
    } catch (err) {
      console.error("Fetch payments error:", err);
      if (razorpayPayments.length === 0) {
        setError("Failed to load payments from database.");
      }
    }

    // Merge Razorpay payments first (by payment_id) with non-Razorpay transactions
    const rzpIds = new Set(razorpayPayments.map((p) => Number(p.id)));
    const otherTxns = fetchedList.filter((t) => !t.payment_id || !rzpIds.has(Number(t.payment_id)));
    const combinedList = [...razorpayPayments, ...otherTxns];
    setPayments(combinedList);

    // 2. Fetch dashboard transaction statistics from /admin/dashboard/transactions
    try {
      const resStats = await api.get("/admin/dashboard/transactions");
      if (resStats.data?.success && resStats.data?.data) {
        fetchedStats = resStats.data.data;
      }
    } catch (err) {
      console.log("Dashboard transaction stats fetch info:", err.message);
    }

    // 3. Fetch financial statistics from /admin/dashboard/financials
    try {
      const resFin = await api.get("/admin/dashboard/financials");
      if (resFin.data?.success && resFin.data?.data) {
        fetchedFinancials = resFin.data.data;
      }
    } catch (err) {
      console.log("Financial stats fetch info:", err.message);
    }

    // 4. Compute accurate live stats from actual data
    const sourceList = combinedList.length > 0 ? combinedList : fetchedList;
    const totalCount = fetchedStats?.total_payments || fetchedStats?.total_transactions || sourceList.length;
    const successCount = fetchedStats?.successful || sourceList.filter((p) =>
      ["success", "successful", "succeeded"].includes(String(p.status || "").toLowerCase())
    ).length;
    const pendingCount = sourceList.filter((p) =>
      ["pending", "initiated", "processing"].includes(String(p.status || "").toLowerCase())
    ).length;
    const failedCount = fetchedStats?.failed || sourceList.filter((p) =>
      ["failed", "declined", "cancelled"].includes(String(p.status || "").toLowerCase())
    ).length;
    const totalVol = fetchedStats?.total_payment_volume ||
      fetchedFinancials?.total_payment_volume ||
      sourceList.reduce((acc, p) => acc + Number(p.amount || 0), 0);
    const refundVol = fetchedFinancials?.total_refund_volume ||
      razorpayPayments.reduce((acc, p) => acc + Number(p.refunded_amount || 0), 0);

    setStats({
      total: totalCount,
      successful: successCount,
      pending: pendingCount,
      failed: failedCount,
      totalAmount: totalVol,
      refundAmount: refundVol
    });

    setLoading(false);
  };

  useEffect(() => {
    fetchPaymentsData();
  }, []);

  return (
    <div className="dashboard-content">
      {/* Page Heading */}
      <div className="page-heading">
        <div>
          <h1 style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <CreditCard size={28} color="#087cff" /> Payment Management
          </h1>
          <p>
            Monitor real-time customer checkouts, gateway settlements, transaction statuses, and merchant refunds.
          </p>
        </div>

        {!selectedPayment && (
          <button
            className="refresh-btn"
            onClick={fetchPaymentsData}
            disabled={loading}
            title="Refresh payment records from database"
          >
            <RefreshCw size={14} className={loading ? "spin" : ""} /> Refresh Payments
          </button>
        )}
      </div>

      {/* Main View Switching */}
      {gatewayConfig && !selectedPayment && (
        <div
          style={{
            marginBottom: "16px",
            padding: "10px 14px",
            borderRadius: "10px",
            background: gatewayConfig.modeMismatch ? "rgba(245, 158, 11, 0.12)" : "rgba(0, 213, 255, 0.08)",
            border: `1px solid ${gatewayConfig.modeMismatch ? "rgba(245, 158, 11, 0.35)" : "rgba(0, 213, 255, 0.25)"}`,
            color: gatewayConfig.modeMismatch ? "#FCD34D" : "#A9BDD7",
            fontSize: "12.5px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "8px"
          }}
        >
          <span>
            <strong>Razorpay Gateway Mode:</strong> {String(gatewayConfig.mode || "test").toUpperCase()}
            {gatewayConfig.modeMismatch && ` — ${gatewayConfig.mismatchReason}`}
          </span>
          <span style={{ color: gatewayConfig.isConfigured ? "#10B981" : "#F59E0B", fontWeight: "700" }}>
            {gatewayConfig.isConfigured ? "● Active & Ready" : "● Attention Required"}
          </span>
        </div>
      )}

      {!selectedPayment ? (
        <>
          {/* KPI Statistics Cards */}
          <PaymentStats stats={stats} loading={loading} />

          {/* Master Payments Data Table */}
          <PaymentsTable
            payments={payments}
            loading={loading}
            error={error}
            onRefresh={fetchPaymentsData}
            onViewDetails={(item) => setSelectedPayment(item)}
          />
        </>
      ) : (
        /* Detailed Payment Inspection & Actions View */
        <PaymentDetails
          payment={selectedPayment}
          onBack={() => {
            setSelectedPayment(null);
            fetchPaymentsData();
          }}
          onStatusUpdated={fetchPaymentsData}
        />
      )}
    </div>
  );
}
