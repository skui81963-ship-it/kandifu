// 手机远程：不在电脑旁边时（比如在手机上点了确认），把任务放进线上信箱（Worker 的 /api/agent/jobs），
// 家里电脑上的小助手桥每隔几秒来取一次，做完把结果送回来，她再接着说话。
// 和 app.js 只有两处接触：answerAgent 找不到本机桥时调 queue(id)；agentNode 画卡片时调 decorate()。
// 这里不碰任何钥匙：网页只带访问口令，桥令牌只在家里电脑上。

(function () {
  var POLL_MS = 3000;
  var SLOW_POLL_MS = 10000;
  var OFFLINE_AFTER_MS = 2 * 60 * 1000;
  var OPEN = { queued: true, claimed: true, waiting: true };
  var watching = {};

  function remoteCard(id) {
    var message = agentMessage(id);
    return message && message.agent && message.agent.remote ? message.agent : null;
  }

  function redraw(id, full) {
    var message = agentMessage(id);
    if (message) message.updatedAt = Date.now();
    persist();
    if (full) renderChat();
    else updateAgentCard(id);
  }

  // 她正在说别的话时，等她说完再把结果交给她。
  async function reply(card, result) {
    while (sending) await sleepMs(500);
    var toolResult = Object.assign({}, card.pending, { output: JSON.stringify(result).slice(0, 8000) });
    await streamReply({ toolResult: toolResult, skipIds: card.preambleId ? [card.preambleId] : [] });
  }

  async function queue(id) {
    var message = agentMessage(id);
    if (!message) return;
    var card = message.agent;
    card.status = "queued";
    card.progress = "正在发给家里的电脑…";
    redraw(id, true);
    setStatus("发给家里电脑");
    var job;
    try {
      job = await StudyApi.agentJobCreate(workerBase(), accessCode(), agentTaskText(card), card.subdir);
    } catch (err) {
      card.status = "failed";
      card.progress = "没发出去：" + err.message;
      redraw(id, true);
      return reply(card, { status: "failed", error: err.message, code: err.code || "", via: "remote" });
    }
    card.remote = { jobId: job.id, queuedAt: Date.now(), offlineSaid: false };
    // 学习 / 工作上的问题：家里电脑不在线就马上说一声（不用干等两分钟），问题照样排着。
    if (card.kind === "ask" && !job.bridgeOnline) {
      card.remote.offlineSaid = true;
      card.status = "waiting";
      card.progress = "家里电脑上的小助手现在没开。问题先排着，电脑开了会自动处理；不想等了可以取消。";
      redraw(id, true);
      setStatus("等家里电脑");
      reply(card, {
        status: "queued_offline",
        note: "家里电脑（小助手桥 / Cherry）现在不在线。问题留在队列里，电脑开了会自动处理；用户也可以在卡片上取消。",
        bridgeOnline: false,
        waitedMinutes: 0,
        via: "remote",
      });
      watch(id);
      return;
    }
    card.progress = job.bridgeOnline
      ? "已经发给家里的电脑，等它来取…"
      : "已经放进队列。家里电脑这会儿好像不在线，开机后会自动做。";
    redraw(id, true);
    setStatus("等家里电脑");
    watch(id);
  }

  function finish(id, result) {
    var card = remoteCard(id);
    if (!card || !OPEN[card.status]) return;
    card.status = result.status === "done" ? "done" : result.status === "declined" ? "declined" : "failed";
    card.progress =
      result.status === "done" ? (card.kind === "ask" ? "家里电脑上的小助手回答了" : "家里电脑上的小助手做完了") : result.status === "declined" ? "" : result.error || "没做成";
    card.files = (result.files && result.files.created) || [];
    if (card.kind === "ask" && result.status === "done") card.answer = String(result.answer || "").slice(0, 6000);
    // 传回手机的文件：卡片上显示下载按钮。给她（模型）的结果里只放文件名，不放下载用的编号。
    card.outputs = Array.isArray(result.outputs) ? result.outputs : [];
    card.uploadNote = result.uploadNote || "";
    var forReply = Object.assign({}, result);
    delete forReply.outputs;
    delete forReply.uploaded;
    if (card.outputs.length) forReply.sentToPhone = card.outputs.map(function (file) { return file.name; });
    redraw(id, true);
    reply(card, forReply);
  }

  function watch(id) {
    if (watching[id]) return;
    watching[id] = true;
    loop(id).finally(function () {
      delete watching[id];
    });
  }

  async function loop(id) {
    for (;;) {
      var card = remoteCard(id);
      if (!card || !OPEN[card.status]) return;
      var job;
      try {
        job = await StudyApi.agentJobGet(workerBase(), accessCode(), card.remote.jobId);
      } catch (err) {
        if (err.status === 404) {
          return finish(id, { status: "failed", error: "线上队列里找不到这件事了（可能放太久被清掉了）。", via: "remote" });
        }
        card.progress = "网络不太好，还在等家里电脑的消息…";
        redraw(id, false);
        await sleepMs(SLOW_POLL_MS);
        continue;
      }
      card = remoteCard(id);
      if (!card || !OPEN[card.status]) return;
      if (job.status === "pending") {
        var waited = Date.now() - card.remote.queuedAt;
        if (!card.remote.offlineSaid && waited >= OFFLINE_AFTER_MS) {
          card.remote.offlineSaid = true;
          card.status = "waiting";
          card.progress = "家里电脑（小助手桥 / Cherry）好像没开。任务还在排队，电脑一开就会做；不想等了可以取消。";
          redraw(id, true);
          reply(card, {
            status: "queued_offline",
            note: "用户在手机上确认了，但家里电脑（小助手桥 / Cherry）好像没开。任务留在队列里，电脑开了会自动做；用户也可以在卡片上取消。",
            bridgeOnline: Boolean(job.bridgeOnline),
            waitedMinutes: Math.round(waited / 60000),
            via: "remote",
          });
        } else if (card.status === "queued") {
          card.progress = job.bridgeOnline ? "家里电脑在线，马上就来取…" : "等家里电脑来取…（电脑没开的话会一直排着）";
          redraw(id, false);
        }
      } else if (job.status === "claimed") {
        if (card.status !== "claimed") {
          card.status = "claimed";
          card.progress = "家里的电脑接到了，小助手在做…";
          redraw(id, true);
        }
      } else {
        var result =
          job.status === "canceled"
            ? { status: "declined", note: "用户在手机上取消了，电脑没有做。" }
            : Object.assign({ status: job.status }, job.result && typeof job.result === "object" ? job.result : {});
        result.via = "remote";
        result.outputs = Array.isArray(job.outputs) ? job.outputs : [];
        if (card.remote.offlineSaid) result.late = true;
        return finish(id, result);
      }
      await sleepMs(card.status === "waiting" ? SLOW_POLL_MS : POLL_MS);
    }
  }

  async function cancel(id, button) {
    var card = remoteCard(id);
    if (!card || !OPEN[card.status]) return;
    button.disabled = true;
    try {
      await StudyApi.agentJobCancel(workerBase(), accessCode(), card.remote.jobId);
      finish(id, { status: "declined", note: "用户在手机上取消了，电脑没有做。", via: "remote" });
    } catch (err) {
      button.disabled = false;
      toast(err.message);
    }
  }

  // ---------- 传回手机的文件 ----------
  // 两条路，按当前环境二选一：
  //  A. 普通浏览器（电脑、安卓、iPhone 的 Safari 网页）：点「下载」→ 向后端换一个 5 分钟有效的签名链接，
  //     先用 HEAD 确认链接是好的，再打开它。后端回的是 Content-Disposition: attachment，浏览器直接下载，页面不会被换掉。
  //  B. 添加到 iPhone 主屏幕的网页（navigator.standalone）：这里打开 attachment 链接会跳进一个没有「返回」和「保存」的预览页，
  //     只能强行关掉整个 App（WebKit 的已知问题）。所以改成：把文件取下来，交给系统分享面板，选「存储到文件」。
  //     系统要求分享必须紧跟着一次点按；取文件慢了点按就失效，失效时按钮变成「点此保存」，再点一下就弹出分享面板。

  function sizeText(bytes) {
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + " MB";
    if (bytes >= 1024) return Math.round(bytes / 1024) + " KB";
    return bytes + " B";
  }

  function canShareFiles(file) {
    try {
      return Boolean(navigator.canShare && navigator.share && navigator.canShare({ files: [file] }));
    } catch (err) {
      return false;
    }
  }

  // iPhone / iPad 主屏幕里的网页，并且系统支持分享文件（iOS 15 以上）。
  function isIosHomeApp() {
    return window.navigator.standalone === true && canShareFiles(new File([""], "a.txt", { type: "text/plain" }));
  }

  async function freshLink(file) {
    var link = await StudyApi.agentFileLink(workerBase(), accessCode(), file.id);
    return link.url;
  }

  async function startDownload(file, button) {
    var label = button.textContent;
    button.disabled = true;
    button.textContent = "准备中…";
    try {
      var url = await freshLink(file);
      // 先确认链接能用，免得网页被一段错误文字换掉、主屏幕里又没有返回键。
      var probe = await fetch(url, { method: "HEAD" }).catch(function () {
        return null;
      });
      if (probe && !probe.ok) {
        throw new Error(probe.status === 404 ? "这个文件已经过期被删掉了（只保留 7 天）。" : "下载没成功（" + probe.status + "），再点一次试试。");
      }
      window.location.assign(url);
    } catch (err) {
      toast(err.message || "下载没成功");
    } finally {
      setTimeout(function () {
        button.disabled = false;
        button.textContent = label;
      }, 1500);
    }
  }

  // 主屏幕里的网页：取文件 → 系统分享面板（存储到文件）。
  async function saveBySharing(file, button, state) {
    var idle = "保存到手机";
    try {
      if (!state.blobFile) {
        button.disabled = true;
        button.textContent = "取文件中…";
        var url = await freshLink(file);
        var res = await fetch(url);
        if (!res.ok) throw new Error(res.status === 404 ? "这个文件已经过期被删掉了（只保留 7 天）。" : "取文件没成功（" + res.status + "）。");
        var blob = await res.blob();
        state.blobFile = new File([blob], file.name, { type: file.type || blob.type || "application/octet-stream" });
        if (!canShareFiles(state.blobFile)) {
          state.blobFile = null;
          throw new Error("这个文件手机不让直接分享。");
        }
      }
      button.disabled = true;
      await navigator.share({ files: [state.blobFile], title: file.name });
      button.disabled = false;
      button.textContent = idle;
    } catch (err) {
      button.disabled = false;
      if (err && err.name === "AbortError") {
        // 自己点了「取消」：文件还在，下次直接弹分享面板。
        button.textContent = state.blobFile ? "点此保存" : idle;
      } else if (err && err.name === "NotAllowedError" && state.blobFile) {
        // 取文件的时候点按已经失效：文件已经备好，请再点一下。
        button.textContent = "点此保存";
        toast("文件备好了，再点一下「点此保存」");
      } else {
        state.blobFile = null;
        button.textContent = idle;
        toast((err && err.message) || "没保存成功");
      }
    }
  }

  function decorateFiles(box, card) {
    var list = Array.isArray(card.outputs) ? card.outputs : [];
    if (!list.length && !card.uploadNote) return;
    var homeApp = isIosHomeApp();
    var wrap = document.createElement("div");
    wrap.className = "agent-outputs";
    if (list.length) {
      var title = document.createElement("div");
      title.className = "agent-out-title";
      title.textContent = "传回手机的文件（保留 7 天）";
      wrap.appendChild(title);
    }
    list.forEach(function (file) {
      var row = document.createElement("div");
      row.className = "agent-out";
      var info = document.createElement("div");
      info.className = "agent-out-info";
      var name = document.createElement("span");
      name.className = "agent-out-name";
      name.textContent = file.name;
      var size = document.createElement("span");
      size.className = "agent-out-size";
      size.textContent = sizeText(file.size);
      info.append(name, size);
      row.appendChild(info);
      if (file.expiresAt && Date.now() > file.expiresAt) {
        var gone = document.createElement("span");
        gone.className = "agent-out-gone";
        gone.textContent = "已过期，已删除";
        row.appendChild(gone);
      } else {
        var buttons = document.createElement("div");
        buttons.className = "agent-out-btns";
        var go = document.createElement("button");
        go.type = "button";
        go.className = "btn agent-out-dl";
        if (homeApp) {
          var state = { blobFile: null };
          go.textContent = "保存到手机";
          go.addEventListener("click", function () {
            saveBySharing(file, go, state);
          });
        } else {
          go.textContent = "下载";
          go.addEventListener("click", function () {
            startDownload(file, go);
          });
        }
        buttons.appendChild(go);
        row.appendChild(buttons);
      }
      wrap.appendChild(row);
    });
    if (list.length && homeApp) {
      var hint = document.createElement("p");
      hint.className = "agent-note";
      hint.textContent = "点「保存到手机」后，在弹出的菜单里选「存储到文件」。";
      wrap.appendChild(hint);
    }
    if (card.uploadNote) {
      var note = document.createElement("p");
      note.className = "agent-note agent-out-note";
      note.textContent = card.uploadNote;
      wrap.appendChild(note);
    }
    box.appendChild(wrap);
  }

  // 排队中（电脑还没来取）的卡片上加一个「取消」。电脑已经接手的就不能取消了。
  function decorate(box, message) {
    var card = message.agent;
    if (card.remote) decorateFiles(box, card);
    if (!card.remote || (card.status !== "queued" && card.status !== "waiting")) return;
    var row = document.createElement("div");
    row.className = "agent-actions";
    var no = document.createElement("button");
    no.type = "button";
    no.className = "btn ghost agent-no";
    no.textContent = "取消这件事";
    no.addEventListener("click", function () {
      cancel(message.id, no);
    });
    row.appendChild(no);
    box.appendChild(row);
  }

  // 刷新页面后：排着队的接着等；还没发出去就断了的，标成没做成。
  function resume() {
    var changed = false;
    // 这个脚本比 app.js 晚加载，页面第一次画卡片时还没有下载按钮和「取消」，所以有远程卡片就补画一次。
    var needsDraw = state.messages.some(function (message) {
      return message.kind === "agent" && message.agent && message.agent.remote;
    });
    state.messages.forEach(function (message) {
      var card = message.kind === "agent" && message.agent;
      // 问题还没发出去页面就关了（ask 不会停在确认框上等人点）。
      if (card && card.kind === "ask" && (card.status === "confirm" || (card.status === "running" && !card.remote))) {
        card.status = "failed";
        card.progress = "页面刷新了，问题没发出去。再问她一次吧。";
        changed = true;
        return;
      }
      if (!card || !OPEN[card.status]) return;
      if (card.remote && card.remote.jobId) watch(message.id);
      else {
        card.status = "failed";
        card.progress = "页面刷新了，任务没发出去。再让她派一次吧。";
        changed = true;
      }
    });
    if (changed) persist();
    if (changed || needsDraw) renderChat();
  }

  window.KandifuAgentRemote = { queue: queue, decorate: decorate, resume: resume };
  resume();
})();
