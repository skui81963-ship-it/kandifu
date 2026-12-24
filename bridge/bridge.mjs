// 小助手桥：只在你自己电脑上运行的一个小服务（127.0.0.1:8790）。
// 网页上点了「确认」以后，它才去叫本机的 AI 助手干活，
// 并且只让助手在一个固定的文件夹（工作区）里动手。
// 没有用任何第三方依赖，只用 Node 自带的模块。

import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { Readable } from "node:stream";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isGlanceTask, performGlance } from "./glance.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LOCAL_PAGE_ORIGIN_RE = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/;
export const OFFICIAL_PAGE_ORIGIN = "https://kandifu.pages.dev";
export const PAGE_ORIGINS = ["http://127.0.0.1:5500", "http://localhost:5500", OFFICIAL_PAGE_ORIGIN];

export function isAllowedPageOrigin(origin) {
  return LOCAL_PAGE_ORIGIN_RE.test(origin) || origin === OFFICIAL_PAGE_ORIGIN;
}

export const HTTP_BASE_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/;

function defaultHttp() {
  return {
    // Cherry 统一网关地址。只允许本机（密钥不会被发到别处）。
    baseUrl: "http://127.0.0.1:23333",
    // 统一网关的 API 密钥（Cherry 设置 → 统一网关里复制）。写在 config.json（已被 git 忽略），或用环境变量 CHERRY_API_KEY。
    apiKey: "",
    // 用哪个 Cherry 智能体（agent id）。
    agentId: "",
    // 无人值守时的权限："auto"（自动批准普通命令和文件修改）。不建议改成 bypassPermissions。
    permissionMode: "auto",
    // 查结果的间隔（毫秒）。
    pollMs: 1500,
  };
}

export const REMOTE_URL_RE = /^(https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?|http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?)$/;

function defaultRemote() {
  return {
    // 线上后端地址，例如 https://kandifu-worker.kandifu.workers.dev 。留空 = 不开手机远程。
    workerUrl: "",
    // 桥令牌（BRIDGE_TOKEN）。最简单：把下载的 bridge-token.txt 放进 bridge 文件夹，这里留空。
    // 也可以粘在这里，或用环境变量 KANDIFU_BRIDGE_TOKEN。不要发到聊天里。
    token: "",
    // 多久去看一次信箱（秒）。
    pollSeconds: 5,
  };
}

export function defaultConfig() {
  return {
    // 助手的命令。可以是命令名（要在 PATH 里），也可以是完整路径。
    agentCommand: "",
    // 传给助手的参数。任务文字从标准输入（stdin）送进去，不放在参数里。
    args: [],
    // 助手输出的格式："ndjson"（每行一个 JSON，最后一行 type 为 final）或 "text"（整段文字就是回答）。
    output: "ndjson",
    // 助手只能在这里干活。默认是桌面上的 kandifu-tasks 文件夹。
    workspace: path.join(os.homedir(), "Desktop", "kandifu-tasks"),
    timeoutMinutes: 10,
    // 干活方式："cli" = 启动一个命令行助手；"http" = 把任务交给本机 Cherry Studio 的统一网关（见 cherry-v2-agent-brief.md）。
    agentMode: "cli",
    http: defaultHttp(),
    // 手机远程：填了以后，桥会每隔几秒去线上 Worker 的信箱看看有没有手机上确认过的任务。
    remote: defaultRemote(),
    port: 8790,
    // 允许拿暗号的网页地址。一般不用改；网页换了端口才需要改这里。
    pageOrigins: PAGE_ORIGINS,
  };
}

export function loadConfig(dir = HERE) {
  const file = path.join(dir, "config.json");
  const config = defaultConfig();
  if (fs.existsSync(file)) {
    const raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    Object.assign(config, raw);
  }
  config.workspace = path.resolve(String(config.workspace).replace(/^~(?=$|[\\/])/, os.homedir()).replace(/%USERPROFILE%/gi, os.homedir()));
  config.args = Array.isArray(config.args) ? config.args.map(String) : [];
  config.pageOrigins = Array.isArray(config.pageOrigins)
    ? config.pageOrigins.map(String).filter(isAllowedPageOrigin)
    : PAGE_ORIGINS;
  config.timeoutMinutes = Math.max(1, Math.min(120, Number(config.timeoutMinutes) || 10));
  config.agentMode = config.agentMode === "http" ? "http" : "cli";
  config.http = { ...defaultHttp(), ...(config.http && typeof config.http === "object" ? config.http : {}) };
  if (process.env.CHERRY_API_KEY) config.http.apiKey = process.env.CHERRY_API_KEY;
  config.http.baseUrl = String(config.http.baseUrl || "").replace(/\/+$/, "");
  config.http.pollMs = Math.max(200, Number(config.http.pollMs) || 1500);
  config.remote = { ...defaultRemote(), ...(config.remote && typeof config.remote === "object" ? config.remote : {}) };
  if (process.env.KANDIFU_BRIDGE_TOKEN) config.remote.token = process.env.KANDIFU_BRIDGE_TOKEN;
  config.remote.workerUrl = String(config.remote.workerUrl || "").trim().replace(/\/+$/, "");
  config.remote.token = String(config.remote.token || "").trim();
  // 令牌只会是英文字母、数字、- 和 _；还是模板里的中文提示，就当没填。
  if (!/^[\x21-\x7e]+$/.test(config.remote.token)) config.remote.token = "";
  // 没写在 config.json 里，就看 bridge 文件夹里有没有下载来的 bridge-token.txt。
  const tokenFile = path.join(dir, "bridge-token.txt");
  if (!config.remote.token && fs.existsSync(tokenFile)) {
    config.remote.token = fs.readFileSync(tokenFile, "utf8").replace(/^\uFEFF/, "").trim();
    if (!/^[\x21-\x7e]+$/.test(config.remote.token)) config.remote.token = "";
  }
  config.remote.pollSeconds = Math.max(2, Math.min(60, Number(config.remote.pollSeconds) || 5));
  if (config.remote.workerUrl && !REMOTE_URL_RE.test(config.remote.workerUrl)) {
    throw new Error("remote.workerUrl 必须是 https:// 开头的网址（本机测试可以用 http://127.0.0.1:端口）");
  }
  if (config.agentMode === "http" && !HTTP_BASE_RE.test(config.http.baseUrl)) {
    throw new Error("http.baseUrl 只能是本机地址，例如 http://127.0.0.1:23333");
  }
  return config;
}

export function loadToken(dir = HERE) {
  const file = path.join(dir, ".token");
  if (fs.existsSync(file)) {
    const token = fs.readFileSync(file, "utf8").trim();
    if (token.length >= 32) return token;
  }
  const token = randomBytes(32).toString("hex");
  fs.writeFileSync(file, token + "\n", { mode: 0o600 });
  return token;
}

// 在 PATH 里找命令（Windows 会试 .cmd/.exe 这些后缀）。找到返回完整路径。
export function findCommand(command, env = process.env, platform = process.platform) {
  if (!command) return null;
  const exts = platform === "win32" ? ["", ...(env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";")] : [""];
  const hasDir = command.includes("/") || command.includes("\\");
  if (hasDir) {
    for (const ext of exts) {
      if (fs.existsSync(command + ext) && fs.statSync(command + ext).isFile()) return command + ext;
    }
    return null;
  }
  const dirs = String(env.PATH || env.Path || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, command + ext);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch {}
    }
  }
  return null;
}

// subdir 必须落在工作区里面，不能用 .. 跑出去。
export function resolveInside(workspace, subdir) {
  const root = path.resolve(workspace);
  if (subdir === undefined || subdir === null || subdir === "") return root;
  if (typeof subdir !== "string" || subdir.length > 200 || path.isAbsolute(subdir)) return null;
  const target = path.resolve(root, subdir);
  const rel = path.relative(root, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return target;
}

const SKIP = new Set(["node_modules", ".git", "__pycache__", ".venv"]);
export function snapshot(root, limit = 5000) {
  const map = new Map();
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (map.size >= limit) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP.has(entry.name)) walk(full);
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(full);
          map.set(full, st.size + ":" + st.mtimeMs);
        } catch {}
      }
    }
  };
  walk(root);
  return map;
}

export function diffSnapshots(before, after, root) {
  const created = [];
  const modified = [];
  for (const [file, sig] of after) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    if (!before.has(file)) created.push(rel);
    else if (before.get(file) !== sig) modified.push(rel);
  }
  return { created: created.sort().slice(0, 50), modified: modified.sort().slice(0, 50) };
}

// ---- 手机远程：哪些文件要送回手机 ----
// 做法：任务开始前给工作区拍一张「照片」（snapshot），做完再拍一张，新建的、改过的文件就是这件事的成果。
// 不需要助手配合，也不用约定输出文件夹：它把文件放在工作区的哪里都行。
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_UPLOAD_FILES = 10;
const NOT_OUTPUT_NAME = /^(~\$|thumbs\.db$|desktop\.ini$)|\.(tmp|part|crdownload|lock|swp)$/i;

export function collectOutputs(before, after, root, { maxBytes = MAX_UPLOAD_BYTES, maxFiles = MAX_UPLOAD_FILES } = {}) {
  const found = [];
  for (const [file, sig] of after) {
    const isNew = !before.has(file);
    if (!isNew && before.get(file) === sig) continue;
    const rel = path.relative(root, file).split(path.sep).join("/");
    const name = path.basename(file);
    // 隐藏文件夹/文件（.claude、.git 这类）和办公软件的临时文件不算成果。
    if (rel.split("/").some((part) => part.startsWith(".")) || NOT_OUTPUT_NAME.test(name)) continue;
    const [size, mtimeMs] = String(sig).split(":").map(Number);
    if (!size) continue;
    found.push({ rel, abs: file, name, size, mtimeMs, isNew });
  }
  // 新建的排前面，再按修改时间从新到旧。
  found.sort((a, b) => Number(b.isNew) - Number(a.isNew) || b.mtimeMs - a.mtimeMs);
  const send = [];
  const skipped = [];
  for (const item of found) {
    if (item.size > maxBytes) skipped.push({ name: item.name, size: item.size, reason: "too_large" });
    else if (send.length >= maxFiles) skipped.push({ name: item.name, size: item.size, reason: "too_many" });
    else send.push(item);
  }
  return { send, skipped };
}

export function humanSize(bytes) {
  if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + "MB";
  if (bytes >= 1024) return Math.round(bytes / 1024) + "KB";
  return bytes + "B";
}

// 从助手的输出里拿最后的回答。NDJSON 优先找 type=final 的那一行，没有就退回到最后一段 text，再不行就用原文。
export function extractAnswer(stdout, mode = "ndjson") {
  const text = String(stdout || "");
  if (mode === "ndjson") {
    let final = null;
    let lastText = "";
    let reason = null;
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const event = JSON.parse(trimmed);
        if (event.type === "final") {
          final = typeof event.text === "string" ? event.text : "";
          reason = event.reason || null;
        } else if (event.type === "text" && typeof event.text === "string") {
          lastText = event.text;
        } else if (event.type === "result" && typeof event.result === "string") {
          // 有些命令行助手最后一行是 {"type":"result","result":"..."}
          final = event.result;
        }
      } catch {}
    }
    if (final !== null && final.trim()) return { answer: final.trim(), reason };
    if (lastText.trim()) return { answer: lastText.trim(), reason };
  }
  return { answer: text.trim().slice(-4000), reason: null };
}

function progressFrom(line, job) {
  try {
    const event = JSON.parse(line);
    if (event.type === "tool_call" || event.type === "tool_use") {
      job.steps += 1;
      const name = event.tool || event.name || "工具";
      job.progress = `第 ${job.steps} 步：${String(name).slice(0, 40)}`;
    } else if (event.type === "status" && event.phase) {
      job.progress = job.steps ? job.progress : "正在想办法…";
    }
  } catch {}
}

function quoteWin(arg) {
  if (/^[\w\-.:\\/=@]+$/.test(arg)) return arg;
  return '"' + arg.replace(/"/g, '""') + '"';
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  }
}

export function startAgent(config, cwd, task) {
  const command = findCommand(config.agentCommand) || config.agentCommand;
  if (process.platform === "win32") {
    // .cmd/.bat 在 Windows 上必须经过 cmd.exe 才能启动。
    const line = [command, ...config.args].map(quoteWin).join(" ");
    return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", '"' + line + '"'], {
      cwd,
      windowsVerbatimArguments: true,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }
  return spawn(command, config.args, { cwd, detached: true, stdio: ["pipe", "pipe", "pipe"] });
}

// ---- http 模式：和本机 Cherry Studio 统一网关说话（约定见 cherry-v2-agent-brief.md） ----
export class CherryError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}

export function cherryClient(http, fetchImpl = fetch) {
  const base = http.baseUrl;
  const agent = encodeURIComponent(http.agentId);
  async function call(method, route, body, timeoutMs = 15000) {
    let res;
    try {
      res = await fetchImpl(base + route, {
        method,
        headers: { Authorization: "Bearer " + http.apiKey, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new CherryError("连不上 Cherry Studio 的统一网关（" + base + "）。请确认 Cherry 开着，并在 设置 → 统一网关 里启动了它。");
    }
    let data = null;
    try {
      data = await res.json();
    } catch {}
    if (res.ok) return data || {};
    const detail = data && (data.error?.message || data.error || data.message);
    const text = typeof detail === "string" ? detail.slice(0, 200) : "";
    if (res.status === 401 || res.status === 403) throw new CherryError("Cherry 不认这个 API 密钥（bridge/config.json 里的 http.apiKey）。", res.status);
    if (res.status === 404) throw new CherryError("Cherry 里找不到这个智能体或会话（http.agentId）。" + (text ? " " + text : ""), 404);
    if (res.status === 409) throw new CherryError("Cherry 里这个智能体还在忙。", 409);
    throw new CherryError(`Cherry 返回了错误（${res.status}）${text ? "：" + text : ""}`, res.status);
  }
  return {
    getAgent: () => call("GET", `/v1/agents/${agent}`),
    createSession: (name, workspacePath) => call("POST", `/v1/agents/${agent}/sessions`, { name, workspace_path: workspacePath }),
    sendMessage: (sessionId, content) =>
      call("POST", `/v1/agents/${agent}/sessions/${encodeURIComponent(sessionId)}/messages`, { content, permission_mode: http.permissionMode }),
    getRun: (sessionId) => call("GET", `/v1/agents/${agent}/sessions/${encodeURIComponent(sessionId)}/run`),
    cancel: (sessionId) => call("POST", `/v1/agents/${agent}/sessions/${encodeURIComponent(sessionId)}/cancel`, {}),
  };
}

export function createBridge(config, token, { startAgentImpl = startAgent } = {}) {
  const jobs = new Map();
  let running = null;
  const origins = config.pageOrigins || PAGE_ORIGINS;

  const headersFor = (origin) => {
    const headers = { "Content-Type": "application/json; charset=utf-8", Vary: "Origin", "Cache-Control": "no-store" };
    if (origin && origins.includes(origin)) {
      headers["Access-Control-Allow-Origin"] = origin;
      headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
      headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization";
      headers["Access-Control-Max-Age"] = "600";
      // 线上 https 网页访问本机 http://127.0.0.1 时，Chrome 会先问「能否访问本地网络」。
      headers["Access-Control-Allow-Private-Network"] = "true";
    }
    return headers;
  };
  const send = (res, status, body, origin) => {
    res.writeHead(status, headersFor(origin));
    res.end(body === null ? "" : JSON.stringify(body));
  };
  const authed = (req) => {
    const got = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const a = Buffer.from(got);
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const readBody = (req) =>
    new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > 32000) {
          reject(new Error("too large"));
          req.destroy();
        } else chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });

  const httpReady = () => Boolean(config.http?.baseUrl && config.http.apiKey && config.http.agentId);
  const health = async () => {
    if (config.agentMode === "http") {
      let agentFound = false;
      let note = null;
      if (httpReady()) {
        try {
          await cherryClient(config.http).getAgent();
          agentFound = true;
        } catch (err) {
          note = err.message;
        }
      }
      return {
        ok: true,
        name: "kandifu-bridge",
        agentMode: "http",
        agentConfigured: httpReady(),
        agentFound,
        note,
        workspace: config.workspace,
        busy: Boolean(running),
        remote: server.remoteStatus,
      };
    }
    const found = findCommand(config.agentCommand);
    return {
      ok: true,
      name: "kandifu-bridge",
      agentMode: "cli",
      agentConfigured: Boolean(config.agentCommand),
      agentFound: Boolean(found),
      agentCommand: config.agentCommand || null,
      workspace: config.workspace,
      busy: Boolean(running),
      remote: server.remoteStatus,
    };
  };

  const publicJob = (job) => ({
    id: job.id,
    status: job.status,
    progress: job.progress,
    answer: job.answer,
    exitCode: job.exitCode,
    error: job.error,
    files: job.files,
    workspace: job.cwd,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
  });

  const newJob = (cwd) => {
    const job = {
      id: randomUUID(),
      status: "running",
      progress: "小助手开工了",
      steps: 0,
      answer: "",
      exitCode: null,
      error: null,
      files: { created: [], modified: [] },
      outputs: { send: [], skipped: [] },
      cwd,
      startedAt: Date.now(),
      endedAt: null,
    };
    jobs.set(job.id, job);
    running = job;
    return job;
  };

  // http 模式：把任务交给 Cherry 统一网关，轮询结果。
  const runHttpJob = (task, cwd) => {
    const job = newJob(cwd);
    const before = snapshot(config.workspace);
    const client = cherryClient(config.http);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const finish = (status, error) => {
      job.status = status;
      if (error) job.error = error;
      const after = snapshot(config.workspace);
      job.files = diffSnapshots(before, after, config.workspace);
      job.outputs = collectOutputs(before, after, config.workspace);
      job.progress = status === "done" ? "做完了" : "停下了";
      job.endedAt = Date.now();
      if (running === job) running = null;
    };
    (async () => {
      let sessionId = null;
      try {
        const title = "小助手桥：" + task.replace(/\s+/g, " ").slice(0, 30);
        sessionId = String((await client.createSession(title, cwd)).id || "");
        if (!sessionId) throw new CherryError("Cherry 没有返回会话编号。");
        await client.sendMessage(sessionId, task);
        const deadline = job.startedAt + config.timeoutMinutes * 60000;
        let missed = 0;
        for (;;) {
          if (Date.now() > deadline) {
            try {
              await client.cancel(sessionId);
            } catch {}
            return finish("timeout", `超过 ${config.timeoutMinutes} 分钟还没做完，已经让它停下了。`);
          }
          await sleep(config.http.pollMs);
          let run;
          try {
            run = await client.getRun(sessionId);
            missed = 0;
          } catch (err) {
            // 偶尔一次查不到不算失败，连续几次才放弃。
            if (err.status === 404 || ++missed >= 5) throw err;
            continue;
          }
          if (run.progress) job.progress = String(run.progress).slice(0, 80);
          if (run.status === "running") continue;
          job.answer = String(run.text || "").slice(0, 6000);
          if (run.status === "done") return finish("done");
          if (run.status === "cancelled") return finish("failed", "任务被取消了。");
          return finish("failed", "小助手没做完" + (run.error ? "：" + String(run.error).slice(0, 300) : "。"));
        }
      } catch (err) {
        finish("failed", err instanceof CherryError ? err.message : "和 Cherry 通信出错：" + err.message);
      }
    })();
    return job;
  };

  const runJob = (task, cwd) => {
    if (config.agentMode === "http") return runHttpJob(task, cwd);
    const job = newJob(cwd);
    const before = snapshot(config.workspace);
    let stdout = "";
    let stderr = "";
    let lineBuf = "";
    let child;
    try {
      child = startAgentImpl(config, cwd, task);
    } catch (err) {
      job.status = "failed";
      job.error = "启动小助手失败：" + err.message;
      job.endedAt = Date.now();
      running = null;
      return job;
    }
    const timer = setTimeout(() => {
      job.timedOut = true;
      killTree(child);
    }, config.timeoutMinutes * 60000);
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      if (stdout.length < 4_000_000) stdout += text;
      lineBuf += text;
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() || "";
      for (const line of lines) progressFrom(line, job);
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4000);
    });
    child.on("error", (err) => {
      job.error = "启动小助手失败：" + err.message;
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      job.exitCode = code;
      const { answer, reason } = extractAnswer(stdout, config.output);
      job.answer = answer.slice(0, 6000);
      const after = snapshot(config.workspace);
      job.files = diffSnapshots(before, after, config.workspace);
      job.outputs = collectOutputs(before, after, config.workspace);
      if (job.timedOut) {
        job.status = "timeout";
        job.error = `超过 ${config.timeoutMinutes} 分钟还没做完，已经让它停下了。`;
      } else if (code === 0 && (!reason || reason.kind === undefined || reason.kind === "completed")) {
        job.status = "done";
      } else {
        job.status = "failed";
        if (!job.error) {
          const tail = stderr.trim().split(/\r?\n/).slice(-3).join(" ").slice(0, 300);
          job.error = `小助手没做完（退出码 ${code}）${tail ? "：" + tail : ""}`;
        }
      }
      job.progress = job.status === "done" ? "做完了" : "停下了";
      job.endedAt = Date.now();
      if (running === job) running = null;
    });
    child.stdin.on("error", () => {});
    child.stdin.end(task);
    return job;
  };

  // 开一件新任务。网页（本机）和手机远程（信箱）都走这里，所以检查完全一样。
  const startTask = (rawTask, subdir) => {
    const task = String(rawTask || "").trim();
    if (isGlanceTask(task)) return { status: 400, body: { error: "这不是交给写代码助手的活。", code: "glance_not_agent" } };
    if (!task) return { status: 400, body: { error: "任务是空的。" } };
    if (task.length > 8000) return { status: 400, body: { error: "任务太长了。" } };
    if (config.agentMode === "http") {
      if (!httpReady()) return { status: 503, body: { error: "还没设置 Cherry 的连接信息（bridge/config.json 里的 http.apiKey 和 http.agentId）。", code: "agent_not_configured" } };
    } else {
      if (!config.agentCommand) return { status: 503, body: { error: "还没设置小助手的命令（bridge/config.json 里的 agentCommand）。", code: "agent_not_configured" } };
      if (!findCommand(config.agentCommand)) return { status: 503, body: { error: `找不到小助手的命令：${config.agentCommand}`, code: "agent_not_found" } };
    }
    if (running) return { status: 409, body: { error: "小助手还在忙上一件事。", jobId: running.id } };
    fs.mkdirSync(config.workspace, { recursive: true });
    const cwd = resolveInside(config.workspace, subdir);
    if (!cwd) return { status: 400, body: { error: "子文件夹必须在工作区里面。" } };
    fs.mkdirSync(cwd, { recursive: true });
    const job = runJob(task, cwd);
    return { status: 202, body: { jobId: job.id, status: job.status }, job };
  };

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    // 防 DNS 重绑定：Host 必须是本机地址。
    const host = String(req.headers.host || "");
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return send(res, 403, { error: "bad host" }, null);
    if (origin && !origins.includes(origin)) return send(res, 403, { error: "这个网页来源不被允许。" }, null);
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "OPTIONS") return send(res, 204, null, origin);

    if (req.method === "GET" && url.pathname === "/health") return send(res, 200, await health(), origin);

    // 网页拿暗号：只给本机 5500 端口的网页，以及线上的 https://kandifu.pages.dev。别的网站、没有 Origin 的请求都拿不到。
    if (req.method === "GET" && url.pathname === "/token") {
      if (!origin || !origins.includes(origin)) return send(res, 403, { error: "只有本机网页能拿暗号。" }, origin);
      return send(res, 200, { token }, origin);
    }

    if (!authed(req)) return send(res, 401, { error: "暗号不对。" }, origin);

    if (req.method === "POST" && url.pathname === "/jobs") {
      let body;
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch {
        return send(res, 400, { error: "我没看懂这包数据。" }, origin);
      }
      const started = startTask(body.task, body.subdir);
      return send(res, started.status, started.body, origin);
    }

    const match = url.pathname.match(/^\/jobs\/([\w-]{36})$/);
    if (req.method === "GET" && match) {
      const job = jobs.get(match[1]);
      if (!job) return send(res, 404, { error: "没有这个任务。" }, origin);
      return send(res, 200, publicJob(job), origin);
    }
    return send(res, 404, { error: "没有这个地址。" }, origin);
  });
  server.jobs = jobs;
  server.startTask = startTask;
  server.isBusy = () => Boolean(running);
  server.publicJob = publicJob;
  server.remoteStatus = { configured: Boolean(config.remote && config.remote.workerUrl && config.remote.token), lastOkAt: null, lastError: null };
  return server;
}

// ---- 手机远程：去线上 Worker 的信箱取任务 ----
// 信箱里只有手机上点过「确认」的任务。取到后和本机网页派的活走同一条路（同样的检查、同样的 Cherry / 命令）。
export function createRemotePoller(config, server, { fetchImpl = fetch, log = console.log, waitMs = 500, platform = process.platform, spawnImpl = spawn } = {}) {
  const remote = config.remote || {};
  const base = remote.workerUrl;
  const status = server.remoteStatus || (server.remoteStatus = { configured: true, lastOkAt: null, lastError: null });
  let timer = null;
  let busy = false;
  let lastLogged = "";
  let everOk = false;
  const note = (message) => {
    status.lastError = message;
    if (message !== lastLogged) {
      lastLogged = message;
      if (message) log("手机远程：" + message);
    }
  };
  const call = async (route, body) => {
    let res;
    try {
      res = await fetchImpl(base + route, {
        method: "POST",
        headers: { Authorization: "Bearer " + remote.token, "Content-Type": "application/json", "X-Kandifu-Glance": "1" },
        body: JSON.stringify(body || {}),
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new Error("连不上线上后端（" + base + "），等网络好了会自己再试。");
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) throw new Error("桥令牌不对（bridge/config.json 里的 remote.token）。");
    if (res.status === 503 && data.code === "bridge_off") throw new Error("线上后端还没开通手机远程（没设 BRIDGE_TOKEN）。");
    if (!res.ok && res.status !== 409) throw new Error(`线上后端返回 ${res.status}${data.error ? "：" + String(data.error).slice(0, 120) : ""}`);
    return { status: res.status, data };
  };
  const resultOf = (job, sent = { uploaded: [], note: "" }) => ({
    status: job.status,
    answer: job.answer || "",
    error: job.error || "",
    exitCode: job.exitCode,
    workspace: job.cwd,
    files: job.files,
    // 已经传到线上、手机上能下载的文件（只有名字和大小）。没传成的原因写在 uploadNote 里。
    uploaded: sent.uploaded,
    uploadNote: sent.note,
    via: "remote",
  });

  // 把一个文件流式传给 Worker：不整个读进内存；带 Content-Length，R2 才肯直接收流。
  async function putFile(jobId, planned) {
    // 上传前再看一眼：文件还在不在、能不能读（Windows 上被 PowerPoint 之类打开着可能读不了）、现在多大。
    let item;
    try {
      const size = fs.statSync(planned.abs).size;
      fs.closeSync(fs.openSync(planned.abs, "r"));
      item = { ...planned, size };
    } catch {
      return { ok: false, reason: "unreadable", message: "读不了（可能正被别的程序打开着，关掉再试）" };
    }
    if (item.size === 0) return { ok: false, reason: "empty", message: "是空文件" };
    if (item.size > MAX_UPLOAD_BYTES) return { ok: false, reason: "too_large", message: `超过 ${humanSize(MAX_UPLOAD_BYTES)}` };
    const route = `/bridge/jobs/${encodeURIComponent(jobId)}/files?name=${encodeURIComponent(item.name)}`;
    // 按「至少每秒 50KB」估一个上限：最少 1 分钟，最多 15 分钟。
    const timeout = Math.round(Math.min(15 * 60000, Math.max(60000, (item.size / 50000) * 1000)));
    let res;
    try {
      res = await fetchImpl(base + route, {
        method: "PUT",
        headers: { Authorization: "Bearer " + remote.token, "Content-Length": String(item.size), "Content-Type": "application/octet-stream" },
        body: Readable.toWeb(fs.createReadStream(item.abs)),
        duplex: "half",
        signal: AbortSignal.timeout(timeout),
      });
    } catch (err) {
      return { ok: false, retry: true, reason: "network", message: "网络断了" };
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 201) return { ok: true, file: data.file };
    if (res.status === 503 && data.code === "files_off") return { ok: false, stop: true, reason: "files_off", message: "线上还没开通文件仓库（R2）" };
    if (res.status === 401) return { ok: false, stop: true, reason: "token", message: "桥令牌不对" };
    if (res.status === 409) return { ok: false, stop: true, reason: "closed", message: "这件事已经结束或被取消了" };
    if (res.status === 413) return { ok: false, reason: "too_large", message: "文件太大" };
    if (res.status === 429) return { ok: false, stop: true, reason: "too_many", message: "文件太多" };
    if (res.status >= 500) return { ok: false, retry: true, reason: "server", message: "线上后端出错（" + res.status + "）" };
    return { ok: false, reason: "rejected", message: "线上后端没收（" + res.status + (data.error ? "：" + String(data.error).slice(0, 80) : "") + "）" };
  }

  // 做完一件事后，把成果文件传上去。返回 { uploaded: [{name,size}], note }。出任何问题都不影响结果送回。
  async function uploadOutputs(jobId, job) {
    const plan = job.outputs || { send: [], skipped: [] };
    const uploaded = [];
    const problems = plan.skipped.map((item) =>
      item.reason === "too_large"
        ? `「${item.name}」${humanSize(item.size)}，超过 ${humanSize(MAX_UPLOAD_BYTES)}，没传到手机`
        : `「${item.name}」因为一件事最多传 ${MAX_UPLOAD_FILES} 个文件，没传`,
    );
    let stopped = false;
    for (const item of plan.send) {
      if (stopped) {
        problems.push(`「${item.name}」没传`);
        continue;
      }
      let out = await putFile(jobId, item);
      if (!out.ok && out.retry) {
        await new Promise((r) => setTimeout(r, 1500));
        out = await putFile(jobId, item);
      }
      if (out.ok) {
        uploaded.push({ name: out.file && out.file.name ? out.file.name : item.name, size: out.file && out.file.size ? out.file.size : item.size });
        log(`手机远程：文件「${item.name}」（${humanSize(item.size)}）已传到线上，手机上可以下载。`);
      } else {
        problems.push(`「${item.name}」${out.message}，没传到手机`);
        log(`手机远程：文件「${item.name}」没传成：${out.message}`);
        if (out.stop) stopped = true;
      }
    }
    return { uploaded, note: problems.length ? "有文件没传到手机：" + problems.join("；") + "。文件还在电脑的工作区里。" : "" };
  }
  const waitFor = async (job) => {
    while (job.status === "running") await new Promise((r) => setTimeout(r, waitMs));
    return job;
  };

  // 看一次信箱。返回这一轮做了什么，方便测试。
  async function tick() {
    if (busy) return { skipped: "busy" };
    if (server.isBusy()) return { skipped: "local" };
    busy = true;
    try {
      const claimed = await call("/bridge/jobs/claim");
      status.lastOkAt = Date.now();
      if (!everOk || status.lastError) log("手机远程：已连上线上信箱，等手机派活。");
      everOk = true;
      status.lastError = null;
      lastLogged = "";
      const item = claimed.data && claimed.data.job;
      if (!item) return { job: null };
      if (isGlanceTask(item.task)) {
        log("她要在这台电脑上打开浏览器看一看。");
        const outcome = await performGlance(item.task, { platform, spawnImpl, fetchImpl, jobId: item.id, remote });
        const posted = await call(`/bridge/jobs/${encodeURIComponent(item.id)}/result`, {
          status: outcome.status === "done" ? "done" : "failed",
          result: outcome,
        });
        log(`她看的这一眼已经送回（${outcome.status}）。`);
        return { job: item.id, glance: true, result: outcome, posted: posted.status };
      }
      log(`手机远程：收到一件事（${String(item.task).replace(/\s+/g, " ").slice(0, 40)}）`);
      const started = server.startTask(item.task, item.subdir);
      let result;
      if (!started.job) {
        result = { status: "failed", error: started.body.error || "小助手没能开工。", code: started.body.code || "", via: "remote" };
      } else {
        const finished = await waitFor(started.job);
        // 先传文件，再送结果：手机上看到「做完了」的时候，下载按钮已经在了。
        let sent = { uploaded: [], note: "" };
        try {
          sent = await uploadOutputs(item.id, finished);
        } catch (err) {
          sent = { uploaded: [], note: "传文件时出错了：" + String(err.message).slice(0, 80) + "。文件还在电脑的工作区里。" };
        }
        result = resultOf(finished, sent);
      }
      const posted = await call(`/bridge/jobs/${encodeURIComponent(item.id)}/result`, {
        status: result.status === "done" ? "done" : "failed",
        result,
      });
      log(`手机远程：做完了，结果已送回（${result.status}）`);
      return { job: item.id, result, posted: posted.status };
    } catch (err) {
      note(err.message);
      return { error: err.message };
    } finally {
      busy = false;
    }
  }

  return {
    tick,
    start() {
      if (timer) return;
      const loop = async () => {
        await tick();
        timer = setTimeout(loop, remote.pollSeconds * 1000);
      };
      timer = setTimeout(loop, 200);
    },
    stop() {
      clearTimeout(timer);
      timer = null;
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const config = loadConfig();
  const token = loadToken();
  fs.mkdirSync(config.workspace, { recursive: true });
  const server = createBridge(config, token);
  server.listen(config.port, "127.0.0.1", () => {
    const found = findCommand(config.agentCommand);
    console.log(`小助手桥已启动：http://127.0.0.1:${config.port}`);
    console.log(`工作区：${config.workspace}`);
    if (config.agentMode === "http") {
      console.log(`干活方式：Cherry Studio 统一网关 ${config.http.baseUrl}（智能体 ${config.http.agentId || "还没填"}）`);
      if (!config.http.apiKey || !config.http.agentId) console.log("还没填完 Cherry 的连接信息。编辑 config.json 里的 http.apiKey 和 http.agentId。");
    } else if (!config.agentCommand) console.log("还没设置小助手命令。复制 config.example.json 为 config.json 再填写 agentCommand。");
    else console.log(found ? `小助手命令：${found}` : `⚠ 找不到小助手命令：${config.agentCommand}`);
    if (config.remote.workerUrl && config.remote.token) {
      console.log(`手机远程：已打开，每 ${config.remote.pollSeconds} 秒看一次 ${config.remote.workerUrl} 的信箱。`);
      console.log(`文件回传：做出来的文件会自动传到手机上（每个最大 ${MAX_UPLOAD_BYTES / 1048576}MB，一件事最多 ${MAX_UPLOAD_FILES} 个）。`);
      createRemotePoller(config, server).start();
    } else if (config.remote.workerUrl || config.remote.token) {
      console.log("手机远程：remote.workerUrl 和 remote.token 要都填上才会打开。");
    } else {
      console.log("手机远程：没打开（config.json 里没有 remote）。只接本机网页派的活。");
    }
  });
}
