#!/usr/bin/env node
// 比较两个 Info.json，确认这次发版 IINA 真的能发现。
//
//     node packaging/check-version.mjs <上一个 tag 的 Info.json> <当前 Info.json>
//
// IINA 的 JavascriptPlugin.checkNewVersion() 只看一个数：
//
//     raw.githubusercontent.com/<ghRepo>/main/Info.json  →  json["ghVersion"]
//     if newGHVersion > ghVersion { 有更新 }
//
// `version` 字符串它根本不比较——所以「改了 version 忘了 ghVersion」这种发版，
// 用户在插件页点更新永远看到「All plugins are up to date」，而且没有任何报错。
// release.yml 用这个脚本拦住它。

import fs from "node:fs";

const [prevPath, nextPath] = process.argv.slice(2);
if (!prevPath || !nextPath) {
  console.error("usage: check-version.mjs <prev Info.json> <next Info.json>");
  process.exit(2);
}

function read(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    console.error(`无法读取 ${p}: ${e.message}`);
    process.exit(2);
  }
}

const prev = read(prevPath);
const next = read(nextPath);

const prevGH = prev.ghVersion;
const nextGH = next.ghVersion;
const prevVer = String(prev.version || "");
const nextVer = String(next.version || "");

let failed = false;
const bad = (msg) => {
  console.error("✗ " + msg);
  failed = true;
};
const ok = (msg) => console.log("✓ " + msg);

if (!Number.isInteger(nextGH) || nextGH <= 0) {
  bad(`当前 Info.json 的 ghVersion 不是正整数：${JSON.stringify(nextGH)}`);
} else if (Number.isInteger(prevGH) && nextGH <= prevGH) {
  bad(
    `ghVersion 没有递增：上一版 ${prevGH} → 当前 ${nextGH}。\n` +
      "  IINA 只比较 ghVersion，不发版号递增的话，用户在插件页永远看不到更新。\n" +
      "  修复：make pack VERSION=<新版本>（会自动 +1），或手动把 ghVersion 改成 " +
      (Number.isInteger(prevGH) ? prevGH + 1 : "更大的数")
  );
} else {
  ok(`ghVersion ${prevGH ?? "(无)"} → ${nextGH}，IINA 会认为有更新`);
}

if (prevVer === nextVer) {
  bad(`version 没有变化：${nextVer}。改了代码就要升版本号，否则 release 与旧包同名`);
} else {
  ok(`version ${prevVer || "(无)"} → ${nextVer}`);
}

if (next.ghRepo !== prev.ghRepo) {
  bad(
    `ghRepo 变了：${prev.ghRepo} → ${next.ghRepo}。\n` +
      "  IINA 用它拼更新检查地址，改了之后老用户再也收不到更新。"
  );
} else {
  ok(`ghRepo 未变：${next.ghRepo}`);
}

if (next.identifier !== prev.identifier) {
  bad(`identifier 变了：${prev.identifier} → ${next.identifier}。更新时 IINA 会拒绝安装（标识不匹配）`);
} else {
  ok(`identifier 未变：${next.identifier}`);
}

process.exit(failed ? 1 : 0);
