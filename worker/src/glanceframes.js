// 她看视频时，电脑截下来的画面。只给桥上传、给后端看图用。
// 不进手机下载列表，不写进公开页面。看完或过期后删掉。

import { tokenMatches } from "./agentjobs.js";
import { MAX_FRAME_BYTES, MAX_WATCH_FRAMES } from "./glance.js";

export const FRAME_TTL = 2 * 60 * 60 * 1000;
const ID = /^[A-Za-z0-9-]{8,64}$/;

export function frameKey(jobId, index) {
  return `glance/${jobId}/${index}`;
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

async function readBytes(obj) {
  if (!obj) return null;
  return new Uint8Array(await new Response(obj.body).arrayBuffer());
}

export async function loadGlanceFrames(env, jobId, count) {
  if (!env || !env.FILES || !ID.test(String(jobId || ""))) return [];
  const n = Math.max(0, Math.min(MAX_WATCH_FRAMES, Math.round(Number(count) || 0)));
  const images = [];
  for (let i = 0; i < n; i += 1) {
    const obj = await env.FILES.get(frameKey(jobId, i));
    const bytes = await readBytes(obj);
    const mime = sniffMime(bytes);
    if (!bytes || !mime || bytes.length > MAX_FRAME_BYTES) continue;
    images.push(`data:${mime};base64,${toBase64(bytes)}`);
  }
  return images;
}

export async function deleteGlanceFrames(env, jobId, count = MAX_WATCH_FRAMES) {
  if (!env || !env.FILES || !ID.test(String(jobId || ""))) return 0;
  const n = Math.max(0, Math.min(MAX_WATCH_FRAMES, Math.round(Number(count) || MAX_WATCH_FRAMES)));
  const keys = [];
  for (let i = 0; i < n; i += 1) keys.push(frameKey(jobId, i));
  if (keys.length) await env.FILES.delete(keys);
  return keys.length;
}

export async function cleanupGlanceFrames(env, now = Date.now()) {
  if (!env || !env.DB || !env.FILES) return { deleted: 0 };
  const cutoff = now - FRAME_TTL;
  const { results } = await env.DB.prepare(
    "SELECT id FROM agent_jobs WHERE task LIKE '[[glance]]%' AND updated_at < ?1 AND status IN ('done', 'failed', 'canceled') LIMIT 40",
  )
    .bind(cutoff)
    .all();
  let deleted = 0;
  for (const row of results || []) {
    deleted += await deleteGlanceFrames(env, row.id);
  }
  return { deleted };
}

export async function handleGlanceFrames(request, env, url, origin, json, { now = Date.now() } = {}) {
  const match = url.pathname.match(/^\/bridge\/jobs\/([A-Za-z0-9-]{8,64})\/glance-frames$/);
  if (!match) return null;
  if (request.method !== "PUT") return json({ error: "上传画面请用 PUT。" }, 405, origin);
  if (!env || !env.DB) return json({ error: "后端还没开通手机远程（没有数据库）。", code: "no_cloud" }, 503, origin);
  if (!env.BRIDGE_TOKEN) return json({ error: "后端还没设置 BRIDGE_TOKEN。", code: "bridge_off" }, 503, origin);
  const given = String(request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!(await tokenMatches(given, env.BRIDGE_TOKEN))) return json({ error: "桥的令牌不对。", code: "bridge_token" }, 401, origin);
  if (!env.FILES) return json({ error: "线上还没开通文件仓库（R2）。", code: "files_off" }, 503, origin);

  const jobId = match[1];
  const job = await env.DB.prepare("SELECT status, task FROM agent_jobs WHERE id = ?1").bind(jobId).first();
  if (!job) return json({ error: "没有这个任务。" }, 404, origin);
  if (!String(job.task || "").startsWith("[[glance]]")) return json({ error: "这不是她要去看的那一件。" }, 400, origin);
  if (job.status !== "claimed") return json({ error: "这个任务已经结束或被取消，不收画面了。", status: job.status }, 409, origin);

  const index = Number(url.searchParams.get("i"));
  if (!Number.isInteger(index) || index < 0 || index >= MAX_WATCH_FRAMES) {
    return json({ error: "画面编号不对。", code: "bad_index" }, 400, origin);
  }
  const length = Number(request.headers.get("Content-Length"));
  if (!Number.isInteger(length) || length < 0 || !request.headers.get("Content-Length")) {
    return json({ error: "上传要带 Content-Length。", code: "length_required" }, 411, origin);
  }
  if (length === 0) return json({ error: "空画面不用传。", code: "empty" }, 400, origin);
  if (length > MAX_FRAME_BYTES) return json({ error: "这一张画面太大了。", code: "too_large" }, 413, origin);
  if (!request.body) return json({ error: "没有收到画面。" }, 400, origin);

  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length !== length) return json({ error: "画面传到一半断了，大小对不上。", code: "size_mismatch" }, 400, origin);
  const mime = sniffMime(bytes);
  if (!mime) return json({ error: "只收 JPEG、PNG 或 WebP 画面。", code: "bad_type" }, 415, origin);

  const key = frameKey(jobId, index);
  try {
    await env.FILES.put(key, bytes, { httpMetadata: { contentType: mime } });
  } catch (err) {
    return json({ error: "画面没存进去：" + String((err && err.message) || err).slice(0, 120), code: "put_failed" }, 502, origin);
  }
  return json({ ok: true, index, size: bytes.length, storedAt: now }, 201, origin);
}
