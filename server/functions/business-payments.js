/* eslint-disable max-len, require-jsdoc */
"use strict";

const functions = require("firebase-functions/v1");
const crypto = require("node:crypto");
const {getFirestore, FieldValue} = require("firebase-admin/firestore");
const {
  verifiedStripePaidGbpSession,
  verifiedStripeRothPurchase,
} = require("./roth-ledger-core");
const {requireAdmin} = require("./admin-auth");
const {adminCallable, tokenRoles, hasPermission} = require("./admin-permissions");
const communicationEngine = require("./communication-engine");
const checkoutReservations = require("./business-checkout-reservations");
const {businessInvoiceIdentity} = require("./business-invoice-identity");
const BUSINESS_ROTH_SELF_SERVE_CAP_GBP = 1000000;
const BUSINESS_ROTH_CHECKOUT_TTL_MS = 24 * 60 * 60 * 1000;

function money(value) {
  const parsed = Number(value || 0);
  if (!Number.isFinite(parsed)) return 0;
  return Math.round(parsed * 100) / 100;
}

function businessRothAmountDecision(value) {
  const rawAmount = Number(value);
  const amount = money(rawAmount);
  if (!Number.isFinite(rawAmount) || amount < 1 || rawAmount !== amount) {
    return {allowed: false, reason: "invalid_amount", amount};
  }
  if (amount > BUSINESS_ROTH_SELF_SERVE_CAP_GBP) {
    return {allowed: false, reason: "review_required", amount};
  }
  return {allowed: true, reason: "allowed", amount};
}

function businessRothCheckoutIdentity({uid, businessId, amount}) {
  return crypto.createHash("sha256")
    .update(`${uid}:${businessId}:GBP:${money(amount)}`)
    .digest("hex");
}

async function reserveBusinessRothCheckout({db, uid, businessId, amount, idempotencyKey, nowMs = Date.now()}) {
  const requestId = crypto.createHash("sha256").update(`${uid}:${idempotencyKey}`).digest("hex");
  const intentId = businessRothCheckoutIdentity({uid, businessId, amount});
  const requestRef = db.collection("businessRothCheckoutRequests").doc(requestId);
  const intentRef = db.collection("businessRothCheckoutIntents").doc(intentId);
  return db.runTransaction(async (transaction) => {
    const requestSnap = await transaction.get(requestRef);
    const intentSnap = await transaction.get(intentRef);
    const request = requestSnap.exists ? requestSnap.data() || {} : null;
    const intent = intentSnap.exists ? intentSnap.data() || {} : null;
    if (request && (request.businessId !== businessId || money(request.amountGbp) !== amount || request.createdByUserId !== uid)) {
      throw new functions.https.HttpsError("already-exists", "This checkout request was already used.");
    }
    let generation = Number(intent && intent.generation || 0);
    const active = intent && ["creating", "pending_verification"].includes(text(intent.status, 40)) &&
      Number(intent.activeUntilMs || 0) > nowMs;
    const completedReplay = request && intent && text(intent.status, 40) === "completed" &&
      text(intent.purchaseId, 160) === text(request.purchaseId, 160);
    let purchaseId = request && (active || completedReplay) ? text(request.purchaseId, 160) : "";
    if (!purchaseId && active) purchaseId = text(intent.purchaseId, 160);
    if (!purchaseId) {
      generation += 1;
      purchaseId = crypto.createHash("sha256")
        .update(`${intentId}:${generation}`)
        .digest("hex");
    }
    const common = {
      businessId,
      amountGbp: amount,
      currency: "GBP",
      createdByUserId: uid,
      purchaseId,
      updatedAt: FieldValue.serverTimestamp(),
    };
    transaction.set(requestRef, {
      ...common,
      requestId,
      idempotencyKey,
      createdAt: request && request.createdAt || FieldValue.serverTimestamp(),
    }, {merge: true});
    transaction.set(intentRef, {
      ...common,
      intentId,
      generation,
      status: active ? intent.status : "creating",
      activeUntilMs: active ? intent.activeUntilMs : nowMs + BUSINESS_ROTH_CHECKOUT_TTL_MS,
      createdAt: active && intent.createdAt || FieldValue.serverTimestamp(),
    }, {merge: true});
    return {purchaseId, intentId, reused: Boolean(request || active)};
  });
}

function text(value, max = 500) {
  return `${value || ""}`.trim().slice(0, max);
}

function invoiceBalanceDue(invoice = {}) {
  if (invoice.balanceDue != null) return Number(invoice.balanceDue);
  if (invoice.total != null || invoice.amountPaid != null) return Math.max(0, Number(invoice.total || 0) - Number(invoice.amountPaid || 0));
  return null;
}

function invoiceNumberFor(ref) {
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  return `CIR-BIZ-${today}-${ref.id.slice(0, 6).toUpperCase()}`;
}

function normaliseLineItems(items, fallbackDescription, total) {
  const lines = Array.isArray(items) ? items : [];
  const normalised = lines.slice(0, 20).map((item) => ({
    description: text(item && item.description, 160),
    amount: money(item && item.amount),
  })).filter((item) => item.description && item.amount > 0);
  if (normalised.length) return normalised;
  return [{
    description: text(fallbackDescription, 160) || "Business services",
    amount: total,
  }];
}

function isMember(account, context) {
  const uid = context.auth && context.auth.uid;
  const email = context.auth && context.auth.token && context.auth.token.email_verified === true ? text(context.auth.token.email).toLowerCase() : "";
  const member = (Array.isArray(account.teamMembers) ? account.teamMembers : []).find((item) =>
    item.userId === uid || (email && text(item.email).toLowerCase() === email));
  if (member && ["removed", "rejected", "inactive", "suspended"].includes(text(member.status).toLowerCase())) return false;
  const members = Array.isArray(account.teamMemberIds) ? account.teamMemberIds.map((item) => `${item}`.toLowerCase()) : [];
  return account.ownerUid === uid || account.createdByUserId === uid || members.includes(`${uid}`.toLowerCase()) || (email && members.includes(email));
}

async function requireBusinessMember(businessId, context, db = getFirestore()) {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Sign in to continue.");
  }
  const snap = await db.collection("businessAccounts").doc(businessId).get();
  if (!snap.exists) {
    throw new functions.https.HttpsError("not-found", "Business account not found.");
  }
  const account = snap.data() || {};
  if (!isMember(account, context)) {
    throw new functions.https.HttpsError("permission-denied", "You do not have access to this Business account.");
  }
  return {id: snap.id, ...account};
}

async function creditBusinessRoth({businessId, amount, type, note, metadata = {}}) {
  const db = getFirestore();
  const walletRef = db.collection("business_wallets").doc(businessId);
  const txRef = metadata.transactionId ?
    walletRef.collection("transactions").doc(metadata.transactionId) :
    walletRef.collection("transactions").doc();
  const accountRef = db.collection("businessAccounts").doc(businessId);
  await db.runTransaction(async (transaction) => {
    const walletSnap = await transaction.get(walletRef);
    const existingTx = await transaction.get(txRef);
    if (existingTx.exists) return;
    const previous = money(walletSnap.data() && walletSnap.data().balance);
    const resulting = money(previous + amount);
    transaction.set(walletRef, {
      businessId,
      balance: resulting,
      availableBalance: money(resulting - Number(walletSnap.data() && walletSnap.data().reservedBalance || 0)),
      lifetimeReceived: FieldValue.increment(amount),
      status: walletSnap.data() && walletSnap.data().status || "active",
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    transaction.set(txRef, {
      transactionId: txRef.id,
      businessId,
      direction: "credit",
      amount,
      amountGBP: metadata.amountGBP == null ? amount : metadata.amountGBP,
      rothIssued: metadata.rothIssued == null ? amount : metadata.rothIssued,
      currency: metadata.currency || "GBP",
      source: metadata.source || "purchase",
      paymentIntentId: metadata.stripePaymentIntentId || null,
      type,
      note,
      createdAt: FieldValue.serverTimestamp(),
      previousBalance: previous,
      resultingBalance: resulting,
      paymentProvider: metadata.paymentProvider || "stripe",
      metadata,
    });
    transaction.set(accountRef, {
      businessRothBalance: resulting,
      rothBalance: resulting,
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
  });
}

async function debitBusinessRoth({businessId, amount, invoiceId, metadata = {}}) {
  const db = getFirestore();
  const walletRef = db.collection("business_wallets").doc(businessId);
  const txRef = walletRef.collection("transactions").doc(`invoice_roth_${invoiceId}_${metadata.paymentId || Date.now()}`);
  const accountRef = db.collection("businessAccounts").doc(businessId);
  return db.runTransaction(async (transaction) => {
    const existingTx = await transaction.get(txRef);
    if (existingTx.exists) return false;
    const walletSnap = await transaction.get(walletRef);
    const previous = money(walletSnap.data() && walletSnap.data().balance);
    const resulting = money(previous - amount);
    if (resulting < money(walletSnap.data() && walletSnap.data().reservedBalance || 0)) {
      throw new functions.https.HttpsError("failed-precondition", "Business Roth balance is too low.");
    }
    transaction.set(walletRef, {
      businessId,
      balance: resulting,
      availableBalance: money(resulting - Number(walletSnap.data() && walletSnap.data().reservedBalance || 0)),
      lifetimeSpent: FieldValue.increment(amount),
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    transaction.set(txRef, {
      transactionId: txRef.id,
      businessId,
      direction: "debit",
      amount,
      type: "invoice_payment",
      method: "roth",
      invoiceId,
      note: "Business invoice paid with Roth.",
      createdAt: FieldValue.serverTimestamp(),
      previousBalance: previous,
      resultingBalance: resulting,
      metadata,
    });
    transaction.set(accountRef, {
      businessRothBalance: resulting,
      rothBalance: resulting,
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    return true;
  });
}

async function markInvoicePaid({invoiceId, businessId, amount, method, stripeSessionId = null, stripePaymentIntentId = null, rothAmount = 0, paymentId = null}) {
  const db = getFirestore();
  const invoiceRef = db.collection("businessInvoices").doc(invoiceId);
  const paymentRef = db.collection("businessInvoicePayments").doc(paymentId || stripeSessionId || `roth_${invoiceId}`);
  await db.runTransaction(async (transaction) => {
    const invoiceSnap = await transaction.get(invoiceRef);
    if (!invoiceSnap.exists) return;
    const invoice = invoiceSnap.data() || {};
    if (invoice.businessId !== businessId) {
      throw new functions.https.HttpsError("permission-denied", "Invoice Business ownership does not match the payment.");
    }
    if (`${invoice.status || ""}` === "paid" || `${invoice.status || ""}` === "paid_manually") return;
    const total = money(invoice.total ?? invoice.subtotal ?? invoice.balanceDue ?? (amount + rothAmount));
    if (total <= 0) throw new functions.https.HttpsError("failed-precondition", "Business invoice has no payable total.");
    const previousPaid = money(invoice.amountPaid);
    const paymentTotal = money(amount + rothAmount);
    const nextPaid = money(Math.min(total, previousPaid + paymentTotal));
    const nextBalance = money(Math.max(0, total - nextPaid));
    const nextStatus = nextBalance <= 0 ? "paid" : "partially_paid";
    transaction.set(invoiceRef, {
      status: nextStatus,
      amountPaid: nextPaid,
      balanceDue: nextBalance,
      paymentMethod: method,
      stripeCheckoutSessionId: stripeSessionId,
      stripePaymentIntentId,
      ...(nextStatus === "paid" ? {paidAt: FieldValue.serverTimestamp()} : {}),
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    transaction.set(paymentRef, {
      paymentId: paymentRef.id,
      businessId,
      invoiceId,
      amount,
      rothAmount,
      method,
      status: "paid",
      stripeCheckoutSessionId: stripeSessionId,
      stripePaymentIntentId,
      paidAt: FieldValue.serverTimestamp(),
      createdAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    transaction.set(db.collection("businessAccounts").doc(businessId), {
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    transaction.set(db.collection("adminAuditLogs").doc(), {
      action: nextStatus === "paid" ? "business_invoice_paid" : "business_invoice_part_payment",
      actionType: nextStatus === "paid" ? "business_invoice_paid" : "business_invoice_part_payment",
      businessId,
      invoiceId,
      amount: paymentTotal,
      paymentMethod: method,
      previousStatus: invoice.status || null,
      newStatus: nextStatus,
      balanceDue: nextBalance,
      stripeCheckoutSessionId: stripeSessionId,
      createdAt: FieldValue.serverTimestamp(),
    });
  });
}

async function payBusinessInvoiceAtomically({
  db = getFirestore(),
  businessId,
  invoiceId,
  cardAmount = 0,
  rothAmount = 0,
  method,
  stripeSessionId = null,
  stripePaymentIntentId = null,
  paymentId = null,
  metadata = {},
}) {
  const paymentRef = db.collection("businessInvoicePayments")
      .doc(paymentId || stripeSessionId || `roth_${invoiceId}`);
  const invoiceRef = db.collection("businessInvoices").doc(invoiceId);
  const walletRef = db.collection("business_wallets").doc(businessId);
  const accountRef = db.collection("businessAccounts").doc(businessId);
  const walletTxRef = walletRef.collection("transactions")
      .doc(`invoice_roth_${invoiceId}_${paymentRef.id}`);
  return db.runTransaction(async (transaction) => {
    const reads = [
      transaction.get(paymentRef),
      transaction.get(invoiceRef),
    ];
    if (money(rothAmount) > 0) {
      reads.push(transaction.get(walletRef));
      reads.push(transaction.get(walletTxRef));
    }
    const [existingPaymentSnap, invoiceSnap, walletSnap, existingWalletTxSnap] =
      await Promise.all(reads);
    if (existingPaymentSnap.exists &&
        `${existingPaymentSnap.data().status || ""}` === "paid") {
      return {
        paid: true,
        duplicate: true,
        paymentId: paymentRef.id,
        invoiceId,
      };
    }
    if (!invoiceSnap.exists) {
      throw new functions.https.HttpsError("not-found", "Business invoice not found.");
    }
    const invoice = invoiceSnap.data() || {};
    if (invoice.businessId !== businessId) {
      throw new functions.https.HttpsError("permission-denied", "Invoice Business ownership does not match the payment.");
    }
    if (`${invoice.status || ""}` === "paid" ||
        `${invoice.status || ""}` === "paid_manually") {
      transaction.set(paymentRef, {
        paymentId: paymentRef.id,
        businessId,
        invoiceId,
        amount: money(cardAmount),
        rothAmount: money(rothAmount),
        method,
        status: "paid",
        duplicateOfPaidInvoice: true,
        stripeCheckoutSessionId: stripeSessionId,
        stripePaymentIntentId,
        paidAt: FieldValue.serverTimestamp(),
        createdAt: FieldValue.serverTimestamp(),
      }, {merge: true});
      return {
        paid: true,
        duplicate: true,
        paymentId: paymentRef.id,
        invoiceId,
      };
    }
    if (invoice.activeCheckoutReservationId) throw new functions.https.HttpsError("failed-precondition", "An active invoice checkout must settle through its reservation.");
    const normalizedCardAmount = money(cardAmount);
    const normalizedRothAmount = money(rothAmount);
    const total = money(invoice.total ?? invoice.subtotal ?? invoice.balanceDue ??
      (normalizedCardAmount + normalizedRothAmount));
    if (total <= 0) throw new functions.https.HttpsError("failed-precondition", "Business invoice has no payable total.");
    const previousPaid = money(invoice.amountPaid);
    const paymentTotal = money(normalizedCardAmount + normalizedRothAmount);
    const nextPaid = money(Math.min(total, previousPaid + paymentTotal));
    const nextBalance = money(Math.max(0, total - nextPaid));
    const nextStatus = nextBalance <= 0 ? "paid" : "partially_paid";
    let previousWalletBalance = null;
    let resultingWalletBalance = null;
    if (normalizedRothAmount > 0) {
      if (existingWalletTxSnap && existingWalletTxSnap.exists) {
        throw new functions.https.HttpsError(
            "already-exists",
            "This Business Roth payment is already being processed.",
        );
      }
      const wallet = walletSnap && walletSnap.exists ? walletSnap.data() || {} : {};
      previousWalletBalance = money(wallet.balance ?? wallet.availableBalance);
      resultingWalletBalance = money(previousWalletBalance - normalizedRothAmount);
      if (resultingWalletBalance < money(wallet.reservedBalance || 0)) {
        throw new functions.https.HttpsError("failed-precondition", "Business Roth balance is too low.");
      }
      transaction.set(walletRef, {
        businessId,
        balance: resultingWalletBalance,
        availableBalance: money(resultingWalletBalance - Number(wallet.reservedBalance || 0)),
        lifetimeSpent: FieldValue.increment(normalizedRothAmount),
        updatedAt: FieldValue.serverTimestamp(),
      }, {merge: true});
      transaction.set(walletTxRef, {
        transactionId: walletTxRef.id,
        businessId,
        direction: "debit",
        amount: normalizedRothAmount,
        type: "invoice_payment",
        method: "roth",
        invoiceId,
        paymentId: paymentRef.id,
        note: "Business invoice paid with Roth.",
        createdAt: FieldValue.serverTimestamp(),
        previousBalance: previousWalletBalance,
        resultingBalance: resultingWalletBalance,
        metadata,
      }, {merge: false});
    }
    transaction.set(invoiceRef, {
      status: nextStatus,
      amountPaid: nextPaid,
      balanceDue: nextBalance,
      paymentMethod: method,
      stripeCheckoutSessionId: stripeSessionId,
      stripePaymentIntentId,
      ...(nextStatus === "paid" ? {paidAt: FieldValue.serverTimestamp()} : {}),
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    transaction.set(paymentRef, {
      paymentId: paymentRef.id,
      businessId,
      invoiceId,
      amount: normalizedCardAmount,
      rothAmount: normalizedRothAmount,
      method,
      status: "paid",
      stripeCheckoutSessionId: stripeSessionId,
      stripePaymentIntentId,
      paidAt: FieldValue.serverTimestamp(),
      createdAt: FieldValue.serverTimestamp(),
      metadata,
    }, {merge: true});
    transaction.set(accountRef, {
      ...(normalizedRothAmount > 0 ? {
        businessRothBalance: resultingWalletBalance,
        rothBalance: resultingWalletBalance,
      } : {}),
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    transaction.set(db.collection("adminAuditLogs").doc(), {
      action: nextStatus === "paid" ? "business_invoice_paid" : "business_invoice_part_payment",
      actionType: nextStatus === "paid" ? "business_invoice_paid" : "business_invoice_part_payment",
      businessId,
      invoiceId,
      amount: paymentTotal,
      paymentMethod: method,
      previousStatus: invoice.status || null,
      newStatus: nextStatus,
      balanceDue: nextBalance,
      stripeCheckoutSessionId: stripeSessionId,
      createdAt: FieldValue.serverTimestamp(),
    });
    return {
      paid: true,
      duplicate: false,
      paymentId: paymentRef.id,
      invoiceId,
      status: nextStatus,
      balanceDue: nextBalance,
      rothBalance: resultingWalletBalance,
    };
  });
}

exports.adminCreateBusinessInvoice = adminCallable(async (payload, context) => {
  const adminUid = await requireAdmin(context, "Your Admin role cannot create Business invoices.");
  if (!hasPermission(tokenRoles(context.auth.token || {}), "business.manage")) {
    throw new functions.https.HttpsError("permission-denied", "Business administration access is required.");
  }
  const data = payload || {};
  const db = getFirestore();
  const businessId = text(data.businessId, 120);
  const total = money(data.total ?? data.amount ?? data.balanceDue);
  const reason = text(data.reason, 500);
  if (!businessId || total <= 0) {
    throw new functions.https.HttpsError("invalid-argument", "Choose a Business account and invoice amount.");
  }
  if (!reason) {
    throw new functions.https.HttpsError("invalid-argument", "Add a reason before creating the invoice.");
  }
  const businessRef = db.collection("businessAccounts").doc(businessId);
  const businessSnap = await businessRef.get();
  if (!businessSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Business account not found.");
  }
  const business = businessSnap.data() || {};
  const invoiceRef = db.collection("businessInvoices").doc();
  const invoiceNumber = text(data.invoiceNumber, 80) || invoiceNumberFor(invoiceRef);
  const lineItems = normaliseLineItems(data.lineItems, data.description, total);
  const subtotal = money(lineItems.reduce((sum, item) => sum + item.amount, 0));
  const invoiceTotal = money(total || subtotal);
  if (Math.round(subtotal * 100) !== Math.round(invoiceTotal * 100)) {
    throw new functions.https.HttpsError("invalid-argument", "Invoice line items must add up to the invoice total.");
  }
  const now = FieldValue.serverTimestamp();
  const dueDate = text(data.dueDate, 40) || null;
  const invoice = {
    invoiceId: invoiceRef.id,
    ...businessInvoiceIdentity(),
    invoiceNumber,
    businessId,
    businessName: business.businessName || business.companyName || "Business",
    billingEmail: business.billingEmail || business.contactEmail || business.ownerEmail || null,
    description: text(data.description, 500),
    lineItems,
    subtotal: invoiceTotal,
    total: invoiceTotal,
    amountPaid: 0,
    balanceDue: invoiceTotal,
    currency: "GBP",
    status: "open",
    invoiceStatus: "open",
    paymentStatus: "unpaid",
    source: "circum_operations",
    createdByAdminId: adminUid,
    createdByAdminEmail: text(context.auth.token && context.auth.token.email, 160),
    createdReason: reason,
    deliveryIds: Array.isArray(data.deliveryIds) ? data.deliveryIds.map((item) => text(item, 120)).filter(Boolean).slice(0, 50) : [],
    dueDate,
    createdAt: now,
    updatedAt: now,
  };
  await db.runTransaction(async (transaction) => {
    transaction.set(invoiceRef, invoice);
    transaction.set(businessRef, {
      outstandingInvoiceAmount: FieldValue.increment(invoiceTotal),
      updatedAt: now,
    }, {merge: true});
    const auditPayload = {
      action: "business_invoice_created",
      actionType: "business_invoice_created",
      actorId: adminUid,
      actorEmail: text(context.auth.token && context.auth.token.email, 160),
      businessId,
      invoiceId: invoiceRef.id,
      invoiceNumber,
      amount: invoiceTotal,
      reason,
      createdAt: now,
    };
    transaction.set(db.collection("businessAuditLogs").doc(), auditPayload);
    transaction.set(db.collection("adminAuditLogs").doc(), {
      ...auditPayload,
      recordType: "businessInvoices",
      recordId: invoiceRef.id,
    });
  });
  return {
    invoiceId: invoiceRef.id,
    ...businessInvoiceIdentity(),
    invoiceNumber,
    businessId,
    total: invoiceTotal,
    balanceDue: invoiceTotal,
    status: "open",
  };
});

exports.createBusinessRothCheckout = (stripe) => functions
  .runWith({enforceAppCheck: true, secrets: ["STRIPE_SECRET_KEY"]})
  .https.onCall(async (data, context) => {
  const businessId = `${data.businessId || ""}`.trim();
  const amountDecision = businessRothAmountDecision(data.amount);
  const amount = amountDecision.amount;
  const idempotencyKey = text(data.idempotencyKey, 160);
  if (!businessId || amountDecision.reason === "invalid_amount") {
    throw new functions.https.HttpsError("invalid-argument", "Choose a valid Business account and Roth amount.");
  }
  if (amountDecision.reason === "review_required") {
    throw new functions.https.HttpsError(
        "failed-precondition",
        "Business Roth purchases above £1,000,000 require Circum review.",
    );
  }
  if (!idempotencyKey || idempotencyKey.length < 12) {
    throw new functions.https.HttpsError("invalid-argument", "A valid checkout request is required.");
  }
  const account = await requireBusinessMember(businessId, context);
  const db = getFirestore();
  const reservation = await reserveBusinessRothCheckout({
    db,
    uid: context.auth.uid,
    businessId,
    amount,
    idempotencyKey,
  });
  const {purchaseId, intentId} = reservation;
  const purchaseRef = db.collection("businessRothPurchases").doc(purchaseId);
  const existing = await purchaseRef.get();
  if (existing.exists) {
    const record = existing.data() || {};
    if (money(record.amountGbp) !== amount || record.businessId !== businessId || record.createdByUserId !== context.auth.uid) {
      throw new functions.https.HttpsError("already-exists", "This checkout request was already used.");
    }
    if (record.checkoutUrl && record.stripeSessionId) {
      return {
        checkoutUrl: record.checkoutUrl,
        sessionId: record.stripeSessionId,
        purchaseId: purchaseRef.id,
        idempotent: true,
      };
    }
  }
  const baseUrl = `${data.returnUrl || "https://circumuk.com/?app=business&section=invoicing"}`;
  const separator = baseUrl.includes("?") ? "&" : "?";
  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    payment_method_types: ["card"],
    client_reference_id: businessId,
    line_items: [{
      quantity: 1,
      price_data: {
        currency: "gbp",
        unit_amount: Math.round(amount * 100),
        product_data: {
          name: "Circum Business Roth",
          description: "Internal Circum credit. Roth is not withdrawable cash.",
        },
      },
    }],
    success_url: `${baseUrl}${separator}roth_purchase=success&purchaseId=${purchaseRef.id}&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${baseUrl}${separator}roth_purchase=cancelled&purchaseId=${purchaseRef.id}`,
    metadata: {
      type: "business_roth_purchase",
      businessId,
      purchaseRequestId: purchaseRef.id,
      checkoutIntentId: intentId,
      amountGbp: `${amount}`,
      createdByUserId: context.auth.uid,
    },
  }, {idempotencyKey: `business_roth:${purchaseId}`});
  await purchaseRef.set({
    purchaseId: purchaseRef.id,
    businessId,
    businessName: account.businessName || "Business",
    amountGbp: amount,
    amountRoth: amount,
    rothAmount: amount,
    paymentMethod: "card",
    paymentProvider: "stripe",
    stripeSessionId: session.id,
    checkoutUrl: session.url,
    idempotencyKey,
    status: "pending_verification",
    createdAt: FieldValue.serverTimestamp(),
    paidAt: null,
    creditedAt: null,
    createdByUserId: context.auth.uid,
    checkoutIntentId: intentId,
    updatedAt: FieldValue.serverTimestamp(),
  });
  await db.collection("businessRothCheckoutIntents").doc(intentId).set({
    status: "pending_verification",
    purchaseId: purchaseRef.id,
    stripeSessionId: session.id,
    checkoutUrl: session.url,
    activeUntilMs: Number(session.expires_at || 0) > 0 ? Number(session.expires_at) * 1000 : Date.now() + BUSINESS_ROTH_CHECKOUT_TTL_MS,
    updatedAt: FieldValue.serverTimestamp(),
  }, {merge: true});
  await db.collection("businessAccounts").doc(businessId).set({
    updatedAt: FieldValue.serverTimestamp(),
  }, {merge: true});
  return {checkoutUrl: session.url, sessionId: session.id, purchaseId: purchaseRef.id};
});

exports.listBusinessRothTransactions = functions
  .runWith({enforceAppCheck: true})
  .https.onCall(async (data, context) => {
    const businessId = text(data && data.businessId, 160);
    if (!businessId) {
      throw new functions.https.HttpsError("invalid-argument", "Choose a valid Business account.");
    }
    const db = getFirestore();
    await requireBusinessMember(businessId, context, db);
    const snapshot = await db.collection("business_wallets").doc(businessId)
      .collection("transactions").orderBy("createdAt", "desc").limit(20).get();
    return {
      transactions: snapshot.docs.map((doc) => ({id: doc.id, ...doc.data()})),
    };
  });

async function createBusinessInvoiceCheckoutHandler(stripe, data, context, dependencies = {}) {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Sign in to pay a Business invoice.");
  }
  const invoiceId = text(data && data.invoiceId, 160);
  if (!invoiceId) throw new functions.https.HttpsError("invalid-argument", "Choose a valid Business invoice.");
  const db = dependencies.db || getFirestore();
  const snap = await db.collection("businessInvoices").doc(invoiceId).get();
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "Business invoice not found.");
  const businessId = snap.data().businessId;
  if (data.businessId && data.businessId !== businessId) throw new functions.https.HttpsError("permission-denied", "This invoice does not belong to this Business account.");
  await requireBusinessMember(businessId, context, db);
  checkoutReservations.remaining(snap.data());
  return checkoutReservations.checkout({db, stripe, invoiceId, businessId, uid: context.auth.uid, data});
}
exports.createBusinessInvoiceCheckout = (stripe) => functions.runWith({secrets: ["STRIPE_SECRET_KEY"]}).https.onCall((data, context) => createBusinessInvoiceCheckoutHandler(stripe, data, context));

async function cancelBusinessInvoiceCheckoutHandler(stripe, data, context, dependencies = {}) {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Sign in to manage a Business invoice checkout.");
  }
  const id = text(data && (data.checkoutReservationId || data.paymentId), 160);
  if (!id) throw new functions.https.HttpsError("invalid-argument", "Choose a checkout reservation.");
  const db = dependencies.db || getFirestore();
  const snap = await db.collection("businessCheckoutReservations").doc(id).get();
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "Checkout reservation not found.");
  await requireBusinessMember(snap.data().businessId, context, db);
  if (["cancelled", "expired", "failed"].includes(snap.data().status)) return {cancelled: true, idempotent: true};
  return checkoutReservations.terminate({db, stripe, reservation: snap.data()});
}
exports.cancelBusinessInvoiceCheckout = (stripe) => functions.runWith({secrets: ["STRIPE_SECRET_KEY"]}).https.onCall((data, context) => cancelBusinessInvoiceCheckoutHandler(stripe, data, context));

exports.handleBusinessCheckoutSession = async (sessionData, eventId = null) => {
  const metadata = sessionData.metadata || {};
  if (metadata.type === "business_invoice_payment" && metadata.checkoutReservationId) {
    const settled = await checkoutReservations.settle({db: getFirestore(), session: sessionData, id: metadata.checkoutReservationId});
    if (metadata.businessGiftOrderId) {
      const businessGifts = require("./business-gifts");
      const gift = await businessGifts.finalizePaidBusinessGiftOrder({
        db: getFirestore(),
        orderId: metadata.businessGiftOrderId,
        payment: settled,
      });
      return {...settled, businessGift: gift};
    }
    return settled;
  }
  if (metadata.type === "business_roth_purchase") {
    const businessId = metadata.businessId;
    const purchaseId = metadata.purchaseRequestId;
    if (!businessId || !purchaseId) {
      throw new Error("Business Roth purchase owner could not be verified.");
    }
    let verifiedPurchase;
    try {
      verifiedPurchase = verifiedStripeRothPurchase(sessionData, {ownerId: businessId});
    } catch (error) {
      await getFirestore().collection("businessRothPurchases").doc(purchaseId).set({
        status: "failed",
        failureCode: "payment_not_verified",
        failureMessage: error && error.message ? error.message : "Business Roth payment could not be verified.",
        stripePaymentIntentId: sessionData.payment_intent || null,
        stripeSessionId: sessionData.id || null,
        updatedAt: FieldValue.serverTimestamp(),
      }, {merge: true});
      if (metadata.createdByUserId) {
        try {
          await communicationEngine.emitNotification({
            recipientId: metadata.createdByUserId,
            recipientRole: "sender",
            type: "business_roth_purchase_failed",
            title: "Business Roth purchase needs attention",
            body: "We could not add Roth from this payment. No Business Roth has been credited.",
            data: {
              correlationId: `business_roth_purchase_${sessionData.id || eventId || "unknown"}`,
              businessId,
              purchaseId,
              stripeEventId: eventId || "",
              stripeCheckoutSessionId: sessionData.id || "",
              paymentIntentId: sessionData.payment_intent || "",
              failureCode: "payment_not_verified",
            },
          });
        } catch (notificationError) {
          console.error("Business Roth purchase failure notification failed", {
            businessId,
            purchaseId,
            error: notificationError && notificationError.message ? notificationError.message : notificationError,
          });
        }
      }
      throw error;
    }
    const amount = verifiedPurchase.rothIssued;
    const purchaseRef = getFirestore().collection("businessRothPurchases").doc(purchaseId);
    const snap = await purchaseRef.get();
    const purchaseRecord = snap.exists ? snap.data() || {} : {};
    if (purchaseRecord.status === "paid" || purchaseRecord.creditedAt) return;
    await creditBusinessRoth({
      businessId,
      amount,
      type: "roth_purchase",
      note: "Business Roth card purchase verified by Stripe.",
      metadata: {
        transactionId: `business_roth_purchase_${sessionData.id}`,
        paymentProvider: "stripe",
        stripeEventId: eventId,
        stripeCheckoutSessionId: sessionData.id,
        stripePaymentIntentId: sessionData.payment_intent || null,
        amountGBP: verifiedPurchase.amountGBP,
        rothIssued: verifiedPurchase.rothIssued,
        currency: verifiedPurchase.currency,
        source: "purchase",
        purchaseId,
      },
    });
    await purchaseRef.set({
      status: "paid",
      paidAt: FieldValue.serverTimestamp(),
      creditedAt: FieldValue.serverTimestamp(),
      stripePaymentIntentId: sessionData.payment_intent || null,
      stripeSessionId: sessionData.id,
      amountGBP: verifiedPurchase.amountGBP,
      amountRoth: verifiedPurchase.rothIssued,
      rothAmount: verifiedPurchase.rothIssued,
      currency: verifiedPurchase.currency,
    }, {merge: true});
    if (metadata.checkoutIntentId) {
      await getFirestore().collection("businessRothCheckoutIntents").doc(metadata.checkoutIntentId).set({
        status: "completed",
        purchaseId,
        stripeSessionId: sessionData.id,
        completedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      }, {merge: true});
    }
    if (metadata.createdByUserId) {
      try {
        await communicationEngine.emitNotification({
          recipientId: metadata.createdByUserId,
          recipientRole: "sender",
          type: "business_roth_purchase_completed",
          title: "Business Roth added",
          body: `${amount} Roth has been added to your Business balance.`,
          data: {
            correlationId: `business_roth_purchase_${sessionData.id}`,
            businessId,
            purchaseId,
            paymentIntentId: sessionData.payment_intent || "",
            amountGBP: `${verifiedPurchase.amountGBP}`,
            rothIssued: `${verifiedPurchase.rothIssued}`,
          },
        });
      } catch (error) {
        console.error("Business Roth purchase notification failed", {
          businessId,
          purchaseId,
          error: error && error.message ? error.message : error,
        });
      }
    }
  }
  if (metadata.type === "business_invoice_payment") {
    const businessId = metadata.businessId;
    const invoiceId = metadata.invoiceId;
    const paymentId = metadata.paymentId || sessionData.id;
    const paymentSnap = await getFirestore().collection("businessInvoicePayments").doc(paymentId).get();
    if (!paymentSnap.exists) {
      throw new Error("Business invoice payment record is missing.");
    }
    const payment = paymentSnap.data() || {};
    if (payment.businessId !== businessId || payment.invoiceId !== invoiceId ||
        (payment.checkoutSessionId || payment.stripeSessionId) !== sessionData.id) {
      throw new Error("Business payment does not match its persisted checkout.");
    }
    if (payment.status === "paid") return;
    const rothAmount = money(payment.rothAmount);
    const verifiedPayment = verifiedStripePaidGbpSession(sessionData, {
      ownerId: businessId,
      expectedAmountGBP: payment.cardAmount,
    });
    const cardAmount = verifiedPayment.amountGBP;
    const requestedMethod = `${payment.requestedPaymentMethod || metadata.requestedPaymentMethod || "card"}`;
    await payBusinessInvoiceAtomically({
      invoiceId,
      businessId,
      cardAmount,
      rothAmount,
      method: rothAmount > 0 ? `roth_${requestedMethod}` : requestedMethod,
      stripeSessionId: sessionData.id,
      stripePaymentIntentId: sessionData.payment_intent || null,
      paymentId,
      metadata: {
        source: "business_invoice_stripe_finalizer",
        stripeEventId: eventId,
        stripeCheckoutSessionId: sessionData.id,
        stripePaymentIntentId: sessionData.payment_intent || null,
      },
    });
    if (metadata.businessGiftOrderId) {
      const businessGifts = require("./business-gifts");
      return businessGifts.finalizePaidBusinessGiftOrder({
        db: getFirestore(),
        orderId: metadata.businessGiftOrderId,
        payment: {paymentId, paymentMethod: rothAmount > 0 ? "roth" : requestedMethod},
      });
    }
  }
};

const BUSINESS_PAYMENT_INTENT_EVENTS = new Set([
  "payment_intent.succeeded",
  "payment_intent.processing",
  "payment_intent.payment_failed",
  "payment_intent.canceled",
]);

function businessPaymentCommunicationState(eventType) {
  if (eventType === "payment_intent.payment_failed" || eventType === "payment_intent.canceled") return "failed";
  if (eventType === "payment_intent.processing") return "unconfirmed";
  if (eventType === "payment_intent.succeeded") return "succeeded";
  return null;
}

async function recordBusinessPaymentOutcome({db, reservationId, intent, eventId, eventType, state}) {
  const reservationRef = db.collection("businessCheckoutReservations").doc(reservationId);
  const paymentRef = db.collection("businessInvoicePayments").doc(reservationId);
  return db.runTransaction(async (transaction) => {
    const [reservationSnap, paymentSnap] = await Promise.all([
      transaction.get(reservationRef),
      transaction.get(paymentRef),
    ]);
    if (!reservationSnap.exists || !paymentSnap.exists) return {handled: true, skipped: true, reason: "payment_record_missing"};
    const reservation = reservationSnap.data() || {};
    const payment = paymentSnap.data() || {};
    const invoiceRef = db.collection("businessInvoices").doc(reservation.invoiceId);
    const invoiceSnap = await transaction.get(invoiceRef);
    if (!invoiceSnap.exists) return {handled: true, skipped: true, reason: "invoice_missing"};
    const invoice = invoiceSnap.data() || {};
    const metadata = intent && intent.metadata || {};
    if (metadata.checkoutReservationId !== reservationId ||
        metadata.businessId !== reservation.businessId ||
        metadata.invoiceId !== reservation.invoiceId ||
        payment.businessId !== reservation.businessId ||
        payment.invoiceId !== reservation.invoiceId) {
      throw new Error("Business payment provider metadata does not match its persisted checkout.");
    }
    const providerIntentId = text(intent && intent.id, 160) || text(payment.providerPaymentIntentId, 160);
    const key = `${reservationId}:${providerIntentId || eventType}:${state}`;
    const balanceDue = invoiceBalanceDue(invoice);
    const paidInvoice = ["paid", "paid_manually"].includes(text(invoice.status).toLowerCase()) || Number.isFinite(balanceDue) && balanceDue <= 0;
    const priorIntentStatus = text(payment.paymentIntentStatus, 80).toLowerCase();
    if (paidInvoice || (priorIntentStatus === "succeeded" && state !== "succeeded")) {
      transaction.set(paymentRef, {
        paymentIntentStatus: state === "succeeded" ? "succeeded" : priorIntentStatus || "superseded",
        paymentOutcome: "superseded_success",
        paymentOutcomeEventId: eventId || null,
        updatedAt: FieldValue.serverTimestamp(),
      }, {merge: true});
      return {handled: true, skipped: true, reason: "authoritative_success_supersedes_failure"};
    }
    const providerStatus = text(intent && intent.status, 80).toLowerCase() || eventType.replace(/^payment_intent\./, "");
    transaction.set(paymentRef, {
      paymentIntentStatus: providerStatus,
      paymentOutcome: state,
      paymentOutcomeEventId: eventId || null,
      paymentCommunicationState: state,
      paymentCommunicationKey: key,
      paymentCommunicationEventId: eventId || null,
      providerPaymentIntentId: providerIntentId || null,
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    transaction.set(invoiceRef, {
      paymentCommunicationState: state,
      paymentCommunicationKey: key,
      paymentCommunicationPaymentId: reservationId,
      paymentCommunicationProviderIntentId: providerIntentId || null,
      paymentCommunicationEventId: eventId || null,
      paymentCommunicationUpdatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    return {
      handled: true,
      state,
      paymentId: reservationId,
      communicationKey: key,
      communicationPublication: state === "succeeded" ? "none" : "downstream_eventarc",
    };
  });
}

async function handleBusinessPaymentIntent({db = getFirestore(), intent, eventId, eventType}) {
  if (!BUSINESS_PAYMENT_INTENT_EVENTS.has(eventType)) return {handled: false};
  const metadata = intent && intent.metadata || {};
  if (metadata.type !== "business_invoice_payment" || !metadata.checkoutReservationId) return {handled: false};
  const state = businessPaymentCommunicationState(eventType);
  if (!state) return {handled: false};
  return recordBusinessPaymentOutcome({db, reservationId: text(metadata.checkoutReservationId, 160), intent, eventId, eventType, state});
}

async function handleBusinessCheckoutExpired({db = getFirestore(), stripe, session, eventId}) {
  const metadata = session && session.metadata || {};
  if (metadata.type !== "business_invoice_payment" || !metadata.checkoutReservationId) return {handled: false};
  const id = text(metadata.checkoutReservationId, 160);
  const reservationSnap = await db.collection("businessCheckoutReservations").doc(id).get();
  if (!reservationSnap.exists) return {handled: true, skipped: true, reason: "checkout_record_missing"};
  if (session.payment_status === "paid") return {handled: true, ...(await checkoutReservations.settle({db, session, id}))};
  if (session.status !== "expired") return {handled: true, skipped: true, reason: "provider_state_not_final"};
  const released = await checkoutReservations.release({db, id, status: "expired", providerSession: session});
  const outcome = await recordBusinessPaymentOutcome({
    db,
    reservationId: id,
    intent: {
      id: session.payment_intent || session.id,
      status: "expired",
      metadata,
    },
    eventId,
    eventType: "checkout.session.expired",
    state: "unconfirmed",
  });
  return {handled: true, released: released.status, ...outcome};
}

exports._private = {
  BUSINESS_ROTH_SELF_SERVE_CAP_GBP,
  businessRothAmountDecision,
  businessRothCheckoutIdentity,
  reserveBusinessRothCheckout,
  creditBusinessRoth,
  debitBusinessRoth,
  markInvoicePaid,
  payBusinessInvoiceAtomically,
  businessPaymentCommunicationState,
  invoiceBalanceDue,
  recordBusinessPaymentOutcome,
};

exports.handleBusinessPaymentIntent = handleBusinessPaymentIntent;
exports.handleBusinessCheckoutExpired = handleBusinessCheckoutExpired;

async function reconcileBusinessInvoiceCheckoutsCore(stripe) {
  return checkoutReservations.reconcileExpired({db: getFirestore(), stripe});
}

exports.reconcileBusinessInvoiceCheckouts = (stripe) => functions.runWith({secrets: ["STRIPE_SECRET_KEY"]}).pubsub.schedule("every 5 minutes").onRun(() =>
  reconcileBusinessInvoiceCheckoutsCore(stripe));

exports.reconcileBusinessInvoiceCheckoutsCore = reconcileBusinessInvoiceCheckoutsCore;

exports._qaHandlers = {createBusinessInvoiceCheckoutHandler, cancelBusinessInvoiceCheckoutHandler};
