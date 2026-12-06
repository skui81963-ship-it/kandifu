// 发图片给她看：选图 → 缩小压缩 → 预览 → 随下一条消息发出。
// 图片只在这个页面里和那一次请求里存在：
// - 发给后端的是缩小后的 JPEG（最长边 1600 像素，尽量压到 1MB 以内）；
// - 存进聊天记录（localStorage）的只有一张很小的缩略图，不是原图。

const KandifuImage = (() => {
  const MAX_SIDE = 1600;
  const TARGET_BYTES = 900 * 1024; // 比后端 2MB 的上限留足余量
  const THUMB_SIDE = 320; // 气泡里显示 200px 宽，留出高清屏的余量
  const KEEP_THUMBS = 30; // 聊天记录里只给最近 30 张图留缩略图，更早的显示成「[图片]」
  let pending = null; // { dataUrl, thumb }
  let busy = false;

  function $(id) {
    return document.getElementById(id);
  }

  // 优先用浏览器的解码（会按照片方向自动转正）；不行再用 <img>。
  async function decode(file) {
    if (window.createImageBitmap) {
      try {
        return await createImageBitmap(file, { imageOrientation: "from-image" });
      } catch {
        // 往下走
      }
    }
    const url = URL.createObjectURL(file);
    try {
      return await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("decode"));
        img.src = url;
      });
    } finally {
      // onload 之后位图已经在内存里，可以放掉地址
      setTimeout(() => URL.revokeObjectURL(url), 0);
    }
  }

  function sizeOf(source) {
    return { w: source.naturalWidth || source.width, h: source.naturalHeight || source.height };
  }

  function toBlob(canvas, quality) {
    return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
  }

  function draw(source, scale) {
    const { w, h } = sizeOf(source);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext("2d");
    // 透明的 PNG 转 JPEG 会变黑，先铺白底。
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  function readDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error("read"));
      reader.readAsDataURL(blob);
    });
  }

  // 缩到最长边 1600、压成 JPEG；超过目标大小就先降画质，再缩尺寸。
  async function prepare(file) {
    const source = await decode(file);
    const { w, h } = sizeOf(source);
    if (!w || !h) throw new Error("decode");
    let scale = Math.min(1, MAX_SIDE / Math.max(w, h));
    let blob = null;
    for (let round = 0; round < 6; round += 1) {
      const canvas = draw(source, scale);
      for (const quality of [0.86, 0.74, 0.62]) {
        blob = await toBlob(canvas, quality);
        if (blob && blob.size <= TARGET_BYTES) break;
      }
      if (blob && blob.size <= TARGET_BYTES) break;
      scale *= 0.8;
    }
    if (!blob) throw new Error("encode");
    const thumbCanvas = draw(source, Math.min(1, THUMB_SIDE / Math.max(w, h)));
    const thumb = thumbCanvas.toDataURL("image/jpeg", 0.6);
    if (source.close) source.close();
    return { dataUrl: await readDataUrl(blob), thumb };
  }

  function friendly(file) {
    const heic = /hei[cf]/i.test((file && (file.type + " " + file.name)) || "");
    return heic
      ? "这张是 HEIC 格式，这个浏览器打不开。用 iPhone 的 Safari 选图，或者先转成 JPG 再发。"
      : "这张图我没能打开。换一张 JPG、PNG 或 WebP 的试试。";
  }

  function render() {
    const strip = $("attach-preview");
    if (!strip) return;
    strip.replaceChildren();
    strip.hidden = !pending && !busy;
    if (busy) {
      const note = document.createElement("span");
      note.className = "attach-busy";
      note.textContent = "正在处理图片…";
      strip.appendChild(note);
    }
    if (pending) {
      const box = document.createElement("div");
      box.className = "attach-thumb";
      const img = document.createElement("img");
      img.src = pending.dataUrl;
      img.alt = "待发送的图片";
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "attach-remove";
      remove.setAttribute("aria-label", "移除这张图片");
      remove.textContent = "×";
      remove.addEventListener("click", clear);
      box.append(img, remove);
      strip.appendChild(box);
    }
    const btn = $("attach-btn");
    if (btn) btn.classList.toggle("has-image", Boolean(pending));
  }

  function clear() {
    pending = null;
    const input = $("attach-input");
    if (input) input.value = "";
    render();
  }

  async function onPick(event) {
    const file = event.target.files && event.target.files[0];
    event.target.value = ""; // 允许再选同一张
    if (!file) return;
    busy = true;
    render();
    try {
      pending = await prepare(file);
    } catch {
      pending = null;
      if (typeof toast === "function") toast(friendly(file));
    } finally {
      busy = false;
      render();
    }
  }

  function init() {
    const btn = $("attach-btn");
    const input = $("attach-input");
    if (!btn || !input) return;
    btn.addEventListener("click", () => input.click());
    input.addEventListener("change", onPick);
    render();
  }

  // 发送时取走待发的图（取走后输入区就空了）。
  function take() {
    const out = pending;
    clear();
    return out;
  }

  // 聊天记录里只给最近 KEEP_THUMBS 张留缩略图，免得 localStorage 越来越胖。
  function trimThumbs(messages) {
    let kept = 0;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (!messages[i].thumb) continue;
      kept += 1;
      if (kept > KEEP_THUMBS) delete messages[i].thumb;
    }
  }

  // 聊天气泡里的图。没有缩略图（太久以前的）就显示文字占位。
  function bubbleContent(message) {
    if (!message.hasImage) return null;
    if (!message.thumb) {
      const holder = document.createElement("div");
      holder.className = "bubble-image missing";
      holder.textContent = "[图片]";
      return holder;
    }
    const img = document.createElement("img");
    img.className = "bubble-image";
    img.src = message.thumb;
    img.alt = "发出的图片";
    return img;
  }

  init();
  return { take, has: () => Boolean(pending), trimThumbs, bubbleContent, prepare };
})();
