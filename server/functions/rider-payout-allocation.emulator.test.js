/* eslint-disable max-len, require-jsdoc */
const {test, before, after} = require("node:test");
const assert = require("node:assert/strict");
const {initializeApp, deleteApp} = require("firebase-admin/app");
const {getFirestore} = require("firebase-admin/firestore");
const {handleStripeConnectWebhook, recoverRiderPayoutsCore} = require("./rider-connect");
let app; let db;
before(() => {
assert.ok(process.env.FIRESTORE_EMULATOR_HOST); app = initializeApp({projectId: "demo-payout-allocation"}); db = getFirestore();
});
after(async () => {
await deleteApp(app);
});
test("bank payout events match exact earning sources and cannot recredit failed bank payouts", async (t) => {
  const oldSecret = process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
  process.env.STRIPE_CONNECT_WEBHOOK_SECRET = "emulator-only";
  t.after(() => {
if (oldSecret === undefined) delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET; else process.env.STRIPE_CONNECT_WEBHOOK_SECRET = oldSecret;
});
  await db.doc("riderEarnings/r1").set({availableBalance: 0, pendingWithdrawal: 5});
  await db.doc("payoutRequests/p1").set({riderId: "r1", amount: 5, status: "processing", stripeAccountId: "acct_1", destinationPaymentId: "py_1", fundsReserved: true, allocationVersion: 1});
  await db.doc("payoutRequests/unrelated").set({riderId: "r2", amount: 8, status: "processing", stripeAccountId: "acct_1", destinationPaymentId: "py_other", fundsReserved: true, allocationVersion: 1});
  await db.doc("riderPayoutAllocations/a1").set({payoutRequestId: "p1", earningId: "tip1", amountPence: 500, state: "reserved"});
  async function deliver(type, id) {
    const event = {type, id, livemode: false, account: "acct_1", data: {object: {id: "po_1", destination: "bank_external", automatic: true}}};
    const stripe = {_circumStripeMode: "test", webhooks: {constructEvent: () => event}, balanceTransactions: {list: () => ({autoPagingToArray: async () => [{source: "py_1"}]})}};
    const result = {code: 200, status(code) {
this.code = code; return this;
}, json(body) {
this.body = body;
}, send(body) {
this.body = body;
}};
    await handleStripeConnectWebhook(stripe)({headers: {"stripe-signature": "test"}, rawBody: Buffer.from("test")}, result);
    assert.equal(result.code, 200, JSON.stringify(result));
  }
  await deliver("payout.failed", "evt_failed");
  assert.equal((await db.doc("riderEarnings/r1").get()).data().availableBalance, 0);
  assert.equal((await db.doc("riderEarnings/r1").get()).data().pendingWithdrawal, 5);
  await deliver("payout.paid", "evt_paid");
  await deliver("payout.paid", "evt_paid");
  assert.equal((await db.doc("riderEarnings/r1").get()).data().totalWithdrawn, 5);
  assert.equal((await db.doc("riderEarnings/r1").get()).data().pendingWithdrawal, 0);
  assert.equal((await db.doc("riderPayoutAllocations/a1").get()).data().state, "paid");
  assert.equal((await db.doc("payoutRequests/unrelated").get()).data().status, "processing");
});
test("actual payout callable reserves FIFO identities once and protects the whole tip", async () => {
  const riderId = "fifo-rider";
  await db.doc("adminUsers/emulator-admin").set({status: "active", role: "super_admin"});
  await db.doc(`riderProfiles/${riderId}`).set({approvalStatus: "approved", internalOnboardingComplete: true,
    vehicleType: "car", identityApproved: true, stripeConnectAccountId: "acct_fifo", stripeDetailsSubmitted: true,
    stripeChargesEnabled: true, stripePayoutsEnabled: true});
  for (const documentType of ["driving_licence", "insurance", "registration_v5c", "mot", "right_to_work", "identity"]) {
    await db.doc(`riderDocuments/fifo-${documentType}`).set({riderId, documentType, status: "approved"});
  }
  await db.doc(`riderEarnings/${riderId}`).set({availableBalance: 10, pendingWithdrawal: 0});
  await db.doc("riderEarningTransactions/base-fifo").set({riderId, type: "delivery_earning", amount: 5, transactionId: "base-fifo", deliveryId: "base-delivery", createdAt: new Date(1000)});
  await db.doc("riderWalletTransactions/tip-fifo").set({riderId, type: "tip", amount: 5, amountPence: 500, transactionId: "tip-fifo", deliveryId: "tip-fifo", tipId: "tip-fifo", createdAt: new Date(2000)});
  await db.doc("deliveryTips/tip-fifo").set({riderId, status: "succeeded", amountPence: 500});
  const calls = [];
  const stripe = {transfers: {create: async (data, options) => {
    calls.push({data, options}); return {id: "tr_fifo", destination_payment: "py_fifo"};
  }}};
  const callable = require("./rider-connect").createRiderTransferOrPayout(stripe);
  const input = {riderId, requestId: "fifo-request", amount: 10, estimatedStripeFees: 1};
  const context = {auth: {uid: "emulator-admin", token: {}}, app: {appId: "emulator"}};
  await assert.rejects(callable.run({...input, requestId: "zero-share-rejected", riderGrossShare: 0}, context), {code: "invalid-argument"});
  assert.equal((await db.doc("payoutRequests/zero-share-rejected").get()).exists, false);
  assert.equal(calls.length, 0);
  await callable.run(input, context);
  await callable.run(input, context);
  assert.equal(calls.length, 1);
  const request = (await db.doc("payoutRequests/fifo-request").get()).data();
  assert.deepEqual(request.earningAllocations.map((a) => a.earningId), ["base-fifo", "tip-fifo"]);
  assert.equal(request.earningAllocations[1].amountPence, 500);
  assert.equal(request.earningAllocations[1].processorFeePence, 0);
  assert.equal(request.earningAllocations[1].netAmountPence, 500);
  assert.equal((await db.doc(`riderEarnings/${riderId}`).get()).data().availableBalance, 0);
  assert.equal((await db.doc(`riderEarnings/${riderId}`).get()).data().pendingWithdrawal, 10);
  assert.equal((await db.collection("riderPayoutAllocations").where("payoutRequestId", "==", "fifo-request").get()).size, 2);
});
test("unlinked historical payout debits cannot be silently allocated a second time", async () => {
  const riderId = "orphan-history";
  await db.doc("riderEarningTransactions/orphan-base").set({riderId, type: "delivery_earning", amount: 10, transactionId: "orphan-base", createdAt: new Date(1000)});
  await db.doc("riderWalletTransactions/orphan-withdrawal").set({riderId, type: "withdrawal", amount: -5, createdAt: new Date(2000)});
  await assert.rejects(db.runTransaction((tx) => require("./rider-payout-allocation").readAllocationPlan(tx, db, riderId, "new-request", 500)), /Historical payout ledger requires reconciliation/);
  assert.equal((await db.doc("payoutRequests/new-request").get()).exists, false);
});

test("bounded payout recovery reconciles a stale known transfer once and never creates a payout for terminal or malformed records", async () => {
  const now = Date.now();
  const stale = new Date(now - 20 * 60 * 1000);
  await db.doc("payoutRequests/recover-known").set({
    riderId: "recover-rider", stripeAccountId: "acct_recover", riderNetPayout: 4,
    status: "processing", payoutStatus: "processing", fundsReserved: true,
    stripeTransferId: "tr_known", transferAttemptStartedAt: stale, updatedAt: stale,
  });
  await db.doc("payoutRequests/recover-terminal").set({
    riderId: "recover-rider", stripeAccountId: "acct_recover", riderNetPayout: 4,
    status: "failed", fundsReserved: true, updatedAt: stale,
  });
  await db.doc("payoutRequests/recover-malformed").set({
    status: "reserved", fundsReserved: true, transferDispatching: true,
    transferAttemptStartedAt: stale, updatedAt: stale,
  });
  const calls = {retrieve: 0, create: 0};
  const stripe = {transfers: {
    retrieve: async (id) => {
 calls.retrieve += 1; return {id};
},
    create: async () => {
 calls.create += 1; return {id: "unexpected"};
},
  }};
  const result = await recoverRiderPayoutsCore(stripe, {db, now});
  assert.equal(result.reconciled, 1);
  assert.equal(result.rejected, 1);
  assert.equal(calls.retrieve, 1);
  assert.equal(calls.create, 0);
  assert.equal((await db.doc("payoutRequests/recover-known").get()).data().payoutRecoverySource, "cloud_run_scheduler");
  assert.equal((await db.doc("payoutRequests/recover-terminal").get()).data().status, "failed");
});

test("twenty concurrent recovery deliveries create one deterministic Stripe transfer and a timeout is safely retried", async () => {
  const now = Date.now();
  const stale = new Date(now - 20 * 60 * 1000);
  await db.doc("payoutRequests/recover-concurrent").set({
    riderId: "recover-rider", stripeAccountId: "acct_recover", riderNetPayout: 7,
    status: "reserved", payoutStatus: "reserved", fundsReserved: true, transferDispatching: true,
    transferAttemptStartedAt: stale, updatedAt: stale,
  });
  await db.doc("payoutRequests/recover-expired-key").set({
    riderId: "recover-rider", stripeAccountId: "acct_recover", riderNetPayout: 7,
    status: "reserved", fundsReserved: true, transferDispatching: true,
    transferAttemptStartedAt: new Date(now - 24 * 60 * 60 * 1000), updatedAt: stale,
  });
  const keys = [];
  const stripe = {transfers: {
    retrieve: async (id) => ({id}),
    create: async (_data, options) => {
 keys.push(options.idempotencyKey); return {id: "tr_concurrent"};
},
  }};
  await Promise.all(Array.from({length: 20}, () => recoverRiderPayoutsCore(stripe, {db, now})));
  assert.equal(keys.length, 1);
  assert.deepEqual(keys, ["rider_payout_transfer_recover-concurrent"]);
  assert.equal((await db.doc("payoutRequests/recover-expired-key").get()).data().stripeTransferId, undefined);
  assert.equal((await db.doc("payoutRequests/recover-expired-key").get()).data().fundsReserved, true);
  const recovered = (await db.doc("payoutRequests/recover-concurrent").get()).data();
  assert.equal(recovered.stripeTransferId, "tr_concurrent");
  assert.equal(recovered.transferDispatching, false);

  await db.doc("payoutRequests/recover-timeout").set({
    riderId: "recover-rider", stripeAccountId: "acct_recover", riderNetPayout: 3,
    status: "reserved", fundsReserved: true, transferDispatching: true,
    transferAttemptStartedAt: stale, updatedAt: stale,
  });
  let attempts = 0;
  const flaky = {transfers: {
    retrieve: async (id) => ({id}),
    create: async () => {
 attempts += 1; if (attempts === 1) throw new Error("timeout"); return {id: "tr_timeout"};
},
  }};
  const first = await recoverRiderPayoutsCore(flaky, {db, now});
  const second = await recoverRiderPayoutsCore(flaky, {db, now: now + 1});
  assert.equal(first.failures, 1);
  assert.equal(second.reconciled, 1);
  assert.equal((await db.doc("payoutRequests/recover-timeout").get()).data().stripeTransferId, "tr_timeout");
});


test("recovery cursor advances past a full page of ineligible Riders to a later eligible payout", async () => {
  const {fixtureDb} = require("./gift-story-fixture-db");
  const isolated = fixtureDb(db, "__codex_recovery_pagination_test");
  const now = Date.now();
  const batch = isolated.batch();
  for (let i = 0; i < 25; i++) batch.set(isolated.collection("payoutRequests").doc(`a_${String(i).padStart(3, "0")}`), {status: "processing", updatedAt: new Date(now)});
  batch.set(isolated.collection("payoutRequests").doc("z_eligible"), {status: "processing",
    riderId: "later-rider", stripeAccountId: "acct_fixture", riderNetPayout: 3, fundsReserved: true,
    stripeTransferId: "tr_fixture", transferAttemptStartedAt: new Date(now - 3600000), updatedAt: new Date(now - 3600000)});
  await batch.commit();
  let retrieved = 0;
  const stripe = {transfers: {retrieve: async (id) => {
 retrieved++; return {id};
},
    create: async () => {
 throw new Error("No provider creation allowed");
}}};
  const first = await recoverRiderPayoutsCore(stripe, {db: isolated, now, limit: 25});
  assert.equal(first.scanned, 25);
  assert.equal(first.candidates, 0);
  const next = await recoverRiderPayoutsCore(stripe, {db: isolated, now, limit: 25});
  assert.equal(next.reconciled, 1);
  assert.equal(retrieved, 1);
});

test("failed transfer preserves authoritative zero and cannot release unreserved funds", async (t) => {
  const oldSecret = process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
  process.env.STRIPE_CONNECT_WEBHOOK_SECRET = "emulator-only";
  t.after(() => {
    if (oldSecret === undefined) delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
    else process.env.STRIPE_CONNECT_WEBHOOK_SECRET = oldSecret;
  });
  for (const [id, amount, reserved] of [["zero-authority", 0, true], ["already-released", 5, false]]) {
    await db.doc(`riderEarnings/${id}`).set({availableBalance: 0, pendingWithdrawal: 0});
    await db.doc(`payoutRequests/${id}`).set({riderId: id, amount, status: "processing", riderNetPayout: 5, stripeTransferId: `tr_${id}`, fundsReserved: reserved});
    const event = {livemode: false, type: "transfer.failed", id: `evt_${id}`, data: {object: {id: `tr_${id}`, amount: 500, currency: "gbp", metadata: {payoutRequestId: id}}}};
    const stripe = {_circumStripeMode: "test", webhooks: {constructEvent: () => event}};
    const response = {code: 200, status(code) {
      this.code = code; return this;
    }, json(body) {
      this.body = body;
    }, send(body) {
      this.body = body;
    }};
    const handler = handleStripeConnectWebhook(stripe);
    await handler({headers: {"stripe-signature": "test"}, rawBody: Buffer.from("test")}, response);
    assert.equal(response.code, 200, JSON.stringify(response));
    await handler({headers: {"stripe-signature": "test"}, rawBody: Buffer.from("test")}, response);
    const wallet = (await db.doc(`riderEarnings/${id}`).get()).data();
    assert.equal(wallet.availableBalance, 0);
    assert.equal(wallet.pendingWithdrawal, 0);
  }
});


test("exact withdrawal cancellation is concurrent-safe, idempotent and atomically audited", async () => {
  const riderId = "cancellation-rider";
  const context = {auth: {uid: riderId, token: {email_verified: true}}, app: {appId: "emulator-app"}};
  const ref = db.doc("payoutRequests/selected-cancel");
  await ref.set({riderId, status: "requested", amount: 5});
  await db.doc("payoutRequests/historical-cancel").set({riderId, status: "paid", amount: 10});
  const callable = require("./rider-connect").cancelRiderWithdrawal();
  const results = await Promise.all([callable.run({requestId: "selected-cancel"}, context), callable.run({requestId: "selected-cancel"}, context)]);
  assert.ok(results.every((result) => result.status === "cancelled"));
  assert.equal((await ref.get()).data().status, "cancelled");
  assert.equal((await db.doc("payoutRequests/historical-cancel").get()).data().status, "paid");
  const audits = await db.collection("riderPayoutAudit").where("payoutRequestId", "==", "selected-cancel").get();
  assert.equal(audits.size, 1);
  await assert.rejects(() => callable.run({requestId: "selected-cancel"}, {...context, auth: {uid: "other-rider", token: {}}}), (error) => error.code === "permission-denied");
});


test("transfer reversal is reviewed exactly once without changing Rider balances or payout state", async (t) => {
  const priorSecret = process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
  process.env.STRIPE_CONNECT_WEBHOOK_SECRET = "emulator-only";
  t.after(() => {
if (priorSecret === undefined) delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET; else process.env.STRIPE_CONNECT_WEBHOOK_SECRET = priorSecret;
});
  for (const [id, destination, expectedBound] of [["bound-reversal", "acct_rider", true], ["wrong-account-reversal", "acct_other", false], ["orphan-reversal", "acct_rider", false], ["unsafe-id-reversal", "acct_rider", false], ["excess-amount-reversal", "acct_rider", false]]) {
    const request = {riderId: "reversal-rider", amount: 10, status: "paid", stripeTransferId: `tr_${id}`, stripeAccountId: "acct_rider", fundsReserved: false};
    if (id !== "orphan-reversal") await db.doc(`payoutRequests/${id}`).set(request);
    const wallet = {availableBalance: 2, pendingWithdrawal: 0};
    await db.doc("riderEarnings/reversal-rider").set(wallet);
    const event = {livemode: false, id: `evt_${id}`, type: "transfer.reversed", data: {object: {id: `tr_${id}`, destination, amount: 1000, amount_reversed: id === "excess-amount-reversal" ? 1001 : 500, currency: "gbp", metadata: {payoutRequestId: id === "unsafe-id-reversal" ? "foreign/path/record" : id}}}};
    const stripe = {_circumStripeMode: "test", webhooks: {constructEvent: () => event}};
    const handler = handleStripeConnectWebhook(stripe);
    const res = {status(code) {
this.code = code; return this;
}, json(body) {
this.body = body;
}, send(body) {
this.body = body;
}};
    for (let n = 0; n < 2; n++) await handler({headers: {"stripe-signature": "emulator"}, rawBody: Buffer.from("fixture")}, res);
    const audit = (await db.doc(`riderPayoutAudit/transfer_reversal_${event.id}`).get()).data();
    assert.equal(audit.status, "action_required");
    assert.equal(audit.payoutRequestId, expectedBound ? id : null);
    assert.equal(audit.amountReversedPence, id === "excess-amount-reversal" ? null : 500);
    assert.equal(audit.financialMutationPerformed, false);
    assert.deepEqual((await db.doc("riderEarnings/reversal-rider").get()).data(), wallet);
    const stored = await db.doc(`payoutRequests/${id}`).get();
    if (id === "orphan-reversal") assert.equal(stored.exists, false);
    else assert.deepEqual(stored.data(), request);
    const audits = await db.collection("riderPayoutAudit").where("stripeEventId", "==", event.id).get();
    assert.equal(audits.size, 1);
  }
});
