// Gemini 作为第二个聊天模型的测试。不需要真钥匙：fetch 换成假的 Google，只把收到的请求记下来。
import assert from "node:assert/strict";
import worker from "./src/index.js";
import {
  GEMINI_DEFAULT_MODEL,
  SAFETY_OFF,
  classifyGeminiError,
  describeFinish,
  geminiModel,
  toGeminiContents,
} from "./src/gemini.js";

const PAGES = "https://study-buddy-demo.pages.dev";
const KEY = "test-gemini-key-do-not-leak-0123456789";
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

const baseEnv = { ALLOWED_ORIGINS: PAGES, MOCK_DELAY_MS: "0" };
function chat(body, env = {}, colo) {
  const request = new Request("https://worker.test/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: PAGES },
    body: JSON.stringify(body),
  });
  if (colo) Object.defineProperty(request, "cf", { value: { colo } });
  return worker.fetch(request, { ...baseEnv, ...env });
}
async function events(response) {
  return (await response.text())
    .split("\n\n")
    .map((f) => f.trim())
    .filter(Boolean)
    .map((f) => JSON.parse(f.replace(/^data:\s*/, "")));
}
const sse = (...chunks) => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\r\n\r\n`).join(""), { status: 200, headers: { "Content-Type": "text/event-stream" } });
const textChunk = (text, extra = {}) => ({ candidates: [{ content: { role: "model", parts: [{ text }] }, ...extra }] });
const stop = (extra = {}) => ({ candidates: [{ content: { role: "model", parts: [{ text: "" }] }, finishReason: "STOP", ...extra }], modelVersion: "gemini-4-hydrogen" });
const errBody = (code, status, message) => new Response(JSON.stringify({ error: { code, status, message } }), { status: code, headers: { "Content-Type": "application/json" } });

// 假 fetch：按顺序给出回答，并记下每次请求。
async function withFetch(replies, fn) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    const next = replies[Math.min(calls.length - 1, replies.length - 1)];
    return typeof next === "function" ? next() : next;
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

const msgs = [{ role: "user", content: "你好呀" }];
const geminiEnv = { GEMINI_API_KEY: KEY };

await check("纯函数：模型名默认 gemini-4-hydrogen，写错的名字退回默认", () => {
  assert.equal(GEMINI_DEFAULT_MODEL, "gemini-4-hydrogen");
  assert.equal(geminiModel({}), "gemini-4-hydrogen");
  assert.equal(geminiModel({ GEMINI_MODEL: "gemini-4-neon" }), "gemini-4-neon");
  assert.equal(geminiModel({ GEMINI_MODEL: "models/gemini-4-neon" }), "gemini-4-neon");
  assert.equal(geminiModel({ GEMINI_MODEL: "x/../../evil?a=b" }), "gemini-4-hydrogen");
});

await check("没有 Gemini 钥匙：选了 Gemini 就明说，不悄悄变演示，也不去碰 xAI 或 Google", async () => {
  await withFetch([sse(stop())], async (calls) => {
    const res = await chat({ messages: msgs, provider: "gemini" }, { XAI_API_KEY: "xai-test" });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.code, "gemini_no_key");
    assert.match(body.error, /Gemini 的钥匙/);
    assert.match(body.error, /切回 Grok/);
    assert.equal(calls.length, 0);
    // 两把钥匙都没有时同样如此（以前这种情况会走演示）
    const res2 = await chat({ messages: msgs, provider: "gemini" });
    assert.equal(res2.status, 503);
  });
});

await check("请求里 mock: true 仍然走演示（和 Grok 一样），不调用 Google", async () => {
  await withFetch([sse(stop())], async (calls) => {
    const res = await chat({ messages: msgs, provider: "gemini", mock: true }, geminiEnv);
    const list = await events(res);
    assert.equal(list.at(-1).type, "done");
    assert.equal(calls.length, 0);
  });
});

await check("不带 provider 时仍走 Grok（老网页不受影响），done 里带上 provider 和 model", async () => {
  await withFetch(
    [new Response('data: {"type":"response.output_text.delta","delta":"嗨"}\n\ndata: {"type":"response.completed","response":{}}\n\n', { status: 200 })],
    async (calls) => {
      const res = await chat({ messages: msgs }, { XAI_API_KEY: "xai-test", GEMINI_API_KEY: KEY });
      const list = await events(res);
      assert.equal(calls.length, 1);
      assert.match(calls[0].url, /api\.x\.ai/);
      assert.deepEqual(list.at(-1), { type: "done", citations: [], provider: "grok", model: "grok-4.7" });
    },
  );
});

await check("文字：发给 Google 的请求长什么样（地址、钥匙在请求头、人设、安全设置、思考档位）", async () => {
  await withFetch([sse(textChunk("你好，"), textChunk("我在。"), stop())], async (calls) => {
    const card = { name: "坎荻芙", userName: "睿" };
    const res = await chat({ messages: msgs, provider: "gemini", card, context: { intent: "chat" } }, geminiEnv);
    const list = await events(res);
    assert.deepEqual(list.filter((e) => e.type === "delta").map((e) => e.text), ["你好，", "我在。"]);
    const done = list.at(-1);
    assert.equal(done.type, "done");
    assert.equal(done.provider, "gemini");
    assert.equal(done.model, "gemini-4-hydrogen");

    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse");
    assert.equal(call.headers["x-goog-api-key"], KEY);
    assert.ok(!call.url.includes(KEY), "钥匙不能出现在网址里");
    assert.ok(!JSON.stringify(call.body).includes(KEY), "钥匙不能出现在请求体里");
    assert.deepEqual(call.body.contents, [{ role: "user", parts: [{ text: "你好呀" }] }]);
    // 人设用的是 buildSystemPrompt（和 Grok 同一个函数，下一条测试逐字对比）
    assert.ok(call.body.systemInstruction.parts[0].text.length > 100);
    assert.match(call.body.systemInstruction.parts[0].text, /坎荻芙/);
    // 安全设置：5 类可调类别全部 OFF
    assert.deepEqual(call.body.safetySettings, SAFETY_OFF);
    assert.equal(call.body.safetySettings.length, 5);
    assert.ok(call.body.safetySettings.every((s) => s.threshold === "OFF"));
    assert.ok(call.body.safetySettings.some((s) => s.category === "HARM_CATEGORY_SEXUALLY_EXPLICIT"));
    // 工具：联网搜索 + 派活，并打开组合开关
    assert.deepEqual(call.body.tools[0], { googleSearch: {} });
    assert.equal(call.body.tools[1].functionDeclarations[0].name, "delegate_to_agent");
    assert.equal(call.body.tools[1].functionDeclarations[0].parametersJsonSchema.required[0], "task");
    assert.equal(call.body.tools[1].functionDeclarations[1].name, "glance_fitness");
    assert.equal(call.body.toolConfig.includeServerSideToolInvocations, true);
    assert.deepEqual(call.body.generationConfig, { thinkingConfig: { thinkingLevel: "LOW" } });
  });
});

await check("系统提示：和 Grok 那条路是同一个 buildSystemPrompt 的输出", async () => {
  const context = { intent: "chat", memories: ["他喜欢乌龙茶"], card: { name: "坎荻芙" } };
  await withFetch([sse(textChunk("好"), stop())], async (calls) => {
    await (await chat({ messages: msgs, provider: "gemini", context, card: { name: "坎荻芙" } }, geminiEnv)).text();
    const sent = calls[0].body.systemInstruction.parts[0].text;
    assert.doesNotMatch(sent, /乌龙茶/);
    assert.match(sent, /从现在开始可以认识世界/);
    assert.match(sent, /坎荻芙/);
  });
  // 同样的输入走 Grok，系统提示完全一样
  await withFetch([new Response('data: {"type":"response.completed","response":{}}\n\n', { status: 200 })], async (calls) => {
    await (await chat({ messages: msgs, context, card: { name: "坎荻芙" } }, { XAI_API_KEY: "xai-test" })).text();
    const grokSystem = calls[0].body.input[0].content;
    await withFetch([sse(textChunk("好"), stop())], async (gcalls) => {
      await (await chat({ messages: msgs, provider: "gemini", context, card: { name: "坎荻芙" } }, geminiEnv)).text();
      assert.equal(gcalls[0].body.systemInstruction.parts[0].text, grokSystem);
    });
  });
});

await check("历史：assistant 变 model、相邻同角色合并、记忆注入照旧", async () => {
  const contents = toGeminiContents(
    [
      { role: "assistant", content: "早" },
      { role: "user", content: "嗯" },
      { role: "user", content: "在吗" },
      { role: "assistant", content: "在" },
      { role: "user", content: "好" },
    ],
    null,
    null,
  );
  assert.deepEqual(contents, [
    { role: "model", parts: [{ text: "早" }] },
    { role: "user", parts: [{ text: "嗯\n\n在吗" }] },
    { role: "model", parts: [{ text: "在" }] },
    { role: "user", parts: [{ text: "好" }] },
  ]);
});

await check("看图：最后一轮是 inlineData（图在前、字在后），更早的图只剩 [图片]", async () => {
  const jpeg = "data:image/jpeg;base64," + btoa("\xff\xd8\xff\xe0" + "x".repeat(60));
  await withFetch([sse(textChunk("看到了"), stop())], async (calls) => {
    const res = await chat(
      {
        provider: "gemini",
        messages: [
          { role: "user", content: "看这个", image: jpeg },
          { role: "assistant", content: "嗯" },
          { role: "user", content: "再看这个", image: jpeg },
        ],
      },
      geminiEnv,
    );
    await res.text();
    const c = calls[0].body.contents;
    assert.equal(c.length, 3);
    assert.deepEqual(c[0].parts, [{ text: "看这个" }]);
    assert.equal(c[2].role, "user");
    assert.equal(c[2].parts.length, 2);
    assert.equal(c[2].parts[0].inlineData.mimeType, "image/jpeg");
    assert.equal(c[2].parts[0].inlineData.data, jpeg.split(",")[1]);
    assert.deepEqual(c[2].parts[1], { text: "再看这个" });
  });
});

await check("看图：只发图不写字，文字部分是说明", async () => {
  const png = "data:image/png;base64," + btoa("\x89PNG\r\n\x1a\n" + "x".repeat(60));
  await withFetch([sse(textChunk("好看"), stop())], async (calls) => {
    await (await chat({ provider: "gemini", messages: [{ role: "user", content: "", image: png }] }, geminiEnv)).text();
    const parts = calls[0].body.contents[0].parts;
    assert.equal(parts[0].inlineData.mimeType, "image/png");
    assert.match(parts[1].text, /他发来一张图片/);
  });
});

await check("看图：错类型 415、超大 413 在到达 Google 之前就被挡掉", async () => {
  await withFetch([sse(stop())], async (calls) => {
    const res = await chat({ provider: "gemini", messages: [{ role: "user", content: "x", image: "data:image/gif;base64,R0lGODlh" }] }, geminiEnv);
    assert.equal(res.status, 415);
    assert.equal(calls.length, 0);
  });
});

await check("GEMINI_MODEL 和 GEMINI_THINKING：换模型；设成 off 就不发 thinkingConfig", async () => {
  await withFetch([sse(textChunk("好"), stop())], async (calls) => {
    await (await chat({ messages: msgs, provider: "gemini" }, { ...geminiEnv, GEMINI_MODEL: "gemini-4-neon", GEMINI_THINKING: "off" })).text();
    assert.match(calls[0].url, /models\/gemini-4-neon:streamGenerateContent/);
    assert.equal(calls[0].body.generationConfig, undefined);
  });
});

await check("思考过程（thought: true）不展示", async () => {
  await withFetch(
    [sse({ candidates: [{ content: { parts: [{ thought: true, text: "（偷偷想）" }, { text: "说出口的话" }] } }] }, stop())],
    async () => {
      const list = await events(await chat({ messages: msgs, provider: "gemini" }, geminiEnv));
      const said = list.filter((e) => e.type === "delta").map((e) => e.text).join("");
      assert.equal(said, "说出口的话");
    },
  );
});

await check("联网搜索：搜索前的开场白被 reset 掉，来源带标题", async () => {
  await withFetch(
    [
      sse(
        textChunk("我先查一下"),
        { candidates: [{ content: { parts: [{ toolCall: { toolType: "GOOGLE_SEARCH_WEB", args: { queries: ["x"] }, id: "a1" } }] } }] },
        textChunk("查到了。", {
          groundingMetadata: { groundingChunks: [{ web: { uri: "https://example.com/a", title: "example.com" } }, { web: { uri: "https://example.com/a", title: "dup" } }] },
        }),
        stop(),
      ),
    ],
    async () => {
      const list = await events(await chat({ messages: msgs, provider: "gemini" }, geminiEnv));
      const types = list.map((e) => e.type);
      assert.ok(types.indexOf("status") < types.indexOf("reset"));
      assert.ok(list.some((e) => e.type === "status" && e.text === "正在查资料…"));
      const done = list.at(-1);
      assert.deepEqual(done.citations, ["https://example.com/a"]);
      assert.deepEqual(done.citationLabels, ["example.com"]);
    },
  );
});

await check("被 Google 拦截：提示被拦（promptFeedback.blockReason），不崩", async () => {
  await withFetch([sse({ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } })], async () => {
    const res = await chat({ messages: msgs, provider: "gemini" }, geminiEnv);
    assert.equal(res.status, 200);
    const list = await events(res);
    const err = list.find((e) => e.type === "error");
    assert.ok(err);
    assert.match(err.error, /Gemini 自己的过滤器拦下了这一条/);
    assert.match(err.error, /没有再加任何自己的限制/);
    assert.ok(!list.some((e) => e.type === "done"));
  });
});

await check("被 Google 拦截：finishReason SAFETY 且没有文字", async () => {
  await withFetch([sse({ candidates: [{ finishReason: "SAFETY", safetyRatings: [] }] })], async () => {
    const list = await events(await chat({ messages: msgs, provider: "gemini" }, geminiEnv));
    assert.match(list.find((e) => e.type === "error").error, /过滤器拦下/);
  });
});

await check("被 Google 拦截：说到一半被掐断，已说的保留、再给一句错误", async () => {
  await withFetch([sse(textChunk("我想说的是"), { candidates: [{ finishReason: "SAFETY" }] })], async () => {
    const list = await events(await chat({ messages: msgs, provider: "gemini" }, geminiEnv));
    assert.equal(list[0].type, "delta");
    assert.equal(list.at(-1).type, "error");
  });
});

await check("空回复（STOP 但没有字）：给中文提示，不是空白气泡", async () => {
  await withFetch([sse(stop())], async () => {
    const list = await events(await chat({ messages: msgs, provider: "gemini" }, geminiEnv));
    assert.match(list.find((e) => e.type === "error").error, /回复是空的/);
  });
  assert.match(describeFinish("MAX_TOKENS", ""), /截断/);
  assert.match(describeFinish("RECITATION", ""), /原文/);
});

await check("地区报错：识别 User location is not supported，给中文说明并带上机房", async () => {
  await withFetch([() => errBody(400, "FAILED_PRECONDITION", "User location is not supported for the API use.")], async (calls) => {
    const res = await chat({ messages: msgs, provider: "gemini" }, geminiEnv, "HKG");
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.code, "gemini_region");
    assert.match(body.error, /不服务香港和中国大陆/);
    assert.match(body.error, /切回 Grok/);
    assert.match(body.detail, /机房：HKG/);
    assert.equal(calls.length, 1, "地区错误不重试");
  });
});

await check("钥匙无效：中文提示，Google 回显的钥匙被抹掉", async () => {
  await withFetch([() => errBody(400, "INVALID_ARGUMENT", `API key not valid. Please pass a valid API key. (${KEY})`)], async () => {
    const res = await chat({ messages: msgs, provider: "gemini" }, geminiEnv);
    assert.equal(res.status, 502);
    const text = await res.text();
    assert.ok(!text.includes(KEY), "响应里不能有钥匙");
    const body = JSON.parse(text);
    assert.equal(body.code, "gemini_key");
    assert.match(body.error, /钥匙不对/);
  });
});

await check("免费档项目没验证 / 额度用完 / 模型名错 / Google 太忙：各有中文提示", async () => {
  const cases = [
    [403, "PERMISSION_DENIED", "Project 123 must be verified before it can use the Gemini API Free tier. FREE_TIER_VERIFICATION_REQUIRED", "gemini_verify", /手机验证/],
    [429, "RESOURCE_EXHAUSTED", "You exceeded your current quota", "gemini_quota", /额度/],
    [404, "NOT_FOUND", "models/xyz is not found", "gemini_model", /GEMINI_MODEL/],
    [503, "UNAVAILABLE", "The model is overloaded.", "gemini_busy", /太忙/],
  ];
  for (const [code, status, message, expectCode, re] of cases) {
    await withFetch([() => errBody(code, status, message)], async () => {
      const body = await (await chat({ messages: msgs, provider: "gemini" }, geminiEnv)).json();
      assert.equal(body.code, expectCode, message);
      assert.match(body.error, re);
    });
  }
});

await check("免费档没有联网搜索：去掉 googleSearch 和组合开关，重试一次就成", async () => {
  await withFetch(
    [() => errBody(403, "PERMISSION_DENIED", "Grounding with Google Search is not available on the free tier."), () => sse(textChunk("没联网也能聊"), stop())],
    async (calls) => {
      const list = await events(await chat({ messages: msgs, provider: "gemini" }, geminiEnv));
      assert.equal(calls.length, 2);
      assert.ok(calls[0].body.tools.some((t) => t.googleSearch));
      assert.ok(!calls[1].body.tools.some((t) => t.googleSearch));
      assert.equal(calls[1].body.toolConfig, undefined);
      assert.ok(calls[1].body.tools.some((t) => t.functionDeclarations), "派活工具还在");
      assert.equal(list.filter((e) => e.type === "delta").map((e) => e.text).join(""), "没联网也能聊");
    },
  );
});

await check("免费档带联网搜索时 Google 回 429：去掉搜索重试一次就成；连着 429 就报额度用完", async () => {
  await withFetch(
    [() => errBody(429, "RESOURCE_EXHAUSTED", "You exceeded your current quota, please check your plan and billing details."), () => sse(textChunk("好呀"), stop())],
    async (calls) => {
      const list = await events(await chat({ messages: msgs, provider: "gemini" }, geminiEnv));
      assert.equal(calls.length, 2);
      assert.ok(!calls[1].body.tools.some((t) => t.googleSearch));
      assert.equal(list.filter((e) => e.type === "delta").map((e) => e.text).join(""), "好呀");
    },
  );
  await withFetch([() => errBody(429, "RESOURCE_EXHAUSTED", "You exceeded your current quota")], async (calls) => {
    const res = await chat({ messages: msgs, provider: "gemini" }, geminiEnv);
    assert.equal(res.status, 502);
    assert.equal(calls.length, 2, "只多试一次");
    assert.equal((await res.json()).code, "gemini_quota");
  });
});

await check("GEMINI_SEARCH=off：一开始就不带搜索", async () => {
  await withFetch([sse(textChunk("好"), stop())], async (calls) => {
    await (await chat({ messages: msgs, provider: "gemini" }, { ...geminiEnv, GEMINI_SEARCH: "off" })).text();
    assert.ok(!calls[0].body.tools.some((t) => t.googleSearch));
    assert.equal(calls[0].body.toolConfig, undefined);
  });
});

await check("模型不认 OFF：退一步改用 BLOCK_NONE 重试（仍然是最松）", async () => {
  await withFetch(
    [() => errBody(400, "INVALID_ARGUMENT", "Invalid value at 'safety_settings[4].category' (HARM_CATEGORY_JAILBREAK)"), () => sse(textChunk("好"), stop())],
    async (calls) => {
      await (await chat({ messages: msgs, provider: "gemini" }, geminiEnv)).text();
      assert.equal(calls.length, 2);
      assert.ok(calls[1].body.safetySettings.every((s) => s.threshold === "BLOCK_NONE"));
      assert.equal(calls[1].body.safetySettings.length, 4);
    },
  );
});

await check("重试最多 3 次，不会无限打 Google", async () => {
  await withFetch([() => errBody(400, "INVALID_ARGUMENT", "something odd")], async (calls) => {
    const res = await chat({ messages: msgs, provider: "gemini" }, geminiEnv);
    assert.equal(res.status, 502);
    assert.ok(calls.length <= 3);
  });
});

await check("想看运动记录时：Gemini 调用 glance_fitness，后端查完再让她接着说，不弹确认", async () => {
  const glance = { candidates: [{ content: { parts: [{ functionCall: { id: "g1", name: "glance_fitness", args: {} } }] }, finishReason: "STOP" }] };
  await withFetch([sse(glance), sse(textChunk("今天走得还行。"), stop())], async (calls) => {
    const list = await events(await chat({ messages: [{ role: "user", content: "有点累" }], provider: "gemini" }, geminiEnv));
    assert.equal(calls.length, 2);
    assert.ok(!list.some((e) => e.type === "agent_confirm"));
    assert.equal(list.filter((e) => e.type === "delta").map((e) => e.text).join(""), "今天走得还行。");
    const sys = calls[0].body.systemInstruction.parts[0].text;
    assert.match(sys, /glance_fitness/);
    assert.ok(!sys.includes("步数"));
    const contents = calls[1].body.contents;
    const response = contents.at(-1).parts[0].functionResponse;
    assert.equal(response.name, "glance_fitness");
    assert.match(JSON.stringify(response.response), /没有运动记录/);
    assert.equal(calls[1].body.tools[1].functionDeclarations.some((fn) => fn.name === "glance_fitness"), false);
    assert.equal(calls[1].body.tools[1].functionDeclarations[0].name, "delegate_to_agent");
  });
});

await check("派活：Gemini 的 functionCall 变成确认卡片，点了确认以后接着说（带 functionResponse）", async () => {
  const args = { task: "做一个三页的光合作用 PPT", subdir: "ppt" };
  await withFetch(
    [
      sse(
        textChunk("好呀，我让小助手来做。"),
        { candidates: [{ content: { parts: [{ functionCall: { id: "fc-9", name: "delegate_to_agent", args } }] }, finishReason: "STOP" }] },
      ),
    ],
    async () => {
      const list = await events(await chat({ messages: [{ role: "user", content: "帮我做个 PPT" }], provider: "gemini" }, geminiEnv));
      const confirm = list.find((e) => e.type === "agent_confirm");
      assert.ok(confirm);
      assert.equal(confirm.call_id, "fc-9");
      assert.equal(confirm.task, args.task);
      assert.equal(confirm.pending.preamble, "好呀，我让小助手来做。");
      assert.equal(list.at(-1).type, "done");

      // 小助手做完，网页把结果送回来
      const toolResult = {
        call_id: confirm.pending.call_id,
        name: "delegate_to_agent",
        arguments: confirm.pending.arguments,
        preamble: confirm.pending.preamble,
        output: JSON.stringify({ status: "done", workspace: "ppt", files: { created: ["光合作用.pptx"] } }),
      };
      await withFetch([sse(textChunk("做好啦"), stop())], async (calls) => {
        const res = await events(await chat({ messages: [{ role: "user", content: "帮我做个 PPT" }], provider: "gemini", toolResult }, geminiEnv));
        assert.equal(res.filter((e) => e.type === "delta").map((e) => e.text).join(""), "做好啦");
        const c = calls[0].body.contents;
        assert.equal(c.length, 3);
        assert.equal(c[1].role, "model");
        assert.deepEqual(c[1].parts[0], { text: "好呀，我让小助手来做。" });
        assert.equal(c[1].parts[1].functionCall.name, "delegate_to_agent");
        assert.equal(c[1].parts[1].functionCall.id, "fc-9");
        assert.deepEqual(c[1].parts[1].functionCall.args, { ...args, kind: "make" }); // 后端会补上 kind（默认 make）
        assert.equal(c[1].parts[1].thoughtSignature, "skip_thought_signature_validator");
        assert.equal(c[2].role, "user");
        assert.equal(c[2].parts[0].functionResponse.id, "fc-9");
        assert.equal(c[2].parts[0].functionResponse.response.status, "done");
      });
    },
  );
});

await check("没有 id 的函数调用也能处理（自己编一个）", async () => {
  await withFetch([sse({ candidates: [{ content: { parts: [{ functionCall: { name: "delegate_to_agent", args: { task: "整理文件夹" } } }] }, finishReason: "STOP" }] })], async () => {
    const list = await events(await chat({ messages: [{ role: "user", content: "整理一下" }], provider: "gemini" }, geminiEnv));
    const confirm = list.find((e) => e.type === "agent_confirm");
    assert.match(confirm.call_id, /^gemini-/);
  });
});

await check("流中途出现 error 帧：翻成中文，报给网页", async () => {
  await withFetch([sse(textChunk("前半句"), { error: { code: 503, status: "UNAVAILABLE", message: "overloaded" } })], async () => {
    const list = await events(await chat({ messages: msgs, provider: "gemini" }, geminiEnv));
    assert.equal(list.at(-1).type, "error");
    assert.match(list.at(-1).error, /太忙/);
  });
});

await check("classifyGeminiError：地区报错各种写法都认得", () => {
  assert.equal(classifyGeminiError(400, JSON.stringify({ error: { code: 400, status: "FAILED_PRECONDITION", message: "User location is not supported for the API use." } })).kind, "region");
  assert.equal(classifyGeminiError(400, "User location is not supported for the API use without billing enabled.").kind, "region");
  assert.equal(classifyGeminiError(0, "").kind, "other");
});

await check("/api/health：只报有没有钥匙（布尔），不泄露钥匙", async () => {
  const get = (env) => worker.fetch(new Request("https://worker.test/api/health", { headers: { Origin: PAGES } }), { ...baseEnv, ...env });
  const both = await (await get({ XAI_API_KEY: "xai-secret-1", GEMINI_API_KEY: KEY })).text();
  assert.ok(!both.includes(KEY) && !both.includes("xai-secret-1"));
  const j = JSON.parse(both);
  assert.deepEqual(j.providers, { grok: true, gemini: true });
  assert.equal(j.models.gemini, "gemini-4-hydrogen");
  const onlyGrok = await (await get({ XAI_API_KEY: "x" })).json();
  assert.deepEqual(onlyGrok.providers, { grok: true, gemini: false });
  const none = await (await get({})).json();
  assert.deepEqual(none.providers, { grok: false, gemini: false });
  assert.equal(none.mock, true);
});

console.log(failed ? `\n${failed} 项失败` : "\nGemini：全部通过");
process.exit(failed ? 1 : 0);
