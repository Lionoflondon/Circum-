/* eslint-disable max-len */
/* eslint-disable require-jsdoc */
const test = require("node:test");
const assert = require("node:assert/strict");
const {hasAdminClaim, requireAdmin, resolveAdminActor} = require("./admin-auth");

function context(token, uid = "actor-uid") {
  return {auth: {uid, token}};
}

test("admin callable guard rejects unauthenticated callers", () => {
  assert.throws(
      () => requireAdmin({}),
      (error) => error.code === "unauthenticated",
  );
});

test("admin callable guard rejects ordinary and unrelated roles", () => {
  for (const token of [
    {},
    {role: "sender"},
    {role: "rider"},
    {roles: ["sender", "rider"]},
  ]) {
    assert.equal(hasAdminClaim(token), false);
    assert.throws(
        () => requireAdmin(context(token)),
        (error) => error.code === "permission-denied",
    );
  }
});

test("admin callable guard accepts established admin claim shapes", () => {
  for (const token of [
    {admin: true},
    {superAdmin: true},
    {super_admin: true},
    {adminRole: "admin"},
    {role: "super_admin"},
    {roles: ["operations_admin"]},
    {adminRole: "support_agent"},
    {adminRole: "customer_support"},
    {role: "finance_admin"},
    {roles: ["driver_manager"]},
    {roles: ["sender", "ADMIN"]},
  ]) {
    assert.equal(hasAdminClaim(token), true);
    assert.equal(requireAdmin(context(token, "admin-123")), "admin-123");
  }
});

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

test("shared Admin actor resolves active document roles and enforces permissions", async () => {
  const db = fakeDb({
    "adminUsers/ops@example.invalid": {
      email: "ops@example.invalid",
      roles: ["operations_admin"],
      status: "active",
    },
  });
  const actor = await resolveAdminActor(
      context({email: "ops@example.invalid"}, "ops-1"),
      {permission: "deliveries.manage", db},
  );
  assert.equal(actor.uid, "ops-1");
  assert.deepEqual(actor.roles, ["operations_admin"]);
  await assert.rejects(
      resolveAdminActor(context({email: "ops@example.invalid"}, "ops-1"), {
        permission: "finance.manage",
        db,
      }),
      (error) => error.code === "permission-denied",
  );
});

test("shared Admin actor supports finance grants from claims or active records", async () => {
  const claimed = await resolveAdminActor(
      context({role: "finance_admin"}, "finance-1"),
      {permission: "finance.manage", db: fakeDb()},
  );
  assert.deepEqual(claimed.roles, ["finance_admin"]);

  const recorded = await resolveAdminActor(
      context({email: "finance@example.invalid"}, "finance-2"),
      {
        permission: "finance.manage",
        db: fakeDb({
          "adminUsers/finance-2": {
            role: "finance_admin",
            status: "active",
          },
        }),
      },
  );
  assert.deepEqual(recorded.roles, ["finance_admin"]);
});

test("inactive Admin records do not supply permissions", async () => {
  const db = fakeDb({
    "adminUsers/ops-1": {
      roles: ["operations_admin"],
      status: "inactive",
    },
  });
  await assert.rejects(
      resolveAdminActor(context({}, "ops-1"), {
        permission: "deliveries.manage",
        db,
      }),
      (error) => error.code === "permission-denied",
  );
});
