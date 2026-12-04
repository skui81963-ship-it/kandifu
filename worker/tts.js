// 语音合成：把一句话变成坎荻芙的声音。
// 钥匙和音色 id 都只放在 Worker 的 Secret / 环境变量里，代码和仓库里不写。
// 样本音频和音色 id 不进仓库（仓库是公开的）。
//
// 供应商由 TTS_PROVIDER 选择：
//   fish（默认）  Secret：FISH_API_KEY、FISH_VOICE_ID
//   volc          Secret：VOLC_API_KEY、VOLC_SPEAKER_ID    （豆包声音复刻 2.0）
// 可选变量：TTS_MODEL、TTS_MAX_CHARS（默认 300）。
//
// 总开关 TTS_ENABLED：设为 "false" / "0" / "off" 时暂停语音（/api/tts 不调用上游，
// 返回 503 {disabled:true}）。Secret 和音色都保留，改回 "true" 再 deploy 即可恢复。
// TTS_PROVIDER = "off" 也同样视为暂停。
//
// 返回 audio/mpeg。Fish 直接把上游的音频流转给浏览器；火山的上游是一行一个 JSON、
// 音频在 base64 里，这里边收边解码再转发，同样是流式。

const MAX_BODY_BYTES = 8000;
const DEFAULT_MAX_CHARS = 300;

const FISH_URL = "https://api.fish.audio/v1/tts";
const VOLC_URL = "https://openspeech.bytedance.com/api/v3/tts/unidirectional";

function providerOf(env) {
  return String((env && env.TTS_PROVIDER) || "fish").toLowerCase();
}

const DISABLED_VALUES = new Set(["false", "0", "off", "no"]);

// 总开关。没写 TTS_ENABLED 时默认开着；写成 false/0/off，或 TTS_PROVIDER=off，则暂停。
export function ttsEnabled(env) {
  if (!env) return true;
  if (providerOf(env) === "off") return false;
  const raw = env.TTS_ENABLED;
  if (raw === undefined || raw === null || String(raw).trim() === "") return true;
  return !DISABLED_VALUES.has(String(raw).toLowerCase().trim());
}

// 钥匙和音色都配好了才算开通。健康检查用它告诉网页「能不能出声」。
// 暂停时不算开通，以免网页去调已经关掉的接口。
export function ttsConfigured(env) {
  if (!env || !ttsEnabled(env)) return false;
  if (providerOf(env) === "volc") return Boolean(env.VOLC_API_KEY && env.VOLC_SPEAKER_ID);
  return Boolean(env.FISH_API_KEY && env.FISH_VOICE_ID);
}

export function ttsDisabledResponse(origin, json) {
  return json({ error: "语音服务已暂停。", disabled: true, code: "tts_disabled" }, 503, origin);
}

function maxChars(env) {
  const n = Number(env && env.TTS_MAX_CHARS);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 1000) : DEFAULT_MAX_CHARS;
}

// 去掉不该念出来的东西：Markdown 符号、代码块、括号里的动作描写、表情符号。
export function cleanForSpeech(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_`#>~|]/g, "")
    .replace(/[（(][^）)]{0,40}[）)]/g, " ")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

function scrub(text, env) {
  let out = String(text || "").slice(0, 300);
  for (const secret of [env.FISH_API_KEY, env.FISH_VOICE_ID, env.VOLC_API_KEY, env.VOLC_SPEAKER_ID]) {
    if (secret) out = out.split(secret).join("[已隐藏]");
  }
  return out;
}

function audioHeaders(cors) {
  return {
    "Content-Type": "audio/mpeg",
    "Cache-Control": "no-store",
    ...cors,
  };
}

async function fishUpstream(text, env) {
  const response = await fetch(FISH_URL, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + env.FISH_API_KEY,
      "Content-Type": "application/json",
      model: env.TTS_MODEL || "s3-pro",
    },
    body: JSON.stringify({
      text,
      reference_id: env.FISH_VOICE_ID,
      format: "mp3",
      mp3_bitrate: 128,
      latency: "balanced",
      normalize: true,
    }),
  });
  if (!response.ok) {
    const detail = scrub(await response.text().catch(() => ""), env);
    const err = new Error("fish " + response.status);
    err.status = response.status;
    err.detail = detail;
    throw err;
  }
  return response.body;
}

// 火山单向流式：每个片段形如 {"code":0,"data":"<base64 音频>"}，结尾 code 为 20000000。
async function* volcChunks(response, env) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const handle = (line) => {
    let raw = line.trim();
    if (!raw) return null;
    if (raw.startsWith("data:")) raw = raw.slice(5).trim();
    let item;
    try {
      item = JSON.parse(raw);
    } catch {
      return null; // 半截或无关的行，跳过
    }
    if (item.code && item.code !== 20000000) {
      const err = new Error("volc " + item.code);
      err.status = 502;
      err.detail = scrub(item.message, env);
      throw err;
    }
    if (item.data) {
      const bin = atob(item.data);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return bytes;
    }
    return null;
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: !done });
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const bytes = handle(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
      if (bytes) yield bytes;
    }
    if (done) break;
  }
  const last = handle(buffer);
  if (last) yield last;
}

async function volcUpstream(text, env) {
  const response = await fetch(VOLC_URL, {
    method: "POST",
    headers: {
      "X-Api-Key": env.VOLC_API_KEY,
      "X-Api-Resource-Id": "seed-icl-2.0",
      "X-Api-Request-Id": crypto.randomUUID(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      req_params: {
        text,
        speaker: env.VOLC_SPEAKER_ID,
        model: env.TTS_MODEL || "seed-tts-2.0-standard",
        audio_params: { format: "mp3", sample_rate: 24000 },
      },
    }),
  });
  if (!response.ok) {
    const err = new Error("volc " + response.status);
    err.status = response.status;
    err.detail = scrub(await response.text().catch(() => ""), env);
    throw err;
  }
  const iterator = volcChunks(response, env)[Symbol.asyncIterator]();
  // 先等第一段音频：出错时还能回一个正常的 JSON 错误，而不是半截音频。
  const first = await iterator.next();
  if (first.done) {
    const err = new Error("volc empty");
    err.status = 502;
    throw err;
  }
  let sentFirst = false;
  return new ReadableStream({
    async pull(controller) {
      try {
        if (!sentFirst) {
          sentFirst = true;
          controller.enqueue(first.value);
          return;
        }
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (err) {
        controller.error(err);
      }
    },
    cancel() {
      return iterator.return && iterator.return();
    },
  });
}

// helpers 由 index.js 传入（json、corsHeaders），避免两个文件互相引用。
export async function handleTts(request, env, origin, { json, corsHeaders }) {
  if (!ttsEnabled(env)) {
    return ttsDisabledResponse(origin, json);
  }
  if (!ttsConfigured(env)) {
    return json({ error: "语音还没有开通。", code: "tts_unconfigured" }, 503, origin);
  }

  let payload;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return json({ error: "一次说得太长了。" }, 413, origin);
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    return json({ error: "我没看懂这包数据。" }, 400, origin);
  }

  const text = cleanForSpeech(payload && payload.text);
  if (!text) return json({ error: "没有可以念的内容。" }, 400, origin);
  if ([...text].length > maxChars(env)) {
    return json({ error: "这句话太长了，请分成短句再念。", max: maxChars(env) }, 413, origin);
  }

  let stream;
  try {
    stream = providerOf(env) === "volc" ? await volcUpstream(text, env) : await fishUpstream(text, env);
  } catch (err) {
    if (err.status === 402 || err.status === 403) {
      return json({ error: "语音服务的额度或权限有问题。", detail: err.detail }, 502, origin);
    }
    if (err.status === 429) {
      return json({ error: "语音服务现在有点忙，等一下再试。" }, 429, origin);
    }
    return json({ error: "语音合成失败了。", detail: err.detail || String(err.message || "") }, 502, origin);
  }
  return new Response(stream, { status: 200, headers: audioHeaders(corsHeaders(origin)) });
}
