// 电脑上做事必须真的派活：识别、漏调用时重试、确认流程仍在。不需要真钥匙。
import assert from "node:assert/strict";
import worker, { DELEGATE_TOOL, mockDelegate } from "./src/index.js";
import { HELPER } from "./persona.js";
import { computerDelegateRequest, explicitComputerTask } from "./src/delegate.js";

const ORIGIN = "http://127.0.0.1:5500";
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

function request(path, body) {
  return new Request("https://worker.test" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify(body),
  });
}

async function readEvents(response) {
  const text = await response.text();
  return text
    .split("\n\n")
    .map((frame) => frame.trim())
    .filter(Boolean)
    .map((frame) => JSON.parse(frame.replace(/^data:\s*/, "")));
}

function grokSse(frames) {
  const sse = frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join("");
  return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function grokText(text) {
  return grokSse([
    { type: "response.output_item.added", item: { type: "message" } },
    { type: "response.output_text.delta", delta: text },
    { type: "response.completed", response: { output: [] } },
  ]);
}

function grokDelegate(text, task) {
  const call = {
    type: "function_call",
    call_id: "call_steam",
    name: "delegate_to_agent",
    arguments: JSON.stringify({ task, kind: "make" }),
  };
  return grokSse([
    { type: "response.output_item.added", item: { type: "message" } },
    { type: "response.output_text.delta", delta: text },
    { type: "response.output_item.done", item: call },
    { type: "response.completed", response: { output: [call] } },
  ]);
}

function geminiSse(...chunks) {
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""), {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

console.log("识别哪些话是明确要求在电脑上做事");
await check("关闭 Steam、做 PPT、跑命令算；闲聊、提问、已经关掉了不算", () => {
  assert.equal(explicitComputerTask("试一下关闭我的steam"), true);
  assert.equal(explicitComputerTask("帮我关掉微信"), true);
  assert.equal(explicitComputerTask("退出 Chrome"), true);
  assert.equal(explicitComputerTask("帮我做一个三页的关于光合作用的PPT"), true);
  assert.equal(explicitComputerTask("帮我整理桌面"), true);
  assert.equal(explicitComputerTask("今天好累"), false);
  assert.equal(explicitComputerTask("Steam 好玩吗"), false);
  assert.equal(explicitComputerTask("怎么关闭 Steam"), false);
  assert.equal(explicitComputerTask("我把steam关了"), false);
  assert.equal(explicitComputerTask("关闭这个话题"), false);
  assert.equal(explicitComputerTask("早上好"), false);
  assert.equal(explicitComputerTask("这道题怎么做：2x+3=7"), false);
});

await check("追问关了吗时，要能接上前面那句关 Steam", () => {
  const hit = computerDelegateRequest([
    { role: "user", content: "试一下关闭我的steam" },
    { role: "assistant", content: "行，我让小助手去关。" },
    { role: "user", content: "你关了吗" },
  ]);
  assert.equal(hit.kind, "make");
  assert.match(hit.task, /steam/i);
  assert.equal(computerDelegateRequest([{ role: "user", content: "再试一次" }]), null);
  assert.equal(
    computerDelegateRequest([
      { role: "user", content: "今天好累" },
      { role: "assistant", content: "那先歇一会儿。" },
      { role: "user", content: "再试一次" },
    ]),
    null,
  );
});

await check("工具说明写了关闭程序，也写了确认卡片在聊天网页里", () => {
  assert.match(DELEGATE_TOOL.description, /关闭或退出程序/);
  assert.match(DELEGATE_TOOL.description, /聊天网页/);
  assert.match(DELEGATE_TOOL.description, /真的调用/);
  assert.match(HELPER, /关闭或退出程序也算在电脑上做事/);
  assert.match(HELPER, /答应了就要真的调用派活工具/);
});

console.log("Grok：漏调用时重试，确认卡片仍要等他点");
await check("关闭 Steam 时模型只口头答应，后端会强制再请求一次并送出确认事件", async () => {
  const original = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (bodies.length === 1) return grokText("行，我让小助手去关。你电脑上会先弹出确认，点了才会动手。");
    return grokDelegate("行，我让小助手去关。聊天里会先出确认卡片。", "关闭用户电脑上的 Steam");
  };
  try {
    const response = await worker.fetch(
      request("/api/chat", { messages: [{ role: "user", content: "试一下关闭我的steam" }] }),
      { XAI_API_KEY: "sk-test-secret" },
    );
    const events = await readEvents(response);
    const text = events.filter((event) => event.type === "delta").map((event) => event.text).join("");
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].tool_choice, undefined);
    assert.deepEqual(bodies[1].tool_choice, { type: "function", name: "delegate_to_agent" });
    assert.equal(bodies[1].tools.length, 1);
    assert.equal(bodies[1].tools[0].name, "delegate_to_agent");
    assert.match(bodies[1].input.at(-1).content, /必须调用 delegate_to_agent/);
    assert.equal(text.includes("你电脑上会先弹出确认"), false);
    assert.match(text, /确认卡片/);
    const confirm = events.find((event) => event.type === "agent_confirm");
    assert.ok(confirm);
    assert.equal(confirm.kind, "make");
    assert.match(confirm.task, /Steam/);
    assert.equal(events.at(-1).type, "done");
  } finally {
    globalThis.fetch = original;
  }
});

await check("第一轮已经调用派活工具时，不再重试", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return grokDelegate("好呀，交给小助手。", "关闭 Steam");
  };
  try {
    const response = await worker.fetch(
      request("/api/chat", { messages: [{ role: "user", content: "试一下关闭我的steam" }] }),
      { XAI_API_KEY: "sk-test-secret" },
    );
    const events = await readEvents(response);
    assert.equal(calls, 1);
    assert.equal(events.filter((event) => event.type === "agent_confirm").length, 1);
  } finally {
    globalThis.fetch = original;
  }
});

await check("普通闲聊不会因为没派活就重试", async () => {
  const original = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return grokText("那先歇一会儿。");
  };
  try {
    const response = await worker.fetch(
      request("/api/chat", { messages: [{ role: "user", content: "今天好累" }] }),
      { XAI_API_KEY: "sk-test-secret" },
    );
    const events = await readEvents(response);
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].tool_choice, undefined);
    assert.equal(events.some((event) => event.type === "agent_confirm"), false);
    assert.equal(events.filter((event) => event.type === "delta").map((event) => event.text).join(""), "那先歇一会儿。");
  } finally {
    globalThis.fetch = original;
  }
});

await check("重试后仍不调用工具时，也要给出确认卡片，不能假装已经做完", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => grokText("这次我真的把任务发出去了。");
  try {
    const response = await worker.fetch(
      request("/api/chat", { messages: [{ role: "user", content: "试一下关闭我的steam" }] }),
      { XAI_API_KEY: "sk-test-secret" },
    );
    const events = await readEvents(response);
    const text = events.filter((event) => event.type === "delta").map((event) => event.text).join("");
    assert.equal(text.includes("发出去了"), false);
    const confirm = events.find((event) => event.type === "agent_confirm");
    assert.ok(confirm);
    assert.equal(confirm.kind, "make");
    assert.match(confirm.task, /steam/i);
    assert.equal(JSON.parse(confirm.pending.arguments).kind, "make");
  } finally {
    globalThis.fetch = original;
  }
});

await check("小助手做完后续接时，不会再强制派一次活", async () => {
  const original = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return grokText("已经关掉了。");
  };
  try {
    const response = await worker.fetch(
      request("/api/chat", {
        messages: [{ role: "user", content: "试一下关闭我的steam" }],
        toolResult: {
          call_id: "call_steam",
          name: "delegate_to_agent",
          arguments: JSON.stringify({ task: "关闭 Steam", kind: "make" }),
          preamble: "行，我让小助手去关。",
          output: JSON.stringify({ status: "done", answer: "已退出 Steam" }),
        },
      }),
      { XAI_API_KEY: "sk-test-secret" },
    );
    await readEvents(response);
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].tool_choice, undefined);
  } finally {
    globalThis.fetch = original;
  }
});

await check("演示模式里关闭 Steam 也会先出确认卡片", async () => {
  const first = await worker.fetch(
    request("/api/chat", { messages: [{ role: "user", content: "试一下关闭我的steam" }] }),
    { MOCK_DELAY_MS: "0" },
  );
  const confirm = (await readEvents(first)).find((event) => event.type === "agent_confirm");
  assert.ok(confirm);
  assert.equal(confirm.kind, "make");
  assert.equal(mockDelegate({ messages: [{ role: "user", content: "今天好累" }] }), null);
});

console.log("Gemini：同样的漏调用也会重试");
await check("Gemini 口头答应关 Steam 时，会带着必须调用派活工具的设置再请求一次", async () => {
  const original = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    if (bodies.length === 1) {
      return geminiSse(
        { candidates: [{ content: { role: "model", parts: [{ text: "行，我让小助手去关。你电脑上会先弹出确认。" }] }, finishReason: "STOP" }] },
      );
    }
    return geminiSse({
      candidates: [{
        content: {
          role: "model",
          parts: [
            { text: "行，确认卡片在聊天里。" },
            { functionCall: { id: "fc-steam", name: "delegate_to_agent", args: { task: "关闭 Steam", kind: "make" } } },
          ],
        },
        finishReason: "STOP",
      }],
    });
  };
  try {
    const response = await worker.fetch(
      request("/api/chat", { provider: "gemini", messages: [{ role: "user", content: "试一下关闭我的steam" }] }),
      { GEMINI_API_KEY: "gemini-test-secret" },
    );
    const events = await readEvents(response);
    const text = events.filter((event) => event.type === "delta").map((event) => event.text).join("");
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1].toolConfig.functionCallingConfig.mode, "ANY");
    assert.deepEqual(bodies[1].toolConfig.functionCallingConfig.allowedFunctionNames, ["delegate_to_agent"]);
    assert.equal(text.includes("你电脑上会先弹出确认"), false);
    const confirm = events.find((event) => event.type === "agent_confirm");
    assert.ok(confirm);
    assert.equal(confirm.call_id, "fc-steam");
    assert.equal(confirm.kind, "make");
  } finally {
    globalThis.fetch = original;
  }
});

if (failed) {
  console.error("\n" + failed + " 项没过");
  process.exit(1);
}
console.log("\n全部通过");
