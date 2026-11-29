"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const functionsDir = __dirname;
const script = path.join(functionsDir, "check-functions-inventory.js");
const indexSource = fs.readFileSync(path.join(functionsDir, "index.js"), "utf8");
const exportsList = [...indexSource.matchAll(/exports\.([A-Za-z0-9_]+)/g)]
    .map((match) => match[1]);

function runInventory(deployed, scope = "") {
  const temporaryDir = fs.mkdtempSync(path.join(os.tmpdir(), "circum-function-inventory-"));
  const deployedPath = path.join(temporaryDir, "deployed.json");
  fs.writeFileSync(deployedPath, JSON.stringify({result: deployed.map((id) => ({id}))}));
  const result = childProcess.spawnSync(process.execPath, [
    script,
    `--deployed-json=${deployedPath}`,
    ...(scope ? [`--scope=${scope}`] : []),
  ], {encoding: "utf8"});
  fs.rmSync(temporaryDir, {recursive: true, force: true});
  return result;
}

function runClassifiedInventory(deployed, sourceOnly = [], classifiedMissing = null, options = {}) {
  const temporaryDir = fs.mkdtempSync(path.join(os.tmpdir(), "circum-function-classification-"));
  const deployedPath = path.join(temporaryDir, "deployed.json");
  const classificationPath = path.join(temporaryDir, "classification.json");
  fs.writeFileSync(deployedPath, JSON.stringify({result: deployed.map((id) => ({id}))}));
  const missing = deployed.filter((name) => !exportsList.includes(name));
  const sourceCategory = options.sourceCategory || (options.restorable ? "RESTORABLE_COMPATIBILITY" : "CLOUD_RUN_SUPERSEDED");
  fs.writeFileSync(classificationPath, JSON.stringify({
    deployedMissingSource: (classifiedMissing || missing)
        .map((name) => ({name, category: "INTENTIONALLY_LEGACY"})),
    sourceNotDeployed: sourceOnly.map((name) => ({name, category: sourceCategory})),
  }));
  const result = childProcess.spawnSync(process.execPath, [
    script,
    `--deployed-json=${deployedPath}`,
    `--classification-json=${classificationPath}`,
    ...(options.scope ? [`--scope=${options.scope}`] : []),
    ...(options.allowRestorable ? ["--allow-restorable-scope"] : []),
    ...(options.allowSource ? ["--allow-source-deployment-scope"] : []),
  ], {encoding: "utf8"});
  fs.rmSync(temporaryDir, {recursive: true, force: true});
  return result;
}

test("complete production inventory passes", () => {
  assert.equal(runInventory(exportsList).status, 0);
});

test("unscoped audit fails when deployed source is missing", () => {
  const result = runInventory([...exportsList, "orphanedProductionFunction"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Do not deploy all functions/);
});

test("scoped update of an existing production function remains safe", () => {
  const result = runInventory(
      [...exportsList, "orphanedProductionFunction"],
      `functions:${exportsList[0]}`,
  );
  assert.equal(result.status, 0);
  assert.match(result.stderr, /inventory mismatch remains/);
});

test("scope cannot silently recreate a source-only function", () => {
  const sourceOnly = exportsList[0];
  const result = runInventory(
      exportsList.filter((name) => name !== sourceOnly),
      `functions:${sourceOnly}`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unsafe Functions scope/);
});

test("restorable compatibility callable requires its exact explicit scope", () => {
  const name = "ensureSenderAccount";
  const deployed = exportsList.filter((item) => item !== name);
  const blocked = runClassifiedInventory(deployed, [name], null, {
    restorable: true,
    scope: `functions:${name}`,
  });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /Unsafe Functions scope/);

  const allowed = runClassifiedInventory(deployed, [name], null, {
    restorable: true,
    scope: `functions:${name}`,
    allowRestorable: true,
  });
  assert.equal(allowed.status, 0);
  assert.match(allowed.stdout, /"scopeNotDeployed": \[\s*"ensureSenderAccount"/);
});

test("restored compatibility callable matches inventory after activation", () => {
  const name = "ensureSenderAccount";
  const result = runClassifiedInventory(exportsList, [name], null, {restorable: true});
  assert.equal(result.status, 0);
  assert.match(result.stdout, /"classificationMatches": true/);
});

test("approved source deployment requires exact explicit scope", () => {
  const name = exportsList[0];
  const deployed = exportsList.filter((item) => item !== name);
  const blocked = runClassifiedInventory(deployed, [name], null, {
    sourceCategory: "APPROVED_SOURCE_DEPLOYMENT",
    scope: `functions:${name}`,
  });
  assert.equal(blocked.status, 1);
  const allowed = runClassifiedInventory(deployed, [name], null, {
    sourceCategory: "APPROVED_SOURCE_DEPLOYMENT",
    scope: `functions:${name}`,
    allowSource: true,
  });
  assert.equal(allowed.status, 0);
  const activated = runClassifiedInventory(exportsList, [name], null, {
    sourceCategory: "APPROVED_SOURCE_DEPLOYMENT",
  });
  assert.equal(activated.status, 0);
});

test("exact scoped restoration includes only classified compatibility callables", () => {
  const names = ["ensureSenderAccount", "updateRiderProfile"];
  const deployed = exportsList.filter((item) => !names.includes(item));
  const allowed = runClassifiedInventory(deployed, names, null, {
    restorable: true,
    scope: names.map((name) => `functions:${name}`).join(","),
    allowRestorable: true,
  });
  assert.equal(allowed.status, 0);

  const blocked = runClassifiedInventory(deployed, names, null, {
    restorable: true,
    scope: `functions:${names[0]},functions:${names[1]},functions:${exportsList[0]}`,
    allowRestorable: true,
  });
  assert.equal(blocked.status, 1);
});

test("reviewed legacy and Cloud Run ownership makes an exact inventory pass", () => {
  const sourceOnly = exportsList[0];
  const deployed = [
    ...exportsList.filter((name) => name !== sourceOnly),
    "reviewedLegacyFunction",
  ];
  const result = runClassifiedInventory(deployed, [sourceOnly]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /"classificationMatches": true/);
});

test("classification drift fails closed", () => {
  const result = runClassifiedInventory(
      [...exportsList, "unexpectedFunction"],
      [],
      ["reviewedLegacyFunction"],
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /differs from the reviewed classification/);
});

test("an exact deployed source scope can proceed past unrelated inventory drift", () => {
  const result = runClassifiedInventory(
      [...exportsList, "unexpectedFunction"],
      [],
      ["reviewedLegacyFunction"],
      {scope: `functions:${exportsList[0]}`},
  );
  assert.equal(result.status, 0);
  assert.match(result.stdout, /"scopeNotDeployed": \[\]/);
  assert.match(result.stdout, /"classificationMatches": false/);
});

test("an exact scope still fails when its own deployed function conflicts with source", () => {
  const result = runClassifiedInventory(
      [...exportsList, "unexpectedFunction"],
      [],
      ["reviewedLegacyFunction"],
      {scope: "functions:unexpectedFunction"},
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /differs from the reviewed classification/);
});
