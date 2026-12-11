#!/usr/bin/env node
// Writes the manifest that `make dev` puts in build/dev/, so IINA can load the dev
// directory as a development plugin next to an installed copy.
//
//     node packaging/dev-manifest.mjs Info.json build/dev/Info.json
//
// Why a second manifest at all: IINA only loads a plugin directory that carries its own
// Info.json, and the real one lives at the repository root, where IINA's update check
// reads it (raw.githubusercontent.com/<ghRepo>/<branch>/Info.json). Copying it verbatim
// would give the dev link the installed copy's identifier — and IINA allows only one:
// loadPlugins() alerts "duplicated plugin identifiers" and appends a random UUID to the
// second copy's identifier, which keys its enabled flag, preferences and data directory.
// The renamed copy then comes up disabled, with empty settings, on every launch.
//
// So the dev copy gets an identifier and a name of its own, and loses ghRepo/ghVersion:
// without them IINA skips its update check for the dev build (checkNewVersion returns nil
// before fetching), so an "update" can never try to install the release over the dev link.
//
// pack.sh never reads this file — the package ships the root Info.json, and
// verify-package.sh compares the packaged copy against it byte for byte.
import { readFileSync, writeFileSync, renameSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const DEV_ID_SUFFIX = ".dev";
export const DEV_NAME_SUFFIX = " (dev)";

export function devManifest(info) {
  const dev = { ...info };
  dev.identifier = info.identifier + DEV_ID_SUFFIX;
  dev.name = info.name + DEV_NAME_SUFFIX;
  delete dev.ghRepo;
  delete dev.ghVersion;
  return dev;
}

// Write through a temporary file and rename it into place, so a crashed run can never
// leave a half-written manifest behind — and so an existing symlink at outPath is
// replaced instead of followed (that would overwrite the real root manifest).
export function writeDevManifest(srcPath, outPath) {
  const dev = devManifest(JSON.parse(readFileSync(srcPath, "utf8")));
  const tmp = outPath + ".tmp";
  writeFileSync(tmp, JSON.stringify(dev, null, 2) + "\n");
  renameSync(tmp, outPath);
  return dev;
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (invokedDirectly) {
  const [src, out] = process.argv.slice(2);
  if (!src || !out) {
    console.error("usage: dev-manifest.mjs <root Info.json> <dev Info.json>");
    process.exit(2);
  }
  const dev = writeDevManifest(src, out);
  console.log(`dev-manifest: wrote ${out} as ${dev.identifier} ("${dev.name}")`);
}
