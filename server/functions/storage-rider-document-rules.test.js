/* eslint-disable max-len */
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} = require("@firebase/rules-unit-testing");

let testEnv;

test.before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: "circum-rider-storage-rules-test",
    firestore: {
      rules: fs.readFileSync(path.join(__dirname, "..", "..", "firestore.rules"), "utf8"),
    },
    storage: {
      rules: fs.readFileSync(path.join(__dirname, "..", "..", "storage.rules"), "utf8"),
    },
  });
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await context.firestore().doc("adminUsers/suspended-admin").set({role: "super_admin", status: "suspended"});
    await context.firestore().doc("adminUsers/downgraded-admin").set({role: "support_agent", status: "active"});
    await context.firestore().doc("adminUsers/super-admin").set({role: "super_admin", status: "active"});
    await context.firestore().doc("adminUsers/dual-record-admin").set({role: "operations_admin", status: "active"});
    await context.firestore().doc("adminUsers/dual@example.invalid").set({role: "support_agent", status: "active"});
    await context.storage().ref("riderDocuments/rider-a/review.jpg").put(Buffer.from("synthetic image"), {
      contentType: "image/jpeg",
    });
  });
});

test.after(async () => testEnv.cleanup());

async function assertClientUploadDenied(context, storagePath) {
  const storage = context.storage();
  await assertFails(storage.ref(storagePath).put(Buffer.from("test"), {
    contentType: "image/jpeg",
  }));
}

test("Rider cannot directly upload protected document binaries", async () => {
  const rider = testEnv.authenticatedContext("rider-a");
  await assertClientUploadDenied(rider, "riderDocuments/rider-a/front.jpg");
  await assertClientUploadDenied(rider, "rider_document_chunks/rider-a/upload-key/primary_hash_0");
  await assertClientUploadDenied(rider, "rider_documents/rider-a/forged.pdf");
  await assertClientUploadDenied(rider, "riders/rider-a/documents/back.jpg");
  await assertClientUploadDenied(rider, "vehicleDocuments/rider-a/logbook.pdf");
});

test("Rider cannot upload another Rider's document or use the legacy path", async () => {
  const rider = testEnv.authenticatedContext("rider-a");
  await assertClientUploadDenied(rider, "riderDocuments/rider-b/front.jpg");
  await assertClientUploadDenied(rider, "riders/rider-b/documents/back.jpg");
  await assertClientUploadDenied(rider, "verification-photos/rider-a/front.jpg");
});

test("Unauthenticated clients cannot upload Rider documents", async () => {
  const anonymous = testEnv.unauthenticatedContext();
  await assertClientUploadDenied(anonymous, "riderDocuments/rider-a/front.jpg");
  await assertClientUploadDenied(anonymous, "vehicleDocuments/rider-a/document.pdf");
});

test("suspended admin record denies Storage access despite a stale super-admin claim", async () => {
  const suspended = testEnv.authenticatedContext("suspended-admin", {adminRole: "super_admin"}).storage();
  await assertFails(suspended.ref("riderDocuments/rider-a/review.jpg").getDownloadURL());
  await assertClientUploadDenied(testEnv.authenticatedContext("suspended-admin", {adminRole: "super_admin"}), "riderDocuments/rider-a/forged.jpg");
});

test("Storage enforces the authoritative downgraded role for super-admin-only deletion", async () => {
  const downgraded = testEnv.authenticatedContext("downgraded-admin", {adminRole: "super_admin"}).storage();
  await assertFails(downgraded.ref("riderDocuments/rider-a/review.jpg").delete());
});

test("Storage denies role claims without an Admin record and conflicting duplicate records", async () => {
  const claimsOnly = testEnv.authenticatedContext("claims-only", {adminRole: "super_admin"}).storage();
  await assertFails(claimsOnly.ref("riderDocuments/rider-a/review.jpg").getDownloadURL());
  const conflicting = testEnv.authenticatedContext("dual-record-admin", {
    email: "dual@example.invalid",
    adminRole: "super_admin",
  }).storage();
  await assertFails(conflicting.ref("riderDocuments/rider-a/review.jpg").getDownloadURL());
});

test("Rider profile photos enforce the canonical 10 MiB owner-only contract", async () => {
  const rider = testEnv.authenticatedContext("rider-a");
  const storage = rider.storage();
  const tenMiB = Buffer.alloc(10 * 1024 * 1024);

  await assertSucceeds(storage.ref("rider-profiles/rider-a/profile.jpg").put(
    tenMiB,
    {contentType: "image/jpeg"},
  ));
  await assertFails(storage.ref("rider-profiles/rider-a/profile.jpg").put(
    Buffer.alloc((10 * 1024 * 1024) + 1),
    {contentType: "image/jpeg"},
  ));
  await assertFails(storage.ref("rider-profiles/rider-b/profile.jpg").put(
    Buffer.from("test"),
    {contentType: "image/jpeg"},
  ));
  await assertFails(storage.ref("rider-profiles/rider-a/profile.jpg").put(
    Buffer.from("test"),
    {contentType: "application/pdf"},
  ));
});
test("Gift voice owner can upload and read canonical m4a while other users cannot", async () => {
  const owner = testEnv.authenticatedContext("sender-a").storage();
  const other = testEnv.authenticatedContext("sender-b").storage();
  const path = "gift_requests/sender-a_1784583541000/voice/original.m4a";

  await assertSucceeds(owner.ref(path).put(Buffer.from("audio"), {
    contentType: "audio/mp4",
  }));
  await assertSucceeds(owner.ref(path).getDownloadURL());
  await assertFails(other.ref(path).getDownloadURL());
  await assertFails(other.ref(path).put(Buffer.from("forged"), {
    contentType: "audio/mp4",
  }));
});

test("Gift voice storage rejects unsupported MIME and oversized uploads", async () => {
  const owner = testEnv.authenticatedContext("sender-a").storage();
  const base = "gift_requests/sender-a_1784583541001/voice";

  await assertFails(owner.ref(`${base}/invalid.m4a`).put(Buffer.from("audio"), {
    contentType: "application/octet-stream",
  }));
  await assertFails(owner.ref(`${base}/oversized.m4a`).put(
      Buffer.alloc((60 * 1024 * 1024) + 1),
      {contentType: "audio/mp4"},
  ));
});
