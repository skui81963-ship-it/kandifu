// 和 Cloudflare Worker 说话。
// 这里没有钥匙。请求里只有聊天内容和本地记事的摘要。

const StudyApi = (() => {
  async function readSse(response, onEvent) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r/g, "");
      const frames = buffer.split("\n\n");
      // 最后一段可能还没收完，留到下一次。
      buffer = frames.pop() || "";
      for (const frame of frames) deliver(frame, onEvent);
    }
    if (buffer.trim()) deliver(buffer, onEvent);
  }

  function deliver(frame, onEvent) {
    const data = frame
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("");
    if (!data) return;
    try {
      onEvent(JSON.parse(data));
    } catch {
      // 半截 JSON 直接跳过，避免把整个聊天弄断。
    }
  }

  async function chat({ url, accessCode, mock, provider, messages, context, card, cloud, toolResult, onEvent }) {
    if (!url) {
      throw new Error("还没有后端地址。打开「设置」，在「后端地址」里填上。");
    }
    const headers = { "Content-Type": "application/json" };
    // 访问口令只放在请求头里，不放进聊天内容。后端没设口令时，这个头会被忽略。
    if (accessCode) headers["X-Access-Code"] = accessCode;
    const response = await fetch(url + "/api/chat", {
      method: "POST",
      headers,
      body: JSON.stringify({
        messages,
        context,
        card: card || null,
        mock: Boolean(mock),
        provider: provider === "gemini" ? "gemini" : "grok",
        cloud: cloud !== false,
        ...(toolResult ? { toolResult } : {}),
      }),
    });

    const type = response.headers.get("content-type") || "";
    if (!response.ok || type.includes("application/json")) {
      const errBody = await response.json().catch(() => ({}));
      if (response.status === 401 || errBody.code === "access_code") {
        const err = new Error(
          accessCode
            ? "访问口令不对。打开「设置」，在「访问口令」里重新填一遍。"
            : "这个后端需要访问口令。打开「设置」，在「访问口令」里填上就能聊了。",
        );
        err.code = "access_code";
        throw err;
      }
      const message = errBody.error || "暂时没有回音。";
      // detail 已在后端去掉钥匙，只用来看清是网络问题还是钥匙问题。
      const detail = errBody.detail ? "（" + errBody.detail + "）" : "";
      throw new Error(message + detail);
    }
    await readSse(response, onEvent);
  }

  async function health(url) {
    const response = await fetch(url + "/api/health");
    if (!response.ok) throw new Error("health " + response.status);
    return response.json();
  }

  // ---- 本机小助手桥 ----
  // 暗号只发给本机 5500 端口的网页，以及线上的 https://kandifu.pages.dev。别的网站拿不到。
  async function bridgeCall(base, path, options = {}, timeoutMs = 0) {
    let response;
    const abort = timeoutMs ? new AbortController() : null;
    const timer = abort ? setTimeout(() => abort.abort(), timeoutMs) : 0;
    try {
      response = await fetch(base + path, abort ? { ...options, signal: abort.signal } : options);
    } catch {
      const err = new Error("连不上小助手桥（" + base + "）。启动小助手桥的那个窗口可能没开。");
      err.code = "bridge_down";
      throw err;
    } finally {
      clearTimeout(timer);
    }
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const err = new Error(body.error || "小助手桥返回了错误 " + response.status);
      err.code = body.code || "bridge_" + response.status;
      throw err;
    }
    return body;
  }

  // timeoutMs：手机上没有本机桥，别傻等，很快放弃改走线上队列。
  async function bridgeToken(base, timeoutMs = 0) {
    const body = await bridgeCall(base, "/token", {}, timeoutMs);
    return body.token;
  }

  function bridgeStart(base, token, task, subdir) {
    return bridgeCall(base, "/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify({ task, subdir: subdir || undefined }),
    });
  }

  function bridgeJob(base, token, id) {
    return bridgeCall(base, "/jobs/" + encodeURIComponent(id), {
      headers: { Authorization: "Bearer " + token },
    });
  }

  // ---- 手机远程：线上信箱（Worker 的 /api/agent/jobs），家里电脑上的桥会来取 ----
  async function agentJobCall(url, accessCode, path, method = "GET", data) {
    if (!url) throw new Error("还没有后端地址。打开「设置」，在「后端地址」里填上。");
    const headers = {};
    if (data) headers["Content-Type"] = "application/json";
    if (accessCode) headers["X-Access-Code"] = accessCode;
    let response;
    try {
      response = await fetch(url + path, { method, headers, body: data ? JSON.stringify(data) : undefined });
    } catch {
      const err = new Error("连不上线上后端，检查一下网络。");
      err.code = "network";
      throw err;
    }
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const err = new Error(
        response.status === 401 || body.code === "access_code"
          ? "访问口令不对。打开「设置」，在「访问口令」里重新填一遍。"
          : body.error || "线上队列返回了错误 " + response.status,
      );
      err.code = body.code || "agent_" + response.status;
      err.status = response.status;
      throw err;
    }
    return body;
  }

  function agentJobCreate(url, accessCode, task, subdir) {
    return agentJobCall(url, accessCode, "/api/agent/jobs", "POST", { task, subdir: subdir || "" });
  }

  function agentJobGet(url, accessCode, id) {
    return agentJobCall(url, accessCode, "/api/agent/jobs/" + encodeURIComponent(id));
  }

  function agentJobCancel(url, accessCode, id) {
    return agentJobCall(url, accessCode, "/api/agent/jobs/" + encodeURIComponent(id) + "/cancel", "POST", {});
  }

  // 电脑传回来的文件：先凭访问口令换一个 5 分钟有效的下载链接（返回 { url, file }），再打开这个链接下载。
  function agentFileLink(url, accessCode, id) {
    return agentJobCall(url, accessCode, "/api/agent/files/" + encodeURIComponent(id) + "/link", "POST", {});
  }

  function mindState(url, accessCode) {
    return agentJobCall(url, accessCode, "/api/mind");
  }

  function mindRestore(url, accessCode, date) {
    return agentJobCall(url, accessCode, "/api/mind/restore", "POST", { date });
  }

  function glanceState(url, accessCode) {
    return agentJobCall(url, accessCode, "/api/glance");
  }

  return { chat, health, bridgeToken, bridgeStart, bridgeJob, agentJobCreate, agentJobGet, agentJobCancel, agentFileLink, mindState, mindRestore, glanceState };
})();
