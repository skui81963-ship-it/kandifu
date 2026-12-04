// 朗读：每条回复旁边一个小喇叭，点一下用她的声音念出来。
// 后端的 /api/tts 没开通（503 tts_unconfigured）时，改用浏览器自带的朗读；浏览器也没有就把喇叭藏起来。
// 后端暂停语音（health.ttsDisabled，或 503 {disabled:true}）时，隐藏喇叭和「自动朗读」，不改用浏览器朗读，也不报错。
// 「自动朗读」开关在设置里，默认关，只存在这台浏览器的 localStorage，不进备份。
// 整个文件不改动别的 js：靠观察聊天区（#messages）给回复加按钮，用 app.js 里已有的
// workerBase()、accessCode()、toast()（缺了就用后备写法）。

(function () {
  const AUTO_KEY = "studybuddy.autoSpeak";
  const MAX_CHARS = 400; // 一次最多念这么多字，免得一大段把额度用光
  const CHUNK = 120; // 后端一次最多收 300 字，这里切短一点，第一句出声更快

  let mode = null; // "server" | "browser" | "none"，第一次用到时再问后端
  let modePromise = null;
  let current = null; // { button, stop }
  let unlocked = false;
  const player = new Audio();
  player.preload = "auto";

  // ---- 小工具 --------------------------------------------------------------
  function base() {
    try {
      if (typeof workerBase === "function") return workerBase();
    } catch (e) { /* 忽略 */ }
    return ((window.STUDY_CONFIG && window.STUDY_CONFIG.workerUrl) || "").replace(/\/$/, "");
  }

  function code() {
    try {
      if (typeof accessCode === "function") return accessCode();
    } catch (e) { /* 忽略 */ }
    try {
      return localStorage.getItem("studybuddy.accessCode") || "";
    } catch (e) {
      return "";
    }
  }

  function say(text) {
    if (typeof toast === "function") toast(text);
  }

  function autoOn() {
    try {
      return localStorage.getItem(AUTO_KEY) === "1";
    } catch (e) {
      return false;
    }
  }

  function setAuto(on) {
    try {
      localStorage.setItem(AUTO_KEY, on ? "1" : "0");
    } catch (e) {
      say("这台浏览器不让存设置（可能开了无痕模式）");
    }
  }

  function browserSpeechOk() {
    return typeof window.speechSynthesis !== "undefined" && typeof window.SpeechSynthesisUtterance !== "undefined";
  }

  // 去掉不该念的东西，再切成短句块。
  function plain(text) {
    return String(text || "")
      .replace(/https?:\/\/\S+/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function chunks(text) {
    let rest = plain(text);
    if ([...rest].length > MAX_CHARS) rest = [...rest].slice(0, MAX_CHARS).join("");
    const parts = rest.match(/[^。！？!?；;\n]+[。！？!?；;]*/g) || [];
    const out = [];
    let line = "";
    for (const part of parts) {
      if ([...(line + part)].length > CHUNK && line) {
        out.push(line);
        line = "";
      }
      line += part;
      while ([...line].length > CHUNK) {
        const arr = [...line];
        out.push(arr.slice(0, CHUNK).join(""));
        line = arr.slice(CHUNK).join("");
      }
    }
    if (line.trim()) out.push(line);
    return out.filter((item) => item.trim());
  }

  // ---- 问后端能不能出声 -----------------------------------------------------
  function detectMode() {
    if (mode) return Promise.resolve(mode);
    if (modePromise) return modePromise;
    const url = base();
    const fallback = browserSpeechOk() ? "browser" : "none";
    if (!url) {
      mode = fallback;
      return Promise.resolve(mode);
    }
    modePromise = fetch(url + "/api/health")
      .then((r) => (r.ok ? r.json() : null))
      .then((info) => {
        // 总开关关掉时隐藏朗读，不要退回浏览器自带的声音。
        if (info && info.ttsDisabled === true) {
          mode = "none";
          return mode;
        }
        // 老版后端没有 tts 这个字段，当作没开通。
        mode = info && info.tts === true ? "server" : fallback;
        return mode;
      })
      .catch(() => {
        // 查不到就先当作可用，真正点喇叭时再看结果。
        mode = "server";
        return mode;
      })
      .finally(() => {
        modePromise = null;
        refreshButtons();
      });
    return modePromise;
  }

  // ---- 播放 ----------------------------------------------------------------
  class Unconfigured extends Error {}

  async function fetchAudio(text) {
    const headers = { "Content-Type": "application/json" };
    if (code()) headers["X-Access-Code"] = code();
    const response = await fetch(base() + "/api/tts", {
      method: "POST",
      headers,
      body: JSON.stringify({ text }),
    });
    if (response.ok) {
      const blob = await response.blob();
      if (!blob.size) throw new Error("empty");
      return URL.createObjectURL(blob);
    }
    const body = await response.json().catch(() => ({}));
    if (response.status === 503 && (body.disabled === true || body.code === "tts_disabled")) {
      const err = new Error("tts disabled");
      err.disabled = true;
      err.code = "tts_disabled";
      err.status = 503;
      throw err;
    }
    if (response.status === 503 && body.code === "tts_unconfigured") throw new Unconfigured();
    const err = new Error(body.error || "tts " + response.status);
    err.status = response.status;
    err.code = body.code;
    throw err;
  }

  function playUrl(url, state) {
    return new Promise((resolve, reject) => {
      player.onended = () => resolve();
      player.onerror = () => reject(new Error("play"));
      state.abort = () => resolve();
      player.src = url;
      const p = player.play();
      if (p && p.catch) p.catch(reject);
    });
  }

  function speakBrowser(text, state) {
    return new Promise((resolve) => {
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = "zh-CN";
      utter.onend = resolve;
      utter.onerror = resolve;
      state.abort = () => {
        window.speechSynthesis.cancel();
        resolve();
      };
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(utter);
    });
  }

  function stopCurrent() {
    if (!current) return;
    const cur = current;
    current = null;
    cur.stopped = true;
    try {
      player.pause();
    } catch (e) { /* 忽略 */ }
    if (cur.abort) cur.abort();
    if (browserSpeechOk()) window.speechSynthesis.cancel();
    setState(cur.button, "idle");
  }

  async function speak(text, button) {
    stopCurrent();
    const pieces = chunks(text);
    if (!pieces.length) return;
    const state = { button, stopped: false, abort: null };
    current = state;
    setState(button, "loading");
    try {
      await detectMode();
      let useBrowser = mode !== "server";
      if (mode === "none") {
        setState(button, "idle");
        current = null;
        return;
      }
      // 提前请求下一段，念完一段马上接着念。
      let next = useBrowser ? null : fetchAudio(pieces[0]);
      for (let i = 0; i < pieces.length; i += 1) {
        if (state.stopped) return;
        if (useBrowser) {
          setState(button, "playing");
          await speakBrowser(pieces[i], state);
          continue;
        }
        let url;
        try {
          url = await next;
        } catch (err) {
          if (err && (err.disabled || err.code === "tts_disabled")) throw err;
          if (err instanceof Unconfigured && browserSpeechOk()) {
            mode = "browser";
            useBrowser = true;
            refreshButtons();
            i -= 1;
            continue;
          }
          throw err;
        }
        next = i + 1 < pieces.length ? fetchAudio(pieces[i + 1]) : null;
        if (next) next.catch(() => {}); // 先别让没人接的错误冒泡
        if (state.stopped) {
          URL.revokeObjectURL(url);
          return;
        }
        setState(button, "playing");
        try {
          await playUrl(url, state);
        } finally {
          URL.revokeObjectURL(url);
        }
      }
    } catch (err) {
      if (!state.stopped) report(err);
    } finally {
      if (current === state) {
        current = null;
        setState(button, "idle");
      }
    }
  }

  function report(err) {
    if (err && (err.disabled || err.code === "tts_disabled")) {
      mode = "none";
      refreshButtons();
      return;
    }
    if (err instanceof Unconfigured) {
      mode = "none";
      refreshButtons();
      return;
    }
    if (err && err.name === "NotAllowedError") {
      say("浏览器拦住了自动播放，点一下喇叭试试");
    } else if (err && (err.status === 401 || err.code === "access_code")) {
      say("朗读需要访问口令，到「设置」里填一下");
    } else if (err && err.status === 429) {
      say("朗读太频繁了，等一下再试");
    } else if (err && err.status === 413) {
      say("这句话太长了，念不了");
    } else {
      say("朗读暂时不可用");
    }
  }

  // 手机浏览器要求第一次出声必须在点击里发生：第一次点击页面时先放一小段静音把播放器解锁。
  function unlock() {
    if (unlocked) return;
    unlocked = true;
    try {
      player.src =
        "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";
      const p = player.play();
      if (p && p.catch) p.catch(() => {});
    } catch (e) { /* 忽略 */ }
  }

  // ---- 界面 ----------------------------------------------------------------
  const ICONS = {
    idle: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>',
    loading: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" class="tts-spin"><path d="M12 3a9 9 0 1 0 9 9"/></svg>',
    playing: '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
  };
  const LABELS = { idle: "朗读这条回复", loading: "正在生成语音", playing: "停止朗读" };

  function setState(button, name) {
    if (!button) return;
    button.dataset.state = name;
    button.innerHTML = ICONS[name];
    button.setAttribute("aria-label", LABELS[name]);
    button.title = LABELS[name];
  }

  function addStyle() {
    if (document.getElementById("tts-style")) return;
    const style = document.createElement("style");
    style.id = "tts-style";
    style.textContent = [
      ".tts-btn{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;margin-left:6px;padding:0;vertical-align:middle;border:0;border-radius:50%;background:transparent;color:var(--gold-deep,#9a6b1f);cursor:pointer}",
      ".tts-btn:hover,.tts-btn:focus-visible{background:rgba(154,107,31,.12)}",
      ".tts-btn[data-state=playing]{color:#b3402a}",
      ".bubble.pending + .time .tts-btn{display:none}",
      "body.tts-none .tts-btn{display:none}",
      "body.tts-none .tts-auto-setting{display:none}",
      ".tts-spin{animation:tts-rot 1s linear infinite}",
      "@keyframes tts-rot{to{transform:rotate(360deg)}}",
      "@media (prefers-reduced-motion:reduce){.tts-spin{animation:none}}",
    ].join("");
    document.head.appendChild(style);
  }

  function refreshButtons() {
    document.body.classList.toggle("tts-none", mode === "none");
  }

  function attach(article) {
    if (!article.classList || !article.classList.contains("assistant")) return;
    const time = article.querySelector(".time");
    if (!time || time.querySelector(".tts-btn")) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "tts-btn";
    setState(button, "idle");
    button.addEventListener("click", () => {
      unlock();
      if (button.dataset.state !== "idle") {
        stopCurrent();
        return;
      }
      const bubble = article.querySelector(".bubble");
      speak(bubble ? bubble.innerText || bubble.textContent : "", button);
    });
    time.appendChild(button);
  }

  // 自动朗读：只念「刚刚流式写完」的新回复，不念历史消息、不念开场问候。
  const streaming = new Set(); // 正在打字的消息 id
  function scan(box) {
    for (const article of box.querySelectorAll(".msg.assistant")) {
      attach(article);
      const id = article.dataset.id;
      const pending = Boolean(article.querySelector(".bubble.pending"));
      if (pending) {
        streaming.add(id);
      } else if (streaming.has(id)) {
        streaming.delete(id);
        if (autoOn() && mode !== "none") {
          const button = article.querySelector(".tts-btn");
          const bubble = article.querySelector(".bubble");
          if (button && bubble && bubble.textContent.trim()) {
            speak(bubble.innerText || bubble.textContent, button);
          }
        }
      }
    }
  }

  function addSetting() {
    const form = document.getElementById("settings-form");
    if (!form || document.getElementById("auto-speak")) return;
    const label = document.createElement("label");
    label.className = "checkline tts-auto-setting";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.id = "auto-speak";
    input.checked = autoOn();
    input.addEventListener("change", () => {
      unlock();
      setAuto(input.checked);
    });
    const span = document.createElement("span");
    span.textContent = "自动朗读：新回复写完后自动念出来（默认关）";
    label.append(input, span);
    const mock = document.getElementById("mock-mode");
    const anchor = mock && mock.closest("label");
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(label, anchor.nextSibling);
    else form.insertBefore(label, form.firstChild);
  }

  function init() {
    const box = document.getElementById("messages");
    if (!box) return;
    addStyle();
    addSetting();
    document.addEventListener("pointerdown", unlock, { once: true, capture: true });
    scan(box);
    new MutationObserver(() => scan(box)).observe(box, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    detectMode().then(refreshButtons);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();

  window.StudyTts = { speak, stop: stopCurrent };
})();
