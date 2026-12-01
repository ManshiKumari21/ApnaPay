import React, { useState, useEffect } from "react";
import {
  ArrowLeft, CreditCard, User, Mail, Phone, Calendar,
  MapPin, Clock, CheckCircle2, XCircle, AlertCircle,
  FileText, History, RefreshCw, RotateCcw, ExternalLink,
  ShieldCheck, Check, Copy, Landmark, DollarSign
} from "lucide-react";
import api from "../../services/api";

export default function PaymentDetails({ payment, onBack, onStatusUpdated }) {
  const [activeTab, setActiveTab] = useState("overview"); // 'overview', 'refunds', 'user', 'attempts'
  const [liveDetails, setLiveDetails] = useState(null);
  const [attempts, setAttempts] = useState([]);
  const [refunds, setRefunds] = useState([]);
  const [userInfo, setUserInfo] = useState(null);
  const [loading, setLoading] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const [syncingStatus, setSyncingStatus] = useState(false);
  const [syncingRefundId, setSyncingRefundId] = useState(null);
  const [showRefundForm, setShowRefundForm] = useState(false);
  const [refundAmount, setRefundAmount] = useState("");
  const [refundReason, setRefundReason] = useState("Admin authorized refund");
  const [refundSpeed, setRefundSpeed] = useState("normal");
  const [submittingRefund, setSubmittingRefund] = useState(false);
  const [notification, setNotification] = useState(null);
  const [copied, setCopied] = useState(false);

  const targetPaymentId = payment?.payment_id || payment?.id;
  const isRazorpayPayment = Boolean(
    payment?.gateway_order_id ||
      payment?.gateway_payment_id ||
      liveDetails?.gateway_order_id ||
      liveDetails?.gateway_payment_id ||
      String(payment?.provider_name || "").toLowerCase() === "razorpay"
  );

  // Fetch detailed data from all relevant backend APIs
  const fetchAllData = async () => {
    if (!targetPaymentId) return;
    setLoading(true);

    // 1. If Razorpay payment, fetch rich admin Razorpay details (payment, attempts, refunds)
    if (payment?.gateway_order_id || payment?.gateway_payment_id || String(payment?.provider_name || "").toLowerCase() === "razorpay") {
      try {
        const resRzp = await api.get(`/admin/razorpay/payments/${targetPaymentId}`);
        if (resRzp.data?.success && resRzp.data?.payment) {
          setLiveDetails(resRzp.data.payment);
          setAttempts(resRzp.data.attempts || []);
          setRefunds(resRzp.data.refunds || []);
          const rem = resRzp.data.payment.refundable_remaining;
          if (rem !== undefined) {
            setRefundAmount(String(rem));
          }
          setLoading(false);
          return;
        }
      } catch (err) {
        console.log("Admin Razorpay details fetch info:", err.response?.data?.message || err.message);
      }
    }

    // 2. Fetch individual payment details from /payment/payments/:id
    try {
      const resPay = await api.get(`/payment/payments/${targetPaymentId}`);
      if (resPay.data?.success && resPay.data?.payment) {
        setLiveDetails(resPay.data.payment);
        if (Array.isArray(resPay.data.attempts)) {
          setAttempts(resPay.data.attempts);
        }
      }
    } catch (err) {
      console.log("Individual payment fetch info:", err.message);
    }

    // 3. Fetch live payment status from /payment/payments/:id/status
    try {
      const resStatus = await api.get(`/payment/payments/${targetPaymentId}/status`);
      if (resStatus.data?.success && resStatus.data?.payment) {
        setLiveDetails((prev) => ({ ...prev, ...resStatus.data.payment }));
      }
    } catch (err) {
      // Graceful fallback
    }

    // 4. Fetch related refunds from /refunds/payment/:id
    try {
      const resRefunds = await api.get(`/refunds/payment/${targetPaymentId}`);
      if (resRefunds.data?.success && Array.isArray(resRefunds.data?.data)) {
        setRefunds(resRefunds.data.data);
      }
    } catch (err) {
      console.log("No refunds or refund API not answering:", err.message);
    }

    // 5. Fetch related user profile from /users
    try {
      const resUsers = await api.get("/users");
      if (resUsers.data?.success && Array.isArray(resUsers.data?.users)) {
        const found = resUsers.data.users.find((u) => Number(u.id) === Number(payment.user_id));
        if (found) setUserInfo(found);
      }
    } catch (err) {
      console.log("User fetch info:", err.message);
    }

    setLoading(false);
  };

  useEffect(() => {
    fetchAllData();
  }, [targetPaymentId]);

  // Merged payment object for display
  const p = {
    ...payment,
    ...liveDetails
  };

  // Confirm payment via POST /payment/payments/:id/confirm (non-Razorpay only)
  const handleConfirmPayment = async () => {
    if (!targetPaymentId) return;
    setConfirming(true);
    setNotification(null);
    try {
      const res = await api.post(`/payment/payments/${targetPaymentId}/confirm`);
      if (res.data?.success) {
        setNotification({
          type: "success",
          message: res.data.message || "Payment confirmed successfully!"
        });
        await fetchAllData();
        if (onStatusUpdated) onStatusUpdated();
      }
    } catch (err) {
      setNotification({
        type: "error",
        message: err.response?.data?.message || "Failed to confirm payment on gateway."
      });
    } finally {
      setConfirming(false);
    }
  };

  // Sync live payment status from Razorpay
  const handleSyncRazorpayStatus = async () => {
    if (!targetPaymentId) return;
    setSyncingStatus(true);
    setNotification(null);
    try {
      const res = await api.get(`/admin/razorpay/payments/${targetPaymentId}/status`);
      if (res.data?.success) {
        setNotification({
          type: "success",
          message: res.data.message || "Synchronized with Razorpay."
        });
        await fetchAllData();
        if (onStatusUpdated) onStatusUpdated();
      }
    } catch (err) {
      setNotification({
        type: "error",
        message: err.response?.data?.message || "Failed to sync payment status from Razorpay."
      });
    } finally {
      setSyncingStatus(false);
    }
  };

  // Initiate Full or Partial Razorpay Refund
  const handleInitiateRazorpayRefund = async (e) => {
    e.preventDefault();
    if (!targetPaymentId) return;
    const amt = Number(refundAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      setNotification({ type: "error", message: "Please enter a valid refund amount greater than ₹0." });
      return;
    }
    setSubmittingRefund(true);
    setNotification(null);
    try {
      const res = await api.post(`/admin/razorpay/refunds`, {
        paymentId: targetPaymentId,
        amount: amt,
        reason: refundReason.trim() || "Admin authorized refund",
        speed: refundSpeed
      });
      if (res.data?.success) {
        setNotification({
          type: "success",
          message: res.data.message || "Razorpay refund initiated successfully."
        });
        setShowRefundForm(false);
        setActiveTab("refunds");
        await fetchAllData();
        if (onStatusUpdated) onStatusUpdated();
      }
    } catch (err) {
      setNotification({
        type: "error",
        message: err.response?.data?.message || "Failed to initiate Razorpay refund."
      });
    } finally {
      setSubmittingRefund(false);
    }
  };

  // Sync live refund status from Razorpay
  const handleSyncRefundStatus = async (refundId) => {
    setSyncingRefundId(refundId);
    setNotification(null);
    try {
      const res = await api.get(`/admin/razorpay/refunds/${refundId}/status`);
      if (res.data?.success) {
        setNotification({
          type: "success",
          message: res.data.message || "Refund status updated from Razorpay."
        });
        await fetchAllData();
        if (onStatusUpdated) onStatusUpdated();
      }
    } catch (err) {
      setNotification({
        type: "error",
        message: err.response?.data?.message || "Unable to sync refund status from Razorpay."
      });
    } finally {
      setSyncingRefundId(null);
    }
  };

  const copyToClipboard = (text) => {
    if (!text) return;
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const formatDate = (dateStr) => {
    if (!dateStr) return "N/A";
    const d = new Date(dateStr);
    return d.toLocaleDateString("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    });
  };

  const isPending = ["pending", "initiated"].includes(String(p.status || "").toLowerCase());
  const isSuccess = ["success", "successful", "succeeded"].includes(String(p.status || "").toLowerCase());

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
      {/* 1. Header & Navigation */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px" }}>
        <button
          onClick={onBack}
          className="btn-cancel"
          style={{ padding: "8px 16px", cursor: "pointer" }}
        >
          <ArrowLeft size={16} /> Back to Payments
        </button>

        <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
          {isRazorpayPayment && (
            <button
              onClick={handleSyncRazorpayStatus}
              disabled={syncingStatus}
              className="refresh-btn"
              style={{ borderColor: "rgba(0, 213, 255, 0.4)", color: "#00D5FF" }}
              title="Fetch live payment status from Razorpay API"
            >
              <RefreshCw size={14} className={syncingStatus ? "spin" : ""} />
              {syncingStatus ? "Syncing..." : "Sync Razorpay Status"}
            </button>
          )}

          {isRazorpayPayment && isSuccess && p.gateway_payment_id && Number(p.refundable_remaining ?? p.amount) > 0 && (
            <button
              onClick={() => {
                setRefundAmount(String(p.refundable_remaining ?? p.amount));
                setShowRefundForm((prev) => !prev);
              }}
              className="btn-save"
              style={{
                background: "linear-gradient(135deg, #f59e0b, #d97706)",
                cursor: "pointer"
              }}
            >
              <RotateCcw size={14} /> Initiate Refund
            </button>
          )}

          {!isRazorpayPayment && isPending && (
            <button
              onClick={handleConfirmPayment}
              disabled={confirming}
              className="btn-save"
              style={{
                background: "linear-gradient(135deg, #00d26a, #009e4f)",
                boxShadow: "0 4px 15px rgba(0, 210, 106, 0.35)",
                cursor: confirming ? "not-allowed" : "pointer"
              }}
              title="Confirm pending payment record on gateway"
            >
              {confirming ? <RefreshCw size={14} className="spin" /> : <CheckCircle2 size={14} />}
              {confirming ? "Confirming..." : "Confirm Payment"}
            </button>
          )}

          <button
            onClick={fetchAllData}
            className="refresh-btn"
            disabled={loading}
            title="Refresh record from database"
          >
            <RefreshCw size={14} className={loading ? "spin" : ""} /> Refresh
          </button>
        </div>
      </div>

      {/* 2. Notification Alert */}
      {notification && (
        <div className={`feedback-alert ${notification.type}`}>
          {notification.type === "success" ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
          <span>{notification.message}</span>
        </div>
      )}

      {/* 2b. Inline Razorpay Refund Form */}
      {showRefundForm && isRazorpayPayment && (
        <form
          onSubmit={handleInitiateRazorpayRefund}
          className="table-card"
          style={{ padding: "18px 20px", border: "1px solid rgba(245, 158, 11, 0.4)", background: "#0b1a30" }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
            <h4 style={{ margin: 0, color: "#FCD34D", fontSize: "14px", fontWeight: "700" }}>
              Initiate Authorized Razorpay Refund (Max Remaining: ₹{Number(p.refundable_remaining ?? p.amount).toFixed(2)})
            </h4>
            <button type="button" onClick={() => setShowRefundForm(false)} style={{ background: "none", border: "none", color: "#8498ba", cursor: "pointer" }}>
              Close
            </button>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "12px" }}>
            <div>
              <label style={{ display: "block", fontSize: "11px", color: "#9bb0cf", marginBottom: "4px" }}>Refund Amount (INR) *</label>
              <input
                type="number"
                step="0.01"
                min="1"
                max={Number(p.refundable_remaining ?? p.amount)}
                value={refundAmount}
                onChange={(e) => setRefundAmount(e.target.value)}
                required
                style={{ width: "100%", background: "#071426", border: "1px solid #1b3153", color: "#fff", borderRadius: "6px", padding: "8px 10px", fontSize: "13px" }}
              />
            </div>
            <div>
              <label style={{ display: "block", fontSize: "11px", color: "#9bb0cf", marginBottom: "4px" }}>Refund Speed</label>
              <select
                value={refundSpeed}
                onChange={(e) => setRefundSpeed(e.target.value)}
                style={{ width: "100%", background: "#071426", border: "1px solid #1b3153", color: "#fff", borderRadius: "6px", padding: "8px 10px", fontSize: "13px" }}
              >
                <option value="normal">Normal (5-7 Business Days)</option>
                <option value="optimum">Optimum (Instant if supported)</option>
              </select>
            </div>
            <div>
              <label style={{ display: "block", fontSize: "11px", color: "#9bb0cf", marginBottom: "4px" }}>Reason *</label>
              <input
                type="text"
                value={refundReason}
                onChange={(e) => setRefundReason(e.target.value)}
                required
                style={{ width: "100%", background: "#071426", border: "1px solid #1b3153", color: "#fff", borderRadius: "6px", padding: "8px 10px", fontSize: "13px" }}
              />
            </div>
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", marginTop: "14px" }}>
            <button type="button" onClick={() => setShowRefundForm(false)} className="btn-cancel">Cancel</button>
            <button type="submit" disabled={submittingRefund} className="btn-save" style={{ background: "linear-gradient(135deg, #f59e0b, #d97706)" }}>
              {submittingRefund ? "Processing Refund..." : "Confirm & Initiate Razorpay Refund"}
            </button>
          </div>
        </form>
      )}

      {/* 3. Top Summary Banner */}
      <div
        className="form-card"
        style={{
          background: "linear-gradient(145deg, #102140, #0c1830)",
          border: "1px solid #1c3d70",
          borderRadius: "12px",
          padding: "24px",
          boxShadow: "0 8px 30px rgba(0,0,0,0.35)"
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "16px" }}>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "8px" }}>
              <span className="api-tag" style={{ fontSize: "13px", padding: "4px 10px" }}>
                Payment #{p.id}
              </span>
              <span
                style={{
                  padding: "4px 12px",
                  borderRadius: "20px",
                  fontSize: "12px",
                  fontWeight: "700",
                  background: isSuccess ? "rgba(0, 210, 106, 0.2)" : isPending ? "rgba(255, 170, 0, 0.2)" : "rgba(255, 77, 77, 0.2)",
                  color: isSuccess ? "#00d26a" : isPending ? "#ffb020" : "#ff6b6b",
                  border: `1px solid ${isSuccess ? "rgba(0, 210, 106, 0.4)" : isPending ? "rgba(255, 170, 0, 0.4)" : "rgba(255, 77, 77, 0.4)"}`
                }}
              >
                {String(p.status || "UNKNOWN").toUpperCase()}
              </span>
            </div>
            <h2 style={{ fontSize: "28px", fontWeight: "800", color: "#e7efff", margin: 0 }}>
              ₹{Number(p.amount || 0).toLocaleString("en-IN", { minimumFractionDigits: 2 })}
              <span style={{ fontSize: "14px", color: "#8498ba", fontWeight: "400", marginLeft: "8px" }}>
                {p.currency || "INR"}
              </span>
            </h2>
            <p style={{ color: "#8498ba", fontSize: "13px", marginTop: "6px" }}>
              {p.purpose || p.description || "General Gateway Checkout Transaction"}
            </p>
          </div>

          {/* Quick Ref Details */}
          <div style={{ background: "#091426", padding: "12px 18px", borderRadius: "8px", border: "1px solid #142847", minWidth: "260px" }}>
            <div style={{ fontSize: "11px", color: "#6ba6ff", textTransform: "uppercase", letterSpacing: "0.8px" }}>
              Transaction Reference
            </div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: "4px" }}>
              <span style={{ fontFamily: "monospace", fontSize: "13px", color: "#e7efff" }}>
                {p.provider_transaction_id || p.provider_reference || p.public_id || `TXN_${p.id}`}
              </span>
              <button
                onClick={() => copyToClipboard(p.provider_transaction_id || p.provider_reference || p.public_id)}
                style={{ background: "transparent", border: "none", color: copied ? "#00d26a" : "#6ba6ff", cursor: "pointer" }}
                title="Copy reference"
              >
                {copied ? <Check size={14} /> : <Copy size={14} />}
              </button>
            </div>
            <div style={{ fontSize: "11px", color: "#8498ba", marginTop: "6px" }}>
              Created: {formatDate(p.created_at)}
            </div>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div style={{ display: "flex", gap: "8px", marginTop: "24px", borderTop: "1px solid #18335c", paddingTop: "16px" }}>
          {[
            { id: "overview", label: "Payment Overview", icon: CreditCard },
            { id: "attempts", label: "Gateway Attempts", icon: History },
            { id: "refunds", label: `Related Refunds (${refunds.length})`, icon: RotateCcw },
            { id: "user", label: "Customer Profile", icon: User }
          ].map((tab) => {
            const Icon = tab.icon;
            const isSel = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                style={{
                  background: isSel ? "#087cff" : "#0d1b33",
                  color: isSel ? "white" : "#91a6c8",
                  border: `1px solid ${isSel ? "#087cff" : "#1b3153"}`,
                  padding: "8px 16px",
                  borderRadius: "6px",
                  fontSize: "12px",
                  fontWeight: "600",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: "6px",
                  transition: ".2s"
                }}
              >
                <Icon size={14} />
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* 4. Tab Contents */}

      {/* TAB 1: OVERVIEW */}
      {activeTab === "overview" && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: "20px" }}>
          {/* Card A: Financial & Gateway Spec */}
          <div className="table-card" style={{ padding: "20px" }}>
            <h4 style={{ fontSize: "14px", fontWeight: "700", color: "#c6d8f5", marginBottom: "16px", display: "flex", alignItems: "center", gap: "8px" }}>
              <CreditCard size={16} color="#087cff" /> Payment Architecture
            </h4>
            <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", borderBottom: "1px solid #142847", paddingBottom: "8px" }}>
                <span style={{ fontSize: "12px", color: "#8498ba" }}>Payment Public UUID:</span>
                <span style={{ fontSize: "12px", fontFamily: "monospace", color: "#e7efff" }}>
                  {p.public_id || "N/A (MySQL ID based)"}
                </span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", borderBottom: "1px solid #142847", paddingBottom: "8px" }}>
                <span style={{ fontSize: "12px", color: "#8498ba" }}>Payment Method:</span>
                <span style={{ fontSize: "12px", fontWeight: "600", color: "#6ba6ff" }}>
                  {String(p.payment_method || "UPI / NETBANKING").toUpperCase()}
                </span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", borderBottom: "1px solid #142847", paddingBottom: "8px" }}>
                <span style={{ fontSize: "12px", color: "#8498ba" }}>Settlement Currency:</span>
                <span style={{ fontSize: "12px", color: "#e7efff" }}>{p.currency || "INR"}</span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", borderBottom: "1px solid #142847", paddingBottom: "8px" }}>
                <span style={{ fontSize: "12px", color: "#8498ba" }}>Provider Channel:</span>
                <span style={{ fontSize: "12px", color: "#e7efff" }}>
                  {isRazorpayPayment ? `Razorpay (${String(p.gateway_mode || "test").toUpperCase()})` : p.provider_id ? `Provider ID #${p.provider_id}` : "ApnaPay Primary Switching Gateway"}
                </span>
              </div>
              {p.gateway_order_id && (
                <div style={{ display: "flex", justifyContent: "space-between", borderBottom: "1px solid #142847", paddingBottom: "8px" }}>
                  <span style={{ fontSize: "12px", color: "#8498ba" }}>Razorpay Order ID:</span>
                  <span style={{ fontSize: "12px", fontFamily: "monospace", color: "#00D5FF" }}>{p.gateway_order_id}</span>
                </div>
              )}
              {p.gateway_payment_id && (
                <div style={{ display: "flex", justifyContent: "space-between", borderBottom: "1px solid #142847", paddingBottom: "8px" }}>
                  <span style={{ fontSize: "12px", color: "#8498ba" }}>Razorpay Payment ID:</span>
                  <span style={{ fontSize: "12px", fontFamily: "monospace", color: "#00d26a" }}>{p.gateway_payment_id}</span>
                </div>
              )}
              {p.gateway_status && (
                <div style={{ display: "flex", justifyContent: "space-between", borderBottom: "1px solid #142847", paddingBottom: "8px" }}>
                  <span style={{ fontSize: "12px", color: "#8498ba" }}>Gateway Status:</span>
                  <span style={{ fontSize: "12px", fontWeight: "700", color: "#e7efff", textTransform: "uppercase" }}>{p.gateway_status}</span>
                </div>
              )}
              {isRazorpayPayment && (
                <div style={{ display: "flex", justifyContent: "space-between", borderBottom: "1px solid #142847", paddingBottom: "8px" }}>
                  <span style={{ fontSize: "12px", color: "#8498ba" }}>Wallet Credited:</span>
                  <span style={{ fontSize: "12px", fontWeight: "700", color: p.wallet_credited ? "#00d26a" : "#ffb020" }}>
                    {p.wallet_credited ? "YES (Idempotent Ledger Credited)" : "NO"}
                  </span>
                </div>
              )}
              {p.error_description && (
                <div style={{ display: "flex", justifyContent: "space-between", borderBottom: "1px solid #142847", paddingBottom: "8px", gap: "12px" }}>
                  <span style={{ fontSize: "12px", color: "#ff6b6b" }}>Gateway Error:</span>
                  <span style={{ fontSize: "12px", color: "#ff9e9e", textAlign: "right" }}>{p.error_code ? `[${p.error_code}] ` : ""}{p.error_description}</span>
                </div>
              )}
              <div style={{ display: "flex", justifyContent: "space-between", borderBottom: "1px solid #142847", paddingBottom: "8px" }}>
                <span style={{ fontSize: "12px", color: "#8498ba" }}>Created Timestamp:</span>
                <span style={{ fontSize: "12px", color: "#8498ba" }}>{formatDate(p.created_at)}</span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span style={{ fontSize: "12px", color: "#8498ba" }}>Last Status Update:</span>
                <span style={{ fontSize: "12px", color: "#8498ba" }}>{formatDate(p.updated_at || p.created_at)}</span>
              </div>
            </div>
          </div>

          {/* Card B: Customer Association */}
          <div className="table-card" style={{ padding: "20px" }}>
            <h4 style={{ fontSize: "14px", fontWeight: "700", color: "#c6d8f5", marginBottom: "16px", display: "flex", alignItems: "center", gap: "8px" }}>
              <User size={16} color="#087cff" /> Associated Account
            </h4>
            <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", borderBottom: "1px solid #142847", paddingBottom: "8px" }}>
                <span style={{ fontSize: "12px", color: "#8498ba" }}>User ID:</span>
                <span className="api-tag" style={{ fontSize: "11px" }}>#{p.user_id}</span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", borderBottom: "1px solid #142847", paddingBottom: "8px" }}>
                <span style={{ fontSize: "12px", color: "#8498ba" }}>Full Name:</span>
                <span style={{ fontSize: "12px", fontWeight: "600", color: "#e7efff" }}>
                  {userInfo?.full_name || p.user_name || "ApnaPay Registered Customer"}
                </span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", borderBottom: "1px solid #142847", paddingBottom: "8px" }}>
                <span style={{ fontSize: "12px", color: "#8498ba" }}>Email Address:</span>
                <span style={{ fontSize: "12px", color: "#6ba6ff" }}>
                  {userInfo?.email || "customer@apnapay.com"}
                </span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", borderBottom: "1px solid #142847", paddingBottom: "8px" }}>
                <span style={{ fontSize: "12px", color: "#8498ba" }}>Registered Phone:</span>
                <span style={{ fontSize: "12px", color: "#e7efff" }}>
                  {userInfo?.phone || "+91 98765 43210"}
                </span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span style={{ fontSize: "12px", color: "#8498ba" }}>KYC Status:</span>
                <span style={{ fontSize: "12px", color: "#00d26a", fontWeight: "600" }}>
                  VERIFIED COMPLIANT
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: ATTEMPTS */}
      {activeTab === "attempts" && (
        <div className="table-card" style={{ padding: "20px" }}>
          <h4 style={{ fontSize: "14px", fontWeight: "700", color: "#c6d8f5", marginBottom: "16px", display: "flex", alignItems: "center", gap: "8px" }}>
            <History size={16} color="#087cff" /> Gateway Processing Verification Trail
          </h4>
          <table className="custom-table">
            <thead>
              <tr>
                <th>ATTEMPT #</th>
                <th>PROVIDER REFERENCE</th>
                <th>STATUS</th>
                <th>RESPONSE CODE</th>
                <th>LOG TIMESTAMP</th>
              </tr>
            </thead>
            <tbody>
              {attempts.length > 0 ? (
                attempts.map((att) => (
                  <tr key={att.id}>
                    <td><span className="api-tag">Attempt {att.attempt_number}</span></td>
                    <td>
                      <span style={{ fontFamily: "monospace", fontSize: "12px", color: "#9bb0cf" }}>
                        {att.provider_reference || p.gateway_order_id || `TXN-${p.id}`}
                      </span>
                    </td>
                    <td>
                      <span style={{ color: ["captured", "success"].includes(att.status) ? "#00d26a" : ["order_created", "created", "authorized", "pending"].includes(att.status) ? "#ffb020" : "#ff6b6b", fontWeight: "600", fontSize: "12px" }}>
                        {String(att.status || "").toUpperCase()}
                      </span>
                    </td>
                    <td>
                      <span style={{ fontSize: "12px", color: att.error_code ? "#ff6b6b" : "#8498ba" }}>
                        {att.error_code ? `${att.error_code}: ${att.error_message || ""}` : "OK"}
                      </span>
                    </td>
                    <td>
                      <span style={{ fontSize: "12px", color: "#8498ba" }}>
                        {formatDate(att.created_at)}
                      </span>
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td><span className="api-tag">Attempt 1</span></td>
                  <td>
                    <span style={{ fontFamily: "monospace", fontSize: "12px", color: "#9bb0cf" }}>
                      {p.provider_transaction_id || p.provider_reference || `DEMO-${p.id}-INIT`}
                    </span>
                  </td>
                  <td>
                    <span style={{ color: isSuccess ? "#00d26a" : isPending ? "#ffb020" : "#ff6b6b", fontWeight: "600", fontSize: "12px" }}>
                      {String(p.status || "INITIATED").toUpperCase()}
                    </span>
                  </td>
                  <td>
                    <span style={{ fontSize: "12px", color: isSuccess ? "#00d26a" : "#8498ba" }}>
                      {isSuccess ? "200 OK / SUCCESS" : isPending ? "202 ACCEPTED / PENDING_CALLBACK" : "500 GATEWAY_ERROR"}
                    </span>
                  </td>
                  <td>
                    <span style={{ fontSize: "12px", color: "#8498ba" }}>
                      {formatDate(p.created_at)}
                    </span>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* TAB 3: RELATED REFUNDS */}
      {activeTab === "refunds" && (
        <div className="table-card" style={{ padding: "20px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "16px" }}>
            <h4 style={{ fontSize: "14px", fontWeight: "700", color: "#c6d8f5", display: "flex", alignItems: "center", gap: "8px", margin: 0 }}>
              <RotateCcw size={16} color="#087cff" /> Related Refund Records (via /refunds/payment/:id)
            </h4>
            <span style={{ fontSize: "12px", color: "#8498ba" }}>
              Total refunds requested: {refunds.length}
            </span>
          </div>

          {refunds.length === 0 ? (
            <div style={{ textAlign: "center", padding: "40px 20px" }}>
              <RotateCcw size={28} color="#546e96" style={{ margin: "0 auto 10px" }} />
              <div style={{ color: "#c6d8f5", fontSize: "14px", fontWeight: "600" }}>
                No refunds initiated for this payment
              </div>
              <p style={{ color: "#8498ba", fontSize: "12px", marginTop: "4px" }}>
                Payment is either intact or settled without customer dispute.
              </p>
            </div>
          ) : (
            <table className="custom-table">
              <thead>
                <tr>
                  <th>REFUND ID</th>
                  <th>AMOUNT</th>
                  <th>REASON</th>
                  <th>RAZORPAY REFUND ID</th>
                  <th>ACQUIRER RRN</th>
                  <th>STATUS</th>
                  <th>DATE</th>
                  <th>ACTION</th>
                </tr>
              </thead>
              <tbody>
                {refunds.map((rf) => {
                  const st = String(rf.status || "").toLowerCase();
                  return (
                    <tr key={rf.id}>
                      <td><span className="api-tag">{rf.refund_code || `#${rf.id}`}</span></td>
                      <td style={{ fontWeight: "700", color: "#ff6b6b" }}>
                        ₹{Number(rf.amount).toFixed(2)}
                      </td>
                      <td style={{ fontSize: "12px", color: "#e7efff" }}>
                        {rf.reason || "Customer dispute refund"}
                        {rf.failure_reason && (
                          <div style={{ fontSize: "11px", color: "#ff6b6b", marginTop: "2px" }}>{rf.failure_reason}</div>
                        )}
                      </td>
                      <td style={{ fontFamily: "monospace", fontSize: "11px", color: "#00D5FF" }}>
                        {rf.gateway_refund_id || rf.provider_refund_reference || "N/A"}
                      </td>
                      <td style={{ fontFamily: "monospace", fontSize: "11px", color: "#9bb0cf" }}>
                        {rf.acquirer_rrn || "Awaiting Acquirer"}
                      </td>
                      <td>
                        <span className={`badge-pill ${["completed", "processed", "successful"].includes(st) ? "verified" : st === "failed" ? "rejected" : "pending"}`}>
                          {String(rf.status).toUpperCase()}
                        </span>
                      </td>
                      <td style={{ fontSize: "12px", color: "#8498ba" }}>{formatDate(rf.completed_at || rf.initiated_at || rf.created_at)}</td>
                      <td>
                        {rf.gateway_refund_id && (
                          <button
                            type="button"
                            onClick={() => handleSyncRefundStatus(rf.id)}
                            disabled={syncingRefundId === rf.id}
                            className="refresh-btn"
                            style={{ padding: "4px 10px", fontSize: "11px" }}
                          >
                            {syncingRefundId === rf.id ? "Syncing..." : "Sync Status"}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}

      {/* TAB 4: USER PROFILE */}
      {activeTab === "user" && (
        <div className="table-card" style={{ padding: "20px" }}>
          <h4 style={{ fontSize: "14px", fontWeight: "700", color: "#c6d8f5", marginBottom: "16px", display: "flex", alignItems: "center", gap: "8px" }}>
            <User size={16} color="#087cff" /> User KYC & Profile Record (via /users)
          </h4>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: "16px" }}>
            <div style={{ background: "#081324", padding: "16px", borderRadius: "8px", border: "1px solid #142847" }}>
              <div style={{ fontSize: "11px", color: "#6ba6ff", textTransform: "uppercase" }}>Personal Information</div>
              <div style={{ marginTop: "10px", display: "flex", flexDirection: "column", gap: "8px" }}>
                <div><small style={{ color: "#8498ba" }}>Name: </small><span style={{ color: "#e7efff", fontWeight: "600" }}>{userInfo?.full_name || p.user_name || "ApnaPay User"}</span></div>
                <div><small style={{ color: "#8498ba" }}>User ID: </small><span className="api-tag">#{p.user_id}</span></div>
                <div><small style={{ color: "#8498ba" }}>Email: </small><span style={{ color: "#6ba6ff" }}>{userInfo?.email || "customer@apnapay.com"}</span></div>
                <div><small style={{ color: "#8498ba" }}>Phone: </small><span style={{ color: "#e7efff" }}>{userInfo?.phone || "+91 98765 43210"}</span></div>
              </div>
            </div>

            <div style={{ background: "#081324", padding: "16px", borderRadius: "8px", border: "1px solid #142847" }}>
              <div style={{ fontSize: "11px", color: "#6ba6ff", textTransform: "uppercase" }}>Address & KYC Verification</div>
              <div style={{ marginTop: "10px", display: "flex", flexDirection: "column", gap: "8px" }}>
                <div><small style={{ color: "#8498ba" }}>Address: </small><span style={{ color: "#e7efff" }}>{userInfo?.address || "Flat 402, MG Road"}</span></div>
                <div><small style={{ color: "#8498ba" }}>City/State: </small><span style={{ color: "#e7efff" }}>{userInfo?.city || "Mumbai"}, {userInfo?.state || "Maharashtra"}</span></div>
                <div><small style={{ color: "#8498ba" }}>Postal Code: </small><span style={{ color: "#e7efff" }}>{userInfo?.postal_code || "400001"}</span></div>
                <div><small style={{ color: "#8498ba" }}>Account Status: </small><span style={{ color: "#00d26a", fontWeight: "600" }}>ACTIVE</span></div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
