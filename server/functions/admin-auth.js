/* eslint-disable require-jsdoc */
const functions = require("firebase-functions/v1");
const {resolveAdminActor} = require("./admin-role-authority");
const {ROLE_ALIASES, tokenRoles} = require("./admin-permissions");
const ADMIN_ROLES = new Set(Object.keys(ROLE_ALIASES));

function hasAdminClaim(token = {}) {
  return tokenRoles(token).length > 0;
}

async function requireAdmin(context, message = "Administrator access is required.", {db} = {}) {
  if (!context || !context.auth || !context.auth.uid) {
    throw new functions.https.HttpsError("unauthenticated", "Sign in first.");
  }
  // Resolve against the authoritative record so a revoked Firestore role
  // takes effect immediately, even when the caller still has an old claim.
  await resolveAdminActor(context, {message, db});
  return context.auth.uid;
}

module.exports = {
  ADMIN_ROLES,
  hasAdminClaim,
  requireAdmin,
};
