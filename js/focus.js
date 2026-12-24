// 学习专注模式。独立一个文件，和 app.js 的接触点：
//   stripTags 认出 [[focus:start]] / [[focus:end]] / [[focus_note:…]]，回复说完后交给 afterReply()；
//   buildContext 带上 context()（在不在专注、专注了几分钟、刚结束等着说收获）；
//   applyBuddy 换立绘时问 portrait()（专注中、又放了专注立绘时用那张）；
//   messageNode 画「开始 / 结束专注」那种小字条时调 noteNode()。
// 学习记录（时长 + 收获）和正在进行的那段专注存在这台浏览器里，也跟着「导出备份」走；
// 另外同步到云端（/api/focus/log，后端用 PERSONA_KEY 加密存进 D1），手机和电脑共用同一份。
// 后端还知道「现在在不在专注」（state 表），用来偶尔加油、专注时不发「1 小时没理她」。
// 这里不写她的任何台词：她说的话都由模型按角色卡来写。

(function () {
  var FOCUS_CG_KEY = "kandifu.focusCg.v1"; // 专注时的立绘，只存在这台浏览器
  var MAX_CG = 900000;
  var AWAIT_MS = 6 * 3600 * 1000; // 结束后 6 小时内、他说的头 3 句里，认「收获」
  var AWAIT_TURNS = 3;
  var justEnded = false; // 按钮结束后，紧接着那一次请求要让她问收获
  var ticker = 0;

  function data() {
    if (!state.focus || typeof state.focus !== "object") state.focus = { active: null, sessions: [], awaiting: null };
    if (!Array.isArray(state.focus.sessions)) state.focus.sessions = [];
    var f = state.focus;
    if (typeof f.activeAt !== "number") f.activeAt = f.active && f.active.startedAt ? f.active.startedAt : 0;
    if (typeof f.awaitingAt !== "number") f.awaitingAt = 0;
    return f;
  }

  function isActive() {
    var f = data();
    return Boolean(f.active && f.active.startedAt);
  }

  function minutesSince(ts) {
    return Math.max(0, Math.round((Date.now() - ts) / 60000));
  }

  function pad(n) {
    return String(n).padStart(2, "0");
  }

  function clockText(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    return (h ? h + ":" + pad(m) : m) + ":" + pad(s % 60);
  }

  function focusCg() {
    try {
      var v = localStorage.getItem(FOCUS_CG_KEY) || "";
      return v.indexOf("data:image/") === 0 ? v : "";
    } catch (e) {
      return "";
    }
  }

  // ---------- 云端同步 ----------
  // 本机改了就记一个时间（updatedAt / activeAt / awaitingAt），同步时和云端按「改得晚的算」合并。
  // 没开「云端副本」、没网、后端还没升级（0006）：安静地只用本机那份。
  var syncTimer = 0;
  var syncing = false;
  var syncAgain = false;

  function cloudAllowed() {
    var base = typeof workerBase === "function" ? workerBase() : "";
    if (!base) return false;
    return !(window.KandifuCloud && KandifuCloud.cloudOn && !KandifuCloud.cloudOn());
  }

  function touch(obj) {
    obj.updatedAt = Date.now();
  }

  // 开始 / 结束时另外告诉后端「现在在不在专注」（后台偶尔加油用）。只报开关，不带记录。
  // 云端副本那条路也会对齐这个状态，但 0006 还没跑、或没开「云端副本」时，靠这一条。
  function tellWorker(active, startedAt) {
    var base = typeof workerBase === "function" ? workerBase() : "";
    if (!base) return;
    var headers = { "Content-Type": "application/json" };
    var code = typeof accessCode === "function" ? accessCode() : "";
    if (code) headers["X-Access-Code"] = code;
    fetch(base + "/api/focus", { method: "POST", headers: headers, body: JSON.stringify({ active: active, startedAt: startedAt }) }).catch(function () {});
  }

  // 老数据（这一版之前记下的）没有 updatedAt：用结束时间。
  function stamp(s) {
    return typeof s.updatedAt === "number" ? s.updatedAt : s.endedAt || s.startedAt || 0;
  }

  function mergeInto(remote) {
    var f = data();
    if (!remote || typeof remote !== "object") return false;
    var changed = false;
    var byId = {};
    f.sessions.forEach(function (s) { byId[s.id] = s; });
    (Array.isArray(remote.sessions) ? remote.sessions : []).forEach(function (r) {
      if (!r || !r.id) return;
      var mine = byId[r.id];
      if (!mine) {
        f.sessions.push(r);
        byId[r.id] = r;
        changed = true;
      } else if (stamp(r) > stamp(mine)) {
        Object.keys(mine).forEach(function (k) { delete mine[k]; });
        Object.keys(r).forEach(function (k) { mine[k] = r[k]; });
        changed = true;
      }
    });
    f.sessions.sort(function (a, b) { return (a.startedAt || 0) - (b.startedAt || 0); });
    var rActiveAt = Number(remote.activeAt) || 0;
    if (rActiveAt > (f.activeAt || 0)) {
      var before = f.active ? f.active.id : "";
      f.active = remote.active || null;
      f.activeAt = rActiveAt;
      changed = true;
      // 别的设备开始的专注：这台也换成专注立绘、显示计时条。
      if ((f.active ? f.active.id : "") !== before) remoteActiveChanged = true;
    }
    var rAwaitingAt = Number(remote.awaitingAt) || 0;
    if (rAwaitingAt > (f.awaitingAt || 0)) {
      f.awaiting = remote.awaiting || null;
      f.awaitingAt = rAwaitingAt;
      changed = true;
    }
    // 正在进行的那段已经在记录里（别的设备结束了它）：不再算进行中。
    if (f.active && f.sessions.some(function (s) { return s.id === f.active.id; })) {
      var ended = f.sessions.find(function (s) { return s.id === f.active.id; });
      f.active = null;
      f.activeAt = Math.max(f.activeAt || 0, stamp(ended));
      remoteActiveChanged = true;
      changed = true;
    }
    return changed;
  }
  var remoteActiveChanged = false;

  function syncNow() {
    if (!cloudAllowed() || syncing) {
      if (syncing) syncAgain = true;
      return Promise.resolve(false);
    }
    syncing = true;
    var f = data();
    var payload = { sessions: f.sessions, active: f.active || null, activeAt: f.activeAt || 0, awaiting: f.awaiting || null, awaitingAt: f.awaitingAt || 0 };
    var headers = { "Content-Type": "application/json" };
    var code = typeof accessCode === "function" ? accessCode() : "";
    if (code) headers["X-Access-Code"] = code;
    return fetch(workerBase() + "/api/focus/log", { method: "POST", headers: headers, body: JSON.stringify(payload) })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (body) {
        if (!body || !body.log) return false;
        remoteActiveChanged = false;
        var changed = mergeInto(body.log);
        if (changed) {
          persist();
          refresh();
        }
        return true;
      })
      .catch(function () { return false; })
      .then(function (ok) {
        syncing = false;
        if (syncAgain) {
          syncAgain = false;
          scheduleSync(300);
        }
        return ok;
      });
  }

  function scheduleSync(delay) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncNow, delay == null ? 800 : delay);
  }

  function note(text) {
    // 小字条：算他这边的一句话（发给模型时她能看到「开始 / 结束了专注」），页面上画成居中的小字。
    pushMessage({ id: crypto.randomUUID(), role: "user", kind: "focus-note", content: text, createdAt: Date.now(), sources: [] });
  }

  function start(via) {
    if (isActive()) return false;
    var f = data();
    var now = Date.now();
    f.active = { id: crypto.randomUUID(), startedAt: now, via: via === "chat" ? "chat" : "button" };
    f.activeAt = now;
    f.awaiting = null;
    f.awaitingAt = now;
    note("（开始学习专注）");
    persist();
    renderChat();
    scheduleSync(0);
    tellWorker(true, f.active.startedAt);
    refresh();
    toast("开始专注");
    return true;
  }

  // 返回这段专注的分钟数；没在专注时返回 null。
  function end(via) {
    if (!isActive()) return null;
    var f = data();
    var startedAt = f.active.startedAt;
    var now = Date.now();
    var minutes = Math.max(0, Math.round((now - startedAt) / 60000));
    // 用开始时给的 id：别的设备才知道「正在进行的那段」就是这条记录。
    var session = { id: f.active.id || crypto.randomUUID(), startedAt: startedAt, endedAt: now, minutes: minutes, takeaway: "", updatedAt: now };
    f.sessions.push(session);
    if (f.sessions.length > 1000) f.sessions = f.sessions.slice(-1000);
    f.active = null;
    f.activeAt = now;
    f.awaiting = { sessionId: session.id, minutes: minutes, until: now + AWAIT_MS, turns: 0 };
    f.awaitingAt = now;
    note("（结束学习专注：" + minutes + " 分钟）");
    persist();
    renderChat();
    scheduleSync(0);
    tellWorker(false);
    refresh();
    if (via === "button") {
      // 按钮结束：请她用自己的口吻问一句「有什么收获」。聊天里结束的，那条回复里已经问过了。
      justEnded = true;
      if (typeof streamReply === "function" && !sending) streamReply({ intent: "focus_end" });
    }
    return minutes;
  }

  function context() {
    var f = data();
    var out = {};
    if (isActive()) {
      out.active = true;
      out.minutes = minutesSince(f.active.startedAt);
    }
    var aw = f.awaiting;
    if (aw && (Date.now() > aw.until || aw.turns >= AWAIT_TURNS)) {
      f.awaiting = null;
      aw = null;
    }
    if (aw) {
      out.ended = { minutes: aw.minutes, justNow: justEnded };
      if (!justEnded) aw.turns += 1;
    }
    justEnded = false;
    return out.active || out.ended ? out : null;
  }

  function setTakeaway(sessionId, text) {
    var f = data();
    var s = f.sessions.find(function (x) { return x.id === sessionId; });
    if (!s) return false;
    s.takeaway = String(text || "").replace(/\s+/g, " ").trim().slice(0, 300);
    s.takeawayAt = Date.now();
    s.updatedAt = s.takeawayAt;
    scheduleSync();
    return true;
  }

  // 回复说完以后：按标记开始 / 结束，记下收获。
  function afterReply(actions) {
    if (!actions || !actions.length) return;
    var f = data();
    actions.forEach(function (a) {
      if (a.kind === "start") start("chat");
      else if (a.kind === "end") end("chat");
      else if (a.kind === "note" && a.text) {
        var target = f.awaiting && f.awaiting.sessionId;
        if (!target && f.sessions.length) {
          // 没在等收获（比如过了很久），就记到最近一段还没写收获的专注上（12 小时内）。
          var last = f.sessions[f.sessions.length - 1];
          if (!last.takeaway && Date.now() - last.endedAt < 12 * 3600 * 1000) target = last.id;
        }
        if (target && setTakeaway(target, a.text)) {
          f.awaiting = null;
          f.awaitingAt = Date.now();
          persist();
          renderList();
          toast("已记下这次的收获");
        }
      }
    });
  }

  // 设置里「清空」：这台浏览器的专注记录都删掉。给每段留「已删除」记号再同步，云端和别的设备也一起删掉，
  // 不会下次同步又回来。正在进行的那段也结束。
  function clearAll() {
    var f = data();
    var now = Date.now();
    f.sessions.forEach(function (s) {
      if (!s.deleted) {
        s.deleted = true;
        s.takeaway = "";
        s.updatedAt = now;
      }
    });
    if (f.active) {
      f.active = null;
      f.activeAt = now;
    }
    if (f.awaiting) {
      f.awaiting = null;
      f.awaitingAt = now;
    }
    scheduleSync(0);
    tellWorker(false);
    refresh();
  }

  function portrait(normal) {
    if (!isActive()) return normal;
    return focusCg() || normal;
  }

  function noteNode(message) {
    var wrap = document.createElement("article");
    wrap.className = "msg focus-note" + (message.retracted === true ? " retracted" : "");
    wrap.dataset.id = message.id;
    wrap.dataset.role = "user";
    var p = document.createElement("p");
    if (message.retracted === true) {
      p.textContent = "已撤回 · " + clock(message.createdAt);
    } else {
      p.textContent = String(message.content || "").replace(/^（|）$/g, "") + " · " + clock(message.createdAt);
    }
    wrap.appendChild(p);
    if (message.retracted !== true) {
      var retract = document.createElement("button");
      retract.type = "button";
      retract.className = "msg-retract";
      retract.textContent = "撤回";
      wrap.appendChild(retract);
    }
    return wrap;
  }

  // ---------- 学习页「专注」 ----------
  function fmtDate(ts) {
    var d = new Date(ts);
    return d.getMonth() + 1 + "月" + d.getDate() + "日 " + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  function renderList() {
    var box = document.getElementById("focus-list");
    if (!box) return;
    var f = data();
    box.replaceChildren();
    var total = document.getElementById("focus-total");
    var weekAgo = Date.now() - 7 * 24 * 3600 * 1000;
    var all = f.sessions.filter(function (s) { return !s.deleted; });
    var week = all.filter(function (s) { return s.endedAt >= weekAgo; });
    var weekMin = week.reduce(function (sum, s) { return sum + (s.minutes || 0); }, 0);
    if (total) total.textContent = all.length ? "最近 7 天专注 " + week.length + " 次，共 " + weekMin + " 分钟。" : "";
    if (!all.length) {
      var empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "还没有专注记录。";
      box.appendChild(empty);
      return;
    }
    all.slice().reverse().forEach(function (s) {
      var card = document.createElement("div");
      card.className = "card focus-item";
      card.dataset.id = s.id;
      var head = document.createElement("div");
      head.className = "focus-item-head";
      head.innerHTML = "<strong>" + escapeHtml(String(s.minutes)) + " 分钟</strong><span>" + escapeHtml(fmtDate(s.startedAt)) + "</span>";
      card.appendChild(head);
      var take = document.createElement("p");
      take.className = "focus-take" + (s.takeaway ? "" : " none");
      take.textContent = s.takeaway ? "收获：" + s.takeaway : "还没写收获";
      card.appendChild(take);
      var actions = document.createElement("div");
      actions.className = "actions";
      var edit = document.createElement("button");
      edit.type = "button";
      edit.dataset.action = "edit-takeaway";
      edit.textContent = s.takeaway ? "改收获" : "写收获";
      var del = document.createElement("button");
      del.type = "button";
      del.dataset.action = "delete-focus";
      del.textContent = "删除";
      actions.append(edit, del);
      card.appendChild(actions);
      box.appendChild(card);
    });
  }

  function editTakeaway(card) {
    var f = data();
    var s = f.sessions.find(function (x) { return x.id === card.dataset.id; });
    if (!s || card.querySelector("form")) return;
    var form = document.createElement("form");
    form.className = "stack focus-edit";
    var input = document.createElement("textarea");
    input.rows = 2;
    input.maxLength = 300;
    input.value = s.takeaway || "";
    input.placeholder = "这次学到了什么";
    input.setAttribute("aria-label", "这次的收获");
    var row = document.createElement("div");
    row.className = "row";
    var save = document.createElement("button");
    save.className = "btn";
    save.type = "submit";
    save.textContent = "保存";
    var cancel = document.createElement("button");
    cancel.className = "btn ghost";
    cancel.type = "button";
    cancel.textContent = "取消";
    cancel.addEventListener("click", renderList);
    row.append(save, cancel);
    form.append(input, row);
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      setTakeaway(s.id, input.value);
      if (f.awaiting && f.awaiting.sessionId === s.id && s.takeaway) f.awaiting = null;
      persist();
      renderList();
    });
    card.appendChild(form);
    input.focus();
  }

  function refresh() {
    var active = isActive();
    var f = data();
    var app = document.querySelector(".app");
    if (app) app.classList.toggle("focusing", active);
    var pill = document.getElementById("focus-pill");
    if (pill) pill.hidden = !active;
    var btn = document.getElementById("focus-toggle");
    if (btn) {
      btn.textContent = active ? "结束专注" : "开始专注";
      btn.classList.toggle("ghost", active);
    }
    var stateText = document.getElementById("focus-state");
    if (stateText) stateText.textContent = active ? "专注中" : "现在没有在专注";
    var big = document.getElementById("focus-clock");
    if (big) big.hidden = !active;
    tick();
    clearInterval(ticker);
    if (active) ticker = setInterval(tick, 1000);
    var prev = document.getElementById("focus-cg-preview");
    var cg = focusCg();
    if (prev) {
      prev.src = cg || "assets/placeholder.svg";
      prev.classList.toggle("is-ph", !cg);
    }
    var clear = document.getElementById("focus-cg-clear");
    if (clear) clear.hidden = !cg;
    if (typeof applyBuddy === "function") applyBuddy();
    renderList();
    return f;
  }

  function tick() {
    if (!isActive()) return;
    var text = clockText(Date.now() - data().active.startedAt);
    var a = document.getElementById("focus-pill-clock");
    if (a) a.textContent = text;
    var b = document.getElementById("focus-clock");
    if (b) b.textContent = text;
  }

  // 专注立绘：缩到最长边 1600px 以内再存，免得把浏览器的抽屉撑爆。
  function loadImage(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        var img = new Image();
        img.onload = function () {
          var scale = Math.min(1, 1600 / Math.max(img.width, img.height));
          var canvas = document.createElement("canvas");
          canvas.width = Math.round(img.width * scale);
          canvas.height = Math.round(img.height * scale);
          canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
          var type = file.type === "image/png" ? "image/png" : "image/jpeg";
          var out = canvas.toDataURL(type, 0.86);
          for (var q = 0.8; out.length > MAX_CG && q >= 0.4; q -= 0.1) out = canvas.toDataURL("image/jpeg", q);
          if (out.length > MAX_CG) reject(new Error("图片太大了，换一张小一点的。"));
          else resolve(out);
        };
        img.onerror = function () { reject(new Error("这张图读不出来。")); };
        img.src = String(reader.result || "");
      };
      reader.onerror = function () { reject(new Error("这张图读不出来。")); };
      reader.readAsDataURL(file);
    });
  }

  function bind() {
    var toggle = document.getElementById("focus-toggle");
    if (toggle) toggle.addEventListener("click", function () {
      if (isActive()) end("button");
      else start("button");
    });
    var pillEnd = document.getElementById("focus-pill-end");
    if (pillEnd) pillEnd.addEventListener("click", function () { end("button"); });
    var list = document.getElementById("focus-list");
    if (list) list.addEventListener("click", function (e) {
      var button = e.target.closest("button[data-action]");
      if (!button) return;
      var card = button.closest(".focus-item");
      if (button.dataset.action === "edit-takeaway") editTakeaway(card);
      else if (button.dataset.action === "delete-focus") {
        if (!confirm("删掉这条专注记录？")) return;
        var f = data();
        // 不直接删掉，留一个「已删除」记号，别的设备同步时才不会又把它带回来。
        var s = f.sessions.find(function (x) { return x.id === card.dataset.id; });
        if (s) {
          s.deleted = true;
          s.takeaway = "";
          touch(s);
        }
        persist();
        renderList();
        scheduleSync();
      }
    });
    var file = document.getElementById("focus-cg-file");
    if (file) file.addEventListener("change", function () {
      var picked = file.files && file.files[0];
      file.value = "";
      if (!picked) return;
      loadImage(picked).then(function (url) {
        try {
          localStorage.setItem(FOCUS_CG_KEY, url);
        } catch (e) {
          toast("浏览器存不下这张图，换一张小一点的。");
          return;
        }
        toast("专注立绘换好了");
        refresh();
      }).catch(function (err) { toast(err.message); });
    });
    var clear = document.getElementById("focus-cg-clear");
    if (clear) clear.addEventListener("click", function () {
      localStorage.removeItem(FOCUS_CG_KEY);
      toast("专注时也用平时那张立绘");
      refresh();
    });
  }

  window.KandifuFocus = {
    start: start,
    end: end,
    context: context,
    afterReply: afterReply,
    portrait: portrait,
    noteNode: noteNode,
    isActive: isActive,
    refresh: refresh,
    renderList: renderList,
    sync: syncNow,
    clear: clearAll,
  };
  bind();
  refresh();
  // 打开页面、回到这个页面时，和云端对一次；页面开着时每 60 秒对一次。
  syncNow();
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") syncNow();
  });
  window.addEventListener("focus", function () { syncNow(); });
  setInterval(function () {
    if (document.visibilityState === "visible") syncNow();
  }, 60000);
  // 页面开着时，那条「开始 / 结束」字条在 focus.js 加载前已经画过一次了，补画成小字条。
  if (state.messages.some(function (m) { return m.kind === "focus-note"; })) renderChat();
})();
