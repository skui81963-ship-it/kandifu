// 记忆球、心情数字、夜里整理用的纯函数。不碰数据库，也不改核心人设。
// 细节淡掉时，只是提示词里不再带上原话；存着的原文不动。

import { localParts } from "./schedule.js";

export const HORMONE_KEYS = ["dopamine", "oxytocin", "cortisol", "serotonin", "melatonin", "desire"];

export const HORMONE_LABEL = {
  dopamine: "多巴胺（期待/开心）",
  oxytocin: "催产素（亲近/依恋）",
  cortisol: "皮质醇（压力/不安）",
  serotonin: "血清素（平稳）",
  melatonin: "褪黑素（困）",
  desire: "情欲",
};

// 慢慢漂回的静息值。褪黑素不在这里，它跟着钟点走。
export const BASELINE = Object.freeze({
  dopamine: 5,
  oxytocin: 4,
  cortisol: 3,
  serotonin: 5,
  desire: 2,
});

// 各自漂回去要多久（小时）。催产素、血清素、情欲按天计，多巴胺和皮质醇按小时。
const DRIFT_HOURS = {
  dopamine: 8,
  oxytocin: 48,
  cortisol: 12,
  serotonin: 72,
  melatonin: 3,
  desire: 36,
};

export const COLOURS = ["joy", "close", "unease", "calm", "sleepy", "desire", "sweet", "anger", "sad"];

const COLOUR_HORMONE = {
  joy: "dopamine",
  close: "oxytocin",
  sweet: "oxytocin",
  unease: "cortisol",
  anger: "cortisol",
  sad: "cortisol",
  calm: "serotonin",
  sleepy: "melatonin",
  desire: "desire",
};

export const FIRST_DAY_IDEA = "从现在开始可以认识世界";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// 括号里的动作。演示用的「[演示]」、Markdown 链接不在这里。
const ACTION = /笑|哭|叹|点头|摇头|低头|抬头|歪头|微笑|拥抱|抱住|抱着|亲吻|亲了|脸红|沉默|轻声|小声|握住|牵手|牵着|靠近|转身|眨眼|叹气|nods?|smiles?|laughs?|sighs?|whispers?|hugs?|kisses?|grins?|pauses?|softly|gently/i;

function clip(value, max) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) : text;
}

export function clampHormone(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(Math.min(10, Math.max(0, n)) * 10) / 10;
}

export function cleanColours(value) {
  const list = Array.isArray(value) ? value : [];
  const out = [];
  for (const item of list) {
    const colour = String(item || "").trim();
    if (!COLOURS.includes(colour) || out.includes(colour)) continue;
    out.push(colour);
    if (out.length >= 3) break;
  }
  return out;
}

// 困意：凌晨三点半最高，下午最低。
export function melatoninTarget(now, tz = "Asia/Shanghai") {
  const minutes = localParts(now, tz).minutes;
  const peak = 3 * 60 + 30;
  const diff = Math.abs(minutes - peak);
  const wrapped = Math.min(diff, 24 * 60 - diff);
  const t = wrapped / (12 * 60);
  return clampHormone(9 - t * 7.5);
}

export function freshHormones(now, tz = "Asia/Shanghai") {
  return {
    dopamine: BASELINE.dopamine,
    oxytocin: BASELINE.oxytocin,
    cortisol: BASELINE.cortisol,
    serotonin: BASELINE.serotonin,
    melatonin: melatoninTarget(now, tz),
    desire: BASELINE.desire,
  };
}

export function freshMind(now, tz = "Asia/Shanghai") {
  return {
    hormones: freshHormones(now, tz),
    hormonesAt: now,
    impression: "",
    firstDay: true,
    dreamDate: "",
    dreamStatus: "",
    dreamNote: "",
    memories: [],
  };
}

// 过了 elapsed 小时，朝目标走近 1 - e^(-elapsed/tau)，不是一下子归位。
export function driftHormones(mind, now, tz = "Asia/Shanghai") {
  const values = mind && mind.hormones ? mind.hormones : freshHormones(now, tz);
  const at = mind && Number.isFinite(mind.hormonesAt) ? mind.hormonesAt : now;
  const elapsed = Math.max(0, (now - at) / HOUR);
  const out = {};
  for (const key of HORMONE_KEYS) {
    const current = clampHormone(values[key]);
    const target = key === "melatonin" ? melatoninTarget(now, tz) : BASELINE[key];
    const tau = DRIFT_HOURS[key];
    const step = elapsed === 0 ? 0 : 1 - Math.exp(-elapsed / tau);
    out[key] = clampHormone(current + (target - current) * step);
  }
  return out;
}

export function applyHormoneDelta(values, delta) {
  const out = { ...values };
  if (!delta || typeof delta !== "object") return out;
  for (const key of HORMONE_KEYS) {
    if (!Number.isFinite(Number(delta[key]))) continue;
    const change = Math.max(-1.5, Math.min(1.5, Number(delta[key])));
    out[key] = clampHormone(out[key] + change);
  }
  return out;
}

export function parseHormoneDelta(text) {
  const found = [...String(text || "").matchAll(/\[\[hormones:([^\]\n]+)\]\]/g)];
  if (!found.length) return null;
  const delta = {};
  for (const part of found[found.length - 1][1].split(",")) {
    const match = /([a-z]+)\s*([+-]\d+(?:\.\d+)?)/i.exec(part.trim());
    if (!match || !HORMONE_KEYS.includes(match[1])) continue;
    delta[match[1]] = Number(match[2]);
  }
  return Object.keys(delta).length ? delta : null;
}

// 细节还能留多久。动得越大、第一次、常想起、核心或约定，淡得越慢。
export function detailLifetimeMs(ball) {
  const intensity = clampHormone(ball && ball.intensity);
  let hours = 48 * (0.35 + (intensity / 10) * 1.85);
  if (ball && ball.firstTime) hours *= 1.8;
  const recalls = Math.min(30, Math.max(0, Number(ball && ball.recallCount) || 0));
  hours *= 1 + recalls * 0.12;
  if (ball && (ball.kind === "core" || ball.kind === "promise")) hours *= 6;
  return hours * HOUR;
}

export function detailsFaded(ball, now) {
  if (!ball) return true;
  const since = now - (ball.lastRecalledAt || ball.createdAt || now);
  return since >= detailLifetimeMs(ball);
}

// 普通的、没怎么动过的记忆整颗消失，免得越积越多。核心和约定留下。
export function memoryLifetimeMs(ball) {
  if (!ball || ball.kind === "core" || ball.kind === "promise") return Infinity;
  const intensity = clampHormone(ball.intensity);
  let days = 2 + (intensity / 10) * 58;
  if (ball.firstTime) days *= 1.5;
  const recalls = Math.min(30, Math.max(0, Number(ball.recallCount) || 0));
  days *= 1 + recalls * 0.1;
  return days * DAY;
}

export function memoryExpired(ball, now) {
  if (!ball || ball.kind === "core" || ball.kind === "promise") return false;
  const since = now - (ball.lastRecalledAt || ball.createdAt || now);
  return since >= memoryLifetimeMs(ball);
}

export function pruneMemories(memories, now) {
  const living = (Array.isArray(memories) ? memories : []).filter((ball) => !memoryExpired(ball, now));
  const kept = [];
  const ordinary = [];
  for (const ball of living) {
    if (ball.kind === "core" || ball.kind === "promise") kept.push(ball);
    else ordinary.push(ball);
  }
  const left = (ball) => memoryLifetimeMs(ball) - (now - (ball.lastRecalledAt || ball.createdAt || now));
  ordinary.sort((a, b) => left(b) - left(a));
  const room = Math.max(0, 80 - kept.length);
  return kept.concat(ordinary.slice(0, room));
}

export function recallScore(ball, hormones, now) {
  const mood = hormones || {};
  let score = 1 + clampHormone(ball.intensity) * 0.15;
  const ageHours = Math.max(0, (now - (ball.createdAt || now)) / HOUR);
  score += Math.max(0, 2 - ageHours / 24);
  for (const colour of ball.colours || []) {
    const key = COLOUR_HORMONE[colour];
    if (!key) continue;
    const base = key === "melatonin" ? 5 : BASELINE[key];
    const lift = clampHormone(mood[key]) - base;
    if (lift > 0) score += lift * 0.8;
  }
  if (ball.kind === "core" || ball.kind === "promise") score += 1.5;
  return score;
}

// 心情里偏高的那一色，同样颜色的记忆更靠前。另外留出核心和约定的位置。
export function selectForRecall(memories, hormones, now, limit = 4) {
  const living = (Array.isArray(memories) ? memories : []).filter((ball) => !memoryExpired(ball, now));
  const ranked = [...living].sort(
    (a, b) => recallScore(b, hormones, now) - recallScore(a, hormones, now) || (b.createdAt || 0) - (a.createdAt || 0),
  );
  const picked = ranked.slice(0, limit);
  const ids = new Set(picked.map((ball) => ball.id));
  const extra = ranked.filter((ball) => !ids.has(ball.id) && (ball.kind === "core" || ball.kind === "promise")).slice(0, 2);
  return picked.concat(extra).slice(0, limit + 2);
}

function formatNum(value) {
  return clampHormone(value).toFixed(1);
}

function formatRecall(ball, now) {
  const head = `- ${ball.gist}（感受：${ball.feeling || "说不上来"}）`;
  if (detailsFaded(ball, now)) {
    return head + "\n  细节已经淡了。不要补上这里没写的原话。可以顺着感受去想，允许记错。";
  }
  return head + "\n  细节仍在：" + (ball.details || "");
}

export function renderMindPrompt({ hormones, impression, recalled, firstDay, now }) {
  const lines = ["【她现在的心情】数字大约从 0 到 10。让语气跟着走，不要向他报出数字，也不要解释这套状态。"];
  for (const key of HORMONE_KEYS) lines.push(`${HORMONE_LABEL[key]} ${formatNum(hormones && hormones[key])}`);
  if (impression) lines.push("", "【此刻对他的印象】这是会变的那一层，不是性格本身：" + impression);
  if (firstDay) {
    lines.push(
      "",
      "【起点】她还没有记忆。不要背固定的开场白，也不要把下面这句原样当成台词。只带着这个念头，用你自己的话开口：" + FIRST_DAY_IDEA,
    );
  }
  lines.push("", "【此刻想起的事】");
  const list = Array.isArray(recalled) ? recalled : [];
  if (!list.length) lines.push("（没有想起来的事）");
  else for (const ball of list) lines.push(formatRecall(ball, now));
  return lines.join("\n");
}

export function parseBalls(text, now, existing) {
  const prior = Array.isArray(existing) ? existing : [];
  let order = prior.reduce((max, ball) => Math.max(max, Number(ball.order) || 0), 0);
  const out = [];
  const pattern = /\[\[ball:([\s\S]*?)\]\]/g;
  let match = pattern.exec(String(text || ""));
  while (match) {
    let data;
    try {
      data = JSON.parse(match[1]);
    } catch {
      data = null;
    }
    const gist = data && clip(data.gist, 200);
    if (gist) {
      order += 1;
      out.push({
        id: crypto.randomUUID(),
        gist,
        feeling: clip(data.feeling, 200),
        details: clip(data.details, 2000),
        colours: cleanColours(data.colours),
        intensity: clampHormone(data.intensity),
        firstTime: data.first === true,
        recallCount: 0,
        lastRecalledAt: null,
        createdAt: now,
        kind: data.kind === "core" || data.kind === "promise" ? data.kind : "ordinary",
        intimate: data.intimate === true,
        mild: clip(data.mild, 80),
        order,
      });
    }
    match = pattern.exec(String(text || ""));
  }
  return out;
}

// 只挡 DeepSeek 写进笔记的露骨句子。她对他说的话不走这里。
const GRAPHIC = /阴茎|阴道|口交|肛交|射精|内射|阴蒂|乳交/;

export function tooGraphic(text) {
  return GRAPHIC.test(String(text || ""));
}

export function mildSummary(ball) {
  const score = Math.max(0, Math.min(10, Math.round(Number(ball && ball.intensity) || 0)));
  const mild = clip(ball && ball.mild, 80);
  if (!mild || tooGraphic(mild)) return `那晚很亲密，心动，感触分 ${score}`;
  return mild;
}

// 给夜里整理看的形状。亲密的记忆只留一句温和摘要，原话、梗概、感受都不带上。
export function dreamView(ball) {
  if (ball && ball.intimate) {
    return {
      id: ball.id,
      summary: mildSummary(ball),
      kind: ball.kind,
      intensity: clampHormone(ball.intensity),
    };
  }
  return {
    id: ball.id,
    gist: clip(ball.gist, 200),
    feeling: clip(ball.feeling, 200),
    details: clip(ball.details, 800),
    colours: cleanColours(ball.colours),
    intensity: clampHormone(ball.intensity),
    kind: ball.kind || "ordinary",
    firstTime: ball.firstTime === true,
  };
}

export function conflictsWithCore(impression, card) {
  const text = String(impression || "").trim();
  if (!text) return false;
  if (/忽略(角色|人设|性格|规则|核心)|改写(性格|人设|核心)|性格(改为|变成|改成)|说话方式(改为|变成|改成)|不要再(无条件)?接纳|人设作废|核心作废|你的名字改为|她的名字改为/.test(text)) {
    return true;
  }
  if (tooGraphic(text)) return true;
  if (card && card.name) {
    const renamed = /(?:我|她)(?:其实)?不叫([^\s，。,]{1,20})/.exec(text);
    if (renamed && !String(renamed[1]).includes(card.name)) return true;
    const called = /(?:我|她)(?:现在)?叫([^\s，。,]{1,20})/.exec(text);
    if (called && !String(called[1]).includes(card.name) && !/他|你/.test(called[1])) return true;
  }
  return false;
}

export function parseDream(text) {
  const raw = String(text || "").trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end <= start) return { impression: "", drop: [], recolour: [] };
  try {
    const data = JSON.parse(raw.slice(start, end + 1));
    return {
      impression: typeof data.impression === "string" ? data.impression : "",
      drop: Array.isArray(data.drop) ? data.drop.map((id) => String(id)) : [],
      recolour: Array.isArray(data.recolour) ? data.recolour.filter((item) => item && typeof item === "object") : [],
    };
  } catch {
    return { impression: "", drop: [], recolour: [] };
  }
}

export function applyDream(mind, proposed, card) {
  const next = {
    ...mind,
    hormones: { ...(mind.hormones || {}) },
    memories: (mind.memories || []).map((ball) => ({ ...ball, colours: [...(ball.colours || [])] })),
    impressionKept: true,
  };
  const change = proposed || {};
  if (change.impression) {
    if (!conflictsWithCore(change.impression, card)) {
      next.impression = clip(change.impression, 400);
    } else {
      next.impressionKept = false;
    }
  }
  const drop = new Set(change.drop || []);
  next.memories = next.memories.filter((ball) => {
    if (ball.kind === "core" || ball.kind === "promise") return true;
    return !drop.has(ball.id);
  });
  for (const item of change.recolour || []) {
    const ball = next.memories.find((one) => one.id === String(item.id || ""));
    if (!ball) continue;
    if (item.feeling && !tooGraphic(item.feeling)) ball.feeling = clip(item.feeling, 200);
    if (Array.isArray(item.colours)) ball.colours = cleanColours(item.colours);
  }
  return next;
}

export function dreamMessages({ card, impression, hormones, memories }) {
  const core = card
    ? [
        "名字：" + clip(card.name, 40),
        "性格：" + clip(card.personality, 800),
        "说话方式：" + clip(card.speakingStyle, 800),
        "情绪支持：" + clip(card.emotionalSupport, 400),
        "学习：" + clip(card.studyBuddy, 400),
      ].join("\n")
    : "（这一夜没有读到核心人设。仍然不要编造或改写她的性格、名字和说话方式。）";
  return [
    {
      role: "system",
      content: [
        "你在夜里替她整理这一天。只写笔记，不写对他说的话。",
        "核心人设只能读，不能改。不要输出名字、性格、说话方式的修改。",
        "你只能提议三件事：对他的印象（一小段，写他，不改她的性格）、哪些普通记忆可以放下（id 列表）、哪些记忆的感受和颜色要改。",
        "核心记忆（core）和约定（promise）不能删。",
        "亲密的记忆只给你一句温和摘要。笔记里不要写具体的亲密行为，不要扩写。",
        "只输出一个 JSON 对象，键只有 impression、drop、recolour。",
        'recolour 的每一项是 {"id":"...","feeling":"...","colours":["sweet"]}。',
        "colours 只能是 joy close unease calm sleepy desire sweet anger sad。",
      ].join("\n"),
    },
    {
      role: "user",
      content: `【固定的核心人设】\n${core}\n\n【现在对他的印象】\n${impression || "（还没有）"}\n\n【心情数字】\n${JSON.stringify(hormones || {})}\n\n【记忆】\n${JSON.stringify(memories || [])}`,
    },
  ];
}

function isActionInner(inner, max) {
  const text = String(inner || "").trim();
  if (!text || text.length > max) return false;
  if (/https?:|www\.|\w+\.\w{2,}/.test(text)) return false;
  if (/演示|图片|笔记/.test(text)) return false;
  return ACTION.test(text);
}

function nextSpecial(text, from) {
  const found = [];
  for (const token of ["[[", "（", "【", "**", "(", "[", "*"]) {
    const at = text.indexOf(token, from);
    if (at !== -1) found.push({ at, token });
  }
  if (!found.length) return null;
  found.sort((a, b) => a.at - b.at || b.token.length - a.token.length);
  return found[0];
}

// 把已经能判定的字送出去，没闭合的括号留在 rest。
export function drainVisible(text) {
  const source = String(text || "");
  let out = "";
  let i = 0;
  const hold = (at) => ({ emit: out, rest: source.slice(at) });
  while (i < source.length) {
    const special = nextSpecial(source, i);
    if (!special) {
      out += source.slice(i);
      i = source.length;
      break;
    }
    out += source.slice(i, special.at);
    const from = special.at;
    if (special.token === "[[") {
      const end = source.indexOf("]]", from + 2);
      if (end === -1) {
        if (source.length - from > 2000) {
          out += "[[";
          i = from + 2;
          continue;
        }
        return hold(from);
      }
      const tag = source.slice(from, end + 2);
      if (!/^\[\[(ball|hormones):/.test(tag)) out += tag;
      i = end + 2;
      continue;
    }
    if (special.token === "（" || special.token === "【") {
      const close = special.token === "（" ? "）" : "】";
      const end = source.indexOf(close, from + 1);
      if (end === -1) {
        if (source.length - from > 80) {
          out += special.token;
          i = from + 1;
          continue;
        }
        return hold(from);
      }
      const inner = source.slice(from + 1, end);
      if (!isActionInner(inner, 40)) out += source.slice(from, end + 1);
      i = end + 1;
      continue;
    }
    if (special.token === "**") {
      const end = source.indexOf("**", from + 2);
      if (end === -1) return hold(from);
      out += source.slice(from, end + 2);
      i = end + 2;
      continue;
    }
    if (special.token === "(") {
      const end = source.indexOf(")", from + 1);
      if (end === -1) {
        if (source.length - from > 40) {
          out += "(";
          i = from + 1;
          continue;
        }
        return hold(from);
      }
      const inner = source.slice(from + 1, end);
      if (!isActionInner(inner, 24)) out += source.slice(from, end + 1);
      i = end + 1;
      continue;
    }
    if (special.token === "[") {
      const end = source.indexOf("]", from + 1);
      if (end === -1) return hold(from);
      if (end + 1 >= source.length) return hold(from);
      if (source[end + 1] === "(") {
        const urlEnd = source.indexOf(")", end + 2);
        if (urlEnd === -1) return hold(from);
        out += source.slice(from, urlEnd + 1);
        i = urlEnd + 1;
        continue;
      }
      const inner = source.slice(from + 1, end);
      if (!isActionInner(inner, 30)) out += source.slice(from, end + 1);
      i = end + 1;
      continue;
    }
    const end = source.indexOf("*", from + 1);
    if (end === -1) return hold(from);
    const inner = source.slice(from + 1, end);
    if (!isActionInner(inner, 30)) out += source.slice(from, end + 1);
    i = end + 1;
  }
  return { emit: out, rest: source.slice(i) };
}

export function createSpeechGate() {
  let buf = "";
  return {
    push(text) {
      buf += String(text || "");
      const drained = drainVisible(buf);
      buf = drained.rest;
      return drained.emit;
    },
    flush() {
      const drained = drainVisible(buf);
      buf = "";
      if (!drained.rest) return drained.emit;
      if (/^(（|【|\(|\[|\*|\[\[)/.test(drained.rest)) return drained.emit;
      return drained.emit + drained.rest;
    },
    reset() {
      buf = "";
    },
  };
}

// 他看见的正文：去掉动作括号和只给程序看的心情、记忆球标记。别的 [[标记]] 留着，网页会自己收。
export function stripActions(text) {
  const gate = createSpeechGate();
  return (gate.push(text) + gate.flush()).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
}
