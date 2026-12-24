// 在这台电脑上用程序操控的浏览器打开并播放视频，隔一段时间截一张画面。
// 云端不抓这些页面。截图里没有声音。钥匙也不在这里。

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { MAX_FRAME_BYTES, MAX_WATCH_FRAMES, watchPlan } from "../worker/src/glance.js";

const VIDEO_HOST = [
  /(^|\.)youtube\.com$/i,
  /(^|\.)youtu\.be$/i,
  /(^|\.)bilibili\.com$/i,
  /(^|\.)b23\.tv$/i,
  /(^|\.)vimeo\.com$/i,
  /(^|\.)v\.qq\.com$/i,
  /(^|\.)iqiyi\.com$/i,
  /(^|\.)youku\.com$/i,
  /(^|\.)douyin\.com$/i,
  /(^|\.)ixigua\.com$/i,
  /(^|\.)tiktok\.com$/i,
];

export function looksLikeVideo({ url = "", html = "", kind = "" } = {}) {
  if (kind === "video") return true;
  const text = String(html || "");
  if (/<video[\s>]/i.test(text) || /og:type["'\s]+content=["']video/i.test(text) || /"og:video"/i.test(text)) return true;
  try {
    const host = new URL(String(url || "")).hostname.toLowerCase();
    if (VIDEO_HOST.some((rule) => rule.test(host))) return true;
    if (/\/(video|watch|play)\b/i.test(new URL(String(url || "")).pathname)) return true;
  } catch {
    /* 地址解不开就只看页面文字 */
  }
  return false;
}

export function findWatchBrowser(env = process.env, platform = process.platform, exists = fs.existsSync) {
  const extra = String(env.KANDIFU_WATCH_BROWSER || "").trim();
  const list = extra ? [extra] : [];
  if (platform === "win32") {
    const pf = env.ProgramFiles || "C:\\Program Files";
    const pf86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const local = env.LOCALAPPDATA || "";
    list.push(
      path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(local, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(local, "Google", "Chrome", "Application", "chrome.exe"),
    );
  } else {
    list.push("/usr/local/bin/google-chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  }
  for (const file of list) {
    if (file && exists(file)) return file;
  }
  return "";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.ws.addEventListener("message", (event) => {
      let data;
      try {
        data = JSON.parse(String(event.data || ""));
      } catch {
        return;
      }
      if (!data || data.id == null || !this.pending.has(data.id)) return;
      const wait = this.pending.get(data.id);
      this.pending.delete(data.id);
      if (data.error) wait.reject(new Error(data.error.message || "cdp"));
      else wait.resolve(data.result || {});
    });
  }

  send(method, params = {}, timeoutMs = 15000) {
    const id = (this.id += 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("cdp-timeout"));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* 已经关上 */
    }
  }
}

async function waitForCdp(port, tries = 50) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return await res.json();
    } catch {
      /* 浏览器还没起来 */
    }
    await sleep(120);
  }
  throw new Error("cdp-timeout");
}

async function pageSocket(port) {
  for (let i = 0; i < 20; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await res.json();
      const page = (Array.isArray(list) ? list : []).find((item) => item && item.type === "page" && item.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      /* 页面还没列出来 */
    }
    await sleep(120);
  }
  throw new Error("no-page");
}

async function connectCdp(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("ws-timeout")), 8000);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("ws-error"));
    });
  });
  return new Cdp(ws);
}

const PLAY_JS = `(() => {
  const videos = Array.from(document.querySelectorAll("video"));
  for (const video of videos) {
    try { video.muted = true; video.playsInline = true; } catch {}
    try { const p = video.play(); if (p && p.catch) p.catch(() => {}); } catch {}
  }
  const labels = ["play", "播放", "Play"];
  const nodes = Array.from(document.querySelectorAll("button, [role='button'], .ytp-play-button, .bpx-player-ctrl-play"));
  for (const node of nodes) {
    const text = String(node.getAttribute("aria-label") || node.textContent || "").trim();
    if (labels.some((label) => text === label || text.includes(label))) {
      try { node.click(); } catch {}
      break;
    }
  }
  const first = videos[0];
  return {
    videos: videos.length,
    paused: first ? Boolean(first.paused) : null,
    ended: first ? Boolean(first.ended) : null,
  };
})()`;

function jpegFromShot(result) {
  const raw = result && result.data ? Buffer.from(String(result.data), "base64") : Buffer.alloc(0);
  return raw;
}

export async function watchVideo(url, plan, options = {}) {
  const safePlan = plan && plan.frames ? plan : watchPlan(null);
  const framesWanted = Math.min(MAX_WATCH_FRAMES, Math.max(1, Number(safePlan.frames) || 2));
  const intervalMs = Math.max(200, Number(options.intervalMs) || Number(safePlan.intervalMs) || 2000);
  const platform = options.platform || process.platform;
  const spawnImpl = options.spawnImpl || spawn;
  const browser = options.browserPath || findWatchBrowser(options.env || process.env, platform, options.exists);
  if (!browser) return { ok: false, reason: "no-browser", frames: [], played: false };
  if (typeof WebSocket !== "function") return { ok: false, reason: "no-websocket", frames: [], played: false };

  const port = options.port || (await freePort());
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "kandifu-watch-"));
  const headless = options.headless === true;
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--autoplay-policy=no-user-gesture-required",
    "--window-size=1280,800",
    "--disable-features=Translate",
  ];
  if (headless) args.push("--headless=new", "--disable-gpu");
  if (platform !== "win32") args.push("--no-sandbox", "--disable-dev-shm-usage");
  args.push(String(url || "about:blank"));

  let child = null;
  let cdp = null;
  const frames = [];
  let played = false;
  try {
    child = spawnImpl(browser, args, { detached: false, stdio: "ignore", windowsHide: false });
    await waitForCdp(port);
    const wsUrl = await pageSocket(port);
    cdp = await connectCdp(wsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await sleep(options.loadWaitMs == null ? 1800 : options.loadWaitMs);
    let state = { videos: 0 };
    for (let i = 0; i < 8; i += 1) {
      const evaluated = await cdp.send("Runtime.evaluate", { expression: PLAY_JS, returnByValue: true });
      state = (evaluated && evaluated.result && evaluated.result.value) || state;
      if (state.videos > 0) break;
      await sleep(400);
    }
    played = state.videos > 0 && state.paused === false;
    if (!state.videos && options.requireVideo !== false) {
      return { ok: false, reason: "no-video", frames: [], played: false };
    }
    for (let i = 0; i < framesWanted; i += 1) {
      if (i > 0) await sleep(intervalMs);
      try {
        await cdp.send("Runtime.evaluate", { expression: PLAY_JS, returnByValue: true });
      } catch {
        /* 这一下没点到播放也不停，画面仍截 */
      }
      let quality = 52;
      let shot = jpegFromShot(await cdp.send("Page.captureScreenshot", { format: "jpeg", quality }, 20000));
      if (shot.length > MAX_FRAME_BYTES) {
        quality = 36;
        shot = jpegFromShot(await cdp.send("Page.captureScreenshot", { format: "jpeg", quality }, 20000));
      }
      if (shot.length > 32 && shot.length <= MAX_FRAME_BYTES) frames.push(shot);
    }
    return { ok: frames.length > 0, reason: frames.length ? "" : "no-frames", frames, played, videos: state.videos || 0 };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err).slice(0, 180), frames, played };
  } finally {
    if (cdp) cdp.close();
    if (child && child.pid) {
      try {
        if (platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
        else child.kill("SIGKILL");
      } catch {
        /* 已经退出 */
      }
    }
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {
      /* 临时目录删不掉也不挡结果 */
    }
  }
}

export async function uploadFrames({ workerUrl, token, jobId, frames, fetchImpl = fetch }) {
  const base = String(workerUrl || "").replace(/\/+$/, "");
  const list = Array.isArray(frames) ? frames.slice(0, MAX_WATCH_FRAMES) : [];
  if (!base || !token || !jobId || !list.length) return { uploaded: 0, error: "missing" };
  let uploaded = 0;
  for (let i = 0; i < list.length; i += 1) {
    const body = list[i];
    const res = await fetchImpl(`${base}/bridge/jobs/${encodeURIComponent(jobId)}/glance-frames?i=${i}`, {
      method: "PUT",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "image/jpeg",
        "Content-Length": String(body.length),
      },
      body,
      signal: AbortSignal.timeout(20000),
    });
    if (res.status !== 201) {
      return { uploaded, error: "upload-" + res.status };
    }
    uploaded += 1;
  }
  return { uploaded, error: "" };
}
