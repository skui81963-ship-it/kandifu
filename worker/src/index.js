// 聊天后端入口。
// 浏览器把聊天和角色卡发到这里。钥匙只在服务器上，用来问 xAI。
// 没有钥匙时自动走演示模式，方便在自己电脑上看界面。

import { buildSystemPrompt, normalizeCard } from "../persona.js";
import { handleTts, ttsConfigured, ttsEnabled, ttsDisabledResponse } from "../tts.js";
import { handleFitness, healthTokenBypass, fitnessGlance } from "../fitness.js";
import { handleV2, afterChat, cloudReady } from "./v2.js";
import { pushReady } from "./push.js";
import { runTick } from "./proactive.js";
import { handleAgentJobs, cleanupAgentJobs, cleanSubdir } from "./agentjobs.js";
import { handleAgentFiles, cleanupAgentFiles } from "./agentfiles.js";
import { commitChatTurn, handleMind, lookupForTurn, prepareMindContext, runNightlyDream } from "./mindstore.js";
import { rememberHisStatus } from "./hisstatus.js";
import { handleGlance, runGlance } from "./glancestore.js";
import { cleanupGlanceFrames, handleGlanceFrames } from "./glanceframes.js";
import { createSpeechGate } from "./mind.js";
import {
  buildGeminiBody,
  classifyGeminiError,
  geminiEndMessage,
  geminiModel,
  geminiReady,
  geminiUrl,
  handleGeminiFrame,
  newGeminiFlow,
  normalizeProvider,
  toGeminiContents,
  withFunctionResult,
} from "./gemini.js";
import { IMAGE_MARK, MAX_IMAGE_BODY, TOO_BIG_IMAGE, buildMockImageReply, pickLatestImage, withImage } from "../image.js";
import { handleStudio, studioForPrompt } from "./studio.js";
import { handleCard } from "./card.js";
import { handleChatLog } from "./chatlog.js";
import {
  DELEGATE_RETRY_NOTE,
  FORCE_DELEGATE_CHOICE,
  computerDelegateRequest,
  delegateCallReady,
} from "./delegate.js";

// 允许哪些网页来调用后端：由 wrangler.toml 里的 ALLOWED_ORIGINS 决定（逗号隔开）。
// 没写这个变量时，只允许自己电脑上的 5500 端口。
const DEFAULT_ORIGINS = "http://127.0.0.1:5500,http://localhost:5500";
let allowedOrigins = DEFAULT_ORIGINS.split(",");

function configure(env) {
  const list = String((env && env.ALLOWED_ORIGINS) || DEFAULT_ORIGINS)
    .split(",")
    .map((item) => item.trim().replace(/\/$/, ""))
    .filter(Boolean);
  allowedOrigins = list;
}

// 让她把「在你电脑上做事」的活交给本机小助手。
// 后端自己什么都不执行：只把她想派的活交给网页，等你点了确认、小助手做完，
// 网页再把结果送回来，她接着说话。
export const DELEGATE_TOOL = {
  type: "function",
  name: "delegate_to_agent",
  description:
    "把事情交给用户电脑上的小助手（Cherry Studio 里的 AI 助手，能解题、写代码、查报错、做 PPT、写和改文件、运行命令、关闭或退出程序）。" +
    "kind=ask：用户问学习或工作上的具体问题（解题、作业、代码、报错、工作任务）时用，小助手只回答问题，不用用户确认，直接发出去。" +
    "kind=make：用户明确请你在他电脑上做出或处理某样东西时用，例如做 PPT、写文档、改文件、整理文件夹、运行命令、关闭或退出程序；关闭或退出程序也算在电脑上做事。" +
    "确认卡片出现在聊天网页里，由他在网页上点确认，不是电脑上的系统弹窗。确认后才会执行。" +
    "答应了就要真的调用这个工具，不要只口头说已经发出去了。" +
    "闲聊、情绪和日常的话都不要用。" +
    "结果里 status 为 queued_offline 表示用户在手机上确认了，但家里电脑没开，任务在排队，电脑开了会自动做；" +
    "late 为 true 表示是之前排队的任务现在才做完。",
  parameters: {
    type: "object",
    properties: {
      task: {
        type: "string",
        description:
          "交给小助手的完整任务说明，用简体中文写清楚：要做什么、文件类型和文件名、内容和页数要求。" +
          "文件保存在这次指定的文件夹里。不要写用户的隐私信息。",
      },
      subdir: {
        type: "string",
        description:
          "可选。不写时从他的用户文件夹开始（C:\\Users\\devogreen）。" +
          "相对路径例如 ppt，仍在 kandifu-tasks 里。" +
          "也可以写他电脑上已有的绝对路径，例如 C:\\Users\\devogreen、D:\\资料、W:\\share。不要用 ..。",
      },
      kind: {
        type: "string",
        enum: ["ask", "make"],
        description: "ask：只回答学习或工作上的问题（不用确认）；make：在电脑上做出或改动东西，包括关闭或退出程序（要用户在聊天网页上确认）。不写时按 make。",
      },
    },
    required: ["task"],
  },
};

// 她想关心他的身体、睡眠或运动时，自己看一眼最近 7 天。后端现查，不用他确认，也不把数字放进每轮提示。
export const GLANCE_TOOL = {
  type: "function",
  name: "glance_fitness",
  description:
    "看一眼他最近 7 天的运动记录（Apple Watch 同步的步数、睡眠、锻炼和具体运动）。只在你想关心他的身体、睡眠或运动时调用。不要每轮都调用，也不要为了闲聊调用。看完不要把数字念成报告，最多自然提一两点；不想提就不要提。不要评判身材，不要催他练，不要做医疗诊断。",
  parameters: {
    type: "object",
    properties: {},
  },
};

export const RECALL_TOOL = {
  type: "function",
  name: "recall_memory",
  description:
    "主动翻旧事。低价值记忆平时不会主动出现，只有这样翻才能看到。可以按话题或记忆编号查找。不要每轮都调用。",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "想找回的话题或事情" },
      id: { type: "string", description: "记忆编号。知道编号时优先用这个。" },
    },
  },
};

export const ORIGINAL_TOOL = {
  type: "function",
  name: "read_original",
  description: "按原文编号读当时的原话。原文只读，不能改写。有疑问时再翻，不要每轮都把全部原文要来。",
  parameters: {
    type: "object",
    properties: {
      sourceIds: {
        type: "array",
        items: { type: "string" },
        description: "原文编号列表",
      },
    },
    required: ["sourceIds"],
  },
};

async function glanceOutput(env) {
  const text = await fitnessGlance(env);
  return text || "最近 7 天没有运动记录。不要编造数字。";
}

async function lookupOutput(env, lookup) {
  let args = {};
  try {
    args = JSON.parse((lookup && lookup.arguments) || "{}");
  } catch {
    args = {};
  }
  if (lookup && lookup.name === "read_original") {
    return lookupForTurn(env, { sourceIds: Array.isArray(args.sourceIds) ? args.sourceIds : [] });
  }
  return lookupForTurn(env, { query: String(args.query || ""), id: String(args.id || "") });
}

function parseDelegateArgs(raw) {
  let args = {};
  try {
    args = typeof raw === "string" ? JSON.parse(raw || "{}") : raw || {};
  } catch {
    args = {};
  }
  const task = String(args.task || "").trim().slice(0, 4000);
  const cleaned = cleanSubdir(typeof args.subdir === "string" ? args.subdir : "");
  const kind = args.kind === "ask" ? "ask" : "make";
  return { task, subdir: cleaned === null ? "" : cleaned, kind };
}

// 网页送回来的「小助手结果」。只接受我们自己发出去的那种工具调用。
function normalizeToolResult(value) {
  if (!value || typeof value !== "object") return null;
  const callId = String(value.call_id || "").slice(0, 200);
  if (!callId || value.name !== "delegate_to_agent") return null;
  const args = parseDelegateArgs(value.arguments);
  if (!args.task) return null;
  return {
    call_id: callId,
    arguments: JSON.stringify(args),
    preamble: String(value.preamble || "").slice(0, 2000).trim(),
    output: String(value.output || "").slice(0, 8000),
  };
}

// 续上被确认框打断的那一轮：先放她当时说的话和工具调用，再放工具结果。
export function resumeItems(toolResult) {
  const items = [];
  if (toolResult.preamble) items.push({ role: "assistant", content: toolResult.preamble });
  items.push({
    type: "function_call",
    call_id: toolResult.call_id,
    name: "delegate_to_agent",
    arguments: toolResult.arguments,
  });
  items.push({ type: "function_call_output", call_id: toolResult.call_id, output: toolResult.output });
  return items;
}

// 浏览器发来的 Origin 必须在名单里。
// 注意：这只能拦住「别的网页」，拦不住别人直接用 curl 调用。真正的锁是访问口令。
function isAllowedOrigin(origin) {
  return allowedOrigins.includes(origin);
}

function corsHeaders(origin) {
  const headers = {
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Access-Code, X-Health-Token",
    "Access-Control-Max-Age": "86400",
  };
  if (origin && isAllowedOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

// 访问口令：设置了 ACCESS_CODE 这个 Secret 以后，除健康检查外的 /api/* 都要带对口令。
// 先把两边都变成固定长度的 SHA-256 再逐字节比，比较时间和对了几位无关。
async function digest(text) {
  const bytes = new TextEncoder().encode(String(text));
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

export async function codeMatches(given, expected) {
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(origin),
    },
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeDetail(text, key) {
  let detail = String(text || "").slice(0, 300);
  if (key) detail = detail.split(key).join("[已隐藏]");
  return detail;
}

// 只留下用户和搭档的话。前端如果偷偷塞一条 system，这里丢掉。
// 人设由「固定安全底线 + 用户自己的角色卡」组成，不由一条外来的 system 决定。
function sanitizeMessages(list) {
  return sanitizeTurn(list).messages;
}

function sanitizeTurn(list) {
  const messages = [];
  const records = [];
  if (!Array.isArray(list)) return { messages, records };
  let index = 0;
  for (const message of list.slice(-20)) {
    if (!message || (message.role !== "user" && message.role !== "assistant")) continue;
    // 撤回过的话不再进模型上下文。已经生成的回复仍按原文留下。
    if (message.retracted === true) continue;
    let content = String(message.content || "").slice(0, 4000).trim();
    // 带图的发言：图本身只在最后一轮才真的发给 xAI（见 image.js），这里只留文字或占位。
    if (!content && message.image) content = IMAGE_MARK;
    if (!content) continue;
    messages.push({ role: message.role, content });
    const id = String(message.id || "").slice(0, 80);
    const createdAt = Number(message.createdAt) || Date.now();
    if (id) records.push({ id, role: message.role, content, createdAt, hasImage: Boolean(message.image) });
    index += 1;
  }
  void index;
  return { messages, records };
}

function normalizeContext(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value;
}

function mockNames(payload) {
  const card = normalizeCard(payload.card || (payload.context && payload.context.card));
  return {
    name: (card && card.name) || "",
    user: (card && card.userName) || "你",
  };
}

// 演示回复。没有真钥匙时，界面仍然能走完聊天、记忆和笔记。
// 如果请求里带了角色卡，演示回复会用卡上的名字，方便检查导入是否生效。
const MOCK_DELEGATE = /(做|写|生成).{0,12}(PPT|ppt|幻灯片|文档|表格)|改.{0,6}文件|(跑|运行).{0,4}命令/;
// 演示：学习或工作上的问题（交给小助手回答，不用确认）。
const MOCK_ASK = /这道题|这题|帮我(解|算)|作业题|怎么解|工作上(的)?问题/;

// 演示模式下也走一遍「派活 → 确认 → 汇报」，方便不花钱检查界面。
export function mockDelegate(payload) {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const last = [...messages].reverse().find((message) => message.role === "user");
  const text = String(last?.content || "").trim();
  if (MOCK_ASK.test(text)) return { call_id: "mock-" + Date.now(), task: text.slice(0, 400), subdir: "", kind: "ask" };
  const computer = computerDelegateRequest(messages);
  if (computer) return { call_id: "mock-" + Date.now(), task: computer.task, subdir: "", kind: "make" };
  if (!MOCK_DELEGATE.test(text)) return null;
  return { call_id: "mock-" + Date.now(), task: text.slice(0, 400), subdir: "", kind: "make" };
}

export function buildMockResumeReply(toolResult) {
  let result = {};
  try {
    result = JSON.parse(toolResult.output);
  } catch {}
  let kind = "make";
  try {
    kind = JSON.parse(toolResult.arguments || "{}").kind === "ask" ? "ask" : "make";
  } catch {}
  if (kind === "ask") {
    // 演示用的中性文字；真回复由模型按角色卡的口吻转述。
    if (result.status === "queued_offline") return "[演示] 家里电脑上的小助手现在没开，问题先排着，电脑开了会自动处理。";
    if (result.status === "declined") return "[演示] 好，这个问题先不问了。";
    if (result.status !== "done") return `[演示] 小助手那边没答上来：${result.error || "不知道哪里卡住了"}。`;
    return `[演示] 小助手的回答要点：${String(result.answer || "（没有内容）").slice(0, 200)}`;
  }
  if (result.status === "declined") return "好，那就先不动你电脑上的东西。想做的时候再叫我。";
  if (result.status === "queued_offline") return "家里电脑好像没开，小助手那边没人接。我先把这件事排着，电脑一开就会做；不想等了就在卡片上点取消。";
  if (result.status !== "done") return `小助手那边没做成：${result.error || "不知道哪里卡住了"}。我们等会儿再试一次？`;
  const files = (result.files && result.files.created) || [];
  const where = files.length ? `放在 ${result.workspace || "工作区"} 里的 ${files.join("、")}` : `在 ${result.workspace || "工作区"} 里`;
  return `做好啦，${where}。打开看看，哪里不满意告诉我。`;
}

export function buildMockReply(payload) {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const last = [...messages].reverse().find((message) => message.role === "user");
  const text = String(last?.content || "").trim();
  const intent = payload.context && payload.context.intent;
  const { name, user } = mockNames(payload);
  const hello = user === "你" ? "你好" : user;
  const intro = name ? `${hello}，我是${name}。` : `${hello}。`;

  // 演示：学习专注模式（中性文字，真回复由模型按角色卡来说）。
  const focus = payload.context && payload.context.focus;
  if (focus && focus.ended && focus.ended.justNow) return "[演示] 这次专注结束了。这次有什么收获？";
  if (focus && focus.ended && text && !/开始|结束/.test(text)) {
    return `[演示] 收到，这是你这次的收获。\n\n[[focus_note:${text.replace(/\s+/g, " ").replace(/\]\]/g, "").slice(0, 80)}]]`;
  }
  if (/(开始|进入)(学习)?专注/.test(text) && !(focus && focus.active)) return "[演示] 好，开始学习专注。\n\n[[focus:start]]";
  if (/结束(学习)?专注|学完了/.test(text) && focus && focus.active) return "[演示] 好，结束学习专注。这次有什么收获？\n\n[[focus:end]]";
  if (intent === "quiz") {
    return `${hello}，小测验开始，一次只问一题。\n\n第一题：HTML 和 CSS，谁负责内容，谁负责打扮？用你自己的话说。\n\n答完我再出下一题，先别翻笔记。`;
  }
  if (/不想活|自杀|自伤|伤害自己/.test(text)) {
    return "我在。先不开玩笑。\n\n我听到了。你愿意说多少都可以，我不急着讲道理。我就在这儿陪着你。\n\n如果愿意的话，也可以再找一个你信任的真人说一声，或者拨打中国大陆心理援助热线 12356。";
  }
  if (/难过|伤心|崩溃|难受|想哭/.test(text)) {
    return "我在。先不开玩笑。\n\n你不用马上变好。想说就说，想安静也行。\n\n等你缓一点，再告诉我：想一起想办法，还是先聊点别的？";
  }
  if (/bug|报错|分号/.test(text)) {
    return "先别急，我们一行一行看。\n\n先看报错里的文件名和行号。很多时候，是上一句没写完。把报错原文贴过来。";
  }
  if (/早安|早上好/.test(text)) {
    return `${hello}，早上好。${name ? "我是" + name + "。" : ""}吃早饭了没？`;
  }
  // 演示「提醒」：在本地时间上加 2 分钟，按真回复的格式写标记。
  if (/提醒我/.test(text)) {
    const local = String((payload.context && payload.context.localNow) || "");
    const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/.exec(local);
    if (match) {
      const t = new Date(Date.UTC(+match[1], +match[2] - 1, +match[3], +match[4], +match[5] + 2));
      const pad = (n) => String(n).padStart(2, "0");
      const when = `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())} ${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`;
      const what = text.replace(/.*提醒我/, "").replace(/[。！!，,]+$/g, "").trim() || "看一眼手机";
      return `好，两分钟后叫你。\n\n[[remind:${when}|${what}|once]]`;
    }
  }
  if (/我喜欢|我的爱好|记住我/.test(text)) {
    const fact = text.replace(/\s+/g, " ").slice(0, 40);
    return `记下了。\n\n[[memory:${fact}]]`;
  }
  if (/什么是|讲讲|怎么|HTML|CSS|JavaScript|网页/.test(text)) {
    return [
      `${intro}我们用一家小店来理解。`,
      "",
      "HTML 是货架和商品，负责「这里有什么」。CSS 是装修和灯光，负责「好不好看」。JavaScript 是店员，负责「你一按它就动」。",
      "",
      "先问一个小问题：这个聊天框，你觉得更像货架、装修，还是店员？",
      "",
      "想对照原文可以看 [MDN 网页入门](https://developer.mozilla.org/zh-CN/docs/Learn)。",
      "",
      "[[note:前端三件套|HTML 管结构，CSS 管样子，JavaScript 管行为。小店：货架、装修、店员。|https://developer.mozilla.org/zh-CN/docs/Learn]]",
    ].join("\n");
  }
  return `${intro}今天想聊点什么？`;
}

function citationsIn(text) {
  const found = [];
  const pattern = /https?:\/\/[^\s)\]]+/g;
  let match = pattern.exec(text);
  while (match) {
    const url = match[0].replace(/[，。]+$/g, "");
    if (!found.includes(url)) found.push(url);
    match = pattern.exec(text);
  }
  return found;
}

function chunkText(text, size) {
  const chars = Array.from(text);
  const chunks = [];
  for (let i = 0; i < chars.length; i += size) {
    chunks.push(chars.slice(i, i + size).join(""));
  }
  return chunks.length ? chunks : [""];
}

function sseResponse(origin, run, mindCtx) {
  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      const send = (obj) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
      };
      const gate = createSpeechGate();
      const capture = { raw: "" };
      let doneEvent = null;
      // 动作括号和记忆球、心情标记在送出去之前拿掉。别的 [[标记]] 仍交给网页。
      const speak = (event) => {
        if (!event) return;
        if (event.type === "reset") {
          capture.raw = "";
          gate.reset();
          send(event);
          return;
        }
        if (event.type === "delta") {
          const text = String(event.text || "");
          capture.raw += text;
          const piece = gate.push(text);
          if (piece) send({ type: "delta", text: piece });
          return;
        }
        if (event.type === "done") {
          doneEvent = event;
          return;
        }
        send(event);
      };
      try {
        await run(speak);
        const tail = gate.flush();
        if (tail) send({ type: "delta", text: tail });
        if (mindCtx && mindCtx.env) {
          try {
            await commitChatTurn(mindCtx.env, capture.raw, mindCtx.recallIds, Date.now(), {
              messages: mindCtx.records || [],
              sourceIds: mindCtx.sourceIds || [],
              card: mindCtx.card || null,
            });
          } catch (err) {
            console.log("mind", err && err.message);
          }
        }
        if (doneEvent) send(doneEvent);
      } catch (err) {
        const message = err && err.message ? err.message : "回复中断了。";
        send({ type: "error", error: message });
      } finally {
        controller.close();
      }
    },
  });
  return new Response(stream, {
    headers: {
      ...corsHeaders(origin),
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
    },
  });
}

async function streamMock(payload, env, send) {
  if (!payload.toolResult && !payload.hasImage) {
    const call = mockDelegate(payload);
    if (call) {
      const preamble = call.kind === "ask" ? "[演示] 这个问题交给小助手。" : "好呀，这个我让小助手来做。";
      send({ type: "delta", text: preamble });
      send({
        type: "agent_confirm",
        call_id: call.call_id,
        task: call.task,
        subdir: call.subdir,
        kind: call.kind,
        pending: {
          call_id: call.call_id,
          name: "delegate_to_agent",
          arguments: JSON.stringify({ task: call.task, subdir: call.subdir, kind: call.kind }),
          preamble,
        },
      });
      send({ type: "done", citations: [] });
      return;
    }
  }
  const reply = payload.toolResult
    ? buildMockResumeReply(payload.toolResult)
    : payload.hasImage
      ? buildMockImageReply(payload)
      : buildMockReply(payload);
  const delay = Number(env.MOCK_DELAY_MS ?? 16);
  for (const piece of chunkText(reply, 8)) {
    send({ type: "delta", text: piece });
    if (delay > 0) await sleep(delay);
  }
  send({ type: "done", citations: citationsIn(reply) });
}

function extractCitations(response) {
  const urls = [];
  const push = (value) => {
    if (typeof value === "string" && /^https?:\/\//.test(value) && !urls.includes(value)) {
      urls.push(value);
    }
  };
  const citations = response && response.citations;
  if (Array.isArray(citations)) {
    for (const item of citations) {
      if (typeof item === "string") push(item);
      else if (item && typeof item.url === "string") push(item.url);
    }
  }
  const output = response && response.output;
  if (Array.isArray(output)) {
    for (const item of output) {
      if (!Array.isArray(item.content)) continue;
      for (const part of item.content) {
        if (!Array.isArray(part.annotations)) continue;
        for (const note of part.annotations) {
          push(note && (note.url || note.uri));
        }
      }
    }
  }
  return urls;
}

async function handleFrame(frame, send, setCitations, flow) {
  const data = frame
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("");
  if (!data || data === "[DONE]") return;
  let event;
  try {
    event = JSON.parse(data);
  } catch {
    return;
  }
  // 只把说出口的字送回去。思考过程不展示。
  if (event.type === "response.output_text.delta" && event.delta) {
    flow.sentText = true;
    flow.text += String(event.delta);
    send({ type: "delta", text: String(event.delta) });
    return;
  }
  // 模型有时会在查资料前先说一句「我先核对一下」，查完再正式回答。
  // 这两段不能粘在一起，所以每当出现新的工具调用或新的一条消息，
  // 就让网页丢掉前面已经收到的字，只留最后一条消息。
  if (event.type === "response.output_item.added") {
    const kind = String((event.item && event.item.type) || "");
    const isSearch = kind.includes("search");
    const isMessage = kind === "message";
    if (isSearch) send({ type: "status", text: "正在查资料…" });
    if ((isSearch || isMessage) && flow.sentText) {
      send({ type: "reset" });
      flow.sentText = false;
      flow.text = "";
    }
    if (kind === "function_call") rememberCall(event.item, flow);
    return;
  }
  if (event.type === "response.output_item.done" && event.item && event.item.type === "function_call") {
    rememberCall(event.item, flow);
    return;
  }
  if (event.type === "response.completed") {
    setCitations(extractCitations(event.response));
    const output = event.response && event.response.output;
    if (Array.isArray(output)) {
      for (const item of output) if (item && item.type === "function_call") rememberCall(item, flow);
    }
    return;
  }
  if (event.type === "error" || event.error) {
    const message = (event.error && event.error.message) || event.message || "xAI 返回了错误";
    throw new Error(message);
  }
}

function rememberCall(item, flow) {
  if (!item || !item.call_id) return;
  if (item.name === "glance_fitness") {
    if (flow.glance && flow.glance.call_id === item.call_id && !item.arguments) return;
    if (flow.glance && flow.glance.call_id !== item.call_id) return;
    flow.glance = { call_id: String(item.call_id) };
    return;
  }
  if (item.name === "recall_memory" || item.name === "read_original") {
    if (flow.lookup && flow.lookup.call_id === item.call_id && !item.arguments) return;
    if (flow.lookup && flow.lookup.call_id !== item.call_id) return;
    flow.lookup = { call_id: String(item.call_id), name: item.name, arguments: String(item.arguments || "") };
    return;
  }
  if (item.name !== "delegate_to_agent") return;
  // 流式时工具调用是一整块到的；如果先到的那次 arguments 还是空的，后面完整的会覆盖。
  if (flow.call && flow.call.call_id === item.call_id && !item.arguments) return;
  if (flow.call && flow.call.call_id !== item.call_id) return; // 一次只派一件活
  flow.call = { call_id: String(item.call_id), arguments: String(item.arguments || "") };
}

function grokDelegateReady(flow) {
  return delegateCallReady(flow && flow.call, parseDelegateArgs);
}

async function readSseFrames(upstream, onFrame) {
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r/g, "");
    const frames = buffer.split("\n\n");
    buffer = frames.pop() || "";
    for (const frame of frames) await onFrame(frame);
  }
  if (buffer.trim()) await onFrame(buffer);
}

async function readGrokCapture(upstream) {
  const events = [];
  const send = (event) => events.push(event);
  let citations = [];
  const flow = { sentText: false, text: "", call: null, glance: null, lookup: null };
  await readSseFrames(upstream, (frame) => handleFrame(frame, send, (next) => {
    citations = next;
  }, flow));
  return { events, flow, citations };
}

function replayEvents(events, send) {
  for (const event of events) send(event);
}

function sendDelegateConfirm(flow, send) {
  const args = parseDelegateArgs(flow.call.arguments);
  if (!args.task) return false;
  send({
    type: "agent_confirm",
    call_id: flow.call.call_id,
    task: args.task,
    subdir: args.subdir,
    kind: args.kind,
    pending: {
      call_id: flow.call.call_id,
      name: "delegate_to_agent",
      arguments: JSON.stringify(args),
      preamble: flow.text.trim().slice(0, 2000),
    },
  });
  return true;
}

function sendFallbackConfirm(request, send) {
  const call_id = "retry-" + Date.now();
  const args = { task: request.task, subdir: "", kind: "make" };
  send({
    type: "agent_confirm",
    call_id,
    task: args.task,
    subdir: args.subdir,
    kind: args.kind,
    pending: {
      call_id,
      name: "delegate_to_agent",
      arguments: JSON.stringify(args),
      preamble: "",
    },
  });
}

async function postXai(env, body) {
  return fetch("https://api.x.ai/v1/responses", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.XAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

// 用户明确要求在电脑上做事时：先看这一轮有没有真的派活。
// 没有就丢掉口头答应，带着必须调用派活工具的设置再请求一次。确认流程不变。
async function guardedGrokTurn(upstream, send, model, cont, request) {
  const first = await readGrokCapture(upstream);
  if (grokDelegateReady(first.flow)) {
    replayEvents(first.events, send);
    sendDelegateConfirm(first.flow, send);
    send({ type: "done", citations: first.citations, provider: "grok", model });
    return;
  }
  let retry = null;
  try {
    retry = await postXai(cont.env, {
      ...cont.bodyBase,
      tools: [DELEGATE_TOOL],
      tool_choice: FORCE_DELEGATE_CHOICE,
      input: [...cont.input, { role: "system", content: DELEGATE_RETRY_NOTE }],
    });
  } catch {
    retry = null;
  }
  if (retry && retry.ok) {
    const second = await readGrokCapture(retry);
    if (grokDelegateReady(second.flow)) {
      replayEvents(second.events, send);
      sendDelegateConfirm(second.flow, send);
      send({ type: "done", citations: second.citations, provider: "grok", model });
      return;
    }
  }
  sendFallbackConfirm(request, send);
  send({ type: "done", citations: [], provider: "grok", model });
}

async function relayUpstream(upstream, send, model, cont) {
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let citations = [];
  const setCitations = (next) => {
    citations = next;
  };
  const flow = { sentText: false, text: "", call: null, glance: null, lookup: null };
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r/g, "");
    const frames = buffer.split("\n\n");
    buffer = frames.pop() || "";
    for (const frame of frames) {
      await handleFrame(frame, send, setCitations, flow);
    }
  }
  if (buffer.trim()) await handleFrame(buffer, send, setCitations, flow);
  // 她要看运动记录：后端自己查，再请模型接着说。同一轮只看一次。派活优先，这一轮就不看了。
  if (cont && cont.allowGlance && flow.glance && !flow.call) {
    const output = await glanceOutput(cont.env);
    const preamble = flow.text.trim().slice(0, 2000);
    const nextInput = [
      ...cont.input,
      ...(preamble ? [{ role: "assistant", content: preamble }] : []),
      { type: "function_call", call_id: flow.glance.call_id, name: "glance_fitness", arguments: "{}" },
      { type: "function_call_output", call_id: flow.glance.call_id, output },
    ];
    const tools = cont.tools.filter((tool) => tool.name !== "glance_fitness");
    let upstream2;
    try {
      upstream2 = await fetch("https://api.x.ai/v1/responses", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cont.env.XAI_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ...cont.bodyBase, tools, input: nextInput }),
      });
    } catch {
      upstream2 = null;
    }
    if (!upstream2 || !upstream2.ok) {
      if (!flow.sentText) throw new Error("这会儿没看成运动记录。");
      send({ type: "done", citations, provider: "grok", model });
      return;
    }
    await relayUpstream(upstream2, send, model, { ...cont, input: nextInput, tools, allowGlance: false, allowLookup: true });
    return;
  }
  if (cont && cont.allowLookup && flow.lookup && !flow.call) {
    const output = await lookupOutput(cont.env, flow.lookup);
    const preamble = flow.text.trim().slice(0, 2000);
    const nextInput = [
      ...cont.input,
      ...(preamble ? [{ role: "assistant", content: preamble }] : []),
      { type: "function_call", call_id: flow.lookup.call_id, name: flow.lookup.name, arguments: flow.lookup.arguments || "{}" },
      { type: "function_call_output", call_id: flow.lookup.call_id, output },
    ];
    const tools = cont.tools.filter((tool) => tool.name !== "recall_memory" && tool.name !== "read_original");
    let upstream2;
    try {
      upstream2 = await fetch("https://api.x.ai/v1/responses", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cont.env.XAI_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ...cont.bodyBase, tools, input: nextInput }),
      });
    } catch {
      upstream2 = null;
    }
    if (!upstream2 || !upstream2.ok) {
      if (!flow.sentText) throw new Error("这会儿没翻到旧事。");
      send({ type: "done", citations, provider: "grok", model });
      return;
    }
    await relayUpstream(upstream2, send, model, { ...cont, input: nextInput, tools, allowGlance: false, allowLookup: false });
    return;
  }
  if (flow.call) {
    const args = parseDelegateArgs(flow.call.arguments);
    if (args.task) {
      // 这一轮先停在这里。网页弹确认框，等结果回来再用 toolResult 接着问。
      send({
        type: "agent_confirm",
        call_id: flow.call.call_id,
        task: args.task,
        subdir: args.subdir,
        kind: args.kind,
        pending: {
          call_id: flow.call.call_id,
          name: "delegate_to_agent",
          arguments: JSON.stringify(args),
          preamble: flow.text.trim().slice(0, 2000),
        },
      });
    }
  }
  send({ type: "done", citations, provider: "grok", model });
}

// 先连上 xAI，确认没有报错，再开始往浏览器里推字。
// 这样钥匙失效时，网页能拿到明确的 JSON 错误，而不是一条半截的流。
async function openLive(messages, context, env, origin, toolResult, image, mindCtx) {
  const body = {
    // 看图默认也用 grok-4.7（官方文档里它支持图片输入）。想换成别的看图模型，设 XAI_VISION_MODEL。
    model: (image && env.XAI_VISION_MODEL) || env.XAI_MODEL || "grok-4.7",
    // 不把聊天存到 xAI 的服务器上。记录只留在用户自己的浏览器里。
    store: false,
    stream: true,
    reasoning: { effort: env.XAI_REASONING || "low" },
    tools: [
      {
        type: "web_search",
        user_location: {
          type: "approximate",
          country: "CN",
          timezone: "Asia/Shanghai",
        },
      },
      DELEGATE_TOOL,
      GLANCE_TOOL,
      RECALL_TOOL,
      ORIGINAL_TOOL,
    ],
    input: [
      { role: "system", content: buildSystemPrompt(context) },
      ...withImage(messages, image),
      ...(toolResult ? resumeItems(toolResult) : []),
    ],
  };

  let upstream;
  try {
    upstream = await fetch("https://api.x.ai/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.XAI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  } catch {
    return json({ error: "联系 xAI 失败了。等一下再试。" }, 502, origin);
  }

  if (!upstream.ok) {
    const detail = safeDetail(await upstream.text(), env.XAI_API_KEY);
    return json({ error: "暂时联系不上 xAI。", detail }, 502, origin);
  }
  const { input, ...bodyBase } = body;
  const force = !toolResult && computerDelegateRequest(messages);
  return sseResponse(
    origin,
    (send) =>
      force
        ? guardedGrokTurn(upstream, send, body.model, { env, input, tools: body.tools, bodyBase }, force)
        : relayUpstream(upstream, send, body.model, { env, input, tools: body.tools, bodyBase, allowGlance: true, allowLookup: true }),
    mindCtx,
  );
}

// ---- Gemini：和上面 Grok 那条路并排，人设、记忆、看图、派活都一样，只是换了模型 ----
async function relayGemini(upstream, send, env, cont) {
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  const flow = newGeminiFlow(env);
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r/g, "");
    const frames = buffer.split("\n\n");
    buffer = frames.pop() || "";
    for (const frame of frames) handleGeminiFrame(frame, send, flow);
  }
  if (buffer.trim()) handleGeminiFrame(buffer, send, flow);
  // 她要看运动记录：后端自己查，再请模型接着说。同一轮只看一次。派活优先。
  if (cont && cont.allowGlance && flow.glance && !flow.call) {
    const output = await glanceOutput(env);
    const contents = withFunctionResult(toGeminiContents(cont.messages, cont.image, cont.toolResult), {
      id: flow.glance.call_id,
      name: "glance_fitness",
      args: {},
      preamble: flow.text.trim().slice(0, 2000),
      output,
    });
    const nextBody = buildGeminiBody({
      system: cont.system,
      messages: cont.messages,
      image: cont.image,
      toolResult: cont.toolResult,
      env,
      delegateTool: DELEGATE_TOOL,
      extraTools: [RECALL_TOOL, ORIGINAL_TOOL],
      search: cont.search,
      safety: cont.safety,
    });
    nextBody.contents = contents;
    let upstream2;
    try {
      upstream2 = await fetch(geminiUrl(env), {
        method: "POST",
        headers: { "x-goog-api-key": env.GEMINI_API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify(nextBody),
      });
    } catch {
      upstream2 = null;
    }
    if (!upstream2 || !upstream2.ok) {
      if (!flow.sentText) throw new Error("这会儿没看成运动记录。");
      send({
        type: "done",
        citations: flow.citations,
        citationLabels: flow.labels,
        provider: "gemini",
        model: flow.modelVersion || geminiModel(env),
      });
      return;
    }
    await relayGemini(upstream2, send, env, { ...cont, allowGlance: false, allowLookup: true });
    return;
  }
  if (cont && cont.allowLookup && flow.lookup && !flow.call) {
    const output = await lookupOutput(env, flow.lookup);
    let args = {};
    try {
      args = JSON.parse(flow.lookup.arguments || "{}");
    } catch {
      args = {};
    }
    const contents = withFunctionResult(toGeminiContents(cont.messages, cont.image, cont.toolResult), {
      id: flow.lookup.call_id,
      name: flow.lookup.name,
      args,
      preamble: flow.text.trim().slice(0, 2000),
      output,
    });
    const nextBody = buildGeminiBody({
      system: cont.system,
      messages: cont.messages,
      image: cont.image,
      toolResult: cont.toolResult,
      env,
      delegateTool: DELEGATE_TOOL,
      glanceTool: GLANCE_TOOL,
      search: cont.search,
      safety: cont.safety,
    });
    nextBody.contents = contents;
    let upstream2;
    try {
      upstream2 = await fetch(geminiUrl(env), {
        method: "POST",
        headers: { "x-goog-api-key": env.GEMINI_API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify(nextBody),
      });
    } catch {
      upstream2 = null;
    }
    if (!upstream2 || !upstream2.ok) {
      if (!flow.sentText) throw new Error("这会儿没翻到旧事。");
      send({
        type: "done",
        citations: flow.citations,
        citationLabels: flow.labels,
        provider: "gemini",
        model: flow.modelVersion || geminiModel(env),
      });
      return;
    }
    await relayGemini(upstream2, send, env, { ...cont, allowGlance: false, allowLookup: false });
    return;
  }
  // 被 Google 的过滤器拦了、或者回复是空的：说清楚，不要让网页显示一句空话。
  const problem = geminiEndMessage(flow);
  if (problem) throw new Error(problem);
  if (flow.call) {
    const args = parseDelegateArgs(flow.call.arguments);
    if (args.task) {
      send({
        type: "agent_confirm",
        call_id: flow.call.call_id,
        task: args.task,
        subdir: args.subdir,
        kind: args.kind,
        pending: {
          call_id: flow.call.call_id,
          name: "delegate_to_agent",
          arguments: JSON.stringify(args),
          preamble: flow.text.trim().slice(0, 2000),
        },
      });
    }
  }
  send({
    type: "done",
    citations: flow.citations,
    citationLabels: flow.labels,
    provider: "gemini",
    model: flow.modelVersion || geminiModel(env),
  });
}

async function readGeminiCapture(upstream, env) {
  const events = [];
  const send = (event) => events.push(event);
  const flow = newGeminiFlow(env);
  await readSseFrames(upstream, (frame) => handleGeminiFrame(frame, send, flow));
  return { events, flow };
}

async function guardedGeminiTurn(upstream, send, env, cont, request) {
  const first = await readGeminiCapture(upstream, env);
  if (grokDelegateReady(first.flow)) {
    replayEvents(first.events, send);
    sendDelegateConfirm(first.flow, send);
    send({
      type: "done",
      citations: first.flow.citations,
      citationLabels: first.flow.labels,
      provider: "gemini",
      model: first.flow.modelVersion || geminiModel(env),
    });
    return;
  }
  const retryBody = buildGeminiBody({
    system: cont.system + "\n\n" + DELEGATE_RETRY_NOTE,
    messages: cont.messages,
    image: cont.image,
    toolResult: cont.toolResult,
    env,
    delegateTool: DELEGATE_TOOL,
    glanceTool: GLANCE_TOOL,
    search: false,
    safety: cont.safety,
    forceDelegate: true,
  });
  let retry = null;
  try {
    retry = await fetch(geminiUrl(env), {
      method: "POST",
      headers: { "x-goog-api-key": env.GEMINI_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify(retryBody),
    });
  } catch {
    retry = null;
  }
  if (retry && retry.ok) {
    const second = await readGeminiCapture(retry, env);
    if (grokDelegateReady(second.flow)) {
      replayEvents(second.events, send);
      sendDelegateConfirm(second.flow, send);
      send({
        type: "done",
        citations: second.flow.citations,
        citationLabels: second.flow.labels,
        provider: "gemini",
        model: second.flow.modelVersion || geminiModel(env),
      });
      return;
    }
  }
  sendFallbackConfirm(request, send);
  send({
    type: "done",
    citations: [],
    citationLabels: [],
    provider: "gemini",
    model: geminiModel(env),
  });
}

async function openGemini(request, messages, context, env, origin, toolResult, image, mindCtx) {
  if (!geminiReady(env)) {
    // 选了 Gemini 却没有钥匙：明说，不悄悄改成演示回复。
    return json(
      {
        error: "后端还没有放 Gemini 的钥匙，所以现在用不了 Gemini。先在设置里切回 Grok；要用 Gemini，需要把钥匙放进 Cloudflare 的保密设置（GEMINI_API_KEY）。",
        code: "gemini_no_key",
      },
      503,
      origin,
    );
  }
  const system = buildSystemPrompt(context);
  // 最多试 3 次，每次只改一个地方：
  // 1) 免费档没有 Google 联网搜索 → 去掉搜索重试；2) 模型不认 OFF/JAILBREAK → 换成老式 BLOCK_NONE 重试。
  const state = { search: env.GEMINI_SEARCH !== "off", safety: "off" };
  let last = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const body = buildGeminiBody({
      system,
      messages,
      image,
      toolResult,
      env,
      delegateTool: DELEGATE_TOOL,
      glanceTool: GLANCE_TOOL,
      extraTools: [RECALL_TOOL, ORIGINAL_TOOL],
      ...state,
    });
    let upstream;
    try {
      upstream = await fetch(geminiUrl(env), {
        method: "POST",
        // 钥匙放在请求头里，不放进网址。
        headers: { "x-goog-api-key": env.GEMINI_API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      return json({ error: "联系 Gemini 失败了。等一下再试。" }, 502, origin);
    }
    if (upstream.ok) {
      const force = !toolResult && computerDelegateRequest(messages);
      return sseResponse(
        origin,
        (send) =>
          force
            ? guardedGeminiTurn(
                upstream,
                send,
                env,
                {
                  system,
                  messages,
                  image,
                  toolResult,
                  safety: state.safety,
                },
                force,
              )
            : relayGemini(upstream, send, env, {
                allowGlance: true,
                allowLookup: true,
                system,
                messages,
                image,
                toolResult,
                search: state.search,
                safety: state.safety,
              }),
        mindCtx,
      );
    }
    const text = await upstream.text();
    const classified = classifyGeminiError(upstream.status, text, env);
    last = { classified, text };
    if (classified.kind === "safety_setting" && state.safety === "off") {
      state.safety = "none";
      continue;
    }
    // 免费档带上 Google 联网搜索时，Google 回的是 429「额度用完」，跟真的额度用完长得一样。
    // 所以 429 也先去掉搜索再试一次；如果还是 429，就是真的额度问题，照常提示。
    if (state.search && (classified.kind === "search" || classified.kind === "other" || classified.kind === "quota")) {
      state.search = false;
      continue;
    }
    break;
  }
  // 给出中文说明。detail 只放 Google 的原话（已去掉钥匙），region 时再带上这次走的机房，方便判断。
  const colo = request && request.cf && request.cf.colo;
  let detail = safeDetail(last.text, env.GEMINI_API_KEY);
  if (last.classified.kind === "region" && colo) detail = `这次请求经过的 Cloudflare 机房：${colo}。${detail}`;
  return json({ error: last.classified.message, code: "gemini_" + last.classified.kind, detail }, 502, origin);
}

async function handleChat(request, env, origin, ctx) {
  let payload;
  try {
    const raw = await request.text();
    // 带图的请求可以大一些（图片在 image.js 里另外检查），文字部分的上限不变。
    if (raw.length > MAX_IMAGE_BODY + 200000) {
      return json({ error: raw.includes('"image"') ? TOO_BIG_IMAGE : "一次说得太长了。" }, 413, origin);
    }
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    return json({ error: "我没看懂这包数据。" }, 400, origin);
  }

  const picked = pickLatestImage(payload.messages);
  if (picked.error) return json({ error: picked.error.error }, picked.error.status, origin);
  const image = picked.image;
  const turn = sanitizeTurn(payload.messages);
  const messages = turn.messages;
  if (!messages.length) return json({ error: "你还没说话。" }, 400, origin);
  const context = normalizeContext(payload.context);
  // 角色卡里的头像不会进提示词。normalizeCard 会丢掉图片。
  context.card = normalizeCard(payload.card || context.card);
  // 动作库备注：R2 里有她自己写的句子时用那一份，不用网页临时改写。
  try {
    context.studio = await studioForPrompt(env, context.studio);
  } catch (err) {
    console.log("studio", err && err.message);
  }
  // 运动数字不放进每轮提示，也不采用网页传来的摘要。她想关心时调用 glance_fitness，由后端现查。
  context.fitnessBlock = "";
  context.fitnessGlance = true;
  // 只看他这一句近况。记下之后，即使那句话已经滑出最近 16 条，开口前仍交给她。
  try {
    const lastUser = [...messages].reverse().find((message) => message.role === "user");
    const hisStatusBlock = await rememberHisStatus(env, lastUser && lastUser.content, Date.now());
    if (hisStatusBlock) context.hisStatusBlock = hisStatusBlock;
  } catch (err) {
    console.log("hisStatus", err && err.message);
  }
  let mindCtx = null;
  try {
    const lastUser = [...messages].reverse().find((message) => message.role === "user");
    const prepared = await prepareMindContext(env, Date.now(), lastUser && lastUser.content);
    context.mindBlock = prepared.block;
    mindCtx = {
      env,
      recallIds: prepared.recallIds,
      records: turn.records,
      sourceIds: turn.records.map((item) => item.id),
      card: context.card,
    };
  } catch (err) {
    console.log("mind", err && err.message);
  }
  // 第二版：记下他最后说话的时间，并刷新云端人设。放到后台做，不拖慢回复。
  if (env.DB && ctx && ctx.waitUntil) {
    ctx.waitUntil(afterChat(env, payload, messages, context, Date.now()).catch((err) => console.log("afterChat", err && err.message)));
  }
  // 请求里 mock: true，或者服务器上根本没有钥匙，都走演示回复。
  // 小助手做完（或你点了取消）以后，网页把结果放在 toolResult 里送回来。
  const toolResult = payload.toolResult === undefined ? null : normalizeToolResult(payload.toolResult);
  if (payload.toolResult !== undefined && !toolResult) {
    return json({ error: "小助手的结果格式不对。" }, 400, origin);
  }
  const provider = normalizeProvider(payload.provider);
  // 演示模式：请求里明说 mock，或者选了 Grok 却没有 Grok 的钥匙。选了 Gemini 但没钥匙不会悄悄变演示，见 openGemini。
  const useMock = payload.mock === true || (provider === "grok" && !env.XAI_API_KEY);
  if (useMock) {
    return sseResponse(origin, (send) => streamMock({ messages, context, card: context.card, toolResult, hasImage: Boolean(image) }, env, send), mindCtx);
  }
  if (provider === "gemini") return openGemini(request, messages, context, env, origin, toolResult, image, mindCtx);
  return openLive(messages, context, env, origin, toolResult, image, mindCtx);
}

export default {
  async fetch(request, env, ctx) {
    configure(env);
    const origin = request.headers.get("Origin");
    // 没有 Origin 的请求（例如你自己用 curl）放行，方便本地检查。
    // 浏览器的跨站请求一定会带 Origin。
    if (origin && !isAllowedOrigin(origin)) {
      return json({ error: "这个网页来源不被允许。" }, 403, origin);
    }
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/api/health")) {
      return json(
        {
          ok: true,
          name: "study-buddy",
          mock: !env.XAI_API_KEY,
          model: env.XAI_MODEL || "grok-4.7",
          // 哪些聊天模型可用：只说「有没有钥匙」，不说钥匙是什么。网页据此提示 Gemini 能不能选。
          providers: { grok: Boolean(env.XAI_API_KEY), gemini: geminiReady(env) },
          models: { grok: env.XAI_MODEL || "grok-4.7", gemini: geminiModel(env) },
          // 告诉网页：这个后端要不要口令。只说「要不要」，不说口令是什么。
          locked: Boolean(env.ACCESS_CODE),
          // 语音钥匙和音色配好了没有。只说「有没有」，不说是什么。
          // ttsDisabled：总开关关掉时为 true，网页应隐藏喇叭，不要改用浏览器朗读。
          tts: ttsConfigured(env),
          ttsDisabled: !ttsEnabled(env),
          cloud: cloudReady(env),
          push: pushReady(env),
        },
        200,
        origin,
      );
    }
    // 语音总开关关掉时，/api/tts 直接返回停用，不检查口令、不调用上游（也就不会产生费用）。
    if (url.pathname === "/api/tts" && !ttsEnabled(env)) {
      return ttsDisabledResponse(origin, json);
    }
    // 健康检查之外的接口，设置了口令就必须带对。
    // 健身记录：快捷指令上传带了对的 HEALTH_TOKEN 时放行（细节在 worker/fitness.js）。
    const healthPass = await healthTokenBypass(request, env, url);
    if (env.ACCESS_CODE && url.pathname.startsWith("/api/") && !healthPass) {
      const given = request.headers.get("X-Access-Code") || "";
      if (!(await codeMatches(given, env.ACCESS_CODE))) {
        return json(
          { error: given ? "访问口令不对。" : "需要访问口令。", code: "access_code" },
          401,
          origin,
        );
      }
    }
    if (request.method === "POST" && url.pathname === "/api/chat") {
      return handleChat(request, env, origin, ctx);
    }
    if (request.method === "POST" && url.pathname === "/api/tts") {
      return handleTts(request, env, origin, { json, corsHeaders });
    }
    const fitness = await handleFitness(request, env, url, origin, json);
    if (fitness) return fitness;
    const mind = await handleMind(request, env, url, origin, json);
    if (mind) return mind;
    const glance = await handleGlance(request, env, url, origin, json);
    if (glance) return glance;
    const studio = await handleStudio(request, env, url, origin, json, { corsHeaders });
    if (studio) return studio;
    const card = await handleCard(request, env, url, origin, json);
    if (card) return card;
    const chatLog = await handleChatLog(request, env, url, origin, json);
    if (chatLog) return chatLog;
    const v2 = await handleV2(request, env, url, origin, json);
    if (v2) return v2;
    // 手机远程的文件回传：电脑上传（/bridge/jobs/<id>/files）、手机换链接（/api/agent/files/<id>/link）、下载（/files/<id>）。
    // 要排在下面的信箱前面，因为信箱会把 /bridge/ 下不认识的地址都答成 404。
    const glanceFrames = await handleGlanceFrames(request, env, url, origin, json);
    if (glanceFrames) return glanceFrames;
    const agentFiles = await handleAgentFiles(request, env, url, origin, json, { corsHeaders });
    if (agentFiles) return agentFiles;
    // 手机远程派活的信箱：/api/agent/*（网页，上面已过访问口令）和 /bridge/*（家里电脑，只认 BRIDGE_TOKEN）。
    const agentJobs = await handleAgentJobs(request, env, url, origin, json, {
      waitUntil: ctx && ctx.waitUntil ? (promise) => ctx.waitUntil(promise) : null,
    });
    if (agentJobs) return agentJobs;
    return json({ error: "没有这个地址。" }, 404, origin);
  },

  // Cloudflare 每分钟叫醒一次（wrangler.toml 里的 [triggers]）：发提醒、早安晚安、主动消息。
  async scheduled(event, env, ctx) {
    const now = event.scheduledTime || Date.now();
    ctx.waitUntil(runTick(env, now));
    ctx.waitUntil(cleanupAgentJobs(env, now).catch((err) => console.log("agent cleanup", err && err.message)));
    // 超过 7 天的回传文件：先删 R2 里的，再删记录。
    ctx.waitUntil(cleanupAgentFiles(env, now).catch((err) => console.log("agent files cleanup", err && err.message)));
    ctx.waitUntil(cleanupGlanceFrames(env, now).catch((err) => console.log("glance frames cleanup", err && err.message)));
    // 每晚当地时间 3 点那一小时整理一次。没有 DeepSeek 钥匙就跳过，不影响提醒。
    ctx.waitUntil(runNightlyDream(env, now).catch((err) => console.log("dream", err && err.message)));
    // 她自己攒想动的劲。不是钟点任务。电脑没开着或花费到顶时不会去看，也不改做梦。
    ctx.waitUntil(runGlance(env, now).catch((err) => console.log("glance", err && err.message)));
  },
};
