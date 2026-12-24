// 全站只有这个文件写「默认的后端地址」。
// 网页「设置」里可以在这台浏览器上临时改成别的地址（「后端地址」），不改这个文件。
//
// 千万不要把 xAI 的钥匙写在这里。钥匙只放在 Cloudflare Worker 的 Secret 里。
// 这个文件会公开出去，写进来的每个字别人都能看见。

(function () {
  // 网页开在自己电脑上（127.0.0.1 或 localhost）时，用本机的后端。
  var local = /^(127\.0\.0\.1|localhost|\[::1\])$/.test(window.location.hostname);

  window.STUDY_CONFIG = {
    // 本地演示：先在 worker 目录运行 npm run dev，再用这个地址。
    localWorkerUrl: "http://127.0.0.1:8787",

    // 上线以后的后端地址（Cloudflare Worker）。
    productionWorkerUrl: "https://kandifu-worker.kandifu.workers.dev",

    workerUrl: "",

    // 第二版：推送通知用的公钥。它本来就是公开的，不是机密；私钥只在 Cloudflare 的 Secret 里。
    // 要和 worker/wrangler.toml 里的 VAPID_PUBLIC_KEY 一模一样。
    vapidPublicKey: "BBgHqm4gE86woWH5wic_EsF9il7yJ_3mFcwQm4o8OS6ajOWrI8XR1FLph-YNlSfudqo-KbdWMJrsUxlHIe865Ek",

    // 本机小助手桥（bridge 文件夹）。只在你自己电脑上运行，网页确认后才会叫它干活。
    bridgeUrl: "http://127.0.0.1:8790",
  };
  window.STUDY_CONFIG.workerUrl = local
    ? window.STUDY_CONFIG.localWorkerUrl
    : window.STUDY_CONFIG.productionWorkerUrl;

  // 画面清单和图片都从后端来。尽早连上，后面下载能少等一轮握手。
  try {
    var pre = document.createElement("link");
    pre.rel = "preconnect";
    pre.href = window.STUDY_CONFIG.workerUrl;
    pre.crossOrigin = "anonymous";
    document.head.appendChild(pre);
  } catch (e) {
    /* 预连接失败也不挡打开页面 */
  }
})();
