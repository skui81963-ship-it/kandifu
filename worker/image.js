// 看图：校验网页传来的图片，并把它放进发给 xAI 的那一轮。
// 图片只在这一次请求里经过后端：不写 D1、不进日志、store:false 也不让 xAI 存。
// 网页会先把图缩到 1600 像素、压到 1MB 左右；这里只是再把一道关。

export const IMAGE_MARK = "[图片]";
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 解码后的上限。网页端目标是 1MB 以内
export const TOO_BIG_IMAGE = "这张图太大了（超过 2MB），换小一点的，或者让网页重新压缩一次。";
export const MAX_IMAGE_BODY = 3 * 1024 * 1024; // 带图时整个请求体的上限（base64 会大约 4/3）

const DATA_URL = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/;

// 看文件头，不只信声明的类型。
function sniff(b64) {
  let head;
  try {
    head = atob(b64.slice(0, 24));
  } catch {
    return "";
  }
  if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (head.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp";
  return "";
}

// 返回 { ok: true, dataUrl } 或 { ok: false, status, error }。
export function checkImage(value) {
  if (typeof value !== "string" || !value) return { ok: false, status: 400, error: "图片没传好，换一张再试。" };
  const match = DATA_URL.exec(value);
  if (!match) {
    const typed = /^data:([^;,]*)/.exec(value);
    if (typed && !/^image\/(jpeg|png|webp)$/.test(typed[1])) {
      return { ok: false, status: 415, error: "这种图片格式我还看不了，请用 JPG、PNG 或 WebP。" };
    }
    return { ok: false, status: 400, error: "图片没传好，换一张再试。" };
  }
  const [, type, b64] = match;
  const bytes = Math.floor((b64.length * 3) / 4) - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
  if (bytes > MAX_IMAGE_BYTES) {
    return { ok: false, status: 413, error: TOO_BIG_IMAGE };
  }
  const real = sniff(b64);
  if (!real) return { ok: false, status: 415, error: "这种图片格式我还看不了，请用 JPG、PNG 或 WebP。" };
  return { ok: true, dataUrl: `data:${real};base64,${b64}` };
}

// 只看最后一条发言带的图（更早的图只剩 [图片] 占位）。
// 返回 { image } 或 { error: {status, error} }。没有图时 image 为 null。
export function pickLatestImage(rawMessages) {
  const list = Array.isArray(rawMessages) ? rawMessages : [];
  const last = list[list.length - 1];
  if (!last || last.role !== "user" || last.image === undefined || last.image === null || last.image === "") {
    return { image: null };
  }
  const checked = checkImage(last.image);
  if (!checked.ok) return { error: { status: checked.status, error: checked.error } };
  return { image: checked.dataUrl };
}

// 把最后一条用户消息变成「图 + 字」。图在前，字在后。
export function withImage(messages, image) {
  if (!image || !messages.length) return messages;
  const out = messages.slice();
  const last = out[out.length - 1];
  if (last.role !== "user") return messages;
  const text = imageOnlyText(last.content);
  out[out.length - 1] = {
    role: "user",
    content: [
      { type: "input_image", image_url: image, detail: "high" },
      { type: "input_text", text },
    ],
  };
  return out;
}

// Gemini 用：把 data URL 拆成 { mimeType, data }。已经过 checkImage，格式一定对。
export function splitDataUrl(dataUrl) {
  const match = /^data:([^;]+);base64,(.+)$/.exec(String(dataUrl || ""));
  return match ? { mimeType: match[1], data: match[2] } : null;
}

// 只发了图、没写字时，给模型的那句话（Grok 和 Gemini 用同一句）。
export function imageOnlyText(content) {
  return content === IMAGE_MARK ? "（他发来一张图片，没有再写别的话。）" : content;
}

// 演示回复：认出有图，用角色的口吻接一句。
export function buildMockImageReply(payload) {
  const card = payload.card || {};
  const name = card.name || "";
  const user = card.userName || "你";
  const hello = user === "你" ? "你好" : user;
  const intro = name ? `${hello}，我是${name}。` : `${hello}。`;
  return `${intro}图片收到啦。\n\n（现在是演示模式，我还看不到图里画了什么；接上真钥匙以后，我就会认真看，再跟你聊。）`;
}
