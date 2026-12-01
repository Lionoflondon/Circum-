"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {updateAdminAccessImage} = require("./update_admin_access_service_image");
const sourceSha = "0123456789abcdef0123456789abcdef01234567";

const service = `apiVersion: serving.knative.dev/v1
kind: Service
metadata:
  name: circum-admin-access
spec:
  template:
    metadata:
      annotations:
        autoscaling.knative.dev/minScale: "0"
        autoscaling.knative.dev/maxScale: "2"
    spec:
      containerConcurrency: 8
      serviceAccountName: circum-admin-access@circum-2797c.iam.gserviceaccount.com
      containers:
      - image: gcr.io/circum-2797c/circum-admin-access:oldsource
        env:
        - name: LEGACY_SETTING
          value: keep-me
        resources:
          limits:
            cpu: "1"
            memory: 256Mi
`;

test("Admin Access image update preserves all service and security settings", () => {
  const image = "gcr.io/circum-2797c/circum-admin-access:abc123";
  const withSource = service.replace("        - name: LEGACY_SETTING\n          value: keep-me", "        - name: CIRCUM_SOURCE_SHA\n          value: ffffffffffffffffffffffffffffffffffffffff\n        - name: LEGACY_SETTING\n          value: keep-me");
  const updated = updateAdminAccessImage(withSource, image, sourceSha);
  assert.equal(updated.replace(image, "IMAGE"), withSource.replace("gcr.io/circum-2797c/circum-admin-access:oldsource", "IMAGE").replace("value: ffffffffffffffffffffffffffffffffffffffff", `value: ${sourceSha}`));
  assert.match(updated, /serviceAccountName: circum-admin-access@circum-2797c/);
  assert.match(updated, /autoscaling\.knative\.dev\/minScale: "0"/);
  assert.match(updated, /containerConcurrency: 8/);
  assert.match(updated, /name: LEGACY_SETTING\n\s+value: keep-me/);
  assert.match(updated, new RegExp(`name: CIRCUM_SOURCE_SHA\\n\\s+value: ${sourceSha}`));
});

test("Admin Access source update adds the marker and rejects a short or malformed SHA", () => {
  const updated = updateAdminAccessImage(service, "gcr.io/circum-2797c/circum-admin-access:abc123", sourceSha);
  assert.match(updated, new RegExp(`name: CIRCUM_SOURCE_SHA\\n\\s+value: ${sourceSha}`));
  assert.throws(() => updateAdminAccessImage(service, "gcr.io/circum-2797c/circum-admin-access:abc123", "abc123"), /full lowercase Git commit SHA/);
});

test("Admin Access image update fails closed on a different service or multiple containers", () => {
  assert.throws(() => updateAdminAccessImage(service.replace("circum-admin-access", "other-service"), "gcr.io/circum-2797c/circum-admin-access:abc123", sourceSha), /not the circum-admin-access service/);
  assert.throws(() => updateAdminAccessImage(`${service}      - image: gcr.io/example/sidecar:1\n`, "gcr.io/circum-2797c/circum-admin-access:abc123", sourceSha), /Expected one container image/);
  assert.throws(() => updateAdminAccessImage(service, "gcr.io/another-project/circum-admin-access:abc123", sourceSha), /reviewed project/);
});
