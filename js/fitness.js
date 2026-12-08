// 健身记录面板。独立一个文件：自己长出入口按钮和面板，不依赖页面里的其它布局。
// 数据来自后端 /api/fitness（手表经 iPhone 快捷指令同步上来）。
// 和 app.js 只有两处接触：stripTags 里调 strip()，收到回复后调 logMarkers()。
// 在页面任何地方放一个带 data-open-fitness 的元素，点它就能打开面板。

(function () {
  var cache = null;
  var days = 7;
  var seenMarkers = {}; // 标记原文 → "ok"（后端收下了 / 已记过）或 "fail"（后端明确拒绝）
  var panel = null;
  var opener = null;

  var MARKER = /\[\[workout:([\s\S]*?)\]\]/g;

  function esc(text) {
    return String(text == null ? "" : text).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function base() {
    var url = typeof workerBase === "function" ? workerBase() : (window.STUDY_CONFIG && window.STUDY_CONFIG.workerUrl) || "";
    return String(url || "").replace(/\/$/, "");
  }

  function code() {
    if (typeof accessCode === "function") return accessCode();
    try {
      return localStorage.getItem("studybuddy.accessCode") || "";
    } catch (e) {
      return "";
    }
  }

  async function api(path, opts) {
    var url = base();
    if (!url) throw new Error("还没有后端地址。");
    var headers = { "Content-Type": "application/json" };
    if (code()) headers["X-Access-Code"] = code();
    var res = await fetch(url + path, Object.assign({ headers: headers }, opts || {}));
    var body = {};
    try {
      body = await res.json();
    } catch (e) {}
    if (!res.ok) {
      var err = new Error(body.error || "出错了（" + res.status + "）");
      err.status = res.status;
      throw err;
    }
    return body;
  }

  function localToday() {
    var d = new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }

  // ── 聊天标记 [[workout:日期|类型|分钟|千卡|备注]] ──

  function strip(raw) {
    return String(raw == null ? "" : raw).replace(MARKER, "");
  }

  function parseMarker(body) {
    var p = String(body).split("|").map(function (s) {
      return s.trim();
    });
    var dm = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(p[0] || "");
    var date = dm ? dm[1] + "-" + dm[2].padStart(2, "0") + "-" + dm[3].padStart(2, "0") : localToday();
    var type = p[1] || "";
    var minutes = Number((p[2] || "").replace(/[^\d.]/g, ""));
    if (!type || !(minutes > 0)) return null;
    var kcal = Number((p[3] || "").replace(/[^\d.]/g, ""));
    return { date: date, type: type, duration_min: minutes, kcal: kcal > 0 ? kcal : undefined, note: p[4] || "" };
  }

  // 回复收完以后调用一次：把里面的运动标记记到后端。重复的标记后端会自己去重。
  async function logMarkers(raw) {
    var text = String(raw == null ? "" : raw);
    var list = [];
    var m;
    MARKER.lastIndex = 0;
    while ((m = MARKER.exec(text))) {
      var item = parseMarker(m[1]);
      if (!item) continue;
      if (!seenMarkers[m[1]]) {
        seenMarkers[m[1]] = "pending";
        list.push({ key: m[1], item: item });
      }
    }
    var saved = 0;
    // 这条回复里之前就记过（后端收下过）的标记，也算「记上了」。
    var already = 0;
    var counted = {};
    MARKER.lastIndex = 0;
    while ((m = MARKER.exec(text))) {
      var isNew = list.some(function (x) { return x.key === m[1]; });
      if (!isNew && !counted[m[1]] && parseMarker(m[1]) && seenMarkers[m[1]] === "ok") {
        counted[m[1]] = true;
        already += 1;
      }
    }
    var unknown = false; // 有一条不知道成没成（网络断了、超时）：宁可不出小标签
    for (var i = 0; i < list.length; i += 1) {
      try {
        await api("/api/fitness/workout", { method: "POST", body: JSON.stringify(list[i].item) });
        seenMarkers[list[i].key] = "ok";
        saved += 1;
      } catch (e) {
        // 没开数据库或没网：安静地跳过，聊天不受影响。
        if (e && e.status) seenMarkers[list[i].key] = "fail"; // 后端明确拒绝
        else {
          delete seenMarkers[list[i].key]; // 网络断了：下次还能再试
          unknown = true;
        }
      }
    }
    if (saved) {
      cache = null;
      if (typeof toast === "function") toast("已记到健身记录");
      if (panel && !panel.hidden) refresh();
    }
    return { saved: saved + already, unknown: unknown };
  }

  // ── 面板 ──

  function fmtAgo(ms) {
    if (!ms) return "";
    var mins = Math.round((Date.now() - ms) / 60000);
    if (mins < 2) return "刚刚";
    if (mins < 60) return mins + " 分钟前";
    if (mins < 48 * 60) return Math.round(mins / 60) + " 小时前";
    return Math.round(mins / 1440) + " 天前";
  }

  function stat(label, value, unit) {
    var has = value != null;
    return (
      '<div class="fit-stat' + (has ? "" : " empty") + '"><span class="fit-k">' + esc(label) + '</span><b class="fit-v">' +
      (has ? esc(value) : "—") + "</b>" + (has && unit ? '<span class="fit-u">' + esc(unit) + "</span>" : "") + "</div>"
    );
  }

  function render() {
    var body = panel.querySelector(".fit-body");
    if (!cache) return;
    var daily = cache.daily.slice().sort(function (a, b) {
      return a.date < b.date ? 1 : -1;
    });
    var latest = daily[0];
    var wBy = {};
    cache.workouts.forEach(function (w) {
      (wBy[w.date] = wBy[w.date] || []).push(w);
    });
    var html = "";

    var sync = cache.lastSyncAt;
    var stale = sync && Date.now() - sync > 36 * 3600 * 1000;
    html +=
      '<p class="fit-sync' + (stale ? " stale" : "") + '">' +
      (sync ? "手表数据最近同步：" + esc(fmtAgo(sync)) + (stale ? "。好久没同步了，检查一下 iPhone 上的快捷指令自动化。" : "") : "还没有收到手表数据。按教程在 iPhone 上建好快捷指令后，这里就会出现。") +
      "</p>";

    if (latest) {
      html += '<h3 class="fit-h">' + (latest.date === cache.today ? "今天" : esc(latest.date.slice(5))) + "</h3>";
      html += '<div class="fit-stats">' +
        stat("步数", latest.steps != null ? latest.steps.toLocaleString() : null, "步") +
        stat("活动能量", latest.active_kcal != null ? Math.round(latest.active_kcal) : null, "千卡") +
        stat("锻炼", latest.exercise_min != null ? Math.round(latest.exercise_min) : null, "分钟") +
        stat("静息心率", latest.resting_hr != null ? Math.round(latest.resting_hr) : null, "次/分") +
        stat("平均心率", latest.avg_hr != null ? Math.round(latest.avg_hr) : null, "次/分") +
        stat("睡眠", latest.sleep_min != null ? (latest.sleep_min / 60).toFixed(1) : null, "小时") +
        stat("体重", latest.weight_kg != null ? latest.weight_kg : null, "kg") +
        "</div>";
    }

    html += '<div class="fit-range"><button type="button" data-days="7"' + (days === 7 ? ' class="on"' : "") + '>近 7 天</button><button type="button" data-days="30"' + (days === 30 ? ' class="on"' : "") + ">近 30 天</button></div>";

    // 步数柱状图（时间从左到右）
    var series = [];
    for (var i = days - 1; i >= 0; i -= 1) {
      var d = new Date(cache.today + "T00:00:00Z");
      d.setUTCDate(d.getUTCDate() - i);
      var key = d.toISOString().slice(0, 10);
      var row = daily.find(function (r) {
        return r.date === key;
      });
      series.push({ date: key, steps: row && row.steps != null ? row.steps : null });
    }
    var max = Math.max.apply(null, series.map(function (s) { return s.steps || 0; }).concat([1000]));
    html += '<div class="fit-chart" role="img" aria-label="每日步数">' +
      series.map(function (s) {
        var h = s.steps ? Math.max(4, Math.round((s.steps / max) * 100)) : 0;
        return '<div class="fit-bar" title="' + esc(s.date + "：" + (s.steps != null ? s.steps + " 步" : "没有数据")) + '"><i style="height:' + h + '%"></i>' +
          (days === 7 ? "<span>" + esc(s.date.slice(8)) + "</span>" : "") + "</div>";
      }).join("") + "</div>";
    html += '<p class="fit-cap">每天的步数</p>';

    html += '<h3 class="fit-h">每天</h3>';
    var dates = {};
    daily.forEach(function (r) { dates[r.date] = true; });
    cache.workouts.forEach(function (w) { dates[w.date] = true; });
    var list = Object.keys(dates).sort().reverse();
    if (!list.length) html += '<p class="fit-empty">这段时间还没有记录。</p>';
    list.forEach(function (date) {
      var r = daily.find(function (x) { return x.date === date; }) || {};
      var bits = [];
      if (r.steps != null) bits.push(r.steps.toLocaleString() + " 步");
      if (r.active_kcal != null) bits.push(Math.round(r.active_kcal) + " 千卡");
      if (r.exercise_min != null) bits.push("锻炼 " + Math.round(r.exercise_min) + " 分钟");
      if (r.sleep_min != null) bits.push("睡 " + (r.sleep_min / 60).toFixed(1) + " 小时");
      if (r.resting_hr != null) bits.push("静息心率 " + Math.round(r.resting_hr));
      html += '<div class="fit-day"><div class="fit-date">' + esc(date.slice(5)) + (date === cache.today ? "（今天）" : "") + "</div>";
      if (bits.length) html += '<div class="fit-line">' + esc(bits.join(" · ")) + "</div>";
      (wBy[date] || []).forEach(function (w) {
        var extra = [];
        if (w.duration_min != null) extra.push(Math.round(w.duration_min) + " 分钟");
        if (w.kcal != null) extra.push(Math.round(w.kcal) + " 千卡");
        if (w.distance_km != null) extra.push(w.distance_km + " 公里");
        if (w.note) extra.push(w.note);
        html += '<div class="fit-workout"><span>' + esc(w.type) + (w.source === "manual" ? '<em>手动</em>' : "") + "</span><span>" + esc(extra.join(" · ")) +
          '</span><button type="button" class="fit-del" data-del="' + esc(w.id) + '" aria-label="删除这条运动">×</button></div>';
      });
      html += "</div>";
    });

    html += '<h3 class="fit-h">补记一次运动</h3>' +
      '<form class="fit-form"><input name="date" type="date" value="' + esc(cache.today) + '" required aria-label="日期">' +
      '<input name="type" list="fit-types" placeholder="运动（如 跑步）" maxlength="20" required aria-label="运动类型">' +
      '<datalist id="fit-types"><option value="跑步"><option value="步行"><option value="骑行"><option value="游泳"><option value="力量训练"><option value="俯卧撑"><option value="深蹲"><option value="瑜伽"><option value="羽毛球"><option value="篮球"></datalist>' +
      '<input name="minutes" type="number" min="1" max="1440" placeholder="分钟" required aria-label="分钟">' +
      '<input name="kcal" type="number" min="0" max="20000" placeholder="千卡（可不填）" aria-label="千卡">' +
      '<button type="submit">记下</button></form>' +
      '<p class="fit-cap">也可以直接告诉她「我刚做了 20 分钟俯卧撑」，她会帮你记。</p>';

    body.innerHTML = html;
  }

  function showMessage(text) {
    panel.querySelector(".fit-body").innerHTML = '<p class="fit-empty">' + esc(text) + "</p>";
  }

  async function refresh() {
    if (!panel) return;
    try {
      cache = await api("/api/fitness?days=" + days);
      render();
    } catch (err) {
      if (err.status === 401) showMessage("需要访问口令。到「设置」里填上访问口令再打开这里。");
      else if (err.status === 503) showMessage("后端还没有开启数据库，健身记录暂时用不了。");
      else showMessage("读取失败：" + err.message);
    }
  }

  function build() {
    panel = document.createElement("div");
    panel.id = "fitness-panel";
    panel.className = "fit-overlay";
    panel.hidden = true;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", "健身记录");
    panel.innerHTML =
      '<div class="fit-card"><div class="fit-top"><h2>健身记录</h2><button type="button" class="fit-close" aria-label="关闭">×</button></div><div class="fit-body"></div></div>';
    document.body.appendChild(panel);

    panel.addEventListener("click", function (event) {
      var t = event.target;
      if (t === panel || (t.closest && t.closest(".fit-close"))) return close();
      var dayBtn = t.closest && t.closest("[data-days]");
      if (dayBtn) {
        days = Number(dayBtn.getAttribute("data-days")) || 7;
        return refresh();
      }
      var del = t.closest && t.closest("[data-del]");
      if (del) {
        api("/api/fitness/workout/" + encodeURIComponent(del.getAttribute("data-del")), { method: "DELETE" }).then(refresh, function (e) {
          showMessage("删除失败：" + e.message);
        });
      }
    });
    panel.addEventListener("submit", function (event) {
      event.preventDefault();
      var f = event.target;
      var data = {
        date: f.date.value,
        type: f.type.value.trim(),
        duration_min: Number(f.minutes.value),
        kcal: f.kcal.value ? Number(f.kcal.value) : undefined,
      };
      api("/api/fitness/workout", { method: "POST", body: JSON.stringify(data) }).then(refresh, function (e) {
        if (typeof toast === "function") toast(e.message);
      });
    });
    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && !panel.hidden) close();
    });
  }

  function open() {
    if (!panel) build();
    opener = document.activeElement;
    panel.hidden = false;
    document.documentElement.classList.add("fit-open");
    showMessage("读取中…");
    refresh();
    var closeBtn = panel.querySelector(".fit-close");
    if (closeBtn) closeBtn.focus();
  }

  function close() {
    if (!panel) return;
    panel.hidden = true;
    document.documentElement.classList.remove("fit-open");
    if (opener && opener.focus) opener.focus();
  }

  function mountButton() {
    if (document.getElementById("fitness-open")) return;
    var btn = document.createElement("button");
    btn.id = "fitness-open";
    btn.type = "button";
    btn.setAttribute("aria-label", "打开健身记录");
    btn.title = "健身记录";
    btn.textContent = "练";
    btn.className = "fit-open-btn";
    document.body.appendChild(btn);
  }

  document.addEventListener("click", function (event) {
    var t = event.target;
    if (t && t.closest && t.closest("#fitness-open, [data-open-fitness]")) open();
  });

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mountButton);
  else mountButton();

  window.KandifuFitness = { open: open, close: close, refresh: refresh, strip: strip, logMarkers: logMarkers, _parseMarker: parseMarker };
})();
