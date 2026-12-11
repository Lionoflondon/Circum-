"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
const {initializeApp, deleteApp} = require("firebase-admin/app");
const {getFirestore} = require("firebase-admin/firestore");
const {createFirestoreRateLimiter} = require("./distributed-rate-limiter");

const projectId = process.env.GCLOUD_PROJECT || "demo-circum-rate-limiter";
const app = initializeApp({projectId}, `rate-limiter-emulator-${process.pid}`);
const db = getFirestore(app);
const collection = `rateLimiterTest_${process.pid}`;
const testKey = "synthetic-uid:synthetic-operation";
const documentId = crypto.createHash("sha256").update(`${collection}\0${testKey}`).digest("hex");

test.after(async () => {
  await db.collection(collection).doc(documentId).delete();
  await deleteApp(app);
});

test("Firestore emulator serializes concurrent rate-limit claims and resets the window", async () => {
  let now = 1000;
  const limiter = createFirestoreRateLimiter({db, collection, now: () => now, limit: 1, windowMs: 60000});
  const concurrent = await Promise.all([limiter(testKey), limiter(testKey)]);
  assert.equal(concurrent.filter(Boolean).length, 1);
  assert.equal(await limiter(testKey), false);
  now = 61000;
  assert.equal(await limiter(testKey), true);
  const record = (await db.collection(collection).doc(documentId).get()).data();
  assert.equal(record.count, 1);
  assert.equal(record.windowStartedAtMillis, now);
});
