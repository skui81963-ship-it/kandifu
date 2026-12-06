#!/usr/bin/env node
// 假的小助手，只用来测试：读 stdin 的任务，在当前文件夹建一个文件，打印 NDJSON。
import fs from "node:fs";
let task = "";
process.stdin.on("data", (c) => (task += c));
process.stdin.on("end", async () => {
  const say = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  say({ type: "session", sessionId: "fake-1", cwd: process.cwd() });
  if (/SLEEP/.test(task)) await new Promise((r) => setTimeout(r, 60000));
  if (/FAIL/.test(task)) { process.stderr.write("fake: boom\n"); process.exit(1); }
  say({ type: "tool_call", callId: "c1", tool: "write", input: {} });
  const name = /光合作用/.test(task) ? "光合作用.pptx" : "result.txt";
  fs.writeFileSync(name, "fake content for: " + task.slice(0, 80));
  await new Promise((r) => setTimeout(r, Number(process.env.FAKE_DELAY_MS || 300)));
  say({ type: "tool_result", callId: "c1", status: "completed", result: "ok" });
  say({ type: "final", sessionId: "fake-1", reason: { kind: "completed" }, text: `已经做好了：${name}（3 页：什么是光合作用、过程、意义）。` });
});
