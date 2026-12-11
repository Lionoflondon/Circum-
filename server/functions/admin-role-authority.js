/* eslint-disable require-jsdoc, max-len */
const functions = require("firebase-functions");
const {getFirestore} = require("firebase-admin/firestore");
const {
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
  const snapshots = [uidDoc, emailDoc].filter(Boolean);
  const records = snapshots.filter((snapshot) => snapshot.exists).map((snapshot) => snapshot.data());
  // Firestore records are the sole authority. Stale token claims must never
  // restore access after suspension, downgrade, or record deletion.
  const revoked = !records.length || records.some((record) =>
    `${record.status || ""}`.trim().toLowerCase() !== "active");
  const roleSets = records.map((record) => new Set([
        record.role,
        record.adminRole,
        ...(Array.isArray(record.roles) ? record.roles : []),
      ].map(normalizeRole).filter(Boolean)));
  // When UID and email records both exist, grant only roles present in both.
  const roles = revoked ? [] : [...(roleSets[0] || [])].filter((role) => roleSets.every((roleSet) => roleSet.has(role)));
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
