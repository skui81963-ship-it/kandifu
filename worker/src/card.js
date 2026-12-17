// 角色卡的私有副本。存在已有的 R2（FILES）里，不进仓库，也不进公开页面。
// 这里不写任何具体的人。口令检查在入口里，和别的 /api/* 一样。

import { normalizeCard } from "../persona.js";

export const CARD_KEY = "card/current.json";

function unwrapCard(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (body.card && typeof body.card === "object" && !Array.isArray(body.card)) return body.card;
  return body;
}

async function readStoredCard(env) {
  const obj = await env.FILES.get(CARD_KEY);
  if (!obj) return null;
  try {
    const data = JSON.parse(await new Response(obj.body).text());
    return normalizeCard(data);
  } catch {
    return null;
  }
}

export async function handleCard(request, env, url, origin, json) {
  if (url.pathname !== "/api/card") return null;
  if (!env || !env.FILES) return json({ error: "还没有文件仓库，角色卡存不了。", code: "no_store" }, 503, origin);

  if (request.method === "GET") {
    return json({ card: await readStoredCard(env) }, 200, origin);
  }

  if (request.method === "PUT") {
    let body = null;
    try {
      body = await request.json();
    } catch {
      body = null;
    }
    const card = normalizeCard(unwrapCard(body));
    if (!card) return json({ error: "角色卡至少要写名字或性格。" }, 400, origin);
    await env.FILES.put(CARD_KEY, JSON.stringify(card), {
      httpMetadata: { contentType: "application/json" },
    });
    return json({ ok: true, card }, 200, origin);
  }

  if (request.method === "DELETE") {
    await env.FILES.delete(CARD_KEY);
    return json({ ok: true }, 200, origin);
  }

  return json({ error: "不支持这个方法。" }, 405, origin);
}
