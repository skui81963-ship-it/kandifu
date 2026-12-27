// 在他的电脑上打开浏览器，并在这台电脑上把页面文字读回来。
// 云端不抓这些页面。小说站不在这里指定。钥匙也不在这里。

import { doseChars, isGlanceTask, parseGlanceTask, watchPlan } from "../worker/src/glance.js";

export { isGlanceTask, parseGlanceTask, watchPlan };

const SEARCH = "https://duckduckgo.com/html/?q=";

// 找资源的入口。他没定搜索引擎，也没定小说站。暂用公开搜索页，只因为它不需要钥匙。
export function searchUrl(query) {
  return SEARCH + encodeURIComponent(String(query || "").trim());
}

export function safeHttpUrl(value) {
  let url;
  try {
    url = new URL(String(value || ""));
  } catch {
    return "";
  }
  if (url.protocol !== "https:") return "";
  if (url.username || url.password) return "";
  if (!url.hostname || url.hostname === "localhost" || url.hostname.endsWith(".local")) return "";
  const text = url.toString();
  if (text.length > 1800) return "";
  if (/[\s"'\\<>|^`]/.test(text)) return "";
  return text;
}

export function browserLaunchPlan(url, platform) {
  const safe = safeHttpUrl(url);
  if (!safe) return { ok: false, reason: "bad-url", url: "" };
  if (platform !== "win32") return { ok: false, reason: "not-windows", url: safe };
  return {
    ok: true,
    reason: "",
    url: safe,
    file: process.env.ComSpec || "cmd.exe",
    // windowsVerbatimArguments 下不再加一层引号，cmd 收到的就是：start "" "https://..."
    args: ["/d", "/s", "/c", `start "" "${safe}"`],
    options: { detached: true, stdio: "ignore", windowsHide: false, windowsVerbatimArguments: true },
  };
}

export function htmlToText(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return code > 0 && code < 65536 ? String.fromCharCode(code) : " ";
    })
    .replace(/\s+/g, " ")
    .trim();
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function firstResultUrl(html) {
  const text = String(html || "");
  const found = [];
  const uddg = /uddg=([^&"'\s]+)/gi;
  let match = uddg.exec(text);
  while (match) {
    try {
      found.push(decodeURIComponent(match[1]));
    } catch {
      /* 这一条解不开就看下一条 */
    }
    match = uddg.exec(text);
  }
  const anchors = /<a\b[^>]*href="(https:\/\/[^"]+)"[^>]*>/gi;
  match = anchors.exec(text);
  while (match) {
    found.push(match[1]);
    match = anchors.exec(text);
  }
  for (const item of found) {
    const safe = safeHttpUrl(item);
    if (!safe) continue;
    const host = hostOf(safe);
    if (!host || host === "duckduckgo.com" || host.endsWith(".duckduckgo.com")) continue;
    return safe;
  }
  return "";
}

async function readText(fetchImpl, url) {
  const res = await fetchImpl(url, {
    redirect: "follow",
    headers: { "User-Agent": "kandifu-glance" },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error("page " + res.status);
  return String(await res.text()).slice(0, 500000);
}

function outcome(status, glance, error = "") {
  return {
    status,
    answer: String(glance.excerpt || "").slice(0, 2000),
    error,
    glance,
  };
}

async function loadWatch() {
  try {
    return await import("./glance-watch.mjs");
  } catch {
    return null;
  }
}

// 先在这台电脑上找出一个 https 页面。普通页面仍用默认浏览器打开并读字。
// 遇到视频时，改由程序操控的浏览器播放并截屏；旧桥没有这一步时仍只读字，不会把这件事交给写代码的助手。
export async function performGlance(
  taskText,
  { platform = process.platform, spawnImpl, fetchImpl = fetch, jobId = "", remote = null, watchImpl, uploadImpl } = {},
) {
  const payload = parseGlanceTask(taskText);
  if (!payload) {
    return outcome("failed", { opened: false, excerpt: "", query: "", url: "", found: false }, "不是她要去看的那一件。");
  }
  const query = String(payload.query || "").trim();
  const search = searchUrl(query);
  if (platform !== "win32") {
    return outcome(
      "failed",
      {
        opened: false,
        openError: "not-windows",
        excerpt: "",
        query,
        url: "",
        found: false,
        dose: payload.dose || null,
        readOn: "computer",
        limitation: "这台电脑不是 Windows，没有打开浏览器，也不把没打开浏览器时读到的字当成她看到的。",
      },
      "这台电脑不是 Windows，没有打开浏览器。",
    );
  }
  let target = safeHttpUrl(search);
  let found = false;
  try {
    const html = await readText(fetchImpl, search);
    const link = firstResultUrl(html);
    if (link) {
      target = link;
      found = true;
    }
  } catch {
    found = false;
  }
  let pageHtml = "";
  if (found) {
    try {
      pageHtml = await readText(fetchImpl, target);
    } catch {
      pageHtml = "";
    }
  }
  const watch = payload.watch && payload.watch.frames ? payload.watch : watchPlan(payload.dose);
  const watchMod = watchImpl
    ? {
        looksLikeVideo: () => true,
        watchVideo: watchImpl,
        uploadFrames: async () => ({ uploaded: 0, error: "no-upload" }),
        extractSubtitles: async () => "",
        shouldGrabFrames: () => true,
      }
    : await loadWatch();
  const isVideo =
    Boolean(watchMod) &&
    found &&
    (typeof watchImpl === "function" || watchMod.looksLikeVideo({ url: target, html: pageHtml, kind: payload.kind || "" }));

  let subtitles = "";
  if (isVideo && watchMod.extractSubtitles) {
    try {
      subtitles = await watchMod.extractSubtitles({ url: target, html: pageHtml, fetchImpl });
    } catch {
      subtitles = "";
    }
  }
  const grabFrames = !isVideo
    ? false
    : typeof watchMod.shouldGrabFrames === "function"
      ? watchMod.shouldGrabFrames({ query, subtitles, kind: payload.kind || "" })
      : true;
  const wantsWatch = isVideo && grabFrames;

  if (isVideo && subtitles && !grabFrames) {
    const plan = browserLaunchPlan(target, platform);
    let opened = false;
    let openError = "";
    if (!plan.ok || typeof spawnImpl !== "function") {
      openError = plan.reason || "打不开";
    } else {
      try {
        const child = spawnImpl(plan.file, plan.args, plan.options);
        if (child && typeof child.unref === "function") child.unref();
        opened = true;
      } catch (err) {
        openError = String((err && err.message) || err).slice(0, 180);
      }
    }
    const excerpt = opened ? String(subtitles).slice(0, doseChars(payload.dose)) : "";
    return outcome(
      opened ? "done" : "failed",
      {
        opened,
        openError,
        excerpt,
        query,
        url: opened ? target : "",
        found,
        dose: payload.dose || null,
        watch,
        frames: 0,
        watched: false,
        subtitles: opened,
        readOn: "computer",
        limitation: opened
          ? "先抽取了字幕。字幕已经够看，这一次没有抽帧看画面。浏览器已在这台 Windows 电脑上打开。"
          : "浏览器没有打开，所以不把字幕当成她看到的。",
      },
      opened ? "" : openError || "浏览器没有打开。",
    );
  }

  if (wantsWatch) {
    let watched;
    try {
      watched = await watchMod.watchVideo(target, watch, {
        platform,
        headless: platform !== "win32",
        requireVideo: payload.kind !== "video",
      });
    } catch (err) {
      watched = { ok: false, reason: String((err && err.message) || err).slice(0, 180), frames: [] };
    }
    if (watched && watched.ok && watched.frames && watched.frames.length) {
      let uploaded = 0;
      let uploadError = "";
      const frames = watched.frames.slice(0, watch.frames || watched.frames.length);
      if (jobId && remote && remote.workerUrl && remote.token) {
        try {
          const put = await (uploadImpl || watchMod.uploadFrames)({
            workerUrl: remote.workerUrl,
            token: remote.token,
            jobId,
            frames,
            fetchImpl,
          });
          uploaded = Number(put && put.uploaded) || 0;
          uploadError = (put && put.error) || "";
        } catch (err) {
          uploadError = String((err && err.message) || err).slice(0, 120);
        }
      } else {
        uploadError = "no-job";
      }
      const excerpt = htmlToText(pageHtml).slice(0, doseChars(payload.dose));
      const limitation =
        uploaded > 0
          ? "程序操控的浏览器已在这台 Windows 电脑上打开并播放。送回去的是隔一段时间截下的画面，截图里没有声音。"
          : "这台电脑已经截到画面，但画面没有送上去，所以不把截图当成她看到的。";
      return outcome(
        uploaded > 0 || excerpt ? "done" : "failed",
        {
          opened: true,
          openError: "",
          excerpt,
          query,
          url: target,
          found,
          dose: payload.dose || null,
          watch,
          frames: uploaded,
          watched: uploaded > 0,
          played: watched.played === true,
          uploadError,
          readOn: "computer",
          limitation,
        },
        uploaded > 0 || excerpt ? "" : uploadError || "画面没有送回去。",
      );
    }
  }

  const plan = browserLaunchPlan(target, platform);
  let opened = false;
  let openError = "";
  if (!plan.ok || typeof spawnImpl !== "function") {
    openError = plan.reason || "打不开";
  } else {
    try {
      const child = spawnImpl(plan.file, plan.args, plan.options);
      if (child && typeof child.unref === "function") child.unref();
      opened = true;
    } catch (err) {
      openError = String((err && err.message) || err).slice(0, 180);
    }
  }
  let excerpt = "";
  if (opened && found) {
    excerpt = (subtitles || htmlToText(pageHtml)).slice(0, doseChars(payload.dose));
  }
  const limitation = opened
    ? subtitles
      ? "先抽取了字幕。这一次没有截到可用画面，送回的是字幕。浏览器已在这台 Windows 电脑上打开。"
      : "浏览器已在这台 Windows 电脑上打开。读回来的是这台电脑直接请求页面得到的文字，不是把视频播完，也不是把漫画逐页看完。"
    : "浏览器没有打开，所以不把页面文字当成她看到的内容。";
  return outcome(
    opened ? "done" : "failed",
    {
      opened,
      openError,
      excerpt: opened ? excerpt : "",
      query,
      url: opened ? target : "",
      found,
      dose: payload.dose || null,
      watch,
      frames: 0,
      watched: false,
      readOn: "computer",
      limitation,
    },
    opened ? "" : openError || "浏览器没有打开。",
  );
}
