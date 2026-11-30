/* eslint-disable max-len, require-jsdoc, quote-props */
const functions = require("firebase-functions/v1");
const {getFirestore, FieldValue} = require("firebase-admin/firestore");
const {
  classifyIris,
  createLearningSnapshot,
  customerSafeIris,
  privateIris,
} = require("./iris-core");
const {resolveAdminActor} = require("./admin-role-authority");

const IRIS_ADJUDICATION_DECISIONS = new Set([
  "allowed", "referral_required", "unsupported", "prohibited",
]);

async function requireIrisAdmin(context) {
  return resolveAdminActor(context, {
    permission: "deliveries.manage",
    message: "IRIS administrator access is required.",
  });
}

async function loadLearningExamples(description) {
  const text = `${description || ""}`.trim();
  if (!text) return [];
  const snapshot = await getFirestore().collection("history")
      .where("iris.learningSnapshot.version", "==", "v1")
      .limit(40)
      .get();
  return snapshot.docs.map((doc) => ({id: doc.id, ...doc.data()}));
}

const analyseIris = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated",
        "User must be authenticated to call Iris.");
  }
  const completedExamples = await loadLearningExamples(data.description || data.packageDescription);
  return customerSafeIris(classifyIris({...data, completedExamples}));
});

const adjudicateIris = functions.https.onCall(async (data, context) => {
  const actor = await requireIrisAdmin(context);
  const adminUid = actor.uid;
  const {requestId, decision, finalCategory, finalWeightBand, finalHandlingFlags, reason, referralType, serviceabilityStatus} = data;
  const cleanRequestId = `${requestId || ""}`.trim();
  const cleanReason = `${reason || ""}`.trim();
  if (!cleanRequestId || !IRIS_ADJUDICATION_DECISIONS.has(decision) || !cleanReason || cleanReason.length > 500) {
    throw new functions.https.HttpsError("invalid-argument",
        "requestId, a supported decision, and a reason of 1-500 characters are required.");
  }
  const db = getFirestore();
  const snapshot = await db.collection("deliveryRequests").where("requestId", "==", cleanRequestId).limit(1).get();
  if (snapshot.empty) {
    throw new functions.https.HttpsError("not-found", "Delivery request not found.");
  }
  const doc = snapshot.docs[0];
  const adjudication = {
    adminUserId: adminUid,
    createdBy: adminUid,
    updatedBy: adminUid,
    decision,
    finalCategory: finalCategory || null,
    finalWeightBand: finalWeightBand || null,
    finalHandlingFlags: finalHandlingFlags || [],
    reason: cleanReason,
    referralType: referralType || null,
    createdAt: FieldValue.serverTimestamp(),
  };
  const privateRef = db.collection("irisPrivate").doc(cleanRequestId);
  const referralRef = db.collection("irisReferrals").doc(cleanRequestId);
  const auditRef = db.collection("adminAuditLogs").doc();
  await db.runTransaction(async (transaction) => {
    const [deliverySnapshot, referralSnapshot] = await transaction.getAll(doc.ref, referralRef);
    if (!deliverySnapshot.exists) {
      throw new functions.https.HttpsError("not-found", "Delivery request no longer exists.");
    }
    const now = FieldValue.serverTimestamp();
    const deliveryUpdate = {
      irisReviewStatus: decision,
      irisReviewedBy: adminUid,
      irisReviewedAt: now,
      irisReviewReason: cleanReason,
      updatedAt: now,
    };
    if (decision === "unsupported" || decision === "prohibited" || decision === "referral_required") {
      deliveryUpdate.status = decision;
      deliveryUpdate.matchingStatus = "blocked";
    }
    transaction.set(doc.ref, deliveryUpdate, {merge: true});
    transaction.set(privateRef, {
      requestId: cleanRequestId,
      "verification.adjudication": adjudication,
      ...(serviceabilityStatus ? {serviceabilityOverride: {
        status: serviceabilityStatus,
        reasonCodes: ["admin_override"],
      }} : {}),
      updatedAt: now,
    }, {merge: true});
    if (decision === "referral_required") {
      transaction.set(referralRef, {
        requestId: cleanRequestId,
        referralType: referralType || "specialist",
        status: "open",
        decision,
        reason: cleanReason,
        source: "admin_adjudication",
        createdBy: referralSnapshot.exists ? referralSnapshot.data().createdBy || adminUid : adminUid,
        updatedBy: adminUid,
        createdAt: referralSnapshot.exists ? referralSnapshot.data().createdAt || now : now,
        updatedAt: now,
        resolvedAt: FieldValue.delete(),
        resolvedBy: FieldValue.delete(),
      }, {merge: true});
    } else if (referralSnapshot.exists) {
      transaction.set(referralRef, {
        status: "resolved",
        decision,
        reason: cleanReason,
        updatedBy: adminUid,
        updatedAt: now,
        resolvedBy: adminUid,
        resolvedAt: now,
      }, {merge: true});
    }
    transaction.create(auditRef, {
      adminUserId: adminUid,
      actorUid: adminUid,
      actionType: "iris_adjudication",
      recordType: "deliveryRequests",
      recordId: cleanRequestId,
      newValue: {decision, finalCategory, finalWeightBand, finalHandlingFlags, referralType, serviceabilityStatus},
      reason: cleanReason,
      createdAt: now,
    });
  });
  return {ok: true, requestId: cleanRequestId, adjudication};
});

async function writeLearningSnapshotForRequest(requestId, completedAt) {
  const db = getFirestore();
  const snapshot = await db.collection("deliveryRequests").where("requestId", "==", requestId).limit(1).get();
  if (snapshot.empty) return null;
  const doc = snapshot.docs[0];
  const data = doc.data();
  const iris = data.iris || classifyIris({
    description: data.packageDescription,
    declaredWeightText: data.weight,
    distanceMiles: 0,
    speed: data.speed,
  });
  const privateSnapshot = await db.collection("irisPrivate").doc(requestId).get();
  const privateData = privateSnapshot.exists ? privateSnapshot.data() : {};
  const learningSnapshot = createLearningSnapshot({
    ...iris,
    verification: privateData.verification || {},
  }, {...data, completedAt});
  await doc.ref.set({updatedAt: FieldValue.serverTimestamp()}, {merge: true});
  await db.collection("irisPrivate").doc(requestId).set({
    requestId,
    learningSnapshot,
    updatedAt: FieldValue.serverTimestamp(),
  }, {merge: true});
  return learningSnapshot;
}

module.exports = {
  analyseIris,
  adjudicateIris,
  writeLearningSnapshotForRequest,
  customerSafeIris,
  privateIris,
  _private: {loadLearningExamples},
};
