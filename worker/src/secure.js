// 云端人设的加密：AES-GCM，钥匙是 Worker Secret「PERSONA_KEY」（32 字节，base64）。
// 数据库里只存乱码；没有这把钥匙就解不开。

function b64ToBytes(text) {
  const clean = String(text || "").trim().replace(/-/g, "+").replace(/_/g, "/");
  const padded = clean + "=".repeat((4 - (clean.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes) {
  let bin = "";
  const view = new Uint8Array(bytes);
  for (let i = 0; i < view.length; i += 1) bin += String.fromCharCode(view[i]);
  return btoa(bin);
}

const keyCache = new Map();
async function keyFor(secret) {
  if (!keyCache.has(secret)) {
    const raw = b64ToBytes(secret);
    if (raw.length !== 32) throw new Error("PERSONA_KEY 必须是 32 字节的 base64");
    keyCache.set(secret, crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]));
  }
  return keyCache.get(secret);
}

export async function sealJson(value, secret) {
  const key = await keyFor(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(value));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data);
  return "v1." + bytesToB64(iv) + "." + bytesToB64(sealed);
}

export async function openJson(blob, secret) {
  const [version, iv, body] = String(blob || "").split(".");
  if (version !== "v1" || !iv || !body) throw new Error("云端人设格式不对");
  const key = await keyFor(secret);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64ToBytes(iv) }, key, b64ToBytes(body));
  return JSON.parse(new TextDecoder().decode(plain));
}
