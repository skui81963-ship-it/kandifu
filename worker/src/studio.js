// 动作库、分层场景、日记页、聊天头像。
// 图放在已有的 R2（FILES）里，前缀 studio/，手机和电脑读同一份。
// 不给图起名字：备注只保存她自己看图以后写的那句。钥匙只用环境里的 DEEPSEEK_API_KEY，不写进仓库。

export const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const SCENE_IDS = new Set(["room", "chair", "curtains", "diary-closed", "diary-open"]);
const MAX_BYTES = 8 * 1024 * 1024;
const MANIFEST_KEY = "studio/manifest.json";

// 给模型看的用法说明。这里没有任何一张图的含义，含义只来自她自己写下的备注。
export const STUDIO_RULES = `【动作库】
他看见的只有你说出口的话。不要在话里写动作或旁白。
每一轮都按这一轮要让他看见的画面选编号。这一轮不是平时那张时，在回复最后另起一行写 [[pose:编号]]。这一行他看不见。上一轮写过的编号不会留到这一轮。
编号只能用下面列出的。冒号后面如果有话，那是你自己看过那张图以后记下的，不是别人起的名字。写着「还没看过」的，不要当成某种表情，也不要猜它是什么。
这一轮该用平时那张，或者没有合适的编号，就不要写 pose，画面会回到平时那张。
他让你换一张，或者说画面没变、还要再换时，必须写一个和现在画面不同的编号。不要只在话里说换了。
想要一个库里没有的动作，用你自己的话问他要一张，不要编一个编号。
还有你没看过的图时，可以另起一行写 [[look]]，看完再决定。[[look]] 他看不见。`;

export const LOOK_TEXT =
  "这是动作库里的一张图。它没有名字，也没有标签。请只用你自己的一两句话记下：画面里的人在做什么、是什么神情。不要编号，不要列表，不要猜别人可能给它起过的名字。";

function clipNote(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, 200);
}

function clampNudge(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-8, Math.min(8, Math.round(n * 10) / 10));
}

export function sanitizeStudio(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const poses = [];
  const seen = new Set();
  const list = Array.isArray(input.poses) ? input.poses : [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.id || "");
    if (!ID_RE.test(id) || id.startsWith("in_") || seen.has(id)) continue;
    seen.add(id);
    poses.push({ id, note: clipNote(item.note) });
    if (poses.length >= 24) break;
  }
  if (!poses.length) return null;
  let fallbackId = String(input.fallbackId || "");
  if (!ID_RE.test(fallbackId) || !seen.has(fallbackId)) fallbackId = poses[0].id;
  let inboxId = String(input.inboxId || "");
  if (!ID_RE.test(inboxId) || !inboxId.startsWith("in_") || seen.has(inboxId)) inboxId = "";
  let currentId = String(input.currentId || "");
  if (!ID_RE.test(currentId) || !seen.has(currentId)) currentId = "";
  return { poses, fallbackId, inboxId, currentId };
}

export function studioLines(studio) {
  const clean = sanitizeStudio(studio);
  if (!clean) return "";
  const lines = [STUDIO_RULES, ""];
  lines.push("平时那张的编号是 " + clean.fallbackId + "。");
  if (clean.currentId) lines.push("现在画面上的编号是 " + clean.currentId + "。");
  lines.push("");
  for (const pose of clean.poses) {
    lines.push("- " + pose.id + "：" + (pose.note || "还没看过"));
  }
  if (clean.inboxId) {
    lines.push(
      "",
      "【聊天头像】",
      "头像不是上面的动作图。他这轮发来的图编号是 " +
        clean.inboxId +
        "。你要是想用它当聊天头像，另起一行写 [[avatar:" +
        clean.inboxId +
        "]]。不想换就不要写。这个标记他看不见。不要从动作库的编号里挑头像。",
    );
  }
  return lines.join("\n");
}

// 编号对不上、或这张图还没有：用平时那张。库本身没有时返回空字符串。
export function resolvePose(id, studio) {
  const clean = sanitizeStudio(studio);
  if (!clean) return "";
  if (id && clean.poses.some((pose) => pose.id === id)) return id;
  return clean.fallbackId;
}

// 从回复里取出换图、头像、读图标记。调用方负责把这些行从他看见的文字里拿掉。
export function takeMarkers(raw) {
  const poses = [];
  const avatars = [];
  let look = false;
  const text = String(raw || "")
    .replace(/\[\[pose:([A-Za-z0-9_-]{1,40})\]\]/g, (_, id) => {
      poses.push(id);
      return "";
    })
    .replace(/\[\[avatar(?::([A-Za-z0-9_-]{1,40}))?\]\]/g, (_, id) => {
      avatars.push(id || "");
      return "";
    })
    .replace(/\[\[look\]\]/g, () => {
      look = true;
      return "";
    });
  return { text, poses, avatars, look };
}

function emptyManifest() {
  return { fallbackId: "", poses: [], pages: [], avatarId: "" };
}

function normalizeManifest(data) {
  const base = data && typeof data === "object" ? data : {};
  const poses = [];
  const seen = new Set();
  for (const item of Array.isArray(base.poses) ? base.poses : []) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.id || "");
    if (!ID_RE.test(id) || id.startsWith("in_") || seen.has(id)) continue;
    seen.add(id);
    poses.push({
      id,
      note: clipNote(item.note),
      chairX: clampNudge(item.chairX),
      chairY: clampNudge(item.chairY),
    });
    if (poses.length >= 24) break;
  }
  let fallbackId = String(base.fallbackId || "");
  if (!ID_RE.test(fallbackId) || !seen.has(fallbackId)) fallbackId = poses[0] ? poses[0].id : "";
  const pages = [];
  for (const page of Array.isArray(base.pages) ? base.pages : []) {
    if (pages.length >= 40) break;
    if (typeof page !== "string") continue;
    pages.push(page.replace(/\r/g, "").slice(0, 2000));
  }
  const avatarId = String(base.avatarId || "");
  return {
    fallbackId,
    poses,
    pages,
    avatarId: ID_RE.test(avatarId) && avatarId.startsWith("in_") ? avatarId : "",
  };
}

async function readText(obj) {
  if (!obj) return "";
  return new Response(obj.body).text();
}

async function readBytes(obj) {
  if (!obj) return null;
  return new Uint8Array(await new Response(obj.body).arrayBuffer());
}

async function loadManifest(env) {
  if (!env || !env.FILES) return emptyManifest();
  const obj = await env.FILES.get(MANIFEST_KEY);
  if (!obj) return emptyManifest();
  try {
    return normalizeManifest(JSON.parse(await readText(obj)));
  } catch {
    return emptyManifest();
  }
}

async function saveManifest(env, manifest) {
  await env.FILES.put(MANIFEST_KEY, JSON.stringify(normalizeManifest(manifest)), {
    httpMetadata: { contentType: "application/json" },
  });
}

async function hasFile(env, key) {
  if (env.FILES.head) return Boolean(await env.FILES.head(key));
  return Boolean(await env.FILES.get(key));
}

function fileUrl(kind, id) {
  return "/api/studio/file/" + kind + "/" + id;
}

// 聊天提示用的目录。R2 里已经有图时，以她存在 R2 的备注为准，不用网页临时带来的句子盖掉。
export async function studioForPrompt(env, clientStudio) {
  const client = sanitizeStudio(clientStudio);
  if (!env || !env.FILES) return client;
  let manifest;
  try {
    manifest = await loadManifest(env);
  } catch {
    return client;
  }
  if (!manifest.poses.length) return client;
  return sanitizeStudio({
    fallbackId: manifest.fallbackId,
    poses: manifest.poses.map((pose) => ({ id: pose.id, note: pose.note })),
    inboxId: client && client.inboxId,
    currentId: client && client.currentId,
  });
}

function sniffMime(bytes) {
  if (!bytes || bytes.length < 12) return "";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp";
  }
  return "";
}

function toBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function visionRequest(env, dataUrl) {
  return {
    url: "https://api.deepseek.com/chat/completions",
    init: {
      method: "POST",
      headers: {
        Authorization: "Bearer " + env.DEEPSEEK_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: env.DEEPSEEK_VISION_MODEL || "deepseek-flash",
        temperature: 0.4,
        // deepseek-flash 会先把额度用在 reasoning_content 上。200 时正文经常是空的。
        max_tokens: 2048,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: LOOK_TEXT },
              { type: "image_url", image_url: { url: dataUrl } },
            ],
          },
        ],
      }),
    },
  };
}

// 只看还没有备注的图。已有她写过的句子就不再覆盖。没有钥匙就不调用。
export async function lookUnlabeled(env, fetchImpl = fetch) {
  if (!env || !env.FILES) return { ok: false, skipped: "no_store", notes: [], failed: 0 };
  if (!env.DEEPSEEK_API_KEY) return { ok: false, skipped: "no_key", notes: [], failed: 0 };
  const manifest = await loadManifest(env);
  const notes = [];
  let failed = 0;
  for (const pose of manifest.poses) {
    if (pose.note) continue;
    const obj = await env.FILES.get("studio/pose/" + pose.id);
    const bytes = await readBytes(obj);
    const mime = sniffMime(bytes);
    if (!bytes || !mime) continue;
    const req = visionRequest(env, "data:" + mime + ";base64," + toBase64(bytes));
    let content = "";
    try {
      const res = await fetchImpl(req.url, req.init);
      if (!res.ok) {
        failed += 1;
        continue;
      }
      const data = await res.json();
      content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    } catch {
      failed += 1;
      continue;
    }
    const note = clipNote(content);
    if (!note) {
      failed += 1;
      continue;
    }
    pose.note = note;
    notes.push({ id: pose.id, note });
  }
  if (notes.length) await saveManifest(env, manifest);
  return { ok: true, skipped: "", notes, failed };
}

function parseFilePath(pathname) {
  const match = /^\/api\/studio\/file\/(pose|scene|inbox)\/([A-Za-z0-9_-]{1,40})$/.exec(pathname);
  if (!match) return null;
  const kind = match[1];
  const id = match[2];
  if (kind === "scene" && !SCENE_IDS.has(id)) return null;
  if (kind === "pose" && id.startsWith("in_")) return null;
  if (kind === "inbox" && !id.startsWith("in_")) return null;
  return { kind, id, key: "studio/" + kind + "/" + id };
}

async function readImageBody(request) {
  const buf = new Uint8Array(await request.arrayBuffer());
  if (!buf.length) return { error: "没有收到图片。", status: 400 };
  if (buf.length > MAX_BYTES) return { error: "这张图太大了。", status: 413 };
  const mime = sniffMime(buf);
  if (!mime) return { error: "这种图片格式还不能存，请用 JPG、PNG 或 WebP。", status: 415 };
  return { buf, mime };
}

export async function handleStudio(request, env, url, origin, json, extra) {
  if (!url.pathname.startsWith("/api/studio")) return null;
  const cors = extra && extra.corsHeaders ? extra.corsHeaders(origin) : {};
  if (!env || !env.FILES) return json({ error: "动作库还没开通（缺文件仓库）。", code: "no_store" }, 503, origin);

  if (request.method === "GET" && url.pathname === "/api/studio") {
    const manifest = await loadManifest(env);
    const scene = {};
    for (const id of SCENE_IDS) {
      scene[id] = (await hasFile(env, "studio/scene/" + id)) ? fileUrl("scene", id) : "";
    }
    const avatar = manifest.avatarId && (await hasFile(env, "studio/inbox/" + manifest.avatarId)) ? fileUrl("inbox", manifest.avatarId) : "";
    return json(
      {
        fallbackId: manifest.fallbackId,
        poses: manifest.poses.map((pose) => ({
          id: pose.id,
          note: pose.note,
          url: fileUrl("pose", pose.id),
          chairX: pose.chairX,
          chairY: pose.chairY,
        })),
        room: scene.room,
        chair: scene.chair,
        curtains: scene.curtains,
        diaryClosed: scene["diary-closed"],
        diaryOpen: scene["diary-open"],
        pages: manifest.pages,
        avatar,
      },
      200,
      origin,
    );
  }

  const file = parseFilePath(url.pathname);
  if (file && request.method === "GET") {
    const obj = await env.FILES.get(file.key);
    const bytes = await readBytes(obj);
    const mime = sniffMime(bytes);
    if (!bytes || !mime) return json({ error: "没有这张图。" }, 404, origin);
    return new Response(bytes, {
      status: 200,
      headers: { ...cors, "Content-Type": mime, "Cache-Control": "private, max-age=3600" },
    });
  }

  if (file && request.method === "PUT") {
    const image = await readImageBody(request);
    if (image.error) return json({ error: image.error }, image.status, origin);
    await env.FILES.put(file.key, image.buf, { httpMetadata: { contentType: image.mime } });
    if (file.kind === "pose") {
      const manifest = await loadManifest(env);
      if (!manifest.poses.some((pose) => pose.id === file.id)) {
        manifest.poses.push({ id: file.id, note: "", chairX: 0, chairY: 0 });
      }
      const asFallback = request.headers.get("X-Studio-Fallback") === "1";
      if (asFallback || !manifest.fallbackId) manifest.fallbackId = file.id;
      await saveManifest(env, manifest);
    }
    return json({ ok: true, id: file.id }, 200, origin);
  }

  if (request.method === "POST" && url.pathname === "/api/studio/look") {
    const result = await lookUnlabeled(env);
    return json(result, 200, origin);
  }

  if (request.method === "POST" && url.pathname === "/api/studio/avatar") {
    let body = {};
    try {
      body = await request.json();
    } catch {
      body = {};
    }
    const id = String(body.id || "");
    const manifest = await loadManifest(env);
    const poseIds = new Set(manifest.poses.map((pose) => pose.id));
    if (!ID_RE.test(id) || !id.startsWith("in_") || poseIds.has(id)) {
      return json({ error: "头像要选他发来的图，不能用动作库里的编号。" }, 400, origin);
    }
    if (!(await hasFile(env, "studio/inbox/" + id))) return json({ error: "没有这张图。" }, 404, origin);
    manifest.avatarId = id;
    await saveManifest(env, manifest);
    return json({ ok: true, id, url: fileUrl("inbox", id) }, 200, origin);
  }

  if (request.method === "POST" && url.pathname === "/api/studio/nudge") {
    let body = {};
    try {
      body = await request.json();
    } catch {
      body = {};
    }
    const id = String(body.id || "");
    const manifest = await loadManifest(env);
    const pose = manifest.poses.find((item) => item.id === id);
    if (!pose) return json({ error: "没有这个编号。" }, 404, origin);
    pose.chairX = clampNudge(body.x);
    pose.chairY = clampNudge(body.y);
    await saveManifest(env, manifest);
    return json({ ok: true, id, chairX: pose.chairX, chairY: pose.chairY }, 200, origin);
  }

  if (request.method === "PUT" && url.pathname === "/api/studio/diary") {
    let body = {};
    try {
      body = await request.json();
    } catch {
      return json({ error: "我没看懂这包数据。" }, 400, origin);
    }
    if (!Array.isArray(body.pages)) return json({ error: "页的格式不对。" }, 400, origin);
    const manifest = await loadManifest(env);
    manifest.pages = body.pages;
    await saveManifest(env, manifest);
    return json({ ok: true, pages: (await loadManifest(env)).pages }, 200, origin);
  }

  return json({ error: "没有这个地址。" }, 404, origin);
}
