// 页面上的按钮都从这里接上。
// 数据在 StudyStore，网络在 StudyApi，地址默认值在 config.js。

const MESSAGE_LIMIT = 200;

let state = StudyStore.load();
// 页面在小助手干活时被刷新：那张卡片等不到结果了，标成没做完。
for (const message of state.messages) {
  if (message.kind === "agent" && message.agent && message.agent.status === "running") {
    message.agent.status = "failed";
    message.agent.progress = "页面刷新了，没等到小助手的结果。去任务文件夹看看。";
  }
}
let sending = false;
let editing = null;
let pendingAvatar = null;
let studyTab = "focus";
let currentPage = "chat";
let currentRecords = "memory";
let toastTimer = 0;

function todayStr(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function clock(ts) {
  const date = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}

// 只允许 http/https，避免 javascript: 这类链接。
function safeUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") return url.href;
  } catch {
    /* 不是合法网址 */
  }
  return "";
}

function sourceLabel(url, labels) {
  // Gemini 的来源是 Google 的跳转链接，域名都一样；它会另外给每条来源一个网站名，有就用它。
  if (labels && labels[url]) return labels[url];
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

// 把模型写的 markdown 链接变成可点的字，其余一律转义，防止脚本注入。
function renderRich(text) {
  const pattern = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let html = "";
  let last = 0;
  let match = pattern.exec(text);
  while (match) {
    html += formatInline(escapeHtml(text.slice(last, match.index)));
    const href = safeUrl(match[2]);
    if (href) {
      html += `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(match[1])}</a>`;
    } else {
      html += formatInline(escapeHtml(match[0]));
    }
    last = match.index + match[0].length;
    match = pattern.exec(text);
  }
  html += formatInline(escapeHtml(text.slice(last)));
  return html;
}

function formatInline(escaped) {
  return escaped.replace(/\n/g, "<br>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

// 动作括号不给用户看。和 worker/src/mind.js 的规则一致：只拿掉像动作的括号，链接和「[演示]」留着。
function stripBracketActions(text) {
  const action = /笑|哭|叹|点头|摇头|低头|抬头|歪头|微笑|拥抱|抱住|抱着|亲吻|亲了|脸红|沉默|轻声|小声|握住|牵手|牵着|靠近|转身|眨眼|叹气/;
  const drop = (whole, inner) => {
    const body = String(inner || "").trim();
    if (!body || /演示|图片|笔记/.test(body)) return whole;
    return action.test(body) ? "" : whole;
  };
  return String(text || "")
    .replace(/\[\[(?:ball|hormones):[\s\S]*?\]\]/g, "")
    .replace(/（([^）]{1,40})）/g, drop)
    .replace(/【([^】]{1,40})】/g, drop)
    .replace(/(^|[^*])\*([^*\n]{1,30})\*(?!\*)/g, (whole, lead, inner) => (action.test(inner) ? lead : whole))
    .replace(/\[([^\]\n]{1,30})\](?!\()/g, drop);
}

function hideOpenAction(text) {
  const marks = ["（", "【", "[["];
  let cut = -1;
  for (const mark of marks) {
    const at = text.lastIndexOf(mark);
    if (at > cut) cut = at;
  }
  if (cut === -1) return text;
  const tail = text.slice(cut);
  if (tail.startsWith("[[") && !tail.includes("]]")) return text.slice(0, cut);
  if (tail.startsWith("（") && !tail.includes("）")) return text.slice(0, cut);
  if (tail.startsWith("【") && !tail.includes("】")) return text.slice(0, cut);
  return text;
}

// 回复里的固定标记用来保存记忆和笔记。标记本身不显示在气泡里。
// 格式要和 worker/persona.js 末尾的说明保持一致。
function stripTags(raw) {
  const memories = [];
  const notes = [];
  const reminders = [];
  const focus = [];
  // 运动标记 [[workout:…]] 由 js/fitness.js 处理，这里只负责把它从气泡里藏起来。
  const text = String(window.KandifuFitness ? window.KandifuFitness.strip(raw) : raw || "")
    .replace(/\[\[(memory|note|remind|focus|focus_note):([\s\S]*?)\]\]/g, (_, kind, body) => {
      const value = body.trim();
      if (!value) return "";
      if (kind === "focus") {
        // 学习专注模式：[[focus:start]] / [[focus:end]]（js/focus.js 处理）
        if (value === "start" || value === "end") focus.push({ kind: value });
      } else if (kind === "focus_note") {
        focus.push({ kind: "note", text: value.replace(/\s+/g, " ").slice(0, 300) });
      } else if (kind === "remind") {
        // [[remind:2026-12-04 08:00|起床|once]]
        const parts = value.split("|").map((part) => part.trim());
        if (parts.length >= 2 && parts[0] && parts[1]) {
          reminders.push({ when: parts[0], text: parts[1], repeat: parts[2] || "once" });
        }
      } else if (kind === "memory") {
        memories.push(value.replace(/\s+/g, " "));
      } else {
        const parts = value.split("|");
        const title = (parts.shift() || "笔记").trim() || "笔记";
        const source = parts.length ? parts.pop().trim() : "";
        notes.push({ title, body: parts.join("|").trim(), source });
      }
      return "";
    });
  let poses = [];
  let avatars = [];
  let look = false;
  let body = text;
  if (window.KandifuScene) {
    const marks = KandifuScene.takeMarkers(text);
    body = marks.text;
    poses = marks.poses;
    avatars = marks.avatars;
    look = marks.look;
  }
  const cleaned = stripBracketActions(body).replace(/\n{3,}/g, "\n\n").trim();
  return { text: cleaned, memories, notes, reminders, focus, poses, avatars, look };
}

// 字还在往外冒时，末尾可能是半个 [[memory: 。先藏起来，避免标签闪一下。
function visibleStreaming(raw) {
  const cut = raw.lastIndexOf("[[");
  const shown = cut === -1 || raw.slice(cut).includes("]]") ? stripTags(raw).text : stripTags(raw.slice(0, cut)).text;
  return hideOpenAction(shown);
}

function persist() {
  StudyStore.save(state);
}

function workerBase() {
  const override = (state.settings.workerUrl || "").trim();
  const fallback = (window.STUDY_CONFIG && window.STUDY_CONFIG.workerUrl) || "";
  const base = (override || fallback).replace(/\/$/, "");
  // 地址里还留着 <子域名> 这样的占位符，说明还没部署，当作没填。
  return /[<>]/.test(base) ? "" : base;
}

// 访问口令单独放一个键，不放进 state，所以「导出备份」不会带上它。
const ACCESS_CODE_KEY = "studybuddy.accessCode";

function accessCode() {
  try {
    return localStorage.getItem(ACCESS_CODE_KEY) || "";
  } catch {
    return "";
  }
}

function saveAccessCode(value) {
  try {
    if (value) localStorage.setItem(ACCESS_CODE_KEY, value);
    else localStorage.removeItem(ACCESS_CODE_KEY);
  } catch {
    toast("这台浏览器不让存口令（可能开了无痕模式）");
  }
}

function toast(text) {
  const el = document.getElementById("toast");
  el.textContent = text;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2200);
}

function setStatus(text) {
  document.getElementById("status").textContent = text;
}

// 窗口宽度 900px 以上算电脑版（要和 css/style.css 里的 min-width: 900px 保持一致）。
const desktopQuery = window.matchMedia("(min-width: 900px)");

function isDesktop() {
  return desktopQuery.matches;
}

// ---------- 手机：软键盘 ----------
// 只在键盘盖在页面上（innerHeight - visualViewport.height > 80）时写 --kb。
// iOS 若用 resizes-content，视口已经变矮，差接近 0，这时 --kb 必须保持 0，避免和变矮的视口叠两次。
// 输入框聚焦且 innerHeight 本身变矮时，仍然加上 kb-open（收起底栏、压矮立绘），但不写 --kb。
let keyboardBaseHeight = 0;
function updateKeyboard() {
  const app = document.querySelector(".app");
  const vv = window.visualViewport;
  if (isDesktop() || !vv) {
    app.classList.remove("kb-open");
    app.style.removeProperty("--kb");
    return;
  }
  const overlayGap = window.innerHeight - vv.height;
  const overlay = overlayGap > 80;
  if (overlay) {
    const kb = Math.max(0, Math.round(overlayGap - vv.offsetTop));
    app.style.setProperty("--kb", kb + "px");
  } else {
    app.style.setProperty("--kb", "0px");
  }
  const draft = document.getElementById("draft");
  const focused = !!(draft && document.activeElement === draft);
  if (!focused || !keyboardBaseHeight) keyboardBaseHeight = window.innerHeight;
  const contentResize = focused && (keyboardBaseHeight - window.innerHeight > 80);
  const open = overlay || contentResize;
  const was = app.classList.contains("kb-open");
  app.classList.toggle("kb-open", open);
  if (open !== was && currentPage === "chat") requestAnimationFrame(() => scrollMessages(true));
}

// ---------- 手机：整屏高度 ----------
// 网页只能在系统给它的「视口」里画东西，超出的部分会被裁掉：
//   iPhone 主屏幕 App 里，视口有时比屏幕矮一个状态栏（393×852 的屏幕上视口只有 793），
//   视口下面那 59px 是系统用页面背景色（html 的 background-color）填的纯色，网页画不进去。
// 所以 App 的高度永远只取 innerHeight（视口的真实高度）——之前把它强行撑到屏幕高度（852），
// 底栏的下半截就被裁掉了（标签只剩上半个字），藏起对话框时把手也停在了视口外沿。
// 视口比屏幕矮时（只看主屏幕 App、竖屏、差在 80px 以内，键盘把窗口压矮时差得多，不算），
// 给 .app 加 short-vp 和 --vp-gap（差多少 px）：
//   · 底部安全区先扣掉这 59px（Home 横条其实在视口外面那条纯色里，底栏不用再垫 34px）；
//   · 聊天页的模糊底在最后一段淡成奶油色，和下面那条纯色接上，不留硬边。
// 只认 iOS 主屏幕 App（navigator.standalone 只有它有）：安卓、普通浏览器、电脑都不动。
function isIosHomeScreenApp() {
  return window.navigator.standalone === true;
}

function fitAppHeight() {
  const app = document.querySelector(".app");
  if (isDesktop()) {
    app.style.removeProperty("--app-h");
    app.style.removeProperty("--vp-gap");
    app.classList.remove("short-vp");
    return;
  }
  const h = window.innerHeight;
  app.style.setProperty("--app-h", h + "px");
  const portrait = window.innerHeight >= window.innerWidth;
  const screenH = Math.max(window.screen.width, window.screen.height);
  const gap = isIosHomeScreenApp() && portrait ? screenH - h : 0;
  const short = gap > 0 && gap <= 80;
  app.classList.toggle("short-vp", short);
  app.style.setProperty("--vp-gap", (short ? gap : 0) + "px");
  refreshDock();
}

// ---------- 排查信息（设置 → 显示排查）----------
// 左上角一块黑底绿字，显示高度、安全区、是不是主屏幕 App 等。主屏幕 App 里没有地址栏，
// 加不了 ?diag=1，所以在设置里放了开关（存在这台浏览器里）；?diag=1 仍然可以用。
const DIAG_KEY = "kandifu.diag";
let diagTimer = 0;

function diagWanted() {
  if (/[?&]diag=1/.test(location.search)) return true;
  try {
    return localStorage.getItem(DIAG_KEY) === "1";
  } catch {
    return false;
  }
}

function setDiag(on) {
  try {
    if (on) localStorage.setItem(DIAG_KEY, "1");
    else localStorage.removeItem(DIAG_KEY);
  } catch {}
  showDiag();
}

function showDiag() {
  const old = document.getElementById("diag-box");
  const oldProbe = document.getElementById("diag-probe");
  if (!diagWanted()) {
    if (old) old.remove();
    if (oldProbe) oldProbe.remove();
    clearInterval(diagTimer);
    diagTimer = 0;
    return;
  }
  if (old) return;
  const box = document.createElement("pre");
  box.id = "diag-box";
  box.style.cssText =
    "position:fixed;left:6px;top:calc(env(safe-area-inset-top) + 6px);z-index:9999;margin:0;padding:6px 8px;border-radius:8px;background:rgba(0,0,0,.78);color:#9f9;font:11px/1.35 monospace;pointer-events:none;white-space:pre";
  document.body.appendChild(box);
  const probe = document.createElement("div");
  probe.id = "diag-probe";
  probe.style.cssText = "position:fixed;left:0;top:0;width:0;visibility:hidden;pointer-events:none";
  document.body.appendChild(probe);
  const tick = () => {
    const vv = window.visualViewport;
    const appEl = document.querySelector(".app");
    const app = appEl.getBoundingClientRect();
    const navEl = document.getElementById("nav");
    const nav = navEl.getBoundingClientRect();
    const units = [];
    probe.style.height = "";
    for (const unit of ["vh", "dvh", "svh", "lvh"]) {
      probe.style.height = "100" + unit;
      units.push(unit + "=" + Math.round(probe.getBoundingClientRect().height));
    }
    probe.style.height = "0";
    // env(safe-area-inset-*)：用一个 padding 取出来
    probe.style.padding = "env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)";
    const cs = getComputedStyle(probe);
    const env = [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft].map((v) => Math.round(parseFloat(v) || 0));
    probe.style.padding = "0";
    const modes = ["standalone", "fullscreen", "minimal-ui", "browser"].filter((m) => window.matchMedia("(display-mode: " + m + ")").matches);
    const handle = document.getElementById("card-handle").getBoundingClientRect();
    const html = getComputedStyle(document.documentElement).backgroundColor;
    const back = document.getElementById("cg-backdrop");
    const glass = document.getElementById("card-glass");
    const rootCs = getComputedStyle(document.documentElement);
    const backCs = back ? getComputedStyle(back) : null;
    const tint = glass ? getComputedStyle(glass).backgroundColor : "-";
    // 对话框中间那一点上，从上到下叠着哪些元素、各自的背景色（排查是不是有不透明的东西盖在玻璃上）
    let stack = "-";
    try {
      const sheetTop = glass ? glass.getBoundingClientRect().top : 0;
      const y = Math.round((Math.max(sheetTop, 0) + nav.top) / 2);
      stack = document.elementsFromPoint(Math.round(window.innerWidth / 2), y).slice(0, 6).map((e) => {
        const c = getComputedStyle(e).backgroundColor;
        return (e.id ? "#" + e.id : e.tagName.toLowerCase()) + (/^rgba\(.*, 0\)$/.test(c) || c === "transparent" ? "" : "[" + c.replace(/rgba?\(|\)/g, "") + "]");
      }).join(" > ") + " @y" + y;
    } catch (err) {
      stack = "err";
    }
    box.textContent =
      "innerH " + window.innerHeight + "  innerW " + window.innerWidth + "  outerH " + window.outerHeight + "\n" +
      "screen " + window.screen.width + "x" + window.screen.height + "  vv.h " + (vv ? Math.round(vv.height) : "-") + "  vv.top " + (vv ? Math.round(vv.offsetTop) : "-") + "\n" +
      units.join(" ") + "\n" +
      "env 上/右/下/左 " + env.join(" / ") + "\n" +
      "display-mode " + (modes.join(",") || "-") + "  navigator.standalone " + window.navigator.standalone + "\n" +
      "app " + Math.round(app.top) + "→" + Math.round(app.bottom) + "  nav " + Math.round(nav.top) + "→" + Math.round(nav.bottom) + "\n" +
      "handle " + Math.round(handle.top) + "→" + Math.round(handle.bottom) + "  page " + (appEl.dataset.page || "-") + (appEl.classList.contains("card-hidden") ? " (藏起)" : "") + "\n" +
      "--app-h " + (appEl.style.getPropertyValue("--app-h") || "-") + "  --vp-gap " + (appEl.style.getPropertyValue("--vp-gap") || "-") + "  short-vp " + appEl.classList.contains("short-vp") + "\n" +
      "html 底色 " + html + "\n" +
      "玻璃 alpha " + (rootCs.getPropertyValue("--card-alpha").trim() || "-") + " → " + (rootCs.getPropertyValue("--card-alpha-eff").trim() || "-") + "  奶油层 " + tint + "\n" +
      "糊图 " + (back ? (back.complete ? back.naturalWidth + "x" + back.naturalHeight : "加载中") + (back.classList.contains("is-ph") ? "(占位)" : "") + (appEl.classList.contains("cg-tall") ? " 竖长背景" : "") + (appEl.dataset.cgRatio ? " 高/宽" + appEl.dataset.cgRatio : "") + " " + (backCs ? backCs.filter + " op" + backCs.opacity + " " + Math.round(back.getBoundingClientRect().top) + "→" + Math.round(back.getBoundingClientRect().bottom) : "") : "-") + "\n" +
      "叠层 " + stack;
  };
  tick();
  window.addEventListener("resize", tick);
  diagTimer = setInterval(tick, 1000);
}

// ---------- 手机：对话卡片可以藏起来 ----------
// 往下拖（或点一下）把手：卡片、输入区、底栏一起滑出屏幕，只看立绘，屏幕底部只剩把手。
// 往上拖（或点一下）把手：回来。每次打开页面都是展开的，不记住。
const dock = { hidden: false, y: 0, drag: null, suppressClick: false };
const DOCK_MS = 280;

function dockMax() {
  // 藏起来时卡片要往下滑多远：让把手的 44px 点按区正好停在安全区上面（至少留 8px）。
  const app = document.querySelector(".app");
  const main = document.querySelector("main");
  const nav = document.getElementById("nav");
  const sab = parseFloat(getComputedStyle(nav).paddingBottom) || 0;
  const gap = Math.max(sab, 8);
  return Math.max(0, Math.round(app.getBoundingClientRect().bottom - main.getBoundingClientRect().top - gap - 30));
}

function setDock(y, animate) {
  const app = document.querySelector(".app");
  app.classList.toggle("dock-anim", Boolean(animate));
  app.style.setProperty("--dock-y", Math.round(y) + "px");
  dock.y = y;
}

function setCardHidden(hidden, options) {
  const app = document.querySelector(".app");
  const handle = document.getElementById("card-handle");
  if (isDesktop() || currentPage !== "chat") hidden = false;
  dock.hidden = hidden;
  app.classList.toggle("card-hidden", hidden);
  if (!hidden) app.classList.remove("has-unread");
  setDock(hidden ? dockMax() : 0, !(options && options.instant));
  handle.setAttribute("aria-expanded", String(!hidden));
  handle.setAttribute("aria-label", hidden ? "展开对话框" : "收起对话框");
  // inert：藏起来以后 Tab 键、读屏、输入法都碰不到里面的东西。
  for (const id of ["messages", "attach-preview", "composer", "nav"]) {
    const el = document.getElementById(id);
    if (el) el.inert = hidden;
  }
}

function refreshDock() {
  if (dock.hidden && !dock.drag) setDock(dockMax(), false);
}

// 键盘开着时：先让输入框失焦，等键盘收起（kb-open 去掉）再藏，最多等 400ms。
function hideAfterKeyboard() {
  const app = document.querySelector(".app");
  const draft = document.getElementById("draft");
  if (draft && document.activeElement === draft) draft.blur();
  const started = Date.now();
  (function wait() {
    if (!app.classList.contains("kb-open") || Date.now() - started > 400) setCardHidden(true);
    else setTimeout(wait, 50);
  })();
}

function bindDock() {
  const app = document.querySelector(".app");
  const handle = document.getElementById("card-handle");
  const card = document.getElementById("page-chat");

  handle.addEventListener("pointerdown", (event) => {
    if (isDesktop() || (event.pointerType === "mouse" && event.button !== 0)) return;
    const kb = app.classList.contains("kb-open");
    dock.drag = {
      id: event.pointerId,
      startY: event.clientY,
      startDock: dock.y,
      max: dock.hidden ? dock.y : dockMax(),
      samples: [{ t: event.timeStamp, y: event.clientY }],
      moved: false,
      kb,
    };
    try {
      handle.setPointerCapture(event.pointerId);
    } catch {}
  });

  handle.addEventListener("pointermove", (event) => {
    const d = dock.drag;
    if (!d || d.id !== event.pointerId) return;
    const dy = event.clientY - d.startY;
    if (!d.moved && Math.abs(dy) < 6) return;
    if (!d.moved) {
      d.moved = true;
      app.classList.add("dock-dragging");
    }
    d.samples.push({ t: event.timeStamp, y: event.clientY });
    if (d.samples.length > 6) d.samples.shift();
    if (d.kb) return; // 键盘开着时不跟手，松手后再处理
    setDock(Math.min(d.max, Math.max(0, d.startDock + dy)), false);
  });

  function finish(event, cancelled) {
    const d = dock.drag;
    if (!d || d.id !== event.pointerId) return;
    dock.drag = null;
    app.classList.remove("dock-dragging");
    try {
      handle.releasePointerCapture(event.pointerId);
    } catch {}
    if (!d.moved) {
      if (cancelled) setCardHidden(dock.hidden);
      return; // 只是点了一下：交给 click 处理
    }
    dock.suppressClick = true;
    setTimeout(() => (dock.suppressClick = false), 350);
    // 松手前最后 100ms 的速度（px/ms，向下为正）。≥0.4 算「快甩」，不管拖了多远。
    d.samples.push({ t: event.timeStamp, y: event.clientY });
    const recent = d.samples.filter((p) => event.timeStamp - p.t <= 100);
    const first = recent[0];
    const last = recent[recent.length - 1];
    const v = recent.length > 1 && last.t > first.t ? (last.y - first.y) / (last.t - first.t) : 0;
    const cardH = card.offsetHeight || 1;
    let hide = dock.hidden;
    if (!cancelled) {
      if (!dock.hidden) hide = dock.y > cardH * 0.25 || v > 0.4;
      else hide = !(d.max - dock.y > cardH * 0.25 || v < -0.4);
    }
    if (d.kb) {
      if (hide) hideAfterKeyboard();
      return;
    }
    setCardHidden(hide);
  }
  handle.addEventListener("pointerup", (event) => finish(event, false));
  handle.addEventListener("pointercancel", (event) => finish(event, true));

  // 点一下 / 键盘回车 / 读屏「双击」都走 click
  handle.addEventListener("click", () => {
    if (dock.suppressClick) return;
    if (dock.hidden) setCardHidden(false);
    else if (app.classList.contains("kb-open")) hideAfterKeyboard();
    else setCardHidden(true);
  });

  // 藏着的时候来了新消息：把手旁边亮一个小点
  new MutationObserver(() => {
    if (dock.hidden) app.classList.add("has-unread");
  }).observe(document.getElementById("messages"), { childList: true });
}

// 手机：四个页面轮流显示，一次只显示一个。
// 电脑：聊天一直在；设置、记忆和笔记是浮在上面的玻璃面板。
function restoreRecordNodes() {
  const memoryPage = document.getElementById("page-memory");
  const notesPanel = document.getElementById("panel-notes");
  const memoryForm = document.getElementById("memory-form");
  const memoryList = document.getElementById("memory-list");
  const noteForm = document.getElementById("note-form");
  const noteList = document.getElementById("note-list");
  const focusPanel = document.getElementById("panel-focus");
  const focusBody = document.getElementById("focus-body");
  if (focusBody && focusBody.parentElement !== focusPanel) focusPanel.append(focusBody);
  // 手机的记忆页里，表单和列表放在同一个滚动区（#memory-host）里。
  const memoryHost = document.getElementById("memory-host") || memoryPage;
  if (memoryForm.parentElement !== memoryHost) memoryHost.append(memoryForm, memoryList);
  if (noteForm.parentElement !== notesPanel) notesPanel.append(noteForm, noteList);
}

function fillRecordsPanel(tab) {
  currentRecords = tab === "notes" || tab === "focus" ? tab : "memory";
  const body = document.getElementById("records-body");
  const heading = document.getElementById("records-heading");
  const sub = document.getElementById("records-sub");
  if (currentRecords === "focus") {
    // 电脑版没有「学习」页：专注和它的记录放在这个面板里。
    heading.textContent = "专注";
    sub.textContent = "学习专注的时长和收获。";
    restoreRecordNodes();
    body.append(document.getElementById("focus-body"));
    if (window.KandifuFocus) window.KandifuFocus.renderList();
  } else if (currentRecords === "notes") {
    heading.textContent = "笔记";
    sub.textContent = "讲解时会自动整理，也可以自己写一条。可以改，也可以删。";
    restoreRecordNodes();
    body.append(document.getElementById("note-form"), document.getElementById("note-list"));
    renderNotes();
  } else {
    heading.textContent = "记忆";
    sub.textContent = "这些是聊天里记下的事。记错了可以改，也可以删。";
    restoreRecordNodes();
    body.append(document.getElementById("memory-form"), document.getElementById("memory-list"));
    renderMemory();
  }
  document.querySelectorAll("#records-tabs button").forEach((button) => {
    button.classList.toggle("active", button.dataset.records === currentRecords);
  });
}

function showRecords(tab) {
  if (!isDesktop()) {
    restoreRecordNodes();
    if (tab === "notes" || tab === "focus") {
      showPage("study");
      showStudy(tab);
    } else {
      showPage("memory");
    }
    return;
  }
  fillRecordsPanel(tab);
  showPage("records");
}

function showPage(name) {
  const pages = ["chat", "study", "memory", "settings", "records"];
  if (!pages.includes(name)) name = "chat";
  const desktop = isDesktop();
  if (desktop && (name === "study" || name === "memory")) name = "chat";
  if (!desktop && name === "records") name = currentRecords === "notes" || currentRecords === "focus" ? "study" : "memory";
  currentPage = name;
  // 手机版靠这个标记决定要不要显示立绘和顶栏（只有聊天页显示）。
  document.querySelector(".app").dataset.page = name;
  if (name !== "chat" && dock.hidden) setCardHidden(false, { instant: true });
  if (name !== "records") restoreRecordNodes();
  for (const page of pages) {
    const visible = desktop ? page === "chat" || page === name : page === name;
    document.getElementById("page-" + page).hidden = !visible;
  }
  document.querySelectorAll("#nav button").forEach((button) => {
    const current = name === "records" ? "memory" : name;
    button.classList.toggle("active", button.dataset.page === current);
  });
  const gear = document.getElementById("gear");
  gear.setAttribute("aria-expanded", String(name === "settings"));
  gear.setAttribute("aria-label", name === "settings" ? "收起设置" : "打开设置");
  const journal = document.getElementById("journal");
  journal.setAttribute("aria-expanded", String(name === "records"));
  journal.setAttribute("aria-label", name === "records" ? "收起记忆和笔记" : "打开记忆和笔记");
  const hash = name === "chat" ? "" : "#" + name;
  if (location.hash !== hash) history.replaceState(null, "", location.pathname + location.search + hash);
  if (name === "chat" || desktop) scrollMessages(true);
  if (name === "settings") fillSettings();
  if (name === "study" && !desktop && (currentRecords === "notes" || currentRecords === "focus")) showStudy(currentRecords);
}

function scrollMessages(force) {
  const box = document.getElementById("messages");
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  if (force || nearBottom) box.scrollTop = box.scrollHeight;
}

function pushMessage(message) {
  state.messages.push(message);
  if (state.messages.length > MESSAGE_LIMIT) {
    state.messages.splice(0, state.messages.length - MESSAGE_LIMIT);
  }
}

function currentCard() {
  return StudyCard.load();
}

function greetName() {
  const card = currentCard();
  const user = card && card.userName ? card.userName : "";
  const buddy = card && card.name ? card.name : "学习搭档";
  return { user, buddy };
}

function pickGreeting(hour) {
  const { user, buddy } = greetName();
  const who = user ? user + "，" : "";
  // 只打个招呼，不提学习、不问计划（用户的决定：去掉学习提醒，也不管计划）。
  if (hour < 5) return `${who}还没睡呀。我是${buddy}。`;
  if (hour < 11) return `${who}早上好。我是${buddy}。`;
  if (hour < 14) return `${who}中午好。我是${buddy}。`;
  if (hour < 18) return `${who}下午好。我是${buddy}。`;
  if (hour < 23) return `${who}晚上好。我是${buddy}。`;
  return `${who}还没睡呀。我是${buddy}。`;
}

// 打开页面时按本地时间问一声。这是网页自己说的，不请求后端，所以不花钱。
function ensureGreeting() {
  const today = todayStr();
  if (state.lastGreetingDate === today) return;
  // 开了云端副本、又有角色卡时，早安由后端（她本人）来说，网页就不再自己打招呼，免得说两遍。
  if (KandifuCloud.cloudOn() && currentCard()) return;
  pushMessage({
    id: crypto.randomUUID(),
    role: "assistant",
    content: pickGreeting(new Date().getHours()),
    createdAt: Date.now(),
    kind: "greeting",
    sources: [],
  });
  state.lastGreetingDate = today;
  persist();
}

function messageNode(message) {
  if (message.kind === "agent" && message.agent) return agentNode(message);
  if (message.kind === "focus-note" && window.KandifuFocus) return window.KandifuFocus.noteNode(message);
  const wrap = document.createElement("article");
  wrap.className = "msg " + (message.role === "user" ? "user" : "assistant");
  wrap.dataset.id = message.id;
  if (message.role !== "user") {
    const img = document.createElement("img");
    img.className = "avatar-sm";
    img.src = window.KandifuScene ? KandifuScene.chatAvatarSrc(currentCard()) : StudyCard.avatarSrc(currentCard());
    img.alt = "";
    wrap.appendChild(img);
  }
  const col = document.createElement("div");
  col.className = "msg-col";
  const bubble = document.createElement("div");
  bubble.className = "bubble" + (message.pending ? " pending" : "") + (message.kind === "reminder-set" ? " reminder-set" : "");
  bubble.innerHTML = renderRich(message.content || "");
  const picture = typeof KandifuImage !== "undefined" && KandifuImage.bubbleContent(message);
  if (picture) bubble.prepend(picture);
  if (message.kind === "reminder-set" && message.reminderId && !message.undone) {
    const undo = document.createElement("button");
    undo.type = "button";
    undo.className = "reminder-undo";
    undo.textContent = "撤销";
    undo.addEventListener("click", () => undoReminder(message.id));
    bubble.appendChild(undo);
  }
  col.appendChild(bubble);
  const time = document.createElement("div");
  time.className = "time";
  time.textContent = clock(message.createdAt);
  // 哪个模型回答的：小字放在时间后面，不抢眼。
  if (message.role !== "user" && message.via) {
    const via = document.createElement("span");
    via.className = "via";
    via.textContent = " · " + message.via;
    via.title = message.viaModel || "";
    time.appendChild(via);
  }
  col.appendChild(time);
  if (message.sources && message.sources.length) {
    const list = document.createElement("div");
    list.className = "sources";
    const label = document.createElement("span");
    label.textContent = "来源";
    list.appendChild(label);
    for (const src of message.sources) {
      const link = document.createElement("a");
      link.href = src;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = sourceLabel(src, message.sourceLabels);
      list.appendChild(link);
    }
    col.appendChild(list);
  }
  wrap.appendChild(col);
  if (message.role !== "user" && message.workoutLogged) attachWorkoutChip(wrap);
  return wrap;
}

// logMarkers 现在返回 { saved, unknown }。兼容旧写法（只返回数字）。
async function markWorkoutLogged(replyId, pending) {
  let result;
  try {
    result = await pending;
  } catch {
    return;
  }
  const saved = typeof result === "number" ? result : result && result.saved;
  const unknown = Boolean(result && typeof result === "object" && result.unknown);
  if (!(saved > 0) || unknown) return;
  const message = state.messages.find((item) => item.id === replyId);
  if (!message || message.workoutLogged) return;
  message.workoutLogged = true; // 存在聊天记录里，刷新后小标签还在
  persist();
  const article = document.querySelector('.msg[data-id="' + CSS.escape(replyId) + '"]');
  if (article) attachWorkoutChip(article);
}

function attachWorkoutChip(article) {
  const col = article.querySelector(".msg-col");
  if (!col || col.querySelector(".workout-chip")) return;
  const chip = document.createElement("button");
  chip.type = "button";
  chip.className = "workout-chip";
  chip.setAttribute("data-open-fitness", ""); // js/fitness.js 的全局点击监听会打开健身面板
  chip.setAttribute("aria-label", "已记进健身记录，查看健身记录");
  chip.textContent = "已记进健身记录 · 查看";
  // 放在时间那一行里：时间 → 小标签 → 小喇叭，不另起一行
  const time = col.querySelector(":scope > .time");
  if (time) {
    const tts = time.querySelector(".tts-btn"); // 小喇叭（js/tts.js）在的话，小标签放在它前面
    if (tts) tts.before(chip);
    else time.appendChild(chip);
  } else col.appendChild(chip);
}

function renderChat() {
  const box = document.getElementById("messages");
  box.replaceChildren();
  if (!state.messages.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "还没有消息。先打个招呼吧。";
    box.appendChild(empty);
    return;
  }
  for (const message of state.messages) box.appendChild(messageNode(message));
  scrollMessages(true);
}

function updateBubble(id) {
  const message = state.messages.find((item) => item.id === id);
  const node = document.querySelector(`[data-id="${id}"] .bubble`);
  if (!message || !node) {
    renderChat();
    return;
  }
  node.innerHTML = renderRich(message.content || "");
  scrollMessages(false);
}

function buildContext(intent) {
  // 计划表只是你自己用的清单：不再发给她，她也不盯计划、不催学习。
  return {
    now: new Date().toLocaleString("zh-CN", { hour12: false }),
    localNow: KandifuCloud.localNow(),
    tz: KandifuCloud.timeZone(),
    intent: intent === "quiz" ? "quiz" : "chat",
    memories: state.memories.slice(-20).map((item) => item.text),
    notes: state.notes.slice(-8).map((note) => {
      const link = note.sources && note.sources.length ? " 来源 " + note.sources.join(" ") : "";
      return `${note.title}：${note.body}${link}`;
    }),
    checkins: state.checkins.slice(-5).map((item) => `${item.date} ${item.summary}`),
    // 学习专注模式：在不在专注、专注了几分钟、刚结束等着说收获（js/focus.js）。
    ...(window.KandifuFocus ? { focus: window.KandifuFocus.context(intent) } : {}),
    // 动作库：只带编号和她自己写过的备注。没有库时不带。
    ...(window.KandifuScene && KandifuScene.catalogForPrompt() ? { studio: KandifuScene.catalogForPrompt() } : {}),
  };
}

function remember(text) {
  const clean = text.trim().replace(/\s+/g, " ");
  if (!clean) return false;
  if (state.memories.some((item) => item.text === clean)) return false;
  const now = Date.now();
  state.memories.push({ id: crypto.randomUUID(), text: clean, createdAt: now, updatedAt: now });
  return true;
}

function saveNote(title, body, sources) {
  const now = Date.now();
  const cleanTitle = title.trim() || "笔记";
  const existing = state.notes.find((note) => note.title === cleanTitle);
  if (existing) {
    existing.body = body.trim() || existing.body;
    if (sources.length) existing.sources = sources;
    existing.updatedAt = now;
    return;
  }
  state.notes.push({
    id: crypto.randomUUID(),
    title: cleanTitle,
    body: body.trim(),
    sources,
    createdAt: now,
    updatedAt: now,
  });
}

function applySideEffects(parsed, citations) {
  let memories = 0;
  for (const text of parsed.memories) {
    if (remember(text)) memories += 1;
  }
  let notes = 0;
  for (const note of parsed.notes) {
    const sources = [];
    const fromTag = safeUrl(note.source);
    if (fromTag) sources.push(fromTag);
    for (const url of citations) {
      if (!sources.includes(url)) sources.push(url);
    }
    saveNote(note.title, note.body, sources);
    notes += 1;
  }
  return { memories, notes };
}

async function sendUserText(text, intent, image) {
  const clean = text.trim();
  if ((!clean && !image) || sending) return;
  if (image && window.KandifuScene) await KandifuScene.rememberInbox(image.dataUrl);
  pushMessage({
    id: crypto.randomUUID(),
    role: "user",
    content: clean,
    createdAt: Date.now(),
    sources: [],
    // 图片：聊天记录里只留一张小缩略图，原图只随这一次请求发出去。
    ...(image ? { hasImage: true, thumb: image.thumb } : {}),
  });
  if (image) KandifuImage.trimThumbs(state.messages);
  await streamReply({ intent, image: image && image.dataUrl });
}

// 发给后端的聊天记录。确认卡片不算聊天；续接时，那句派活前的话由 toolResult 带上，这里跳过。
function historyFor(skipIds) {
  return state.messages
    .filter(
      (message) =>
        message.kind !== "error" &&
        message.kind !== "agent" &&
        message.kind !== "reminder-set" &&
        !skipIds.includes(message.id) &&
        ((message.content || "").trim() || message.hasImage),
    )
    .slice(-16)
    // 发过图的发言，在历史里只留文字加一个 [图片] 占位，真图只给最新一轮（见 streamReply）。
    .map((message) => ({ role: message.role, content: message.hasImage ? ((message.content || "") + " [图片]").trim() : message.content }));
}

// 让她说一段话。toolResult 有值时，是小助手做完（或取消）以后接着说。
async function streamReply({ intent, toolResult, skipIds = [], image } = {}) {
  sending = true;
  document.getElementById("send").disabled = true;
  const replyId = crypto.randomUUID();
  const history = historyFor(skipIds);
  // 只有这一轮刚发的图是真图：挂在最后一条用户发言上，并去掉占位。
  if (image) {
    const last = history[history.length - 1];
    if (last && last.role === "user") {
      last.content = last.content.replace(/\s*\[图片\]$/, "");
      last.image = image;
    }
  }
  pushMessage({
    id: replyId,
    role: "assistant",
    content: "",
    createdAt: Date.now(),
    sources: [],
    pending: true,
  });
  renderChat();
  setStatus("正在回复…");

  let raw = "";
  let citations = [];
  const citationLabels = {};
  let answeredBy = null;
  let confirm = null;
  let autoAsk = "";
  try {
    await StudyApi.chat({
      url: workerBase(),
      accessCode: accessCode(),
      mock: state.settings.mockMode,
      provider: state.settings.provider,
      messages: history,
      context: buildContext(intent),
      card: StudyCard.forRequest(currentCard()),
      cloud: KandifuCloud.cloudOn(),
      toolResult,
      onEvent(event) {
        if (event.type === "delta") {
          raw += event.text || "";
          const message = state.messages.find((item) => item.id === replyId);
          message.content = visibleStreaming(raw);
          updateBubble(replyId);
        } else if (event.type === "reset") {
          // 后端说：前面那段是查资料前的开场白，扔掉，只留后面的正式回答。
          raw = "";
          const message = state.messages.find((item) => item.id === replyId);
          message.content = "";
          updateBubble(replyId);
        } else if (event.type === "status" && event.text) {
          setStatus(event.text);
        } else if (event.type === "agent_confirm" && event.pending) {
          confirm = event;
        } else if (event.type === "done") {
          citations = (event.citations || []).map(safeUrl).filter(Boolean);
          // 来源的网站名（Gemini 才有）：和 citations 一一对应，按网址存起来。
          (event.citations || []).forEach((item, index) => {
            const url = safeUrl(item);
            const label = Array.isArray(event.citationLabels) ? String(event.citationLabels[index] || "").slice(0, 80) : "";
            if (url && label) citationLabels[url] = label;
          });
          if (event.provider === "gemini" || event.provider === "grok") {
            answeredBy = { via: event.provider === "gemini" ? "Gemini" : "Grok", model: String(event.model || "") };
          }
        } else if (event.type === "error") {
          throw new Error(event.error || "回复中断了。");
        }
      },
    });
    const parsed = stripTags(raw);
    // 健身：回复里有运动标记就记到后端。真的记上了（后端收下了），这条回复的时间行里才出「已记进健身记录 · 查看」小标签。
    // 不等它，免得健身那边慢了拖住聊天；出错就当没记上。
    if (window.KandifuFitness) markWorkoutLogged(replyId, window.KandifuFitness.logMarkers(raw));
    const message = state.messages.find((item) => item.id === replyId);
    message.pending = false;
    message.sources = citations;
    if (answeredBy) {
      message.via = answeredBy.via;
      message.viaModel = answeredBy.model;
    }
    if (Object.keys(citationLabels).length) message.sourceLabels = citationLabels;
    if (confirm) {
      // 她想让小助手动手：留下她那句话（如果有），再放一张确认卡片，等你点。
      message.content = parsed.text;
      if (!message.content) state.messages = state.messages.filter((item) => item.id !== replyId);
      const agentId = crypto.randomUUID();
      const askKind = confirm.kind === "ask" ? "ask" : "make";
      // 学习 / 工作上的问题（ask）：不弹确认，她说完这句就直接交给小助手。
      if (askKind === "ask") autoAsk = agentId;
      pushMessage({
        id: agentId,
        role: "assistant",
        kind: "agent",
        content: "",
        createdAt: Date.now(),
        sources: [],
        agent: {
          status: "confirm",
          kind: askKind,
          task: String(confirm.task || ""),
          subdir: String(confirm.subdir || ""),
          pending: confirm.pending,
          preambleId: message.content ? replyId : "",
          progress: "",
        },
      });
    } else {
      message.content = parsed.text || "……我好像没说出来。再说一次？";
    }
    const added = applySideEffects(parsed, citations);
    if (window.KandifuScene) {
      KandifuScene.afterReply({
        poses: parsed.poses,
        avatars: parsed.avatars,
        look: parsed.look,
        imageDataUrl: image || "",
      });
    }
    persist();
    // 学习专注：她回复里的开始 / 结束 / 收获标记。
    if (window.KandifuFocus && parsed.focus.length) window.KandifuFocus.afterReply(parsed.focus);
    if (parsed.reminders.length) setRemindersFromChat(parsed.reminders);
    // 人在聊天页时，记忆和学习页也要先画好，切过去才看得到新内容。
    renderChat();
    renderMemory();
    renderNotes();
    if (added.memories && added.notes) toast("已记到记忆里，也整理了一条笔记");
    else if (added.memories) toast("已记到记忆里");
    else if (added.notes) toast("已整理成笔记");
    if (confirm && !autoAsk) setStatus("等你确认");
    else await refreshStatus();
  } catch (err) {
    const message = state.messages.find((item) => item.id === replyId);
    const partial = visibleStreaming(raw);
    message.pending = false;
    message.kind = partial ? undefined : "error";
    message.content = partial
      ? `${partial}\n\n（说到这儿断了：${err.message}）`
      : err.code === "access_code"
        ? err.message
        : `哎呀，线断了。${err.message}`;
    persist();
    renderChat();
    setStatus(err.code === "access_code" ? "要口令" : "没连上");
    if (err.code === "access_code") {
      toast("需要访问口令");
      showPage("settings");
    }
  } finally {
    sending = false;
    document.getElementById("send").disabled = false;
  }
  if (autoAsk) await answerAgent(autoAsk, true);
}

// 交给小助手的文字。ask（学习 / 工作上的问题）前面加一句说明：只回答，不动文件。
const ASK_PREFIX = "请直接回答下面这个问题，用简体中文，讲清楚思路和答案。只回答问题，不要新建、修改或删除文件，也不要运行会改动电脑的命令。\n\n问题：";
function agentTaskText(card) {
  return card.kind === "ask" ? ASK_PREFIX + card.task : card.task;
}

function bridgeBase() {
  return ((window.STUDY_CONFIG && window.STUDY_CONFIG.bridgeUrl) || "http://127.0.0.1:8790").replace(/\/$/, "");
}

function agentMessage(id) {
  return state.messages.find((item) => item.id === id && item.kind === "agent");
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 确认卡片上的两个按钮。
async function answerAgent(id, accepted) {
  const message = agentMessage(id);
  if (!message || message.agent.status !== "confirm" || sending) return;
  const card = message.agent;
  let result;
  if (!accepted) {
    card.status = "declined";
    result = { status: "declined", note: "用户点了取消，没有执行。" };
    persist();
    renderChat();
  } else {
    sending = true;
    document.getElementById("send").disabled = true;
    card.status = "running";
    card.progress = card.kind === "ask" ? "正在把问题交给小助手…" : "正在让小助手做事…";
    persist();
    renderChat();
    setStatus("小助手在干活");
    // 先找本机的小助手桥；找不到（比如在手机上），就放进线上队列，让家里电脑来取。
    const localToken = await StudyApi.bridgeToken(bridgeBase(), 1500).catch(() => "");
    if (!localToken && window.KandifuAgentRemote && workerBase()) {
      sending = false;
      document.getElementById("send").disabled = false;
      return window.KandifuAgentRemote.queue(id);
    }
    result = await runAgentJob(card, () => updateAgentCard(id), localToken);
    card.status = result.status === "done" ? "done" : "failed";
    card.progress = result.status === "done" ? (card.kind === "ask" ? "小助手回答了" : "小助手做完了") : result.error || "没做成";
    card.files = (result.files && result.files.created) || [];
    if (card.kind === "ask") card.answer = String(result.answer || "").slice(0, 6000);
    persist();
    renderChat();
    sending = false;
  }
  const toolResult = { ...card.pending, output: JSON.stringify(result).slice(0, 8000) };
  await streamReply({ toolResult, skipIds: card.preambleId ? [card.preambleId] : [] });
}

async function runAgentJob(card, onProgress, knownToken) {
  const base = bridgeBase();
  try {
    const token = knownToken || (await StudyApi.bridgeToken(base));
    const started = await StudyApi.bridgeStart(base, token, agentTaskText(card), card.subdir);
    for (;;) {
      await sleepMs(1500);
      const job = await StudyApi.bridgeJob(base, token, started.jobId);
      if (job.status === "running") {
        card.progress = "正在让小助手做事…" + (job.progress && job.progress !== "小助手开工了" ? "（" + job.progress + "）" : "");
        onProgress();
        continue;
      }
      return {
        status: job.status,
        answer: job.answer || "",
        error: job.error || "",
        exitCode: job.exitCode,
        workspace: job.workspace,
        files: job.files,
      };
    }
  } catch (err) {
    return { status: "failed", error: err.message, code: err.code || "" };
  }
}

function updateAgentCard(id) {
  const node = document.querySelector(`[data-id="${id}"] .agent-progress`);
  const message = agentMessage(id);
  if (node && message) node.textContent = message.agent.progress;
  else renderChat();
}

function agentNode(message) {
  const card = message.agent;
  const wrap = document.createElement("article");
  wrap.className = "msg assistant agent-msg";
  wrap.dataset.id = message.id;
  const box = document.createElement("div");
  box.className = "agent-card " + card.status;
  const title = document.createElement("div");
  title.className = "agent-title";
  const isAsk = card.kind === "ask";
  // ask 不用确认：就算还停在 confirm（马上就会发出去），也不画确认按钮。
  const needsConfirm = card.status === "confirm" && !isAsk;
  title.textContent = isAsk ? "交给小助手的问题" : needsConfirm ? "要让小助手在电脑上做这件事吗？" : "交给小助手的事";
  box.appendChild(title);
  const task = document.createElement("p");
  task.className = "agent-task";
  task.textContent = card.task;
  box.appendChild(task);
  const note = document.createElement("p");
  note.className = "agent-note";
  note.textContent =
    "点确认后，小助手可以在任务文件夹" + (card.subdir ? "里的「" + card.subdir + "」" : "") + "里新建、修改文件和运行命令。";
  if (needsConfirm) box.appendChild(note);
  if (needsConfirm) {
    const row = document.createElement("div");
    row.className = "agent-actions";
    const no = document.createElement("button");
    no.type = "button";
    no.className = "btn ghost agent-no";
    no.textContent = "取消";
    no.addEventListener("click", () => answerAgent(message.id, false));
    const yes = document.createElement("button");
    yes.type = "button";
    yes.className = "btn agent-yes";
    yes.textContent = "确认";
    yes.addEventListener("click", () => answerAgent(message.id, true));
    row.append(no, yes);
    box.appendChild(row);
  } else {
    const progress = document.createElement("p");
    progress.className = "agent-progress";
    const labels = {
      declined: isAsk ? "已取消" : "已取消，没有动你的电脑",
      running: card.progress || "正在让小助手做事…",
      confirm: "正在把问题交给小助手…",
    };
    progress.textContent = labels[card.status] || card.progress || "";
    box.appendChild(progress);
    // ask：小助手的完整回答收在卡片里，点开看；她在下一条里只讲要点。
    if (isAsk && card.answer) {
      const more = document.createElement("details");
      more.className = "agent-answer";
      const summary = document.createElement("summary");
      summary.textContent = "小助手的完整回答";
      const body = document.createElement("div");
      body.className = "agent-answer-body";
      body.innerHTML = renderRich(card.answer);
      more.append(summary, body);
      box.appendChild(more);
    }
    // 已经传回手机的文件有自己的下载区（agent-remote.js）；没传回来的，只列出电脑上的新文件名。
    if (card.files && card.files.length && !(card.outputs && card.outputs.length)) {
      const files = document.createElement("p");
      files.className = "agent-files";
      files.textContent = "新文件：" + card.files.join("、");
      box.appendChild(files);
    }
    if (window.KandifuAgentRemote) window.KandifuAgentRemote.decorate(box, message);
  }
  wrap.appendChild(box);
  return wrap;
}

function renderCheckins() {
  const box = document.getElementById("checkin-list");
  box.replaceChildren();
  if (!state.checkins.length) {
    box.innerHTML = '<p class="empty">还没有打卡。学完一件小事，可以记在这里。</p>';
    return;
  }
  const items = [...state.checkins].reverse();
  for (const item of items) {
    const card = document.createElement("article");
    card.className = "card";
    card.dataset.id = item.id;
    card.innerHTML = `
      <div class="card-top"><span class="tag">${escapeHtml(item.date)}</span></div>
      <p>${escapeHtml(item.summary)}</p>
      <div class="actions"><button type="button" data-action="delete-checkin">删除</button></div>`;
    box.appendChild(card);
  }
}

function renderNotes() {
  const box = document.getElementById("note-list");
  box.replaceChildren();
  if (!state.notes.length) {
    box.innerHTML = '<p class="empty">还没有笔记。聊一个知识点后会自动整理，也可以自己写一条。</p>';
    return;
  }
  const items = [...state.notes].reverse();
  for (const note of items) {
    const card = document.createElement("article");
    card.className = "card";
    card.dataset.id = note.id;
    if (editing && editing.kind === "note" && editing.id === note.id) {
      card.innerHTML = `
        <input data-field="title" maxlength="40" value="${escapeHtml(note.title)}" />
        <textarea data-field="body" maxlength="1000" rows="3">${escapeHtml(note.body)}</textarea>
        <div class="actions">
          <button type="button" data-action="save-note">保存</button>
          <button type="button" data-action="cancel-edit">取消</button>
        </div>`;
    } else {
      const links = (note.sources || [])
        .map((src) => `<a href="${escapeHtml(src)}" target="_blank" rel="noopener noreferrer">${escapeHtml(sourceLabel(src))}</a>`)
        .join(" ");
      card.innerHTML = `
        <div class="card-top"><strong>${escapeHtml(note.title)}</strong></div>
        <p>${escapeHtml(note.body)}</p>
        ${links ? `<div class="sources"><span>来源</span>${links}</div>` : ""}
        <div class="actions">
          <button type="button" data-action="edit-note">修改</button>
          <button type="button" data-action="delete-note">删除</button>
        </div>`;
    }
    box.appendChild(card);
  }
}

function renderMemory() {
  const box = document.getElementById("memory-list");
  box.replaceChildren();
  if (!state.memories.length) {
    box.innerHTML = '<p class="empty">还没有记忆。聊天里提到的喜好会被记下来，也可以自己加。</p>';
    return;
  }
  const items = [...state.memories].reverse();
  for (const memory of items) {
    const card = document.createElement("article");
    card.className = "card";
    card.dataset.id = memory.id;
    if (editing && editing.kind === "memory" && editing.id === memory.id) {
      card.innerHTML = `
        <textarea data-field="text" maxlength="200" rows="2">${escapeHtml(memory.text)}</textarea>
        <div class="actions">
          <button type="button" data-action="save-memory">保存</button>
          <button type="button" data-action="cancel-edit">取消</button>
        </div>`;
    } else {
      card.innerHTML = `
        <p>${escapeHtml(memory.text)}</p>
        <div class="actions">
          <button type="button" data-action="edit-memory">修改</button>
          <button type="button" data-action="delete-memory">删除</button>
        </div>`;
    }
    box.appendChild(card);
  }
}

function showStudy(tab) {
  studyTab = tab;
  document.querySelectorAll("#page-study .seg button").forEach((button) => {
    button.classList.toggle("active", button.dataset.study === tab);
  });
  document.getElementById("panel-focus").hidden = tab !== "focus";
  document.getElementById("panel-checkin").hidden = tab !== "checkin";
  document.getElementById("panel-notes").hidden = tab !== "notes";
}

// ---------- 头像：选图后的处理 ----------
// 800KB 以内原样保存（原图、原尺寸，不重新压缩）；更大的（比如手机直接拍的整张照片）缩到最长边 2800px 以内再存成 JPEG，
// 一路降质量直到小于 800KB。1500×2699 这种竖长的全身立绘不会被缩小。
const AVATAR_KEEP_BYTES = 800000;
const AVATAR_MAX_SIDE = 2800;

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("这张图片读不了"));
    reader.readAsDataURL(file);
  });
}

function loadImageFromFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("这张图片读不了"));
    };
    img.src = url;
  });
}

async function prepareAvatar(file) {
  if (file.size <= AVATAR_KEEP_BYTES) return readFileAsDataUrl(file);
  if (file.type === "image/gif") throw new Error("GIF 请小于 800KB");
  const img = await loadImageFromFile(file);
  let scale = Math.min(1, AVATAR_MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  for (let round = 0; round < 4; round += 1) {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.92, 0.86, 0.8, 0.72, 0.64]) {
      const dataUrl = canvas.toDataURL("image/jpeg", quality);
      if (dataUrl.length * 0.75 <= AVATAR_KEEP_BYTES) return dataUrl;
    }
    scale *= 0.8;
  }
  throw new Error("这张图片太大了，存不下，换一张小一点的");
}

// 立绘（电脑和手机共用）的唯一入口。
// 第二版要做「不同情绪换不同立绘」：给每种情绪准备一张图，
// 情绪变了就调用 setCg(那张图的地址)，别处不用动。现在只用角色卡里的头像这一张。
// 换图时先把新图加载好，再和旧图交叉淡化 480ms（系统开了「减少动态效果」就直接换）。
const CG_PLACEHOLDER = "assets/placeholder.svg";
const CG_FADE_MS = 480;
let cgCurrent = null;
let cgToken = 0;
let cgPending = null;

function cgApply(src) {
  const isPh = src === CG_PLACEHOLDER;
  for (const id of ["cg", "cg-bg", "cg-backdrop"]) {
    if (id === "cg-backdrop" && !document.getElementById(id)) continue;
    const img = document.getElementById(id);
    img.src = src;
    img.classList.toggle("is-ph", isPh);
  }
  document.getElementById("cg-stage").classList.toggle("is-placeholder", isPh);
  markTallPortrait(src, isPh);
}

// 竖长的全身立绘（高 ÷ 宽 ≥ 1.4）：给 .app 加 cg-tall，手机上改成整屏背景（样式在 css 里，电脑版没有这套样式）。
// 量图要等它加载完，所以是异步的；换图太快时只认最后一张。
let tallToken = 0;
function markTallPortrait(src, isPh) {
  const app = document.querySelector(".app");
  const token = ++tallToken;
  if (isPh) {
    app.classList.remove("cg-tall");
    return;
  }
  const probe = new Image();
  probe.onload = () => {
    if (token !== tallToken) return;
    const ratio = probe.naturalWidth > 0 ? probe.naturalHeight / probe.naturalWidth : 0;
    app.classList.toggle("cg-tall", ratio >= 1.4);
    app.dataset.cgRatio = ratio ? ratio.toFixed(2) : "";
  };
  probe.onerror = () => {
    if (token === tallToken) app.classList.remove("cg-tall");
  };
  probe.src = src;
}

// 把正在进行的淡入立刻做完：旧的两张换成新图，临时叠上去的两张拿掉。
function cgFinish() {
  if (!cgPending) return;
  const { src, layers, timer } = cgPending;
  cgPending = null;
  clearTimeout(timer);
  const olds = ["cg-bg", "cg"].map((id) => document.getElementById(id));
  olds.forEach((img) => {
    img.style.transition = "none";
    img.style.opacity = "";
  });
  cgApply(src);
  layers.forEach((layer) => layer.remove());
  void document.getElementById("cg").offsetWidth;
  olds.forEach((img) => {
    img.style.transition = "";
  });
}

function cgFade(src) {
  const olds = ["cg-bg", "cg"].map((id) => document.getElementById(id));
  const isPh = src === CG_PLACEHOLDER;
  const layers = olds.map((img) => {
    const layer = img.cloneNode(false);
    layer.removeAttribute("id");
    layer.classList.add("cg-next");
    layer.classList.toggle("is-ph", isPh);
    layer.src = src;
    layer.style.opacity = "0";
    img.after(layer);
    return layer;
  });
  void layers[1].offsetWidth;
  requestAnimationFrame(() => {
    layers.forEach((layer) => {
      layer.style.opacity = "";
    });
    olds.forEach((img) => {
      img.style.opacity = "0";
    });
  });
  cgPending = { src, layers, timer: setTimeout(cgFinish, CG_FADE_MS + 40) };
}

function setCg(url) {
  const src = url || CG_PLACEHOLDER;
  if (src === cgCurrent) return;
  const token = ++cgToken;
  cgFinish();
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (cgCurrent === null || reduce) {
    cgCurrent = src;
    cgApply(src);
    return;
  }
  cgCurrent = src;
  const probe = new Image();
  probe.onload = () => {
    if (token === cgToken) cgFade(src);
  };
  probe.onerror = () => {
    if (token === cgToken) cgApply(src);
  };
  probe.src = src;
}

function applyBuddy() {
  const card = currentCard();
  const name = StudyCard.displayName(card);
  document.getElementById("buddy-name").textContent = name;
  const sub = document.getElementById("buddy-sub");
  if (card && card.name) {
    sub.textContent = card.userName ? "陪伴 " + card.userName + " 学习" : "你的学习搭档";
    document.title = card.name + " · AI 学习搭档";
  } else {
    sub.textContent = "还没有角色卡，现在是中立的学习搭档";
    document.title = "AI 学习搭档";
  }
  const src = StudyCard.avatarSrc(card);
  // 聊天头像和全身立绘分开。她选过的头像优先；还没选时用角色卡里现有的那张。
  const avatar = window.KandifuScene ? KandifuScene.chatAvatarSrc(card) : src;
  document.getElementById("avatar").src = avatar;
  document.querySelectorAll(".avatar-sm").forEach((img) => {
    img.src = avatar;
  });
  // 有动作库时只换人物层，椅子和背景不动。没有库时仍用角色卡那一张。
  if (window.KandifuScene && KandifuScene.active()) {
    const figure = window.KandifuFocus ? window.KandifuFocus.portrait(KandifuScene.currentFigureUrl()) : KandifuScene.currentFigureUrl();
    KandifuScene.showFigure(figure);
    return;
  }
  // 学习专注中、又放了专注立绘时，换成那张；没放就还是平时这张。头像不跟着换。
  setCg(window.KandifuFocus ? window.KandifuFocus.portrait(src) : src);
}

function rewriteTodayGreeting() {
  const today = todayStr();
  if (state.lastGreetingDate !== today) {
    ensureGreeting();
    return;
  }
  const message = [...state.messages].reverse().find((item) => item.kind === "greeting");
  if (message) message.content = pickGreeting(new Date().getHours());
  persist();
  renderChat();
  applyBuddy();
}

function fillCardForm() {
  const card = currentCard();
  const field = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.value = value || "";
  };
  field("card-name", card && card.name);
  field("card-user", card && card.userName);
  field("card-age", card && card.age);
  field("card-appearance", card && card.appearance);
  field("card-personality", card && card.personality);
  field("card-style", card && card.speakingStyle);
  field("card-examples", StudyCard.examplesToText(card));
  field("card-nick-daily", card && card.nicknames.daily);
  field("card-nick-caring", card && card.nicknames.caring);
  field("card-nick-teasing", card && card.nicknames.teasing);
  field("card-nick-comfort", card && card.nicknames.comforting);
  field("card-support", card && card.emotionalSupport);
  field("card-study", card && card.studyBuddy);
  document.getElementById("card-preview").src = StudyCard.avatarSrc(card);
}

function readCardForm(avatar) {
  return {
    version: 1,
    name: document.getElementById("card-name").value,
    userName: document.getElementById("card-user").value,
    age: document.getElementById("card-age").value,
    appearance: document.getElementById("card-appearance").value,
    personality: document.getElementById("card-personality").value,
    speakingStyle: document.getElementById("card-style").value,
    examples: StudyCard.textToExamples(document.getElementById("card-examples").value),
    nicknames: {
      daily: document.getElementById("card-nick-daily").value,
      caring: document.getElementById("card-nick-caring").value,
      teasing: document.getElementById("card-nick-teasing").value,
      comforting: document.getElementById("card-nick-comfort").value,
    },
    emotionalSupport: document.getElementById("card-support").value,
    studyBuddy: document.getElementById("card-study").value,
    avatar: avatar || "",
  };
}

function readProvider() {
  const picked = document.querySelector('input[name="provider"]:checked');
  return picked && picked.value === "gemini" ? "gemini" : "grok";
}

// ---------- 手机：对话框透明度（聊天卡片玻璃底色的不透明度，0.2–1） ----------
function applyCardAlpha() {
  const a = Number.isFinite(state.settings.cardAlpha) ? state.settings.cardAlpha : 0.6;
  document.documentElement.style.setProperty("--card-alpha", String(a));
  // 对话框那层奶油色真正用的不透明度：滑块 60% → 0.45（立绘明显透出来），100% → 1（完全不透明），20% → 0.15
  const eff = a >= 0.6 ? 0.45 + ((a - 0.6) * 0.55) / 0.4 : a * 0.75;
  document.documentElement.style.setProperty("--card-alpha-eff", String(Math.round(Math.min(1, eff) * 1000) / 1000));
}

// ---------- 手机：底栏样式（solid 不透明 / glass 毛玻璃） ----------
function applyNavStyle() {
  const app = document.querySelector(".app");
  app.dataset.nav = state.settings.navStyle === "glass" ? "glass" : "solid";
}

function fillNavStyle() {
  const current = state.settings.navStyle === "glass" ? "glass" : "solid";
  document.querySelectorAll('input[name="nav-style"]').forEach((radio) => {
    radio.checked = radio.value === current;
  });
}

function fillCardAlpha() {
  const percent = Math.round((Number.isFinite(state.settings.cardAlpha) ? state.settings.cardAlpha : 0.6) * 100);
  const slider = document.getElementById("card-alpha");
  if (slider) slider.value = String(percent);
  const out = document.getElementById("card-alpha-val");
  if (out) out.textContent = percent + "%";
}

function fillSettings() {
  const configUrl = (window.STUDY_CONFIG && window.STUDY_CONFIG.workerUrl) || "";
  document.getElementById("config-url").textContent = configUrl || "（还没写）";
  document.getElementById("worker-url").value = state.settings.workerUrl || "";
  document.getElementById("access-code").value = accessCode();
  document.getElementById("mock-mode").checked = Boolean(state.settings.mockMode);
  fillProvider();
  fillCardAlpha();
  fillNavStyle();
  fillCardForm();
  renderCloudPanel();
}

// 设置里「聊天用哪个模型」：选中的那个打勾，下面的小字说明后端有没有对应的钥匙。
let lastHealth = null;
function fillProvider() {
  const current = state.settings.provider === "gemini" ? "gemini" : "grok";
  document.querySelectorAll('input[name="provider"]').forEach((radio) => {
    radio.checked = radio.value === current;
  });
  const note = document.getElementById("provider-note");
  if (!note) return;
  const providers = lastHealth && lastHealth.providers;
  if (current === "gemini" && providers && !providers.gemini) {
    note.textContent = "后端还没放 Gemini 的钥匙，现在选 Gemini 会提示用不了。先选回 Grok，或者等钥匙放好。";
  } else if (current === "gemini") {
    note.textContent = "现在用 Gemini 聊天。人设、记忆、看图和叫小助手做事都和 Grok 一样。";
  } else {
    note.textContent = "现在用 Grok 聊天。想试试 Gemini，点右边的。";
  }
}

async function refreshStatus() {
  if (state.settings.mockMode) {
    setStatus("演示模式");
    return;
  }
  const base = workerBase();
  if (!base) {
    setStatus("没有地址");
    return;
  }
  try {
    const health = await StudyApi.health(base);
    lastHealth = health;
    const model = document.getElementById("model-line");
    const names = health.models || {};
    model.textContent = names.grok || health.model
      ? "后端模型：Grok " + (names.grok || health.model) + (names.gemini ? "；Gemini " + names.gemini + (health.providers && !health.providers.gemini ? "（还没放钥匙）" : "") : "")
      : "";
    fillProvider();
    // 选中的那个模型有没有钥匙：没有就别说「已连上」。老后端没有 providers 字段，照旧看 mock。
    const picked = state.settings.provider === "gemini" ? "gemini" : "grok";
    const usable = health.providers ? Boolean(health.providers[picked]) : !health.mock;
    if (health.locked && !accessCode()) setStatus("要口令");
    else if (usable) setStatus("已连上");
    else setStatus(picked === "gemini" ? "Gemini 没钥匙" : "演示模式");
  } catch {
    setStatus("没连上");
  }
}

function addCheckin(summary) {
  state.checkins.push({
    id: crypto.randomUUID(),
    date: todayStr(),
    summary,
    createdAt: Date.now(),
  });
  persist();
  renderCheckins();
}

function exportData() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `study-buddy-backup-${todayStr()}.json`;
  link.click();
  URL.revokeObjectURL(link.href);
  toast("备份已下载");
}

const MIND_HORMONE = [
  ["dopamine", "多巴胺（期待/开心）"],
  ["oxytocin", "催产素（亲近/依恋）"],
  ["cortisol", "皮质醇（压力/不安）"],
  ["serotonin", "血清素（平稳）"],
  ["melatonin", "褪黑素（困）"],
  ["desire", "情欲"],
];
const MIND_COLOUR = {
  joy: "暖",
  close: "亲近",
  unease: "不安",
  calm: "平稳",
  sleepy: "困",
  desire: "情欲",
  sweet: "甜",
  anger: "怒",
  sad: "难过",
};
const MIND_KIND = { ordinary: "普通", core: "核心", promise: "约定" };

function mindNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(1) : "—";
}

async function loadMindPanel() {
  const status = document.getElementById("mind-status");
  const hormones = document.getElementById("mind-hormones");
  const impression = document.getElementById("mind-impression");
  const list = document.getElementById("mind-list");
  const saves = document.getElementById("mind-saves");
  const base = workerBase();
  if (!base) {
    status.textContent = "还没有后端地址。";
    hormones.textContent = "";
    impression.textContent = "";
    list.innerHTML = "";
    saves.innerHTML = "";
    return;
  }
  status.textContent = "正在读…";
  try {
    const data = await StudyApi.mindState(base, accessCode());
    const dream = data.dream || {};
    const dreamLine = dream.note || (dream.status === "skipped" ? "昨晚没有做梦。" : "");
    status.textContent = dreamLine;
    hormones.innerHTML = MIND_HORMONE.map(([key, label]) => {
      const value = data.hormones ? data.hormones[key] : null;
      return `<p>${escapeHtml(label)} ${escapeHtml(mindNumber(value))}</p>`;
    }).join("");
    impression.textContent = data.impression ? "对他的印象：" + data.impression : "对他还没有单独的印象。";
    const balls = Array.isArray(data.memories) ? data.memories : [];
    if (!balls.length) {
      list.innerHTML = '<p class="empty">还没有记忆球。</p>';
    } else {
      list.innerHTML = balls
        .map((ball) => {
          const colours = (ball.colours || []).map((colour) => MIND_COLOUR[colour] || colour).join("、");
          const kind = MIND_KIND[ball.kind] || "普通";
          const faded = ball.faded ? "细节已淡" : "细节还在";
          return `<article class="mind-ball">
            <p><strong>${escapeHtml(ball.gist || "")}</strong> · ${escapeHtml(kind)} · 感触 ${escapeHtml(mindNumber(ball.intensity))} · ${escapeHtml(faded)}</p>
            <p>感受：${escapeHtml(ball.feeling || "")}</p>
            <p>颜色：${escapeHtml(colours || "—")} · 想起 ${escapeHtml(String(ball.recallCount || 0))} 次${ball.firstTime ? " · 第一次" : ""}</p>
            <p>细节：${escapeHtml(ball.details || "")}</p>
          </article>`;
        })
        .join("");
    }
    const days = Array.isArray(data.saves) ? data.saves : [];
    if (!days.length) {
      saves.innerHTML = '<p class="empty">还没有存档。</p>';
    } else {
      saves.innerHTML = days
        .map(
          (date) => `<div class="mind-save row">
            <p>${escapeHtml(date)}</p>
            <button class="btn ghost" type="button" data-restore="${escapeHtml(date)}">恢复这一天</button>
          </div>`,
        )
        .join("");
    }
  } catch (err) {
    status.textContent = err && err.message ? err.message : "没有读到记忆球。";
    hormones.textContent = "";
    impression.textContent = "";
    list.innerHTML = "";
    saves.innerHTML = "";
  }
}

function bindMind() {
  const title = document.getElementById("settings-title");
  const panel = document.getElementById("mind-panel");
  if (!title || !panel) return;
  let taps = 0;
  let timer = 0;
  title.addEventListener("click", () => {
    taps += 1;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      taps = 0;
    }, 700);
    if (taps < 3) return;
    taps = 0;
    panel.hidden = !panel.hidden;
    if (!panel.hidden) {
      panel.scrollIntoView({ block: "start" });
      loadMindPanel();
    }
  });
  document.getElementById("mind-saves").addEventListener("click", async (event) => {
    const button = event.target.closest("[data-restore]");
    if (!button) return;
    const date = button.dataset.restore;
    if (!window.confirm("恢复 " + date + " 的存档？心情、对你的印象和记忆球会回到那一天。角色卡不动。")) return;
    try {
      await StudyApi.mindRestore(workerBase(), accessCode(), date);
      toast("已恢复 " + date);
      loadMindPanel();
    } catch (err) {
      toast(err && err.message ? err.message : "没有恢复");
    }
  });
}

function bind() {
  document.getElementById("nav").addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    editing = null;
    showPage(button.dataset.page);
  });

  document.getElementById("composer").addEventListener("submit", (event) => {
    event.preventDefault();
    const draft = document.getElementById("draft");
    const text = draft.value;
    // 正在回复时 sendUserText 会直接放弃，这时别把待发的图取走。
    const image = !sending && KandifuImage.has() ? KandifuImage.take() : null;
    draft.value = "";
    draft.style.height = "auto";
    sendUserText(text, "chat", image);
  });

  const draft = document.getElementById("draft");
  draft.addEventListener("keydown", (event) => {
    // 中文输入法选词时也会按回车。isComposing 为真时不要发送。
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      document.getElementById("composer").requestSubmit();
    }
  });
  draft.addEventListener("input", () => {
    draft.style.height = "auto";
    draft.style.height = Math.min(draft.scrollHeight, 120) + "px";
  });

  document.querySelector(".seg").addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (button) showStudy(button.dataset.study);
  });

  document.getElementById("gear").addEventListener("click", () => {
    editing = null;
    showPage(currentPage === "settings" ? "chat" : "settings");
  });
  document.getElementById("journal").addEventListener("click", () => {
    editing = null;
    if (isDesktop() && currentPage === "records") showPage("chat");
    else showRecords(currentRecords);
  });
  document.getElementById("open-memory").addEventListener("click", () => {
    editing = null;
    showRecords("memory");
  });
  document.getElementById("open-notes").addEventListener("click", () => {
    editing = null;
    showRecords("notes");
  });
  document.getElementById("records-tabs").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-records]");
    if (!button) return;
    editing = null;
    showRecords(button.dataset.records);
  });
  document.getElementById("settings-close").addEventListener("click", () => showPage("chat"));
  bindMind();
  document.getElementById("records-close").addEventListener("click", () => showPage("chat"));
  window.addEventListener("resize", fitAppHeight);
  window.addEventListener("orientationchange", fitAppHeight);
  window.addEventListener("pageshow", fitAppHeight);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) fitAppHeight();
  });
  bindDock();
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", updateKeyboard);
    window.visualViewport.addEventListener("scroll", updateKeyboard);
  }
  document.getElementById("draft").addEventListener("focus", () => {
    setTimeout(() => scrollMessages(true), 300);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && isDesktop() && (currentPage === "settings" || currentPage === "records")) {
      showPage("chat");
    }
  });
  // 拖动窗口宽度跨过 900px 时，重新摆一次页面。
  desktopQuery.addEventListener("change", () => {
    setCardHidden(false, { instant: true });
    fitAppHeight();
    updateKeyboard();
    if (!isDesktop() && currentPage === "records") {
      const tab = currentRecords;
      restoreRecordNodes();
      if (tab === "notes") {
        showPage("study");
        showStudy("notes");
      } else {
        showPage("memory");
      }
      return;
    }
    if (isDesktop() && currentPage === "memory") {
      showRecords("memory");
      return;
    }
    if (isDesktop() && currentPage === "study" && studyTab === "notes") {
      showRecords("notes");
      return;
    }
    showPage(currentPage);
  });

  document.getElementById("checkin-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const input = document.getElementById("checkin-text");
    const summary = input.value.trim();
    if (!summary) return;
    addCheckin(summary);
    input.value = "";
    toast("打卡记下了");
  });

  document.getElementById("checkin-tell").addEventListener("click", () => {
    const input = document.getElementById("checkin-text");
    const summary = input.value.trim();
    if (!summary) return;
    addCheckin(summary);
    input.value = "";
    showPage("chat");
    sendUserText("我来打卡：" + summary, "chat");
  });

  document.getElementById("checkin-list").addEventListener("click", (event) => {
    const button = event.target.closest("[data-action='delete-checkin']");
    if (!button) return;
    const id = button.closest("[data-id]").dataset.id;
    state.checkins = state.checkins.filter((item) => item.id !== id);
    persist();
    renderCheckins();
  });

  document.getElementById("note-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const title = document.getElementById("note-title").value;
    const body = document.getElementById("note-body").value;
    const source = safeUrl(document.getElementById("note-source").value.trim());
    saveNote(title, body, source ? [source] : []);
    event.target.reset();
    persist();
    renderNotes();
  });

  document.getElementById("note-list").addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    const card = button.closest("[data-id]");
    const id = card && card.dataset.id;
    if (button.dataset.action === "edit-note") {
      editing = { kind: "note", id };
      renderNotes();
    } else if (button.dataset.action === "cancel-edit") {
      editing = null;
      renderNotes();
    } else if (button.dataset.action === "save-note") {
      const note = state.notes.find((item) => item.id === id);
      if (note) {
        note.title = card.querySelector("[data-field='title']").value.trim() || note.title;
        note.body = card.querySelector("[data-field='body']").value.trim();
        note.updatedAt = Date.now();
        persist();
      }
      editing = null;
      renderNotes();
    } else if (button.dataset.action === "delete-note") {
      state.notes = state.notes.filter((item) => item.id !== id);
      persist();
      renderNotes();
    }
  });

  document.getElementById("quiz").addEventListener("click", () => {
    if (!state.notes.length) {
      toast("还没有笔记。先聊一个知识点。");
      showStudy("notes");
      return;
    }
    showPage("chat");
    sendUserText("请根据我最近的笔记考我。一次只出一道小题，等我回答再出下一题。现在出第一题。", "quiz");
  });

  document.getElementById("memory-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const input = document.getElementById("memory-text");
    if (remember(input.value)) {
      persist();
      renderMemory();
      toast("记住了");
    } else {
      toast("这句话已经在了，或是空的");
    }
    input.value = "";
  });

  document.getElementById("memory-list").addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    const card = button.closest("[data-id]");
    const id = card && card.dataset.id;
    if (button.dataset.action === "edit-memory") {
      editing = { kind: "memory", id };
      renderMemory();
    } else if (button.dataset.action === "cancel-edit") {
      editing = null;
      renderMemory();
    } else if (button.dataset.action === "save-memory") {
      const memory = state.memories.find((item) => item.id === id);
      const text = card.querySelector("[data-field='text']").value.trim();
      if (memory && text) {
        memory.text = text;
        memory.updatedAt = Date.now();
        persist();
      }
      editing = null;
      renderMemory();
    } else if (button.dataset.action === "delete-memory") {
      state.memories = state.memories.filter((item) => item.id !== id);
      persist();
      renderMemory();
    }
  });

  document.getElementById("card-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const existing = currentCard();
    const avatar = pendingAvatar !== null ? pendingAvatar : (existing && existing.avatar) || "";
    try {
      StudyCard.save(readCardForm(avatar));
      pendingAvatar = null;
      rewriteTodayGreeting();
      fillCardForm();
      toast("角色卡已保存在这台浏览器");
      syncPersonaQuietly(true);
      syncCardToCloud();
    } catch (err) {
      toast(err.message || "没保存成");
    }
  });

  document.getElementById("card-file").addEventListener("change", async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = "";
    if (!file) return;
    try {
      pendingAvatar = await prepareAvatar(file);
      document.getElementById("card-preview").src = pendingAvatar;
    } catch (err) {
      toast(err.message || "这张图片读不了");
    }
  });

  document.getElementById("card-export").addEventListener("click", () => {
    const card = currentCard();
    if (!card) {
      toast("还没有角色卡");
      return;
    }
    const blob = new Blob([JSON.stringify(card, null, 2)], { type: "application/json" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "character.card.json";
    link.click();
    URL.revokeObjectURL(link.href);
    toast("角色卡已下载");
  });

  document.getElementById("card-import").addEventListener("change", async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = "";
    if (!file) return;
    try {
      const card = StudyCard.normalize(JSON.parse(await file.text()));
      if (!card) throw new Error("这个文件不像角色卡");
      StudyCard.save(card);
      pendingAvatar = null;
      rewriteTodayGreeting();
      fillCardForm();
      toast("角色卡已导入");
      syncPersonaQuietly(true);
      syncCardToCloud();
    } catch (err) {
      toast(err.message || "这个角色卡读不了");
    }
  });

  document.getElementById("card-remove").addEventListener("click", () => {
    if (!currentCard()) {
      toast("现在本来就没有角色卡");
      return;
    }
    const ok = confirm("删掉这台浏览器里的角色卡。填了访问口令的话，私有存储里的那一份也会删掉。聊天、专注记录和笔记还在。确定吗？");
    if (!ok) return;
    StudyCard.remove();
    pendingAvatar = null;
    rewriteTodayGreeting();
    fillCardForm();
    toast("角色卡已移除");
    setCardSyncNote("");
    // 卡没了，云端那份也删掉，她就不会再用旧人设主动发消息。
    KandifuCloud.deletePersona().catch(() => {});
    if (accessCode() && workerBase()) {
      KandifuCloud.removeCard()
        .then(() => setCardSyncNote("云端的角色卡已移除。"))
        .catch(() => {
          setCardSyncNote("云端的角色卡没删掉。");
          toast("云端的角色卡没删掉");
        });
    }
  });

  document.getElementById("settings-form").addEventListener("submit", (event) => {
    event.preventDefault();
    state.settings.workerUrl = document.getElementById("worker-url").value.trim();
    saveAccessCode(document.getElementById("access-code").value.trim());
    state.settings.mockMode = document.getElementById("mock-mode").checked;
    state.settings.provider = readProvider();
    persist();
    toast("设置已保存");
    refreshStatus();
    pullSharedCard();
  });

  // 对话框透明度：拖的时候实时变，松手存起来。
  const alphaSlider = document.getElementById("card-alpha");
  alphaSlider.addEventListener("input", () => {
    state.settings.cardAlpha = Math.min(1, Math.max(0.2, Number(alphaSlider.value) / 100));
    applyCardAlpha();
    fillCardAlpha();
  });
  alphaSlider.addEventListener("change", persist);

  // 底栏样式：点一下就生效，马上存起来。
  document.querySelectorAll('input[name="nav-style"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      state.settings.navStyle = radio.value === "glass" ? "glass" : "solid";
      applyNavStyle();
      persist();
    });
  });

  // 显示排查信息（主屏幕 App 里没法加 ?diag=1，所以放在设置里）。
  const diagBox = document.getElementById("diag-on");
  diagBox.checked = diagWanted();
  diagBox.addEventListener("change", () => setDiag(diagBox.checked));

  // 换模型不用再点「保存设置」：点一下就生效，下一句话就用新的。
  document.querySelectorAll('input[name="provider"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      state.settings.provider = readProvider();
      persist();
      fillProvider();
      refreshStatus();
      toast(state.settings.provider === "gemini" ? "已换成 Gemini" : "已换成 Grok");
    });
  });

  document.getElementById("reset-url").addEventListener("click", () => {
    state.settings.workerUrl = "";
    persist();
    fillSettings();
    refreshStatus();
    toast("已改回文件里的地址");
  });

  document.getElementById("export-data").addEventListener("click", exportData);

  document.getElementById("import-data").addEventListener("change", async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = "";
    if (!file) return;
    try {
      state = StudyStore.normalize(JSON.parse(await file.text()));
      persist();
      editing = null;
      // 备份里的专注记录：和云端那份合并（改得晚的算），不会把云端更新的记录盖掉。
      if (window.KandifuFocus) {
        window.KandifuFocus.sync();
      }
      renderAll();
      toast("备份已经导入");
      refreshStatus();
    } catch (err) {
      toast(err.message || "这个文件读不了");
    }
  });

  document.getElementById("clear-data").addEventListener("click", () => {
    const ok = confirm("这会删掉这台浏览器里的聊天、记忆、专注记录、打卡和笔记。角色卡和已经导出的文件不受影响。确定吗？");
    if (!ok) return;
    const oldFocus = state.focus;
    state = StudyStore.blank();
    // 专注记录留「已删除」记号并同步到云端，免得下次同步又从云端回来。
    if (oldFocus) {
      state.focus = oldFocus;
      if (window.KandifuFocus) window.KandifuFocus.clear();
    }
    persist();
    ensureGreeting();
    editing = null;
    renderAll();
    refreshStatus();
    toast("已经清空");
  });
}


// ---------------- 第二版：提醒、通知、主动消息 ----------------

function personaPayload() {
  const card = StudyCard.forRequest(currentCard());
  if (!card) return null;
  const ctx = buildContext("chat");
  const messages = state.messages
    .filter((message) => message.kind !== "error" && message.kind !== "reminder-set" && message.kind !== "agent" && !message.pending && message.content.trim())
    .slice(-12)
    .map((message) => ({ role: message.role, content: message.content }));
  return { card, memories: ctx.memories, notes: ctx.notes, messages };
}

// 上传云端人设。loud 为 true 时成功/失败都提示一声。
async function syncPersonaQuietly(loud) {
  if (!KandifuCloud.cloudOn() || !workerBase()) return;
  const payload = personaPayload();
  if (!payload) return;
  try {
    await KandifuCloud.syncPersona(payload);
    if (loud) toast("人设已同步到云端");
  } catch (err) {
    if (loud && err.code !== "no_cloud") toast("人设没同步上：" + err.message);
  }
}

function formatWhen(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const REPEAT_LABEL = { once: "", daily: "（每天）", weekdays: "（工作日）", weekly: "（每周）" };

async function setRemindersFromChat(list) {
  for (const item of list) {
    try {
      const reminder = await KandifuCloud.addReminder(item);
      pushMessage({
        id: crypto.randomUUID(),
        role: "assistant",
        kind: "reminder-set",
        reminderId: reminder.id,
        content: `⏰ 已设提醒：${formatWhen(reminder.due_utc)} ${reminder.text}${REPEAT_LABEL[reminder.repeat] || ""}`,
        createdAt: Date.now(),
        sources: [],
      });
    } catch (err) {
      pushMessage({
        id: crypto.randomUUID(),
        role: "assistant",
        kind: "reminder-set",
        content: `⏰ 提醒没设上（${item.when} ${item.text}）：${err.message}`,
        createdAt: Date.now(),
        sources: [],
      });
    }
  }
  persist();
  renderChat();
  renderReminders();
}

async function undoReminder(messageId) {
  const message = state.messages.find((item) => item.id === messageId);
  if (!message || !message.reminderId) return;
  try {
    await KandifuCloud.removeReminder(message.reminderId);
  } catch (err) {
    if (err.status !== 404) {
      toast("没撤销成：" + err.message);
      return;
    }
  }
  message.undone = true;
  message.content = message.content.replace("⏰ 已设提醒", "⏰ 已撤销提醒");
  persist();
  renderChat();
  renderReminders();
  toast("提醒已撤销");
}

// 收件箱：她在你不在的时候说的话。
function receiveInbox(messages) {
  let added = 0;
  for (const item of messages) {
    const id = "inbox-" + item.id;
    if (state.messages.some((message) => message.id === id)) continue;
    pushMessage({
      id,
      role: "assistant",
      content: item.text,
      createdAt: item.createdAt || Date.now(),
      kind: item.kind === "reminder" ? "reminder" : "proactive",
      sources: [],
    });
    added += 1;
  }
  if (!added) return;
  state.messages.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  persist();
  renderChat();
}

async function renderReminders() {
  const box = document.getElementById("rem-list");
  if (!box) return;
  if (!workerBase()) {
    box.innerHTML = '<p class="empty">还没有后端地址。</p>';
    return;
  }
  try {
    const list = await KandifuCloud.listReminders();
    box.replaceChildren();
    if (!list.length) {
      box.innerHTML = '<p class="empty">还没有提醒。</p>';
      return;
    }
    for (const item of list) {
      const card = document.createElement("article");
      card.className = "card";
      card.dataset.id = item.id;
      card.innerHTML = `
        <p>${escapeHtml(formatWhen(item.due_utc))} ${escapeHtml(item.text)}${escapeHtml(REPEAT_LABEL[item.repeat] || "")}</p>
        <div class="actions"><button type="button" data-action="delete-reminder">删除</button></div>`;
      box.appendChild(card);
    }
  } catch (err) {
    box.innerHTML = `<p class="empty">${escapeHtml(err.code === "no_cloud" ? "后端还没开通提醒功能。" : "读不到提醒：" + err.message)}</p>`;
  }
}

function pushStateText(info) {
  const perm = KandifuCloud.permissionState();
  if (KandifuCloud.isIOS() && !KandifuCloud.isStandalone()) {
    return "现在是在 Safari 标签页里。iPhone 要先「分享 → 添加到主屏幕」，再从主屏幕图标打开，才能开通知。";
  }
  if (perm === "unsupported") return "这个浏览器收不了网页通知。电脑上推荐用 Edge。打开页面时，她的消息照样会出现在聊天里。";
  if (perm === "denied") {
    return KandifuCloud.isIOS()
      ? "通知被关掉了：去 iPhone「设置 → 通知」里找到这个应用，打开「允许通知」。"
      : "通知被浏览器拦住了：点地址栏左边的锁形图标，把「通知」改成允许。";
  }
  if (info && info.device && perm === "granted") return "✅ 这台设备已经开了通知。";
  return "这台设备还没开通知。点「开启通知」，系统弹窗选「允许」。";
}

async function renderCloudPanel() {
  const stateLine = document.getElementById("push-state");
  if (!stateLine) return;
  document.getElementById("cloud-on").checked = KandifuCloud.cloudOn();
  if (!workerBase()) {
    stateLine.textContent = "还没有后端地址。";
    return;
  }
  try {
    const info = await KandifuCloud.status();
    stateLine.textContent = pushStateText(info) + (info.persona ? "" : " 云端还没有人设，主动消息和早安晚安暂时不会发。");
    const p = info.prefs || {};
    document.getElementById("pref-proactive").checked = Boolean(p.proactive_on);
    document.getElementById("pref-idle").value = p.idle_minutes || 60;
    document.getElementById("pref-quiet-start").value = p.quiet_start || "01:00";
    document.getElementById("pref-quiet-end").value = p.quiet_end || "08:00";
    document.getElementById("pref-morning").checked = Boolean(p.morning_on);
    document.getElementById("pref-night").checked = Boolean(p.night_on);
    document.getElementById("pref-night-at").value = p.night_at || "23:30";
  } catch (err) {
    stateLine.textContent =
      err.code === "access_code" ? "先在下面填好访问口令。" : err.code === "no_cloud" ? "后端还没开通这部分功能。" : "没连上后端：" + err.message;
  }
  renderReminders();
}

function bindCloud() {
  const guard = (fn) => async (event) => {
    const button = event && event.currentTarget;
    if (button && button.disabled !== undefined) button.disabled = true;
    try {
      await fn(event);
    } catch (err) {
      toast(err.message || "没成功");
    } finally {
      if (button && button.disabled !== undefined) button.disabled = false;
    }
  };

  // 注意：iPhone 要求在点按钮的这一下直接请求通知权限，所以这里不能先做别的耗时操作。
  document.getElementById("push-enable").addEventListener(
    "click",
    guard(async () => {
      await KandifuCloud.enablePush();
      toast("通知开好了");
      await syncPersonaQuietly(false);
      renderCloudPanel();
    }),
  );
  document.getElementById("push-test").addEventListener(
    "click",
    guard(async () => {
      const res = await KandifuCloud.testPush();
      toast(res.ok ? "已发出，看看有没有弹通知" : "推送服务没收下（" + res.status + "）");
    }),
  );
  document.getElementById("push-disable").addEventListener(
    "click",
    guard(async () => {
      await KandifuCloud.disablePush();
      toast("这台设备不再收通知");
      renderCloudPanel();
    }),
  );

  document.getElementById("prefs-form").addEventListener(
    "submit",
    guard(async (event) => {
      event.preventDefault();
      await KandifuCloud.savePrefs({
        proactive_on: document.getElementById("pref-proactive").checked,
        idle_minutes: Number(document.getElementById("pref-idle").value) || 60,
        quiet_start: document.getElementById("pref-quiet-start").value || "01:00",
        quiet_end: document.getElementById("pref-quiet-end").value || "08:00",
        morning_on: document.getElementById("pref-morning").checked,
        night_on: document.getElementById("pref-night").checked,
        night_at: document.getElementById("pref-night-at").value || "23:30",
      });
      toast("设置已保存");
      renderCloudPanel();
    }),
  );

  document.getElementById("cloud-on").addEventListener(
    "change",
    guard(async (event) => {
      const on = event.target.checked;
      if (!on) {
        const ok = confirm("关掉以后会删除云端的人设和最近聊天，她也不会再主动找你、道早安晚安（提醒照常）。确定吗？");
        if (!ok) {
          event.target.checked = true;
          return;
        }
        KandifuCloud.setCloudOn(false);
        await KandifuCloud.deletePersona();
        toast("云端副本已关闭并删除");
      } else {
        KandifuCloud.setCloudOn(true);
        await syncPersonaQuietly(true);
      }
      renderCloudPanel();
    }),
  );
  document.getElementById("cloud-sync").addEventListener(
    "click",
    guard(async () => {
      if (!currentCard()) throw new Error("还没有角色卡，先导入一张。");
      if (!KandifuCloud.cloudOn()) throw new Error("先打开「云端副本」。");
      await KandifuCloud.syncPersona(personaPayload());
      toast("人设已同步到云端");
      renderCloudPanel();
    }),
  );
  document.getElementById("cloud-clear").addEventListener(
    "click",
    guard(async () => {
      const ok = confirm("删除云端的人设、记忆摘要、最近聊天和还没取的主动消息。手机和电脑里的聊天不受影响。确定吗？");
      if (!ok) return;
      await KandifuCloud.deletePersona();
      toast("云端数据已清除");
      renderCloudPanel();
    }),
  );

  document.getElementById("rem-form").addEventListener(
    "submit",
    guard(async (event) => {
      event.preventDefault();
      const when = document.getElementById("rem-when").value.replace("T", " ");
      const text = document.getElementById("rem-text").value.trim();
      const repeat = document.getElementById("rem-repeat").value;
      const reminder = await KandifuCloud.addReminder({ when, text, repeat });
      document.getElementById("rem-text").value = "";
      toast("提醒已添加：" + formatWhen(reminder.due_utc));
      renderReminders();
    }),
  );
  document.getElementById("rem-list").addEventListener(
    "click",
    guard(async (event) => {
      const button = event.target.closest("button[data-action='delete-reminder']");
      if (!button) return;
      const id = button.closest(".card").dataset.id;
      await KandifuCloud.removeReminder(id);
      toast("提醒已删除");
      renderReminders();
    }),
  );
}

async function bootCloud() {
  KandifuCloud.init({ base: workerBase, code: accessCode, onInbox: receiveInbox });
  if (!workerBase() || !accessCode()) return;
  // 每次打开都告诉后端现在的时区。先读私有角色卡，再同步人设，免得用人设盖住别的设备刚改的卡。
  KandifuCloud.savePrefs({}).catch(() => {});
  await pullSharedCard();
  syncPersonaQuietly(false);
}

function setCardSyncNote(text) {
  const el = document.getElementById("card-sync-note");
  if (!el) return;
  el.textContent = text || "";
  el.hidden = !text;
}

// 私有存储里的卡没有头像。同一张卡回来时，留下这台浏览器已经有的头像。
function withLocalAvatar(card) {
  const local = StudyCard.load();
  if (!card || card.avatar || !local || !local.avatar || local.name !== card.name) return card;
  return { ...card, avatar: local.avatar };
}

function applySharedCard(card) {
  if (card) StudyCard.save(withLocalAvatar(card));
  else StudyCard.remove();
  pendingAvatar = null;
  rewriteTodayGreeting();
  fillCardForm();
  applyBuddy();
  renderChat();
}

// 打开页面或刚保存访问口令时，用私有存储里的那张卡。没读到就不动这台浏览器里的卡。
async function pullSharedCard() {
  if (!workerBase() || !accessCode()) return;
  try {
    const data = await KandifuCloud.fetchCard();
    if (!data || typeof data !== "object" || !("card" in data)) return;
    applySharedCard(data.card || null);
  } catch (err) {
    console.warn("角色卡没读到", err && err.message);
  }
}

// 保存或导入之后，把规范化的卡放进私有存储。没填口令就不传。
async function syncCardToCloud() {
  if (!accessCode() || !workerBase()) {
    setCardSyncNote("");
    return;
  }
  const card = StudyCard.forRequest(currentCard());
  if (!card) return;
  try {
    await KandifuCloud.saveCard(card);
    setCardSyncNote("角色卡已同步，其他设备会用同一张。");
  } catch (err) {
    setCardSyncNote("角色卡没同步上，这台浏览器里的还在。");
    toast("角色卡没同步上");
    console.warn("角色卡没同步上", err && err.message);
  }
}

function renderAll() {
  applyCardAlpha();
  applyNavStyle();
  renderChat();
  renderCheckins();
  renderNotes();
  renderMemory();
  fillSettings();
  showStudy(studyTab);
  applyBuddy();
}

function boot() {
  ensureGreeting();
  bind();
  bindCloud();
  bootCloud();
  renderAll();
  const hash = location.hash.replace("#", "");
  // 电脑版设置默认是收起的，所以刷新后总是从聊天开始。
  showPage(isDesktop() ? "chat" : hash || "chat");
  refreshStatus();
  updateKeyboard();
  fitAppHeight();
  showDiag();
}

boot();
