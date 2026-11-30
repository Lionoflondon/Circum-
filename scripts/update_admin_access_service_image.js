#!/usr/bin/env node
/* eslint-disable no-console */
"use strict";

const fs = require("node:fs");

function updateAdminAccessImage(yaml, image) {
  if (typeof image !== "string" || !/^gcr\.io\/circum-2797c\/circum-admin-access:[A-Za-z0-9._-]+$/.test(image)) {
    throw new Error("Admin Access image must use the reviewed project and a fixed tag.");
  }
  if (!/^kind:\s*Service\s*$/m.test(yaml) ||
      !/^  name:\s*circum-admin-access\s*$/m.test(yaml)) {
    throw new Error("Exported Cloud Run configuration is not the circum-admin-access service.");
  }
  const imagePattern = /^(\s*-?\s*image:\s*)(\S+)(\s*)$/gm;
  const matches = [...yaml.matchAll(imagePattern)];
  if (matches.length !== 1) {
    throw new Error(`Expected one container image in the existing service configuration; found ${matches.length}.`);
  }
  return yaml.replace(imagePattern, (_match, prefix, _oldImage, suffix) => `${prefix}${image}${suffix}`);
}

if (require.main === module) {
  const [, , path, image] = process.argv;
  if (!path || !image) {
    console.error("Usage: node scripts/update_admin_access_service_image.js <service-export.yaml> <image>");
    process.exit(64);
  }
  const yaml = fs.readFileSync(path, "utf8");
  fs.writeFileSync(path, updateAdminAccessImage(yaml, image));
}

module.exports = {updateAdminAccessImage};
