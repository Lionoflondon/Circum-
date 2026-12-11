/* eslint-disable require-jsdoc, max-len */
const functions = require("firebase-functions");
const {getFirestore} = require("firebase-admin/firestore");
const {
  tokenRoles,
  normalizeRole,
  permissionsForRoles,
  hasPermission,
} = require("./admin-permissions");

async function resolveAdminActor(context, {
  permission = null,
  message = "Administrator access is required.",
  allowMissingRole = false,
  db = getFirestore(),
} = {}) {
  if (!context || !context.auth || !context.auth.uid) {
    throw new functions.https.HttpsError("unauthenticated", "Sign in first.");
  }
  const uid = context.auth.uid;
  const email = `${context.auth.token && context.auth.token.email || ""}`.trim().toLowerCase();
  const uidDoc = await db.collection("adminUsers").doc(uid).get();
  const emailDoc = email ? await db.collection("adminUsers").doc(email).get() : null;
  const records = [uidDoc.exists ? uidDoc.data() : null, emailDoc && emailDoc.exists ? emailDoc.data() : null].filter(Boolean);
  // A revocation in Firestore must override claims already minted into an
  // ID token. Otherwise an inactive account remains privileged until token
  // expiry (or longer if a client keeps refreshing a stale custom claim).
  const revoked = records.some((record) =>
    ["inactive", "disabled", "deactivated", "suspended"].includes(
        `${record.status || "active"}`.trim().toLowerCase(),
    ),
  );
  const docRoles = records
      .filter((record) => !revoked && `${record.status || "active"}`.trim().toLowerCase() !== "inactive")
      .flatMap((record) => [
        record.role,
        record.adminRole,
        ...(Array.isArray(record.roles) ? record.roles : []),
      ])
      .map(normalizeRole)
      .filter(Boolean);
  // Once a matching admin record exists, its role is authoritative. Unioning
  // it with token claims lets a downgraded admin retain the old role.
  const roles = revoked ? [] : [...new Set(records.length ? docRoles : tokenRoles(context.auth.token || {}))];
  if (!roles.length && !allowMissingRole) {
    throw new functions.https.HttpsError("permission-denied", message);
  }
  if (permission && !hasPermission(roles, permission)) {
    throw new functions.https.HttpsError("permission-denied", message);
  }
  return {
    uid,
    email,
    roles,
    permissions: permissionsForRoles(roles),
    label: email || uid,
  };
}

module.exports = {resolveAdminActor};
