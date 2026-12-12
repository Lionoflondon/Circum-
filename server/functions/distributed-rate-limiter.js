/* eslint-disable require-jsdoc, max-len */
"use strict";

const crypto = require("node:crypto");

function createFirestoreRateLimiter({
  db,
  now = Date.now,
  limit = 30,
  windowMs = 60000,
  collection = "circumRequestRateLimits",
} = {}) {
  if (!db || typeof db.runTransaction !== "function") throw new TypeError("A Firestore database is required.");
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(windowMs) || windowMs < 1) {
    throw new TypeError("A positive integer limit and window are required.");
  }
  return async (key) => {
    const timestamp = now();
    const id = crypto.createHash("sha256").update(`${collection}\0${String(key)}`).digest("hex");
    const ref = db.collection(collection).doc(id);
    return db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      const record = snapshot.exists ? snapshot.data() || {} : {};
      const startedAt = Number(record.windowStartedAtMillis);
      const count = Number(record.count);
      const sameWindow = Number.isSafeInteger(startedAt) &&
        timestamp >= startedAt && timestamp - startedAt < windowMs &&
        Number.isSafeInteger(count) && count >= 0;
      if (sameWindow && count >= limit) return false;
      transaction.set(ref, {
        windowStartedAtMillis: sameWindow ? startedAt : timestamp,
        count: sameWindow ? count + 1 : 1,
        expiresAt: new Date(timestamp + (windowMs * 2)),
      });
      return true;
    });
  };
}

module.exports = {createFirestoreRateLimiter};
