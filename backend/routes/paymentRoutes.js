const express = require("express");
const router = express.Router();
const authMiddleware = require("../middleware/authMiddleware");

const paymentController = require("../controllers/paymentController");

// PAYMENT APIs (Protected)
router.post("/payments", authMiddleware, paymentController.createPayment);
router.get("/payments/:id", authMiddleware, paymentController.getPayment);
router.post("/payments/:id/confirm", authMiddleware, paymentController.confirmPayment);
router.get("/payments/:id/status", authMiddleware, paymentController.getPaymentStatus);

// MONEY TRANSFER APIs (Protected)
router.get("/transfers/stats", authMiddleware, paymentController.getTransferStats);
router.get("/transfers/analytics", authMiddleware, paymentController.getTransferAnalytics);
router.get("/transfers", authMiddleware, paymentController.getAllTransfers);
router.post("/transfers", authMiddleware, paymentController.createTransfer);
router.get("/transfers/:id", authMiddleware, paymentController.getTransfer);
router.post("/transfers/:id/cancel", authMiddleware, paymentController.cancelTransfer);

// PAYMENT METHODS APIs (Protected)
router.get("/payment-methods", authMiddleware, paymentController.getPaymentMethods);
router.post("/payment-methods", authMiddleware, paymentController.createPaymentMethod);
router.delete("/payment-methods/:id", authMiddleware, paymentController.deletePaymentMethod);

// RAZORPAY GATEWAY APIs (Protected)
router.get("/razorpay/config", authMiddleware, paymentController.getRazorpayPublicConfig);
router.post("/razorpay/orders", authMiddleware, paymentController.createRazorpayOrder);
router.post("/razorpay/verify", authMiddleware, paymentController.verifyRazorpayPayment);
router.post("/razorpay/failure", authMiddleware, paymentController.recordRazorpayFailure);
router.post("/razorpay/cancel", authMiddleware, paymentController.recordRazorpayCancel);
router.get("/razorpay/payments/:id/status", authMiddleware, paymentController.getRazorpayPaymentStatus);

// PAYMENT WEBHOOK APIs (Public webhooks from external payment providers; verified by signature)
router.post("/webhooks/razorpay", paymentController.receiveRazorpayWebhook);
router.post("/webhooks/payment-provider", paymentController.receivePaymentWebhook);

module.exports = router;
