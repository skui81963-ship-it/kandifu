// 手机远程：把电脑上做出来的文件送回手机。
// 电脑这边（小助手桥，BRIDGE_TOKEN）：PUT /bridge/jobs/<任务id>/files?name=…  请求体就是文件本身，直接流进 R2。
// 手机这边（网页，访问口令）：POST /api/agent/files/<文件id>/link 换一个 5 分钟有效的下载链接，
//   再 GET /files/<文件id>?exp=…&sig=… 下载。链接带签名，所以浏览器直接打开也行（iPhone 主屏幕里的网页没法带口令头）。
// 文件 7 天后自动删（cleanupAgentFiles，每分钟的定时任务里调用）。
// 钥匙：签名用 ACCESS_CODE + BRIDGE_TOKEN 做 HMAC，不存、不回显。

import { tokenMatches } from "./agentjobs.js";

export const FILE_TTL = 7 * 24 * 60 * 60 * 1000;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_FILES_PER_JOB = 10;
export const MAX_JOB_BYTES = 100 * 1024 * 1024;
export const LINK_TTL = 5 * 60 * 1000;
const ID = /^[A-Za-z0-9-]{8,64}$/;

let schemaReady = false;
export function resetAgentFilesSchemaCache() {
  schemaReady = false;
}

async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS agent_files (
      id TEXT PRIMARY KEY, job_id TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL,
      type TEXT NOT NULL, r2_key TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  ).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS agent_files_job ON agent_files (job_id)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS agent_files_created ON agent_files (created_at)").run();
  schemaReady = true;
}

// 只按扩展名认类型，不信电脑那边报的。不认识的一律当二进制下载。
const TYPES = {
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppt: "application/vnd.ms-powerpoint",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  csv: "text/csv; charset=utf-8",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  json: "application/json",
  zip: "application/zip",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
};
export function typeFor(name) {
  const ext = String(name).toLowerCase().match(/\.([a-z0-9]{1,6})$/);
  return (ext && TYPES[ext[1]]) || "application/octet-stream";
}

// 文件名：去掉路径、控制字符、Windows 不允许的符号，最多 120 个字。
export function cleanFileName(value) {
  let name = String(value || "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/:*?"<>|]/g, "_")
    .trim()
    .replace(/^\.+/, "");
  const chars = Array.from(name);
  if (chars.length > 120) {
    const ext = (name.match(/\.[A-Za-z0-9]{1,6}$/) || [""])[0];
    name = chars.slice(0, 120 - ext.length).join("") + ext;
  }
  return name || "文件";
}

// Content-Disposition：filename 给老浏览器（只放 ASCII），filename* 给中文名（RFC 5987 / 6266）。
export function contentDisposition(name) {
  const ascii = (name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\%;]/g, "_").trim() || "file");
  const ext = (name.match(/\.[A-Za-z0-9]{1,6}$/) || [""])[0];
  const fallback = /^[_.\s]*$/.test(ascii.replace(ext, "")) ? "file" + ext : ascii;
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

const enc = new TextEncoder();
function hex(buf) {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}
async function hmacKey(env) {
  return crypto.subtle.importKey(
    "raw",
    enc.encode("kandifu-files-v1\n" + (env.ACCESS_CODE || "") + "\n" + (env.BRIDGE_TOKEN || "")),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}
export async function signLink(env, fileId, exp) {
  return hex(await crypto.subtle.sign("HMAC", await hmacKey(env), enc.encode(`${fileId}.${exp}`)));
}
// 用 crypto.subtle.verify 比较，耗时和对了几位无关。
export async function verifyLink(env, fileId, exp, sig, now = Date.now()) {
  if (!/^\d{10,16}$/.test(String(exp)) || !/^[0-9a-f]{64}$/.test(String(sig))) return false;
  if (Number(exp) < now) return false;
  const bytes = new Uint8Array(sig.match(/../g).map((h) => parseInt(h, 16)));
  return crypto.subtle.verify("HMAC", await hmacKey(env), bytes, enc.encode(`${fileId}.${exp}`));
}

export function publicFile(row) {
  return {
    id: row.id,
    name: row.name,
    size: row.size,
    type: row.type,
    createdAt: row.created_at,
    expiresAt: row.created_at + FILE_TTL,
  };
}

export async function listJobFiles(env, jobId) {
  if (!env.DB) return [];
  await ensureSchema(env);
  const { results } = await env.DB.prepare("SELECT * FROM agent_files WHERE job_id = ?1 ORDER BY created_at, name").bind(jobId).all();
  return (results || []).map(publicFile);
}

// 定时任务调用：删掉超过 7 天的文件（先删 R2 里的文件，成功了再删记录）。一次最多处理 200 个，剩下的下一分钟接着删。
export async function cleanupAgentFiles(env, now = Date.now()) {
  if (!env.DB) return { deleted: 0 };
  await ensureSchema(env);
  const { results } = await env.DB.prepare("SELECT id, r2_key FROM agent_files WHERE created_at < ?1 ORDER BY created_at LIMIT 200")
    .bind(now - FILE_TTL)
    .all();
  if (!results || !results.length) return { deleted: 0 };
  if (env.FILES) await env.FILES.delete(results.map((row) => row.r2_key));
  let deleted = 0;
  for (const row of results) {
    const res = await env.DB.prepare("DELETE FROM agent_files WHERE id = ?1").bind(row.id).run();
    deleted += res.meta.changes || 0;
  }
  return { deleted };
}

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start;
  let end;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (!n) return "bad";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return "bad";
  return { start, end };
}

// 返回 null 表示这个地址不归这里管。
export async function handleAgentFiles(request, env, url, origin, json, { now = Date.now(), corsHeaders = null } = {}) {
  const path = url.pathname;
  const method = request.method;
  const putMatch = path.match(/^\/bridge\/jobs\/([A-Za-z0-9-]{8,64})\/files$/);
  const linkMatch = path.match(/^\/api\/agent\/files\/([A-Za-z0-9-]{8,64})\/link$/);
  const dlMatch = path.match(/^\/files\/([A-Za-z0-9-]{8,64})$/);
  if (!putMatch && !linkMatch && !dlMatch) return null;
  if (!env.DB) return json({ error: "后端还没开通手机远程（没有数据库）。", code: "no_cloud" }, 503, origin);
  await ensureSchema(env);

  // ---------- 电脑上传（BRIDGE_TOKEN 已在 agentjobs.js 里同样的办法检查，这里再查一次，不依赖调用顺序） ----------
  if (putMatch) {
    if (method !== "PUT") return json({ error: "上传文件请用 PUT。" }, 405, origin);
    if (!env.BRIDGE_TOKEN) return json({ error: "后端还没设置 BRIDGE_TOKEN。", code: "bridge_off" }, 503, origin);
    const given = String(request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    if (!(await tokenMatches(given, env.BRIDGE_TOKEN))) return json({ error: "桥的令牌不对。", code: "bridge_token" }, 401, origin);
    if (!env.FILES) return json({ error: "线上还没开通文件仓库（R2）。", code: "files_off" }, 503, origin);

    const jobId = putMatch[1];
    const job = await env.DB.prepare("SELECT status FROM agent_jobs WHERE id = ?1").bind(jobId).first();
    if (!job) return json({ error: "没有这个任务。" }, 404, origin);
    if (job.status !== "claimed") return json({ error: "这个任务已经结束或被取消，不收文件了。", status: job.status }, 409, origin);

    const length = Number(request.headers.get("Content-Length"));
    if (!Number.isInteger(length) || length < 0 || !request.headers.get("Content-Length")) {
      return json({ error: "上传要带 Content-Length。", code: "length_required" }, 411, origin);
    }
    if (length === 0) return json({ error: "空文件不用传。", code: "empty" }, 400, origin);
    if (length > MAX_FILE_BYTES) return json({ error: `文件超过 ${MAX_FILE_BYTES / 1048576}MB。`, code: "too_large" }, 413, origin);

    const name = cleanFileName(url.searchParams.get("name"));
    const used = await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM agent_files WHERE job_id = ?1")
      .bind(jobId)
      .first();
    if (used.n >= MAX_FILES_PER_JOB) return json({ error: `一件事最多传 ${MAX_FILES_PER_JOB} 个文件。`, code: "too_many" }, 429, origin);
    if (used.bytes + length > MAX_JOB_BYTES) return json({ error: "这件事的文件加起来太大了。", code: "too_large_total" }, 413, origin);
    if (!request.body) return json({ error: "没有收到文件内容。" }, 400, origin);

    const id = crypto.randomUUID();
    const key = `jobs/${jobId}/${id}`;
    const type = typeFor(name);
    let object;
    try {
      // 有 Content-Length 时，request.body 可以直接交给 R2，不会整个读进内存。
      object = await env.FILES.put(key, request.body, { httpMetadata: { contentType: type } });
    } catch (err) {
      return json({ error: "文件没存进去：" + String((err && err.message) || err).slice(0, 120), code: "put_failed" }, 502, origin);
    }
    if (!object || object.size !== length) {
      await env.FILES.delete(key).catch(() => {});
      return json({ error: "文件传到一半断了，大小对不上。", code: "size_mismatch" }, 400, origin);
    }
    try {
      await env.DB.prepare("INSERT INTO agent_files (id, job_id, name, size, type, r2_key, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
        .bind(id, jobId, name, length, type, key, now)
        .run();
    } catch (err) {
      await env.FILES.delete(key).catch(() => {});
      return json({ error: "文件记录没写进去。", code: "db_failed" }, 502, origin);
    }
    return json({ ok: true, file: publicFile({ id, name, size: length, type, created_at: now }) }, 201, origin);
  }

  // ---------- 手机换下载链接（访问口令已在 index.js 对 /api/* 统一检查） ----------
  if (linkMatch) {
    if (method !== "POST") return json({ error: "没有这个地址。" }, 404, origin);
    const row = await env.DB.prepare("SELECT * FROM agent_files WHERE id = ?1").bind(linkMatch[1]).first();
    if (!row || row.created_at + FILE_TTL < now) return json({ error: "这个文件已经过期被删掉了（只保留 7 天）。", code: "expired" }, 404, origin);
    const exp = now + LINK_TTL;
    const sig = await signLink(env, row.id, exp);
    return json({ url: `${url.origin}/files/${row.id}?exp=${exp}&sig=${sig}`, expiresAt: exp, file: publicFile(row) }, 200, origin);
  }

  // ---------- 下载（链接里的签名就是口令；5 分钟有效） ----------
  if (method !== "GET" && method !== "HEAD") return json({ error: "没有这个地址。" }, 404, origin);
  const fileId = dlMatch[1];
  if (!(await verifyLink(env, fileId, url.searchParams.get("exp"), url.searchParams.get("sig"), now))) {
    return json({ error: "下载链接过期了或不对，回到网页再点一次下载。", code: "bad_link" }, 403, origin);
  }
  if (!env.FILES) return json({ error: "线上还没开通文件仓库（R2）。", code: "files_off" }, 503, origin);
  const row = await env.DB.prepare("SELECT * FROM agent_files WHERE id = ?1").bind(fileId).first();
  if (!row || row.created_at + FILE_TTL < now) return json({ error: "这个文件已经过期被删掉了（只保留 7 天）。", code: "expired" }, 404, origin);

  const range = parseRange(request.headers.get("Range"), row.size);
  const headers = {
    "Content-Type": row.type,
    "Content-Disposition": contentDisposition(row.name),
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes",
    "Access-Control-Expose-Headers": "Content-Disposition, Content-Length",
    ...(corsHeaders ? corsHeaders(origin) : {}),
  };
  if (range === "bad") {
    return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${row.size}` } });
  }
  if (method === "HEAD") return new Response(null, { status: 200, headers: { ...headers, "Content-Length": String(row.size) } });
  const object = range
    ? await env.FILES.get(row.r2_key, { range: { offset: range.start, length: range.end - range.start + 1 } })
    : await env.FILES.get(row.r2_key);
  if (!object) return json({ error: "文件找不到了（可能已被清理）。", code: "expired" }, 404, origin);
  if (range) {
    headers["Content-Range"] = `bytes ${range.start}-${range.end}/${row.size}`;
    headers["Content-Length"] = String(range.end - range.start + 1);
    return new Response(object.body, { status: 206, headers });
  }
  headers["Content-Length"] = String(row.size);
  return new Response(object.body, { status: 200, headers });
}
