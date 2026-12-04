// Web Push：把一条通知加密后交给苹果 / 微软 / 谷歌的推送服务。
// 用的是 @block65/webcrypto-web-push（只用 Web Crypto，能在 Cloudflare Workers 上跑）。

import { buildPushPayload } from "@block65/webcrypto-web-push";
import { listDevices, deleteDevice, touchDevice } from "./store.js";

export function pushReady(env) {
  return Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY);
}

function vapid(env) {
  return {
    subject: env.VAPID_SUBJECT || "https://kandifu.pages.dev",
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY,
  };
}

// data 会原样交给网页里的 sw.js。payload 必须小于约 3.9KB，正文先截短。
export async function sendToDevice(env, device, data, { ttl = 6 * 3600, urgency = "high" } = {}) {
  const subscription = {
    endpoint: device.endpoint,
    expirationTime: null,
    keys: { p256dh: device.p256dh, auth: device.auth },
  };
  const payload = await buildPushPayload({ data, options: { ttl, urgency } }, subscription, vapid(env));
  const res = await fetch(device.endpoint, payload);
  return res.status;
}

export async function sendToAll(env, data, options, now) {
  if (!pushReady(env)) return [];
  const results = [];
  for (const device of await listDevices(env)) {
    let status = 0;
    try {
      status = await sendToDevice(env, device, data, options);
    } catch (err) {
      status = -1;
      console.log("push error", device.platform, err && err.message);
    }
    // 404 / 410：这个订阅已经失效（比如删掉了主屏幕图标），以后不再发。
    if (status === 404 || status === 410) await deleteDevice(env, device.id);
    else if (status >= 200 && status < 300) await touchDevice(env, device.id, now);
    results.push({ device: device.id, platform: device.platform, status });
  }
  return results;
}
