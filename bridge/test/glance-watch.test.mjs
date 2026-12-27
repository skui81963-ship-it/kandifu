// 看视频：识别、上限、截屏。测试里不打开用户的默认浏览器去假装看过。
import assert from "node:assert/strict";
import http from "node:http";
import { packGlanceTask, watchPlan, MAX_WATCH_FRAMES } from "../../worker/src/glance.js";
import { performGlance } from "../glance.mjs";
import { extractSubtitles, findWatchBrowser, looksLikeVideo, shouldGrabFrames, watchVideo } from "../glance-watch.mjs";

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log("  通过  " + name);
  } catch (err) {
    failed += 1;
    console.error("  失败  " + name);
    console.error(err);
  }
}

await check("能认出视频页，普通文章不当成视频", () => {
  assert.equal(looksLikeVideo({ kind: "video", url: "https://example.com/story" }), true);
  assert.equal(looksLikeVideo({ url: "https://example.com/story", html: "<p>窗边的灯</p>" }), false);
  assert.equal(looksLikeVideo({ url: "https://example.com/story", html: "<video src='a.mp4'></video>" }), true);
  assert.equal(looksLikeVideo({ url: "https://www.youtube.com/watch?v=abc" }), true);
});

await check("先抽字幕；字幕够用且没问画面时不抽帧", async () => {
  const html = `<html><body><track src="https://example.com/sub.vtt"></body></html>`;
  const text = await extractSubtitles({
    url: "https://example.com/watch?v=1",
    html,
    fetchImpl: async (url) => {
      assert.equal(String(url), "https://example.com/sub.vtt");
      return new Response("WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n今晚的灯还亮着，我们慢慢说完这段话，窗边还留着一点光。\n", { status: 200 });
    },
  });
  assert.match(text, /今晚的灯还亮着/);
  assert.equal(shouldGrabFrames({ query: "夜里的灯", subtitles: text }), false);
  assert.equal(shouldGrabFrames({ query: "画面里有什么", subtitles: text }), true);
  assert.equal(shouldGrabFrames({ query: "夜里的灯", subtitles: "" }), true);
});

await check("字幕够用时打开浏览器，但不截屏", async () => {
  const spawned = [];
  const html = `<a href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fwatch%3Fv%3D1&rut=1">灯</a>`;
  const out = await performGlance(
    packGlanceTask({ query: "夜里的灯", kind: "video", dose: { unit: "minutes", value: 3 }, watch: watchPlan({ unit: "minutes", value: 3 }) }),
    {
      platform: "win32",
      spawnImpl(file, args) {
        spawned.push({ file, args });
        return { unref() {} };
      },
      fetchImpl: async (url) => {
        const href = String(url);
        if (href.includes("duckduckgo.com")) return new Response(html, { status: 200 });
        if (href.includes("a.vtt")) {
          return new Response("WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n今晚的灯还亮着，我们慢慢把这段话说完，窗边还留着一点光。\n", { status: 200 });
        }
        return new Response("<html><body><video></video><track src='https://example.com/a.vtt'><p>灯</p></body></html>", { status: 200 });
      },
    },
  );
  assert.equal(out.status, "done");
  assert.equal(out.glance.watched, false);
  assert.equal(out.glance.frames, 0);
  assert.equal(out.glance.subtitles, true);
  assert.match(out.glance.excerpt, /今晚的灯还亮着/);
  assert.match(out.glance.limitation, /先抽取了字幕/);
  assert.equal(spawned.length, 1);
});

await check("截屏张数不超过上限", () => {
  const plan = watchPlan({ unit: "minutes", value: 90 });
  assert.equal(plan.frames, MAX_WATCH_FRAMES);
  assert.ok(plan.minutes <= 8);
});

await check("遇到视频时在这台电脑上截屏，不把任务交给写代码的助手", async () => {
  const uploaded = [];
  const html = `<a href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fwatch%3Fv%3D1&rut=1">灯</a>`;
  const out = await performGlance(
    packGlanceTask({ query: "夜里的灯", kind: "video", dose: { unit: "minutes", value: 3 }, watch: watchPlan({ unit: "minutes", value: 3 }) }),
    {
      platform: "win32",
      jobId: "job-watch-1",
      remote: { workerUrl: "http://mailbox.test", token: "t".repeat(40) },
      spawnImpl() {
        throw new Error("看视频时不该只打开默认浏览器了事");
      },
      watchImpl: async (url, plan) => {
        assert.equal(url, "https://example.com/watch?v=1");
        assert.ok(plan.frames <= MAX_WATCH_FRAMES);
        return { ok: true, played: true, frames: [Buffer.from("frame-a"), Buffer.from("frame-b")] };
      },
      uploadImpl: async ({ frames, jobId }) => {
        uploaded.push({ frames: frames.length, jobId });
        return { uploaded: frames.length, error: "" };
      },
      fetchImpl: async (url) => {
        if (String(url).includes("duckduckgo.com")) return new Response(html, { status: 200 });
        return new Response("<html><body><video></video><p>灯还亮着</p></body></html>", { status: 200 });
      },
    },
  );
  assert.equal(out.status, "done");
  assert.equal(out.glance.watched, true);
  assert.equal(out.glance.frames, 2);
  assert.equal(uploaded[0].jobId, "job-watch-1");
  assert.match(out.glance.limitation, /截图里没有声音/);
});

await check("旧的去看结果没有画面字段时，仍按读字处理", async () => {
  const spawned = [];
  const html = `<a href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fstory%3Fx%3D1&rut=1">灯</a>`;
  const out = await performGlance(packGlanceTask({ query: "夜里的灯", dose: { unit: "minutes", value: 4 } }), {
    platform: "win32",
    spawnImpl(file, args) {
      spawned.push({ file, args });
      return { unref() {} };
    },
    fetchImpl: async (url) => {
      if (String(url).includes("duckduckgo.com")) return new Response(html, { status: 200 });
      return new Response("<html><body><p>窗边的灯还亮着</p></body></html>", { status: 200 });
    },
  });
  assert.equal(out.glance.opened, true);
  assert.equal(out.glance.watched, false);
  assert.equal(out.glance.frames, 0);
  assert.match(out.glance.excerpt, /窗边的灯还亮着/);
  assert.equal(spawned.length, 1);
});

await check("本机有 Chrome 时，能打开页面、播放并截到画面", async () => {
  const browser = findWatchBrowser();
  if (!browser) {
    console.log("  跳过  这台机器没有可用的 Chrome");
    return;
  }
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body style="margin:0;background:#123">
      <video id="v" muted playsinline></video>
      <canvas id="c" width="640" height="360"></canvas>
      <script>
        const c = document.getElementById("c");
        const g = c.getContext("2d");
        let n = 0;
        setInterval(() => {
          n += 1;
          g.fillStyle = n % 2 ? "#c45" : "#246";
          g.fillRect(0, 0, 640, 360);
          g.fillStyle = "#fff";
          g.font = "48px sans-serif";
          g.fillText("frame " + n, 40, 180);
        }, 200);
      </script>
    </body></html>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    const watched = await watchVideo(url, { frames: 2, intervalMs: 300 }, { headless: true, requireVideo: false, loadWaitMs: 800, intervalMs: 300, browserPath: browser });
    assert.equal(watched.ok, true);
    assert.ok(watched.frames.length >= 2);
    assert.ok(watched.frames[0].length > 32);
    assert.equal(watched.frames[0][0], 0xff);
    assert.equal(watched.frames[0][1], 0xd8);
  } finally {
    server.close();
  }
});

console.log(failed ? failed + " 失败" : "全部通过");
if (failed) process.exit(1);
