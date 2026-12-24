// 聊天记录的跨设备同步。填了访问口令后，网页把本机记录送到 /api/chat/log，
// 后端合并后再送回来。没口令、没网、或后端还没准备好时，继续只用这台浏览器里的记录。
// 这里不保存口令，也不把聊天内容写进控制台。

const KandifuChatSync = (() => {
  const POLL_MS = 12000;
  let hooks = {
    getState: () => null,
    persistLocal: () => {},
    render: () => {},
    accessCode: () => "",
    workerBase: () => "",
    isBusy: () => false,
    api: null,
  };
  let applying = false;
  let syncing = false;
  let syncAgain = false;
  let timer = 0;
  let pollTimer = 0;

  function allowed() {
    return Boolean(hooks.workerBase() && hooks.accessCode() && hooks.api);
  }

  function stamp(message) {
    return Number(message && (message.updatedAt || message.createdAt)) || 0;
  }

  function payloadFrom(state) {
    const messages = (state.messages || [])
      .filter((message) => message && !message.pending)
      .map((message) => {
        const copy = { ...message };
        if (!copy.updatedAt) copy.updatedAt = copy.createdAt || Date.now();
        if (copy.retracted === true && copy.role === "user") {
          copy.content = "";
          copy.sources = [];
          delete copy.thumb;
          delete copy.hasImage;
          delete copy.sourceLabels;
        }
        return copy;
      });
    return {
      messages,
      tombs: Array.isArray(state.chatTombs) ? state.chatTombs : [],
      clearedAt: Number(state.chatClearedAt) || 0,
      lastGreetingDate: typeof state.lastGreetingDate === "string" ? state.lastGreetingDate : "",
    };
  }

  function keepLocalThumb(remote, localById) {
    if (!remote) return remote;
    if (remote.retracted === true && remote.role === "user") {
      const wiped = { ...remote, content: "", sources: [] };
      delete wiped.thumb;
      delete wiped.hasImage;
      delete wiped.sourceLabels;
      return wiped;
    }
    if (remote.thumb || !remote.hasImage) return remote;
    const local = localById.get(remote.id);
    if (local && local.thumb && local.retracted !== true) return { ...remote, thumb: local.thumb };
    return remote;
  }

  function applyLog(log) {
    const state = hooks.getState();
    if (!state || !log || typeof log !== "object") return false;
    const localById = new Map((state.messages || []).map((message) => [message.id, message]));
    const pending = (state.messages || []).filter((message) => message && message.pending);
    const remote = Array.isArray(log.messages) ? log.messages : [];
    const next = remote.map((message) => keepLocalThumb(message, localById));
    for (const item of pending) {
      if (!next.some((message) => message.id === item.id)) next.push(item);
    }
    next.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const before = JSON.stringify({
      ids: (state.messages || []).map((message) => [message.id, stamp(message), message.content, message.pending, Boolean(message.retracted)]),
      tombs: state.chatTombs || [],
      clearedAt: state.chatClearedAt || 0,
      greet: state.lastGreetingDate || "",
    });
    state.messages = next;
    state.chatTombs = Array.isArray(log.tombs) ? log.tombs : [];
    state.chatClearedAt = Number(log.clearedAt) || 0;
    if (log.lastGreetingDate && (!state.lastGreetingDate || log.lastGreetingDate > state.lastGreetingDate)) {
      state.lastGreetingDate = log.lastGreetingDate;
    }
    const after = JSON.stringify({
      ids: (state.messages || []).map((message) => [message.id, stamp(message), message.content, message.pending, Boolean(message.retracted)]),
      tombs: state.chatTombs || [],
      clearedAt: state.chatClearedAt || 0,
      greet: state.lastGreetingDate || "",
    });
    return before !== after;
  }

  async function syncNow() {
    if (!allowed()) return false;
    if (syncing) {
      syncAgain = true;
      return false;
    }
    if (hooks.isBusy()) {
      schedule(800);
      return false;
    }
    const state = hooks.getState();
    if (!state) return false;
    syncing = true;
    try {
      const data = await hooks.api("/api/chat/log", { method: "POST", body: payloadFrom(state) });
      if (!data || !data.log) return false;
      applying = true;
      const changed = applyLog(data.log);
      hooks.persistLocal();
      applying = false;
      if (changed) hooks.render();
      return true;
    } catch (err) {
      applying = false;
      if (err && err.code !== "no_chat_store" && err.code !== "access_code") {
        console.warn("聊天记录没同步上");
      }
      return false;
    } finally {
      syncing = false;
      if (syncAgain) {
        syncAgain = false;
        schedule(300);
      }
    }
  }

  function schedule(delay) {
    if (applying || !allowed()) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      syncNow();
    }, delay == null ? 600 : delay);
  }

  function markCleared(oldMessages) {
    const state = hooks.getState();
    if (!state) return;
    const now = Date.now();
    const tombs = Array.isArray(state.chatTombs) ? state.chatTombs.slice() : [];
    const seen = new Set(tombs.map((item) => item.id));
    for (const message of oldMessages || []) {
      if (!message || !message.id || seen.has(message.id)) continue;
      tombs.push({ id: message.id, updatedAt: now });
      seen.add(message.id);
    }
    state.chatTombs = tombs;
    state.chatClearedAt = now;
    state.messages = [];
  }

  function startPoll() {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") syncNow();
    });
    window.addEventListener("focus", () => syncNow());
    clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (document.visibilityState === "visible") syncNow();
    }, POLL_MS);
  }

  function init(options) {
    hooks = { ...hooks, ...options };
    startPoll();
  }

  return { init, schedule, syncNow, markCleared, applyLog, payloadFrom, allowed };
})();

window.KandifuChatSync = KandifuChatSync;
