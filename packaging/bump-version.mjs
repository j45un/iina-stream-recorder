#!/usr/bin/env node
// Bumps Info.json to a new version and increments ghVersion.
//
//     node packaging/bump-version.mjs 1.0.1
//
// ghVersion is not cosmetic: IINA compares the `ghVersion` it has stored against the one
// in the repository's Info.json and only then offers an update. Shipping a new version
// without bumping it means nobody is ever told about the release.
import { readFileSync, writeFileSync } from "node:fs";

const [, , next] = process.argv;
if (!next || !/^\d+\.\d+\.\d+$/.test(next)) {
  console.error("usage: bump-version.mjs <major.minor.patch>");
  process.exit(2);
}

const path = process.argv[4] || "Info.json";
const info = JSON.parse(readFileSync(path, "utf8"));
const before = `${info.version} (ghVersion ${info.ghVersion})`;
info.version = next;
info.ghVersion = (info.ghVersion || 0) + 1;
writeFileSync(path, JSON.stringify(info, null, 2) + "\n");
console.log(`bump-version: ${before} -> ${info.version} (ghVersion ${info.ghVersion})`);
