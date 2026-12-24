// 浏览器自带的小抽屉：localStorage。
// 聊天、记忆、专注记录、打卡、笔记都放在这里。关掉页面还在。
// 换浏览器、换电脑、或清掉网站数据，抽屉就空了，所以设置页可以导出 JSON 备份。

const StudyStore = (() => {
  const KEY = "studybuddy.v1";

  function blank() {
    return {
      version: 1,
      settings: {
        // 空字符串的意思是：用 js/config.js 里的地址。
        workerUrl: "",
        mockMode: false,
        // 聊天用哪个模型：grok（默认）或 gemini。
        provider: "grok",
        // 手机聊天卡片的不透明度：0.2（很透）到 1（不透），默认 0.6。
        cardAlpha: 0.6,
        // 手机底栏样式：solid（不透明，默认）或 glass（毛玻璃）。
        navStyle: "solid",
      },
      memories: [],
      checkins: [],
      notes: [],
      messages: [],
      lastGreetingDate: "",
      // 聊天同步用：删掉的消息留记号，清空时记下时间，免得另一台设备把旧记录送回来。
      chatTombs: [],
      chatClearedAt: 0,
      // 学习专注模式：active 是正在进行的那段；sessions 是记录（时长 + 收获）；awaiting 是刚结束、等他说收获。
      focus: { active: null, sessions: [], awaiting: null },
    };
  }

  function normalizeFocus(value) {
    const f = value && typeof value === "object" ? value : {};
    const active = f.active && typeof f.active === "object" && Number.isFinite(f.active.startedAt) ? f.active : null;
    const sessions = asArray(f.sessions).filter(
      (s) => s && typeof s === "object" && typeof s.id === "string" && Number.isFinite(s.startedAt) && Number.isFinite(s.minutes),
    );
    const awaiting = f.awaiting && typeof f.awaiting === "object" && typeof f.awaiting.sessionId === "string" ? f.awaiting : null;
    // activeAt / awaitingAt：这一项最后一次改动的时间，和云端合并时用（改得晚的算）。
    return {
      active,
      sessions,
      awaiting,
      activeAt: Number.isFinite(f.activeAt) ? f.activeAt : 0,
      awaitingAt: Number.isFinite(f.awaitingAt) ? f.awaitingAt : 0,
    };
  }

  function asArray(value) {
    return Array.isArray(value) ? value : [];
  }

  // 撤回过的用户消息：本机只留「已撤回」记号，原文和缩略图都清掉。
  function wipeRetracted(message) {
    if (!message || typeof message !== "object") return message;
    if (message.role !== "user") {
      if (message.retracted) delete message.retracted;
      return message;
    }
    if (message.retracted !== true) return message;
    message.content = "";
    message.sources = [];
    delete message.thumb;
    delete message.hasImage;
    delete message.sourceLabels;
    return message;
  }

  // 老数据没有这一项，或者被改坏了：回到 0.6；超出范围的夹到 0.2–1。
  function normalizeAlpha(value) {
    const n = Number(value);
    if (value === undefined || value === null || value === "" || !Number.isFinite(n)) return 0.6;
    return Math.min(1, Math.max(0.2, Math.round(n * 100) / 100));
  }

  // 读备份或读抽屉时都走这里，免得缺字段把页面弄崩。
  function normalize(data) {
    if (!data || typeof data !== "object" || data.version !== 1) {
      throw new Error("这不是可导入的备份（需要 version 为 1）。");
    }
    const settings = data.settings && typeof data.settings === "object" ? data.settings : {};
    return {
      version: 1,
      settings: {
        workerUrl: typeof settings.workerUrl === "string" ? settings.workerUrl : "",
        mockMode: Boolean(settings.mockMode),
        provider: settings.provider === "gemini" ? "gemini" : "grok",
        cardAlpha: normalizeAlpha(settings.cardAlpha),
        navStyle: settings.navStyle === "glass" ? "glass" : "solid",
      },
      memories: asArray(data.memories),
      checkins: asArray(data.checkins),
      notes: asArray(data.notes),
      messages: asArray(data.messages).map(wipeRetracted),
      lastGreetingDate: typeof data.lastGreetingDate === "string" ? data.lastGreetingDate : "",
      chatTombs: asArray(data.chatTombs).filter((item) => item && typeof item.id === "string" && Number.isFinite(item.updatedAt)),
      chatClearedAt: Number.isFinite(data.chatClearedAt) ? data.chatClearedAt : 0,
      focus: normalizeFocus(data.focus),
    };
  }

  function load() {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return blank();
      return normalize(JSON.parse(raw));
    } catch (err) {
      // 抽屉里的字坏了，就从空白开始，避免整个页面打不开。
      console.warn("本地数据读不出来，先用空白数据。", err);
      return blank();
    }
  }

  function save(data) {
    if (data && Array.isArray(data.messages)) {
      for (const message of data.messages) {
        if (message && !message.updatedAt) message.updatedAt = message.createdAt || Date.now();
        wipeRetracted(message);
      }
    }
    localStorage.setItem(KEY, JSON.stringify(data));
  }

  return { KEY, blank, normalize, load, save, wipeRetracted };
})();
