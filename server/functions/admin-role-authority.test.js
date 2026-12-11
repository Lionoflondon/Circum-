/* eslint-disable require-jsdoc */
const test = require("node:test");
const assert = require("node:assert/strict");
const {resolveAdminActor} = require("./admin-role-authority");

function context(token, uid = "actor-uid") {
  return {auth: {uid, token}};
}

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

test("a role claim without an authoritative Admin record grants no access", async () => {
  await assert.rejects(
      resolveAdminActor(context({role: "finance_admin"}, "finance-1"), {
        permission: "finance.manage",
        db: fakeDb(),
      }),
      (error) => error.code === "permission-denied",
  );

  const recorded = await resolveAdminActor(
      context({email: "finance@example.invalid"}, "finance-2"),
      {
        permission: "finance.manage",
        db: fakeDb({
          "adminUsers/finance-2": {role: "finance_admin", status: "active"},
        }),
      },
  );
  assert.deepEqual(recorded.roles, ["finance_admin"]);
});

test("conflicting UID and email records grant only their shared roles", async () => {
  const db = fakeDb({
    "adminUsers/admin-1": {roles: ["operations_admin", "support_agent"], status: "active"},
    "adminUsers/admin@example.invalid": {role: "support_agent", status: "active"},
  });
  const actor = await resolveAdminActor(
      context({email: "admin@example.invalid", role: "super_admin"}, "admin-1"),
      {db},
  );
  assert.deepEqual(actor.roles, ["support_agent"]);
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

test("unknown or pending Admin record status fails closed against token claims", async () => {
  for (const status of ["pending", "disabled", "unexpected"]) {
    await assert.rejects(
        resolveAdminActor(context({role: "super_admin"}, "ops-1"), {
          db: fakeDb({"adminUsers/ops-1": {role: "operations_admin", status}}),
        }),
        (error) => error.code === "permission-denied",
    );
  }
});

test("an active Admin record overrides stale elevated token claims after a role downgrade", async () => {
  const db = fakeDb({
    "adminUsers/admin-1": {role: "support_agent", status: "active"},
  });
  const actor = await resolveAdminActor(
      context({role: "super_admin"}, "admin-1"),
      {db},
  );
  assert.deepEqual(actor.roles, ["support_agent"]);
  await assert.rejects(
      resolveAdminActor(context({role: "super_admin"}, "admin-1"), {
        permission: "finance.manage",
        db,
      }),
      (error) => error.code === "permission-denied",
  );
});

test("an email-keyed suspension overrides stale admin claims", async () => {
  const db = fakeDb({
    "adminUsers/ops@example.invalid": {role: "operations_admin", status: "suspended"},
  });
  await assert.rejects(
      resolveAdminActor(context({email: "ops@example.invalid", role: "super_admin"}, "actor-1"), {
        permission: "business.manage",
        db,
      }),
      (error) => error.code === "permission-denied",
  );
});
