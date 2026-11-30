/* eslint-disable require-jsdoc */
const functions = require("firebase-functions/v1");
const {getFirestore} = require("firebase-admin/firestore");
const {
  ROLE_ALIASES,
  tokenRoles,
  normalizeRole,
  permissionsForRoles,
  hasPermission,
} = require("./admin-permissions");
const ADMIN_ROLES = new Set(Object.keys(ROLE_ALIASES));

function hasAdminClaim(token = {}) {
  return tokenRoles(token).length > 0;
}

function requireAdmin(context, message = "Administrator access is required.") {
  if (!context || !context.auth || !context.auth.uid) {
    throw new functions.https.HttpsError("unauthenticated", "Sign in first.");
  }
  if (!hasAdminClaim(context.auth.token || {})) {
    throw new functions.https.HttpsError("permission-denied", message);
  }
  return context.auth.uid;
}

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
  const docRoles = records
      .filter((record) => `${record.status || "active"}`.trim().toLowerCase() !== "inactive")
      .flatMap((record) => [
        record.role,
        record.adminRole,
        ...(Array.isArray(record.roles) ? record.roles : []),
      ])
      .map(normalizeRole)
      .filter(Boolean);
  const roles = [...new Set([...tokenRoles(context.auth.token || {}), ...docRoles])];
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

module.exports = {
  ADMIN_ROLES,
  hasAdminClaim,
  requireAdmin,
  resolveAdminActor,
};
