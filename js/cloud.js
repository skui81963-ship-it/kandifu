// 第二版：和后端的「云端」部分打交道——通知、提醒、收件箱、云端人设、主动消息的设置、聊天记录同步。
// 这里同样没有任何钥匙。访问口令只放在请求头里。

const KandifuCloud = (() => {
  const DEVICE_KEY = "kandifu.deviceId";
  const SINCE_KEY = "kandifu.inboxSince";
  const CLOUD_KEY = "kandifu.cloudOn";
  const WEEK = ["日", "一", "二", "三", "四", "五", "六"];

  let opts = { base: () => "", code: () => "", onInbox: () => {} };
  let polling = false;
  let pollTimer = 0;

  function read(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }
  function write(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* 无痕模式存不了，就算了 */
    }
  }

  // 每台设备一个随机编号，用来区分「手机收过没有」「电脑收过没有」。
  function deviceId() {
    let id = read(DEVICE_KEY);
    if (!id) {
      id = "dev-" + crypto.randomUUID();
      write(DEVICE_KEY, id);
    }
    return id;
  }

  // 只取这台设备第一次打开第二版之后的主动消息，免得一下子冒出一大堆旧消息。
  function inboxSince() {
    let since = Number(read(SINCE_KEY));
    if (!since) {
      since = Date.now() - 6 * 3600 * 1000;
      write(SINCE_KEY, String(since));
    }
    return since;
  }

  // 「云端副本」开关，默认开。关掉时不再上传人设，后端也会删掉已有的副本。
  function cloudOn() {
    return read(CLOUD_KEY) !== "0";
  }
  function setCloudOn(on) {
    write(CLOUD_KEY, on ? "1" : "0");
  }

  function timeZone() {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
    } catch {
      return "Asia/Shanghai";
    }
  }

  function pad(n) {
    return String(n).padStart(2, "0");
  }

  // 「2026-12-04 08:00 星期五」——给她算提醒时间用。
  function localNow(date = new Date()) {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())} 星期${WEEK[date.getDay()]}`;
  }

  function platform() {
    const ua = navigator.userAgent || "";
    if (/iPhone|iPad|iPod/.test(ua)) return "ios";
    if (/Edg\//.test(ua)) return "edge";
    if (/Chrome\//.test(ua)) return "chrome";
    if (/Firefox\//.test(ua)) return "firefox";
    if (/Safari\//.test(ua)) return "safari";
    return "other";
  }

  function isIOS() {
    return platform() === "ios";
  }

  // 是不是从主屏幕图标打开的（iPhone 只有这样才能收通知）。
  function isStandalone() {
    return Boolean(
      (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || window.navigator.standalone,
    );
  }

  function pushSupported() {
    return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  }

  async function api(path, { method = "GET", body } = {}) {
    const base = opts.base();
    if (!base) throw new Error("还没有后端地址。");
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const code = opts.code();
    if (code) headers["X-Access-Code"] = code;
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || "后端没回应（" + res.status + "）");
      err.code = data.code || (res.status === 401 ? "access_code" : "");
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // ---------- Service Worker 和通知 ----------
  let swReady = null;
  function registerWorker() {
    if (!("serviceWorker" in navigator)) return null;
    if (!swReady) {
      swReady = navigator.serviceWorker.register("sw.js").catch((err) => {
        console.warn("sw 注册失败", err);
        return null;
      });
      navigator.serviceWorker.addEventListener("message", (event) => {
        if (event.data && event.data.type === "inbox") pollInbox();
      });
    }
    return swReady;
  }

  function keyBytes(base64url) {
    const pad64 = "=".repeat((4 - (base64url.length % 4)) % 4);
    const raw = atob((base64url + pad64).replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }

  // 必须在点按钮的那一下调用（iPhone 的要求）。
  async function enablePush() {
    if (!pushSupported()) {
      if (isIOS() && !isStandalone()) {
        throw new Error("iPhone 要先「添加到主屏幕」，再从主屏幕图标打开，才能开通知。");
      }
      throw new Error("这个浏览器不支持网页通知。电脑上请用 Edge。");
    }
    if (isIOS() && !isStandalone()) {
      throw new Error("请从主屏幕图标打开这个网页再点这里（Safari 标签页里开不了通知）。");
    }
    const publicKey = (window.STUDY_CONFIG && window.STUDY_CONFIG.vapidPublicKey) || "";
    if (!publicKey) throw new Error("网页里还没有推送公钥（js/config.js）。");
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      throw new Error(
        isIOS()
          ? "通知被拒绝了。去 iPhone「设置 → 通知」里找到这个应用，打开「允许通知」后再试。"
          : "通知被拒绝了。点地址栏左边的锁形图标，把「通知」改成允许后再试。",
      );
    }
    const reg = (await registerWorker()) || (await navigator.serviceWorker.ready);
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
    }
    await api("/api/push/subscribe", {
      method: "POST",
      body: { device: deviceId(), platform: platform(), subscription: sub.toJSON() },
    });
    return true;
  }

  async function disablePush() {
    if (pushSupported()) {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg && (await reg.pushManager.getSubscription());
      if (sub) await sub.unsubscribe().catch(() => {});
    }
    await api("/api/push/unsubscribe", { method: "POST", body: { device: deviceId() } });
  }

  async function testPush() {
    return api("/api/push/test", { method: "POST", body: { device: deviceId() } });
  }

  function permissionState() {
    if (!pushSupported()) return "unsupported";
    return Notification.permission; // default / granted / denied
  }

  // ---------- 设置和云端人设 ----------
  async function status() {
    return api("/api/prefs?device=" + encodeURIComponent(deviceId()));
  }

  async function savePrefs(patch) {
    return api("/api/prefs", { method: "PUT", body: { ...patch, tz: timeZone() } });
  }

  async function syncPersona(payload) {
    if (!cloudOn() || !payload || !payload.card) return false;
    await api("/api/persona", { method: "PUT", body: payload });
    return true;
  }

  async function deletePersona() {
    return api("/api/persona", { method: "DELETE" });
  }

  // 角色卡的私有副本。和云端人设分开：这里只存一张规范化后的卡，方便别的设备打开时用同一张。
  function fetchCard() {
    return api("/api/card");
  }

  function saveCard(card) {
    return api("/api/card", { method: "PUT", body: { card } });
  }

  function removeCard() {
    return api("/api/card", { method: "DELETE" });
  }

  // 聊天记录的私有副本。后端合并后再送回整份，避免一边的旧记录盖掉另一边的新记录。
  function syncChatLog(payload) {
    return api("/api/chat/log", { method: "POST", body: payload });
  }

  function fetchChatLog() {
    return api("/api/chat/log");
  }

  // ---------- 提醒 ----------
  async function listReminders() {
    return (await api("/api/reminders")).reminders || [];
  }

  async function addReminder({ when, text, repeat }) {
    return (await api("/api/reminders", { method: "POST", body: { when, text, repeat, tz: timeZone() } })).reminder;
  }

  async function removeReminder(id) {
    return api("/api/reminders/" + encodeURIComponent(id), { method: "DELETE" });
  }

  // ---------- 收件箱 ----------
  async function pollInbox() {
    if (polling || !opts.base()) return;
    polling = true;
    try {
      const data = await api(`/api/inbox?device=${encodeURIComponent(deviceId())}&since=${inboxSince()}`);
      const messages = data.messages || [];
      if (messages.length) {
        opts.onInbox(messages);
        await api("/api/inbox/ack", { method: "POST", body: { device: deviceId(), ids: messages.map((m) => m.id) } });
      }
    } catch (err) {
      // 没开云端、口令不对、断网：安静地跳过，下次再试。
      if (err.code !== "no_cloud") console.warn("收件箱", err.message);
    } finally {
      polling = false;
    }
  }

  function startInbox() {
    pollInbox();
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") pollInbox();
    });
    window.addEventListener("focus", () => pollInbox());
    clearInterval(pollTimer);
    // 页面开着时每 60 秒看一眼，没开通知的电脑也能及时收到。
    pollTimer = setInterval(() => {
      if (document.visibilityState === "visible") pollInbox();
    }, 60000);
  }

  function init(options) {
    opts = { ...opts, ...options };
    registerWorker();
    startInbox();
  }

  return {
    init,
    deviceId,
    cloudOn,
    setCloudOn,
    timeZone,
    localNow,
    isIOS,
    isStandalone,
    pushSupported,
    permissionState,
    enablePush,
    disablePush,
    testPush,
    status,
    savePrefs,
    syncPersona,
    deletePersona,
    fetchCard,
    saveCard,
    removeCard,
    syncChatLog,
    fetchChatLog,
    listReminders,
    addReminder,
    removeReminder,
    pollInbox,
  };
})();
