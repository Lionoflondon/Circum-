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
          "adminUsers/finance-2": {role: "finance_admin", status: "active"},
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
