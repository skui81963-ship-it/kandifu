# 第三部分：手机远程（在手机上让坎荻芙叫家里电脑干活）

> 给谭sir：把下面整段交给电脑上的 agent 照做就行。标着【需要谭sir亲手做】的几步要你自己点。
> 前提：线上已经发布了手机远程（我们说「推」以后才会发布）。没发布之前，桥会提示「线上后端还没开通手机远程」，这是正常的。

~~~~
你是谭sir电脑上的操作助手。按顺序做，每一步做完对照「验收」。
规矩：
- 不读取、不打印、不复述 bridge\config.json 里的 apiKey，也不读取、不打印桥令牌（bridge-token.txt 的内容）。
- 只检查「有没有填」，不显示值。
- 不要把令牌发到任何聊天、网页或日志里。

## 它是怎么工作的（读一遍就好）
手机上点「确认」→ 任务放进线上信箱（Cloudflare Worker）→ 家里电脑上的小助手桥每 5 秒去信箱看一眼 → 取到就交给 Cherry 做 → 做完把结果送回信箱 → 手机上的她说「做好了，放在桌面 kandifu-tasks 里」。
电脑要开着，小助手桥窗口和 Cherry Studio 都要开着。电脑没开时，任务会在信箱里排队（最多一天），电脑一开就会做；手机上也可以取消还没被取走的任务。

## 第 1 步：换上新版的小助手桥（保留旧的 config.json）
1. 把新的 kandifu-xiaozhushou-qiao.zip 解压到一个新文件夹。
2. 把旧文件夹里的 `bridge\config.json` 复制到新文件夹的 `bridge\` 里（新压缩包里没有 config.json，这是故意的）。
3. 关掉旧的小助手桥窗口，以后都从新文件夹启动。
验收：新文件夹里有 `bridge\bridge.mjs`、`bridge\config.json`。

## 第 2 步：放桥令牌【需要谭sir亲手做】
谭sir会收到一个下载文件 `bridge-token.txt`（不会在聊天里发令牌）。
请他：把这个文件放进新文件夹的 `bridge\` 里，文件名必须正好是 `bridge-token.txt`（浏览器若改成 `bridge-token (1).txt`，要改回来）。放好后可以把「下载」文件夹里那份删掉。
不要打开、复制或念出里面的内容。
验收（只看有没有，不看内容）：
```
node -e "const fs=require('fs');const t=fs.readFileSync('bridge/bridge-token.txt','utf8').trim();console.log(t.length>=30?'令牌文件已放好（不显示内容）':'令牌文件好像是空的')"
```

## 第 3 步：在 config.json 里打开手机远程
用代码改，只加一个 remote 块，不碰 http 里的密钥：
```
node -e "const fs=require('fs');const f='bridge/config.json';const c=JSON.parse(fs.readFileSync(f,'utf8').replace(/^\uFEFF/,''));c.remote={workerUrl:'https://kandifu-worker.kandifu.workers.dev',token:(c.remote&&c.remote.token)||'',pollSeconds:5};fs.writeFileSync(f,JSON.stringify(c,null,2));console.log('remote 已加好');"
```
（token 留空即可，桥会自己读 bridge-token.txt。）
验收：输出「remote 已加好」。

## 第 4 步：启动并检查
在 `bridge` 目录运行 `node bridge.mjs`（或双击项目根目录的 start.bat）。窗口里应该看到：
- `手机远程：已打开，每 5 秒看一次 https://kandifu-worker.kandifu.workers.dev 的信箱。`
- `手机远程：已连上线上信箱，等手机派活。`
如果看到：
- 「桥令牌不对」：第 2 步的文件放错了或不是最新的，请谭sir重新下载放一次。
- 「线上后端还没开通手机远程」：线上还没发布，等谭sir说「推」以后再试。
- 「连不上线上后端」：检查网络/代理。
另开终端：`curl.exe http://127.0.0.1:8790/health`，看 `remote.configured` 为 true、`remote.lastOkAt` 有数字。

## 第 5 步：手机实测【需要谭sir亲手做】
1. 手机打开 https://kandifu.pages.dev ，说「帮我做一个三页的光合作用 PPT」，在卡片上点「确认」。
2. 卡片会显示「已经发给家里的电脑，等它来取…」，几秒后变成「家里的电脑接到了，小助手在做…」。
3. 做完她会说做好了，文件在桌面 kandifu-tasks 里。
4. 电脑没开时：等 2 分钟左右她会说电脑好像没开，任务在排队；可以点「取消这件事」。

## 做完后汇总（不许出现密钥和令牌）
告诉谭sir：新文件夹路径、令牌文件是否放好、桥窗口有没有显示「已连上线上信箱」、手机实测是否成功。
~~~~
