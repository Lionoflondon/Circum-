#!/usr/bin/env node
/* eslint-disable no-console */
"use strict";

const fs = require("node:fs");

function updateAdminAccessImage(yaml, image, sourceSha) {
  if (typeof image !== "string" || !/^gcr\.io\/circum-2797c\/circum-admin-access:[A-Za-z0-9._-]+$/.test(image)) {
    throw new Error("Admin Access image must use the reviewed project and a fixed tag.");
  }
  if (typeof sourceSha !== "string" || !/^[a-f0-9]{40}$/.test(sourceSha)) {
    throw new Error("Admin Access source SHA must be a full lowercase Git commit SHA.");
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
  let updated = yaml.replace(imagePattern, (_match, prefix, _oldImage, suffix) => `${prefix}${image}${suffix}`);
  const lines = updated.split("\n");
  const sourceNameIndex = lines.findIndex((line) => /^\s*-\s*name:\s*CIRCUM_SOURCE_SHA\s*$/.test(line));
  if (sourceNameIndex >= 0) {
    const nameIndent = lines[sourceNameIndex].match(/^\s*/)[0].length;
    let valueIndex = sourceNameIndex + 1;
    while (valueIndex < lines.length && /^\s/.test(lines[valueIndex]) &&
        !/^\s*-\s*name:/.test(lines[valueIndex])) {
      if (/^\s*value:\s*/.test(lines[valueIndex])) break;
      valueIndex++;
    }
    if (valueIndex >= lines.length || !/^\s*value:\s*/.test(lines[valueIndex]) ||
        lines[valueIndex].match(/^\s*/)[0].length <= nameIndent) {
      throw new Error("Existing CIRCUM_SOURCE_SHA environment entry is malformed.");
    }
    lines[valueIndex] = lines[valueIndex].replace(/^(\s*value:\s*).*/, `$1${sourceSha}`);
  } else {
    const envIndex = lines.findIndex((line) => /^\s*env:\s*$/.test(line));
    const imageIndex = lines.findIndex((line) => /^\s*-\s*image:\s*/.test(line));
    const envIndent = envIndex >= 0 ? lines[envIndex].match(/^\s*/)[0].length :
      lines[imageIndex].match(/^\s*/)[0].length + 2;
    let sequenceIndent = envIndent + 2;
    if (envIndex >= 0) {
      const nextEntry = lines.slice(envIndex + 1).find((line) => /^\s*-\s*name:/.test(line));
      if (nextEntry) sequenceIndent = nextEntry.match(/^\s*/)[0].length;
      lines.splice(envIndex + 1, 0,
          `${" ".repeat(sequenceIndent)}- name: CIRCUM_SOURCE_SHA`,
          `${" ".repeat(sequenceIndent + 2)}value: ${sourceSha}`);
    } else {
      lines.splice(imageIndex + 1, 0,
          `${" ".repeat(envIndent)}env:`,
          `${" ".repeat(sequenceIndent)}- name: CIRCUM_SOURCE_SHA`,
          `${" ".repeat(sequenceIndent + 2)}value: ${sourceSha}`);
    }
  }
  return lines.join("\n");
}

if (require.main === module) {
  const [, , path, image, sourceSha] = process.argv;
  if (!path || !image || !sourceSha) {
    console.error("Usage: node scripts/update_admin_access_service_image.js <service-export.yaml> <image> <source-sha>");
    process.exit(64);
  }
  const yaml = fs.readFileSync(path, "utf8");
  fs.writeFileSync(path, updateAdminAccessImage(yaml, image, sourceSha));
}

module.exports = {updateAdminAccessImage};
