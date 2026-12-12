/* eslint-disable max-len */
/* eslint-disable require-jsdoc */
const test = require("node:test");
const assert = require("node:assert/strict");
const {hasAdminClaim, requireAdmin} = require("./admin-auth");

function fakeDb(records = {}) {
  return {
    collection: (name) => ({
      doc: (id) => ({
        get: async () => {
          const value = records[`${name}/${id}`];
          return {exists: value !== undefined, data: () => value};
        },
      }),
    }),
  };
}

function context(token, uid = "actor-uid") {
  return {auth: {uid, token}};
}

test("admin callable guard rejects unauthenticated callers", async () => {
  await assert.rejects(
      requireAdmin({}, undefined, {db: fakeDb()}),
      (error) => error.code === "unauthenticated",
  );
});

test("admin callable guard rejects ordinary and unrelated roles", async () => {
  for (const token of [
    {},
    {role: "sender"},
    {role: "rider"},
    {roles: ["sender", "rider"]},
  ]) {
    assert.equal(hasAdminClaim(token), false);
    await assert.rejects(
        requireAdmin(context(token), undefined, {db: fakeDb()}),
        (error) => error.code === "permission-denied",
    );
  }
});

test("admin callable guard requires a matching authoritative record", async () => {
  const claims = [
    [{admin: true}, "operations_admin"],
    [{superAdmin: true}, "super_admin"],
    [{super_admin: true}, "super_admin"],
    [{adminRole: "admin"}, "operations_admin"],
    [{role: "super_admin"}, "super_admin"],
    [{roles: ["operations_admin"]}, "operations_admin"],
    [{adminRole: "support_agent"}, "support_agent"],
    [{adminRole: "customer_support"}, "support_agent"],
    [{role: "finance_admin"}, "finance_admin"],
    [{roles: ["driver_manager"]}, "rider_reviewer"],
    [{roles: ["sender", "ADMIN"]}, "operations_admin"],
  ];
  for (const [token, role] of claims) {
    assert.equal(hasAdminClaim(token), true);
    const db = fakeDb({"adminUsers/admin-123": {role, status: "active"}});
    assert.equal(await requireAdmin(context(token, "admin-123"), undefined, {db}), "admin-123");
  }
});

test("admin claims without an authoritative record are denied", async () => {
  await assert.rejects(
      requireAdmin(context({role: "super_admin"}), undefined, {db: fakeDb()}),
      (error) => error.code === "permission-denied",
  );
});

test("admin callable guard rejects stale claims when Firestore record is revoked", async () => {
  const db = fakeDb({
    "adminUsers/admin-123": {role: "admin", status: "inactive"},
  });
  await assert.rejects(
      requireAdmin(context({role: "super_admin"}, "admin-123"), "Admin disabled", {db}),
      (error) => error.code === "permission-denied",
  );
});
