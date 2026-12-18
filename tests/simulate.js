// 无 IINA 环境下的逻辑自测：用 mock 的 iina 对象加载 main.js，
// 走一遍「开始录制 → 写文件 → 停止录制」的主链路。
// 运行：node tests/simulate.js

const fs = require("fs");
const path = require("path");
const vm = require("vm");

// 运行时文件就在仓库根（IINA 的源码安装兜底路径要求 entry 在根上）
const rootDir = path.join(__dirname, "..");
const source = fs.readFileSync(path.join(rootDir, "main.js"), "utf8");

const calls = [];
const handlers = {};
const files = new Map();
const dirs = new Set();
const prefs = {
  // 固定语言，避免测试结果随机器的系统语言变化
  language: "zh-Hans",
  outputDir: "",
  filenameTemplate: "{title}_{date}-{time}",
  defaultDuration: 0,
  autoResume: true,
  remuxToMp4: false,
  revealInFinder: false,
  ffmpegPath: "",
  autoStart: false,
};

// 模拟磁盘上已持久化的偏好（IINA 的 .preferences/<id>.plist）
const DISK_PLIST =
  "/Users/test/plugins/.preferences/com.j45un.iina-live-recorder.plist";
let diskPlistContent = "";

let recordPath = "";
let fileFormat = "mpegts";
// 模拟 mpv 的 eof-reached（推流结束时为 true；keep-open 下不会触发 end-file）
let eofReachedFlag = false;
let menuItems = [];
const overlayFiles = [];
const overlayStates = [];
let overlayClickable = null;
let overlayShown = false;
// 真实 IINA 行为：overlay.loadFile() 在 DispatchQueue.main.async 里才把
// overlayViewLoaded 置 true，在此之前 show()/postMessage()/hide() 全部被静默丢弃。
let overlayViewLoaded = false;
let overlayDropped = 0;
const overlayListeners = {};
const OVERLAY_LOAD_DELAY = 120;

// 侧边栏面板：真实实现里 loadFile 会 messageHub.clearListeners()，
// 所以「先 onMessage 再 loadFile」的写法会让监听全部消失——这里照抄这个行为。
const sidebarFiles = [];
const sidebarStates = [];
const sidebarListeners = {};
let sidebarLoaded = false;
let sidebarShown = 0;
let sidebarHidden = 0;
// IINA 的 sidebar.loadFile 会先 guard mainWindow.loaded，窗口没好就 throwError
let windowLoaded = false;

// 转封装相关
const ffmpegCalls = [];
// 让第二趟 ffmpeg 失败：用来验证失败路径不会留下半成品 MP4
let ffmpegFail = false;
// 模拟本机没装 ffmpeg
let ffmpegAvailable = true;
// 旋转：容器自带的角度（video-params/rotate 的容器部分）与用户在 IINA 里转的角度（video-rotate）。
// 真实的 mpv 会把两者相加后写进帧参数，`video-params/rotate` 读到的就是这个合成值，
// 所以 mock 也按同样口径返回（见 getNumber）。
let rotateContainer = 0;
let rotateUser = 0;
const ffprobeCalls = [];
let ffprobeCodec = "h264";
// 含缓存起录：模拟 mpv 的播放位置与 demuxer 缓存末尾（cacheEnd > timePos 才会触发
// dump-cache）。dumpCacheOk=false 时 dump-cache 只留下 0 字节文件，验证回退路径。
let timePos = 0;
let cacheEnd = 0;
let dumpCacheOk = true;
const dumpCalls = [];
const writtenText = new Map();

// 菜单：多开崩溃回归用
const menuMutations = [];
let menuRebuilds = 0;
// 一级菜单分组：IINA 只渲染前 5 个一级项，其余塞进「More…」
let topLevel = [];
let builtTopLevel = [];

const iina = {
  core: {
    status: {
      idle: false,
      paused: false,
      duration: 0,
      position: 10,
      url: "https://live.example.com/chan/index.m3u8",
      title: "测试频道 4K",
      isNetworkResource: true,
    },
    osd: (m) => calls.push(["osd", m]),
    pause: () => {},
    resume: () => {},
  },
  event: {
    on: (name, cb) => {
      handlers[name] = cb;
      return "id:" + name;
    },
    off: () => {},
  },
  mpv: {
    getString: (k) => {
      if (k === "stream-record") return recordPath;
      if (k === "file-format") return fileFormat;
      if (k === "media-title") return "测试频道 4K";
      if (k === "demuxer-cache-state") {
        if (!(cacheEnd > 0)) return "";
        return JSON.stringify({ "cache-end": cacheEnd, "ts-per-stream": [] });
      }
      return "";
    },
    getNumber: (k) => {
      // mpv 的 video-params/rotate 已经是 (容器角度 + video-rotate) % 360；
      // video-rotate = -1（「不旋转」）时 mpv 把角度清零
      if (k === "video-params/rotate") {
        if (rotateUser < 0) return 0;
        return (((rotateContainer + rotateUser) % 360) + 360) % 360;
      }
      if (k === "video-rotate") return rotateUser;
      if (k === "time-pos") return timePos;
      return 0;
    },
    getFlag: (k) => {
      if (k === "eof-reached") return eofReachedFlag;
      return false;
    },
    set: (k, v) => {
      if (k === "stream-record") {
        recordPath = v;
        if (v) files.set(v, 0);
      }
      calls.push(["mpv.set", k, v]);
    },
    command: (name, args) => {
      calls.push(["mpv.command", name].concat(args || []));
      if (name === "dump-cache") {
        dumpCalls.push((args || []).slice());
        const head = args && args[2];
        if (head) files.set(head, dumpCacheOk ? 1024 * 1024 : 0);
      }
    },
  },
  menu: {
    item: (title, action, opts) => {
      const item = {
        _title: title,
        _selected: !!(opts && opts.selected),
        action,
        enabled: true,
        keyBinding: opts && opts.keyBinding,
        children: [],
        addSubMenuItem(child) {
          this.children.push(child);
          return child;
        },
      };
      // 真实 IINA 里 JavascriptPluginMenuItem 用 `unowned var nsMenuItem` 持有原生菜单项，
      // 窗口切换后那个菜单项会被释放，之后再写 .title/.selected 就是 use-after-free → abort()。
      // 这里把写入全部记下来，断言插件创建后不再改写。
      Object.defineProperty(item, "title", {
        get() {
          return this._title;
        },
        set(v) {
          menuMutations.push(["title", v]);
          this._title = v;
        },
      });
      Object.defineProperty(item, "selected", {
        get() {
          return this._selected;
        },
        set(v) {
          menuMutations.push(["selected", v]);
          this._selected = v;
        },
      });
      menuItems.push(item);
      return item;
    },
    separator: () => ({ separator: true }),
    addItem: (item) => {
      calls.push(["menu.add", item && item.title]);
      topLevel.push(item && item.separator ? "<separator>" : String(item && item.title));
    },
    forceUpdate: () => calls.push(["menu.forceUpdate"]),
    removeAllItems: () => {
      menuRebuilds++;
      menuItems.length = 0;
      // 记住最近一次完整构建的一级菜单，用来断言「只有一个区块」
      builtTopLevel = topLevel.slice();
      topLevel.length = 0;
    },
  },
  utils: {
    resolvePath: (p) =>
      String(p)
        .replace(/^~/, "/Users/test")
        .replace(/^@data/, "/Users/test/plugins/.data/com.j45un.iina-live-recorder"),
    fileInPath: (p) => ffmpegAvailable && (p === "ffmpeg" || p === "ffprobe"),
    exec: async (bin, args) => {
      calls.push(["exec", bin, args.join(" ")]);
      if (bin === "/bin/mkdir") {
        dirs.add(args[args.length - 1]);
        return { status: 0, stdout: "", stderr: "" };
      }
      if (bin === "/usr/bin/stat") {
        const p = args[args.length - 1];
        return { status: 0, stdout: String(files.get(p) || 0), stderr: "" };
      }
      if (bin === "/bin/test") {
        return { status: dirs.has(args[1]) ? 0 : 1, stdout: "", stderr: "" };
      }
      if (bin === "/bin/rm") {
        files.delete(args[args.length - 1]);
        return { status: 0, stdout: "", stderr: "" };
      }
      if (bin === "/bin/mv") {
        const src = args[args.length - 2];
        const dst = args[args.length - 1];
        if (files.has(src)) {
          files.set(dst, files.get(src));
          files.delete(src);
          return { status: 0, stdout: "", stderr: "" };
        }
        return { status: 1, stdout: "", stderr: "No such file" };
      }
      if (bin === "ffprobe") {
        ffprobeCalls.push(args.join(" "));
        const joined = args.join(" ");
        if (joined.indexOf("stream=codec_name") >= 0) {
          return { status: 0, stdout: ffprobeCodec + "\n", stderr: "" };
        }
        if (joined.indexOf("packet=pts_time,flags") >= 0) {
          // 模拟「录制从 GOP 中间开始」：前两帧不是关键帧
          return {
            status: 0,
            stdout: "0.000000,___\n0.033000,___\n1.161000,K__\n1.194000,___\n",
            stderr: "",
          };
        }
        if (joined.indexOf("format=duration") >= 0) {
          // 缓存段（dump-cache 产物）的时长
          return { status: 0, stdout: "7.685167\n", stderr: "" };
        }
        if (joined.indexOf("packet=pts_time") >= 0) {
          // 续录段首个视频包的 pts（比时间轴零点晚一点，先读到的是音频包）
          return { status: 0, stdout: "0.231567\n0.298233\n0.364900\n", stderr: "" };
        }
        return { status: 0, stdout: "", stderr: "" };
      }
      if (bin === "ffmpeg") {
        ffmpegCalls.push(args);
        const out = args[args.length - 1];
        if (ffmpegFail && args.indexOf("+faststart") >= 0) {
          // 第二趟失败时 ffmpeg 也会把输出文件建出来（0 字节）——正是要清理的东西
          files.set(out, 0);
          return { status: 1, stdout: "", stderr: "Error opening output file" };
        }
        files.set(out, 2 * 1024 * 1024);
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
    ask: (m) => {
      calls.push(["ask", m]);
      return true;
    },
    chooseFile: () => Promise.resolve("/Users/test/Chosen Folder"),
  },
  file: {
    exists: (p) => files.has(p) || dirs.has(p) || p === DISK_PLIST,
    write: (p, c) => {
      calls.push(["file.write", p]);
      writtenText.set(p, String(c));
      files.set(p, String(c).length);
    },
    read: (p) => {
      if (p === DISK_PLIST) return diskPlistContent;
      throw new Error("unexpected read: " + p);
    },
    delete: (p) => {
      calls.push(["file.delete", p]);
      files.delete(p);
    },
    showInFinder: (p) => calls.push(["reveal", p]),
    trash: (p) => calls.push(["trash", p]),
  },
  preferences: {
    get: (k) => prefs[k],
    set: (k, v) => {
      prefs[k] = v;
    },
    sync: () => {},
  },
  overlay: {
    loadFile: (p) => {
      overlayFiles.push(p);
      overlayViewLoaded = false;
      setTimeout(() => {
        overlayViewLoaded = true;
        if (handlers["iina.plugin-overlay-loaded"]) handlers["iina.plugin-overlay-loaded"]();
      }, OVERLAY_LOAD_DELAY);
    },
    setClickable: (v) => {
      overlayClickable = v;
    },
    postMessage: (name, data) => {
      if (!overlayViewLoaded) {
        overlayDropped++;
        return;
      }
      if (name === "state") overlayStates.push(data);
    },
    onMessage: (name, cb) => {
      if (!overlayViewLoaded) {
        overlayDropped++;
        return;
      }
      overlayListeners[name] = cb;
    },
    show: () => {
      if (!overlayViewLoaded) {
        overlayDropped++;
        return;
      }
      overlayShown = true;
    },
    hide: () => {
      if (!overlayViewLoaded) return;
      overlayShown = false;
    },
  },
  sidebar: {
    loadFile: (p) => {
      if (!windowLoaded) {
        throw new Error("sidebar.loadFile called when window is not available");
      }
      sidebarFiles.push(p);
      // IINA: JavascriptAPISidebarView.loadFile 内部 messageHub.clearListeners()
      for (const k of Object.keys(sidebarListeners)) delete sidebarListeners[k];
      sidebarLoaded = true;
    },
    show: () => {
      sidebarShown++;
    },
    hide: () => {
      sidebarHidden++;
    },
    postMessage: (name, data) => {
      if (!sidebarLoaded) return;
      if (name === "state") sidebarStates.push(data);
    },
    onMessage: (name, cb) => {
      if (!sidebarLoaded) return; // 窗口/页面没加载好时注册不上
      sidebarListeners[name] = cb;
    },
  },
  console: {
    log: (m) => calls.push(["log", m]),
    warn: (m) => calls.push(["warn", m]),
    error: (m) => calls.push(["error", m]),
  },
};

const sandbox = {
  iina,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  Promise,
  Date,
  Math,
  JSON,
  parseInt,
  parseFloat,
  isNaN,
  isFinite,
  String,
  Number,
  Array,
  Object,
  RegExp,
};
sandbox.global = sandbox;

vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: "main.js" });

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL: " + msg);
    process.exitCode = 1;
    return false;
  }
  console.log("ok  - " + msg);
  return true;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

(async function run() {
  assert(menuItems.length >= 4, "菜单项已注册（" + menuItems.length + " 项）");

  // ---- 多语言表完整性（两份字典各自自洽，且没有用到未定义的 key） ----
  function extractDict(text, head, tail) {
    const start = text.indexOf(head);
    if (start < 0) return null;
    const end = text.indexOf(tail, start);
    if (end < 0) return null;
    const literal = text.slice(start + head.length - 1, end).replace(/;\s*$/, "");
    try {
      return new Function("return " + literal)();
    } catch (e) {
      console.error("解析字典失败: " + e.message);
      return null;
    }
  }

  const mainDict = extractDict(source, "const I18N = {", "let localeCache");
  assert(!!mainDict, "main.js 里能找到 I18N 表");
  if (mainDict) {
    const zh = Object.keys(mainDict["zh-Hans"] || {}).sort();
    const en = Object.keys(mainDict.en || {}).sort();
    assert(zh.length > 20, "中文文案齐全（" + zh.length + " 条）");
    assert(
      JSON.stringify(zh) === JSON.stringify(en),
      "中英文 key 完全对齐（缺失：" +
        JSON.stringify(zh.filter((k) => en.indexOf(k) < 0).concat(en.filter((k) => zh.indexOf(k) < 0))) +
        "）"
    );
    const used = [];
    const re = /\bt\("([a-z][\w.]*)"/g;
    let m;
    while ((m = re.exec(source))) used.push(m[1]);
    const missing = used.filter((k) => (mainDict.en || {})[k] === undefined);
    assert(missing.length === 0, "t() 用到的 key 都有定义（缺失：" + JSON.stringify(missing) + "）");
  }

  const prefHtml = fs.readFileSync(path.join(rootDir, "preferences.html"), "utf8");
  const prefDict = extractDict(prefHtml, "var I18N = {", "var FALLBACK");
  assert(!!prefDict, "preferences.html 里能找到 I18N 表");
  if (prefDict) {
    const zh = Object.keys(prefDict["zh-Hans"] || {}).sort();
    const en = Object.keys(prefDict.en || {}).sort();
    assert(
      JSON.stringify(zh) === JSON.stringify(en),
      "设置页中英文 key 完全对齐（缺失：" +
        JSON.stringify(zh.filter((k) => en.indexOf(k) < 0).concat(en.filter((k) => zh.indexOf(k) < 0))) +
        "）"
    );
    const usedKeys = [];
    const re = /data-i18n(?:-html|-placeholder)?="([^"]+)"/g;
    let mm;
    while ((mm = re.exec(prefHtml))) usedKeys.push(mm[1]);
    const missing = usedKeys.filter((k) => (prefDict.en || {})[k] === undefined);
    assert(
      missing.length === 0,
      "设置页引用的 key 都有定义（共 " + usedKeys.length + " 处，缺失：" + JSON.stringify(missing) + "）"
    );
  }

  // 侧边栏面板是第三个独立的 JS 上下文，同样自带一份字典
  const sideHtml = fs.readFileSync(path.join(rootDir, "sidebar.html"), "utf8");
  const sideDict = extractDict(sideHtml, "var I18N = {", "var FALLBACK");
  assert(!!sideDict, "sidebar.html 里能找到 I18N 表");
  if (sideDict) {
    const zh = Object.keys(sideDict["zh-Hans"] || {}).sort();
    const en = Object.keys(sideDict.en || {}).sort();
    assert(
      JSON.stringify(zh) === JSON.stringify(en),
      "面板中英文 key 完全对齐（缺失：" +
        JSON.stringify(zh.filter((k) => en.indexOf(k) < 0).concat(en.filter((k) => zh.indexOf(k) < 0))) +
        "）"
    );
    const usedKeys = [];
    const re = /data-i18n(?:-html|-placeholder)?="([^"]+)"/g;
    let mm;
    while ((mm = re.exec(sideHtml))) usedKeys.push(mm[1]);
    const missing = usedKeys.filter((k) => (sideDict.en || {})[k] === undefined);
    assert(
      missing.length === 0,
      "面板引用的 key 都有定义（共 " + usedKeys.length + " 处，缺失：" + JSON.stringify(missing) + "）"
    );
  }

  const info = JSON.parse(fs.readFileSync(path.join(rootDir, "Info.json"), "utf8"));
  assert(
    !!(info.sidebarTab && info.sidebarTab.name),
    "Info.json 声明了 sidebarTab（否则 IINA 不会挂出标签页）"
  );
  assert(
    !!(info.localized && info.localized["zh-Hans"] && info.localized["zh-Hans"].sidebarTab),
    "sidebarTab 有中文标题"
  );

  const toggle = menuItems.find((i) => /录制直播/.test(i.title));
  assert(!!toggle, "找到「开始录制直播」菜单项");
  assert(toggle.keyBinding === "Ctrl+Shift+r", "快捷键为 Ctrl+Shift+r");
  assert(!menuItems.some((i) => /按钮|指示器/.test(i.title)), "菜单里没有残留的按钮/指示器项");
  assert(menuMutations.length === 0, "创建菜单项后不再改写 .title/.selected");
  assert(menuRebuilds >= 1, "启动时整表重建菜单（" + menuRebuilds + " 次）");
  // 启动阶段（applicationDidFinishLaunching → createPlayerCore 的 dispatch_once 里）
  // 调 menu.forceUpdate() 会重入同一个 dispatch_once，libdispatch 直接 SIGTRAP 杀进程。
  assert(
    !calls.some((c) => c[0] === "menu.forceUpdate"),
    "启动阶段绝不刷新菜单（否则 IINA 一启动就崩）"
  );

  // 磁盘偏好里有 outputDir，但运行中的 plugin 实例读不到（模拟真实故障）
  diskPlistContent =
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' +
    "<key>outputDir</key><string>/Users/test/Custom Recordings</string>" +
    "<key>container</key><string>mp4</string>" +
    "</dict></plist>";

  toggle.action();
  await sleep(300);

  // 多开崩溃回归：IINA 切窗口时 updatePluginMenu() 会把非活动窗口的 NSMenuItem 全部释放，
  // 而 JavascriptPluginMenuItem 用 `unowned` 持有它。插件若在创建后改写菜单项就会 abort()。
  assert(
    menuMutations.length === 0,
    "录制开始后仍没有任何菜单项被改写（多开不崩）"
  );
  assert(menuRebuilds >= 2, "状态变化走整表重建而不是就地改写（" + menuRebuilds + " 次）");

  // 菜单只有「一个区块」：无分隔符、一级项不超过 5 个（IINA 超过就把剩下的塞进 More…，
  // 看上去就像被拆成了好几个插件）
  assert(
    builtTopLevel.every((t) => t !== "<separator>"),
    "一级菜单没有分隔符：" + JSON.stringify(builtTopLevel)
  );
  assert(
    builtTopLevel.length <= 5,
    "一级菜单不超过 5 项（IINA 硬限制），实际 " + builtTopLevel.length + "：" + JSON.stringify(builtTopLevel)
  );

  assert(recordPath.length > 0, "开始录制后 stream-record 已设置");
  assert(
    recordPath.indexOf("/Users/test/Custom Recordings/") === 0,
    "偏好目录生效（即使内存里的 preferences 是空的）：" + recordPath
  );
  assert(/\.ts$/.test(recordPath), "mpegts 源自动用 .ts，磁盘里的 container=mp4 被忽略");
  assert(/测试频道/.test(recordPath), "文件名包含清洗后的标题");
  assert(
    !/[\/\\:*?"<>|]/.test(recordPath.slice(recordPath.lastIndexOf("/") + 1)),
    "文件名无非法字符"
  );

  const writableChecks = calls.filter((c) => c[0] === "exec" && c[1] === "/bin/test");
  assert(writableChecks.length > 0, "用 /bin/test -w 检测目录可写");
  const badDeletes = calls.filter((c) => c[0] === "file.delete");
  assert(badDeletes.length === 0, "不再用 file.delete 探测目录（它只允许 @data/@tmp）");

  // 悬浮指示层：只在录制中出现，且不拦截鼠标
  assert(overlayFiles.length === 1 && overlayFiles[0] === "overlay.html", "加载 overlay.html");
  assert(overlayClickable === false, "指示层不可点击（点击穿透到播放器）");
  assert(
    overlayDropped > 0,
    "加载完成前的 show/postMessage 被丢弃（真实 IINA 行为），靠重试补上"
  );
  assert(overlayShown === true, "录制中显示指示层");
  const lastState = overlayStates[overlayStates.length - 1];
  assert(lastState && lastState.recording === true, "指示层收到录制状态");
  assert(
    lastState && typeof lastState.seconds === "number",
    "指示层收到秒数（页面本地计时用）"
  );
  assert(/^00:0/.test(lastState.elapsed), "指示层显示计时：" + (lastState && lastState.elapsed));

  // 诊断链路：页面回传消息必须已订阅，且日志落到 @data（否则出问题时无法定位）
  assert(!!overlayListeners.hello, "订阅页面 hello（确认 webview 真的加载了页面）");
  assert(!!overlayListeners.ack, "订阅页面 ack（确认 state 消息真的投递到了页面）");
  const debugPath = "/Users/test/plugins/.data/com.j45un.iina-live-recorder/overlay-debug.log";
  assert(files.has(debugPath), "悬浮层诊断日志写到 @data：" + debugPath);

  // 录制状态菜单应报出实时大小
  files.set(recordPath, 1024 * 1024 * 3);
  const statusItem = menuItems.find((i) => i.title === "录制状态");
  statusItem.action();
  await sleep(120);
  const statusOsd = calls.filter((c) => c[0] === "osd" && /录制中/.test(c[1])).pop();
  assert(!!statusOsd && /3\.0 MB/.test(statusOsd[1]), "状态菜单报出大小：" + (statusOsd && statusOsd[1]));

  toggle.action();
  await sleep(900);

  assert(recordPath === "", "停止后 stream-record 已清空");
  assert(overlayShown === false, "停止后隐藏指示层");
  const stoppedOsd = calls.filter((c) => c[0] === "osd" && /录制结束/.test(c[1]));
  assert(stoppedOsd.length === 1, "停止后给出汇总 OSD：" + (stoppedOsd[0] ? stoppedOsd[0][1] : "无"));

  // FLV 源：扩展名应跟随源流
  fileFormat = "flv";
  iina.core.status.url = "https://live.example.com/room/123.flv";
  toggle.action();
  await sleep(300);
  assert(/\.flv$/.test(recordPath), "FLV 源写成 .flv（跟随源容器，不是 bug）");
  toggle.action();
  await sleep(900);
  assert(recordPath === "", "FLV 场景停止成功");

  // 暂停 3 秒后自动收尾
  iina.core.status.paused = false;
  toggle.action();
  await sleep(300);
  iina.core.status.paused = true;
  handlers["mpv.pause.changed"]();
  await sleep(3700);
  assert(recordPath === "", "暂停 3 秒后自动停止并保存");
  assert(
    calls.some((c) => c[0] === "osd" && /暂停/.test(c[1])),
    "暂停时给出 OSD 提示"
  );

  // 3 秒内恢复则继续录
  iina.core.status.paused = false;
  toggle.action();
  await sleep(300);
  iina.core.status.paused = true;
  handlers["mpv.pause.changed"]();
  await sleep(1000);
  iina.core.status.paused = false;
  handlers["mpv.pause.changed"]();
  await sleep(3000);
  assert(recordPath !== "", "3 秒内恢复播放，录制继续");
  toggle.action();
  await sleep(900);
  assert(recordPath === "", "清理：停止录制");

  // ---- 回归：直播流也有 duration，不能因此被当成点播 ----
  // 起因：looksLive() 原来用「网络资源且 duration 未知」判断直播，但 mpv 对 HTTP-FLV
  // 直播会给出递增的 duration（4.2 → 5.2 → …），HLS 直播给的是窗口长度。结果暂停时
  // 只弹一句「录制不会自动停止」的提示，3 秒收尾永远不触发（推流结束同样不触发）。
  iina.core.status.paused = false;
  iina.core.status.duration = 12.5;
  toggle.action();
  await sleep(300);
  iina.core.status.duration = 16.2;
  iina.core.status.paused = true;
  handlers["mpv.pause.changed"]();
  await sleep(3700);
  assert(recordPath === "", "直播流带 duration 时，暂停 3 秒后仍自动停止并保存");
  iina.core.status.duration = 0;

  // 本地文件暂停不停录（保留原有行为）
  iina.core.status.paused = false;
  iina.core.status.isNetworkResource = false;
  toggle.action();
  await sleep(300);
  iina.core.status.paused = true;
  handlers["mpv.pause.changed"]();
  await sleep(3400);
  assert(recordPath !== "", "本地文件暂停不会自动停止录制");
  iina.core.status.paused = false;
  iina.core.status.isNetworkResource = true;
  handlers["mpv.pause.changed"]();
  toggle.action();
  await sleep(900);
  assert(recordPath === "", "清理：本地文件场景停止录制");

  // ---- 回归：推流结束（EOF）在 keep-open 下没有 mpv.end-file ----
  // IINA 默认 keep-open=yes：mpv 停在最后一帧并自己置 pause=true，文件不卸载，IINA 不给
  // 插件发 mpv.end-file。插件必须靠 eof-reached 立即收尾，而不是等暂停的 3 秒宽限。
  iina.core.status.paused = false;
  eofReachedFlag = false;
  toggle.action();
  await sleep(300);
  eofReachedFlag = true;
  iina.core.status.paused = true;
  handlers["mpv.pause.changed"]();
  await sleep(900);
  assert(recordPath === "", "推流结束（eof-reached）立即停止录制，不等 3 秒");
  eofReachedFlag = false;

  // ---- EOF 兜底：pause.changed 没来时 watchdog 也要收尾 ----
  iina.core.status.paused = false;
  eofReachedFlag = false;
  toggle.action();
  await sleep(300);
  eofReachedFlag = true;
  await sleep(6200);
  assert(recordPath === "", "watchdog 兜底：eof-reached 为真时也会停止录制");
  eofReachedFlag = false;

  // ---- autoStart：带 duration 的网络流也要自动开录 ----
  prefs.autoStart = true;
  iina.core.status.duration = 30;
  handlers["iina.file-loaded"]();
  await sleep(1300);
  assert(recordPath !== "", "autoStart 对带 duration 的网络流也生效");
  prefs.autoStart = false;
  iina.core.status.duration = 0;
  toggle.action();
  await sleep(900);
  assert(recordPath === "", "清理：autoStart 场景停止录制");

  // 启动 1 秒后 menuBooted 才置位；此后的状态变化才允许刷新菜单（标题才能跟着变）
  assert(
    calls.some((c) => c[0] === "menu.forceUpdate"),
    "运行期状态变化会刷新菜单（标题跟着变）"
  );

  // 空闲时不应启动
  iina.core.status.idle = true;
  const before = recordPath;
  toggle.action();
  await sleep(200);
  assert(recordPath === before, "空闲状态下不会启动录制");

  // ---- 转封装：必须经 MPEG-TS 重建参数集，否则 macOS 拒绝解码 ----
  // 起因：mpv 录出来的 avcC 里塞了占位 SPS（H.264 Level 1.0），而真实码流是
  // Level 3.1 / 720x1280。ffmpeg 和 mpv 会忽略它，AVFoundation 却照它建解码器，
  // 于是 Finder 没缩略图、空格预览报「无法解码」。
  iina.core.status.idle = false;
  prefs.remuxToMp4 = true;
  prefs.revealInFinder = false;
  fileFormat = "flv";
  iina.core.status.url = "https://live.example.com/room/123.flv";

  toggle.action();
  await sleep(300);
  const flvPath = recordPath;
  assert(/\.flv$/.test(flvPath), "转封装前录成 .flv：" + flvPath);

  files.set(flvPath, 5 * 1024 * 1024); // 假装录到了数据
  toggle.action();
  await sleep(1500);

  assert(ffprobeCalls.length >= 2, "用 ffprobe 探测编码与首个关键帧");
  assert(ffmpegCalls.length === 2, "转封装走两趟 ffmpeg（实际 " + ffmpegCalls.length + "）");

  const p1 = ffmpegCalls[0] || [];
  const p2 = ffmpegCalls[1] || [];
  assert(p1.indexOf("mpegts") >= 0, "第一趟输出 MPEG-TS，强制从码流重建 avcC");
  assert(p1.indexOf("h264_mp4toannexb") >= 0, "第一趟用 h264_mp4toannexb 转成 annexb");
  assert(
    p1.indexOf("-ss") >= 0 && p1[p1.indexOf("-ss") + 1] === "1.161",
    "从首个关键帧起封装，丢掉 GOP 中间的坏帧"
  );
  assert(p2.indexOf("+faststart") >= 0, "第二趟带 +faststart（moov 前置）");
  assert(p2.indexOf("-map_metadata") >= 0, "第二趟不继承源文件的垃圾元数据");
  assert(/\.mp4$/.test(p2[p2.length - 1]), "第二趟输出 .mp4：" + p2[p2.length - 1]);
  assert(
    calls.some((c) => c[0] === "exec" && c[1] === "/bin/rm" && c[2].indexOf(flvPath) >= 0),
    "转封装成功后原文件被直接删除（/bin/rm）"
  );
  assert(!calls.some((c) => c[0] === "trash"), "不再把原文件移进废纸篓");
  assert(!files.has(flvPath), "原文件已从磁盘移除");
  assert(!files.has(flvPath.replace(/\.[^.\/]+$/, "") + ".remux.tmp.ts"), "中间 TS 已清理");
  assert(
    calls.some((c) => c[0] === "osd" && /已转封装为 MP4/.test(c[1])),
    "转封装成功有 OSD 提示"
  );

  // ---- 转封装失败：不能留下 0 字节的 .mp4 ----
  // 症状：ffmpeg 第二趟失败时已经把输出文件建出来了，用户收到「已保留原始文件」，
  // 目录里却多一个和源文件同名的空壳 MP4——双击打不开，还容易被当成转封装成功。
  ffmpegFail = true;
  fileFormat = "flv";
  iina.core.status.url = "https://live.example.com/room/456.flv";
  toggle.action();
  await sleep(300);
  const flvFail = recordPath;
  assert(flvFail !== flvPath, "第二次录制用了新文件名：" + flvFail);
  files.set(flvFail, 4 * 1024 * 1024);
  toggle.action();
  await sleep(1500);

  const mp4Fail = flvFail.replace(/\.[^.\/]+$/, "") + ".mp4";
  assert(!files.has(mp4Fail), "转封装失败后不留空白 MP4：" + mp4Fail);
  assert(files.has(flvFail), "转封装失败时原文件仍在");
  assert(
    calls.some((c) => c[0] === "exec" && c[1] === "/bin/rm" && c[2].indexOf(mp4Fail) >= 0),
    "失败路径显式删掉了半成品"
  );
  assert(
    calls.some((c) => c[0] === "osd" && /已保留原始文件/.test(c[1])),
    "失败时提示保留了原始文件"
  );
  ffmpegFail = false;

  // ---- 录制结束后 reveal 的路径必须真实存在 ----
  // 症状：只把 Finder 窗口激活，不选中任何文件。根因是转封装成功后原文件已被删除，
  // 而 reveal 用的还是原路径——NSWorkspace.activateFileViewerSelecting 对不存在的
  // 路径只会打开父目录（不选中），看起来就是「只激活了窗口」。
  prefs.revealInFinder = true;
  fileFormat = "flv";
  iina.core.status.url = "https://live.example.com/room/792.flv";
  toggle.action();
  await sleep(300);
  const flvReveal = recordPath;
  files.set(flvReveal, 3 * 1024 * 1024);
  const revealFrom = calls.length;
  toggle.action();
  await sleep(1500);

  const mp4Reveal = flvReveal.replace(/\.[^.\/]+$/, "") + ".mp4";
  const revealed = calls
    .slice(revealFrom)
    .filter((c) => c[0] === "reveal")
    .map((c) => c[1]);
  assert(revealed.length === 1, "录制结束只 reveal 一次（实际 " + revealed.length + "）");
  assert(
    revealed[0] === mp4Reveal,
    "reveal 的是转封装后的 MP4，不是已删除的原文件：" + revealed[0]
  );
  assert(files.has(mp4Reveal), "reveal 的路径在磁盘上确实存在");

  // ---- 含缓存起录：dump-cache 倒缓存段 + stream-record 续录，转封装时拼接 ----
  // 点击开始时缓存里已经有领先播放位置的数据：先 dump-cache 把 [进度条位置, 缓存末尾]
  // 倒出来，主文件继续录新到的包；停止后用 ffmpeg concat demuxer 拼接（按
  // 「缓存段时长 - 续录段首个视频包 pts」校正偏移，避免接缝停顿）。
  prefs.revealInFinder = false;
  prefs.remuxToMp4 = true;
  prefs.includeCache = true;
  fileFormat = "flv";
  timePos = 12.5;
  cacheEnd = 19.5;
  dumpCacheOk = true;
  iina.core.status.url = "https://live.example.com/room/cache-1.flv";
  const dumpBefore = dumpCalls.length;
  const ffBefore = ffmpegCalls.length;
  toggle.action();
  await sleep(300);
  const cacheMain = recordPath;
  assert(/\.flv$/.test(cacheMain), "含缓存起录主文件仍按流格式录成 .flv：" + cacheMain);
  assert(dumpCalls.length === dumpBefore + 1, "开始录制时调用了 dump-cache");
  const dc = dumpCalls[dumpCalls.length - 1];
  assert(
    dc[0] === "12.500" && dc[1] === "24.500",
    "dump 范围是 [播放位置, 缓存末尾+5s]：" + JSON.stringify(dc.slice(0, 2))
  );
  const cacheDir = cacheMain.slice(0, cacheMain.lastIndexOf("/"));
  const headFile = cacheDir + "/.live-recorder-head.flv";
  assert(dc[2] === headFile, "缓存段写到主文件同目录的隐藏文件：" + dc[2]);
  assert(files.has(headFile) && files.get(headFile) > 0, "缓存段文件已生成");

  files.set(cacheMain, 6 * 1024 * 1024);
  toggle.action();
  await sleep(1500);

  const cacheP1 = ffmpegCalls[ffBefore] || [];
  const cacheP2 = ffmpegCalls[ffBefore + 1] || [];
  const listFile = cacheDir + "/.live-recorder-concat.txt";
  const listText = writtenText.get(listFile) || "";
  assert(
    listText.indexOf("file '" + headFile + "'") >= 0 &&
      listText.indexOf("file '" + cacheMain + "'") >= 0,
    "concat 列表按顺序列出缓存段和续录段：" + JSON.stringify(listText)
  );
  assert(
    listText.indexOf("duration 7.453600") >= 0,
    "续录段起始偏移 = 缓存段时长 - 续录首帧 pts（7.685167 - 0.231567）：" + JSON.stringify(listText)
  );
  assert(
    cacheP1.indexOf("concat") >= 0 &&
      cacheP1.indexOf("-i") >= 0 &&
      cacheP1[cacheP1.indexOf("-i") + 1] === listFile,
    "第一趟用 concat demuxer 读两段：" + JSON.stringify(cacheP1)
  );
  assert(cacheP1.indexOf("-ss") < 0, "有缓存段时不再按关键帧裁剪（缓存段本身从关键帧开始）");
  assert(
    cacheP1.indexOf("mpegts") >= 0 && cacheP1.indexOf("h264_mp4toannexb") >= 0,
    "拼接后仍走 MPEG-TS 重建参数集"
  );
  assert(cacheP2[cacheP2.length - 1].endsWith(".mp4"), "第二趟输出 MP4");
  const cacheMp4 = cacheMain.replace(/\.[^.\/]+$/, "") + ".mp4";
  assert(files.has(cacheMp4), "含缓存段拼接后得到 MP4：" + cacheMp4);
  assert(!files.has(headFile), "成功后缓存段临时文件已清理");
  assert(!files.has(listFile), "成功后 concat 列表已清理");
  assert(!files.has(cacheMain), "成功后续录原文件已删除");

  // dump-cache 失败（只留下 0 字节文件）：回退到从新包开始录，不留隐藏垃圾
  dumpCacheOk = false;
  timePos = 5;
  cacheEnd = 9;
  fileFormat = "flv";
  iina.core.status.url = "https://live.example.com/room/cache-2.flv";
  const dumpBefore2 = dumpCalls.length;
  const ffBefore2 = ffmpegCalls.length;
  toggle.action();
  await sleep(300);
  const cacheFailMain = recordPath;
  assert(dumpCalls.length === dumpBefore2 + 1, "失败场景也先尝试了 dump-cache");
  files.set(cacheFailMain, 5 * 1024 * 1024);
  toggle.action();
  await sleep(1500);
  const failP1 = ffmpegCalls[ffBefore2] || [];
  assert(
    failP1.indexOf("concat") < 0 && failP1.indexOf(cacheFailMain) >= 0,
    "dump 失败时退回单文件转封装：" + JSON.stringify(failP1)
  );
  assert(!files.has(cacheDir + "/.live-recorder-head.flv"), "0 字节缓存段文件已删掉");

  // 关掉「含缓存起录」：即使缓存有领先数据也不调用 dump-cache
  prefs.includeCache = false;
  timePos = 5;
  cacheEnd = 10;
  dumpCacheOk = true;
  fileFormat = "flv";
  iina.core.status.url = "https://live.example.com/room/cache-3.flv";
  const dumpBefore3 = dumpCalls.length;
  toggle.action();
  await sleep(300);
  const cacheOffMain = recordPath;
  files.set(cacheOffMain, 5 * 1024 * 1024);
  toggle.action();
  await sleep(1500);
  assert(dumpCalls.length === dumpBefore3, "关闭开关后不调用 dump-cache");

  // 没开转封装：没有地方拼缓存段，不尝试 dump-cache
  prefs.includeCache = true;
  prefs.remuxToMp4 = false;
  iina.core.status.url = "https://live.example.com/room/cache-4.flv";
  const dumpBefore4 = dumpCalls.length;
  toggle.action();
  await sleep(300);
  const cacheNoRemuxMain = recordPath;
  files.set(cacheNoRemuxMain, 5 * 1024 * 1024);
  toggle.action();
  await sleep(1500);
  assert(dumpCalls.length === dumpBefore4, "未开转封装时不尝试 dump-cache");
  assert(files.has(cacheNoRemuxMain), "未开转封装时主文件保留");

  // 主文件没数据、只有缓存段（例如暂停时点了录制）：缓存段顶上来当主文件
  prefs.includeCache = true;
  prefs.remuxToMp4 = true;
  timePos = 3;
  cacheEnd = 8;
  dumpCacheOk = true;
  iina.core.status.url = "https://live.example.com/room/cache-5.flv";
  toggle.action();
  await sleep(300);
  const cacheHeadOnly = recordPath;
  // 不往主文件里写数据，模拟 stream-record 没录到新包
  toggle.action();
  await sleep(1500);
  const headOnlyMp4 = cacheHeadOnly.replace(/\.[^.\/]+$/, "") + ".mp4";
  assert(files.has(headOnlyMp4), "只有缓存段时也能产出 MP4：" + headOnlyMp4);
  assert(!files.has(cacheHeadOnly), "缓存段顶替主文件后被转封装并删除");

  // 收尾：恢复开关，别影响后面的用例
  timePos = 0;
  cacheEnd = 0;
  dumpCacheOk = true;
  prefs.includeCache = true;

  // ---- 本机没装 ffmpeg：菜单给出安装入口，状态能被设置页读到 ----
  // 设置页的 window.iina 只有 preferences（没有 utils），判断不了文件在不在，所以由主
  // 文件探测后写 ffmpegDetected；菜单在「开了转封装 + 找不到 ffmpeg」时把安装说明
  // 摆到一级菜单（IINA 每个插件只渲染前 5 个一级项，这时正好用满）。
  prefs.remuxToMp4 = true;
  ffmpegAvailable = false;
  prefs.ffmpegProbeRequest = Date.now();
  await sleep(2600); // 等 2 秒轮询发现「重新检测」请求

  assert(
    prefs.ffmpegDetected === "",
    "没装 ffmpeg 时把空路径写进偏好（设置页据此显示未找到）：" +
      JSON.stringify(prefs.ffmpegDetected)
  );
  assert(
    topLevel.some((t) => /ffmpeg/.test(t)),
    "缺 ffmpeg 时一级菜单有安装提示项：" + JSON.stringify(topLevel)
  );
  assert(topLevel.length <= 5, "菜单仍在 IINA 的 5 项上限内（实际 " + topLevel.length + "）");

  ffmpegAvailable = true;
  prefs.ffmpegProbeRequest = Date.now() + 1;
  await sleep(2600);
  assert(
    !topLevel.some((t) => /ffmpeg/.test(t)),
    "找到 ffmpeg 后提示项自动消失：" + JSON.stringify(topLevel)
  );
  assert(
    prefs.ffmpegDetected === "ffmpeg",
    "偏好里记录了找到的路径：" + JSON.stringify(prefs.ffmpegDetected)
  );

  // ---- 旋转：跟随 IINA 的角度 ----
  // IINA 的旋转菜单设 video-rotate（顺时针）；mpv 在 f_decoder_wrapper.c 里把容器角度
  // 与 video-rotate 相加写进帧参数，`video-params/rotate` 读到的已经是合成值。
  // ffmpeg 的 -display_rotation 按逆时针计，所以要取补角：顺时针 90° 写成 270。
  rotateUser = 90;
  prefs.rotateMode = "follow";
  fileFormat = "flv";
  iina.core.status.url = "https://live.example.com/room/789.flv";
  toggle.action();
  await sleep(300);
  const flvRot = recordPath;
  files.set(flvRot, 6 * 1024 * 1024);
  toggle.action();
  await sleep(1500);

  const rotArgs = ffmpegCalls[ffmpegCalls.length - 1];
  const rotAt = rotArgs.indexOf("-display_rotation");
  assert(rotAt >= 0, "跟随模式把角度写进 MP4（-display_rotation）");
  assert(
    rotArgs[rotAt + 1] === "270",
    "顺时针 90° 映射成 270（该参数按逆时针计）：" + rotArgs[rotAt + 1]
  );
  assert(rotAt < rotArgs.indexOf("-i"), "-display_rotation 是输入选项，必须排在 -i 之前");
  assert(rotArgs[rotArgs.indexOf("-c") + 1] === "copy", "写矩阵这条路不重编码");

  // 回归：video-rotate 不能被算两遍。video-params/rotate 已含用户旋转，
  // 再加一次 video-rotate 的话 180° 会变成 0°（成品不转）、270° 会变成 180°。
  for (const [user, container, expected] of [
    [180, 0, "180"],
    [270, 0, "90"],
    [90, 90, "180"],
  ]) {
    rotateUser = user;
    rotateContainer = container;
    prefs.rotateMode = "follow";
    iina.core.status.url =
      "https://live.example.com/room/rot-" + user + "-" + container + ".flv";
    toggle.action();
    await sleep(300);
    const p = recordPath;
    files.set(p, 6 * 1024 * 1024);
    toggle.action();
    await sleep(1500);
    const args = ffmpegCalls[ffmpegCalls.length - 1];
    const at = args.indexOf("-display_rotation");
    assert(at >= 0, `用户 ${user}° + 容器 ${container}° 应写出 -display_rotation`);
    assert(
      args[at + 1] === expected,
      `用户 ${user}° + 容器 ${container}° → 显示 ${(user + container) % 360}°，` +
        `应写 ${expected}（实际 ${args[at + 1]}）`
    );
  }
  rotateContainer = 0;
  rotateUser = 90;

  // bake：把像素真的转过来
  prefs.rotateMode = "bake";
  iina.core.status.url = "https://live.example.com/room/790.flv";
  toggle.action();
  await sleep(300);
  const flvBake = recordPath;
  assert(flvBake !== flvRot, "第三次录制换了新文件名：" + flvBake);
  files.set(flvBake, 6 * 1024 * 1024);
  toggle.action();
  await sleep(1800);

  const bakeArgs = ffmpegCalls[ffmpegCalls.length - 1];
  assert(bakeArgs.indexOf("transpose=1") >= 0, "bake 模式用 transpose=1 真的转像素");
  assert(bakeArgs.indexOf("libx264") >= 0, "bake 模式必须重编码");
  assert(bakeArgs.indexOf("-display_rotation") < 0, "bake 模式不再写矩阵");

  // off：不碰旋转
  prefs.rotateMode = "off";
  iina.core.status.url = "https://live.example.com/room/791.flv";
  toggle.action();
  await sleep(300);
  const flvOff = recordPath;
  files.set(flvOff, 6 * 1024 * 1024);
  toggle.action();
  await sleep(1500);
  assert(
    ffmpegCalls[ffmpegCalls.length - 1].indexOf("-display_rotation") < 0,
    "off 模式不写旋转"
  );
  rotateUser = 0;

  // ---- 选目录：utils.chooseFile 返回的是 Promise，必须 await 之后再存 ----
  // 少一个 await 就会把 Promise 写进偏好，落到 plist 里是 "[object Object]"，
  // 之后每次录制都往一个叫 [object Object] 的目录写。
  const chooseDirItem = menuItems.find((i) => /选择保存目录/.test(i.title));
  assert(chooseDirItem, "菜单里有「选择保存目录…」");
  await chooseDirItem.action();
  assert(
    prefs.outputDir === "/Users/test/Chosen Folder",
    "选完目录存的是路径字符串：" + JSON.stringify(prefs.outputDir)
  );

  // ---- 侧边栏面板 ----
  // 面板的 webview 要等窗口建好才能 loadFile（IINA 里 loadFile 先 guard
  // mainWindow.loaded），所以插件只能挂 iina.window-loaded，不能启动时直接调。
  assert(!!handlers["iina.window-loaded"], "订阅了 iina.window-loaded（面板加载时机）");
  assert(sidebarFiles.length === 0, "窗口没加载完之前不调 loadFile（IINA 会抛异常）");
  windowLoaded = true;
  handlers["iina.window-loaded"]();
  await sleep(30);
  assert(
    sidebarFiles.length === 1 && sidebarFiles[0] === "sidebar.html",
    "窗口加载后加载 sidebar.html：" + JSON.stringify(sidebarFiles)
  );
  ["hello", "toggle", "setPref", "duration", "chooseDir", "openDir", "recheck"].forEach(
    function (name) {
      assert(!!sidebarListeners[name], "面板消息已订阅：" + name);
    }
  );

  sidebarListeners.hello();
  await sleep(30);
  assert(sidebarStates.length > 0, "页面 hello 后立刻收到首帧状态");
  const sIdle = sidebarStates[sidebarStates.length - 1];
  assert(sIdle.recording === false && sIdle.idle === false, "首帧状态：未录制、有播放内容");
  assert(typeof sIdle.dir === "string" && sIdle.dir.length > 0, "首帧状态带保存目录：" + sIdle.dir);

  sidebarListeners.toggle();
  await sleep(300);
  assert(/^\/Users\/test\//.test(recordPath), "面板按钮能开始录制：" + recordPath);
  assert(sidebarStates[sidebarStates.length - 1].recording === true, "面板收到录制中状态");

  sidebarListeners.toggle();
  await sleep(1500);
  assert(sidebarStates[sidebarStates.length - 1].recording === false, "面板收到已停止状态");

  const remuxBefore = !!prefs.remuxToMp4;
  sidebarListeners.setPref({ key: "remuxToMp4", value: !remuxBefore });
  await sleep(30);
  assert(!!prefs.remuxToMp4 === !remuxBefore, "面板能改常用设置（remuxToMp4）");
  sidebarListeners.setPref({ key: "outputDir", value: "/tmp/evil" });
  await sleep(30);
  assert(prefs.outputDir !== "/tmp/evil", "面板不能写白名单以外的偏好");

  sidebarListeners.duration({ minutes: 30 });
  await sleep(30);
  assert(
    sidebarStates[sidebarStates.length - 1].minutes === 30,
    "面板能设定时停止（30 分钟）"
  );

  await sidebarListeners.chooseDir();
  assert(
    prefs.outputDir === "/Users/test/Chosen Folder",
    "面板选择目录写回偏好：" + JSON.stringify(prefs.outputDir)
  );

  const panelItem = menuItems.find((i) => i.title === "录制面板");
  assert(!!panelItem, "菜单里有「录制面板」入口");
  panelItem.action();
  await sleep(30);
  assert(sidebarShown === 1, "点菜单会打开侧边栏面板");

  // 语言切换：偏好改成 en 后，下一次菜单重建应整体变英文（菜单签名里带 locale）
  prefs.language = "en";
  if (handlers["iina.file-loaded"]) handlers["iina.file-loaded"]();
  await sleep(150);
  assert(
    topLevel.indexOf("Start Recording") >= 0,
    "切到 English 后菜单跟着变：" + JSON.stringify(topLevel)
  );
  assert(
    topLevel.every((t) => !/[\u4e00-\u9fa5]/.test(t)),
    "English 下菜单没有残留中文：" + JSON.stringify(topLevel)
  );

  console.log("\n全部断言完成" + (process.exitCode ? "（有失败）" : "，通过"));
  process.exit(process.exitCode || 0);
})();
