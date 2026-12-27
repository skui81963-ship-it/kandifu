# kandifu

这是一个空白的聊天网页。没有导入角色卡时，它不使用特定角色。你想要什么样的性格、称呼和头像，写在一张**角色卡**里，保存在自己的浏览器中。角色卡不会进这个公开仓库。

![演示模式下的聊天页](docs/mock-chat.png)

## 你先认识三个词

**HTML / CSS / JavaScript**
网页分三层。`index.html` 是结构。`css/style.css` 是样子。`js/` 里的文件是行为。

**API key（钥匙）**
谁拿着这把钥匙，谁就能用你的 xAI 账号去问 Grok，费用记在你的账上。钥匙只放在你自己电脑的 `worker/.dev.vars`，或者以后放进 Cloudflare 的 Secret。不要写进网页，不要发到 GitHub。

**角色卡**
一个 JSON 文件，描述搭档的名字、说话方式和头像。网站只在你这台浏览器里记住它。文件名用 `.card.json` 结尾时，git 会忽略它，避免不小心提交。

## 文件夹地图

| 文件 | 干什么 |
| --- | --- |
| `index.html` | 页面结构 |
| `css/style.css` | 颜色和布局 |
| `js/config.js` | 默认的后端地址，全站只写在这里 |
| `js/card.js` | 角色卡的读取、保存和校验 |
| `js/storage.js` | 聊天、记忆、专注记录、笔记存在 localStorage；填了口令后聊天还会和云端那份合并 |
| `js/api.js` | 把聊天和角色卡发给后端 |
| `js/app.js` | 按钮和页面 |
| `js/console.js` | 聊天页上的操作台：只显示她现在的情况，不派任务 |
| `js/tts.js` | 回复旁的小喇叭和「自动朗读」开关；后端没开语音时改用浏览器朗读；总开关关掉时隐藏这些控件 |
| `assets/placeholder.svg` | 还没有角色卡时的头像 |
| `assets/apple-touch-icon.png` | 手机主屏幕图标和浏览器标签小图标（180×180） |
| `apple-touch-icon.png` 以及根目录里其它 `apple-touch-icon*.png` | 同一张 180×180 面部图。iPhone 添加到主屏幕时会先向网站根目录要这些文件 |
| `favicon.ico` `favicon.png` | 浏览器标签小图标 |
| `assets/icon-512.png` | 安装到主屏幕时用的较大图标（512×512） |
| `examples/example.card.json` | 一张虚构的示例卡，可以导入试试 |
| `worker/persona.js` | 固定的安全底线，以及怎样把角色卡拼成提示 |
| `js/fitness.js` | 聊天里的 `[[workout:…]]` 标记：从气泡里藏起来，并记到后端。页面上不再放「练」按钮 |
| `worker/fitness.js` | `/api/health-data`（快捷指令上传）和 `/api/fitness*`（网页读写）、聊天时的运动摘要。数据存在 D1 |
| `docs/fitness-shortcut-guide.md` | 一步步教你在 iPhone 上做把 Apple Watch 数据寄过来的快捷指令 |
| `worker/tts.js` | `/api/tts` 语音合成（Fish，火山备选）。钥匙 `FISH_API_KEY` 和音色 `FISH_VOICE_ID` 只放 Secret。总开关 `TTS_ENABLED` 在 `wrangler.toml` |
| `js/cloud.js` | 第二版：通知、提醒、收件箱、云端人设、聊天记录同步 |
| `js/chat-sync.js` | 填了访问口令后，把聊天记录和云端那份合并 |
| `sw.js` | 第二版：收到推送时弹通知（Service Worker） |
| `worker/src/index.js` | 转发到 xAI（Grok）或 Gemini；没有钥匙时走演示回复；每分钟的定时任务入口 |
| `worker/src/hisstatus.js` | 他亲口说过的近况：记下、替换、过去了就清掉；开口前交给她。没有记下时不加这一块 |
| `worker/src/chatlog.js` | `/api/chat/log`：加密后的聊天记录，手机和电脑合并成同一份 |
| `worker/src/gemini.js` | Gemini 这条路：拼请求、读流、安全设置、把报错翻成中文（设置里可在 Grok 和 Gemini 间切换） |
| `worker/src/v2.js` | 第二版的接口：通知、提醒、收件箱、云端人设、设置 |
| `worker/src/proactive.js` | 第二版：到点提醒、早安晚安、主动消息（定时任务） |
| `worker/src/schedule.js` | 第二版：时区、安静时段、「该不该主动说话」的规则 |
| `worker/src/store.js` `secure.js` `push.js` | 第二版：数据库读写、云端人设加密、推送 |
| `worker/src/agentjobs.js` | 手机远程的「信箱」：手机派的活放在这里，家里电脑上的小助手桥来取 |
| `worker/src/agentfiles.js` | 手机远程的文件回传：电脑把做好的文件传到 R2，手机换一个 5 分钟有效的链接下载，7 天后自动删 |
| `worker/src/glance.js` `glancestore.js` | 她自己攒劲、决定看不看；阅读长度按激素抽；花费到暂定上限就停。上次聊完后心情还沉着时，过一段时间她会自己上网，看到的内容再推动激素 |
| `bridge/glance.mjs` `bridge/glance-watch.mjs` | 在他的 Windows 电脑上打开浏览器；普通页面读文字，视频则播放并截屏，把画面送回 |
| `worker/migrations/` | 第二版：数据库（D1）的建表语句（`0004_agent_files.sql` 是文件回传的记录表） |
| `worker/wrangler.toml` | 模型名、允许哪些网页调用（`ALLOWED_ORIGINS`） |
| `manifest.webmanifest` | 手机「添加到主屏幕」时用的名字和样式 |
| `start.bat` | Windows 双击启动 |
| `start.command` | macOS 双击启动 |

## 在自己电脑上用

这一步就够用。网站和后端都跑在你的电脑上，不必先部署到网上。

1. 安装 [Node.js](https://nodejs.org/) 18 或更新。终端里输入 `node -v`，能看到版本号即可。
2. 双击启动：
   - Windows：双击 `start.bat`
   - macOS：双击 `start.command`（第一次如果系统拦截，到「系统设置 → 隐私与安全性」里允许打开）
3. 浏览器会打开 <http://127.0.0.1:5500>。页面顶部如果写着「演示模式」，说明现在没有在花 xAI 的钱，回复是写好的示例。
4. 想让真正的 Grok 回答：到 <https://console.x.ai> 申请一把 API key。在 `worker` 目录把 `.dev.vars.example` 复制成 `.dev.vars`，写成一行：

   ```bash
   XAI_API_KEY=你的钥匙
   ```

   `.dev.vars` 已经被 git 忽略。保存后重新双击启动脚本。不要勾选设置里的「演示模式」。

也可以不用双击，自己开两个终端：

```bash
cd worker
npm install
npm test
npm run dev
```

另一个终端，在项目根目录：

```bash
python3 -m http.server 5500
```

然后打开 <http://127.0.0.1:5500>。不要直接双击 `index.html`。那样浏览器认为来源是 `null`，后端会拒绝。这叫 CORS：网页和接口不在同一个地址时，接口必须明确允许。这里允许你自己电脑上的 `localhost:5500` / `127.0.0.1:5500`，上线以后再加上 Pages 地址（见「上线到网上」）。

## 角色卡

设置页可以：导入、导出、用表单修改、移除。卡片存在 localStorage，和聊天记录分开。清空聊天记录不会删掉角色卡。

示例卡是虚构角色「小页」，用来看导入后名字和头像会不会换掉。导入 `examples/example.card.json` 即可。

一张卡长这样（头像可以不写，不写就用占位图）：

```json
{
  "version": 1,
  "name": "小页",
  "userName": "同学",
  "age": "二十出头",
  "appearance": "短发，圆框眼镜。",
  "personality": "温和、有耐心。",
  "speakingStyle": "口语化，短句。",
  "examples": [
    { "situation": "日常", "line": "今天的计划还剩哪一条？" }
  ],
  "nicknames": {
    "daily": "同学",
    "caring": "朋友",
    "teasing": "小马虎",
    "comforting": "伙伴"
  },
  "emotionalSupport": "先听，不急着讲道理。",
  "studyBuddy": "用大白话讲，讲完整理笔记。",
  "avatar": "data:image/svg+xml;base64,...."
}
```

| 字段 | 意思 |
| --- | --- |
| `name` | 搭档的名字 |
| `userName` | 你的名字。不填就称呼「你」 |
| `age` | 年龄或阶段，自由填写 |
| `appearance` | 外表描述 |
| `personality` | 性格 |
| `speakingStyle` | 说话方式 |
| `examples` | 例句。`situation` 是场合，`line` 是句子 |
| `nicknames.daily` | 平时怎么叫你 |
| `nicknames.caring` | 关心时 |
| `nicknames.teasing` | 捉弄或提醒迷糊时 |
| `nicknames.comforting` | 安慰时 |
| `emotionalSupport` | 你希望对方怎样陪你度过难过的时候 |
| `studyBuddy` | 怎样讲题、怎样督促 |
| `avatar` | 可选。`data:image/...;base64,...`，建议小于 800KB（选图时更大的会自动缩小再存） |

每次聊天，网页把卡片里的**文字**发给后端（不发送头像）。后端把它拼进提示，并始终加上一段不能被卡片关掉的安全底线：无条件接纳用户的情绪，不把普通的难过、疲惫或失败当成危机，也不做例行的安全盘问；只有在用户明确表达要伤害自己或结束生命的意图时，才温柔地建议也可以联系信任的真人，或拨打中国大陆心理援助热线 **12356**。

你自己的卡片请放在电脑别处，或放在项目里但使用 `.card.json` 结尾。`cards/` 目录和所有 `*.card.json` 都被忽略，只有 `examples/example.card.json` 这张示例会进入仓库。

## 页面上有什么

手机和电脑的样子不一样，用的是同一份数据。窗口宽度达到 900px 以上算电脑版。

**电脑版**：角色立绘占满大半个屏幕；聊天框是半透明的玻璃；左上角是状态，齿轮打开或收起设置。没有导入角色卡、也没有动作库时，立绘用占位图。有角色卡时，图片来自角色卡的头像，换图走 `js/app.js` 里的 `setCg(url)`。

放了动作库以后（`js/scene.js`，图在 R2 的 `studio/` 前缀，不进这个仓库），画面分成人物、椅子、背景三层，换动作只换人物那一层。电脑上帘子垂在两侧。她回复末尾的 `[[pose:编号]]` 会被藏起来用来换人物；这一轮没写编号，或编号对不上，就回到平时那张。上一轮的画面不会留到下一轮。他明确让她换表情、或说表情没变时，即使这一轮没写编号，画面也会换成另一张。编号的含义由她自己看图后写下，程序不预写标签。聊天头像另外存，不从动作库里挑。日记是单独点开的一本书，翻页看私密存储里的文字；这一版没有写日记或做杂事的立绘。

**手机版**：下面两个标签。

- **聊天**：按你电脑的时间问好。这句话是网页自己说的，不请求后端。没有角色卡时，问候里不出现名字。Enter 发送，Shift+Enter 换行。右侧小圆把手可以收起对话框。
- **设置**：角色卡、后端地址、访问口令、模型切换、导出和导入。

记忆分成几层，都存在加密的后端记录里，不进这个公开仓库。人格卡仍是只读的底色。她从经历里得到的看法另放在认知层，可以改，但必须能对回聊天原文；固定上文只放概述。她可以给自己补约束，但不能改用户定下的边界、基本安全规则或人格底色。聊天原文另存一份只读记录，共用聊天页仍只留最近 200 条，模型每轮仍只看最近大约 16 条。想起旧事时按这一轮的话题找回，不是只按心情挑选；这里用的是字面重合，不是向量检索。写入时打重要程度：低价值不主动出现，也不删掉。每晚整理会回头读对应原文，仍然不能改核心人设。

她开口前，如果已经记下他亲口说过、还没说已经过去的近况（例如累、烦、没睡好、状态不好，或某件还没过去的事），会把「他现在的状态」交给她。只记他这一句亲口说的话，不从很久以前的旧聊天里自动当成现在的状态。后来又说了新的近况，用新的替换旧的；他说之前那件事已经过去了，就清掉。没有记下时，提示里完全不加这一块。这一条存在 mind 那份加密记录里，和心情、印象、记忆球、做梦分开；那句近况滑出最近 16 条聊天之后，仍然交给她。

讲解时，回复末尾可能有程序标记，页面会藏起来并保存：

```text
[[memory:一句话]]
[[note:标题|要点|https://来源]]
```

想改标记的写法，要同时改 `worker/persona.js` 里的说明和 `js/app.js` 里的 `stripTags`。

## 她的操作台

网页是她接触这个世界的介质。聊天页上方是她的操作台：只显示现在的情况（想动的劲、他的电脑开着没有、花费记到哪了）。没有「派她去看什么」的按钮。

她想不想看，由自己攒的劲决定，不是每天固定时刻的清单。劲攒够了才醒，醒了只把现在的心情和近况告诉她。看不看、看什么由她定。她想找的话，由家里那台电脑打开浏览器去搜，不在这里指定小说站，也不把内容类型或每天几条写死。视频、漫画或一段文字要看多久，按当时的激素抽一个长度。

上次聊完后如果心情还沉着（现有颜色里的伤心跟着皮质醇走），过一段时间她会自己想做点事。这不是派给她的任务，也不是到点必须看。她自己决定去看、并且在他的电脑上看到内容之后，内容经过基础人格推动已有激素，情绪才可能变成别的，而不是一直停在悲伤。只靠时间漂回静息值，不会因为她自己做了什么而换成别的情绪。

看到的文字不改基础人格。有角色卡时只拿来读：内容先经过这套性格，再推动已有的六项激素（dopamine、oxytocin、cortisol、serotonin、melatonin、desire）。没有角色卡就不另编一套性格。看完想说的话先出现在这个网页的聊天里，分享去哪他还没定，所以是暂定。

花费有一个暂定上限，避免把余额花完。默认每月 30，单位按以前做梦那句「预算30」当时理解成的元来记，币种他没有确认，这个数字也不是他为「自己去看」定的。估价故意偏高。环境变量 `GLANCE_CAP_YUAN` 可以改这个暂定数字。钥匙仍然只放 Secret，用的是已经在用的 `DEEPSEEK_API_KEY`。

浏览器要在他的 Windows 电脑上打开。家里的小助手桥开着、并且配了手机远程之后，才会去取这件事。普通页面仍用默认浏览器打开，并在这台电脑上把页面文字读回来。遇到视频时，先在这台电脑上抽取字幕；字幕已经够看、她也没有要看画面时，就不再抽帧。字幕不够或需要看画面时，桥会另开一个程序操控的 Edge 或 Chrome，在这台电脑上播放，按激素抽到的停留长度隔一段时间截一张画面，最多 8 分钟、最多 8 张。截图里没有声音。画面送到后端后，用已经在用的 `DEEPSEEK_API_KEY` 和看图模型 `deepseek-flash`（可用 `DEEPSEEK_VISION_MODEL` 更换）让她按看到的画面感受。云端不会自己去把页面抓下来当作她看过。旧版桥如果还不会截屏，仍只读文字，也不会把这件事当成写代码的活。

## 模型

2026 年 12 月的 [xAI 文档](https://docs.x.ai/developers/models)里，旗舰模型是 `grok-4.7`。联网搜索在 [Responses API](https://docs.x.ai/developers/tools/web-search)：`https://api.x.ai/v1/responses`，工具是 `web_search`。旧的 `/v1/chat/completions` 已不再提供联网搜索，所以这里不用它。模型名在 `worker/wrangler.toml` 的 `XAI_MODEL`。

## Gemini（第二个聊天模型）

设置里的「聊天用哪个模型」可以在 Grok 和 Gemini 之间切换，选择存在这台浏览器里，每次聊天都会带上。人设、记忆、看图、叫小助手做事两边完全一样，只是换了大脑；回复下面的小字会写是哪个模型回的。

- 后端用 Gemini 官方的 `streamGenerateContent`（无状态，对话由我们带过去，Google 不替我们存）。默认模型 `gemini-4-hydrogen`：2026 年 12 月的[官方模型表](https://ai.google.dev/gemini-api/docs/models)里 Gemini 4 有 carbon（最强）、neon、hydrogen（快、便宜）三档，只有 hydrogen 有免费额度。想换，设 `GEMINI_MODEL`。
- 钥匙 `GEMINI_API_KEY` 只放 Worker 的 Secret（`npx wrangler secret put GEMINI_API_KEY`）。没放时，选了 Gemini 会明确提示，不会悄悄变演示。`/api/health` 里的 `providers` 只告诉网页「有没有钥匙」。
- 安全设置：Google 允许调的 5 类全部设为最松（`OFF`），我们没有再加任何自己的过滤。Google 写死的底线（比如涉及未成年人的内容）关不掉。被拦下来或回复为空时，网页会显示中文说明，不会卡住。
- 地区：Gemini 不服务香港和中国大陆，Worker 有时会从香港机房发出请求，Google 就会回 `User location is not supported`。后端认得这个错误并给出中文说明；要彻底避免，见 `wrangler.toml` 末尾的 `[placement]` 说明。
- 联网搜索用 Google Search（官方的「内置工具 + 自定义函数」组合）。免费档没有这个功能，后端会自动去掉它再试一次，聊天照常。

钥匙怎么拿见 `docs/gemini-key-guide.md`。

看图：聊天框旁的图片按钮可以发一张图（电脑选文件；iPhone 可拍照或选相册）。网页先把图缩到最长边 1600 像素、压成 1MB 以内的 JPEG，后端用 Responses API 的 `input_image`（[图片理解文档](https://docs.x.ai/docs/guides/image-understanding)）发给 `grok-4.7`，支持 JPEG、PNG、WebP。只有最新一轮带真图，更早的图在历史里变成 `[图片]`。图片不存服务器、不进日志；本地聊天记录里只留一张小缩略图（最近 30 张）。如果以后想换成别的看图模型，在 Worker 里设 `XAI_VISION_MODEL`，只对带图的那一轮生效。

## 上线到网上（Cloudflare）

想在 iPhone 上随时用，就要放到网上：网页放在 Cloudflare Pages，后端放在 Cloudflare Worker。两个都有免费额度。本地用顺了再做这一步也不迟。

先弄清三件事：

- **钥匙（`XAI_API_KEY`）** 只放在 Worker 的 Secret 里，不写进任何文件。
- **访问口令（`ACCESS_CODE`）** 是你自己编的一句话，比如 `橘子汽水2026`。网址一旦公开，任何人都能请求你的 Worker 并消耗你的 xAI 额度，口令就是那把锁。设置以后，除健康检查外的所有请求都要带对口令，不对就返回 401。**上线一定要设。**
- **角色卡永远不上传。** 仓库和 Pages 里只有空白模板，你的卡片只存在你自己设备的浏览器里（见下面「在 iPhone 上导入角色卡」）。

### 第 1 步：部署后端（Worker）

先注册 [Cloudflare](https://dash.cloudflare.com/)，再在 `worker` 目录运行：

```bash
npm install
npx wrangler login               # 浏览器会打开，登录 Cloudflare 并点「允许」
npx wrangler deploy              # 第一次会问你起一个 workers.dev 子域名，随便取
npx wrangler secret put XAI_API_KEY   # 按提示粘贴钥匙，回车。粘贴时屏幕不会显示，这是正常的
npx wrangler secret put ACCESS_CODE   # 粘贴你编的口令
```

`deploy` 成功后会打印后端地址，形如 `https://kandifu-worker.你的子域名.workers.dev`，记下来。浏览器打开它后面加 `/api/health`，看到 `"ok":true` 就是部署成功了。`"mock":false` 说明钥匙已经生效，`"locked":true` 说明口令已经生效。

### 第 2 步：部署网页（Pages）

1. 在 Cloudflare 控制台打开 Workers 和 Pages，点「创建应用程序」。页面最下面有一个小链接「Pages」（或「Get started / Continue to Pages」），点它，选「导入现有 Git 存储库」。
2. 连接 GitHub，选这个仓库，点「开始设置」。
3. 项目名称填 `kandifu`（网址就是 `https://kandifu.pages.dev`；如果名字被占用，Cloudflare 会加后缀，以它给你的为准）。
4. 生产分支选 `main`。框架预设选「无」。**构建命令留空。构建输出目录填 `/`（就是仓库根目录）。** 点「保存并部署」。
5. 以后每次往 `main` 推送新代码，Pages 会自动更新。

### 第 3 步：把两边接起来

1. 打开 `worker/wrangler.toml`，把 Pages 的网址加进 `ALLOWED_ORIGINS`（逗号隔开，结尾不要斜杠）：

   ```toml
   ALLOWED_ORIGINS = "http://127.0.0.1:5500,http://localhost:5500,https://kandifu.pages.dev"
   ```

   然后在 `worker` 目录再运行一次 `npx wrangler deploy`。不加的话，浏览器会因为 CORS 拦住请求。
2. 打开 `js/config.js`，把 `productionWorkerUrl` 里的 `<子域名>` 换成你自己的，提交并推送。Pages 会自动更新。
   > 不想改文件也可以：在网页「设置」里填「后端地址」，只对这台浏览器生效。
3. 在网页上打开「设置」，填「访问口令」，点「保存设置」。顶部显示「已连上」就通了。如果没填或填错，聊天时会提示你去填。

之后换了口令：`npx wrangler secret put ACCESS_CODE` 重新设一次，各个设备上的网页里也换成新的。

### 在 iPhone 上用（添加到主屏幕）

1. 用 **Safari**（不要用微信或其他浏览器里的内置页面）打开你的 Pages 网址。
2. 点屏幕底部中间的「分享」按钮（方框带向上箭头），向下滑，点「添加到主屏幕」，名字保持「坎荻芙如是说」，点右上角「添加」。
3. 回到桌面，**从这个新图标打开**。它会全屏打开，没有地址栏，像一个 App。
4. 注意：Safari 和主屏幕图标是两个互相独立的「小房间」，数据不共享。所以口令、角色卡都要在**从主屏幕图标打开之后**再设置和导入。
5. 主屏幕图标是根目录的 `apple-touch-icon.png`，和 `assets/apple-touch-icon.png` 是同一张脸。如果手机上还是旧图标，删掉旧图标，再重新添加到主屏幕。

### 在 iPhone 上导入角色卡

角色卡是私密文件，**不会也不应该上传到 GitHub 或 Pages**。把 `.card.json` 文件传到手机的「文件」App 里（AirDrop、iCloud 云盘、或微信「文件传输助手」保存到「文件」都行）。然后在主屏幕打开网页 → 「设置」 → 角色卡 → 「导入」，在弹出的选择器里点「浏览」，找到那个文件。导入后卡片只存在这个浏览器里。

头像是内嵌在卡片里的图片，几百 KB 以内浏览器都存得下。iPhone 的浏览器存储空间有限，不要塞超大头像。

### 常用的小命令

| 想做什么 | 命令（在 `worker` 目录） |
| --- | --- |
| 换钥匙 | `npx wrangler secret put XAI_API_KEY` |
| 换口令 | `npx wrangler secret put ACCESS_CODE` |
| 去掉口令（只建议本地调试用） | `npx wrangler secret delete ACCESS_CODE` |
| 看后端日志 | `npx wrangler tail` |
| 改了 `wrangler.toml` 或后端代码后更新 | `npx wrangler deploy` |

CORS 只限制「哪些网页能从浏览器调用」，拦不住别人直接请求。真正挡住陌生人的是访问口令，所以口令不要太短，也不要发到公开的地方。本地开发（`.dev.vars` 里没写 `ACCESS_CODE`）不需要口令。

语音可以先暂停、以后再开：在 `worker/wrangler.toml` 把 `TTS_ENABLED` 改成 `"false"`，再 `npx wrangler deploy`。关掉以后 `/api/tts` 不会调用 Fish（也就不会产生费用），网页会藏起小喇叭和「自动朗读」。Secret（`FISH_API_KEY`、`FISH_VOICE_ID`）和 Fish 上的音色都保留。要重新打开：把 `TTS_ENABLED` 改回 `"true"`，在 `worker` 目录再运行一次 `npx wrangler deploy`。

## 健身记录（Apple Watch 数据）

网页读不了 iPhone 的「健康」，所以由 iPhone 的**快捷指令**每天把数字寄给后端：`POST /api/health-data`，头部带 `X-Health-Token`（Secret `HEALTH_TOKEN`），正文是 JSON，比如 `{"date":"2026-12-03","steps":"8532","active_energy":"410","exercise_minutes":"35","resting_hr":"58","avg_hr":"71","sleep_hours":"7.2","weight_kg":"65","workouts":"跑步|32|310"}`。搭建教程见 `docs/fitness-shortcut-guide.md`。

- `HEALTH_TOKEN` 只能往 `/api/health-data` 写数据，不能聊天、不能读任何东西；也可以不设它，直接用访问口令。
- 数据存在 D1（`fitness_daily`、`fitness_workouts`），建表见 `worker/migrations/0002_fitness.sql`。需要先有 D1 绑定 `DB`（见 `wrangler.toml` 里的 `[[d1_databases]]`）。没有 D1 时这些接口返回 503，聊天不受影响。
- 她聊到运动、睡眠时，后端把最近 7 天的摘要放进提示；你告诉她「我刚做了 20 分钟俯卧撑」，她会在回复末尾写一行标记，网页替你记下。
- 测试：`cd worker && node test-fitness.mjs`（不联网，用 Node 自带的 SQLite 假装 D1）。
- 部署：`npx wrangler secret put HEALTH_TOKEN`，再 `npx wrangler d1 migrations apply kandifu-db --remote`，最后 `npx wrangler deploy`。数据里没有姓名和人设，只有数字和运动名。

## 第二版：提醒、早安晚安、主动消息

后端每分钟醒一次（Cron），查 D1 数据库里有没有该发的话；她写好一句，先放进「收件箱」，再推送到手机或电脑。打开网页时，网页会把收件箱里的话放进聊天。所以就算通知没开，打开网页也能看到她说过的话。

- **提醒**：聊天里说「明早 8 点叫我起床」「半小时后提醒我喝水」，她会在回复末尾写 `[[remind:2026-12-04 08:00|起床|once]]`（页面会藏起来），聊天里出现一张「⏰ 已设提醒」小卡片，可以撤销。也可以在「设置 → 提醒」里手动加、删。提醒不受安静时段限制。
- **早安**：安静时段结束时（默认 08:00）。如果你在安静时段开始后已经跟她说过话，就不再道早安。
- **晚安**：默认 23:30。你刚说过「晚安/去睡了」就不重复。
- **主动消息**：你 1 小时没说话，她主动找你一次；你不回，她不会接着发。每天最多 4 条；连续 3 条没被回复，她先安静等你（早安晚安也停）；道过晚安后到早上不再用这条打扰你。安静时段默认 01:00–08:00，都能在「设置」里改。
- **云端副本**：主动消息需要后端知道她是谁。人设卡的文字（不含头像）、记忆、笔记和最近 12 条聊天会用 `PERSONA_KEY` 加密后存进 D1。这 12 条只给主动消息用，网页不会读回来显示。导入或保存角色卡、每次聊天、每次打开网页都会自动更新；在「设置」里可以关掉或一键清除。

## 手机和电脑共用聊天记录

填了同一个访问口令后，网页会把聊天记录送到 `/api/chat/log`。后端用 `PERSONA_KEY` 加密（和云端人设同一种 AES-GCM），密文放在已有的 R2 私有桶里。打开页面、聊完一句、切回这个标签页时都会合并一次；页面开着时大约每 12 秒再对一次。

合并按每条消息自己的编号，两边同时聊会合成一份。删掉或清空会留下记号，免得另一台设备把旧记录送回来。一边拿着旧记录再同步，也不会盖掉另一边刚写上的新消息。没填口令、没网、或后端还没有文件仓库 / `PERSONA_KEY` 时，继续只用这台浏览器里的记录。

自己发出的消息可以撤回：点那条消息，再点「撤回」。手机和电脑都是这样。坎荻芙的回复不能撤回。撤回后原位置显示「已撤回」，原文从这台浏览器和加密的云端聊天记录里去掉；之后聊天不再把原文发给模型。已经生成的回复还在。没有时间限制。另一台设备同步后也会变成「已撤回」；它要是拿着旧记录再同步，原文也不会回来。

云端人设里那份截断的最近聊天仍然只给主动消息用，和这份完整记录分开。

上线时不用新的数据库迁移。需要已经有 R2 绑定 `FILES` 和 Secret `PERSONA_KEY`，然后部署 Worker 和网页。不要在用户说可以上线之前部署。

### 在 iPhone 上开通知

1. 必须从**主屏幕图标**打开（Safari 标签页里开不了），iOS 16.4 以上。
2. 「设置 → 通知、提醒和主动消息」→ 点「开启通知」→ 系统弹窗选「允许」。
3. 点「发测试通知」，锁屏应该弹出一条。

电脑上推荐用 Edge，同样在设置里点「开启通知」。Chrome 的推送要经过谷歌服务器，在中国大陆可能收不到。

### 第二版上线要多做的几步（在 `worker` 目录）

| 做什么 | 命令 |
| --- | --- |
| 建数据库（第一次） | `npx wrangler d1 create kandifu-db`，把输出的 `database_id` 填进 `wrangler.toml` |
| 建表 | `npx wrangler d1 migrations apply kandifu-db --remote` |
| 推送私钥、人设加密钥匙 | `npx wrangler secret put VAPID_PRIVATE_KEY`、`npx wrangler secret put PERSONA_KEY` |
| 上线 | `npx wrangler deploy`（会同时打开每分钟的定时任务） |

推送公钥 `VAPID_PUBLIC_KEY` 是公开的，写在 `wrangler.toml` 和 `js/config.js` 里，两处必须一样。Cloudflare 令牌需要额外的「Account → D1 → Edit」权限。

本地测试：`.dev.vars` 里写 `PERSONA_KEY`、`VAPID_PRIVATE_KEY` 和 `DEV_TICK=1`，再 `npx wrangler d1 migrations apply kandifu-db --local`、`npx wrangler dev --local`。`DEV_TICK=1` 会打开 `/api/dev/tick?now=…`（模拟某个时间跑一次定时任务），**线上千万不要设**。测试：`npm test`（规则）和 `npm run test:local`（对着本机后端联调）。

## 手机远程：文件传回手机

电脑上的小助手做出来的文件（PPT、文档、图片……）会自动传回手机，卡片上出现「下载」按钮。

- **怎么知道哪些是成果**：小助手桥在任务开始前给任务文件夹拍一张「快照」，做完再拍一张，新建和改过的文件就是成果。不用小助手配合，它把文件放在任务文件夹的哪一层都行。隐藏文件夹（`.` 开头）、办公软件的临时文件（`~$…`、`.tmp`）和空文件不传。
- **限制**：每个文件最大 50MB，一件事最多 10 个、加起来最多 100MB。超出的不传，卡片上会说明，文件还在电脑上。
- **放在哪、留多久**：Cloudflare R2（绑定名 `FILES`，桶名 `kandifu-files`），7 天后每分钟的定时任务会连文件带记录一起删掉。
- **谁能下**：下载要先凭访问口令换一个 5 分钟有效的链接（`POST /api/agent/files/<id>/link`），链接带签名，没有口令的人拿不到。电脑上传只认 `BRIDGE_TOKEN`。
- **iPhone 主屏幕里的网页**：直接打开下载链接会进到一个没有返回键的预览页，所以这种情况下按钮是「保存到手机」，走系统分享面板，选「存储到文件」。
- **上线要多做的几步**：先在 Cloudflare 开通 R2 并建桶（`npx wrangler r2 bucket create kandifu-files`），再 `npx wrangler d1 migrations apply kandifu-db --remote`，最后 `npx wrangler deploy`、部署网页，电脑上换新版 `bridge\bridge.mjs`。Cloudflare 令牌要加「Account → Workers R2 Storage → Edit」。
  一步步的教程：`docs/r2-setup-guide.md`。
- 没开通 R2 时，手机远程照常用，只是文件不会传回来（卡片上会写明）。

测试：`worker` 目录 `npm test`（含 `test-agentfiles.mjs`），`bridge` 目录 `npm test`（含 `test/upload.test.mjs`）。

## 常见问题

**顶部是「没连上」**
启动脚本或 `npm run dev` 是否还开着？地址是不是 `http://127.0.0.1:8787`？

**页面显示「线断了」，后端窗口里有 `Request.cf` 或 `TimeoutError`**
wrangler 启动时会先去 Cloudflare 取一份网络信息，网络连不上它就会等到超时。`start.bat` 和 `start.command` 已经设了 `CLOUDFLARE_CF_FETCH_ENABLED=false` 跳过这一步。如果你不是用启动脚本，而是自己开终端，先设上这个变量再 `npm run dev`（PowerShell：`$env:CLOUDFLARE_CF_FETCH_ENABLED="false"`；macOS/Linux：`export CLOUDFLARE_CF_FETCH_ENABLED=false`）。之后如果发消息还是超时，是连不上 `api.x.ai`，检查代理。

**控制台里出现 CORS**
不要双击 html 文件。用启动脚本，或 `python3 -m http.server 5500`。

**回复像背稿**
那是演示模式。放上 `.dev.vars` 里的钥匙，并关掉设置里的演示模式，才会按角色卡请 Grok 回答。

**角色卡导入后名字没变**
看设置页的名字有没有填上，再回到聊天。头像太大（选图时会自动压到约 800KB 以内；导入的角色卡文件里的头像超过约 880KB 会被忽略）时，浏览器可能存不下。

## 以后想做、这一版不做

- 语音聊天（另外在做）
- 情绪变化：不同情绪对应不同立绘（电脑版已经留好 `setCg(url)` 这个换图入口）
- 换成别的模型供应商

## 建议的阅读顺序

1. `index.html`
2. `css/style.css` 最上面的颜色
3. `js/config.js`
4. `js/card.js`
5. `js/app.js` 最后的 `boot()`
6. `worker/persona.js`
7. `worker/src/index.js`

## 第 4.1 版：手机版改版、学习专注模式

- 手机版（窗口宽度 899px 以下）：聊天页顶栏整条拿掉；对话框是毛玻璃，可以拖 / 点把手整块藏起来；设置里有「对话框透明度」（20–100%，默认 60%）和底栏样式（不透明 / 毛玻璃）。电脑版外观不变。
- 学习专注模式：在「学习 → 专注」或聊天里开始 / 结束。专注中右上角有计时条（时间 + 结束）。专注时换成专注立绘（在「学习 → 专注」里放图，只存在这台浏览器；没放就用平时那张）。结束时她问收获，记下时长和收获。
- 专注记录的云端副本：手机和电脑共用一份（时长 + 收获、正在进行的那段）。和云端人设一样用 `PERSONA_KEY` 加密后存进 D1 的 `focus_log` 表。两边离线改过也能合并：每段按「改得晚的算」，删掉的留记号。没开「云端副本」、没网、或 0006 还没跑时，安静地只用本机那份。导出备份里也有专注记录。
- 学习和工作上的问题交给电脑上的 Cherry 小助手，她再用自己的口吻简短转述。去掉了学习提醒和计划表。
- 上线前要先跑数据库升级（**不要在用户说「可以上线」之前做**）：`npx wrangler d1 migrations apply kandifu-db --remote`（0005、0006）。
- 主屏幕 App 的高度：iPhone 主屏幕 App 里，网页的视口有时比屏幕矮 59px（393×852 的屏幕上只有 793），下面那条是系统用页面背景色填的纯色，网页画不进去。所以 App 高度只取 `innerHeight`，不再撑到屏幕高度（撑了会把底栏下半截裁掉）；视口比屏幕矮时 `.app` 带 `short-vp`，底部安全区扣掉那 59px，聊天页的模糊底最后一段淡成奶油色，和下面那条纯色接上。
- 排查信息：主屏幕 App 里加不了 `?diag=1`，在「设置 → 显示排查」打开「显示排查信息」，左上角会出现一块黑底绿字（高度、安全区、显示模式等），截图即可。
- 对话框毛玻璃：对话框那块玻璃是真元素 `#card-glass`（不再是伪元素）；展开时它后面是清楚的整屏底图（`#cg-backdrop`），玻璃负责糊；藏起来时底图自己变成模糊底。
- 对话框毛玻璃（第三次修）：对话框后面那层糊过的立绘就是 `#cg-backdrop`（整屏、糊 14px，`.app` 的直接子元素，只用 `filter: blur`——这种写法在 iPhone 主屏幕 App 里确认能显示），对话框板 `#card-glass` 只负责上面半透明的奶油色（`--card-alpha-eff`：滑块 60% → 0.45，立绘明显透出来；100% 才完全不透明）。对话框藏起来时糊图淡出，立绘（上半屏那张）大小位置不变，下面是纯奶油色。不再用 `backdrop-filter`，也不再往板里放图。设置 → 显示排查里多了玻璃相关几行（alpha、奶油层、糊图、对话框中间那点上叠着哪些元素）。
- 竖长立绘当整屏背景（手机）：头像是竖长的（高 ÷ 宽 ≥ 1.4，比如 9:16 的全身图）时，`.app` 加 `cg-tall`：`#cg-backdrop` 变成整屏清楚的背景（cover、水平居中、贴顶，不糊、藏起来时也不淡出、不放大），对话框那块玻璃在它上面用 `backdrop-filter` 糊同一张图（大小位置一样，没有接缝），上面照旧盖奶油色。横图、方图、占位图完全照旧。设置 → 角色卡 →「选择头像」：800KB 以内原样保存，更大的缩到最长边 2800px 以内、压成 JPEG 再存。

