// /api/tts 的测试：用假的上游，不需要真钥匙，也不联网。
import assert from "node:assert/strict";
import worker from "./src/index.js";
import { cleanForSpeech } from "./tts.js";

const PAGES = "https://study-buddy-demo.pages.dev";
const realFetch = globalThis.fetch;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log("  通过  " + name);
  } catch (err) {
    failed += 1;
    console.error("  失败  " + name);
    console.error(err);
  } finally {
    globalThis.fetch = realFetch;
  }
}

function post(body, origin = PAGES) {
  return new Request("https://worker.test/api/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}
const FISH = { ALLOWED_ORIGINS: PAGES, FISH_API_KEY: "fk-test-123", FISH_VOICE_ID: "voice-test-456" };
const VOLC = { ALLOWED_ORIGINS: PAGES, TTS_PROVIDER: "volc", VOLC_API_KEY: "vk-test", VOLC_SPEAKER_ID: "S_test" };

await check("没配语音：503，健康检查 tts 为 false", async () => {
  const r = await worker.fetch(post({ text: "你好" }), { ALLOWED_ORIGINS: PAGES });
  assert.equal(r.status, 503);
  assert.equal((await r.json()).code, "tts_unconfigured");
  const h = await worker.fetch(new Request("https://worker.test/api/health"), {});
  const health = await h.json();
  assert.equal(health.tts, false);
  assert.equal(health.ttsDisabled, false);
  const h2 = await worker.fetch(new Request("https://worker.test/api/health"), FISH);
  const health2 = await h2.json();
  assert.equal(health2.tts, true);
  assert.equal(health2.ttsDisabled, false);
});

await check("TTS_ENABLED=false：503 disabled，绝不调用上游，健康检查 tts 为 false", async () => {
  let called = 0;
  globalThis.fetch = async () => {
    called += 1;
    return new Response(new Uint8Array([1]), { status: 200 });
  };
  const env = { ...FISH, TTS_ENABLED: "false" };
  const r = await worker.fetch(post({ text: "你好" }), env);
  assert.equal(r.status, 503);
  const body = await r.json();
  assert.equal(body.disabled, true);
  assert.equal(body.code, "tts_disabled");
  assert.equal(called, 0);
  const h = await (await worker.fetch(new Request("https://worker.test/api/health"), env)).json();
  assert.equal(h.tts, false);
  assert.equal(h.ttsDisabled, true);
  // 关掉时也不要口令就能看到停用，方便核对。
  const locked = await worker.fetch(post({ text: "你好" }), { ...env, ACCESS_CODE: "abc" });
  assert.equal(locked.status, 503);
  assert.equal((await locked.json()).disabled, true);
  // "off" / "0" 同样视为暂停；"true" 则恢复并会走到上游。
  assert.equal((await worker.fetch(post({ text: "你好" }), { ...FISH, TTS_ENABLED: "off" })).status, 503);
  assert.equal((await worker.fetch(post({ text: "你好" }), { ...FISH, TTS_PROVIDER: "off" })).status, 503);
  const on = await worker.fetch(post({ text: "你好" }), { ...FISH, TTS_ENABLED: "true" });
  assert.equal(on.status, 200);
  assert.equal(called, 1);
});

await check("Fish：钥匙和音色从环境读，音频流原样返回，带跨域头", async () => {
  let seen;
  globalThis.fetch = async (url, init) => {
    seen = { url, init };
    return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
  };
  const r = await worker.fetch(post({ text: "大大的**早安**😀" }), FISH);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("Content-Type"), "audio/mpeg");
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), PAGES);
  assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [1, 2, 3, 4]);
  assert.equal(seen.url, "https://api.fish.audio/v1/tts");
  assert.equal(seen.init.headers.Authorization, "Bearer fk-test-123");
  const sent = JSON.parse(seen.init.body);
  assert.equal(sent.reference_id, "voice-test-456");
  assert.equal(sent.text, "大大的早安");
});

await check("太长、空文本、坏 JSON、别的来源", async () => {
  assert.equal((await worker.fetch(post({ text: "啊".repeat(301) }), FISH)).status, 413);
  assert.equal((await worker.fetch(post({ text: "  " }), FISH)).status, 400);
  assert.equal((await worker.fetch(post("{坏"), FISH)).status, 400);
  assert.equal((await worker.fetch(post({ text: "你好" }, "https://evil.example"), FISH)).status, 403);
  globalThis.fetch = async () => new Response(new Uint8Array([1]), { status: 200 });
  assert.equal((await worker.fetch(post({ text: "啊".repeat(301) }), { ...FISH, TTS_MAX_CHARS: "400" })).status, 200);
});

await check("设了 ACCESS_CODE 时 /api/tts 也要口令", async () => {
  const r = await worker.fetch(post({ text: "你好" }), { ...FISH, ACCESS_CODE: "abc" });
  assert.equal(r.status, 401);
});

await check("上游出错：返回 JSON 错误，错误里不带钥匙和音色 id", async () => {
  globalThis.fetch = async () => new Response("bad key fk-test-123 voice-test-456", { status: 401 });
  const r = await worker.fetch(post({ text: "你好" }), FISH);
  assert.equal(r.status, 502);
  const text = await r.text();
  assert.ok(!text.includes("fk-test-123") && !text.includes("voice-test-456"));
  globalThis.fetch = async () => new Response("", { status: 429 });
  assert.equal((await worker.fetch(post({ text: "你好" }), FISH)).status, 429);
});

await check("火山：逐行 JSON 的 base64 音频解码成 mp3 流", async () => {
  let seen;
  const enc = new TextEncoder();
  const b64 = (arr) => btoa(String.fromCharCode(...arr));
  globalThis.fetch = async (url, init) => {
    seen = { url, init };
    const lines =
      JSON.stringify({ code: 0, message: "", data: b64([1, 2]) }) + "\n" +
      JSON.stringify({ code: 0, data: b64([3]) }).slice(0, 12); // 故意在中间断开
    const rest = JSON.stringify({ code: 0, data: b64([3]) }).slice(12) + "\n" +
      JSON.stringify({ code: 20000000, message: "OK", data: null }) + "\n";
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(enc.encode(lines));
          c.enqueue(enc.encode(rest));
          c.close();
        },
      }),
      { status: 200 },
    );
  };
  const r = await worker.fetch(post({ text: "你好" }), VOLC);
  assert.equal(r.status, 200);
  assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [1, 2, 3]);
  assert.equal(seen.init.headers["X-Api-Key"], "vk-test");
  assert.equal(seen.init.headers["X-Api-Resource-Id"], "seed-icl-2.0");
  assert.equal(JSON.parse(seen.init.body).req_params.speaker, "S_test");
});

await check("火山：第一段就是错误码时回 502 JSON", async () => {
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ code: 45000000, message: "quota exceeded" }) + "\n", { status: 200 });
  const r = await worker.fetch(post({ text: "你好" }), VOLC);
  assert.equal(r.status, 502);
});

await check("cleanForSpeech 去掉括号动作、代码块和符号", () => {
  assert.equal(cleanForSpeech("（笑）好呀 `code` # 标题"), "好呀 code 标题");
});

if (failed) {
  console.error("\n" + failed + " 项没过");
  process.exit(1);
}
console.log("\n全部通过");
