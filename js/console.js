// 她的操作台。网页只显示现在的情况，不派「去看什么」。
// 这里没有钥匙。花费上限的数字和依据由后端给，不写死成他已经定过的金额。

(function () {
  const stateNode = () => document.getElementById("console-state");

  function linesOf(data) {
    if (data && Array.isArray(data.lines) && data.lines.length) return data.lines;
    if (data && data.error) return [String(data.error)];
    return ["还没有读到她现在的情况。"];
  }

  function show(lines) {
    const node = stateNode();
    if (!node) return;
    node.replaceChildren();
    for (const line of lines) {
      const p = document.createElement("p");
      p.textContent = line;
      node.appendChild(p);
    }
  }

  async function refresh() {
    if (typeof workerBase !== "function" || typeof StudyApi === "undefined" || !StudyApi.glanceState) return;
    const base = workerBase();
    if (!base) {
      show(["还没有后端地址。她还接触不到他的电脑。"]);
      return;
    }
    try {
      const data = await StudyApi.glanceState(base, typeof accessCode === "function" ? accessCode() : "");
      show(linesOf(data));
    } catch (err) {
      show([err && err.message ? err.message : "没有读到她现在的情况。"]);
    }
  }

  function start() {
    refresh();
    setInterval(refresh, 30000);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) refresh();
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
