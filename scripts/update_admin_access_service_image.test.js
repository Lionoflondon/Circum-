"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {updateAdminAccessImage} = require("./update_admin_access_service_image");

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
        resources:
          limits:
            cpu: "1"
            memory: 256Mi
`;

test("Admin Access image update preserves all service and security settings", () => {
  const image = "gcr.io/circum-2797c/circum-admin-access:abc123";
  const updated = updateAdminAccessImage(service, image);
  assert.equal(updated.replace(image, "IMAGE"), service.replace("gcr.io/circum-2797c/circum-admin-access:oldsource", "IMAGE"));
  assert.match(updated, /serviceAccountName: circum-admin-access@circum-2797c/);
  assert.match(updated, /autoscaling\.knative\.dev\/minScale: "0"/);
  assert.match(updated, /containerConcurrency: 8/);
});

test("Admin Access image update fails closed on a different service or multiple containers", () => {
  assert.throws(() => updateAdminAccessImage(service.replace("circum-admin-access", "other-service"), "gcr.io/circum-2797c/circum-admin-access:abc123"), /not the circum-admin-access service/);
  assert.throws(() => updateAdminAccessImage(`${service}      - image: gcr.io/example/sidecar:1\n`, "gcr.io/circum-2797c/circum-admin-access:abc123"), /Expected one container image/);
  assert.throws(() => updateAdminAccessImage(service, "gcr.io/another-project/circum-admin-access:abc123"), /reviewed project/);
});
