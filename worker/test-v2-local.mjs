// 第二版的联调测试：对着本机的 wrangler dev（本地 D1）跑一遍提醒、收件箱、早安晚安、主动消息。
// 用法：
//   1. .dev.vars 里写 ACCESS_CODE、PERSONA_KEY、VAPID_PRIVATE_KEY、DEV_TICK=1（不要写 XAI_API_KEY，走演示文字）
//   2. npx wrangler d1 migrations apply kandifu-db --local
//   3. npx wrangler dev --local --port 8797
//   4. BASE=http://127.0.0.1:8797 CODE=你的本地口令 node test-v2-local.mjs
import assert from "node:assert/strict";
import { parseLocalSpec } from "./src/schedule.js";

const BASE = process.env.BASE || "http://127.0.0.1:8797";
const CODE = process.env.CODE || "";
const TZ = "Asia/Shanghai";
const at = (spec) => parseLocalSpec(spec, TZ).due;
const iso = (spec) => new Date(at(spec)).toISOString();

async function call(path, { method = "GET", body, code = CODE } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (code) headers["X-Access-Code"] = code;
  const res = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const type = res.headers.get("content-type") || "";
  return { status: res.status, body: type.includes("json") ? await res.json() : await res.text() };
}
const tick = (spec) => call("/api/dev/tick?now=" + encodeURIComponent(iso(spec)), { method: "POST" });
const setState = (patch) => call("/api/dev/state", { method: "POST", body: patch });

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

const DEV_A = "device-aaaa-1111";
const DEV_B = "device-bbbb-2222";
const card = { name: "示例搭档", userName: "小明", personality: "温柔", speakingStyle: "短句" };

// 每次从干净的状态开始
await call("/api/persona", { method: "DELETE" });
for (const r of (await call("/api/reminders")).body.reminders || []) await call("/api/reminders/" + r.id, { method: "DELETE" });
await setState({ last_user_at: null, last_proactive_at: null, unanswered: 0, morning_date: null, night_date: null, night_ts: null, ping_date: null, ping_count: 0 });

await check("健康检查：云端和推送都已配置", async () => {
  const r = await call("/api/health", { code: "" });
  assert.equal(r.body.cloud, true);
  assert.equal(r.body.push, true);
});

await check("没口令不能读设置", async () => {
  assert.equal((await call("/api/prefs", { code: "" })).status, 401);
});

await check("设置：保存时区和安静时段，非法值被忽略", async () => {
  const r = await call("/api/prefs", { method: "PUT", body: { tz: TZ, quiet_start: "01:00", quiet_end: "08:00", night_at: "99:99" } });
  assert.equal(r.status, 200);
  assert.equal(r.body.prefs.tz, TZ);
  assert.equal(r.body.prefs.night_at, "23:30");
});

await check("上传云端人设", async () => {
  const r = await call("/api/persona", { method: "PUT", body: { card, memories: ["喜欢牛奶咖啡"], notes: [], messages: [] } });
  assert.equal(r.status, 200);
  assert.equal((await call("/api/prefs")).body.persona, true);
});

await check("没有名字的空卡不能上传", async () => {
  assert.equal((await call("/api/persona", { method: "PUT", body: { card: {} } })).status, 400);
});

await check("聊天会记下他最后说话的时间、清零未回复，并刷新云端最近聊天", async () => {
  await setState({ unanswered: 2 });
  const before = Date.now();
  const res = await fetch(BASE + "/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Access-Code": CODE },
    body: JSON.stringify({ mock: true, card, context: { memories: ["喜欢牛奶咖啡"] }, messages: [{ role: "user", content: "你好呀" }] }),
  });
  await res.text();
  await new Promise((r) => setTimeout(r, 500));
  const s = (await setState({})).body;
  assert.ok(s.last_user_at >= before, "last_user_at 没更新");
  assert.equal(s.unanswered, 0);
});

await check("提醒：过去的时间被拒绝，格式错误被拒绝", async () => {
  assert.equal((await call("/api/reminders", { method: "POST", body: { text: "喝水", when: "2020-01-01 08:00", tz: TZ } })).status, 400);
  assert.equal((await call("/api/reminders", { method: "POST", body: { text: "喝水", when: "明天早上", tz: TZ } })).status, 400);
});

let remId;
await check("提醒：新建、列出", async () => {
  const r = await call("/api/reminders", { method: "POST", body: { text: "起床", when: "2027-01-04 08:00", tz: TZ, repeat: "once" } });
  assert.equal(r.status, 201);
  remId = r.body.reminder.id;
  assert.equal(r.body.reminder.due_utc, at("2027-01-04 08:00"));
  const list = (await call("/api/reminders")).body.reminders;
  assert.ok(list.some((x) => x.id === remId));
});

await check("提醒：可以删", async () => {
  const r = await call("/api/reminders", { method: "POST", body: { text: "删掉我", when: "2027-01-05 08:00", tz: TZ } });
  assert.equal((await call("/api/reminders/" + r.body.reminder.id, { method: "DELETE" })).status, 200);
  assert.equal((await call("/api/reminders/" + r.body.reminder.id, { method: "DELETE" })).status, 404);
});

await check("到点前不发，到点发；只发一次；收件箱两台设备各收一次", async () => {
  // 让早安/1小时规则先别插手
  await setState({ morning_date: "2027-01-04", night_date: "2027-01-03", last_user_at: at("2027-01-04 07:50"), last_proactive_at: at("2027-01-04 07:55") });
  let r = await tick("2027-01-04 07:59");
  assert.equal(r.body.reminders.length, 0);
  r = await tick("2027-01-04 08:00");
  assert.equal(r.body.reminders.length, 1);
  assert.equal(r.body.reminders[0].status, "sent");
  assert.match(r.body.reminders[0].text, /起床/);
  r = await tick("2027-01-04 08:01");
  assert.equal(r.body.reminders.length, 0);
  assert.ok(!(await call("/api/reminders")).body.reminders.some((x) => x.id === remId), "一次性提醒发完应该不在待办里");

  const inboxA = (await call(`/api/inbox?device=${DEV_A}&since=0`)).body.messages;
  const mine = inboxA.filter((m) => m.kind === "reminder");
  assert.equal(mine.length, 1);
  await call("/api/inbox/ack", { method: "POST", body: { device: DEV_A, ids: mine.map((m) => m.id) } });
  await call("/api/inbox/ack", { method: "POST", body: { device: DEV_A, ids: mine.map((m) => m.id) } });
  assert.equal((await call(`/api/inbox?device=${DEV_A}&since=0`)).body.messages.filter((m) => m.kind === "reminder").length, 0);
  assert.equal((await call(`/api/inbox?device=${DEV_B}&since=0`)).body.messages.filter((m) => m.kind === "reminder").length, 1);
});

await check("每天重复的提醒发完会排到明天", async () => {
  const r = await call("/api/reminders", { method: "POST", body: { text: "吃药", when: "2027-01-06 09:00", tz: TZ, repeat: "daily" } });
  await setState({ morning_date: "2027-01-06", last_user_at: at("2027-01-06 08:50"), last_proactive_at: at("2027-01-06 08:55") });
  await tick("2027-01-06 09:00");
  const again = (await call("/api/reminders")).body.reminders.find((x) => x.id === r.body.reminder.id);
  assert.equal(again.due_utc, at("2027-01-07 09:00"));
  await call("/api/reminders/" + r.body.reminder.id, { method: "DELETE" });
});

await check("1 小时没理她：59 分不发，60 分发一次，之后不再发", async () => {
  await setState({ morning_date: "2027-01-10", night_date: "2027-01-09", night_ts: at("2027-01-09 23:30"), last_user_at: at("2027-01-10 14:00"), last_proactive_at: null, unanswered: 0, ping_date: null, ping_count: 0 });
  assert.equal((await tick("2027-01-10 14:59")).body.proactive, null);
  const r = await tick("2027-01-10 15:00");
  assert.equal(r.body.proactive.kind, "ping");
  assert.equal(r.body.proactive.claimed, true);
  assert.ok(r.body.proactive.text);
  assert.equal((await tick("2027-01-10 15:01")).body.proactive, null);
  assert.equal((await tick("2027-01-10 18:00")).body.proactive, null);
  const s = (await setState({})).body;
  assert.equal(s.unanswered, 1);
  assert.equal(s.ping_count, 1);
});

await check("他回了以后又沉默：可以再发；连续 3 条没回就停", async () => {
  await setState({ last_user_at: at("2027-01-10 18:30"), unanswered: 2 });
  const r = await tick("2027-01-10 19:30");
  assert.equal(r.body.proactive.kind, "ping");
  assert.equal((await setState({})).body.unanswered, 3);
  await setState({ last_user_at: at("2027-01-10 19:40") }); // 只改时间、不清零，模拟「还没回复」
  assert.equal((await tick("2027-01-10 20:40")).body.proactive, null);
});

await check("晚安 23:30 发；之后 1 小时规则不打扰；早上 08:00 早安", async () => {
  await setState({ unanswered: 0, last_user_at: at("2027-01-10 23:00"), last_proactive_at: at("2027-01-10 22:00"), night_date: "2027-01-09" });
  const n = await tick("2027-01-10 23:30");
  assert.equal(n.body.proactive.kind, "night");
  assert.equal(n.body.proactive.claimed, true);
  assert.equal((await tick("2027-01-10 23:31")).body.proactive, null);
  await setState({ last_user_at: at("2027-01-10 23:35") }); // 他回了一句，又不说话了
  assert.equal((await tick("2027-01-11 00:40")).body.proactive, null);
  assert.equal((await tick("2027-01-11 07:59")).body.proactive, null);
  const m = await tick("2027-01-11 08:00");
  assert.equal(m.body.proactive.kind, "morning");
  assert.equal(m.body.proactive.send, true);
  assert.ok(m.body.proactive.text);
});

await check("主动消息都进了收件箱", async () => {
  const kinds = (await call(`/api/inbox?device=${DEV_B}&since=0`)).body.messages.map((m) => m.kind);
  for (const k of ["ping", "night", "morning"]) assert.ok(kinds.includes(k), "缺 " + k);
});

await check("推送订阅：http 地址被拒，https 地址可以登记和注销", async () => {
  const bad = await call("/api/push/subscribe", { method: "POST", body: { device: DEV_A, subscription: { endpoint: "http://x.test/a", keys: { p256dh: "a", auth: "b" } } } });
  assert.equal(bad.status, 400);
  const ok = await call("/api/push/subscribe", { method: "POST", body: { device: DEV_A, platform: "test", subscription: { endpoint: "https://push.invalid/abc", keys: { p256dh: "BBBB", auth: "AAAA" } } } });
  assert.equal(ok.status, 200);
  assert.equal((await call(`/api/prefs?device=${DEV_A}`)).body.device, true);
  assert.equal((await call("/api/push/unsubscribe", { method: "POST", body: { device: DEV_A } })).status, 200);
  assert.equal((await call(`/api/prefs?device=${DEV_A}`)).body.device, false);
});

await check("清除云端数据：人设和收件箱都没了，主动消息停止", async () => {
  await call("/api/persona", { method: "DELETE" });
  assert.equal((await call("/api/prefs")).body.persona, false);
  assert.equal((await call(`/api/inbox?device=${DEV_B}&since=0`)).body.messages.length, 0);
  await setState({ last_user_at: at("2027-01-12 14:00"), last_proactive_at: null, unanswered: 0, morning_date: "2027-01-12" });
  const r = await tick("2027-01-12 15:00");
  assert.equal(r.body.proactive, null);
});

if (failed) {
  console.error(`\n${failed} 项没通过。`);
  process.exit(1);
}
console.log("\n第二版联调测试全部通过。");
