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

  async function chat({ url, mock, messages, context, card, onEvent }) {
    if (!url) {
      throw new Error("还没有 Worker 地址。打开「设置」填上。");
    }
    const response = await fetch(url + "/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages, context, card: card || null, mock: Boolean(mock) }),
    });

    const type = response.headers.get("content-type") || "";
    if (!response.ok || type.includes("application/json")) {
      const errBody = await response.json().catch(() => ({}));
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

  return { chat, health };
})();
