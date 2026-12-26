// 分层画面：人物、椅子、背景。帘子只在电脑上框在两侧。
// 图不在这个文件里。仓库里没有这些图。
// 本机如果放了 dev-private/manifest.json（这个目录不进 git），测试就读它。
// 否则读后端 /api/studio，手机和电脑共用 R2 里的那一份。
// 不给图起名字。编号对不上，就显示目录里的平时那张。
// 他明确让换一张时，这一轮就算没写编号，也要换成另一张。

(function () {
  const POSE_KEY = "kandifu.poseId.v1";
  const AVATAR_KEY = "kandifu.chatAvatar.v1";
  const INBOX_KEY = "kandifu.inbox.v1";

  let pack = null;
  let poseId = "";
  let pendingInbox = "";
  let spread = 0;
  const inbox = new Map();
  const warmQueue = [];
  let warming = false;

  function $(id) {
    return document.getElementById(id);
  }

  // 和 worker/src/studio.js 的 takeMarkers 是同一套标记。
  function takeMarkers(raw) {
    const poses = [];
    const avatars = [];
    let look = false;
    const text = String(raw || "")
      .replace(/\[\[pose:([A-Za-z0-9_-]{1,40})\]\]/g, (_, id) => {
        poses.push(id);
        return "";
      })
      .replace(/\[\[avatar(?::([A-Za-z0-9_-]{1,40}))?\]\]/g, (_, id) => {
        avatars.push(id || "");
        return "";
      })
      .replace(/\[\[look\]\]/g, () => {
        look = true;
        return "";
      });
    return { text, poses, avatars, look };
  }

  function active() {
    return Boolean(pack && pack.poses.length);
  }

  function readAccessCode() {
    try {
      if (typeof accessCode === "function") {
        const code = accessCode();
        if (code) return code;
      }
    } catch {
      /* app.js 还没到时，改从本机抽屉读 */
    }
    try {
      return localStorage.getItem("studybuddy.accessCode") || "";
    } catch {
      return "";
    }
  }

  function headers() {
    const headers = {};
    const code = readAccessCode();
    if (code) headers["X-Access-Code"] = code;
    return headers;
  }

  function cleanBase(url) {
    const base = String(url || "").trim().replace(/\/$/, "");
    return !base || /[<>]/.test(base) ? "" : base;
  }

  function worker() {
    try {
      if (typeof workerBase === "function") {
        const base = cleanBase(workerBase());
        if (base) return base;
      }
    } catch {
      /* app.js 还没到 */
    }
    try {
      const raw = localStorage.getItem("studybuddy.v1");
      const data = raw ? JSON.parse(raw) : null;
      const override = data && data.settings ? cleanBase(data.settings.workerUrl) : "";
      if (override) return override;
    } catch {
      /* 读不到覆盖地址就用文件里的默认值 */
    }
    try {
      return cleanBase(window.STUDY_CONFIG && window.STUDY_CONFIG.workerUrl);
    } catch {
      return "";
    }
  }

  function isLocalHost() {
    const host = location.hostname || "";
    if (/^(127\.0\.0\.1|localhost|\[::1\])$/.test(host)) return true;
    try {
      return /^(127\.0\.0\.1|localhost|\[::1\])$/.test(new URL(location.href).hostname);
    } catch {
      return false;
    }
  }

  function waitForDocument() {
    if (document.readyState !== "loading") return Promise.resolve();
    return new Promise((resolve) => {
      document.addEventListener("DOMContentLoaded", () => resolve(), { once: true });
    });
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  const objectWait = new Map();
  const FETCH_MS = 60000;
  const DECODE_MS = 20000;

  function boot() {
    return window.KandifuBoot || { begin() {}, step() {}, finish() {} };
  }

  async function fetchWithTimeout(url, opts) {
    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    const timer = setTimeout(() => {
      if (ctrl) ctrl.abort();
    }, FETCH_MS);
    try {
      return await fetch(url, ctrl ? { ...opts, signal: ctrl.signal } : opts);
    } finally {
      clearTimeout(timer);
    }
  }

  function decodeImage(src) {
    return new Promise((resolve) => {
      if (!src) {
        resolve(false);
        return;
      }
      const img = new Image();
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        img.onload = null;
        img.onerror = null;
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), DECODE_MS);
      img.onload = () => finish(true);
      img.onerror = () => finish(false);
      img.src = src;
      if (img.complete && img.naturalWidth) finish(true);
    });
  }

  async function readyUrl(url) {
    const src = await asObjectUrl(url);
    if (!src) return "";
    return (await decodeImage(src)) ? src : "";
  }

  async function asObjectUrl(url) {
    if (!url) return "";
    if (!url.startsWith("/api/")) return url;
    if (objectWait.has(url)) return objectWait.get(url);
    const task = (async () => {
      const base = worker();
      if (!base) return "";
      const res = await fetchWithTimeout(base + url, { headers: headers(), cache: "default" });
      if (!res.ok) return "";
      return URL.createObjectURL(await res.blob());
    })();
    objectWait.set(url, task);
    try {
      const src = await task;
      if (!src) objectWait.delete(url);
      else objectWait.set(url, Promise.resolve(src));
      return src;
    } catch (err) {
      objectWait.delete(url);
      throw err;
    }
  }

  function rememberLocalInbox() {
    try {
      const raw = localStorage.getItem(INBOX_KEY);
      const list = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(list)) return;
      for (const item of list) {
        if (item && typeof item.id === "string" && typeof item.dataUrl === "string" && item.dataUrl.startsWith("data:image/")) {
          inbox.set(item.id, item.dataUrl);
        }
      }
    } catch {
      /* 读不到就当没有 */
    }
  }

  function chosenAvatar() {
    try {
      const value = localStorage.getItem(AVATAR_KEY) || "";
      if (value.startsWith("data:image/")) return value;
    } catch {
      /* 这台浏览器不让读 */
    }
    return "";
  }

  function chatAvatarSrc(card) {
    return chosenAvatar() || (window.StudyCard ? StudyCard.avatarSrc(card) : "assets/placeholder.svg");
  }

  function poseById(id) {
    return pack.poses.find((pose) => pose.id === id) || null;
  }

  function currentFigureUrl() {
    const pose = poseById(poseId) || poseById(pack.fallbackId) || pack.poses[0];
    return pose ? pose.src : "";
  }

  // 定稿是 p0。其余表情画得更小、头顶更低，只在显示时放大并挪到定稿的头部。
  // 不改图片。坐标是 1456×2912 画布上的头顶中心，来自对照图推算。
  const FIGURE_W = 1456;
  const FIGURE_H = 2912;
  const FIGURE_REF = { x: 741.6, y: 10 };
  const FIGURE_FIT = {
    p1: { scale: 1.048, x: 745.1, y: 0 },
    p2: { scale: 1.086, x: 744.1, y: 110 },
    p3: { scale: 1.086, x: 742.6, y: 128 },
    p4: { scale: 1.086, x: 743.6, y: 128 },
    p5: { scale: 1.086, x: 742.6, y: 128 },
    p6: { scale: 1.086, x: 742.6, y: 128 },
    p7: { scale: 1.086, x: 743.6, y: 128 },
    p8: { scale: 1.086, x: 743.1, y: 128 },
  };

  function clearFigureFit(img) {
    if (!img) return;
    img.style.transform = "";
    img.style.transformOrigin = "";
  }

  function figurePoint(ix, iy, box, mobile) {
    if (mobile) {
      const scale = Math.min(box.width / FIGURE_W, box.height / FIGURE_H);
      const drawnW = FIGURE_W * scale;
      const drawnH = FIGURE_H * scale;
      return {
        x: (box.width - drawnW) / 2 + ix * scale,
        y: box.height - drawnH + iy * scale,
      };
    }
    return {
      x: (ix / FIGURE_W) * box.width,
      y: (iy / FIGURE_H) * box.height,
    };
  }

  function applyFigureFit() {
    const img = $("scene-figure");
    const fit = $("scene-fit");
    if (!img || !fit || fit.hidden) return;
    const spec = FIGURE_FIT[poseId];
    // 定稿和库里的平时那张都不加 transform，避免显示被重采样。
    if (!spec || !pack || poseId === "p0" || poseId === pack.fallbackId) {
      clearFigureFit(img);
      return;
    }
    const box = fit.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const mobile = window.matchMedia("(max-width: 899px)").matches;
    const origin = figurePoint(FIGURE_REF.x, FIGURE_REF.y, box, mobile);
    const here = figurePoint(spec.x, spec.y, box, mobile);
    const tx = spec.scale * (origin.x - here.x);
    const ty = spec.scale * (origin.y - here.y);
    img.style.transformOrigin = origin.x + "px " + origin.y + "px";
    img.style.transform = "translate(" + tx + "px, " + ty + "px) scale(" + spec.scale + ")";
  }

  function rememberPose(pose) {
    if (!pose) return;
    const chair = $("scene-chair");
    if (chair) {
      const x = Number(pose.chairX) || 0;
      const y = Number(pose.chairY) || 0;
      chair.style.transform = "translate(" + x + "%, " + y + "%)";
    }
    poseId = pose.id;
    const app = document.querySelector(".app");
    if (app) app.dataset.pose = poseId;
    try {
      localStorage.setItem(POSE_KEY, poseId);
    } catch {
      /* 记不住编号也不影响这一次显示 */
    }
  }

  function showFigure(url) {
    if (!active()) return;
    const img = $("scene-figure");
    if (!img || !url) return;
    const pose = pack.poses.find((item) => item.src === url);
    const resolved = new URL(url, location.href).href;
    if (img.src !== resolved) img.src = url;
    if (pose) rememberPose(pose);
    else {
      const chair = $("scene-chair");
      if (chair) chair.style.transform = "translate(0%, 0%)";
    }
    applyFigureFit();
  }

  function dropPose(pose) {
    if (!pack || !pose) return;
    pack.poses = pack.poses.filter((item) => item !== pose);
    if (!pack.poses.some((item) => item.id === pack.fallbackId)) {
      pack.fallbackId = pack.poses[0] ? pack.poses[0].id : "";
    }
  }

  async function fillPose(pose) {
    if (!pose) return "";
    if (pose.src) return pose.src;
    if (pose.loading) return pose.loading;
    pose.loading = (async () => {
      let src = "";
      try {
        src = await readyUrl(pose.file);
      } catch {
        src = "";
      }
      pose.src = src || "";
      pose.loading = null;
      if (!src) {
        const wasCurrent = poseId === pose.id;
        dropPose(pose);
        if (wasCurrent && pack && pack.poses.length) applyPose(pack.fallbackId);
        return "";
      }
      if (poseId === pose.id) showFigure(src);
      return src;
    })();
    return pose.loading;
  }

  function applyPose(id) {
    if (!active()) return "";
    const pose = poseById(id) || poseById(pack.fallbackId) || pack.poses[0];
    if (!pose) return "";
    if (pose.src) {
      showFigure(pose.src);
      return pose.id;
    }
    // 万一这张还没到，先记下编号，到了再换画面，避免先闪回平时那张。
    rememberPose(pose);
    const queued = warmQueue.indexOf(pose);
    if (queued >= 0) warmQueue.splice(queued, 1);
    warmQueue.unshift(pose);
    fillPose(pose).catch(() => {});
    pumpWarm();
    return pose.id;
  }

  function sampleFloor(url) {
    if (!url) return;
    const probe = new Image();
    probe.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 4;
        canvas.height = 4;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        const slice = Math.max(1, Math.min(4, probe.naturalHeight));
        ctx.drawImage(probe, 0, probe.naturalHeight - slice, probe.naturalWidth, slice, 0, 0, 4, 4);
        const data = ctx.getImageData(0, 3, 4, 1).data;
        let r = 0;
        let g = 0;
        let b = 0;
        for (let i = 0; i < 4; i += 1) {
          r += data[i * 4];
          g += data[i * 4 + 1];
          b += data[i * 4 + 2];
        }
        const color = "rgb(" + Math.round(r / 4) + ", " + Math.round(g / 4) + ", " + Math.round(b / 4) + ")";
        document.documentElement.style.backgroundColor = color;
        document.body.style.backgroundColor = color;
        const meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.content = color;
        const app = document.querySelector(".app");
        if (app) app.style.setProperty("--scene-fill", color);
      } catch {
        /* 跨域图读不了像素时，保持原来的底色 */
      }
    };
    probe.src = url;
  }

  function renderDiary() {
    const pages = pack && Array.isArray(pack.pages) ? pack.pages : [];
    const left = $("diary-left");
    const right = $("diary-right");
    const label = $("diary-page-label");
    if (left) left.textContent = pages[spread * 2] || "";
    if (right) right.textContent = pages[spread * 2 + 1] || "";
    const spreads = Math.max(1, Math.ceil(pages.length / 2) || 1);
    if (label) label.textContent = pages.length ? spread + 1 + " / " + spreads : "";
  }

  async function ensureDiaryOpen() {
    if (!pack) return "";
    if (pack.diaryOpenUrl) return pack.diaryOpenUrl;
    if (!pack.diaryOpenFile) return "";
    pack.diaryOpenUrl = await readyUrl(pack.diaryOpenFile);
    const opened = $("diary-open-img");
    if (opened && pack.diaryOpenUrl) opened.src = pack.diaryOpenUrl;
    return pack.diaryOpenUrl;
  }

  async function openDiary() {
    const url = await ensureDiaryOpen();
    if (!url) return;
    spread = 0;
    renderDiary();
    const reader = $("diary-reader");
    if (!reader) return;
    reader.hidden = false;
  }

  function closeDiary() {
    const reader = $("diary-reader");
    if (reader) reader.hidden = true;
  }

  function turnDiary(dir) {
    const pages = pack && Array.isArray(pack.pages) ? pack.pages : [];
    const spreads = Math.max(1, Math.ceil(pages.length / 2) || 1);
    const next = spread + dir;
    if (next < 0 || next >= spreads) return;
    spread = next;
    const sheet = document.querySelector(".diary-sheet");
    if (sheet) {
      sheet.classList.remove("is-turn");
      void sheet.offsetWidth;
      sheet.classList.add("is-turn");
    }
    renderDiary();
  }

  function bindDiary() {
    const openBtn = $("diary-toggle");
    if (openBtn) openBtn.addEventListener("click", openDiary);
    const closeBtn = $("diary-close");
    const back = $("diary-back");
    if (closeBtn) closeBtn.addEventListener("click", closeDiary);
    if (back) back.addEventListener("click", closeDiary);
    const prev = $("diary-prev");
    const next = $("diary-next");
    if (prev) prev.addEventListener("click", () => turnDiary(-1));
    if (next) next.addEventListener("click", () => turnDiary(1));
    document.addEventListener("keydown", (event) => {
      const reader = $("diary-reader");
      if (!reader || reader.hidden) return;
      if (event.key === "Escape") closeDiary();
      if (event.key === "ArrowRight") turnDiary(1);
      if (event.key === "ArrowLeft") turnDiary(-1);
    });
  }

  function mount() {
    const app = document.querySelector(".app");
    if (!app) return;
    app.classList.add("scene-on");
    app.classList.remove("cg-tall");
    const fit = $("scene-fit");
    if (fit) fit.hidden = false;
    const blur = $("scene-room-blur");
    if (blur && pack.roomUrl) {
      blur.src = pack.roomUrl;
      blur.hidden = false;
    }
    const room = $("scene-room");
    const chair = $("scene-chair");
    const curtains = $("scene-curtains");
    if (room && pack.roomUrl) room.src = pack.roomUrl;
    if (chair && pack.chairUrl) chair.src = pack.chairUrl;
    if (curtains && pack.curtainsUrl) curtains.src = pack.curtainsUrl;
    const book = $("diary-toggle");
    const closed = $("diary-closed-img");
    if (closed && pack.diaryClosedUrl) closed.src = pack.diaryClosedUrl;
    // 画面上先不放出日记本。按钮、翻页层和图片都留着，以后想好放哪再显示。
    if (book) book.hidden = true;
    const opened = $("diary-open-img");
    if (opened && pack.diaryOpenUrl) opened.src = pack.diaryOpenUrl;
    sampleFloor(pack.roomUrl);
    let saved = "";
    try {
      saved = localStorage.getItem(POSE_KEY) || "";
    } catch {
      saved = "";
    }
    applyPose(saved);
    const figure = $("scene-figure");
    if (figure) figure.addEventListener("load", applyFigureFit);
    window.addEventListener("resize", applyFigureFit);
    window.addEventListener("orientationchange", applyFigureFit);
  }

  function savedPoseId() {
    try {
      return localStorage.getItem(POSE_KEY) || "";
    } catch {
      return "";
    }
  }

  function sceneFile(value, localBase) {
    if (!value) return "";
    const text = String(value);
    return text.startsWith("/api/") ? text : localBase + text;
  }

  async function hydrate(raw, localBase) {
    const poses = [];
    for (const item of Array.isArray(raw.poses) ? raw.poses : []) {
      if (!item || typeof item.id !== "string") continue;
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(item.id) || item.id.startsWith("in_")) continue;
      const file = item.file ? localBase + item.file : item.url || "";
      poses.push({
        id: item.id,
        note: typeof item.note === "string" ? item.note.slice(0, 200) : "",
        src: "",
        file,
        chairX: Number(item.chairX) || 0,
        chairY: Number(item.chairY) || 0,
      });
      if (poses.length >= 24) break;
    }
    if (!poses.length) return null;
    let fallbackId = typeof raw.fallbackId === "string" ? raw.fallbackId : "";
    if (!poses.some((pose) => pose.id === fallbackId)) fallbackId = poses[0].id;
    const pages = Array.isArray(raw.pages) ? raw.pages.filter((page) => typeof page === "string").slice(0, 40) : [];
    const roomFile = sceneFile(raw.room, localBase);
    const chairFile = sceneFile(raw.chair, localBase);
    const curtainFile = sceneFile(raw.curtains, localBase);
    const closedFile = sceneFile(raw.diaryClosed, localBase);
    const openFile = sceneFile(raw.diaryOpen, localBase);
    const sceneSlots = [
      { file: roomFile, url: "" },
      { file: chairFile, url: "" },
      { file: curtainFile, url: "" },
      { file: closedFile, url: "" },
      { file: openFile, url: "" },
    ];
    const jobs = [];
    for (const pose of poses) {
      if (pose.file) jobs.push(() => fillPose(pose));
    }
    for (const slot of sceneSlots) {
      if (slot.file) {
        jobs.push(async () => {
          slot.url = await readyUrl(slot.file);
        });
      }
    }
    // 九张表情和房间、椅子、帘子、日记都算进这一次加载。失败也记一笔，避免卡住。
    boot().begin(jobs.length);
    await Promise.all(
      jobs.map((job) =>
        Promise.resolve()
          .then(job)
          .catch(() => {})
          .then(() => {
            boot().step();
          }),
      ),
    );
    const kept = poses.filter((pose) => pose.src);
    if (!kept.length) return null;
    if (!kept.some((pose) => pose.id === fallbackId)) fallbackId = kept[0].id;
    return {
      fallbackId,
      poses: kept,
      pages,
      roomUrl: sceneSlots[0].url,
      chairUrl: sceneSlots[1].url,
      curtainsUrl: sceneSlots[2].url,
      diaryClosedUrl: sceneSlots[3].url,
      diaryOpenUrl: sceneSlots[4].url,
      diaryOpenFile: openFile,
    };
  }

  async function pumpWarm() {
    if (warming) return;
    warming = true;
    while (warmQueue.length) {
      const pose = warmQueue.shift();
      if (pose && !pose.src) await fillPose(pose).catch(() => {});
    }
    warming = false;
    if (warmQueue.length) pumpWarm();
  }

  function warmRest() {
    if (!pack) return;
    for (const pose of pack.poses) {
      if (!pose.src && !warmQueue.includes(pose)) warmQueue.push(pose);
    }
    pumpWarm();
    ensureDiaryOpen().catch(() => {});
  }

  async function loadLocal() {
    // 线上没有这份本地清单。Pages 会把未知路径回成首页 HTML，既浪费下载，也会让后面的请求抢跑。
    if (!isLocalHost()) return null;
    try {
      const res = await fetchWithTimeout("dev-private/manifest.json", { cache: "no-store" });
      if (!res.ok) return null;
      const type = res.headers && typeof res.headers.get === "function" ? res.headers.get("content-type") || "" : "";
      if (type && !/json/i.test(type)) return null;
      return hydrate(await res.json(), "dev-private/");
    } catch {
      return null;
    }
  }

  async function loadWorker() {
    const started = Date.now();
    while (Date.now() - started < 8000) {
      const base = worker();
      if (!base) {
        await sleep(40);
        continue;
      }
      try {
        const res = await fetchWithTimeout(base + "/api/studio", { headers: headers(), cache: "no-store" });
        // 口令还没读到、后面的脚本也还没到时，不要当成加载结束。
        if (res.status === 401 && !readAccessCode() && document.readyState === "loading") {
          await sleep(40);
          continue;
        }
        if (!res.ok) return null;
        return hydrate(await res.json(), "");
      } catch {
        await sleep(80);
      }
    }
    return null;
  }

  function catalogForPrompt() {
    if (!active()) return null;
    const studio = {
      fallbackId: pack.fallbackId,
      currentId: poseId || pack.fallbackId,
      poses: pack.poses.map((pose) => ({ id: pose.id, note: pose.note || "" })),
    };
    if (pendingInbox) studio.inboxId = pendingInbox;
    return studio;
  }

  function saveAvatar(dataUrl) {
    if (!dataUrl || !dataUrl.startsWith("data:image/")) return false;
    try {
      localStorage.setItem(AVATAR_KEY, dataUrl);
    } catch {
      return false;
    }
    return true;
  }

  async function rememberInbox(dataUrl) {
    if (!dataUrl || !dataUrl.startsWith("data:image/")) return "";
    const id = "in_" + Math.random().toString(36).slice(2, 10);
    inbox.set(id, dataUrl);
    pendingInbox = id;
    try {
      const raw = localStorage.getItem(INBOX_KEY);
      const list = raw ? JSON.parse(raw) : [];
      const next = Array.isArray(list) ? list.filter((item) => item && item.id !== id) : [];
      if (dataUrl.length < 180000) next.push({ id, dataUrl });
      while (next.length > 6) next.shift();
      localStorage.setItem(INBOX_KEY, JSON.stringify(next));
    } catch {
      /* 太大就只留在这一次页面里 */
    }
    const base = worker();
    if (base) {
      try {
        const blob = await (await fetch(dataUrl)).blob();
        await fetch(base + "/api/studio/file/inbox/" + id, {
          method: "PUT",
          headers: { ...headers(), "Content-Type": blob.type || "image/jpeg" },
          body: blob,
        });
      } catch {
        /* 后端没开时，头像先留在这台浏览器 */
      }
    }
    return id;
  }

  function adoptAvatar(id, imageDataUrl) {
    if (!id) {
      if (imageDataUrl) saveAvatar(imageDataUrl);
      return;
    }
    if (!id.startsWith("in_")) return;
    if (pack && pack.poses.some((pose) => pose.id === id)) return;
    const stored = inbox.get(id);
    if (stored) saveAvatar(stored);
    const base = worker();
    if (!base) return;
    fetch(base + "/api/studio/avatar", {
      method: "POST",
      headers: { ...headers(), "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    }).catch(() => {});
  }

  async function lookNow() {
    const base = worker();
    if (!base || !active()) return;
    try {
      const res = await fetch(base + "/api/studio/look", {
        method: "POST",
        headers: { ...headers(), "Content-Type": "application/json" },
      });
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !Array.isArray(data.notes)) return;
      for (const item of data.notes) {
        const pose = poseById(item.id);
        if (pose && typeof item.note === "string" && item.note) pose.note = item.note.slice(0, 200);
      }
    } catch {
      /* 没钥匙或没连上时，不编一句备注 */
    }
  }

  // 他明确让换表情，或说表情没变。普通闲聊不算。
  function askedToChangePose(text) {
    const said = String(text || "");
    if (!said) return false;
    if (/换.{0,8}(表情|立绘)/.test(said)) return true;
    if (/(表情|立绘).{0,8}换/.test(said)) return true;
    if (/(表情|立绘).{0,6}(没|没有|未).{0,2}(变|换)/.test(said)) return true;
    if (/(没|没有|未).{0,2}(变|换).{0,6}(表情|立绘)/.test(said)) return true;
    return false;
  }

  function otherPoseId(current) {
    if (!pack || !pack.poses.length) return "";
    if (pack.poses.length === 1) return pack.poses[0].id;
    let index = pack.poses.findIndex((pose) => pose.id === current);
    if (index < 0) index = pack.poses.findIndex((pose) => pose.id === pack.fallbackId);
    if (index < 0) index = 0;
    return pack.poses[(index + 1) % pack.poses.length].id;
  }

  function afterReply({ poses, avatars, look, imageDataUrl, userText }) {
    // 有编号就换那张；没写或对不上，回到平时那张。上一轮的画面不留下来。
    // 他明确让换一张时，没写编号、编号对不上、或仍是现在这张，都换成另一张。
    if (active()) {
      const asked = askedToChangePose(userText);
      const wanted = poses && poses.length ? poses[poses.length - 1] : "";
      const known = wanted && poseById(wanted) ? wanted : "";
      const current = poseId || pack.fallbackId;
      if (asked) {
        if (known && known !== current) applyPose(known);
        else applyPose(otherPoseId(current));
      } else if (poses && poses.length) applyPose(wanted);
      else applyPose(pack.fallbackId);
    }
    if (avatars && avatars.length) {
      adoptAvatar(avatars[avatars.length - 1], imageDataUrl || "");
      if (typeof applyBuddy === "function") applyBuddy();
    }
    pendingInbox = "";
    if (look) lookNow();
  }

  async function init() {
    rememberLocalInbox();
    bindDiary();
    try {
      pack = await loadLocal();
      if (!pack) pack = await loadWorker();
      if (pack) {
        mount();
        if (typeof applyBuddy === "function") applyBuddy();
        warmRest();
      }
    } catch {
      /* 图没齐也要揭开加载层，避免一直停在甜甜圈 */
    } finally {
      // 后面的聊天脚本还没到时，即使图已经下完，也先留着甜甜圈，避免进到一半的页面。
      await waitForDocument();
      if (pack && typeof applyBuddy === "function") applyBuddy();
      boot().finish();
    }
  }

  window.KandifuScene = {
    takeMarkers,
    askedToChangePose,
    active,
    catalogForPrompt,
    chatAvatarSrc,
    currentFigureUrl,
    showFigure,
    applyPose,
    openDiary,
    closeDiary,
    turnDiary,
    rememberInbox,
    afterReply,
  };

  init();
})();
