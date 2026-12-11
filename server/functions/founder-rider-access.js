"use strict";
const functions = require("firebase-functions/v1");
const {getAuth} = require("firebase-admin/auth");
const {getFirestore, FieldValue} = require("firebase-admin/firestore");
const {resolveAdminActor} = require("./admin-role-authority");

const FOUNDER_RIDER_UID = "T2eV6PQucdUKmwSipEn2NAn4N9z1";
function assertFounderTarget(uid) {
  if (uid !== FOUNDER_RIDER_UID) throw new functions.https.HttpsError("permission-denied", "Founder Rider access is restricted to the authorised UID.");
}
function setFounderRiderAccess() {
  return functions.https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError("permission-denied", "Admin access is required.");
    const actor = await resolveAdminActor(context);
    if (!actor.roles.some((role) => ["super_admin", "operations_admin"].includes(role))) {
      throw new functions.https.HttpsError("permission-denied", "Admin access is required.");
    }
    const uid = `${data && data.uid || ""}`;
    assertFounderTarget(uid);
    const enabled = data && data.enabled === true;
    const user = await getAuth().getUser(uid);
    const claims = {...(user.customClaims || {})};
    if (enabled) claims.founderRider = true; else delete claims.founderRider;
    await getAuth().setCustomUserClaims(uid, claims);
    await getFirestore().collection("founderRiderAccessAudit").add({uid, enabled, actorUid: context.auth.uid, reason: `${data && data.reason || "Founder Rider access update"}`, createdAt: FieldValue.serverTimestamp(), mechanism: "firebase_auth_custom_claim"});
    return {success: true, uid, enabled};
  });
}
module.exports = {FOUNDER_RIDER_UID, assertFounderTarget, setFounderRiderAccess};
