// 健身记录。界面上的「练」按钮和面板已经拿掉。
// 数据仍来自后端 /api/fitness（手表经 iPhone 快捷指令同步上来）。
// 和 app.js 只有两处接触：stripTags 里调 strip()，收到回复后调 logMarkers()。

(function () {
  var seenMarkers = {}; // 标记原文 → "ok"（后端收下了 / 已记过）或 "fail"（后端明确拒绝）

  var MARKER = /\[\[workout:([\s\S]*?)\]\]/g;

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
    if (saved && typeof toast === "function") toast("已记下运动");
    return { saved: saved + already, unknown: unknown };
  }

  window.KandifuFitness = { strip: strip, logMarkers: logMarkers, _parseMarker: parseMarker };
})();
