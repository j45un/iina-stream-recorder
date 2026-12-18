// Live Recorder — IINA plugin
// Records the currently playing (live) stream using mpv's runtime `stream-record`
// property, which writes the demuxed packets straight to disk without re-encoding.
//
// Why not ffmpeg on the URL? The player may already hold auth cookies / a resolved
// manifest; re-opening the URL in a second process is fragile and duplicates traffic.
// mpv's own recorder keeps writing exactly the bytes the player is reading.

const { core, event, mpv, menu, utils, file, preferences, overlay } = iina;
// `iina.sidebar` 只有 IINA 1.5 起才有；老版本解构出来就是 undefined，下面用
// sidebarSupported() 兜住，不能直接 iina.sidebar.loadFile 否则老版本一开就抛。
const sidebar = iina.sidebar;
const log = iina.console;

const REC_PROP = "stream-record";
const WATCHDOG_INTERVAL = 5000; // ms
const FIRST_DATA_TIMEOUT = 12; // seconds before we call it a failure
const STALL_SECONDS = 45; // no growth while playing => restart segment
const PAUSE_STOP_DELAY = 3000; // grace period before auto-stopping on pause
const CACHE_HEAD_MIN_AHEAD = 0.5; // 缓存至少领先播放位置这么多秒才值得倒出来
const CACHE_HEAD_MARGIN = 5; // dump-cache 的 end 超出缓存末尾的余量（mpv 不会等新数据）

const state = {
  active: false,
  starting: false,
  stopping: false,
  path: null,
  dir: null,
  segments: [],
  headPath: null, // dump-cache 倒出的缓存段（进度条位置 → 缓存末尾），转封装时拼在续录前面
  sessionStartedAt: 0,
  segmentStartedAt: 0,
  lastSize: 0,
  displaySize: 0,
  lastGrowthAt: 0,
  durationLimit: 0, // seconds, 0 = unlimited
  durationExplicit: false,
  rotation: 0, // 停止时抓到的显示旋转角（顺时针），供转封装写进 MP4
  lastFile: null, // 上一次录制最终落盘的路径（转封装后是 mp4），供菜单定位
  autoStopTimer: null,
  pauseTimer: null,
  watchdogTimer: null,
  tickTimer: null,
  tickCount: 0,
  overlayRequested: false, // overlay.loadFile() has been issued
  overlayLoaded: false, // the overlay webview finished loading
  overlayWantVisible: false, // recording wants the badge on screen
  overlayRetryTimer: null,
  overlayWarned: false,
  overlayBound: false, // overlay.onMessage listeners registered
  overlayPageSeen: false, // the page itself sent a message back
  overlayAck: false, // a state message reached the page
  overlayAckCount: 0,
  overlayPaints: 0,
  pauseWarned: false,
  panelRequested: false, // sidebar.loadFile() has been issued
  panelBound: false, // sidebar.onMessage listeners registered (after loadFile)
  panelPageSeen: false, // the panel page sent "hello"
  panelShown: 0,
  panelWarned: false, // 只记一次「等窗口」的日志，别每 500ms 刷一行
};

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

function pad(n) {
  return (n < 10 ? "0" : "") + n;
}

/* ------------------------------------------------------------------ *
 * Preferences
 *
 * IINA hands plugins an in-memory preference dictionary. In practice a
 * player instance can miss values written from the settings page, so we
 * fall back to the persisted plist on disk. The plist is authoritative
 * for anything the plugin instance reports as undefined/empty.
 * ------------------------------------------------------------------ */

const PLUGIN_ID = "com.j45un.iina-live-recorder";
// `make dev` builds a dev bundle whose manifest identifier carries a ".dev" suffix, so
// the dev build keeps its own settings and can sit next to an installed copy. IINA gives
// the plugin no way to read its own identifier, so try the dev name first and fall back.
const PLUGIN_IDS = [PLUGIN_ID + ".dev", PLUGIN_ID];
let diskPrefsCache = { at: 0, data: null };

function decodeXml(s) {
  return String(s)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parsePlist(xml) {
  const out = {};
  const re =
    /<key>([^<]+)<\/key>\s*(?:<string>([\s\S]*?)<\/string>|<true\/>|<false\/>|<integer>([^<]*)<\/integer>|<real>([^<]*)<\/real>)/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const key = m[1];
    if (m[2] !== undefined) out[key] = decodeXml(m[2]);
    else if (m[3] !== undefined) out[key] = parseInt(m[3], 10);
    else if (m[4] !== undefined) out[key] = parseFloat(m[4]);
    else out[key] = m[0].indexOf("<true/>") >= 0;
  }
  return out;
}

function readDiskPrefs() {
  try {
    // NOTE: must be "@data/" — IINA only recognises the prefix with the slash.
    const dataDir = utils.resolvePath("@data/");
    if (!dataDir) return null;
    // .../plugins/.data/<identifier>  ->  .../plugins/.preferences/<identifier>.plist
    const root = String(dataDir)
      .replace(/\/+$/, "")
      .replace(/\/\.data\/[^\/]+$/, "");
    for (let i = 0; i < PLUGIN_IDS.length; i++) {
      const p = root + "/.preferences/" + PLUGIN_IDS[i] + ".plist";
      if (file.exists(p)) return parsePlist(String(file.read(p, {}) || ""));
    }
    return null;
  } catch (e) {
    log.warn("cannot read persisted preferences: " + e);
    return null;
  }
}

// `needKey` is the key we are about to look up. A snapshot that does not contain it may
// simply predate the user adding that setting, so a miss forces a re-read instead of
// returning a stale dict for a full second.
function diskPrefs(needKey) {
  const now = Date.now();
  const cached = diskPrefsCache.data;
  if (cached && now - diskPrefsCache.at < 1000) {
    if (!needKey || cached[needKey] !== undefined) return cached;
  }
  diskPrefsCache.at = now;
  diskPrefsCache.data = readDiskPrefs();
  return diskPrefsCache.data;
}

function pref(key, fallback) {
  let v;
  try {
    v = preferences.get(key);
  } catch (e) {
    v = undefined;
  }
  const empty = v === undefined || v === null || (typeof fallback === "string" && v === "");
  if (empty) {
    const disk = diskPrefs(key);
    if (disk && disk[key] !== undefined) v = disk[key];
  }
  if (v === undefined || v === null) return fallback;
  if (typeof fallback === "string" && v === "") return fallback;
  return v;
}

function expand(p) {
  try {
    return utils.resolvePath(p);
  } catch (e) {
    return p;
  }
}

function basename(p) {
  const i = String(p || "").lastIndexOf("/");
  return i >= 0 ? String(p).slice(i + 1) : String(p || "");
}

// utils.chooseFile 正常 resolve 出路径字符串，但个别版本/多选场景会回数组或
// { path } / { url } 对象。菜单和侧边栏面板都走这里，免得两处各写一遍归一化。
function normalizeDirChoice(dir) {
  if (dir && typeof dir !== "string") {
    dir = Array.isArray(dir) ? dir[0] : dir.path || dir.url || "";
  }
  return dir ? String(dir) : "";
}

/* ------------------------------------------------------------------ *
 * Localization
 *
 * IINA 1.4.x has no locale API for plugins (no `iina.core.locale`, and Info.json's
 * `localized` is ignored by MenuController — it prints `plugin.name` verbatim). So the
 * language is detected here with Intl (JavaScriptCore ships ICU) and can be overridden by
 * the `language` preference: auto / zh-Hans / en.
 *
 * The preferences page is a separate JS context and cannot import this file, so it keeps
 * its own copy of the table. tests/simulate.js checks that every key used by t() exists in
 * both locales, which is what keeps the two copies from drifting apart.
 * ------------------------------------------------------------------ */

const FALLBACK_LOCALE = "en";

const I18N = {
  "zh-Hans": {
    "m.start": "开始录制直播",
    "m.stop": "停止录制并保存",
    "m.panel": "录制面板",
    "m.duration": "定时停止",
    "m.durNone": "不限时",
    "m.durMin": "{0} 分钟",
    "m.durHour": "{0} 小时",
    "m.status": "录制状态",
    "m.options": "录制选项",
    "m.chooseDir": "选择保存目录…",
    "m.openDir": "打开录制文件夹",
    "m.selfTest": "悬浮层自检",
    "m.ffmpegMissing": "⚠ 未找到 ffmpeg · 安装方法",

    "o.dirFallback": "无法写入 {0}，本次改存到 {1}",
    "o.savingPrev": "正在保存上一段录制，请稍候再开始",
    "o.nothingPlaying": "没有正在播放的内容",
    "o.noDir": "找不到可写的录制目录。请在插件偏好里设置一个保存位置。",
    "o.startFailed": "录制启动失败：无法设置录制路径",
    "o.started": "开始录制：{0}",
    "o.timeLimit": "已到定时时长，正在停止录制",
    "o.pauseNotLive": "播放已暂停，录制不会自动停止",
    "o.pauseStopping": "已暂停，3 秒后自动停止并保存（继续播放可取消）",
    "o.pauseResumed": "已继续播放，录制继续",
    "o.noData": "录制未产生数据：该流可能不支持直接录制",
    "o.segment": "录制中断，已开始新分段：{0}",
    "o.emptyStop": "录制没有写出任何数据，已停止。请检查保存目录权限或换一个容器格式。",
    "o.noFfmpeg": "未找到 ffmpeg，已保留原始文件",
    "o.ffmpegInstall": "终端执行 brew install ffmpeg，或从 ffmpeg.org 下载静态包；装好后这一项会自动消失",
    "o.ffmpegMissingHint": "未找到 ffmpeg：录完不会转封装为 MP4。安装方法在插件菜单最后一项",
    "o.remuxing": "正在转封装为 MP4…",
    "o.remuxFailed": "转封装失败，已保留原始文件",
    "o.remuxTooSmall": "转封装结果异常偏小，已保留原始文件",
    "o.remuxed": "已转封装为 MP4：{0}",
    "o.durCancelled": "已取消定时停止",
    "o.durSet": "将在 {0} 分钟后自动停止录制",
    "o.durPrefNone": "录制时长：不限",
    "o.durPref": "录制时长：{0} 分钟",
    "o.notRecording": "当前没有在录制",
    "o.status": "录制中 {0} · {1} · {2}",
    "o.dirSet": "保存目录：{0}",
    "o.dirTitle": "选择录制保存目录",
    "o.dirOpenFailed": "打不开目录：{0}",
    "o.overlayUnavailable": "悬浮指示层不可用，请重启 IINA 后重试（录制不受影响）",
    "o.panelUnavailable": "当前 IINA 版本不支持插件侧边栏面板（需要 IINA 1.5 或更新），请从插件菜单操作",
    "o.overlayHidden": "悬浮指示层可能未显示（录制不受影响）",
    "o.selfTest": "悬浮层自检：{0}",

    "st.api": "API {0}",
    "st.ok": "可用",
    "st.missing": "缺失",
    "st.switch": "开关 {0}",
    "st.on": "开",
    "st.off": "关",
    "st.loadFile": "loadFile {0}",
    "st.called": "已调用",
    "st.notCalled": "未调用",
    "st.loadEvent": "加载事件 {0}",
    "st.yes": "有",
    "st.no": "无",
    "st.page": "页面 {0}",
    "st.loaded": "已加载",
    "st.noResponse": "无响应",
    "st.message": "消息 {0}",
    "st.passing": "通",
    "st.notPassing": "未通",
    "st.paints": "show 次数 {0}",
    "st.sep": "，",
  },

  en: {
    "m.start": "Start Recording",
    "m.stop": "Stop and Save",
    "m.panel": "Recording Panel",
    "m.duration": "Auto-Stop",
    "m.durNone": "No limit",
    "m.durMin": "{0} min",
    "m.durHour": "{0} h",
    "m.status": "Recording Status",
    "m.options": "Recording Options",
    "m.chooseDir": "Choose Output Folder…",
    "m.openDir": "Open Recordings Folder",
    "m.selfTest": "Indicator Self-Test",
    "m.ffmpegMissing": "⚠ ffmpeg not found · how to install",

    "o.dirFallback": "Cannot write to {0}; saving to {1} instead",
    "o.savingPrev": "Still saving the previous segment — try again in a moment",
    "o.nothingPlaying": "Nothing is playing",
    "o.noDir": "No writable folder for recordings. Set one in the plugin preferences.",
    "o.startFailed": "Could not start recording: unable to set the output path",
    "o.started": "Recording: {0}",
    "o.timeLimit": "Time limit reached — stopping",
    "o.pauseNotLive": "Paused — recording will not stop automatically",
    "o.pauseStopping": "Paused — stopping and saving in 3s (resume to cancel)",
    "o.pauseResumed": "Resumed — still recording",
    "o.noData": "No data written: this stream may not support direct recording",
    "o.segment": "Recording interrupted — new segment: {0}",
    "o.emptyStop": "Stopped: nothing was written. Check the folder permissions or try another container.",
    "o.noFfmpeg": "ffmpeg not found — original file kept",
    "o.ffmpegInstall": "Run brew install ffmpeg in Terminal, or grab a static build from ffmpeg.org. This item disappears once it is found.",
    "o.ffmpegMissingHint": "ffmpeg not found: recordings will not be remuxed to MP4. Install steps are in the last plugin menu item.",
    "o.remuxing": "Remuxing to MP4…",
    "o.remuxFailed": "Remux failed — original file kept",
    "o.remuxTooSmall": "Remux output looked truncated — original file kept",
    "o.remuxed": "Remuxed to MP4: {0}",
    "o.durCancelled": "Auto-stop cancelled",
    "o.durSet": "Will stop recording in {0} min",
    "o.durPrefNone": "Duration: no limit",
    "o.durPref": "Duration: {0} min",
    "o.notRecording": "Not recording right now",
    "o.status": "Recording {0} · {1} · {2}",
    "o.dirSet": "Output folder: {0}",
    "o.dirTitle": "Choose a folder for recordings",
    "o.dirOpenFailed": "Cannot open {0}",
    "o.overlayUnavailable": "Indicator unavailable — restart IINA and retry (recording is unaffected)",
    "o.panelUnavailable": "This IINA build has no plugin sidebar panel (needs IINA 1.5+) — use the plugin menu instead",
    "o.overlayHidden": "Indicator may not be visible (recording is unaffected)",
    "o.selfTest": "Indicator self-test: {0}",

    "st.api": "API {0}",
    "st.ok": "ok",
    "st.missing": "missing",
    "st.switch": "toggle {0}",
    "st.on": "on",
    "st.off": "off",
    "st.loadFile": "loadFile {0}",
    "st.called": "called",
    "st.notCalled": "not called",
    "st.loadEvent": "load event {0}",
    "st.yes": "yes",
    "st.no": "no",
    "st.page": "page {0}",
    "st.loaded": "loaded",
    "st.noResponse": "no response",
    "st.message": "messages {0}",
    "st.passing": "ok",
    "st.notPassing": "blocked",
    "st.paints": "show calls {0}",
    "st.sep": ", ",
  },
};

let localeCache = { key: null, at: 0 };

function detectLocale() {
  try {
    const tag = String(Intl.DateTimeFormat().resolvedOptions().locale || "");
    if (/^zh\b|^zh-/i.test(tag)) return "zh-Hans";
    if (/^en\b|^en-/i.test(tag)) return "en";
  } catch (e) {
    /* no Intl — fall through */
  }
  return FALLBACK_LOCALE;
}

function currentLocale() {
  let want = "auto";
  try {
    want = String(pref("language", "auto") || "auto");
  } catch (e) {
    want = "auto";
  }
  // Cache for a second so menu rebuilds and per-tick OSDs do not re-read the plist.
  const now = Date.now();
  if (localeCache.key === want && now - localeCache.at < 1000) return localeCache.value;
  const resolved = want === "auto" || !want ? detectLocale() : want;
  const value = I18N[resolved] ? resolved : FALLBACK_LOCALE;
  localeCache = { key: want, at: now, value: value };
  return value;
}

// Placeholders are positional: t("o.started", name) → "开始录制：name".
function t(key) {
  const args = Array.prototype.slice.call(arguments, 1);
  const dict = I18N[currentLocale()] || I18N[FALLBACK_LOCALE];
  let s = dict[key];
  if (s === undefined) s = I18N[FALLBACK_LOCALE][key];
  if (s === undefined) return key;
  return String(s).replace(/\{(\d+)\}/g, function (m, i) {
    const v = args[Number(i)];
    return v === undefined ? m : String(v);
  });
}

function sanitize(s, max) {
  const cleaned = String(s || "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\/\\:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\-]+/, "")
    .slice(0, max || 80)
    .trim();
  return cleaned || "recording";
}

function formatDuration(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return (h > 0 ? pad(h) + ":" : "") + pad(m) + ":" + pad(r);
}

function formatBytes(n) {
  if (!n || n < 0) return "0 B";
  if (n < 1024) return n + " B";
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return (v >= 100 ? v.toFixed(0) : v.toFixed(1)) + " " + units[i];
}

function sleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

function osd(msg) {
  try {
    core.osd(msg);
  } catch (e) {
    log.warn("osd failed: " + e);
  }
}

function alert(msg) {
  try {
    utils.ask(msg);
  } catch (e) {
    log.warn("alert failed: " + e);
  }
}

/* ------------------------------------------------------------------ *
 * Titles & file names
 * ------------------------------------------------------------------ */

function titleFromUrl(u) {
  const m = /^[a-z][a-z0-9+.\-]*:\/\/([^\/?#]+)(\/[^?#]*)?/i.exec(String(u || ""));
  if (!m) return "";
  const host = m[1].replace(/^www\./i, "");
  const segs = (m[2] || "").split("/").filter(Boolean);
  const last = segs.length ? segs[segs.length - 1] : "";
  const stem = last.replace(/\.[a-z0-9]{1,5}$/i, "");
  return stem ? stem + " - " + host : host;
}

function hostOf(u) {
  const m = /^[a-z][a-z0-9+.\-]*:\/\/([^\/?#]+)/i.exec(String(u || ""));
  return m ? m[1].replace(/^www\./i, "") : "stream";
}

function displayTitle() {
  let t = "";
  try {
    t = mpv.getString("media-title") || "";
  } catch (e) {
    t = "";
  }
  if (!t) t = core.status.title || "";
  if (!t) t = core.status.url || "";
  if (/^[a-z][a-z0-9+.\-]*:\/\//i.test(t)) t = titleFromUrl(t) || "stream";
  return sanitize(t, 80);
}

function dateTokens(d) {
  return {
    date: "" + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()),
    time: "" + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()),
  };
}

function buildFilename(ext) {
  const tpl = String(pref("filenameTemplate", "{title}_{date}-{time}"));
  const t = dateTokens(new Date());
  const name = tpl
    .replace(/\{title\}/g, displayTitle())
    .replace(/\{date\}/g, t.date)
    .replace(/\{time\}/g, t.time)
    .replace(/\{host\}/g, hostOf(core.status.url));
  return sanitize(name, 120) + "." + ext;
}

function uniquePath(dir, name) {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  let p = dir + "/" + name;
  let i = 2;
  while (file.exists(p) && i < 1000) {
    p = dir + "/" + stem + "-" + i + ext;
    i++;
  }
  return p;
}

// mpv's recorder writes raw packets through libavformat, so the output
// container must match the source. Never let the user force a different one:
// a mismatched extension produces a broken or empty file.
function pickExtension() {
  let fmt = "";
  try {
    fmt = String(mpv.getString("file-format") || "").toLowerCase();
  } catch (e) {
    fmt = "";
  }
  const url = String(core.status.url || "").toLowerCase();

  if (fmt.indexOf("mpegts") >= 0 || fmt.indexOf("hls") >= 0) return "ts";
  if (fmt.indexOf("matroska") >= 0 || fmt.indexOf("webm") >= 0) return "mkv";
  if (fmt.indexOf("mp4") >= 0 || fmt.indexOf("mov") >= 0) return "mp4";
  if (fmt.indexOf("flv") >= 0) return "flv";

  if (/\.m3u8(\?|$)/.test(url) || /\.ts(\?|$)/.test(url)) return "ts";
  if (/\.flv(\?|$)/.test(url)) return "flv";
  if (/\.mp4(\?|$)/.test(url)) return "mp4";

  return "ts";
}

/* ------------------------------------------------------------------ *
 * Output directory
 * ------------------------------------------------------------------ */

async function ensureDir(dir) {
  if (file.exists(dir)) return true;
  try {
    const r = await utils.exec("/bin/mkdir", ["-p", dir]);
    return r.status === 0 || file.exists(dir);
  } catch (e) {
    log.warn("mkdir failed for " + dir + ": " + e);
    return false;
  }
}

// NOTE: iina.file.delete() only works for @tmp and @data paths — it throws for
// anything else ("file.delete can only be called for @tmp and @data files").
// Testing writability with write+delete therefore always failed for user
// folders, which silently pushed recordings into the plugin data directory.
// `/bin/test -w` has no side effects at all.
async function isWritable(dir) {
  try {
    const r = await utils.exec("/bin/test", ["-w", dir]);
    return r.status === 0;
  } catch (e) {
    return false;
  }
}

async function resolveOutputDir() {
  const configured = String(pref("outputDir", "") || "").trim();
  const wanted = configured ? expand(configured) : "";
  const candidates = [];
  if (wanted) candidates.push(wanted);
  candidates.push(expand("~/Movies/IINA Recordings"));
  candidates.push(expand("@data/recordings"));

  for (let i = 0; i < candidates.length; i++) {
    const dir = candidates[i];
    try {
      if (!file.exists(dir)) await ensureDir(dir);
      if (file.exists(dir) && (await isWritable(dir))) {
        if (wanted && dir !== wanted) {
          osd(t("o.dirFallback", wanted, dir));
        }
        return dir;
      }
      log.warn("output dir not usable: " + dir);
    } catch (e) {
      log.warn("output dir rejected: " + dir + " (" + e + ")");
    }
  }
  return null;
}

async function getFileSize(p) {
  try {
    const r = await utils.exec("/usr/bin/stat", ["-f", "%z", p]);
    if (r.status !== 0) return -1;
    const n = parseInt(String(r.stdout || "").trim(), 10);
    return isNaN(n) ? -1 : n;
  } catch (e) {
    return -1;
  }
}

/* ------------------------------------------------------------------ *
 * Recording indicator (overlay)
 *
 * This is a native view drawn on top of the video, so it never reaches the
 * recorded file: stream-record copies demuxer packets, not rendered frames.
 * The overlay is non-interactive; clicks fall through to the player.
 * ------------------------------------------------------------------ */

const OVERLAY_RETRY_WINDOW = 4000; // ms — how long we keep retrying after loadFile
const OVERLAY_RETRY_STEP = 250; // ms

/* The overlay is the one thing that cannot be verified from the outside: it renders in a
 * WKWebView that never reaches the recording file, and every IINA overlay call fails
 * silently when its internal flag is false. So each step is appended to a log file in the
 * plugin data directory, and the page reports back through overlay.postMessage. The
 * "悬浮层自检" menu item prints a summary on screen and reveals that file. */
const DEBUG_LOG_NAME = "overlay-debug.log";
const DEBUG_LOG_MAX = 300;
let debugLines = [];

function debugLogPath() {
  try {
    const dir = utils.resolvePath("@data/");
    return dir ? String(dir).replace(/\/+$/, "") + "/" + DEBUG_LOG_NAME : "";
  } catch (e) {
    return "";
  }
}

function dbg(msg) {
  try {
    log.log("[overlay] " + msg);
  } catch (e) {
    /* ignore */
  }
  debugLines.push(new Date().toISOString().slice(11, 23) + "  " + msg);
  if (debugLines.length > DEBUG_LOG_MAX) debugLines.splice(0, debugLines.length - DEBUG_LOG_MAX);
  const p = debugLogPath();
  if (!p) return;
  try {
    file.write(p, debugLines.join("\n") + "\n");
  } catch (e) {
    /* ignore */
  }
}

function overlaySupported() {
  return !!(overlay && overlay.loadFile && overlay.show && overlay.postMessage);
}

function indicatorEnabled() {
  try {
    return pref("showIndicator", true) !== false;
  } catch (e) {
    return true;
  }
}

// overlay.loadFile() throws (IINA sets a JS exception) when the plugin is missing the
// `video-overlay` permission — which happens whenever Info.json gained the permission
// after the running instance was loaded. Say so once instead of failing silently.
function overlayUnavailable(msg) {
  if (state.overlayWarned) return;
  state.overlayWarned = true;
  log.warn("overlay unavailable: " + msg);
  osd(msg);
}

// IINA only flips its internal `overlayViewLoaded` flag inside DispatchQueue.main.async
// (JavascriptAPIOverlay.loadFile), and every other overlay method bails out while that
// flag is false. Plugin JS runs on a background serial queue, so calling
// loadFile -> show -> postMessage in one turn always loses the last two calls — the
// badge never receives a state message and stays invisible. So: issue the load exactly
// once, then keep retrying paint until the webview is actually ready.
function requestOverlay() {
  if (!overlaySupported()) {
    dbg("overlay API missing: " + typeof overlay);
    return false;
  }
  if (!indicatorEnabled()) {
    dbg("showIndicator is off — overlay not requested");
    return false;
  }
  if (state.overlayRequested) return true;
  try {
    overlay.loadFile("overlay.html");
    dbg("loadFile(overlay.html) issued");
  } catch (e) {
    dbg("loadFile threw: " + e);
    overlayUnavailable(t("o.overlayUnavailable"));
    return false;
  }
  state.overlayRequested = true;
  state.overlayLoaded = false;
  // NOTE: do NOT touch overlay.setClickable() here. It writes straight through to
  // `pluginInstance.overlayView`, which is a `lazy var` that IINA initialises on the main
  // queue inside loadFile's async block. Calling it from the plugin's own queue races that
  // initialiser and can end up with two PluginOverlayViews — one attached to the window,
  // one held by the instance — after which show() unhides the wrong one and nothing
  // appears. The default is already `isClickable = false`, so there is nothing to set.
  return true;
}

// The page sends "hello" once it is alive and "ack" for every state message it renders.
// Both directions are logged so a missing badge can be traced to load vs. delivery.
function bindOverlayMessages() {
  if (state.overlayBound) return;
  state.overlayBound = true;
  try {
    overlay.onMessage("hello", function (data) {
      state.overlayPageSeen = true;
      dbg("page hello " + safeJson(data));
      pushOverlayState(); // answer immediately so the badge starts counting at once
    });
    overlay.onMessage("ack", function (data) {
      state.overlayAck = true;
      state.overlayAckCount++;
      if (state.overlayAckCount <= 2) dbg("page ack #" + state.overlayAckCount + " " + safeJson(data));
    });
    overlay.onMessage("error", function (data) {
      dbg("page error " + safeJson(data));
    });
  } catch (e) {
    state.overlayBound = false;
    dbg("onMessage bind failed: " + e);
  }
}

function safeJson(v) {
  try {
    return JSON.stringify(v);
  } catch (e) {
    return String(v);
  }
}

function pushOverlayState() {
  if (!overlaySupported() || !state.overlayRequested) return;
  const seconds = state.active ? (Date.now() - state.sessionStartedAt) / 1000 : 0;
  try {
    overlay.postMessage("state", {
      recording: !!state.active,
      seconds: seconds,
      elapsed: formatDuration(seconds),
      size: formatBytes(state.displaySize),
    });
  } catch (e) {
    log.warn("overlay postMessage failed: " + e);
  }
}

function stopOverlayRetry() {
  if (state.overlayRetryTimer) {
    clearInterval(state.overlayRetryTimer);
    state.overlayRetryTimer = null;
  }
}

function paintOverlay() {
  if (!state.overlayWantVisible) return;
  state.overlayPaints++;
  try {
    overlay.show(); // silently no-ops until IINA's overlayViewLoaded flag flips
  } catch (e) {
    if (state.overlayPaints <= 2) dbg("show threw: " + e);
    return;
  }
  // After ~1.2s the flag must be set even if the load event was missed, so subscribe here
  // as well instead of depending on iina.plugin-overlay-loaded alone.
  if (state.overlayPaints === 5) {
    bindOverlayMessages();
    if (!state.overlayLoaded) dbg("no load event after 1.25s, subscribing anyway");
  }
  pushOverlayState();
}

function showOverlay() {
  if (!requestOverlay()) return;
  state.overlayWantVisible = true;
  dbg("showOverlay");
  paintOverlay();

  stopOverlayRetry();
  const deadline = Date.now() + OVERLAY_RETRY_WINDOW;
  state.overlayRetryTimer = setInterval(function () {
    if (!state.overlayWantVisible) {
      stopOverlayRetry();
      return;
    }
    if (Date.now() > deadline) {
      stopOverlayRetry();
      if (!state.overlayLoaded) {
        dbg("retry window expired without load event");
        overlayUnavailable(t("o.overlayHidden"));
      }
      return;
    }
    paintOverlay();
  }, OVERLAY_RETRY_STEP);
}

function hideOverlay() {
  state.overlayWantVisible = false;
  stopOverlayRetry();
  if (!overlaySupported() || !state.overlayRequested) return;
  try {
    overlay.hide();
  } catch (e) {
    /* ignore */
  }
}

// Emitted by IINA once the overlay webview finished loading (PluginOverlayView.didFinish).
// The event is player-scoped, so it can also come from another plugin's overlay — it is
// only used as a fast path here; the retry loop above is what guarantees delivery.
function handleOverlayLoaded() {
  if (!state.overlayRequested) return;
  state.overlayLoaded = true;
  dbg("iina.plugin-overlay-loaded");
  // Safe now: IINA has finished initialising the view on the main queue.
  try {
    overlay.setClickable(false);
  } catch (e) {
    /* ignore */
  }
  bindOverlayMessages();
  if (state.overlayWantVisible) paintOverlay();
}

async function refreshDisplaySize() {
  if (!state.active || !state.path) return;
  const size = await getFileSize(state.path);
  if (size > 0) state.displaySize = size;
}

function startTicker() {
  stopTicker();
  state.tickCount = 0;
  state.tickTimer = setInterval(function () {
    if (!state.active) return;
    state.tickCount++;
    if (state.tickCount % 3 === 0) refreshDisplaySize();
    // paintOverlay is idempotent (show() only clears isHidden), so re-asserting it
    // every second both delivers the elapsed/size update and heals the badge if the
    // webview finished loading late.
    paintOverlay();
    pushPanel();
  }, 1000);
}

function stopTicker() {
  if (state.tickTimer) {
    clearInterval(state.tickTimer);
    state.tickTimer = null;
  }
}

/* ------------------------------------------------------------------ *
 * Sidebar panel
 * ------------------------------------------------------------------ */

// IINA 1.5 起每个插件可以在「插件」侧边栏里挂一个自己的标签页（Info.json 的
// sidebarTab）。面板是独立的 WKWebView，拿不到 IINA API，只能靠 postMessage 和这里
// 通信。两处和 overlay 不一样，必须照 IINA 的实现来：
//   1. JavascriptAPISidebarView.loadFile 先 guard `mainWindow.loaded`，窗口没加载完
//      直接 throwError —— 所以只在 iina.window-loaded 之后调用；
//   2. loadFile 内部会 messageHub.clearListeners()，所以 onMessage 必须排在它之后，
//      写反了消息永远收不到。
const PANEL_PREF_KEYS = [
  "remuxToMp4",
  "includeCache",
  "rotateMode",
  "stopOnPause",
  "showIndicator",
  "revealInFinder",
];

function sidebarSupported() {
  return !!(sidebar && sidebar.loadFile && sidebar.postMessage && sidebar.onMessage && sidebar.show);
}

function panelPrefs() {
  return {
    remuxToMp4: !!pref("remuxToMp4", false),
    includeCache: pref("includeCache", true) !== false,
    rotateMode: String(pref("rotateMode", "follow") || "follow"),
    stopOnPause: pref("stopOnPause", true) !== false,
    showIndicator: pref("showIndicator", true) !== false,
    revealInFinder: pref("revealInFinder", true) !== false,
  };
}

function panelMinutes() {
  let minutes = 0;
  try {
    minutes = state.durationExplicit
      ? state.durationLimit / 60
      : Number(pref("defaultDuration", 0)) || 0;
  } catch (e) {
    minutes = 0;
  }
  return Math.round(minutes);
}

// 面板要的东西一次给全：它没有自己的 IINA API，每渲染一个字段都得靠这条消息。
function panelState() {
  const seconds = state.active ? (Date.now() - state.sessionStartedAt) / 1000 : 0;
  const ff = resolveFfmpeg();
  let dir = state.dir || String(pref("outputDir", "") || "");
  if (!dir) dir = expand("~/Movies/IINA Recordings");
  return {
    locale: currentLocale(),
    recording: !!state.active,
    starting: !!state.starting,
    stopping: !!state.stopping,
    idle: !!core.status.idle,
    elapsed: formatDuration(seconds),
    size: formatBytes(state.displaySize),
    file: state.path ? basename(state.path) : "",
    lastFile: state.lastFile ? basename(state.lastFile) : "",
    dir: dir,
    minutes: panelMinutes(),
    prefs: panelPrefs(),
    ffmpeg: { ok: !!ff, path: ff ? String(ff) : "" },
  };
}

function pushPanel() {
  if (!sidebarSupported() || !state.panelRequested) return;
  try {
    sidebar.postMessage("state", panelState());
  } catch (e) {
    log.warn("sidebar.postMessage failed: " + e);
  }
}

function requestPanel() {
  if (!sidebarSupported()) return false;
  if (state.panelRequested) return true;
  try {
    sidebar.loadFile("sidebar.html");
  } catch (e) {
    // 窗口还没加载完时 IINA 会抛；iina.window-loaded 之后会再试一次
    if (!state.panelWarned) {
      state.panelWarned = true;
      dbg("sidebar.loadFile deferred: " + e);
    }
    return false;
  }
  state.panelRequested = true;
  bindPanelMessages();
  dbg("sidebar.loadFile(sidebar.html) issued");
  return true;
}

// 只挂 iina.window-loaded 还不够稳：插件是在 player 初始化时加载的，如果那一刻窗口
// 已经建好，事件早就过去了，标签页会一直空着。所以再补一条短轮询，直到 loadFile 成功。
let panelLoadTries = 0;
function tryLoadPanel() {
  if (state.panelRequested || !sidebarSupported()) return;
  if (requestPanel()) return;
  if (panelLoadTries++ < 24) setTimeout(tryLoadPanel, 500);
}

function bindPanelMessages() {
  if (state.panelBound) return;
  state.panelBound = true;
  try {
    sidebar.onMessage("hello", function () {
      state.panelPageSeen = true;
      dbg("panel hello");
      pushPanel();
    });
    sidebar.onMessage("toggle", function () {
      if (state.stopping) {
        osd(t("o.savingPrev"));
        return;
      }
      if (state.active) stopRecording("panel");
      else startRecording("panel");
    });
    sidebar.onMessage("setPref", function (data) {
      const key = data && data.key;
      if (PANEL_PREF_KEYS.indexOf(key) < 0) return; // 面板不能写任意偏好
      try {
        preferences.set(key, data.value);
        preferences.sync();
      } catch (e) {
        log.warn("panel setPref failed: " + e);
      }
      rebuildMenu();
      pushPanel();
    });
    sidebar.onMessage("duration", function (data) {
      setDuration(Number(data && data.minutes) || 0);
      pushPanel();
    });
    sidebar.onMessage("chooseDir", async function () {
      let dir = "";
      try {
        dir = await utils.chooseFile(t("o.dirTitle"), { chooseDir: true });
      } catch (e) {
        log.warn("chooseFile failed: " + e);
      }
      dir = normalizeDirChoice(dir);
      if (dir) {
        preferences.set("outputDir", dir);
        try {
          preferences.sync();
        } catch (e) {
          /* ignore */
        }
        osd(t("o.dirSet", dir));
      }
      pushPanel();
    });
    sidebar.onMessage("openDir", function () {
      revealLast();
      pushPanel();
    });
    sidebar.onMessage("recheck", function () {
      recordFfmpegState(true);
      rebuildMenu();
      pushPanel();
    });
  } catch (e) {
    state.panelBound = false;
    log.warn("sidebar.onMessage failed: " + e);
  }
}

function showPanel() {
  if (!sidebarSupported()) {
    osd(t("o.panelUnavailable"));
    return;
  }
  requestPanel();
  try {
    sidebar.show();
  } catch (e) {
    log.warn("sidebar.show failed: " + e);
    osd(t("o.panelUnavailable"));
    return;
  }
  state.panelShown++;
  // 页面可能刚创建还没 ready；页面自己的 hello 会再要一次，这里补两拍兜住
  setTimeout(pushPanel, 250);
  setTimeout(pushPanel, 900);
}

/* ------------------------------------------------------------------ *
 * Recording lifecycle
 * ------------------------------------------------------------------ */

function setRecordPath(p) {
  try {
    mpv.set(REC_PROP, p);
  } catch (e) {
    log.error("failed to set " + REC_PROP + ": " + e);
    return false;
  }
  return true;
}

// demuxer 缓存末尾的时间戳。mpv 的 demuxer-cache-state 是 JSON 字符串：顶层
// cache-end 只算到最慢的那条流，ts-per-stream 里各流的 cache-end 可能更大，取最大。
function cacheEndFromState() {
  try {
    const raw = mpv.getString("demuxer-cache-state");
    if (!raw) return 0;
    const cs = JSON.parse(raw);
    let best = Number(cs && cs["cache-end"]);
    if (!isFinite(best)) best = 0;
    const streams = (cs && cs["ts-per-stream"]) || [];
    for (let i = 0; i < streams.length; i++) {
      const v = Number(streams[i] && streams[i]["cache-end"]);
      if (isFinite(v) && v > best) best = v;
    }
    return best > 0 ? best : 0;
  } catch (e) {
    return 0;
  }
}

// 缓存段的文件名：和主文件同目录、同扩展名（扩展名决定 recorder 用哪个封装器，
// 两段要能被 ffmpeg 的 concat demuxer 直接拼起来，容器必须一致）。
function headPathFor(path) {
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash) : ".";
  const m = /\.([^.\/]+)$/.exec(path);
  return dir + "/.live-recorder-head." + (m ? m[1] : "ts");
}

// 把 demuxer 缓存里「进度条位置 → 缓存末尾」这一段导出成文件（mpv 的 dump-cache 命令）。
// 成功返回 head 路径；未开启 / 缓存里没有领先数据 / 命令失败一律返回 null，调用方退回
// 「从新包开始录」。IINA 的 mpv.command 走 mpv_command，是同步的，返回时 dump 已写完。
//
// 必须在 setRecordPath 之后紧接着调用：此时 stream-record 已经开始写新到的包，dump 只取
// 之前缓存里的包，两段正好首尾相接；中间不要有 await，否则边界会重复或漏包。
async function dumpCacheHead(path) {
  if (!pref("includeCache", true)) return null;
  // 缓存段和续录段要靠转封装那一趟用 ffmpeg 拼起来，没开就没有地方拼
  if (!pref("remuxToMp4", false)) return null;
  if (!resolveFfmpeg()) return null;
  if (typeof mpv.command !== "function") return null;

  const head = headPathFor(path);

  // 重新取时间和缓存范围，紧接着的 dump-cache 用的是最新值。这里不能有 await：
  // 一旦让出线程，新到的包会一边进主文件、一边进缓存，边界就会重复。
  let pos = NaN;
  try {
    pos = mpv.getNumber("time-pos");
  } catch (e) {
    pos = NaN;
  }
  if (!isFinite(pos) || pos < 0) return null;

  const cacheEnd = cacheEndFromState();
  if (!(cacheEnd > pos + CACHE_HEAD_MIN_AHEAD)) return null;

  try {
    mpv.command("dump-cache", [
      pos.toFixed(3),
      (cacheEnd + CACHE_HEAD_MARGIN).toFixed(3),
      head,
    ]);
  } catch (e) {
    log.warn("dump-cache failed: " + e);
    return null;
  }

  const size = file.exists(head) ? await getFileSize(head) : -1;
  if (size <= 0) {
    if (file.exists(head)) await removeFile(head);
    log.warn("dump-cache produced no data, falling back to live edge");
    return null;
  }
  log.log("cached head dumped: " + head + " (" + formatBytes(size) + ")");
  return head;
}

async function startRecording(reason) {
  if (state.active || state.starting) return;
  if (state.stopping) {
    osd(t("o.savingPrev"));
    return;
  }
  state.starting = true;
  state.headPath = null;
  try {
    if (core.status.idle) {
      osd(t("o.nothingPlaying"));
      return;
    }

    const dir = await resolveOutputDir();
    if (!dir) {
      alert(t("o.noDir"));
      return;
    }
    state.dir = dir;

    const path = uniquePath(dir, buildFilename(pickExtension()));
    // 上一次异常退出可能留下同名的缓存段临时文件，先清掉，免得 dump-cache 失败时
    // 把旧文件当成这次的缓存段
    const staleHead = headPathFor(path);
    if (file.exists(staleHead)) await removeFile(staleHead);
    if (!setRecordPath(path)) {
      osd(t("o.startFailed"));
      return;
    }

    const applied = String(mpv.getString(REC_PROP) || "");
    if (applied && applied !== path) {
      log.warn("mpv reports a different record path: " + applied);
    }

    // 紧接着把缓存里「进度条位置 → 缓存末尾」这一段倒出来（失败自动退回从新包开始录）
    state.headPath = await dumpCacheHead(path);

    state.active = true;
    state.stopping = false;
    state.path = path;
    state.segments = [path];
    state.sessionStartedAt = Date.now();
    state.segmentStartedAt = Date.now();
    state.lastSize = 0;
    state.displaySize = 0;
    state.lastGrowthAt = Date.now();
    state.pauseWarned = false;
    clearPauseTimer();

    const limitFromPref = Number(pref("defaultDuration", 0)) * 60;
    const limit = state.durationExplicit ? state.durationLimit : limitFromPref;
    state.durationLimit = limit > 0 ? limit : 0;
    if (limit > 0) scheduleAutoStop(limit);
    else clearAutoStop();

    startWatchdog();
    rebuildMenu();
    showOverlay();
    startTicker();
    pushPanel();

    osd(t("o.started", basename(path)));
    log.log("recording to " + path + (reason ? " (" + reason + ")" : ""));
  } finally {
    state.starting = false;
  }
}

function scheduleAutoStop(seconds) {
  clearAutoStop();
  state.durationLimit = seconds;
  state.autoStopTimer = setTimeout(function () {
    state.autoStopTimer = null;
    osd(t("o.timeLimit"));
    stopRecording("time-limit");
  }, seconds * 1000);
}

function clearAutoStop() {
  if (state.autoStopTimer) {
    clearTimeout(state.autoStopTimer);
    state.autoStopTimer = null;
  }
}

function clearPauseTimer() {
  if (state.pauseTimer) {
    clearTimeout(state.pauseTimer);
    state.pauseTimer = null;
  }
}

// 直播流在 mpv 里并不是「时长未知」：HTTP-FLV 直播的 duration 会随时间递增（实测
// 4.2 → 5.2 → 6.2 …），HLS 直播则是当前播放列表窗口的长度，都有正数返回值。
// 所以不能拿 duration 判断是不是直播，否则暂停收尾和自动开录永远不会触发。
// 判据改用「是否网络资源」：本地文件暂停不会停录，网络流（FLV/HLS/RTMP…）会。
function isNetworkStream() {
  try {
    return !!core.status.isNetworkResource;
  } catch (e) {
    return false;
  }
}

// IINA 默认 keep-open=yes：推流结束时 mpv 停在最后一帧并自己置 pause=true，文件
// 不会被卸载，所以 IINA 1.5.2 不会给插件发 mpv.end-file（实测）。此时唯一可靠的
// 信号是 mpv 的 eof-reached 属性。
function eofReached() {
  try {
    return !!mpv.getFlag("eof-reached");
  } catch (e) {
    return false;
  }
}

function handlePauseChanged() {
  if (!state.active) return;

  if (core.status.paused) {
    // 推流已经结束：立即收尾，不用等暂停的 3 秒宽限（也等不来 resume）。
    if (eofReached()) {
      log.log("eof reached, stopping recording");
      stopRecording("eof");
      return;
    }

    // A paused mpv stops reading, so the recorder writes nothing. Keeping the
    // session "recording" only inflates the elapsed time, so finish the file.
    if (!pref("stopOnPause", true) || !isNetworkStream()) {
      if (!state.pauseWarned) {
        state.pauseWarned = true;
        osd(t("o.pauseNotLive"));
      }
      return;
    }

    clearPauseTimer();
    osd(t("o.pauseStopping"));
    state.pauseTimer = setTimeout(function () {
      state.pauseTimer = null;
      if (!state.active || !core.status.paused) return;
      stopRecording("paused");
    }, PAUSE_STOP_DELAY);
    return;
  }

  if (state.pauseTimer) {
    clearPauseTimer();
    osd(t("o.pauseResumed"));
  }
  state.pauseWarned = false;
}

async function stopRecording(reason, silent) {
  if (!state.active || state.stopping) return;
  state.stopping = true;
  state.active = false;

  // 趁播放器还停在这个文件上抓一次旋转角。后面要等文件落盘、甚至要等换台，
  // 那时 `video-params/rotate` 未必还属于这段录像。
  state.rotation = displayRotation();
  // 开始录制时倒出的缓存段先收下来：下面会把 state 清空，而且落盘还要等
  let headPath = state.headPath;
  state.headPath = null;

  stopWatchdog();
  stopTicker();
  clearAutoStop();
  clearPauseTimer();

  const segments = state.segments.slice();
  const lastPath = state.path;

  try {
    mpv.set(REC_PROP, "");
  } catch (e) {
    log.warn("failed to clear " + REC_PROP + ": " + e);
  }

  state.path = null;
  state.segments = [];
  state.durationLimit = 0;
  state.durationExplicit = false;
  rebuildMenu();
  hideOverlay();
  pushPanel(); // 面板立刻显示「正在保存…」，别等 1 秒的 ticker

  await sleep(400);

  let total = 0;
  let largest = null;
  let largestSize = -1;
  for (let i = 0; i < segments.length; i++) {
    const size = await getFileSize(segments[i]);
    if (size > 0) total += size;
    if (size > largestSize) {
      largestSize = size;
      largest = segments[i];
    }
  }

  let headSize = -1;
  if (headPath && file.exists(headPath)) headSize = await getFileSize(headPath);

  // 主文件没写进任何数据（例如暂停时点了录制）但缓存段倒出来了：把它顶上来当主文件，
  // 否则用户看到「没有录到数据」，缓存段却成了隐藏文件留在目录里。
  if ((!largest || largestSize <= 0) && headSize > 0 && lastPath) {
    try {
      const r = await utils.exec("/bin/mv", ["-f", headPath, lastPath]);
      if (r && r.status === 0) {
        const moved = await getFileSize(lastPath);
        if (moved > 0) {
          largest = lastPath;
          largestSize = moved;
          total = moved;
          headPath = null;
        }
      }
    } catch (e) {
      log.warn("failed to promote cached head: " + e);
    }
  }

  const elapsed = (Date.now() - state.sessionStartedAt) / 1000;

  if (!largest || largestSize <= 0) {
    if (headPath && file.exists(headPath)) await removeFile(headPath);
    if (!silent) {
      osd(t("o.noData"));
      log.error("no data written for " + (lastPath || "(unknown)") + " reason=" + reason);
    }
  } else {
    // 缓存段只和第一段首尾相接；中途续录换过段就丢弃，避免把不相干的两段硬拼
    const useHead = headPath && headSize > 0 && largest === segments[0] ? headPath : null;
    if (headPath && !useHead) await removeFile(headPath);

    if (!silent) {
      const parts = segments.length > 1 ? "（" + segments.length + " 段）" : "";
      osd(
        "录制结束：" +
          basename(largest) +
          parts +
          " · " +
          formatBytes(total) +
          " · " +
          formatDuration(elapsed)
      );
    }
    // remux 成功后原文件已经被删掉，所以要用它返回的路径——否则 reveal 的是一个
    // 不存在的文件，Finder 只会把目录窗口提到前面，不选中任何东西。
    if (pref("remuxToMp4", false)) {
      largest = (await remux(largest, useHead)) || largest;
      if (useHead && file.exists(useHead)) await removeFile(useHead);
    } else if (useHead) {
      // 没开转封装就没地方拼两段，只保留续录的主文件
      await removeFile(useHead);
      log.warn("cached head dropped: remuxToMp4 is off");
    }
    state.lastFile = largest;
    if (pref("revealInFinder", true)) revealPath(largest);
  }

  state.stopping = false;
  pushPanel();
}

async function restartSegment() {
  if (!state.active) return;
  const dir = state.dir || (await resolveOutputDir());
  if (!dir) return;
  const path = uniquePath(dir, buildFilename(pickExtension()));
  if (!setRecordPath(path)) return;

  state.path = path;
  state.segments.push(path);
  state.segmentStartedAt = Date.now();
  state.lastSize = 0;
  state.displaySize = 0;
  state.lastGrowthAt = Date.now();

  osd(t("o.segment", basename(path)));
  log.warn("restarted recording into " + path);
}

function startWatchdog() {
  stopWatchdog();
  state.watchdogTimer = setInterval(function () {
    watchdogTick();
  }, WATCHDOG_INTERVAL);
}

function stopWatchdog() {
  if (state.watchdogTimer) {
    clearInterval(state.watchdogTimer);
    state.watchdogTimer = null;
  }
}

async function watchdogTick() {
  if (!state.active || !state.path) return;

  // 推流结束但 pause.changed 没来的情况（例如用户关了 keep-open-pause，或暂停事件
  // 早于录制启动）：watchdog 发现 eof-reached 就收尾，别让它挂成假录制。
  if (eofReached()) {
    log.log("eof reached (watchdog), stopping recording");
    await stopRecording("eof");
    return;
  }

  const size = await getFileSize(state.path);
  if (size < 0) return; // stat failed — stay quiet

  if (size > state.lastSize) {
    state.lastSize = size;
    state.lastGrowthAt = Date.now();
    return;
  }

  const segmentAge = (Date.now() - state.segmentStartedAt) / 1000;
  if (state.lastSize === 0 && segmentAge > FIRST_DATA_TIMEOUT) {
    log.error("no data after " + Math.round(segmentAge) + "s, aborting");
    osd(t("o.emptyStop"));
    await stopRecording("no-data", true);
    return;
  }

  const stalled = (Date.now() - state.lastGrowthAt) / 1000;
  const paused = core.status.paused;
  if (stalled > STALL_SECONDS && !paused && pref("autoResume", true)) {
    log.warn("no growth for " + Math.round(stalled) + "s, restarting segment");
    await restartSegment();
  }
}

/* ------------------------------------------------------------------ *
 * Optional remux
 * ------------------------------------------------------------------ */

function resolveFfmpeg() {
  const configured = String(pref("ffmpegPath", "") || "").trim();
  const candidates = [];
  if (configured) candidates.push(expand(configured));
  candidates.push("ffmpeg");
  candidates.push("/opt/homebrew/bin/ffmpeg");
  candidates.push("/usr/local/bin/ffmpeg");
  candidates.push("/usr/bin/ffmpeg");

  for (let i = 0; i < candidates.length; i++) {
    try {
      if (utils.fileInPath(candidates[i])) return candidates[i];
    } catch (e) {
      /* ignore */
    }
  }
  return null;
}

// 设置页只有 iina.preferences（没有 utils），没法自己判断 ffmpeg 装没装，所以由主文件
// 探测后写回偏好，设置页读这两个键显示状态。只在结果变化时写盘，避免每次重建菜单都
// 碰一次 plist。
let lastFfmpegState = null;
function recordFfmpegState(force) {
  const ff = resolveFfmpeg();
  const key = ff || "";
  if (!force && key === lastFfmpegState) return ff;
  lastFfmpegState = key;
  try {
    preferences.set("ffmpegDetected", key);
    preferences.set("ffmpegCheckedAt", Math.floor(Date.now() / 1000));
    preferences.sync();
  } catch (e) {
    /* 偏好写失败不影响录制 */
  }
  return ff;
}

// ffprobe ships next to ffmpeg; it is only used to decide the bitstream filter and// whether the file starts mid-GOP, so a missing probe is not fatal.
function resolveFfprobe(ff) {
  const sibling = String(ff).replace(/ffmpeg([^\/]*)$/, "ffprobe$1");
  const candidates = [];
  if (sibling !== ff) candidates.push(sibling);
  candidates.push("ffprobe");
  candidates.push("/opt/homebrew/bin/ffprobe");
  candidates.push("/usr/local/bin/ffprobe");
  for (let i = 0; i < candidates.length; i++) {
    try {
      if (utils.fileInPath(candidates[i])) return candidates[i];
    } catch (e) {
      /* ignore */
    }
  }
  return null;
}

async function probeStdout(probe, args) {
  try {
    const r = await utils.exec(probe, args);
    if (!r || r.status !== 0) return "";
    return String(r.stdout || "");
  } catch (e) {
    return "";
  }
}

async function probeVideoCodec(probe, src) {
  const out = await probeStdout(probe, [
    "-hide_banner",
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=codec_name",
    "-of",
    "default=nw=1:nk=1",
    src,
  ]);
  const first = out.split("\n")[0] || "";
  return first.trim();
}

// The recorder starts at the current playback position, which is usually mid-GOP, so
// the first packets are P-frames referencing a keyframe that was never written. Those
// frames decode to garbage — and they are the frames macOS grabs for the thumbnail.
async function probeFirstKeyframe(probe, src) {
  const out = await probeStdout(probe, [
    "-hide_banner",
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "packet=pts_time,flags",
    "-of",
    "csv=p=0",
    "-read_intervals",
    "%+#600",
    src,
  ]);
  const lines = out.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const parts = lines[i].split(",");
    if (parts.length < 2 || parts[1].indexOf("K") < 0) continue;
    const t = parseFloat(parts[0]);
    if (isFinite(t)) return t;
  }
  return -1;
}

const MAX_TRIM_SECONDS = 12; // don't throw away more than a GOP or two

// 屏幕上实际看到的旋转角（顺时针）。
//
// 只读 `video-params/rotate`。mpv 在 f_decoder_wrapper.c 里已经把容器声明的角度
// 和用户的 `video-rotate` 合成到帧参数里（`m.rotate = (m.rotate + video_rotate) % 360`），
// 而 `video-params` 暴露的正是滤镜链输入帧的参数（f_output_chain.c 的 input_params），
// 所以拿到的就是最终显示角度。**不能再加一次 `video-rotate`**——那样用户转过的角度会被
// 算两遍：转 90° 存成 180°，转 180° 变成 0°。
//
// `video-rotate = -1`（mpv 的「不旋转」）时 mpv 直接把 rotate 清零，这里自然也是 0。
// 只处理 90 的整数倍：插件写矩阵/转像素只支持 90° 步进。
function displayRotation() {
  let net = 0;
  try {
    net = mpv.getNumber("video-params/rotate") || 0;
  } catch (e) {
    /* 流没有这个属性时按 0 */
  }
  const deg = ((Math.round(net) % 360) + 360) % 360;
  return deg % 90 === 0 ? deg : 0;
}

// ffmpeg 的 transpose 滤镜：1 = 顺时针 90，2 = 逆时针 90。180 用两次翻转避免再采样。
function transposeFilter(deg) {
  if (deg === 90) return "transpose=1";
  if (deg === 180) return "hflip,vflip";
  if (deg === 270) return "transpose=2";
  return "";
}

// ffmpeg concat demuxer 的列表文件用单引号包路径，路径里的 ' 要写成 '\''
function concatQuote(p) {
  return String(p).replace(/'/g, "'\\''");
}

async function probeMediaDuration(probe, src) {
  const out = await probeStdout(probe, [
    "-hide_banner",
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=nw=1:nk=1",
    src,
  ]);
  const v = parseFloat(out.split("\n")[0] || "");
  return isFinite(v) && v > 0 ? v : NaN;
}

async function probeFirstVideoPts(probe, src) {
  const out = await probeStdout(probe, [
    "-hide_banner",
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "packet=pts_time",
    "-of",
    "csv=p=0",
    "-read_intervals",
    "%+#3",
    src,
  ]);
  const lines = out.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const t = parseFloat(String(lines[i]).split(",")[0]);
    if (isFinite(t)) return t;
  }
  return NaN;
}

// Returns the path that actually holds the recording when this is done: the MP4 on
// success, the untouched source on every early return or failure. The caller reveals
// that path in Finder — revealing `src` after a successful remux would point at a file
// that no longer exists, and Finder just opens the folder without selecting anything.
//
// `head`（可选）是开始录制时用 dump-cache 倒出的缓存段（进度条位置 → 缓存末尾）。
// 它会和续录的主文件 src 用 concat demuxer 拼在一起，再走同样的 MPEG-TS 重建流程。
async function remux(src, head) {
  if (/\.mp4$/i.test(src)) return src;
  const ff = resolveFfmpeg();
  if (!ff) {
    osd(t("o.noFfmpeg"));
    return src;
  }
  const out = src.replace(/\.[^.\/]+$/, "") + ".mp4";
  if (file.exists(out)) return out;

  const probe = resolveFfprobe(ff);
  const slash = src.lastIndexOf("/");
  const dir = slash >= 0 ? src.slice(0, slash) : ".";
  const tmp = dir + "/.live-recorder-remux.ts";
  const listPath = dir + "/.live-recorder-concat.txt";

  // 两段的时间轴各自从 0 开始，直接拼会在接缝处停顿/音画不同步：续录段的第一个
  // 视频包可能比它的时间轴零点晚一点（先读到的是音频包）。用
  // 「缓存段时长 - 续录段首个视频包 pts」当续录段的起始偏移，写进 concat 列表。
  let useHead = false;
  let offset = NaN;
  if (head) {
    const hs = file.exists(head) ? await getFileSize(head) : -1;
    if (hs > 0) {
      const headDur = probe ? await probeMediaDuration(probe, head) : NaN;
      const srcFirst = probe ? await probeFirstVideoPts(probe, src) : NaN;
      if (isFinite(headDur) && headDur > 0) {
        offset = headDur - (isFinite(srcFirst) && srcFirst >= 0 ? srcFirst : 0);
        if (!(offset > 0)) offset = headDur;
        useHead = true;
      }
    }
  }

  const codec = probe ? await probeVideoCodec(probe, useHead ? head : src) : "";
  const keyframe = probe && !useHead ? await probeFirstKeyframe(probe, src) : -1;
  // 停止录制那一刻抓到的角度（见 stopRecording）——那时播放器还在这个文件上
  const rot = state.rotation || 0;

  const bsf =
    codec === "h264" ? "h264_mp4toannexb" : codec === "hevc" ? "hevc_mp4toannexb" : "";
  const trim = keyframe > 0.05 && keyframe <= MAX_TRIM_SECONDS;

  osd(t("o.remuxing"));
  try {
    if (useHead) {
      const list =
        "file '" +
        concatQuote(head) +
        "'\nduration " +
        offset.toFixed(6) +
        "\nfile '" +
        concatQuote(src) +
        "'\n";
      file.write(listPath, list);
    }

    // Pass 1 — MPEG-TS. mpv's recorder writes a bogus `avcC`: a placeholder SPS that
    // claims H.264 Level 1.0 while the stream is really 720x1280 Level 3.1. ffmpeg and
    // mpv ignore that and decode from the in-band SPS, but AVFoundation trusts `avcC`
    // and refuses the file outright — no Finder thumbnail, no Quick Look. Going through
    // MPEG-TS forces ffmpeg to rebuild the parameter sets from the actual bitstream.
    const pass1 = ["-hide_banner", "-loglevel", "error", "-y"];
    if (useHead) {
      // 缓存段从关键帧开始，不需要也不应该再按关键帧裁剪
      pass1.push("-f", "concat", "-safe", "0", "-i", listPath);
    } else {
      if (trim) pass1.push("-ss", keyframe.toFixed(3));
      pass1.push("-i", src);
    }
    pass1.push("-map", "0:v:0", "-map", "0:a:0?", "-dn", "-sn", "-c", "copy");
    if (bsf) pass1.push("-bsf:v", bsf);
    pass1.push("-f", "mpegts", tmp);

    const r1 = await utils.exec(ff, pass1);
    if (useHead) await removeFile(listPath);
    if (r1.status !== 0) {
      osd(t("o.remuxFailed"));
      log.error("ffmpeg pass1 failed: " + (r1.stderr || r1.status));
      await removeFile(tmp);
      return src;
    }

    // Pass 2 — MP4 with the regenerated parameter sets. faststart puts `moov` up front
    // so Finder/Quick Look can read metadata without scanning the whole file.
    //
    // 旋转：`stream-record` 写的是原始包，画面朝向跟播放时看到的无关，所以在这一步补。
    //   follow（默认）—— 写 display matrix，零重编码，播放器按矩阵旋转显示
    //   bake          —— 重编码把像素真的转过来，慢且有损，但不怕元数据被剥掉
    const mode = String(pref("rotateMode", "follow") || "follow");
    const rotate = rot > 0 && mode !== "off" ? rot : 0;
    const bake = rotate > 0 && mode === "bake";

    const pass2 = ["-hide_banner", "-loglevel", "error", "-y"];
    // -display_rotation 是输入选项，必须写在 -i 之前；它按逆时针计角度，所以要取补角。
    if (rotate && !bake) pass2.push("-display_rotation", String((360 - rotate) % 360));
    pass2.push("-i", tmp);
    pass2.push("-map", "0:v:0", "-map", "0:a:0?", "-dn", "-sn");
    if (bake) {
      pass2.push("-vf", transposeFilter(rotate));
      // crf 18 + veryfast：肉眼接近无损，又不会让长录制的收尾拖太久
      pass2.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p");
      pass2.push("-c:a", "copy");
    } else {
      pass2.push("-c", "copy");
      if (codec === "hevc") pass2.push("-tag:v", "hvc1"); // AVFoundation only takes hvc1
    }
    pass2.push("-map_metadata", "-1");
    pass2.push("-movflags", "+faststart", "-avoid_negative_ts", "make_zero", out);

    const r2 = await utils.exec(ff, pass2);
    await removeFile(tmp);

    const size = file.exists(out) ? await getFileSize(out) : -1;
    if (r2.status !== 0 || size <= 0) {
      osd(t("o.remuxFailed"));
      log.error("ffmpeg pass2 failed: " + (r2.stderr || r2.status));
      // ffmpeg 失败时也会把 `out` 创建出来（0 字节或写到一半的 mp4）。留着的话用户
      // 看到一个和源文件同名、双击打不开的空壳，比没有更糟。
      await removeFile(out);
      return src;
    }

    // Deleting the source is irreversible, so refuse when the MP4 came out suspiciously
    // small (a truncated pass 2). A `-c copy` remux lands within a few percent of the
    // source, so 5% is nowhere near any legitimate result.
    const srcSize = await getFileSize(src);
    if (srcSize > 0 && size < srcSize * 0.05) {
      osd(t("o.remuxTooSmall"));
      log.error("remux output too small: " + size + " vs " + srcSize);
      // 截断的产物同样不能留：源文件还在，用户重试一次还能得到完整结果。
      await removeFile(out);
      return src;
    }

    // Delete the source outright instead of moving it to the Trash: a long recording is
    // hundreds of MB and would sit in the Trash until the user empties it manually.
    // Only reached once pass 2 exited cleanly and the MP4 passed the size check.
    await removeFile(src);
    if (file.exists(src)) {
      log.warn("原文件删除失败，仍保留：" + src);
      return src;
    }
    osd(t("o.remuxed", basename(out)));
    return out;
  } catch (e) {
    await removeFile(tmp);
    await removeFile(listPath);
    await removeFile(out);
    osd(t("o.remuxFailed"));
    log.error("ffmpeg exec error: " + e);
    return src;
  }
}

// Reveal a recording in Finder. `iina.file.showInFinder` maps to
// NSWorkspace.activateFileViewerSelecting, which *selects* the file — but only when the
// path still exists. On a missing path it silently opens the enclosing folder instead,
// which is exactly the "it just brought Finder forward" symptom: the caller was passing
// the source file after remux had already deleted it. Fall back to the folder on
// purpose here, so the user at least lands in the right place.
function revealPath(p) {
  if (!p) return false;
  try {
    if (file.exists(p)) {
      file.showInFinder(p);
      return true;
    }
    const slash = p.lastIndexOf("/");
    const dir = slash > 0 ? p.slice(0, slash) : "";
    if (dir && file.exists(dir)) {
      file.showInFinder(dir);
      return true;
    }
  } catch (e) {
    log.warn("showInFinder failed: " + e);
  }
  return false;
}

// 「打开所在文件夹」的共用实现：优先定位最近一次录制的文件，没有记录就退回目录本身。
function revealLast() {
  if (state.lastFile && file.exists(state.lastFile)) {
    if (revealPath(state.lastFile)) return true;
  }
  const dir = state.dir || String(pref("outputDir", "") || "");
  const target = dir ? expand(dir) : expand("~/Movies/IINA Recordings");
  if (revealPath(target)) return true;
  osd(t("o.dirOpenFailed", target));
  return false;
}

// Delete a file for real. iina.file.delete() refuses anything outside @tmp / @data
// ("file.delete can only be called for @tmp and @data files"), and file.trash() leaves
// the payload in the Trash. Shelling out to /bin/rm works for any path the plugin can
// reach and actually removes the bytes.
async function removeFile(p) {
  try {
    await utils.exec("/bin/rm", ["-f", p]);
  } catch (e) {
    log.warn("rm failed: " + e);
  }
}

/* ------------------------------------------------------------------ *
 * Menu
 *
 * IINA keeps ONE "Plugins" NSMenu for the whole app and rebuilds it from
 * `PlayerCore.active.plugins` only (MenuController.updatePluginMenu →
 * pluginMenu.removeAllItems(), triggered by windowDidBecomeMain). Every other
 * player's NSMenuItem gets deallocated — but JavascriptPluginMenuItem holds it as
 * `unowned var nsMenuItem: NSMenuItem?`, so any later write to `.title` /
 * `.selected` / `.enabled` from a non-active player dereferences freed memory and
 * Swift calls abort():
 *
 *   PlayerCore.fileLoaded → EventController.emit → JavascriptPluginMenuItem.selected.setter
 *   → swift_abortRetainUnowned → SIGABRT
 *
 * That is the multi-window crash. So we never mutate a menu item after creating it:
 * whenever the menu should change we throw the whole menu away and rebuild with fresh
 * objects. Fresh objects carry no stale `unowned` reference; if this player isn't the
 * active one IINA simply links them the next time its window becomes main.
 * ------------------------------------------------------------------ */

let menuSignature = "";
let rebuildQueued = false;
// IINA evaluates the plugin entry inside `dispatch_once` (PlayerCore.createPlayerCore →
// loadPlugins → JavascriptPluginInstance.init). Utility.executeOnMainThread runs the block
// *synchronously* when already on the main thread, so calling menu.forceUpdate() during
// boot re-enters that same dispatch_once and libdispatch kills the process:
//   "BUG IN CLIENT OF LIBDISPATCH: trying to lock recursively" → SIGTRAP at launch.
// IINA builds the menu itself (updatePluginMenu on windowDidBecomeMain), so during boot we
// only populate menuItems and never ask for a refresh.
let menuBooted = false;

function menuSignatureNow() {
  let minutes = 0;
  try {
    minutes = state.durationExplicit
      ? state.durationLimit / 60
      : Number(pref("defaultDuration", 0)) || 0;
  } catch (e) {
    minutes = 0;
  }
  // 缺 ffmpeg 时「录制选项」里会多一条安装提示，签名里必须带上它，否则装好之后
  // 菜单不会重建、提示项一直挂着。
  return (
    (state.active ? "rec" : "idle") +
    "|" +
    minutes +
    "|" +
    currentLocale() +
    "|" +
    (pref("remuxToMp4", false) ? "rm+" : "rm-") +
    "|" +
    (resolveFfmpeg() ? "ff+" : "ff-")
  );
}

// Deferred by a tick: rebuilding inside a menu item's own action handler would pull the
// NSMenu out from under AppKit while it is still dispatching that action.
function rebuildMenu() {
  if (rebuildQueued) return;
  rebuildQueued = true;
  setTimeout(function () {
    rebuildQueued = false;
    applyMenu(false);
  }, 0);
}

function applyMenu(force) {
  const sig = menuSignatureNow();
  if (!force && sig === menuSignature) return;
  menuSignature = sig;
  try {
    menu.removeAllItems();
  } catch (e) {
    log.warn("menu.removeAllItems failed: " + e);
  }
  buildMenuItems();
  if (!menuBooted) return; // 启动阶段绝不能碰 forceUpdate，见上面 menuBooted 的注释
  try {
    menu.forceUpdate();
  } catch (e) {
    log.warn("menu.forceUpdate failed: " + e);
  }
}

function setDuration(minutes) {
  state.durationExplicit = true;
  if (state.active) {
    if (minutes === 0) {
      clearAutoStop();
      state.durationLimit = 0;
      osd(t("o.durCancelled"));
    } else {
      scheduleAutoStop(minutes * 60);
      osd(t("o.durSet", minutes));
    }
  } else {
    state.durationLimit = minutes * 60;
    osd(minutes === 0 ? t("o.durPrefNone") : t("o.durPref", minutes));
  }
  rebuildMenu();
}

function buildMenuItems() {
  let currentMinutes = 0;
  try {
    currentMinutes = state.durationExplicit
      ? state.durationLimit / 60
      : Number(pref("defaultDuration", 0)) || 0;
  } catch (e) {
    currentMinutes = 0;
  }

  // IINA renders at most FIVE first-level items per plugin; everything after that is
  // pushed into a "More…" submenu (MenuController.updatePluginMenu increments its counter
  // for every item, separators included). So keep this list short, flat and separator-free
  // — one contiguous block, otherwise the group reads like several different plugins.
  menu.addItem(
    menu.item(
      state.active ? t("m.stop") : t("m.start"),
      function () {
        if (state.active) stopRecording("user");
        else startRecording("user");
      },
      { keyBinding: "Ctrl+Shift+r" }
    )
  );

  // 面板是控制条按钮之外最接近「一键入口」的东西：IINA 不开放控制条按钮给插件，
  // 但侧边栏标签页是官方支持的（Info.json 的 sidebarTab），摆在一级菜单里才好找。
  menu.addItem(menu.item(t("m.panel"), showPanel));

  const durationMenu = menu.item(t("m.duration"));
  [
    { minutes: 0, label: t("m.durNone") },
    { minutes: 30, label: t("m.durMin", 30) },
    { minutes: 60, label: t("m.durHour", 1) },
    { minutes: 120, label: t("m.durHour", 2) },
  ].forEach(function (opt) {
    durationMenu.addSubMenuItem(
      menu.item(
        opt.label,
        function () {
          setDuration(opt.minutes);
        },
        { selected: opt.minutes === currentMinutes }
      )
    );
  });
  menu.addItem(durationMenu);

  // 一级菜单只留「开始/停止、录制面板、定时停止、录制选项」四项（缺 ffmpeg 时多一条
  // 安装提示，正好用满 IINA 的 5 项上限）。录制状态挪进选项里——面板已经实时显示，
  // 菜单里再占一格不值得。
  const optionsMenu = menu.item(t("m.options"));
  optionsMenu.addSubMenuItem(
    menu.item(t("m.status"), function () {
      if (!state.active) {
        osd(t("o.notRecording"));
        return;
      }
      const path = state.path;
      const elapsed = (Date.now() - state.sessionStartedAt) / 1000;
      getFileSize(path).then(function (size) {
        osd(t("o.status", formatDuration(elapsed), formatBytes(size > 0 ? size : 0), basename(path)));
      });
    })
  );
  optionsMenu.addSubMenuItem(
    menu.item(t("m.chooseDir"), async function () {
      let dir = "";
      try {
        // IINA 的 utils.chooseFile 返回的是 Promise（resolve 出路径字符串），不是字符串。
        // 少写一个 await，存进偏好的就是 Promise 对象，落到 plist 里变成 "[object Object]",
        // 之后每次录制都往一个叫 [object Object] 的目录写。
        dir = await utils.chooseFile(t("o.dirTitle"), { chooseDir: true });
      } catch (e) {
        log.warn("chooseFile failed: " + e);
      }
      dir = normalizeDirChoice(dir);
      if (!dir) return;
      preferences.set("outputDir", dir);
      try {
        preferences.sync();
      } catch (e) {
        /* ignore */
      }
      osd(t("o.dirSet", dir));
    })
  );
  optionsMenu.addSubMenuItem(
    menu.item(t("m.openDir"), function () {
      // 优先定位到最近一次录制的文件：打开所在文件夹的同时把它选中，用户一眼就能
      // 找到刚录的东西。没有录制记录时退回目录本身。
      revealLast();
    })
  );
  // Troubleshooting aid: the badge lives in a WKWebView, so there is no way to tell from
  // the outside whether it loaded, whether it was shown, or whether messages get through.
  // This prints the whole chain in one line and reveals the log file.
  optionsMenu.addSubMenuItem(
    menu.item(t("m.selfTest"), function () {
      const parts = [
        t("st.api", overlaySupported() ? t("st.ok") : t("st.missing")),
        t("st.switch", indicatorEnabled() ? t("st.on") : t("st.off")),
        t("st.loadFile", state.overlayRequested ? t("st.called") : t("st.notCalled")),
        t("st.loadEvent", state.overlayLoaded ? t("st.yes") : t("st.no")),
        t("st.page", state.overlayPageSeen ? t("st.loaded") : t("st.noResponse")),
        t("st.message", state.overlayAck ? t("st.passing") : t("st.notPassing")),
        t("st.paints", state.overlayPaints),
      ];
      dbg("self-test: " + parts.join(" | "));
      osd(t("o.selfTest", parts.join(t("st.sep"))));
      if (!state.overlayWantVisible) {
        showOverlay();
        // Not recording — drop the badge again so a test run does not leave a fake REC.
        if (!state.active) setTimeout(hideOverlay, 8000);
      }
      setTimeout(function () {
        const p = debugLogPath();
        if (p) revealPath(p);
      }, 1600);
    })
  );
  menu.addItem(optionsMenu);

  // 开了转封装却找不到 ffmpeg 时，把它摆在最外层（IINA 每个插件只渲染前 5 个一级项，
  // 这时正好用满 5 个）。放进子菜单里等于藏起来——用户不会为了一个「录制完了没转成
  // MP4」的问题去翻选项。
  if (pref("remuxToMp4", false) && !resolveFfmpeg()) {
    menu.addItem(
      menu.item(t("m.ffmpegMissing"), function () {
        osd(t("o.ffmpegInstall"));
      })
    );
  }
}

/* ------------------------------------------------------------------ *
 * Events
 * ------------------------------------------------------------------ */

function registerEvents() {
  event.on("iina.file-loaded", function () {
    if (state.active) stopRecording("new-file");
    hideOverlay();
    state.durationLimit = 0;
    state.durationExplicit = false;
    rebuildMenu();

    if (!pref("autoStart", false)) return;
    if (isNetworkStream()) {
      setTimeout(function () {
        startRecording("auto");
      }, 800);
    }
  });

  event.on("mpv.end-file", function () {
    if (state.active) stopRecording("end-file");
  });

  event.on("iina.window-will-close", function () {
    if (state.active) stopRecording("window-close", true);
    hideOverlay();
  });

  event.on("iina.plugin-overlay-loaded", handleOverlayLoaded);

  // 侧边栏面板的 webview 要等窗口建好才能 loadFile（IINA 里 loadFile 会先 guard
  // mainWindow.loaded），所以这里只挂事件，不在启动阶段直接调。
  event.on("iina.window-loaded", function () {
    dbg("iina.window-loaded");
    requestPanel();
  });

  event.on("mpv.pause.changed", handlePauseChanged);
}

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */

applyMenu(true); // 只建 item，不刷新菜单（启动阶段刷新会重入 dispatch_once 直接崩）
setTimeout(function () {
  menuBooted = true;
}, 1000);
// Reset the diagnostic trail per launch so it always describes the current run.
// 必须放在 tryLoadPanel() 之前，否则面板那几行会被这里清掉。
debugLines = [];
registerEvents();
tryLoadPanel();
log.log("Live Recorder loaded");

// The language preference has no change event, so poll it: switching language in the
// preferences page should relabel the menu without restarting IINA.
//
// 同一个轮询顺带处理设置页的「重新检测 ffmpeg」：偏好页只有 iina.preferences，碰不到
// 文件系统，只能写一个时间戳，由这里重新探测并把结果写回偏好给它显示。
let lastLocale = currentLocale();
let lastProbeRequest = 0;
setInterval(function () {
  const now = currentLocale();
  if (now !== lastLocale) {
    lastLocale = now;
    rebuildMenu();
  }

  let req = 0;
  try {
    req = Number(pref("ffmpegProbeRequest", 0)) || 0;
  } catch (e) {
    req = 0;
  }
  if (req && req !== lastProbeRequest) {
    lastProbeRequest = req;
    recordFfmpegState(true);
    rebuildMenu();
  }
}, 2000);

// 启动就探一次，设置页一打开就能看到状态（不用等下面那个 6 秒的提示）。
recordFfmpegState();

// 缺 ffmpeg 又开着转封装，录完才发现等于白等一场。装完插件第一次启动时提示一次
// （6 秒后，确保窗口已经建好、OSD 有地方显示），之后靠菜单里那条常驻项提醒——
// 每次都弹会变成噪音，用户可能就是想保留原文件。
setTimeout(function () {
  if (!pref("remuxToMp4", false) || resolveFfmpeg()) return;
  if (String(pref("ffmpegHintShown", "") || "") === "1") return;
  try {
    preferences.set("ffmpegHintShown", "1");
    preferences.sync();
  } catch (e) {
    /* 偏好写失败就下次再提示 */
  }
  osd(t("o.ffmpegMissingHint"));
}, 6000);
dbg(
  "boot: overlay=" +
    (overlaySupported() ? "yes" : "no") +
    " indicator=" +
    (indicatorEnabled() ? "on" : "off") +
    " sidebar=" +
    (sidebarSupported() ? "yes" : "no") +
    " data=" +
    (debugLogPath() || "?")
);
