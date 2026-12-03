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

    // 上线以后的后端地址。部署完 Worker，把 <子域名> 换成你自己的，
    // 例如 https://kandifu-worker.zhangsan.workers.dev
    // 还带着尖括号时，网页会提示「还没有后端地址」，不会乱连。
    productionWorkerUrl: "https://kandifu-worker.<子域名>.workers.dev",

    workerUrl: "",
  };
  window.STUDY_CONFIG.workerUrl = local
    ? window.STUDY_CONFIG.localWorkerUrl
    : window.STUDY_CONFIG.productionWorkerUrl;
})();
