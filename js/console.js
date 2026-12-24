// 她的操作台。网页只显示现在的情况，不派「去看什么」。
// 默认收起，点一下再展开。这里没有钥匙，也不把开发说明写到页面上。

(function () {
  const box = () => document.getElementById("console");
  const toggle = () => document.getElementById("console-toggle");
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
    const btn = toggle();
    const root = box();
    if (btn) btn.textContent = root && !root.classList.contains("is-collapsed") ? "她现在" : lines[0] || "她现在";
  }

  function setOpen(open) {
    const root = box();
    const btn = toggle();
    if (!root || !btn) return;
    root.classList.toggle("is-collapsed", !open);
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    const first = stateNode() && stateNode().querySelector("p");
    btn.textContent = open ? "她现在" : (first && first.textContent) || "她现在";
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
    const btn = toggle();
    if (btn) {
      btn.addEventListener("click", () => {
        const root = box();
        setOpen(Boolean(root && root.classList.contains("is-collapsed")));
      });
    }
    refresh();
    setInterval(refresh, 30000);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) refresh();
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
