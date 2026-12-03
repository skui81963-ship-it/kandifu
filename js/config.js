// 全站只有这个文件写「默认的后端地址」。
// 网页「设置」里可以临时改成别的地址，存在这台浏览器里，不改这个文件。
//
// 千万不要把 xAI 的钥匙写在这里。钥匙只放在 Cloudflare Worker 的 Secret 里。
// 这个文件会被公开到 GitHub Pages，写进来的每个字别人都能看见。

window.STUDY_CONFIG = {
  // 本地演示：先在 worker 目录运行 npm run dev，再用这个地址。
  // 部署之后改成你的 Worker 网址，例如 https://kandifu.你的名字.workers.dev
  workerUrl: "http://127.0.0.1:8787",
};
