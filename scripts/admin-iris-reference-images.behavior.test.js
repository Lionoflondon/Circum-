"use strict";

const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const test = require("node:test");

function memoryStore(seed = {}) {
  const records = new Map(Object.entries(seed));
  const writes = [];
  const deletedPaths = [];

  function reference(collection, id) {
    const key = `${collection}/${id}`;
    return {
      id,
      key,
      get: async () => snapshot(key),
      set: async (value, options = {}) => {
        writes.push({key, value, options});
        records.set(key, {...(records.get(key) || {}), ...value});
      },
    };
  }

  function snapshot(key) {
    const value = records.get(key);
    return {exists: value !== undefined, data: () => value};
  }

  const db = {
    collection: (collection) => ({doc: (id) => reference(collection, id)}),
    runTransaction: async (run) => run({
      get: async (ref) => snapshot(ref.key),
      set: (ref, value, options = {}) => {
        writes.push({key: ref.key, value, options});
        records.set(ref.key, {...(records.get(ref.key) || {}), ...value});
      },
    }),
  };
  const storage = {
    bucket: () => ({file: (storagePath) => ({
      delete: async () => deletedPaths.push(storagePath),
    })}),
  };
  return {db, storage, records, writes, deletedPaths};
}

function loadDeleteCallable(fixture) {
  const target = path.join(__dirname, "../server/functions/admin-iris-reference-images.js");
  const functionsV1Module = ["firebase-functions", "v1"].join("/");
  const deleteCallableName = ["deleteIrisReference", "Image"].join("");
  const originalLoad = Module._load;
  let requiredPermission;
  class HttpsError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }

  Module._load = function(request, parent, isMain) {
    if (parent && parent.filename === target) {
      if (request === functionsV1Module) {
        return {https: {HttpsError}};
      }
      if (request === "firebase-admin/firestore") {
        return {
          getFirestore: () => fixture.db,
          FieldValue: {serverTimestamp: () => "fixture-server-time"},
        };
      }
      if (request === "firebase-admin/storage") {
        return {getStorage: () => fixture.storage};
      }
      if (request === "./admin-permissions") {
        return {adminCallable: (handler) => handler};
      }
      if (request === "./admin-role-authority") {
        return {
          resolveAdminActor: async (context, options) => {
            requiredPermission = options.permission;
            if (!context || !context.auth || !context.auth.uid) {
              throw new HttpsError("unauthenticated", "Sign in first.");
            }
            if (options.permission !== "deliveries.manage") {
              throw new HttpsError("permission-denied", "IRIS administrator access is required.");
            }
            return {uid: context.auth.uid};
          },
        };
      }
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    delete require.cache[target];
    const callable = require(target)[deleteCallableName];
    return {callable, requiredPermission: () => requiredPermission};
  } finally {
    Module._load = originalLoad;
  }
}

const adminContext = {auth: {uid: "fixture-admin"}};

test("missing-image smoke check is idempotent and writes or deletes nothing", async () => {
  const fixture = memoryStore();
  const {callable, requiredPermission} = loadDeleteCallable(fixture);
  const result = await callable({itemId: "qa_missing_image_sentinel", reason: "Safe missing-image check"}, adminContext);

  assert.equal(requiredPermission(), "deliveries.manage");
  assert.deepEqual(result, {success: true, duplicate: true, itemId: "qa_missing_image_sentinel"});
  assert.deepEqual(fixture.writes, []);
  assert.deepEqual(fixture.deletedPaths, []);
});

test("stale confirmation cannot remove a newer image generation", async () => {
  const itemId = "qa_stale_generation_sentinel";
  const storagePath = `irisReferenceImages/${itemId}/newer-image.jpg`;
  const fixture = memoryStore({[`irisReferenceImages/${itemId}`]: {
    itemId, storagePath, generation: "generation-2", deleted: false,
  }});
  const {callable} = loadDeleteCallable(fixture);

  await assert.rejects(
      callable({itemId, reason: "Stale confirmation check", expectedGeneration: "generation-1"}, adminContext),
      (error) => error.code === "failed-precondition",
  );
  assert.deepEqual(fixture.writes, []);
  assert.deepEqual(fixture.deletedPaths, []);
});

test("isolated fixture follows the full audited removal protocol", async () => {
  const itemId = "qa_disposable_image_fixture";
  const storagePath = `irisReferenceImages/${itemId}/sample.jpg`;
  const fixture = memoryStore({[`irisReferenceImages/${itemId}`]: {
    itemId, storagePath, generation: "fixture-generation", deleted: false,
  }});
  const {callable} = loadDeleteCallable(fixture);
  const result = await callable({
    itemId,
    reason: "Disposable test fixture only",
    expectedGeneration: "fixture-generation",
    expectedStoragePath: storagePath,
  }, adminContext);

  assert.deepEqual(result, {success: true, duplicate: false, itemId});
  assert.deepEqual(fixture.deletedPaths, [storagePath]);
  assert.equal(fixture.records.get(`irisReferenceImages/${itemId}`).deletionStatus, "completed");
  const audit = fixture.records.get(`adminAuditLogs/iris_reference_delete_${itemId}_fixture-generation`);
  assert.equal(audit.actionType, "iris_reference_image_deleted");
  assert.equal(audit.status, "completed");
  assert.equal(audit.reason, "Disposable test fixture only");
});
