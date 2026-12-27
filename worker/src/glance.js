// 她自己想去看：攒劲、醒来时只看现在的情况、阅读长度、花费上限、看到之后怎么动激素。
// 这里都是纯函数。不改记忆球，不改每晚做梦，也不写新的基础人格。

import { BASELINE, HORMONE_KEYS, HORMONE_LABEL, applyHormoneDelta, clampHormone, conflictsWithCore } from "./mind.js";

export const GLANCE_MARK = "[[glance]]";

// 他没有为「自己去看」定过金额。
// 唯一出现过的数字是做梦时说的「预算30」，当时按每月 30 元理解，币种他没有确认。
// 同一个数字拿来当这件事单独的每月封顶，只为了真的能停住。不是他确认过的预算。
export const DEFAULT_CAP_YUAN = 30;
export const CAP_BASIS =
  "他没有为「自己去看」定过金额。暂定每月 30，单位按以前把做梦的「预算30」读成元来记，币种他没有确认。估价故意偏高，用来提前停住，不是他确认过的预算。";
// 按每百万 token 8 元记，并且每次调用至少 0.02 元。这比常见的 DeepSeek 价格高很多，所以账本会早于真实扣费碰到上限。
export const YUAN_PER_MILLION_TOKENS = 8;
export const MIN_CALL_YUAN = 0.02;

const KINDS = ["video", "comic", "prose"];

function clip(value, max) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) : text;
}

export function capYuan(env) {
  const n = Number(env && env.GLANCE_CAP_YUAN);
  if (Number.isFinite(n) && n >= 0) return Math.round(n * 100) / 100;
  return DEFAULT_CAP_YUAN;
}

export function chargeYuan(chars) {
  const tokens = Math.max(1, Math.ceil(Number(chars) || 0));
  const yuan = (tokens / 1_000_000) * YUAN_PER_MILLION_TOKENS;
  return Math.round(Math.max(MIN_CALL_YUAN, yuan) * 1000) / 1000;
}

export function budgetAllows(spent, cap, next) {
  const scale = 1000;
  return Math.round(Number(spent) * scale) + Math.round(Number(next) * scale) <= Math.round(Number(cap) * scale);
}

// 伤心在现有颜色里跟着皮质醇走。明显高于静息，就算上次聊完后心情还沉着。
export function lingeringSad(hormones) {
  return clampHormone(hormones && hormones.cortisol) >= 5.5;
}

// 用偏离静息最多的那一项当作此刻偏哪一边。只给测试和归位判断用，不写进人设。
export function moodTone(hormones) {
  const scores = {
    sad: clampHormone(hormones && hormones.cortisol) - BASELINE.cortisol,
    joy: clampHormone(hormones && hormones.dopamine) - BASELINE.dopamine,
    close: clampHormone(hormones && hormones.oxytocin) - BASELINE.oxytocin,
    calm: clampHormone(hormones && hormones.serotonin) - BASELINE.serotonin,
    sleepy: clampHormone(hormones && hormones.melatonin) - 5,
    desire: clampHormone(hormones && hormones.desire) - BASELINE.desire,
  };
  let best = "calm";
  let bestScore = 0.8;
  for (const [tone, score] of Object.entries(scores)) {
    if (score > bestScore) {
      best = tone;
      bestScore = score;
    }
  }
  return best;
}

export function idleHoursSince(lastChatAt, now) {
  if (!Number.isFinite(lastChatAt) || lastChatAt <= 0) return 0;
  return Math.max(0, (Number(now) - lastChatAt) / 3600000);
}

// 想动的劲每小时涨多少。多巴胺、情欲让她更想出去看；褪黑素高（困）和压力高就慢下来。
// 这不是钟点任务：没有「每天几点必须看」。
// 上次聊完后如果心情还沉着，过一段时间她会自己想做点事。不是派给她的任务。
export function urgePerHour(hormones, extra = {}) {
  const d = clampHormone(hormones && hormones.dopamine);
  const desire = clampHormone(hormones && hormones.desire);
  const mel = clampHormone(hormones && hormones.melatonin);
  const cort = clampHormone(hormones && hormones.cortisol);
  let raw = 0.04 + d * 0.028 + desire * 0.012 - mel * 0.02 - Math.max(0, cort - 4) * 0.008;
  const idleHours = Math.max(0, Number(extra && extra.idleHours) || 0);
  if (idleHours >= 1 && lingeringSad(hormones)) {
    raw += Math.max(0, cort - 4) * 0.008;
    raw += 0.07 + Math.min(0.12, (idleHours - 1) * 0.03);
  }
  return Math.round(Math.min(0.55, Math.max(0.01, raw)) * 1000) / 1000;
}

export function stepUrge(urge, hormones, elapsedMs, rand = Math.random, extra = {}) {
  const hours = Math.max(0, Number(elapsedMs) || 0) / 3600000;
  const noise = (rand() - 0.5) * 0.015 * Math.min(1, hours * 6);
  const next = (Number(urge) || 0) + urgePerHour(hormones, extra) * hours + noise;
  return Math.round(Math.min(1, Math.max(0, next)) * 1000) / 1000;
}

// 门槛本身会晃一点，所以不是攒到同一个刻度就准时出发。
export function wakeLine(rand = Math.random) {
  const r = Math.min(1, Math.max(0, Number(rand()) || 0));
  return Math.round((0.82 + r * 0.16) * 1000) / 1000;
}

export function wakes(urge, rand = Math.random) {
  return Number(urge) >= wakeLine(rand);
}

// 看完一次之后要歇一会儿再花钱。歇多久跟着激素走，但最短 20 分钟，避免每一分钟都调用一次。
export function refractoryMs(hormones, rand = Math.random) {
  const d = clampHormone(hormones && hormones.dopamine);
  const mel = clampHormone(hormones && hormones.melatonin);
  const base = 55 - d * 2.2 + mel * 4;
  const wobble = (rand() - 0.5) * 12;
  const minutes = Math.min(180, Math.max(20, base + wobble));
  return Math.round(minutes) * 60 * 1000;
}

// 阅读有多长，由激素当参数的随机量决定。不是「每天五条」。
// 她自己没分成影像、画页或文字时，只抽一段停留的分钟，不替她指定类型。
export function appetite(hormones) {
  const d = clampHormone(hormones && hormones.dopamine);
  const desire = clampHormone(hormones && hormones.desire);
  const mel = clampHormone(hormones && hormones.melatonin);
  const cort = clampHormone(hormones && hormones.cortisol);
  const ser = clampHormone(hormones && hormones.serotonin);
  const oxy = clampHormone(hormones && hormones.oxytocin);
  const raw = 0.12 + d * 0.055 + desire * 0.03 + oxy * 0.015 + ser * 0.01 - mel * 0.05 - Math.max(0, cort - 3) * 0.025;
  return Math.round(Math.min(1, Math.max(0, raw)) * 1000) / 1000;
}

function gaussian(rand) {
  let u = Number(rand());
  let v = Number(rand());
  if (!Number.isFinite(u) || u <= 0) u = 0.0001;
  if (!Number.isFinite(v) || v <= 0) v = 0.0001;
  if (u >= 1) u = 0.9999;
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export function sampleDose(hormones, kind, rand = Math.random) {
  const a = appetite(hormones);
  const sigma = Math.max(0.2, 0.55 - clampHormone(hormones && hormones.serotonin) * 0.03);
  const meanMinutes = 3 + a * 36;
  const draw = Math.exp(Math.log(meanMinutes) + sigma * gaussian(rand));
  const minutes = Math.min(120, Math.max(0.4, Math.round(draw * 10) / 10));
  const named = KINDS.includes(kind) ? kind : "";
  if (named === "comic") return { kind: named, unit: "pages", value: Math.max(1, Math.min(200, Math.round(minutes * 1.6))) };
  if (named === "prose") return { kind: named, unit: "characters", value: Math.max(300, Math.min(40000, Math.round(minutes * 420))) };
  if (named === "video") return { kind: named, unit: "minutes", value: minutes };
  return { kind: "", unit: "minutes", value: minutes };
}

// 电脑上能读回的文字，按抽到的长度截一段。视频不会因此被播完，漫画也不会被逐页翻完。
export function doseChars(dose) {
  if (!dose || !Number.isFinite(Number(dose.value))) return 800;
  if (dose.unit === "characters") return Math.min(3500, Math.max(200, Math.round(Number(dose.value))));
  if (dose.unit === "pages") return Math.min(3500, Math.max(200, Math.round(Number(dose.value) * 180)));
  return Math.min(3500, Math.max(200, Math.round(Number(dose.value) * 280)));
}

export function doseLine(dose) {
  if (!dose || !Number.isFinite(Number(dose.value))) return "这一次还没有抽出停留的长度。";
  const unit = dose.unit === "pages" ? "页" : dose.unit === "characters" ? "字" : "分钟";
  return `这一次停留的长度是按激素抽出来的：${dose.value}${unit}。不是固定条数。`;
}

// 看视频：停留多久仍跟激素抽到的长度走，但电脑上真正播放和截屏有上限，避免模型调用跟着分钟数涨上去。
export const MAX_WATCH_MINUTES = 8;
export const MAX_WATCH_FRAMES = 8;
export const MIN_WATCH_FRAMES = 2;
export const MAX_FRAME_BYTES = 700 * 1024;
export const FRAME_TOKEN_CHARS = 8000;

function doseMinutes(dose) {
  if (!dose || !Number.isFinite(Number(dose.value))) return 3;
  if (dose.unit === "pages") return Number(dose.value) / 1.6;
  if (dose.unit === "characters") return Number(dose.value) / 420;
  return Number(dose.value);
}

export function watchPlan(dose) {
  const minutes = Math.min(MAX_WATCH_MINUTES, Math.max(0.4, doseMinutes(dose)));
  const frames = Math.min(MAX_WATCH_FRAMES, Math.max(MIN_WATCH_FRAMES, Math.round(minutes * 1.25)));
  const watchMs = Math.round(minutes * 60 * 1000);
  const intervalMs = Math.max(2000, Math.round(watchMs / frames));
  return {
    minutes: Math.round(minutes * 10) / 10,
    frames,
    watchMs,
    intervalMs,
    maxFrames: MAX_WATCH_FRAMES,
    maxMinutes: MAX_WATCH_MINUTES,
  };
}

export function watchLine(plan) {
  if (!plan || !Number.isFinite(Number(plan.minutes))) return "这一次还没有抽出看视频的长度。";
  return `这一次看视频的长度是按激素抽出来的：大约 ${plan.minutes} 分钟，最多截 ${plan.frames} 张画面。截图里没有声音。`;
}

// 看图按张数估价，不按截图的 base64 长度记账，免得一张图就把月上限吃掉。估价仍故意偏高。
export function chargeVisionYuan(textChars, imageCount) {
  const images = Math.max(0, Math.min(MAX_WATCH_FRAMES, Math.round(Number(imageCount) || 0)));
  return chargeYuan((Number(textChars) || 0) + images * FRAME_TOKEN_CHARS);
}

export function isGlanceTask(task) {
  return String(task || "").startsWith(GLANCE_MARK);
}

export function packGlanceTask(payload) {
  return GLANCE_MARK + JSON.stringify(payload);
}

export function parseGlanceTask(task) {
  const text = String(task || "");
  if (!text.startsWith(GLANCE_MARK)) return null;
  try {
    const data = JSON.parse(text.slice(GLANCE_MARK.length));
    if (!data || typeof data.query !== "string" || !data.query.trim()) return null;
    return data;
  } catch {
    return null;
  }
}

export function personalityBlock(card) {
  const personality = card && clip(card.personality, 800);
  if (!personality) return "【基础人格】没有读到。不要编造性格、名字或说话方式。";
  const lines = ["【基础人格】只能读，不能改，不能输出新的性格、名字或说话方式。", "性格：" + personality];
  const style = card && clip(card.speakingStyle, 400);
  if (style) lines.push("说话方式：" + style);
  return lines.join("\n");
}

export function situationText({ local, hormones, last, idleHours = 0 }) {
  const lines = ["现在的情况：", local || "（不知道现在几点）", "心情数字大约从 0 到 10。这是她现在的状态，不是任务："];
  for (const key of HORMONE_KEYS) lines.push(`${HORMONE_LABEL[key]} ${clampHormone(hormones && hormones[key]).toFixed(1)}`);
  const idle = Math.max(0, Number(idleHours) || 0);
  if (idle > 0) {
    const shown = idle < 1 ? Math.round(idle * 60) + " 分钟" : Math.round(idle * 10) / 10 + " 小时";
    lines.push("距上次聊天大约 " + shown + "。");
  }
  if (idle >= 1 && lingeringSad(hormones)) {
    lines.push("上次聊完之后，心情还沉着。这只是现在的情况，不是派给她的任务。她可以自己找点事做，也可以不找。");
  }
  if (last && last.query) lines.push("她最近自己去看过：" + clip(last.query, 80));
  else lines.push("她最近还没有自己去看过什么。");
  lines.push("没有人派她去看。看不看、看什么，由她定。");
  return lines.join("\n");
}

const DECISION_SYSTEM = [
  "你在替她做一次决定。没有人给她派任务，也没有清单。",
  "你只能根据下面的情况和基础人格，决定她此刻想不想去看点什么。",
  "看不看、看什么，由她定。不要规定内容类型，不要规定看几条或读多少，不要指定网站。",
  "基础人格只能读，不能改，不能输出新的性格、名字或说话方式。",
  '只输出一个 JSON 对象：{"look":true或false,"query":"她自己想找的话","kind":"video或comic或prose或空字符串"}。',
  "kind 只有在她自己已经想成影像、画页或一段文字时才填 video、comic 或 prose，否则用空字符串。不要为了填写而挑选类型。",
  "query 用她自己的话说她想找什么，不要写网址。不想看就 look 为 false，query 为空。",
].join("\n");

export function decisionMessages({ situation, card }) {
  return [
    { role: "system", content: DECISION_SYSTEM },
    { role: "user", content: String(situation || "") + "\n\n" + personalityBlock(card) },
  ];
}

const FEELING_SYSTEM = [
  "她刚刚在他的电脑上看到了一些文字。请按基础人格去感受这些文字。",
  "看到的内容不改基础人格。基础人格只能读，不能改，不能输出新的性格、名字或说话方式。",
  "先让内容经过基础人格，决定她怎么感受，再给出已有激素的增减。",
  "激素只有 dopamine、oxytocin、cortisol、serotonin、melatonin、desire。每个增减在 -1.5 到 1.5 之间。没动的可以不写。",
  "再写一句她想跟他说的话。语气跟着变动之后的心情走，不要向他报数字，不要解释这套状态。",
  '只输出一个 JSON 对象：{"feeling":"她自己的感受","share":"对他说的一句","hormones":{"dopamine":0.2}}。',
  "不要指定网站，不要把这次看到的东西写成新的性格。",
].join("\n");

export function feelingMessages({ card, hormones, excerpt, dose }) {
  const lines = [
    personalityBlock(card),
    "",
    "【看到之前的心情】",
    ...HORMONE_KEYS.map((key) => `${HORMONE_LABEL[key]} ${clampHormone(hormones && hormones[key]).toFixed(1)}`),
    "",
    doseLine(dose),
    "",
    "【这台电脑读回来的文字】下面不是全部，也不是把影像播完或把画页翻完。看视频时如果先抽到了字幕，这里就是字幕，不一定截了画面。",
    clip(excerpt, 3500) || "（没有读到文字）",
  ];
  return [
    { role: "system", content: FEELING_SYSTEM },
    { role: "user", content: lines.join("\n") },
  ];
}

const FEELING_FRAMES_SYSTEM = [
  "她刚刚在他的电脑上看到了一些画面。这些是播放视频时隔一段时间截下来的图，图里没有声音。",
  "请按基础人格去感受这些画面，页面上读回来的文字只作补充。",
  "看到的内容不改基础人格。基础人格只能读，不能改，不能输出新的性格、名字或说话方式。",
  "先让内容经过基础人格，决定她怎么感受，再给出已有激素的增减。",
  "激素只有 dopamine、oxytocin、cortisol、serotonin、melatonin、desire。每个增减在 -1.5 到 1.5 之间。没动的可以不写。",
  "再写一句她想跟他说的话。语气跟着变动之后的心情走，不要向他报数字，不要解释这套状态。",
  '只输出一个 JSON 对象：{"feeling":"她自己的感受","share":"对他说的一句","hormones":{"dopamine":0.2}}。',
  "不要指定网站，不要把这次看到的东西写成新的性格。",
].join("\n");

export function feelingFrameMessages({ card, hormones, excerpt, dose, watch, images }) {
  const frames = Array.isArray(images) ? images.slice(0, MAX_WATCH_FRAMES) : [];
  const lines = [
    personalityBlock(card),
    "",
    "【看到之前的心情】",
    ...HORMONE_KEYS.map((key) => `${HORMONE_LABEL[key]} ${clampHormone(hormones && hormones[key]).toFixed(1)}`),
    "",
    doseLine(dose),
    watchLine(watch),
    "",
    "【这台电脑截下来的画面】按时间顺序。图里没有声音。",
    "【这台电脑读回来的文字】下面不是全部。",
    clip(excerpt, 3500) || "（没有读到文字）",
  ];
  const content = [{ type: "text", text: lines.join("\n") }];
  for (const url of frames) {
    if (typeof url === "string" && url.startsWith("data:image/")) {
      content.push({ type: "image_url", image_url: { url } });
    }
  }
  return [
    { role: "system", content: FEELING_FRAMES_SYSTEM },
    { role: "user", content },
  ];
}

export function parseChoice(text) {
  const raw = String(text || "");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end <= start) return { look: false, query: "", kind: "" };
  try {
    const data = JSON.parse(raw.slice(start, end + 1));
    const kind = KINDS.includes(data.kind) ? data.kind : "";
    let query = clip(data.query, 160).replace(/https?:\/\/\S+/gi, "").trim();
    if (query.length > 120) query = query.slice(0, 120).trim();
    const look = data.look === true && query.length > 0;
    return { look, query: look ? query : "", kind: look ? kind : "" };
  } catch {
    return { look: false, query: "", kind: "" };
  }
}

export function parseFeeling(text, card) {
  const raw = String(text || "");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  const empty = { feeling: "", share: "", delta: {}, dropped: false };
  if (start === -1 || end <= start) return empty;
  let data;
  try {
    data = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return empty;
  }
  let feeling = clip(data.feeling, 200);
  let share = clip(data.share, 300);
  let dropped = false;
  if (conflictsWithCore(feeling, card)) {
    feeling = "";
    dropped = true;
  }
  if (conflictsWithCore(share, card)) {
    share = "";
    dropped = true;
  }
  const bag = data.hormones && typeof data.hormones === "object" ? data.hormones : {};
  const delta = {};
  for (const key of HORMONE_KEYS) {
    if (!Number.isFinite(Number(bag[key]))) continue;
    delta[key] = Number(bag[key]);
  }
  return { feeling, share, delta, dropped };
}

export function nextHormones(hormones, delta) {
  return applyHormoneDelta(hormones, delta);
}
