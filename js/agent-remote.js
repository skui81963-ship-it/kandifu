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
      job = await StudyApi.agentJobCreate(workerBase(), accessCode(), card.task, card.subdir);
    } catch (err) {
      card.status = "failed";
      card.progress = "没发出去：" + err.message;
      redraw(id, true);
      return reply(card, { status: "failed", error: err.message, code: err.code || "", via: "remote" });
    }
    card.remote = { jobId: job.id, queuedAt: Date.now(), offlineSaid: false };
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
      result.status === "done" ? "家里电脑上的小助手做完了" : result.status === "declined" ? "" : result.error || "没做成";
    card.files = (result.files && result.files.created) || [];
    redraw(id, true);
    reply(card, result);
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

  // 排队中（电脑还没来取）的卡片上加一个「取消」。电脑已经接手的就不能取消了。
  function decorate(box, message) {
    var card = message.agent;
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
    state.messages.forEach(function (message) {
      var card = message.kind === "agent" && message.agent;
      if (!card || !OPEN[card.status]) return;
      if (card.remote && card.remote.jobId) watch(message.id);
      else {
        card.status = "failed";
        card.progress = "页面刷新了，任务没发出去。再让她派一次吧。";
        changed = true;
      }
    });
    if (changed) {
      persist();
      renderChat();
    }
  }

  window.KandifuAgentRemote = { queue: queue, decorate: decorate, resume: resume };
  resume();
})();
