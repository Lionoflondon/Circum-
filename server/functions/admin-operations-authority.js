/* eslint-disable max-len, require-jsdoc */
const crypto = require("node:crypto");
const functions = require("firebase-functions/v1");
const {getFirestore, FieldValue, FieldPath, Timestamp} = require("firebase-admin/firestore");
const {
  normalizeRole,
  tokenRoles: canonicalTokenRoles,
  permissionsForRoles,
  hasPermission,
  adminCallable,
} = require("./admin-permissions");

const ADMIN_DATASETS = Object.freeze({
  deliveryRequests: "deliveries.read", users: "users.read",
  riderProfiles: "riders.read", adminUsers: "*", payments: "finance.read",
  payoutRequests: "payouts.read", riderEarnings: "payouts.read",
  riderWalletTransactions: "finance.read", wallets: "finance.read",
  walletTransactions: "finance.read", business_wallets: "finance.read",
  businessInvoices: "finance.read", businessRothPurchases: "finance.read",
  driverRatings: "ratings.read", deliveryTips: "finance.read",
  supportTickets: "support.read", healthPlusPayments: "finance.read",
  prescriptionPickups: "health.read", healthPlusProfiles: "health.read",
  recurringPickupSchedules: "health.read", healthPlusCustodyArchive: "health.read",
  businessAccounts: "business.read", businessGiftOrders: "business.read", giftOrders: "gift.read",
  giftRecurringSeries: "gift.read",
  giftRequests: "gift.read", giftBrands: "gift.read",
  giftCampaignParticipants: "gift.read", giftCampaignMatches: "gift.read",
  adminAuditLogs: "audit.read", chats: "support.read",
  riderApplications: "riders.read", riderDocuments: "riders.read",
  riderOnboardingEvents: "riders.read", driverPerformanceMetrics: "riders.read",
  websiteVisitors: "analytics.read", irisCanonicalObjects: "deliveries.read",
  irisLearningCases: "deliveries.read", iris_learning_review_candidates: "deliveries.read",
  irisReferrals: "deliveries.read",
  irisLearningOutliers: "deliveries.read", irisPolicies: "deliveries.read",
  irisEvidence: "deliveries.read", irisReferenceImages: "deliveries.read",
  platformConfig: "*", platformStatus: "dashboard.read", platformNotices: "dashboard.read",
  platformVersions: "dashboard.read", notifications: "support.read",
  messageReports: "support.read", adminNotes: "support.read",
  senderTrustEvents: "risk.read", recognitionAwards: "riders.read",
  recognitionAuditLogs: "audit.read", recognitionCounters: "riders.read",
  rateLimits: "risk.read", senderBookingDrafts: "deliveries.read",
  riderPresence: "riders.read",
});

function clean(value) {
  return `${value || ""}`.trim();
}

function lower(value) {
  return clean(value).toLowerCase();
}

function requireReason(data = {}, actionLabel = "Admin action") {
  const reason = clean(data.reason || data.note);
  if (!reason) {
    throw new functions.https.HttpsError("invalid-argument", `${actionLabel}: reason is required.`);
  }
  return reason;
}

function tokenRoles(token = {}) {
  return new Set(canonicalTokenRoles(token));
}

function activeRolesFromRecord(record = {}) {
  if (!record || lower(record.status || "active") === "inactive") return [];
  const roles = [
    record.role,
    record.adminRole,
    ...(Array.isArray(record.roles) ? record.roles : []),
  ].map(normalizeRole).filter(Boolean);
  return roles.length ? roles : [];
}

async function resolveActor(context, {allowMissingRole = false, db = getFirestore()} = {}) {
  if (!context || !context.auth || !context.auth.uid) {
    throw new functions.https.HttpsError("unauthenticated", "Sign in first.");
  }
  const uid = context.auth.uid;
  const email = lower(context.auth.token && context.auth.token.email);
  const uidDoc = await db.collection("adminUsers").doc(uid).get();
  const emailDoc = email ? await db.collection("adminUsers").doc(email).get() : null;
  const docRecords = [
    uidDoc.exists ? uidDoc.data() : null,
    emailDoc && emailDoc.exists ? emailDoc.data() : null,
  ].filter(Boolean);
  const roles = new Set([
    ...tokenRoles(context.auth.token || {}),
    ...docRecords.flatMap(activeRolesFromRecord),
  ]);
  if (!roles.size && !allowMissingRole) {
    throw new functions.https.HttpsError("permission-denied", "Administrator access is required.");
  }
  return {
    uid,
    email,
    roles: [...roles],
    permissions: permissionsForRoles([...roles]),
    canManageAdmins: hasPermission([...roles], "*"),
    label: email || uid,
  };
}

async function resolveAdminAccess(data, context, {db = getFirestore()} = {}) {
  void data;
  const actor = await resolveActor(context, {allowMissingRole: true, db});
  if (!actor.roles.length) {
    return {roles: [], permissions: [], accessGranted: false};
  }
  const patch = {lastLoginAt: FieldValue.serverTimestamp()};
  await Promise.all([
    db.collection("adminUsers").doc(actor.uid).set(patch, {merge: true}),
    actor.email ? db.collection("adminUsers").doc(actor.email).set(patch, {merge: true}) : null,
  ].filter(Boolean));
  return {roles: actor.roles, permissions: actor.permissions, accessGranted: true};
}

function requireManageAdmins(actor) {
  if (!actor.canManageAdmins) {
    throw new functions.https.HttpsError("permission-denied", "Admin user management access is required.");
  }
}

function requireOperations(actor, message = "Operations Admin access is required.") {
  if (!hasPermission(actor.roles, "deliveries.manage")) throw new functions.https.HttpsError("permission-denied", message);
}

function requireSupport(actor, message = "Support Admin access is required.") {
  if (!hasPermission(actor.roles, "support.manage")) throw new functions.https.HttpsError("permission-denied", message);
}

function requireFinance(actor, message = "Finance Admin access is required.") {
  if (!hasPermission(actor.roles, "finance.manage")) throw new functions.https.HttpsError("permission-denied", message);
}

function auditPayload(actor, data, before, after) {
  return {
    adminUserId: actor.uid,
    actorId: actor.uid,
    actorEmail: actor.email || null,
    actionType: clean(data.actionType || data.action),
    recordType: clean(data.recordType || data.collection),
    recordId: clean(data.recordId || data.targetId),
    oldValue: before || {},
    newValue: after || {},
    reason: clean(data.reason),
    source: "circum_admin_authority",
    createdAt: FieldValue.serverTimestamp(),
  };
}

async function writeAudit(db, actor, data, before, after) {
  const ref = await db.collection("adminAuditLogs").add(auditPayload(actor, data, before, after));
  return ref.id;
}

function operationStatusPatch(status, actor, reason) {
  const timestamp = FieldValue.serverTimestamp();
  return {
    adminOperationStatus: status,
    adminOperationReason: reason,
    adminOperationUpdatedBy: actor.label,
    adminOperationUpdatedAt: timestamp,
    ...(status === "paused" ? {adminPaused: true} : {}),
    ...(status === "resumed" ? {adminPaused: false} : {}),
    ...(status === "escalated" ? {escalationStatus: "open"} : {}),
    ...(status === "waiting_review" ? {waitingReviewStatus: "open"} : {}),
    ...(status === "no_show_review" ? {noShowReviewStatus: "open"} : {}),
    ...(status === "vanguard_custody_flagged" ? {vanguardCustodyReviewStatus: "concern_flagged"} : {}),
    ...(status === "vanguard_custody_escalated" ? {vanguardCustodyReviewStatus: "escalated"} : {}),
    ...(status === "vanguard_evidence_requested" ? {vanguardCustodyEvidenceStatus: "requested"} : {}),
    ...(status === "vanguard_custody_reopened" ? {vanguardCustodyReviewStatus: "open"} : {}),
    ...(status === "vanguard_custody_closed" ? {vanguardCustodyReviewStatus: "closed"} : {}),
    ...(status === "vanguard_reviewer_assigned" ? {vanguardCustodyReviewerStatus: "assigned"} : {}),
    ...(status === "iris_review_override" ? {irisReviewStatus: "admin_review"} : {}),
    ...(status === "fraud_flagged" ? {fraudReviewStatus: "flagged"} : {}),
    updatedAt: timestamp,
  };
}

function irisReviewPatch(status, actor, reason) {
  const allowedStatuses = new Set([
    "approved", "rejected", "weight_override_review",
    "category_override_review", "vehicle_override_review",
    "more_evidence_requested", "evidence_approved", "evidence_rejected",
    "evidence_archived", "engineering_review", "learning_flagged",
    "learning_promoted", "learning_rejected", "review_assigned",
    "duplicate_merge_review", "archived_review_restored", "closed",
  ]);
  if (!allowedStatuses.has(status)) {
    throw new functions.https.HttpsError("invalid-argument", "Unsupported IRIS review status.");
  }
  const timestamp = FieldValue.serverTimestamp();
  return {
    irisReviewStatus: status,
    irisReviewedBy: actor.label,
    irisReviewedAt: timestamp,
    irisReviewReason: reason,
    ...(status === "learning_flagged" ? {irisLearningQueueStatus: "pending"} : {}),
    ...(status === "learning_promoted" ? {irisLearningQueueStatus: "promoted"} : {}),
    ...(status === "learning_rejected" ? {irisLearningQueueStatus: "rejected"} : {}),
    ...(status === "engineering_review" ? {engineeringReviewStatus: "open"} : {}),
    ...(status === "more_evidence_requested" ? {evidenceRequestStatus: "requested"} : {}),
    ...(status === "evidence_approved" ? {evidenceReviewStatus: "approved"} : {}),
    ...(status === "evidence_rejected" ? {evidenceReviewStatus: "rejected"} : {}),
    ...(status === "evidence_archived" ? {evidenceReviewStatus: "archived"} : {}),
    ...(status === "review_assigned" ? {irisAssignmentStatus: "assigned"} : {}),
    ...(status === "duplicate_merge_review" ? {irisMergeReviewStatus: "open"} : {}),
    ...(status === "archived_review_restored" ? {irisReviewArchived: false} : {}),
    ...(status === "closed" ? {irisReviewClosed: true} : {}),
    updatedAt: timestamp,
  };
}

function senderAccountPatch(status, actor, reason) {
  const timestamp = FieldValue.serverTimestamp();
  return {
    accountStatus: status,
    status: status === "reactivated" ? "active" : status,
    adminStatusUpdatedBy: actor.label,
    adminStatusUpdatedAt: timestamp,
    ...(reason ? {adminStatusReason: reason} : {}),
    ...(status === "closure_review" ? {closureReviewStatus: "requested"} : {}),
    updatedAt: timestamp,
  };
}

function businessStatusPatch(status, actor) {
  const timestamp = FieldValue.serverTimestamp();
  const approved = status === "approved" || status === "reactivated";
  const canonicalStatus = status === "reactivated" ? "approved" : status;
  return {
    status: canonicalStatus,
    approvalStatus: canonicalStatus,
    businessStatus: canonicalStatus,
    verificationStatus: approved ? "approved" : canonicalStatus,
    isApproved: approved,
    adminStatusUpdatedBy: actor.label,
    adminStatusUpdatedAt: timestamp,
    updatedAt: timestamp,
  };
}

function businessOperationPatch(status, actor, reason) {
  const timestamp = FieldValue.serverTimestamp();
  return {
    businessOperationStatus: status,
    businessOperationReason: reason,
    businessOperationUpdatedBy: actor.label,
    businessOperationUpdatedAt: timestamp,
    ...(status === "verified" ? {verificationStatus: "approved", status: "approved"} : {}),
    ...(status === "manager_assigned" ? {managerAssignmentStatus: "assigned"} : {}),
    ...(status.includes("invoice") ? {invoiceReviewStatus: status} : {}),
    ...(status.includes("subscription") ? {subscriptionReviewStatus: status} : {}),
    ...(status.includes("roth") ? {rothReviewStatus: status} : {}),
    updatedAt: timestamp,
  };
}

function healthStatusPatch(status, actor, reason) {
  const timestamp = FieldValue.serverTimestamp();
  return {
    status,
    adminUpdatedBy: actor.label,
    adminReason: reason,
    ...(status === "pharmacy_assigned" || status === "pharmacy_reassigned" ? {pharmacyReviewStatus: status} : {}),
    ...(status === "rider_assigned" ? {riderAssignmentStatus: "assigned"} : {}),
    ...(status === "escalated" ? {escalationStatus: "open"} : {}),
    ...(status === "review_approved" ? {clinicalReviewStatus: "approved"} : {}),
    ...(status === "review_rejected" ? {clinicalReviewStatus: "rejected"} : {}),
    ...(status === "evidence_requested" ? {clinicalEvidenceStatus: "requested"} : {}),
    ...(status === "paused" ? {adminPaused: true} : {}),
    ...(status === "resumed" ? {adminPaused: false} : {}),
    ...(status === "closed" ? {caseStatus: "closed"} : {}),
    adminUpdatedAt: timestamp,
    updatedAt: timestamp,
  };
}

function financePatch(status, actor) {
  const timestamp = FieldValue.serverTimestamp();
  return {
    financeReviewStatus: status,
    financeReviewedBy: actor.label,
    financeReviewedAt: timestamp,
    financeEscalated: status === "escalated",
    ...(status.includes("refund") ? {refundReviewStatus: status} : {}),
    ...(status.includes("investigation") ? {investigationStatus: status} : {}),
    ...(status.includes("wallet") ? {walletReviewStatus: status} : {}),
    ...(status.includes("roth") ? {rothReviewStatus: status} : {}),
    updatedAt: timestamp,
  };
}

const GIFT_WORKFLOW_STATUSES = new Set([
  "approved",
  "rejected",
  "assigned",
  "reassigned",
  "escalated",
  "paused",
  "resumed",
  "closed",
  "information_requested",
]);

const GIFT_BRAND_STATUSES = new Set([
  "approved",
  "pending",
  "paused",
  "suspended",
  "inactive",
  "history_reviewed",
]);

function giftWorkflowPatch(status, actor, reason) {
  if (!GIFT_WORKFLOW_STATUSES.has(status)) {
    throw new functions.https.HttpsError("invalid-argument", "Unsupported gift workflow status.");
  }
  if (!reason) {
    throw new functions.https.HttpsError("invalid-argument", "A gift workflow reason is required.");
  }
  const timestamp = FieldValue.serverTimestamp();
  return {
    giftAdminStatus: status,
    giftReviewedBy: actor.label,
    giftReviewedAt: timestamp,
    giftReviewReason: reason,
    giftEscalated: status === "escalated",
    giftPaused: status === "paused",
    giftClosed: status === "closed",
    ...(status === "information_requested" ? {informationRequestStatus: "requested"} : {}),
    ...(status === "approved" ? {moderationState: "approved"} : {}),
    ...(status === "rejected" ? {moderationState: "rejected"} : {}),
    updatedAt: timestamp,
  };
}

function giftCampaignParticipantPatch(status, actor) {
  if (!GIFT_WORKFLOW_STATUSES.has(status) && !["assign_later", "exported"].includes(status)) {
    throw new functions.https.HttpsError("invalid-argument", "Unsupported gift campaign status.");
  }
  const timestamp = FieldValue.serverTimestamp();
  return {
    ...(status !== "exported" ? {matchStatus: status, adminReviewStatus: status} : {}),
    ...(status === "assign_later" ? {assignmentDeferredAt: timestamp, assignmentDeferredBy: actor.uid} : {}),
    ...(status === "rejected" ? {
      suggestedParticipantId: FieldValue.delete(),
      suggestedMatchScore: FieldValue.delete(),
      suggestedMatchReason: FieldValue.delete(),
    } : {}),
    ...(status === "exported" ? {lastExportedAt: timestamp, lastExportedBy: actor.label} : {}),
    updatedAt: timestamp,
  };
}

function giftRequestForCampaign(sender, recipient, campaign, matchId) {
  return {
    senderId: sender.userId || null,
    senderName: sender.displayName || null,
    recipientName: recipient.displayName || null,
    giftMode: "anonymous_gift",
    anonymousGiftType: "campaign",
    senderRevealMode: "anonymous_until_consent",
    senderRevealConsent: "not_requested",
    recipientRevealRequestStatus: "none",
    campaignId: campaign.campaignId || null,
    campaignName: campaign.campaignName || "Bringing London Closer",
    campaignTagline: campaign.campaignTagline || "100 Londoners. 100 gifts. 100 stories.",
    campaignType: "anonymous_gifting",
    matchId,
    status: "draft",
    budgetStatus: "pending_allocation",
    recipientContentConsent: "pending",
    senderContentConsent: "pending",
    allowCircumSocialUse: false,
    allowBrandTagging: false,
    allowReactionRecording: false,
    allowPublicPosting: false,
    allowAnonymousPosting: false,
    contentUsageScope: "private",
    anonymousByDefault: true,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
}

function giftBrandPatch(data, actor) {
  const status = lower(data.status || "pending");
  if (!GIFT_BRAND_STATUSES.has(status)) {
    throw new functions.https.HttpsError("invalid-argument", "Unsupported brand partner status.");
  }
  const timestamp = FieldValue.serverTimestamp();
  const active = status === "approved";
  const cleanList = Array.isArray(data.approvedFor) ?
    data.approvedFor.map(clean).filter(Boolean).slice(0, 50) : [];
  return {
    ...(data.partnerName !== undefined ? {partnerName: clean(data.partnerName)} : {}),
    ...(data.brandName !== undefined ? {brandName: clean(data.brandName)} : {}),
    ...(data.category !== undefined ? {category: clean(data.category)} : {}),
    ...(data.contactName !== undefined ? {contactName: clean(data.contactName)} : {}),
    ...(data.contactEmail !== undefined ? {contactEmail: lower(data.contactEmail)} : {}),
    ...(data.phone !== undefined ? {phone: clean(data.phone)} : {}),
    ...(data.website !== undefined ? {website: clean(data.website)} : {}),
    ...(data.notes !== undefined ? {internalNotes: clean(data.notes)} : {}),
    ...(cleanList.length ? {approvedFor: cleanList} : {}),
    ...(status !== "history_reviewed" ? {status, partnershipStatus: status, active} : {}),
    ...(status === "history_reviewed" ? {lastHistoryReviewedAt: timestamp, lastHistoryReviewedBy: actor.label} : {}),
    updatedAt: timestamp,
    updatedBy: actor.label,
    ...(status === "approved" ? {verifiedAt: timestamp, verifiedBy: actor.label} : {}),
    ...(status === "suspended" || status === "paused" ? {suspendedAt: timestamp, suspendedBy: actor.label} : {}),
    ...(status === "inactive" ? {deactivatedAt: timestamp, deactivatedBy: actor.label} : {}),
  };
}

function slugId(value) {
  return clean(value).toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 160);
}

function allowedAdminPatch(data, allowed) {
  const patch = {};
  const source = data && typeof data === "object" ? data : {};
  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      patch[key] = source[key];
    }
  }
  return patch;
}

const IRIS_REPOSITORY_COLLECTIONS = new Set([
  "irisCanonicalObjects",
  "irisPolicies",
  "irisEvidence",
  "irisReferenceImages",
]);

const IRIS_REPOSITORY_ACTIONS = new Set([
  "edited", "duplicate_review", "activated", "deactivated",
]);

const IRIS_CANDIDATE_COLLECTIONS = new Set([
  "irisLearningCases",
  "iris_learning_review_candidates",
]);

const IRIS_REPOSITORY_PATCH_FIELDS = [
  "canonicalId",
  "objectName",
  "canonicalName",
  "category",
  "subcategory",
  "knownWeight",
  "estimatedWeight",
  "irisEstimatedWeight",
  "weightBand",
  "vehicleRecommendation",
  "recommendedVehicle",
  "handlingRequirements",
  "handlingNotes",
  "notes",
  "status",
];

const GIFT_EDITOR_COLLECTIONS = new Set(["giftRequests", "giftOrders"]);
const PLATFORM_OPERATION_COLLECTIONS = new Set([
  "platformConfig",
  "platformStatus",
  "platformNotices",
  "platformVersions",
]);
const PLATFORM_OPERATION_STATUSES = new Set([
  "active",
  "inactive",
  "enabled",
  "disabled",
  "maintenance_enabled",
  "maintenance_disabled",
  "published",
  "unpublished",
  "acknowledged",
  "resolved",
]);

function stringList(value) {
  if (Array.isArray(value)) return value.map(clean).filter(Boolean).slice(0, 80);
  return clean(value).split(",").map(clean).filter(Boolean).slice(0, 80);
}

function giftRequestEditorPatch(data, actor) {
  const patch = {};
  const stringFields = [
    "status",
    "manualGiftPlan",
    "adminDecision",
    "internalNotes",
    "procurementItemTitle",
    "procurementSupplier",
    "procurementOrderReference",
    "procurementDeliveryEta",
    "procurementNotes",
    "giftStoryCircumMessage",
    "giftStoryCustomAudioUrl",
    "giftStorySharePrivacy",
    "contentUsageScope",
    "contentStatus",
    "captionDraft",
    "approvedCaption",
    "postedTikTokUrl",
    "postedInstagramUrl",
    "postedYouTubeShortsUrl",
  ];
  for (const field of stringFields) {
    if (Object.prototype.hasOwnProperty.call(data, field)) {
      patch[field] = clean(data[field]);
    }
  }
  if (Object.prototype.hasOwnProperty.call(data, "procurementEstimatedCost")) {
    const value = Number(data.procurementEstimatedCost);
    patch.procurementEstimatedCost = Number.isFinite(value) ? value : null;
  }
  if (Object.prototype.hasOwnProperty.call(data, "procurementActualCost")) {
    const value = Number(data.procurementActualCost);
    patch.procurementActualCost = Number.isFinite(value) ? value : null;
  }
  for (const field of ["giftStoryEnabled", "giftStoryApproved", "allowCircumSocialUse", "allowPublicPosting", "allowBrandTagging"]) {
    if (Object.prototype.hasOwnProperty.call(data, field)) patch[field] = data[field] === true;
  }
  if (Object.prototype.hasOwnProperty.call(data, "irisAcceptedSignals")) {
    patch["giftsTeamWorkspace.irisCollaboration.acceptedSignals"] = stringList(data.irisAcceptedSignals);
  }
  if (Object.prototype.hasOwnProperty.call(data, "rejectedIrisGiftSuggestionIds")) {
    patch.rejectedIrisGiftSuggestionIds = stringList(data.rejectedIrisGiftSuggestionIds);
  }
  if (Object.prototype.hasOwnProperty.call(data, "giftStoryPhotoUrls")) {
    const photos = stringList(data.giftStoryPhotoUrls);
    patch.giftStoryPhotoUrls = photos;
    patch.giftStoryPhotos = photos;
  }
  patch.giftWorkspaceAuditTrail = FieldValue.arrayUnion({
    event: "gift_request_editor_saved",
    updatedBy: actor.label,
    updatedAt: new Date().toISOString(),
  });
  patch.updatedAt = FieldValue.serverTimestamp();
  patch.updatedBy = actor.label;
  return patch;
}

function platformOperationPatch(status, actor, reason) {
  if (!PLATFORM_OPERATION_STATUSES.has(status)) {
    throw new functions.https.HttpsError("invalid-argument", "Unsupported platform operation status.");
  }
  const trimmedReason = clean(reason);
  if (!trimmedReason) {
    throw new functions.https.HttpsError("invalid-argument", "A platform operation reason is required.");
  }
  return {
    adminOperationStatus: status,
    adminUpdatedBy: actor.label,
    adminUpdatedAt: FieldValue.serverTimestamp(),
    adminReason: trimmedReason,
    ...(status === "maintenance_enabled" ? {maintenanceMode: true} : {}),
    ...(status === "maintenance_disabled" ? {maintenanceMode: false} : {}),
    ...(status === "published" ? {published: true} : {}),
    ...(status === "unpublished" ? {published: false} : {}),
    ...(status === "enabled" ? {enabled: true} : {}),
    ...(status === "disabled" ? {enabled: false} : {}),
    ...(status === "resolved" ? {resolved: true} : {}),
  };
}

exports.adminResolveAccess = adminCallable(resolveAdminAccess);

async function queryAdminPage(data, context) {
  const actor = await resolveActor(context);
  const collection = clean(data && data.collection);
  const permission = ADMIN_DATASETS[collection];
  if (!permission || !hasPermission(actor.roles, permission)) {
    throw new functions.https.HttpsError("permission-denied", "This dataset is not available to your Admin role.");
  }
  const pageSize = Math.max(1, Math.min(Number(data.pageSize) || 50, 50));
  const cursor = clean(data.cursor);
  let query = getFirestore().collection(collection)
      .orderBy(FieldPath.documentId())
      .limit(pageSize);
  if (collection === "irisReferrals" && data.status !== undefined) {
    if (data.status !== "open") {
      throw new functions.https.HttpsError("invalid-argument", "Unsupported IRIS referral queue status.");
    }
    query = query.where("status", "==", "open");
  } else if (data.status !== undefined) {
    throw new functions.https.HttpsError("invalid-argument", "Status filters are not supported for this dataset.");
  }
  if (cursor) query = query.startAfter(cursor);
  const [snapshot, total] = await Promise.all([
    query.get(),
    data.includeTotal === true ? getFirestore().collection(collection).count().get() : Promise.resolve(null),
  ]);
  return {
    collection,
    records: snapshot.docs.map((doc) => ({id: doc.id, ...doc.data()})),
    nextCursor: snapshot.size === pageSize ? snapshot.docs[snapshot.docs.length - 1].id : null,
    total: total ? total.data().count : null,
    pageSize,
  };
}

exports.adminQueryPage = adminCallable(queryAdminPage);

async function requestGiftRecurringRecovery(data, context) {
  const actor = await resolveActor(context);
  if (!hasPermission(actor.roles, "gift.manage")) {
    throw new functions.https.HttpsError("permission-denied", "Gift management access is required.");
  }
  const seriesId = clean(data && data.seriesId);
  const operation = lower(data && data.operation);
  const reason = requireReason(data, "Recurring Gift recovery");
  if (!seriesId || !["reconcile", "review", "cancel_at_period_end"].includes(operation)) {
    throw new functions.https.HttpsError("invalid-argument", "Choose a recurring Gift series and supported recovery operation.");
  }
  const db = getFirestore();
  const seriesRef = db.collection("giftRecurringSeries").doc(seriesId);
  const seriesSnap = await seriesRef.get();
  if (!seriesSnap.exists) throw new functions.https.HttpsError("not-found", "Recurring Gift series not found.");
  const requestId = crypto.createHash("sha256")
      .update(`${seriesId}:${operation}:${actor.uid}:${reason}`)
      .digest("hex");
  const requestRef = db.collection("giftRecurringRecoveryRequests").doc(requestId);
  const request = {
    requestId,
    seriesId,
    operation,
    status: "queued",
    reason,
    requestedBy: actor.uid,
    requestedByLabel: actor.label,
    createdAt: FieldValue.serverTimestamp(),
  };
  await db.runTransaction(async (transaction) => {
    const existing = await transaction.get(requestRef);
    if (!existing.exists) {
      transaction.create(requestRef, request);
      transaction.create(db.collection("adminAuditLogs").doc(), {
        action: "gift_recurring_recovery_requested",
        actionType: `gift_recurring_${operation}_requested`,
        recordType: "giftRecurringSeries",
        recordId: seriesId,
        requestId,
        reason,
        adminUserId: actor.uid,
        createdAt: FieldValue.serverTimestamp(),
      });
    }
  });
  return {requestId, seriesId, operation, status: "queued", idempotent: true};
}

exports.adminRequestGiftRecurringRecovery = adminCallable(requestGiftRecurringRecovery);

exports.adminRecordAuditEntry = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  const db = getFirestore();
  const auditId = await writeAudit(db, actor, data || {}, data.oldValue || {}, data.newValue || {});
  return {ok: true, auditId};
});

exports.adminSaveAdminUser = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireManageAdmins(actor);
  const email = lower(data.email);
  const documentId = clean(data.documentId || email);
  const role = normalizeRole(data.role || "operations_admin");
  if (!email || !email.includes("@") || !documentId || !role) {
    throw new functions.https.HttpsError("invalid-argument", "A valid Admin email is required.");
  }
  const db = getFirestore();
  const ref = db.collection("adminUsers").doc(documentId);
  const snap = await ref.get();
  const before = snap.exists ? snap.data() : {};
  const patch = {
    email,
    role,
    status: clean(data.status || "active"),
    roles: [role],
    invitedBy: actor.label,
    updatedAt: FieldValue.serverTimestamp(),
    ...(snap.exists ? {} : {createdAt: FieldValue.serverTimestamp()}),
    ...(clean(data.adminNote) ? {adminNote: clean(data.adminNote)} : {}),
  };
  await ref.set(patch, {merge: true});
  await writeAudit(db, actor, {
    actionType: snap.exists ? "admin_user_edit" : "admin_user_invite",
    recordType: "adminUsers",
    recordId: documentId,
    reason: requireReason(data),
  }, before, patch);
  return {ok: true, documentId};
});

exports.adminUpdateDeliveryOperation = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireOperations(actor);
  const id = clean(data.deliveryId);
  const status = lower(data.status);
  const reason = requireReason(data);
  if (!id || !status) throw new functions.https.HttpsError("invalid-argument", "Delivery and status are required.");
  const db = getFirestore();
  const ref = db.collection("deliveryRequests").doc(id);
  const snap = await ref.get();
  const before = snap.exists ? snap.data() : {};
  const patch = operationStatusPatch(status, actor, reason);
  await ref.set(patch, {merge: true});
  await writeAudit(db, actor, {
    actionType: `delivery_operation_${status}`,
    recordType: "deliveryRequests",
    recordId: id,
    reason,
  }, before, patch);
  return {ok: true};
});

exports.adminArchiveDelivery = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireOperations(actor);
  const id = clean(data.deliveryId);
  if (!id) throw new functions.https.HttpsError("invalid-argument", "Delivery is required.");
  const db = getFirestore();
  const ref = db.collection("deliveryRequests").doc(id);
  const snap = await ref.get();
  const before = snap.exists ? snap.data() : {};
  const patch = {
    adminArchiveStatus: "archived",
    archivedByAdminId: actor.uid,
    archivedByAdminEmail: actor.email || null,
    archivedAt: FieldValue.serverTimestamp(),
    adminArchiveReason: requireReason(data),
    updatedAt: FieldValue.serverTimestamp(),
  };
  await ref.set(patch, {merge: true});
  await writeAudit(db, actor, {
    actionType: "delivery_archived",
    recordType: "deliveryRequests",
    recordId: id,
    reason: patch.adminArchiveReason,
  }, before, {adminArchiveStatus: "archived"});
  return {ok: true};
});

exports.adminUpdateIrisReview = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireOperations(actor);
  const id = clean(data.deliveryId);
  const status = lower(data.status);
  const reason = requireReason(data);
  if (!id || !status) throw new functions.https.HttpsError("invalid-argument", "Delivery and status are required.");
  const db = getFirestore();
  const ref = db.collection("deliveryRequests").doc(id);
  const snap = await ref.get();
  const before = snap.exists ? snap.data() : {};
  const patch = irisReviewPatch(status, actor, reason);
  await ref.set(patch, {merge: true});
  await writeAudit(db, actor, {
    actionType: `iris_review_${status}`,
    recordType: "deliveryRequests",
    recordId: id,
    reason,
  }, before, patch);
  return {ok: true};
});

exports.adminUpdateSenderAccountStatus = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireSupport(actor);
  const id = clean(data.userId);
  const status = lower(data.status);
  const reason = requireReason(data);
  if (!id || !status) throw new functions.https.HttpsError("invalid-argument", "User and status are required.");
  const db = getFirestore();
  const ref = db.collection("users").doc(id);
  const snap = await ref.get();
  const before = snap.exists ? snap.data() : {};
  const patch = senderAccountPatch(status, actor, reason);
  await ref.set(patch, {merge: true});
  await writeAudit(db, actor, {
    actionType: `sender_account_${status}`,
    recordType: "users",
    recordId: id,
    reason,
  }, before, patch);
  return {ok: true};
});

exports.adminUpdateBusinessAccountStatus = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireOperations(actor, "Business Operations Admin access is required.");
  const id = clean(data.businessId);
  const status = lower(data.status);
  if (!id || !status) throw new functions.https.HttpsError("invalid-argument", "Business and status are required.");
  const db = getFirestore();
  const ref = db.collection("businessAccounts").doc(id);
  const snap = await ref.get();
  const before = snap.exists ? snap.data() : {};
  const patch = businessStatusPatch(status, actor);
  await ref.set(patch, {merge: true});
  await writeAudit(db, actor, {
    actionType: `business_account_${status}`,
    recordType: "businessAccounts",
    recordId: id,
    reason: requireReason(data),
  }, before, patch);
  return {ok: true};
});

exports.adminUpdateBusinessOperation = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireOperations(actor, "Business Operations Admin access is required.");
  const id = clean(data.businessId);
  const status = lower(data.status);
  const reason = requireReason(data);
  if (!id || !status) throw new functions.https.HttpsError("invalid-argument", "Business and status are required.");
  const db = getFirestore();
  const ref = db.collection("businessAccounts").doc(id);
  const snap = await ref.get();
  const before = snap.exists ? snap.data() : {};
  const patch = businessOperationPatch(status, actor, reason);
  await ref.set(patch, {merge: true});
  await writeAudit(db, actor, {
    actionType: `business_operation_${status}`,
    recordType: "businessAccounts",
    recordId: id,
    reason,
  }, before, patch);
  return {ok: true};
});

exports.adminUpdateBusinessMember = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireOperations(actor, "Business Operations Admin access is required.");
  const reason = requireReason(data);
  const businessId = clean(data.businessId);
  const index = Number(data.memberIndex);
  if (!businessId || !Number.isInteger(index) || index < 0) {
    throw new functions.https.HttpsError("invalid-argument", "Business member is required.");
  }
  const db = getFirestore();
  const ref = db.collection("businessAccounts").doc(businessId);
  let beforeMember = {};
  let afterMember = {};
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new functions.https.HttpsError("not-found", "Business account was not found.");
    const account = snap.data() || {};
    const members = Array.isArray(account.teamMembers) ? account.teamMembers.map((member) => ({...member})) : [];
    if (index >= members.length) throw new functions.https.HttpsError("not-found", "Business member was not found.");
    beforeMember = {...members[index]};
    if (beforeMember.role === "owner" || beforeMember.userId === account.ownerUid || beforeMember.userId === account.createdByUserId) {
      throw new functions.https.HttpsError("failed-precondition", "The Business owner cannot be changed here.");
    }
    const role = clean(data.role || beforeMember.role || "member");
    if (data.remove !== true && !["admin", "manager", "dispatcher", "finance", "viewer", "member"].includes(role)) {
      throw new functions.https.HttpsError("invalid-argument", "Choose a valid Business member role.");
    }
    if (data.remove === true) {
      afterMember = {memberRemoved: true, member: beforeMember.email || beforeMember.userId || null};
      members.splice(index, 1);
    } else {
      members[index] = {
        ...members[index],
        role,
        updatedAt: Timestamp.now(),
        updatedByAdmin: actor.label,
      };
      afterMember = {...members[index]};
    }
    tx.set(ref, {
      teamMembers: members,
      teamMemberIds: members.filter((member) => !["removed", "rejected", "suspended", "inactive"].includes(lower(member.status)))
          .flatMap((member) => [clean(member.userId), lower(member.email)].filter(Boolean)),
      managerIds: members.filter((member) => ["owner", "admin", "manager"].includes(lower(member.role)) &&
          !["removed", "rejected", "suspended", "inactive"].includes(lower(member.status)))
          .flatMap((member) => [clean(member.userId), lower(member.email)].filter(Boolean)),
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: actor.uid,
      updatedByEmail: actor.email || null,
    }, {merge: true});
    if (beforeMember.userId) {
tx.set(db.collection("businessMemberships").doc(`${businessId}_${beforeMember.userId}`), {
      businessId, userId: beforeMember.userId,
      ...(data.remove === true ? {status: "removed"} : {role}),
      updatedAt: FieldValue.serverTimestamp(), updatedBy: actor.uid,
    }, {merge: true});
}
  });
  await writeAudit(db, actor, {
    actionType: data.remove === true ? "business_member_removed" : "business_member_role_updated",
    recordType: "businessAccounts",
    recordId: businessId,
    reason,
  }, beforeMember, afterMember);
  return {ok: true};
});

exports.adminUpdateHealthPlusPickup = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  if (!hasPermission(actor.roles, "health.manage")) throw new functions.https.HttpsError("permission-denied", "Health+ Operations Admin access is required.");
  const id = clean(data.pickupId);
  const status = lower(data.status);
  const reason = requireReason(data);
  if (!id || !status) throw new functions.https.HttpsError("invalid-argument", "Health+ pickup and status are required.");
  const db = getFirestore();
  const ref = db.collection("prescriptionPickups").doc(id);
  return db.runTransaction(async (transaction) => {
  const snap = await transaction.get(ref);
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "Health+ record not found.");
  const before = snap.data();
  const patch = healthStatusPatch(status, actor, reason);
  transaction.set(ref, patch, {merge: true});
  transaction.create(db.collection("healthPlusUsageEvents").doc(), {
    type: "admin_status_updated",
    pickupId: id,
    status,
    source: "circum-admin",
    adminUserId: actor.uid,
    createdAt: FieldValue.serverTimestamp(),
  });
  transaction.create(db.collection("adminAuditLogs").doc(), auditPayload(actor, {
    actionType: "health_plus_status_update",
    recordType: "prescriptionPickups",
    recordId: id,
    reason,
  }, before, patch));
  return {ok: true};
  });
});

exports.adminUpdateHealthPlusSchedule = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  if (!hasPermission(actor.roles, "health.manage")) throw new functions.https.HttpsError("permission-denied", "Health+ Operations Admin access is required.");
  const id = clean(data.scheduleId);
  const status = lower(data.status);
  if (!id || !status) throw new functions.https.HttpsError("invalid-argument", "Health+ schedule and status are required.");
  const db = getFirestore();
  const ref = db.collection("recurringPickupSchedules").doc(id);
  return db.runTransaction(async (transaction) => {
  const snap = await transaction.get(ref);
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "Health+ record not found.");
  const before = snap.data();
  const patch = {
    status,
    adminReviewStatus: status,
    updatedAt: FieldValue.serverTimestamp(),
    adminUpdatedBy: actor.label,
    adminReason: requireReason(data),
  };
  transaction.set(ref, patch, {merge: true});
  transaction.create(db.collection("healthPlusCustodyArchive").doc(), {
    scheduleId: id,
    profileId: before.profileId || null,
    userId: before.userId || before.senderId || null,
    eventType: `schedule_${status}`,
    timestamp: FieldValue.serverTimestamp(),
    actorType: "admin",
    actorId: actor.uid,
    actorName: actor.email || actor.uid,
    publicMessage: "Your Health+ recurring schedule has been reviewed.",
    internalNote: `Schedule ${status} from isolated Circum Admin.`,
    statusAfterEvent: status,
    createdAt: FieldValue.serverTimestamp(),
  });
  transaction.create(db.collection("adminAuditLogs").doc(), auditPayload(actor, {
    actionType: `health_plus_schedule_${status}`,
    recordType: "recurringPickupSchedules",
    recordId: id,
    reason: patch.adminReason,
  }, before, patch));
  return {ok: true};
  });
});

exports.adminUpdateHealthPlusProfile = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  if (!hasPermission(actor.roles, "health.manage")) throw new functions.https.HttpsError("permission-denied", "Health+ Operations Admin access is required.");
  const id = clean(data.profileId);
  const status = lower(data.status);
  if (!id || !status) throw new functions.https.HttpsError("invalid-argument", "Health+ profile and status are required.");
  const db = getFirestore();
  const ref = db.collection("healthPlusProfiles").doc(id);
  return db.runTransaction(async (transaction) => {
  const snap = await transaction.get(ref);
  if (!snap.exists) throw new functions.https.HttpsError("not-found", "Health+ record not found.");
  const before = snap.data();
  const patch = {
    status,
    adminReviewStatus: status,
    updatedAt: FieldValue.serverTimestamp(),
    adminUpdatedBy: actor.label,
    adminReason: requireReason(data),
  };
  transaction.set(ref, patch, {merge: true});
  transaction.create(db.collection("healthPlusCustodyArchive").doc(), {
    profileId: id,
    userId: before.userId || before.senderId || null,
    eventType: `profile_${status}`,
    timestamp: FieldValue.serverTimestamp(),
    actorType: "admin",
    actorId: actor.uid,
    actorName: actor.email || actor.uid,
    internalNote: `Profile ${status} from isolated Circum Admin.`,
    statusAfterEvent: status,
    createdAt: FieldValue.serverTimestamp(),
  });
  transaction.create(db.collection("adminAuditLogs").doc(), auditPayload(actor, {
    actionType: `health_plus_profile_${status}`,
    recordType: "healthPlusProfiles",
    recordId: id,
    reason: patch.adminReason,
  }, before, patch));
  return {ok: true};
  });
});

exports.adminUpdateFinanceWorkflow = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireFinance(actor);
  const id = clean(data.paymentId);
  const status = lower(data.status);
  if (!id || !status) throw new functions.https.HttpsError("invalid-argument", "Finance record and status are required.");
  const db = getFirestore();
  const ref = db.collection("payments").doc(id);
  const snap = await ref.get();
  const before = snap.exists ? snap.data() : {};
  const patch = financePatch(status, actor);
  await ref.set(patch, {merge: true});
  await writeAudit(db, actor, {
    actionType: `finance_workflow_${status}`,
    recordType: "payments",
    recordId: id,
    reason: requireReason(data),
  }, before, patch);
  return {ok: true};
});

exports.adminRequestAccountMergeReview = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireSupport(actor);
  const primaryAccountId = clean(data.primaryAccountId);
  const duplicateAccountId = clean(data.duplicateAccountId);
  const accountType = clean(data.accountType || "users");
  if (!primaryAccountId || !duplicateAccountId || primaryAccountId === duplicateAccountId) {
    throw new functions.https.HttpsError("invalid-argument", "Two distinct accounts are required.");
  }
  const db = getFirestore();
  const record = {
    primaryAccountId,
    duplicateAccountId,
    accountType,
    status: "pending_review",
    requestedBy: actor.label,
    createdAt: FieldValue.serverTimestamp(),
  };
  const ref = await db.collection("accountMergeReviews").add(record);
  await writeAudit(db, actor, {
    actionType: "account_merge_review_requested",
    recordType: "accountMergeReviews",
    recordId: ref.id,
    reason: requireReason(data),
  }, {}, record);
  return {ok: true, reviewId: ref.id};
});

exports.adminUpdateGiftWorkflow = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireSupport(actor, "Gift Operations Admin access is required.");
  const id = clean(data.giftId);
  const collection = clean(data.collection || "giftOrders");
  const status = lower(data.status);
  const reason = requireReason(data);
  if (!id || !["giftOrders", "giftRequests"].includes(collection)) {
    throw new functions.https.HttpsError("invalid-argument", "Gift record is required.");
  }
  const db = getFirestore();
  const ref = db.collection(collection).doc(id);
  const snap = await ref.get();
  const before = snap.exists ? snap.data() : {};
  const patch = giftWorkflowPatch(status, actor, reason);
  await ref.set(patch, {merge: true});
  await writeAudit(db, actor, {
    actionType: `gift_workflow_${status}`,
    recordType: collection,
    recordId: id,
    reason,
  }, before, patch);
  return {ok: true};
});

exports.adminUpdateGiftCampaignParticipant = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireSupport(actor, "Gift Campaign Admin access is required.");
  const id = clean(data.participantId);
  const status = lower(data.status);
  if (!id || !status) {
    throw new functions.https.HttpsError("invalid-argument", "Campaign participant and status are required.");
  }
  const db = getFirestore();
  const ref = db.collection("giftCampaignParticipants").doc(id);
  const snap = await ref.get();
  const before = snap.exists ? snap.data() : {};
  const patch = giftCampaignParticipantPatch(status, actor);
  await ref.set(patch, {merge: true});
  await writeAudit(db, actor, {
    actionType: `gift_campaign_participant_${status}`,
    recordType: "giftCampaignParticipants",
    recordId: id,
    reason: requireReason(data),
  }, before, patch);
  return {ok: true};
});

exports.adminSaveGiftBrandPartner = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireSupport(actor, "Brand Partner Admin access is required.");
  const name = clean(data.partnerName || data.brandName);
  const id = clean(data.brandId || data.partnerId || name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""));
  if (!id || !name) {
    throw new functions.https.HttpsError("invalid-argument", "Brand Partner name is required.");
  }
  const db = getFirestore();
  const ref = db.collection("giftBrands").doc(id);
  const snap = await ref.get();
  const before = snap.exists ? snap.data() : {};
  const patch = {
    partnerId: id,
    ...(!snap.exists ? {createdAt: FieldValue.serverTimestamp(), createdBy: actor.label} : {}),
    ...giftBrandPatch(data, actor),
  };
  await ref.set(patch, {merge: true});
  await writeAudit(db, actor, {
    actionType: snap.exists ? "gift_brand_partner_saved" : "gift_brand_partner_created",
    recordType: "giftBrands",
    recordId: id,
    reason: requireReason(data),
  }, before, patch);
  return {ok: true, brandId: id};
});

exports.adminSuggestGiftCampaignMatch = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireSupport(actor, "Gift Campaign Admin access is required.");
  const participantId = clean(data.participantId);
  const suggestedParticipantId = clean(data.suggestedParticipantId);
  const suggestedMatchReason = clean(data.suggestedMatchReason);
  const suggestedMatchScore = Number(data.suggestedMatchScore || 0);
  if (!participantId || !suggestedParticipantId || suggestedMatchScore <= 0 || !suggestedMatchReason) {
    throw new functions.https.HttpsError("invalid-argument", "A valid campaign match suggestion is required.");
  }
  const db = getFirestore();
  const ref = db.collection("giftCampaignParticipants").doc(participantId);
  const snap = await ref.get();
  const before = snap.exists ? snap.data() : {};
  const patch = {
    suggestedParticipantId,
    suggestedMatchScore,
    suggestedMatchReason,
    updatedAt: FieldValue.serverTimestamp(),
    updatedBy: actor.label,
  };
  await ref.set(patch, {merge: true});
  await writeAudit(db, actor, {
    actionType: "gift_campaign_match_suggested",
    recordType: "giftCampaignParticipants",
    recordId: participantId,
    reason: suggestedMatchReason,
  }, before, patch);
  return {ok: true};
});

exports.adminApproveGiftCampaignMatch = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireSupport(actor, "Gift Campaign Admin access is required.");
  const participantId = clean(data.participantId);
  if (!participantId) {
    throw new functions.https.HttpsError("invalid-argument", "Campaign participant is required.");
  }
  const db = getFirestore();
  const participantRef = db.collection("giftCampaignParticipants").doc(participantId);
  let matchRef;
  let replay = false;
  let otherId = "";
  let score = 0;
  let reason = "";
  await db.runTransaction(async (tx) => {
    const participantSnap = await tx.get(participantRef);
    if (!participantSnap.exists) {
      throw new functions.https.HttpsError("not-found", "Campaign participant was not found.");
    }
    const participant = participantSnap.data() || {};
    otherId = clean(participant.suggestedParticipantId);
    if (!otherId) {
      throw new functions.https.HttpsError("failed-precondition", "Generate a campaign match suggestion first.");
    }
    const otherRef = db.collection("giftCampaignParticipants").doc(otherId);
    const otherSnap = await tx.get(otherRef);
    if (!otherSnap.exists) {
      throw new functions.https.HttpsError("not-found", "Suggested participant was not found.");
    }
    const other = otherSnap.data() || {};
    if (participantId === otherId) {
      throw new functions.https.HttpsError("failed-precondition", "A campaign participant cannot match with themselves.");
    }
    const pair = [participantId, otherId].sort();
    const pairKey = crypto.createHash("sha256").update(JSON.stringify([participant.campaignId || null, pair])).digest("hex");
    matchRef = db.collection("giftCampaignMatches").doc(`campaign_${pairKey}`);
    const existingMatch = await tx.get(matchRef);
    if (existingMatch.exists) {
      const existing = existingMatch.data() || {};
      if (existing.status !== "approved" || JSON.stringify([...(existing.participantIds || [])].sort()) !== JSON.stringify(pair)) {
        throw new functions.https.HttpsError("failed-precondition", "This campaign pair already has a conflicting match record.");
      }
      replay = true;
      return;
    }
    if (participant.matchStatus === "matched" || other.matchStatus === "matched") {
      throw new functions.https.HttpsError("failed-precondition", "One of these participants is already matched.");
    }
    if (participant.campaignId && other.campaignId && participant.campaignId !== other.campaignId) {
      throw new functions.https.HttpsError("failed-precondition", "Campaign participants must belong to the same campaign.");
    }
    reason = clean(participant.suggestedMatchReason);
    score = Number(participant.suggestedMatchScore || 0);
    for (const [currentRef, current, partner] of [
      [participantRef, participant, other],
      [otherRef, other, participant],
    ]) {
      tx.set(currentRef, {
        matchStatus: "matched",
        adminReviewStatus: "approved",
        matchedParticipantId: currentRef.id === participantId ? otherId : participantId,
        matchId: matchRef.id,
        matchScore: score,
        matchReason: reason,
        matchLockedAt: FieldValue.serverTimestamp(),
        matchApprovedBy: actor.uid,
        updatedAt: FieldValue.serverTimestamp(),
      }, {merge: true});
      const giftRef = db.collection("giftRequests").doc(`campaign_${pairKey}_${currentRef.id}`);
      tx.create(giftRef, giftRequestForCampaign(current, partner, participant, matchRef.id));
    }
    tx.set(matchRef, {
      campaignId: participant.campaignId || null,
      campaignName: participant.campaignName || null,
      participantIds: [participantId, otherId],
      matchScore: score,
      matchReason: reason,
      status: "approved",
      approvedBy: actor.uid,
      approvedByEmail: actor.email || null,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
  if (replay) return {ok: true, matchId: matchRef.id, idempotent: true};
  await writeAudit(db, actor, {
    actionType: "gift_campaign_match_approved",
    recordType: "giftCampaignMatches",
    recordId: matchRef.id,
    reason: requireReason(data),
  }, {}, {participantIds: [participantId, otherId], score});
  return {ok: true, matchId: matchRef.id};
});

exports.adminBulkGiftCampaignAction = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireSupport(actor, "Gift Campaign Admin access is required.");
  const action = lower(data.action);
  const participantIds = Array.isArray(data.participantIds) ?
    data.participantIds.map(clean).filter(Boolean).slice(0, 25) : [];
  if (!participantIds.length || !action) {
    throw new functions.https.HttpsError("invalid-argument", "Campaign participants and action are required.");
  }
  const db = getFirestore();
  const batch = db.batch();
  for (const id of participantIds) {
    batch.set(
        db.collection("giftCampaignParticipants").doc(id),
        giftCampaignParticipantPatch(action, actor),
        {merge: true},
    );
  }
  await batch.commit();
  await writeAudit(db, actor, {
    actionType: `gift_campaign_match_bulk_${action}`,
    recordType: "giftCampaignParticipants",
    recordId: "bulk",
    reason: requireReason(data),
  }, {}, {count: participantIds.length, action});
  return {ok: true, count: participantIds.length};
});

exports.adminUpdateIrisRepositoryRecord = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireOperations(actor, "IRIS Operations Admin access is required.");
  const id = clean(data.recordId);
  const collection = clean(data.collection || "irisCanonicalObjects");
  const action = lower(data.action);
  const reason = requireReason(data, "IRIS repository action");
  if (!id || !IRIS_REPOSITORY_ACTIONS.has(action) || !IRIS_REPOSITORY_COLLECTIONS.has(collection)) {
    throw new functions.https.HttpsError("invalid-argument", "IRIS repository record is required.");
  }
  const db = getFirestore();
  const sourceRef = db.collection(collection).doc(id);
  const sourceSnap = await sourceRef.get();
  if (!sourceSnap.exists && action !== "edited") {
    throw new functions.https.HttpsError("not-found", "IRIS repository record was not found.");
  }
  const before = sourceSnap.exists ? sourceSnap.data() : {};
  const requestedPatch = allowedAdminPatch(data.patch, IRIS_REPOSITORY_PATCH_FIELDS);
  const targetId = action === "duplicate_review" ?
    slugId(`${requestedPatch.canonicalName || requestedPatch.objectName || before.canonicalName || before.objectName || id}-copy`) :
    id;
  if (!targetId) {
    throw new functions.https.HttpsError("invalid-argument", "IRIS repository target is required.");
  }
  const targetRef = db.collection(collection).doc(targetId);
  if (action === "duplicate_review" && (await targetRef.get()).exists) {
    throw new functions.https.HttpsError("already-exists", "A canonical item with this ID already exists.");
  }
  const patch = {
    ...requestedPatch,
    adminRepositoryAction: action,
    repositoryReviewStatus: action,
    ...(action === "duplicate_review" ? {duplicatedFrom: id, createdAt: FieldValue.serverTimestamp()} : {}),
    ...(action === "deactivated" ? {status: "deactivated"} : {}),
    ...(action === "activated" ? {status: "active"} : {}),
    updatedAt: FieldValue.serverTimestamp(),
    updatedBy: actor.label,
  };
  await targetRef.set(patch, {merge: true});
  await writeAudit(db, actor, {
    actionType: `iris_repository_${action}`,
    recordType: collection,
    recordId: targetId,
    reason,
  }, before, patch);
  return {ok: true, recordId: targetId};
});

exports.adminUpdateIrisCandidateWorkflow = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireOperations(actor, "IRIS Operations Admin access is required.");
  const id = clean(data.candidateId);
  const collection = clean(data.collection || "irisLearningCases");
  const action = lower(data.action);
  if (!id || !action || !IRIS_CANDIDATE_COLLECTIONS.has(collection)) {
    throw new functions.https.HttpsError("invalid-argument", "IRIS candidate record is required.");
  }
  const db = getFirestore();
  const candidateRef = db.collection(collection).doc(id);
  const snap = await candidateRef.get();
  if (!snap.exists) {
    throw new functions.https.HttpsError("not-found", "IRIS candidate was not found.");
  }
  const record = snap.data() || {};
  if (action === "promoted") {
    const canonicalId = slugId(record.canonicalName || record.objectName || record.enteredText || record.category || id);
    if (!canonicalId) {
      throw new functions.https.HttpsError("invalid-argument", "IRIS canonical record is required.");
    }
    const batch = db.batch();
    batch.set(db.collection("irisCanonicalObjects").doc(canonicalId), {
      canonicalId,
      objectName: record.objectName || record.enteredText || record.category || id,
      canonicalName: record.canonicalName || record.enteredText || record.objectName || id,
      category: record.category || record.irisCategory || null,
      subcategory: record.subcategory || null,
      knownWeight: record.knownWeight || record.estimatedWeight || record.irisEstimatedWeight || null,
      weightBand: record.weightBand || null,
      vehicleRecommendation: record.vehicleRecommendation || record.recommendedVehicle || null,
      handlingRequirements: record.handlingRequirements || record.handlingNotes || null,
      sourceCandidateId: id,
      status: "active",
      repositoryReviewStatus: "promoted",
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: actor.label,
    }, {merge: true});
    const candidatePatch = {
      learningStatus: "promoted",
      reviewStatus: "promoted",
      repositoryPromotionStatus: "committed",
      promotedCanonicalId: canonicalId,
      reviewedAt: FieldValue.serverTimestamp(),
      reviewedBy: actor.label,
      updatedAt: FieldValue.serverTimestamp(),
    };
    batch.set(candidateRef, candidatePatch, {merge: true});
    await batch.commit();
    await writeAudit(db, actor, {
      actionType: "iris_candidate_promoted",
      recordType: collection,
      recordId: id,
      reason: requireReason(data, "Candidate promoted to Canonical Repository from Admin"),
    }, record, {promotedCanonicalId: canonicalId});
    return {ok: true, canonicalId};
  }
  const patch = {
    learningStatus: action,
    reviewStatus: action,
    reviewedAt: FieldValue.serverTimestamp(),
    reviewedBy: actor.label,
    updatedAt: FieldValue.serverTimestamp(),
    ...(action === "merge_existing" ? {repositoryMergeStatus: "pending"} : {}),
    ...(action === "save_alias" ? {aliasReviewStatus: "pending"} : {}),
    ...(action === "suspicious" ? {riskReviewStatus: "suspicious"} : {}),
    ...(action === "rejected" ? {rejectedAt: FieldValue.serverTimestamp()} : {}),
    ...(action === "approved" ? {approvedAt: FieldValue.serverTimestamp()} : {}),
  };
  await candidateRef.set(patch, {merge: true});
  await writeAudit(db, actor, {
    actionType: `iris_candidate_${action}`,
    recordType: collection,
    recordId: id,
    reason: requireReason(data),
  }, record, patch);
  return {ok: true};
});

async function saveGiftRequestEditor(data, context, {db = getFirestore()} = {}) {
  const actor = await resolveActor(context, {db});
  requireSupport(actor, "Gift Operations Admin access is required.");
  const id = clean(data.giftId);
  const collection = clean(data.collection || "giftRequests");
  if (!id || !GIFT_EDITOR_COLLECTIONS.has(collection)) {
    throw new functions.https.HttpsError("invalid-argument", "Gift request record is required.");
  }
  const ref = db.collection(collection).doc(id);
  const snap = await ref.get();
  const before = snap.exists ? snap.data() : {};
  const patch = giftRequestEditorPatch(data.patch || {}, actor);
  const beforeStatus = lower(before.status || before.giftStatus);
  const nextStatus = lower(patch.status || patch.giftStatus);
  if (nextStatus && nextStatus !== beforeStatus) {
    const timestamp = FieldValue.serverTimestamp();
    if (nextStatus === "approved") patch.approvedAt = timestamp;
    if (nextStatus === "rejected") patch.rejectedAt = timestamp;
    if (["ready_for_gift_delivery", "ready_for_delivery"].includes(nextStatus)) patch.readyForDeliveryAt = timestamp;
  }
  await ref.set(patch, {merge: true});
  await writeAudit(db, actor, {
    actionType: "gift_request_editor_saved",
    recordType: collection,
    recordId: id,
    reason: requireReason(data),
  }, before, patch);
  return {ok: true};
}

exports.adminSaveGiftRequestEditor = adminCallable(saveGiftRequestEditor);

exports.adminUpdateGiftWorkspace = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireSupport(actor, "Gift Workspace Admin access is required.");
  const id = clean(data.giftId);
  const collection = clean(data.collection || "giftRequests");
  const action = lower(data.action);
  if (!id || !action || !["giftRequests", "giftOrders"].includes(collection)) {
    throw new functions.https.HttpsError("invalid-argument", "Gift workspace record is required.");
  }
  const db = getFirestore();
  const ref = db.collection(collection).doc(id);
  const snap = await ref.get();
  const before = snap.exists ? snap.data() : {};
  const patch = {
    "giftsTeamWorkspace.status": action,
    "giftsTeamWorkspace.updatedAt": FieldValue.serverTimestamp(),
    "giftsTeamWorkspace.updatedBy": actor.label,
    "giftWorkspaceAuditTrail": FieldValue.arrayUnion({
      event: action,
      updatedBy: actor.label,
      updatedAt: new Date().toISOString(),
    }),
    ...(action === "ready_for_procurement" ? {"giftsTeamWorkspace.readiness.readyForProcurement": true} : {}),
    ...(action === "ready_for_rider" ? {"giftsTeamWorkspace.readiness.readyForRider": true} : {}),
    ...(action === "ready_for_scheduling" ? {"giftsTeamWorkspace.readiness.readyForScheduling": true} : {}),
    ...(action === "ready_for_delivery" ? {"giftsTeamWorkspace.readiness.readyForDelivery": true} : {}),
  };
  await ref.set(patch, {merge: true});
  await writeAudit(db, actor, {
    actionType: `gift_workspace_${action}`,
    recordType: collection,
    recordId: id,
    reason: requireReason(data),
  }, before, {workspaceStatus: action});
  return {ok: true};
});

exports.adminUpdatePlatformRecord = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireManageAdmins(actor);
  const id = clean(data.recordId);
  const collection = clean(data.collection);
  const status = lower(data.status);
  if (!id || !PLATFORM_OPERATION_COLLECTIONS.has(collection)) {
    throw new functions.https.HttpsError("invalid-argument", "Platform record is required.");
  }
  const db = getFirestore();
  const ref = db.collection(collection).doc(id);
  const snap = await ref.get();
  const before = snap.exists ? snap.data() : {};
  const patch = platformOperationPatch(status, actor, requireReason(data));
  await ref.set(patch, {merge: true});
  await writeAudit(db, actor, {
    actionType: `platform_operation_${status}`,
    recordType: collection,
    recordId: id,
    reason: requireReason(data),
  }, before, patch);
  return {ok: true};
});

exports.adminAddAdminNote = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireSupport(actor);
  const recordType = clean(data.recordType);
  const recordId = clean(data.recordId);
  const body = clean(data.body || data.note);
  if (!recordType || !recordId || !body) {
    throw new functions.https.HttpsError("invalid-argument", "A note target and body are required.");
  }
  const db = getFirestore();
  const note = {
    recordType,
    recordId,
    body,
    note: body,
    pinned: data.pinned === true,
    operatorId: actor.uid,
    operatorEmail: actor.email || null,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
  const ref = await db.collection("adminNotes").add(note);
  await writeAudit(db, actor, {
    actionType: "admin_note_added",
    recordType,
    recordId,
    reason: requireReason(data),
  }, {}, {noteId: ref.id, pinned: note.pinned});
  return {ok: true, noteId: ref.id};
});

exports.adminRecordRiderEvent = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  if (!hasPermission(actor.roles, "riders.review")) {
    throw new functions.https.HttpsError("permission-denied", "Rider Operations Admin access is required.");
  }
  const riderId = clean(data.riderId);
  const action = lower(data.action);
  if (!riderId || !action) {
    throw new functions.https.HttpsError("invalid-argument", "Rider and action are required.");
  }
  const db = getFirestore();
  const event = {
    riderId,
    adminId: actor.uid,
    adminEmail: actor.email || null,
    action,
    previousStatus: clean(data.previousStatus),
    newStatus: clean(data.newStatus),
    note: clean(data.note),
    createdAt: FieldValue.serverTimestamp(),
  };
  const ref = await db.collection("riderAdminEvents").add(event);
  await writeAudit(db, actor, {
    actionType: `rider_event_${action}`,
    recordType: "riderAdminEvents",
    recordId: ref.id,
    reason: requireReason(data),
  }, {}, event);
  return {ok: true, eventId: ref.id};
});

exports.adminResolveMessageReport = adminCallable(async (data, context) => {
  const actor = await resolveActor(context);
  requireSupport(actor);
  const id = clean(data.reportId);
  const status = lower(data.status);
  if (!id || !status) {
    throw new functions.https.HttpsError("invalid-argument", "Message report and status are required.");
  }
  const db = getFirestore();
  const ref = db.collection("messageReports").doc(id);
  const snap = await ref.get();
  const before = snap.exists ? snap.data() : {};
  const patch = {
    status,
    reviewStatus: status,
    resolvedAt: FieldValue.serverTimestamp(),
    resolvedBy: actor.label,
    adminResolution: status,
    updatedAt: FieldValue.serverTimestamp(),
  };
  await ref.set(patch, {merge: true});
  await writeAudit(db, actor, {
    actionType: `message_report_${status}`,
    recordType: "messageReports",
    recordId: id,
    reason: requireReason(data),
  }, before, patch);
  return {ok: true};
});

exports._private = {resolveActor, resolveAdminAccess, queryAdminPage, saveGiftRequestEditor, requestGiftRecurringRecovery, writeAudit};
