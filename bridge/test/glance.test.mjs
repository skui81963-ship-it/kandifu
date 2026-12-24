// 在 Windows 上打开浏览器。测试里不真的启动浏览器，也不联网。
import assert from "node:assert/strict";
import { createRemotePoller } from "../bridge.mjs";
import { packGlanceTask } from "../../worker/src/glance.js";
import { browserLaunchPlan, firstResultUrl, htmlToText, performGlance, safeHttpUrl } from "../glance.mjs";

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

function json(status, data) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

await check("只接受能安全打开的 https", () => {
  assert.equal(safeHttpUrl("http://example.com/a"), "");
  assert.equal(safeHttpUrl("javascript:alert(1)"), "");
  assert.equal(safeHttpUrl("https://user:pass@example.com/a"), "");
  assert.match(safeHttpUrl("https://example.com/story?x=1&y=2"), /^https:\/\/example\.com\/story\?x=1&y=2$/);
  const plan = browserLaunchPlan("https://example.com/story?x=1", "win32");
  assert.equal(plan.ok, true);
  assert.match(plan.args[3], /^start "" "https:\/\/example\.com\/story\?x=1"$/);
  assert.equal(plan.options.windowsVerbatimArguments, true);
  assert.equal(browserLaunchPlan("https://example.com/story", "linux").ok, false);
  assert.equal(browserLaunchPlan("https://example.com/story", "linux").reason, "not-windows");
});

await check("从搜索页里挑出结果，不把搜索引擎自己当成要看的正文", () => {
  const html = `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fstory%3Fx%3D1&rut=abc">灯</a>`;
  assert.equal(firstResultUrl(html), "https://example.com/story?x=1");
  assert.match(htmlToText("<script>secret()</script><p>窗边的灯</p>"), /^窗边的灯$/);
});

await check("Windows 上先打开找到的页面，再把这台电脑读到的字送回", async () => {
  const spawned = [];
  const html = `<a href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fstory%3Fx%3D1&rut=1">灯</a>`;
  const out = await performGlance(packGlanceTask({ query: "夜里的灯", dose: { unit: "minutes", value: 4, kind: "" } }), {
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
  assert.equal(out.status, "done");
  assert.equal(out.glance.opened, true);
  assert.match(out.glance.excerpt, /窗边的灯还亮着/);
  assert.equal(out.glance.url, "https://example.com/story?x=1");
  assert.match(spawned[0].args[3], /start "" "https:\/\/example\.com\/story\?x=1"/);
  assert.equal(spawned[0].args[3].includes("duckduckgo"), false);
});

await check("不是 Windows 就不打开，也不把读到的字当成她看到的", async () => {
  let spawned = 0;
  let fetched = 0;
  const out = await performGlance(packGlanceTask({ query: "灯", dose: { unit: "minutes", value: 2 } }), {
    platform: "linux",
    spawnImpl() {
      spawned += 1;
    },
    fetchImpl: async () => {
      fetched += 1;
      return new Response("不该读", { status: 200 });
    },
  });
  assert.equal(out.glance.opened, false);
  assert.equal(out.glance.excerpt, "");
  assert.equal(spawned, 0);
  assert.equal(fetched, 0);
  assert.match(out.glance.limitation, /不是 Windows/);
});

await check("去看的信不交给写代码的助手", async () => {
  const posts = [];
  const server = {
    isBusy: () => false,
    startTask() {
      throw new Error("不该把她去看交给助手");
    },
    remoteStatus: {},
  };
  const config = { remote: { workerUrl: "http://mailbox.test", token: "t".repeat(40), pollSeconds: 5 } };
  const poller = createRemotePoller(config, server, {
    platform: "linux",
    waitMs: 1,
    fetchImpl: async (url, opts) => {
      const u = String(url);
      if (u.endsWith("/bridge/jobs/claim")) {
        assert.equal(opts.headers["X-Kandifu-Glance"], "1");
        return json(200, { job: { id: "g1", task: packGlanceTask({ query: "灯", dose: { unit: "minutes", value: 2 } }), subdir: "" } });
      }
      if (u.includes("/result")) {
        posts.push(JSON.parse(opts.body));
        return json(200, { ok: true });
      }
      throw new Error("不该请求 " + u);
    },
  });
  const result = await poller.tick();
  assert.equal(result.glance, true);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].result.glance.opened, false);
  assert.equal(posts[0].status, "failed");
});

console.log(failed ? failed + " 失败" : "全部通过");
if (failed) process.exit(1);
