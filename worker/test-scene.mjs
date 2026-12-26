// 立绘换图：不联网。用假页面跑 js/scene.js。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sceneSrc = fs.readFileSync(path.join(root, "js/scene.js"), "utf8");
const appSrc = fs.readFileSync(path.join(root, "js/app.js"), "utf8");

function makeEl(id) {
  const el = {
    id,
    hidden: false,
    src: "",
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {},
    getBoundingClientRect() {
      return { width: 393, height: 793, top: 59, left: 0, right: 393, bottom: 852 };
    },
  };
  return el;
}

async function loadScene() {
  const nodes = {
    "scene-fit": makeEl("scene-fit"),
    "scene-figure": makeEl("scene-figure"),
    "scene-chair": makeEl("scene-chair"),
    "scene-room": makeEl("scene-room"),
    "scene-curtains": makeEl("scene-curtains"),
    "scene-room-blur": makeEl("scene-room-blur"),
    "diary-toggle": makeEl("diary-toggle"),
    "diary-closed-img": makeEl("diary-closed-img"),
    "diary-open-img": makeEl("diary-open-img"),
    "diary-reader": makeEl("diary-reader"),
    "diary-left": makeEl("diary-left"),
    "diary-right": makeEl("diary-right"),
    "diary-page-label": makeEl("diary-page-label"),
    "diary-close": makeEl("diary-close"),
    "diary-back": makeEl("diary-back"),
    "diary-prev": makeEl("diary-prev"),
    "diary-next": makeEl("diary-next"),
  };
  nodes["scene-fit"].hidden = true;
  const app = makeEl("app");
  app.dataset = {};
  const store = new Map();
  const manifest = {
    fallbackId: "p0",
    poses: [
      { id: "p0", file: "p0.png" },
      { id: "p1", file: "p1.png" },
      { id: "p2", file: "p2.png" },
    ],
  };
  const context = {
    console,
    URL,
    Promise,
    AbortController,
    queueMicrotask,
    Map,
    Set,
    Math,
    Number,
    String,
    Boolean,
    Array,
    JSON,
    Date,
    setTimeout,
    clearTimeout,
    location: { href: "http://127.0.0.1:5500/", hostname: "127.0.0.1" },
    localStorage: {
      getItem(key) {
        return store.has(key) ? store.get(key) : null;
      },
      setItem(key, value) {
        store.set(key, String(value));
      },
    },
    fetch: async (url) => {
      if (String(url).includes("dev-private/manifest.json")) {
        return { ok: true, json: async () => manifest };
      }
      return { ok: false };
    },
    Image: class {
      constructor() {
        this.complete = false;
        this.naturalWidth = 0;
        this.onload = null;
        this.onerror = null;
      }
      set src(value) {
        this._src = value;
        const self = this;
        queueMicrotask(() => {
          if (!value || String(value).includes("missing")) {
            if (self.onerror) self.onerror();
            return;
          }
          self.complete = true;
          self.naturalWidth = 8;
          if (self.onload) self.onload();
        });
      }
      get src() {
        return this._src || "";
      }
    },
    matchMedia() {
      return { matches: true };
    },
    addEventListener() {},
    document: {
      documentElement: { style: {} },
      body: { style: {} },
      getElementById(id) {
        return nodes[id] || null;
      },
      querySelector(sel) {
        if (sel === ".app") return app;
        if (sel === 'meta[name="theme-color"]') return { content: "" };
        if (sel === ".diary-sheet") return makeEl("sheet");
        return null;
      },
      createElement() {
        return {
          width: 0,
          height: 0,
          getContext() {
            return {
              drawImage() {},
              getImageData() {
                return { data: [0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255] };
              },
            };
          },
        };
      },
      addEventListener() {},
    },
  };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(sceneSrc, context);
  for (let i = 0; i < 50; i += 1) {
    if (context.KandifuScene && context.KandifuScene.active()) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(context.KandifuScene.active(), true);
  return { scene: context.KandifuScene, app };
}

function poseOf(scene) {
  return scene.catalogForPrompt().currentId;
}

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

await check("聊天界面不再画来源列表，笔记页仍保留", () => {
  assert.equal(appSrc.includes('list.className = "sources"'), false);
  assert.match(appSrc, /笔记页的来源不走这里/);
  assert.match(appSrc, /<div class="sources"><span>来源<\/span>\$\{links\}<\/div>/);
  assert.match(appSrc, /message\.sources = citations/);
});

await check("他让换表情、回复没带编号时，画面换成另一张", async () => {
  const { scene } = await loadScene();
  assert.equal(poseOf(scene), "p0");
  scene.afterReply({ poses: [], userText: "试一下换一个表情，亲爱的" });
  assert.notEqual(poseOf(scene), "p0");
  const afterFirst = poseOf(scene);
  scene.afterReply({ poses: [], userText: "表情没变亲爱的" });
  assert.notEqual(poseOf(scene), afterFirst);
});

await check("普通回复没带编号时，仍回到平时那张", async () => {
  const { scene } = await loadScene();
  scene.afterReply({ poses: ["p2"], userText: "今天还好吗" });
  assert.equal(poseOf(scene), "p2");
  scene.afterReply({ poses: [], userText: "那就好" });
  assert.equal(poseOf(scene), "p0");
  scene.afterReply({ poses: ["没有"], userText: "嗯" });
  assert.equal(poseOf(scene), "p0");
});

await check("她写了不同编号时，按她写的换", async () => {
  const { scene } = await loadScene();
  scene.afterReply({ poses: ["p2"], userText: "试一下换一个表情，亲爱的" });
  assert.equal(poseOf(scene), "p2");
});

await check("打开后九张里已有的表情都已经取到，换表情不用再等后台", async () => {
  const { scene } = await loadScene();
  scene.applyPose("p1");
  assert.equal(poseOf(scene), "p1");
  assert.ok(scene.currentFigureUrl());
  scene.applyPose("p2");
  assert.equal(poseOf(scene), "p2");
  assert.ok(scene.currentFigureUrl());
});

await check("线上不把首页 HTML 当成本地清单", () => {
  assert.match(sceneSrc, /if \(!isLocalHost\(\)\) return null;/);
  assert.match(sceneSrc, /studybuddy\.accessCode/);
  assert.match(sceneSrc, /STUDY_CONFIG/);
});

await check("app.js 还没定义口令时，仍能带上本机口令去取画面", async () => {
  const nodes = {
    "scene-fit": makeEl("scene-fit"),
    "scene-figure": makeEl("scene-figure"),
    "scene-chair": makeEl("scene-chair"),
    "scene-room": makeEl("scene-room"),
    "scene-curtains": makeEl("scene-curtains"),
    "scene-room-blur": makeEl("scene-room-blur"),
    "diary-toggle": makeEl("diary-toggle"),
    "diary-closed-img": makeEl("diary-closed-img"),
    "diary-open-img": makeEl("diary-open-img"),
    "diary-reader": makeEl("diary-reader"),
    "diary-left": makeEl("diary-left"),
    "diary-right": makeEl("diary-right"),
    "diary-page-label": makeEl("diary-page-label"),
    "diary-close": makeEl("diary-close"),
    "diary-back": makeEl("diary-back"),
    "diary-prev": makeEl("diary-prev"),
    "diary-next": makeEl("diary-next"),
  };
  nodes["scene-fit"].hidden = true;
  const app = makeEl("app");
  app.dataset = {};
  const store = new Map([["studybuddy.accessCode", "test-code"]]);
  const seen = [];
  let finished = false;
  const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const context = {
    console,
    URL: class extends URL {
      static createObjectURL() {
        return "blob:https://kandifu.pages.dev/fake";
      }
    },
    Promise,
    AbortController,
    queueMicrotask,
    Map,
    Set,
    Math,
    Number,
    String,
    Boolean,
    Array,
    JSON,
    Date,
    setTimeout,
    clearTimeout,
    location: { href: "https://kandifu.pages.dev/", hostname: "kandifu.pages.dev" },
    STUDY_CONFIG: { workerUrl: "https://worker.example" },
    KandifuBoot: {
      begin() {},
      step() {},
      finish() {
        finished = true;
      },
    },
    localStorage: {
      getItem(key) {
        return store.has(key) ? store.get(key) : null;
      },
      setItem(key, value) {
        store.set(key, String(value));
      },
    },
    fetch: async (url, opts = {}) => {
      seen.push({ url: String(url), code: (opts.headers && opts.headers["X-Access-Code"]) || "" });
      if (String(url).includes("/api/studio") && !String(url).includes("/file/")) {
        assert.equal(opts.headers["X-Access-Code"], "test-code");
        return {
          ok: true,
          status: 200,
          json: async () => ({
            fallbackId: "p0",
            poses: [
              { id: "p0", url: "/api/studio/file/pose/p0" },
              { id: "p1", url: "/api/studio/file/pose/p1" },
            ],
            room: "/api/studio/file/scene/room",
            chair: "/api/studio/file/scene/chair",
            curtains: "/api/studio/file/scene/curtains",
            diaryClosed: "/api/studio/file/scene/diary-closed",
            diaryOpen: "/api/studio/file/scene/diary-open",
          }),
        };
      }
      if (String(url).includes("/api/studio/file/")) {
        assert.equal(opts.headers["X-Access-Code"], "test-code");
        return {
          ok: true,
          status: 200,
          blob: async () => new Blob([png], { type: "image/png" }),
        };
      }
      return { ok: false, status: 404 };
    },
    Blob,
    Image: class {
      constructor() {
        this.complete = false;
        this.naturalWidth = 0;
        this.onload = null;
        this.onerror = null;
      }
      set src(value) {
        this._src = value;
        const self = this;
        queueMicrotask(() => {
          self.complete = true;
          self.naturalWidth = 8;
          if (self.onload) self.onload();
        });
      }
      get src() {
        return this._src || "";
      }
    },
    matchMedia() {
      return { matches: true };
    },
    addEventListener() {},
    document: {
      readyState: "complete",
      documentElement: { style: {} },
      body: { style: {} },
      getElementById(id) {
        return nodes[id] || null;
      },
      querySelector(sel) {
        if (sel === ".app") return app;
        if (sel === 'meta[name="theme-color"]') return { content: "" };
        if (sel === ".diary-sheet") return makeEl("sheet");
        return null;
      },
      createElement() {
        return {
          width: 0,
          height: 0,
          getContext() {
            return {
              drawImage() {},
              getImageData() {
                return { data: [0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255] };
              },
            };
          },
        };
      },
      addEventListener() {},
    },
  };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(sceneSrc, context);
  for (let i = 0; i < 50; i += 1) {
    if (context.KandifuScene && context.KandifuScene.active() && finished) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(context.KandifuScene.active(), true);
  assert.equal(finished, true);
  assert.equal(seen.some((item) => item.url.includes("dev-private/manifest.json")), false);
  assert.equal(seen.some((item) => item.url.includes("/api/studio") && item.code === "test-code"), true);
  assert.equal(nodes["diary-toggle"].hidden, true);
  assert.equal(seen.some((item) => item.url.includes("/api/studio/file/scene/diary-closed")), true);
  assert.equal(seen.some((item) => item.url.includes("/api/studio/file/scene/diary-open")), true);
});

await check("有日记图时画面上也不放出日记本，加载仍会去取这两张图", () => {
  assert.match(sceneSrc, /if \(book\) book\.hidden = true;/);
  assert.doesNotMatch(sceneSrc, /book\.hidden = false/);
  assert.match(sceneSrc, /diaryClosedUrl: sceneSlots\[3\]\.url/);
  assert.match(sceneSrc, /diaryOpenUrl: sceneSlots\[4\]\.url/);
});

if (failed) {
  console.error(failed + " 个失败");
  process.exit(1);
}
console.log("立绘换图测试通过");
