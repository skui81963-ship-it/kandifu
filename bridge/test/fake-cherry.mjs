// 假的 Cherry Studio 统一网关：只实现我们约定的几个地址，用来测试桥的 http 模式。
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export function createFakeCherry({ key = "test-key", agentId = "agent-1", root }) {
  const sessions = new Map();
  const log = [];
  let counter = 0;
  const server = http.createServer(async (req, res) => {
    const json = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    log.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    if (!req.headers.authorization) return json(401, { error: "Unauthorized: missing credentials" });
    if (req.headers.authorization !== "Bearer " + key) return json(403, { error: "Forbidden" });
    const p = req.url.split("?")[0];
    if (req.method === "GET" && p === `/v1/agents/${agentId}`) return json(200, { id: agentId, name: "假智能体", type: "pi" });
    let m;
    if (req.method === "POST" && p === `/v1/agents/${agentId}/sessions`) {
      const ws = path.resolve(String(body.workspace_path || ""));
      if (!ws.startsWith(path.resolve(root) + path.sep) && ws !== path.resolve(root)) return json(400, { error: "workspace_path 不在允许的目录里" });
      fs.mkdirSync(ws, { recursive: true });
      const id = "s" + ++counter;
      sessions.set(id, { id, ws, status: "idle", polls: 0 });
      return json(201, { id });
    }
    if ((m = p.match(new RegExp(`^/v1/agents/${agentId}/sessions/([\\w-]+)/(messages|run|cancel)$`)))) {
      const s = sessions.get(m[1]);
      if (!s) return json(404, { error: "session not found" });
      if (req.method === "POST" && m[2] === "messages") {
        if (s.status === "running") return json(409, { error: "busy" });
        if (body.permission_mode !== "auto") return json(400, { error: "permission_mode?" });
        s.status = "running";
        s.polls = 0;
        s.content = String(body.content || "");
        return json(202, { status: "running" });
      }
      if (req.method === "GET" && m[2] === "run") {
        if (s.status === "running" && !/SLEEP/.test(s.content) && ++s.polls >= 2) {
          if (/FAIL/.test(s.content)) {
            s.status = "failed";
            s.error = "模型额度用完了";
          } else {
            fs.writeFileSync(path.join(s.ws, "结果.txt"), "做好了：" + s.content);
            if (/LOCK/.test(s.content) && process.platform !== "win32") {
              // 文件回传测试用：一个读不了的文件（模拟 Windows 上被别的程序占用）。
              fs.writeFileSync(path.join(s.ws, "占用中.docx"), "locked");
              fs.chmodSync(path.join(s.ws, "占用中.docx"), 0o000);
            }
            if (/BIG/.test(s.content)) {
              // 文件回传测试用：一个 20MB 的大文件，外加不该被传的隐藏文件、办公软件临时文件、空文件。
              const big = Buffer.alloc(20 * 1024 * 1024);
              for (let i = 0; i < big.length; i += 4096) big[i] = (i / 4096) % 251;
              fs.writeFileSync(path.join(s.ws, "期末复习（终稿）.pptx"), big);
              fs.mkdirSync(path.join(s.ws, ".claude"), { recursive: true });
              fs.writeFileSync(path.join(s.ws, ".claude", "session.json"), "{}");
              fs.writeFileSync(path.join(s.ws, "~$临时.docx"), "tmp");
              fs.writeFileSync(path.join(s.ws, "空的.txt"), "");
            }
            s.status = "done";
            s.text = "我做好了「结果.txt」。";
          }
        }
        return json(200, { status: s.status === "idle" ? "done" : s.status, progress: s.status === "running" ? "使用工具：Write" : "", text: s.text || "", error: s.error || null });
      }
      if (req.method === "POST" && m[2] === "cancel") {
        s.status = "cancelled";
        return json(200, { status: "cancelled" });
      }
    }
    return json(404, { error: "no such route" });
  });
  server.sessions = sessions;
  server.log = log;
  return server;
}
