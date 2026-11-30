/* eslint-disable max-len, require-jsdoc */
const functions = require("firebase-functions/v1");
const {adminCallable} = require("./admin-permissions");
const {getFirestore, FieldValue} = require("firebase-admin/firestore");
const {getStorage} = require("firebase-admin/storage");
const {resolveAdminActor} = require("./admin-role-authority");

const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_BYTES = 10 * 1024 * 1024;

function text(value) {
  return `${value || ""}`.trim();
}

async function requireIrisAdmin(context) {
  return resolveAdminActor(context, {
    permission: "deliveries.manage",
    message: "IRIS administrator access is required.",
  });
}

function identifiers(data) {
  const itemId = text(data && data.itemId);
  const storagePath = text(data && data.storagePath);
  if (!itemId || !/^[A-Za-z0-9_-]{1,160}$/.test(itemId)) {
    throw new functions.https.HttpsError("invalid-argument", "A valid itemId is required.");
  }
  if (storagePath && !storagePath.startsWith(`irisReferenceImages/${itemId}/`)) {
    throw new functions.https.HttpsError("invalid-argument", "The reference image path does not match the IRIS item.");
  }
  return {itemId, storagePath};
}

async function signedPreview(storagePath) {
  const [url] = await getStorage().bucket().file(storagePath).getSignedUrl({
    version: "v4",
    action: "read",
    expires: Date.now() + 15 * 60 * 1000,
  });
  return url;
}

exports.getIrisReferenceImage = adminCallable(async (data, context) => {
  await requireIrisAdmin(context);
  const {itemId} = identifiers(data);
  const snapshot = await getFirestore().collection("irisReferenceImages").doc(itemId).get();
  if (!snapshot.exists || snapshot.data().deleted === true) {
    return {exists: false, itemId};
  }
  const record = snapshot.data();
  return {
    exists: true,
    itemId,
    fileName: record.fileName || null,
    contentType: record.contentType || null,
    size: record.size || null,
    uploadedAt: record.uploadedAt || null,
    updatedAt: record.updatedAt || null,
    previewUrl: await signedPreview(record.storagePath),
  };
});

exports.finalizeIrisReferenceImage = adminCallable(async (data, context) => {
  const {uid: adminId} = await requireIrisAdmin(context);
  const {itemId, storagePath} = identifiers(data);
  if (!storagePath) {
    throw new functions.https.HttpsError("invalid-argument", "storagePath is required.");
  }
  const file = getStorage().bucket().file(storagePath);
  const [metadata] = await file.getMetadata().catch(() => {
    throw new functions.https.HttpsError("not-found", "The uploaded reference image was not found.");
  });
  const contentType = text(metadata.contentType).toLowerCase();
  const size = Number(metadata.size || 0);
  if (!ALLOWED_TYPES.has(contentType) || size <= 0 || size > MAX_BYTES) {
    await file.delete({ignoreNotFound: true}).catch(() => null);
    throw new functions.https.HttpsError("invalid-argument", "Use a JPG, PNG, or WebP image no larger than 10 MB.");
  }

  const db = getFirestore();
  const reference = db.collection("irisReferenceImages").doc(itemId);
  let previousPath = "";
  let action = "iris_reference_image_uploaded";
  await db.runTransaction(async (transaction) => {
    const existing = await transaction.get(reference);
    const previous = existing.exists ? existing.data() : {};
    previousPath = text(previous.storagePath);
    if (previousPath && previous.deleted !== true && previousPath !== storagePath) {
      action = "iris_reference_image_replaced";
    }
    const generation = text(metadata.generation) || `${Date.now()}`;
    transaction.set(reference, {
      itemId,
      storagePath,
      fileName: storagePath.split("/").pop(),
      contentType,
      size,
      generation,
      deleted: false,
      uploadedBy: adminId,
      uploadedAt: previousPath ? previous.uploadedAt || FieldValue.serverTimestamp() : FieldValue.serverTimestamp(),
      updatedBy: adminId,
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    transaction.set(db.collection("adminAuditLogs").doc(`iris_reference_${itemId}_${generation}`), {
      adminUserId: adminId,
      actionType: action,
      recordType: "irisReferenceImages",
      recordId: itemId,
      previousStoragePath: previousPath || null,
      storagePath,
      contentType,
      size,
      createdAt: FieldValue.serverTimestamp(),
    });
  });
  if (previousPath && previousPath !== storagePath) {
    await getStorage().bucket().file(previousPath).delete({ignoreNotFound: true}).catch(() => null);
  }
  return {success: true, itemId, action, previewUrl: await signedPreview(storagePath)};
});

exports.deleteIrisReferenceImage = adminCallable(async (data, context) => {
  const {uid: adminId} = await requireIrisAdmin(context);
  const {itemId} = identifiers(data);
  const reason = text(data && data.reason);
  const expectedGeneration = text(data && data.expectedGeneration);
  const expectedStoragePath = text(data && data.expectedStoragePath);
  if (!reason || reason.length > 500) {
    throw new functions.https.HttpsError("invalid-argument", "A removal reason of 1-500 characters is required.");
  }
  const db = getFirestore();
  const reference = db.collection("irisReferenceImages").doc(itemId);
  const claim = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(reference);
    if (!snapshot.exists) return {missing: true};
    const record = snapshot.data();
    const generation = text(record.generation) || "legacy";
    const stableAuditRef = db.collection("adminAuditLogs")
        .doc(`iris_reference_delete_${itemId}_${generation}`);
    const priorAudit = await transaction.get(stableAuditRef);
    if (record.deleted === true && record.deletionStatus === "completed") {
      return {duplicate: true};
    }
    if ((record.deletionReason && record.deletionReason !== reason) ||
        (priorAudit.exists && priorAudit.data().reason && priorAudit.data().reason !== reason)) {
      throw new functions.https.HttpsError("already-exists", "This removal request is already recorded with a different reason.");
    }
    const storagePath = text(record.storagePath || (priorAudit.exists && priorAudit.data().previousStoragePath));
    if ((expectedGeneration && expectedGeneration !== generation) ||
        (expectedStoragePath && expectedStoragePath !== storagePath)) {
      throw new functions.https.HttpsError("failed-precondition", "The reference image changed after confirmation. Refresh the image record and review it again.");
    }
    if (!storagePath || !storagePath.startsWith(`irisReferenceImages/${itemId}/`)) {
      throw new functions.https.HttpsError("failed-precondition", "The stored image path is missing or does not match this IRIS item.");
    }
    transaction.set(reference, {
      deleted: true,
      deletionStatus: "pending",
      deletedBy: adminId,
      deletionReason: reason,
      deletedAt: record.deletedAt || FieldValue.serverTimestamp(),
      updatedBy: adminId,
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    transaction.set(stableAuditRef, {
      adminUserId: adminId,
      actionType: "iris_reference_image_deleted",
      recordType: "irisReferenceImages",
      recordId: itemId,
      previousStoragePath: storagePath,
      generation,
      reason: priorAudit.exists ? priorAudit.data().reason || reason : reason,
      status: "pending",
      createdAt: priorAudit.exists ? priorAudit.data().createdAt || FieldValue.serverTimestamp() : FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    return {storagePath, generation, stableAuditRef};
  });
  if (claim.missing || claim.duplicate) {
    return {success: true, duplicate: true, itemId};
  }
  try {
    await getStorage().bucket().file(claim.storagePath).delete({ignoreNotFound: true});
    await db.runTransaction(async (transaction) => {
      const current = await transaction.get(reference);
      transaction.set(claim.stableAuditRef, {
        status: "completed",
        completedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      }, {merge: true});
      if (current.exists && text(current.data().generation) === claim.generation &&
          text(current.data().storagePath) === claim.storagePath) {
        transaction.set(reference, {
          deletionStatus: "completed",
          deleted: true,
          updatedAt: FieldValue.serverTimestamp(),
        }, {merge: true});
      }
    });
    return {success: true, duplicate: false, itemId};
  } catch (error) {
    await claim.stableAuditRef.set({
      status: "failed",
      failureRecordedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true}).catch(() => null);
    await reference.get().then((snapshot) => {
      if (snapshot.exists && text(snapshot.data().generation) === claim.generation) {
        return reference.set({deletionStatus: "failed", updatedAt: FieldValue.serverTimestamp()}, {merge: true});
      }
      return null;
    }).catch(() => null);
    throw new functions.https.HttpsError("internal", "The image is hidden from IRIS, but storage removal needs a retry. The audit records the cleanup status.");
  }
});
