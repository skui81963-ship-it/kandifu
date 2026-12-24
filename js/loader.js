// 打开页面时先挡住聊天界面。甜甜圈按真实下载进度一口一口被吃掉。
// 全部该下的图结束（成功或失败）以后，才揭开聊天。

(function () {
  const overlay = document.getElementById("boot-load");
  const canvas = document.getElementById("boot-donut");
  const SAFETY_MS = 120000;

  let total = 0;
  let done = 0;
  let finished = false;
  let hiding = false;

  function ratio() {
    if (!total) return 0;
    return Math.max(0, Math.min(1, done / total));
  }

  function draw() {
    if (!canvas) return;
    const size = canvas.clientWidth || 168;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const px = Math.round(size * dpr);
    if (canvas.width !== px || canvas.height !== px) {
      canvas.width = px;
      canvas.height = px;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);

    const cx = size / 2;
    const cy = size / 2;
    const outer = size * 0.42;
    const inner = size * 0.22;
    if (ratio() >= 1) return;

    ctx.beginPath();
    ctx.arc(cx, cy, outer, 0, Math.PI * 2);
    ctx.fillStyle = "#c4925a";
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx, cy, outer * 0.9, 0, Math.PI * 2);
    ctx.fillStyle = "#e0b57a";
    ctx.fill();

    // 糖霜留在环上，中间挖空成甜甜圈
    ctx.beginPath();
    ctx.arc(cx, cy, outer * 0.78, 0, Math.PI * 2);
    ctx.fillStyle = "#f6e7c4";
    ctx.fill();

    ctx.save();
    ctx.globalCompositeOperation = "destination-out";
    ctx.beginPath();
    ctx.arc(cx, cy, inner, 0, Math.PI * 2);
    ctx.fill();

    const bites = Math.max(total, 1);
    const taken = Math.min(done, bites);
    const orbit = (outer + inner) / 2;
    const spacing = (Math.PI * 2 * orbit) / bites;
    const biteR = Math.min((outer - inner) * 0.46, spacing * 0.46);
    for (let i = 0; i < taken; i += 1) {
      const angle = -Math.PI / 2 + ((i + 0.5) * Math.PI * 2) / bites;
      const bx = cx + Math.cos(angle) * orbit;
      const by = cy + Math.sin(angle) * orbit;
      ctx.beginPath();
      ctx.arc(bx, by, biteR, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  function syncAria() {
    if (!overlay) return;
    const pct = Math.round(ratio() * 100);
    overlay.setAttribute("aria-valuenow", String(pct));
  }

  function hide() {
    if (hiding) return;
    hiding = true;
    document.documentElement.classList.remove("is-booting");
    const app = document.querySelector(".app");
    if (app) app.removeAttribute("aria-hidden");
    const diary = document.getElementById("diary-reader");
    if (diary) diary.removeAttribute("aria-hidden");
    if (!overlay) return;
    overlay.classList.add("is-done");
    const finishHide = () => {
      overlay.hidden = true;
    };
    if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      finishHide();
      return;
    }
    window.setTimeout(finishHide, 220);
  }

  function begin(count) {
    if (finished) return;
    total = Math.max(0, Number(count) || 0);
    done = 0;
    draw();
    syncAria();
  }

  function step() {
    if (finished) return;
    if (!total) total = done + 1;
    done = Math.min(total, done + 1);
    draw();
    syncAria();
  }

  function finish() {
    if (finished) return;
    finished = true;
    if (total) done = total;
    else {
      total = 1;
      done = 1;
    }
    draw();
    syncAria();
    window.requestAnimationFrame(() => {
      window.setTimeout(hide, 180);
    });
  }

  window.KandifuBoot = { begin, step, finish };
  draw();
  window.addEventListener("resize", draw);
  window.addEventListener("load", draw);
  window.requestAnimationFrame(draw);
  window.setTimeout(() => finish(), SAFETY_MS);
})();
