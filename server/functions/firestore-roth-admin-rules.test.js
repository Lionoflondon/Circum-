/* eslint-disable max-len */
const {test, before, after} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {initializeTestEnvironment, assertFails, assertSucceeds} = require("@firebase/rules-unit-testing");
const {collection, doc, getDocs, limit, orderBy, query, setDoc, startAfter} = require("firebase/firestore");

const projectId = "demo-circum-roth-admin-rules";
let env;

before(async () => {
  assert.ok(process.env.FIRESTORE_EMULATOR_HOST, "Firestore emulator required");
  env = await initializeTestEnvironment({projectId, firestore: {
    rules: fs.readFileSync(path.join(__dirname, "../../firestore.rules"), "utf8"),
  }});
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "rothGrantCampaigns/campaign-1"), {name: "Test", createdAt: new Date()});
    await setDoc(doc(db, "rothAdminGrants/grant-1"), {recipientUid: "fixture-user-1", status: "completed", createdAt: new Date(1700000000000)});
  });
});

after(async () => {
  if (env) await env.cleanup();
});

test("finance admins can read Roth campaign and individual grant history", async () => {
  await env.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), "adminUsers/finance-1"), {status: "active", role: "finance_admin"});
  });
  const db = env.authenticatedContext("finance-1", {role: "finance_admin"}).firestore();
  assert.equal((await assertSucceeds(getDocs(collection(db, "rothGrantCampaigns")))).size, 1);
  assert.equal((await assertSucceeds(getDocs(collection(db, "rothAdminGrants")))).size, 1);
});

test("finance admins can page through Roth grant timestamps without skips or duplicates", async () => {
  await env.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), "adminUsers/finance-pagination-fixture"), {status: "active", role: "finance_admin"});
  });
  const db = env.authenticatedContext("finance-pagination-fixture", {role: "finance_admin"}).firestore();
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (context) => {
    const fixtureDb = context.firestore();
    await Promise.all(Array.from({length: 28}, (_, index) => {
      const suffix = String(index).padStart(2, "0");
      return setDoc(doc(fixtureDb, `rothAdminGrants/pagination-fixture-${suffix}`), {
        recipientUid: `fixture-user-${suffix}`,
        amountRoth: 1,
        reason: "Emulator pagination fixture only",
        status: "completed",
        createdAt: new Date(1700000000000 + index * 1000),
      });
    }));
  });

  const ids = [];
  const pageSizes = [];
  let cursor = null;
  let hasMore = true;
  while (hasMore) {
    const firstPage = query(
        collection(db, "rothAdminGrants"),
        orderBy("createdAt", "desc"),
        limit(25),
    );
    const pageQuery = cursor ? query(firstPage, startAfter(cursor)) : firstPage;
    const page = await assertSucceeds(getDocs(pageQuery));
    pageSizes.push(page.size);
    ids.push(...page.docs.map((entry) => entry.id));
    hasMore = page.size === 25;
    if (!hasMore) continue;
    cursor = page.docs[page.docs.length - 1];
  }

  assert.deepEqual(pageSizes, [25, 3]);
  assert.equal(ids.length, 28);
  assert.equal(new Set(ids).size, 28);
});

test("non-finance users cannot read Roth history and finance admins cannot write it", async () => {
  const ordinaryDb = env.authenticatedContext("user-2").firestore();
  await assertFails(getDocs(collection(ordinaryDb, "rothGrantCampaigns")));
  const financeDb = env.authenticatedContext("finance-2", {role: "finance_admin"}).firestore();
  await assertFails(setDoc(doc(financeDb, "rothAdminGrants/forged"), {amountRoth: 100}));
});
