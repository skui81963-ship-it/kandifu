// Gemini（Google）作为第二个聊天模型。和 Grok 走同一套人设、记忆、看图、派活，只是换了一个大脑。
// 用的是 generateContent 家族里的 streamGenerateContent（无状态：对话每次由我们带过去，Google 不替我们存对话）。
// 钥匙 GEMINI_API_KEY 只放在 Cloudflare 的 Secret 里，只通过请求头 x-goog-api-key 发给 Google，不写进网址、不进日志。
//
// 这里只放「纯函数」：拼请求、读流、把各种报错翻成中文。真正发请求的地方在 index.js（和 Grok 那条路并排）。

import { IMAGE_MARK, imageOnlyText, splitDataUrl } from "../image.js";

// 默认模型：gemini-4-hydrogen。
// 2026-12 的官方文档里 Gemini 4 有三档：carbon（最强，贵）、neon（均衡）、hydrogen（快、省）。
// 只有 hydrogen 有免费额度，价格也最低（付费 $1.50 / $7.50 每百万 token），聊天要的是快和便宜，所以默认它。
// 想换更聪明的，把 wrangler.toml 里的 GEMINI_MODEL 改成 gemini-4-neon 再部署即可。
export const GEMINI_DEFAULT_MODEL = "gemini-4-hydrogen";
export const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models/";

export function normalizeProvider(value) {
  return value === "gemini" ? "gemini" : "grok";
}

export function geminiReady(env) {
  return Boolean(env && env.GEMINI_API_KEY);
}

// 只允许常见的模型名字符，免得变量里写错了字把请求打到别的地址。
export function geminiModel(env) {
  const raw = String((env && env.GEMINI_MODEL) || "").trim().replace(/^models\//, "");
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(raw) ? raw : GEMINI_DEFAULT_MODEL;
}

export function geminiUrl(env) {
  return `${GEMINI_API_BASE}${geminiModel(env)}:streamGenerateContent?alt=sse`;
}

// ---- 安全设置：用户明确不要「像 spy 一样提防」的 AI，所以全部调到 API 允许的最松。----
// 可调的 5 类：骚扰、仇恨、色情、危险内容、越狱（HARM_CATEGORY_JAILBREAK）。最松的阈值是 OFF（直接关掉这个过滤器）。
// 我们不在这之上再加任何自己的过滤。Google 自己写死、不可调的底线（比如涉及未成年人的内容）关不掉，也不该关。
const CATEGORIES = [
  "HARM_CATEGORY_HARASSMENT",
  "HARM_CATEGORY_HATE_SPEECH",
  "HARM_CATEGORY_SEXUALLY_EXPLICIT",
  "HARM_CATEGORY_DANGEROUS_CONTENT",
  "HARM_CATEGORY_JAILBREAK",
];
export const SAFETY_OFF = CATEGORIES.map((category) => ({ category, threshold: "OFF" }));
// 如果某个模型不认 OFF 或 JAILBREAK，退一步用老式的最松写法 BLOCK_NONE（只有前 4 类）。
export const SAFETY_BLOCK_NONE = CATEGORIES.slice(0, 4).map((category) => ({ category, threshold: "BLOCK_NONE" }));

// 派活工具：把 index.js 里 xAI 格式的工具说明，换成 Gemini 的函数声明（参数直接用 JSON Schema）。
export function geminiFunctionDeclaration(tool) {
  return {
    name: tool.name,
    description: tool.description,
    parametersJsonSchema: tool.parameters,
  };
}

// 对话历史 → Gemini 的 contents。
// assistant 叫 model。相邻同角色的发言并成一条（Gemini 要求一问一答交替，Grok 没有这个要求）。
function textParts(text) {
  return [{ text }];
}

function pushTurn(contents, role, parts) {
  const last = contents[contents.length - 1];
  if (last && last.role === role && !last.parts.some((part) => !("text" in part))) {
    // 两条纯文字相邻：并成一条，中间空一行。
    last.parts = [{ text: last.parts.map((part) => part.text).join("\n\n") + "\n\n" + parts.map((part) => part.text).join("\n\n") }];
    return;
  }
  contents.push({ role, parts });
}

// 工具结果：网页送回来的是字符串，能解析成对象就用对象。
function responseObject(output) {
  try {
    const parsed = JSON.parse(output);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {}
  return { output: String(output || "") };
}

// 文档（thought-signatures 的 FAQ）：不是 API 生成的函数调用块，可以用这个固定值跳过签名校验。
// 续接「小助手做完了」那一轮时，函数调用是我们按网页送回的内容重建的，没有原始签名。
export const SKIP_SIGNATURE = "skip_thought_signature_validator";

export function toGeminiContents(messages, image, toolResult) {
  const contents = [];
  const list = Array.isArray(messages) ? messages : [];
  list.forEach((message, index) => {
    const role = message.role === "assistant" ? "model" : "user";
    const isLast = index === list.length - 1;
    if (isLast && role === "user" && image) {
      const blob = splitDataUrl(image);
      if (blob) {
        // 和 Grok 一样：图在前，字在后；只有最后一轮才带真图。
        contents.push({ role: "user", parts: [{ inlineData: { mimeType: blob.mimeType, data: blob.data } }, { text: imageOnlyText(message.content) }] });
        return;
      }
    }
    pushTurn(contents, role, textParts(message.content === IMAGE_MARK ? imageOnlyText(message.content) : message.content));
  });
  if (toolResult) {
    const call = { functionCall: { id: toolResult.call_id, name: "delegate_to_agent", args: safeArgs(toolResult.arguments) }, thoughtSignature: SKIP_SIGNATURE };
    const modelParts = toolResult.preamble ? [{ text: toolResult.preamble }, call] : [call];
    contents.push({ role: "model", parts: modelParts });
    contents.push({
      role: "user",
      parts: [{ functionResponse: { id: toolResult.call_id, name: "delegate_to_agent", response: responseObject(toolResult.output) } }],
    });
  }
  return contents;
}

function safeArgs(raw) {
  try {
    const value = typeof raw === "string" ? JSON.parse(raw || "{}") : raw || {};
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

// 把一次函数调用和它的结果接进 contents，给「她看了一眼再接着说」用。
export function withFunctionResult(contents, { id, name, args, preamble, output }) {
  const call = {
    functionCall: { id, name, args: args && typeof args === "object" ? args : {} },
    thoughtSignature: SKIP_SIGNATURE,
  };
  const modelParts = preamble ? [{ text: preamble }, call] : [call];
  contents.push({ role: "model", parts: modelParts });
  contents.push({
    role: "user",
    parts: [{ functionResponse: { id, name, response: responseObject(typeof output === "string" ? output : JSON.stringify(output ?? "")) } }],
  });
  return contents;
}

// search：要不要带 Google 搜索（免费档不提供联网搜索，见 openGemini 里的退路）。
// safety："off"（默认，最松）或 "none"（退一步的老写法）。
export function buildGeminiBody({ system, messages, image, toolResult, env, delegateTool, glanceTool, extraTools, search = true, safety = "off", forceDelegate = false }) {
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: toGeminiContents(messages, image, toolResult),
    safetySettings: safety === "none" ? SAFETY_BLOCK_NONE : SAFETY_OFF,
    tools: [],
  };
  if (search) body.tools.push({ googleSearch: {} });
  const declarations = [geminiFunctionDeclaration(delegateTool)];
  if (glanceTool && !forceDelegate) declarations.push(geminiFunctionDeclaration(glanceTool));
  if (!forceDelegate) {
    for (const tool of Array.isArray(extraTools) ? extraTools : []) {
      if (tool && tool.name) declarations.push(geminiFunctionDeclaration(tool));
    }
  }
  body.tools.push({ functionDeclarations: declarations });
  // 官方文档（tool-combination）：内置搜索和自定义函数放在同一次请求里，必须打开这个开关。
  if (search) body.toolConfig = { includeServerSideToolInvocations: true };
  if (forceDelegate) {
    body.toolConfig = {
      ...(body.toolConfig || {}),
      functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["delegate_to_agent"] },
    };
  }
  // 和 Grok 的 reasoning low 对应：思考档位默认 low，让聊天更快。GEMINI_THINKING 设成 off 就不发这一项
  // （GEMINI_MODEL 换成不支持 thinkingLevel 的老模型时用）。
  const level = String((env && env.GEMINI_THINKING) || "low").toLowerCase();
  if (["minimal", "low", "medium", "high", "xhigh"].includes(level)) {
    body.generationConfig = { thinkingConfig: { thinkingLevel: level.toUpperCase() } };
  }
  return body;
}

// ---- 报错翻成中文 ----
export const REGION_RE = /user location is not supported/i;

function parseError(text) {
  try {
    const parsed = JSON.parse(text);
    const err = parsed && (parsed.error || (Array.isArray(parsed) && parsed[0] && parsed[0].error));
    if (err && typeof err === "object") return { code: err.code, status: String(err.status || ""), message: String(err.message || "") };
  } catch {}
  return { code: 0, status: "", message: String(text || "") };
}

// 返回 { kind, message }。kind：region | key | verify | quota | model | busy | blocked | search | safety_setting | other
export function classifyGeminiError(httpStatus, text, env) {
  const err = parseError(text);
  const msg = err.message;
  const status = httpStatus || err.code || 0;
  if (REGION_RE.test(msg) || (err.status === "FAILED_PRECONDITION" && /location|region/i.test(msg))) {
    return {
      kind: "region",
      message:
        "Gemini 不接受这次请求出发的地区。Google 的 Gemini 不服务香港和中国大陆，Cloudflare 有时会把请求从香港机房发出去。" +
        "再发一次常常就好了；一直这样的话，先在设置里切回 Grok，并告诉我，我帮你把后端固定到美国机房。",
    };
  }
  if (/FREE_TIER_VERIFICATION_REQUIRED|must be verified/i.test(msg) || /FREE_TIER_VERIFICATION_REQUIRED/.test(text || "")) {
    return {
      kind: "verify",
      message: "这把 Gemini 钥匙所在的项目还没通过 Google 的手机验证。打开 aistudio.google.com/projects，点「Verify project」，用手机扫码就行，验证完再试。",
    };
  }
  const keyBad = /API key (not valid|expired)|API_KEY_INVALID|UNAUTHENTICATED|API key not found/i.test(msg + " " + (text || "").slice(0, 400));
  // 免费档没有 Google 联网搜索：报错里会提到 search / grounding。这种要先认出来，后端会去掉搜索再试一次。
  if (!keyBad && status !== 401 && /google[_ ]?search|grounding|server[_ -]?side tool/i.test(msg)) {
    return { kind: "search", message: "Gemini 这个档位用不了联网搜索。" };
  }
  if (status === 401 || keyBad) {
    return { kind: "key", message: "Gemini 的钥匙不对，或者已经过期、被停用了。去 Google AI Studio 重新建一把，再放进 Cloudflare 的保密设置（GEMINI_API_KEY）。" };
  }
  if (status === 403) {
    return { kind: "key", message: "Google 拒绝了这把 Gemini 钥匙（没有权限）。检查钥匙有没有被限制、项目有没有开通 Gemini API。" };
  }
  if (status === 429 || err.status === "RESOURCE_EXHAUSTED") {
    return { kind: "quota", message: "Gemini 的额度用完了，或者问得太快了。等一两分钟再试；免费档每天有上限，用完要等第二天（太平洋时间零点刷新）或者开通付费。" };
  }
  if (status === 404 || err.status === "NOT_FOUND") {
    return { kind: "model", message: `Gemini 找不到模型「${geminiModel(env)}」。检查后端的 GEMINI_MODEL 有没有写错，或者删掉它改用默认的 ${GEMINI_DEFAULT_MODEL}。` };
  }
  if (status === 500 || status === 502 || status === 503 || status === 504 || err.status === "UNAVAILABLE" || err.status === "INTERNAL") {
    return { kind: "busy", message: "Gemini 现在太忙了（Google 那边的问题）。等一会儿再试，或者先切回 Grok。" };
  }
  if (status === 400 && /safety|HARM_CATEGORY|threshold/i.test(msg) && !/blocked/i.test(msg)) {
    return { kind: "safety_setting", message: "Gemini 不接受这个模型的安全设置写法。" };
  }
  return { kind: "other", message: "Gemini 没接受这次请求。" };
}

// ---- 被拦住 / 空回复 ----
const BLOCKED_MESSAGE =
  "Gemini 自己的过滤器拦下了这一条，没有给出回答。这是 Google 写死的底线，我们这边已经把能放松的都放到最松了，没有再加任何自己的限制。换个说法再试，或者在设置里切到 Grok。";

export function describeFinish(reason, blockReason) {
  if (blockReason) return BLOCKED_MESSAGE;
  switch (reason) {
    case "SAFETY":
    case "PROHIBITED_CONTENT":
    case "BLOCKLIST":
    case "SPII":
    case "IMAGE_SAFETY":
    case "IMAGE_PROHIBITED_CONTENT":
    case "ESCALATION":
      return BLOCKED_MESSAGE;
    case "RECITATION":
      return "Gemini 觉得这句话太像它见过的原文，停下来了。换个问法再试。";
    case "MAX_TOKENS":
      return "Gemini 这次写得太长，被截断了。让它说短一点再试。";
    case "MALFORMED_FUNCTION_CALL":
    case "UNEXPECTED_TOOL_CALL":
    case "TOO_MANY_TOOL_CALLS":
    case "MISSING_THOUGHT_SIGNATURE":
    case "MALFORMED_RESPONSE":
      return "Gemini 这次想叫小助手干活，但没写对。再说一次试试。";
    case "PUP_LIMITED_DISABLED":
      return "Google 提示这个账号的 Gemini 使用被限制了。去 AI Studio 看看账号有没有通知。";
    default:
      return "Gemini 这次没有说出话来（回复是空的）。再发一次试试。";
  }
}

// ---- 读流 ----
function frameData(frame) {
  return frame
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("");
}

// 处理一个 SSE 帧里的 JSON。send 把事件交给网页。
export function handleGeminiFrame(frame, send, flow) {
  const data = frameData(frame);
  if (!data || data === "[DONE]") return;
  let event;
  try {
    event = JSON.parse(data);
  } catch {
    return;
  }
  if (event.error) {
    const classified = classifyGeminiError(Number(event.error.code) || 0, JSON.stringify(event), flow.env);
    throw new Error(classified.message);
  }
  if (event.modelVersion) flow.modelVersion = String(event.modelVersion);
  if (event.promptFeedback && event.promptFeedback.blockReason) flow.blockReason = String(event.promptFeedback.blockReason);
  const candidate = Array.isArray(event.candidates) ? event.candidates[0] : null;
  if (!candidate) return;
  const parts = (candidate.content && Array.isArray(candidate.content.parts) && candidate.content.parts) || [];
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    if (part.thought === true) continue; // 思考过程不展示
    if (part.toolCall) {
      // 内置的联网搜索：和 Grok 一样，搜索前那句开场白丢掉，只留搜完后的正式回答。
      send({ type: "status", text: "正在查资料…" });
      if (flow.sentText) {
        send({ type: "reset" });
        flow.sentText = false;
        flow.text = "";
      }
      continue;
    }
    if (part.functionCall && part.functionCall.name === "glance_fitness") {
      if (!flow.glance) {
        flow.glance = { call_id: String(part.functionCall.id || "gemini-glance").slice(0, 200) };
      }
      continue;
    }
    if (part.functionCall && (part.functionCall.name === "recall_memory" || part.functionCall.name === "read_original")) {
      if (!flow.lookup) {
        flow.lookup = {
          call_id: String(part.functionCall.id || "gemini-lookup").slice(0, 200),
          name: part.functionCall.name,
          arguments: JSON.stringify(part.functionCall.args || {}),
        };
      }
      continue;
    }
    if (part.functionCall && part.functionCall.name === "delegate_to_agent") {
      // 一次只派一件活。
      if (!flow.call) {
        flow.call = {
          call_id: String(part.functionCall.id || "gemini-" + Date.now()),
          arguments: JSON.stringify(part.functionCall.args || {}),
        };
      }
      continue;
    }
    if (typeof part.text === "string" && part.text) {
      flow.sentText = true;
      flow.text += part.text;
      send({ type: "delta", text: part.text });
    }
  }
  const chunks = candidate.groundingMetadata && candidate.groundingMetadata.groundingChunks;
  if (Array.isArray(chunks)) {
    for (const chunk of chunks) {
      const web = chunk && chunk.web;
      if (web && typeof web.uri === "string" && /^https?:\/\//.test(web.uri) && !flow.citations.includes(web.uri)) {
        flow.citations.push(web.uri);
        flow.labels.push(String(web.title || "").slice(0, 80));
      }
    }
  }
  if (candidate.finishReason && candidate.finishReason !== "FINISH_REASON_UNSPECIFIED") flow.finish = String(candidate.finishReason);
}

export function newGeminiFlow(env) {
  return { env, sentText: false, text: "", call: null, glance: null, lookup: null, citations: [], labels: [], finish: "", blockReason: "", modelVersion: "" };
}

// 流读完以后：如果被拦了或是空的，说明白；否则正常收尾。
// 返回要报的错误文字，没有错误返回 ""。
export function geminiEndMessage(flow) {
  const bad = new Set(["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "ESCALATION", "RECITATION", "MALFORMED_FUNCTION_CALL", "UNEXPECTED_TOOL_CALL", "TOO_MANY_TOOL_CALLS", "MISSING_THOUGHT_SIGNATURE", "MALFORMED_RESPONSE", "PUP_LIMITED_DISABLED"]);
  if (flow.call && flow.finish !== "MALFORMED_FUNCTION_CALL") return "";
  if (flow.blockReason) return describeFinish("", flow.blockReason);
  if (bad.has(flow.finish)) return describeFinish(flow.finish, "");
  if (!flow.text.trim()) return describeFinish(flow.finish, "");
  return "";
}
