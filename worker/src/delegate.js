// 判断这一轮是不是用户明确要求在电脑上做事。
// 只看他刚说的话，以及紧跟着的追问；不看她口头答应了什么。
// 普通闲聊、提问、他已经做完的陈述，都不算派活。

const PROGRAM =
  /steam|微信|wechat|(?:^|[^a-z])qq(?:$|[^a-z])|chrome|edge|firefox|vscode|discord|telegram|spotify|网易云|浏览器|程序|软件|游戏|应用|客户端/i;

const CLOSE_VERB = /关闭|关掉|关上|关了|关一下|退出|停掉|\b(?:kill|quit|close|exit)\b/i;
const OPEN_VERB = /打开|启动|开启/;
const MAKE_TASK =
  /(做|写|生成|制作).{0,16}(ppt|幻灯片|文档|表格|文件)|改.{0,8}文件|整理.{0,8}(文件夹|桌面|目录)|(跑|运行).{0,6}命令|在.{0,6}电脑上.{0,16}(做|写|改|关|打开|运行|整理|退出)/i;

const QUESTION = /怎么|如何|为什么|是什么|好玩吗|好不好玩|能不能关|可不可以关/;
const REQUEST_MARK = /帮我|请你|请帮|麻烦|试一下|去关|给我关|给我退/;
const REPORT = /^(我|我刚|我已经|刚才|已经).{0,24}(关了|关掉了|退出了|关闭了|打开了)/;
const NUDGE =
  /关了吗|关掉了吗|退出了吗|还没关|怎么还没|再试一次|再关一次|再发一次|发出去了吗|派出去了吗|真的发了|到底关了|把它关|把它退出|关掉它|退出它|去关啊|关一下啊/;

export const FORCE_DELEGATE_CHOICE = { type: "function", name: "delegate_to_agent" };

export const DELEGATE_RETRY_NOTE =
  "这一轮用户明确要求在电脑上做事。必须调用 delegate_to_agent，kind 用 make。" +
  "确认卡片会出现在聊天网页里，等他在网页上点确认后才会执行，不是电脑上的系统弹窗。" +
  "答应了就要真的调用派活工具，不要只口头说已经发出去了。";

function userTexts(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const out = [];
  for (const message of list) {
    if (!message || message.role !== "user") continue;
    const text = String(message.content || "").trim();
    if (text) out.push(text);
  }
  return out;
}

export function explicitComputerTask(text) {
  const value = String(text || "").trim();
  if (!value) return false;
  if (QUESTION.test(value) && !REQUEST_MARK.test(value)) return false;
  if (REPORT.test(value) && !REQUEST_MARK.test(value)) return false;
  if (MAKE_TASK.test(value)) return true;
  if (CLOSE_VERB.test(value) && PROGRAM.test(value)) return true;
  if (OPEN_VERB.test(value) && PROGRAM.test(value)) return true;
  if (/小助手/.test(value) && /(关闭|关掉|退出|做|写|改|跑|打开)/.test(value)) return true;
  return false;
}

function isNudge(text) {
  return NUDGE.test(String(text || ""));
}

// 返回 { task, kind: "make" }；这一轮不该强制派活时返回 null。
export function computerDelegateRequest(messages) {
  const users = userTexts(messages);
  if (!users.length) return null;
  const last = users[users.length - 1];
  if (explicitComputerTask(last)) return { task: last.slice(0, 400), kind: "make" };
  if (!isNudge(last)) return null;
  for (let i = users.length - 2; i >= 0 && i >= users.length - 8; i -= 1) {
    if (explicitComputerTask(users[i])) return { task: users[i].slice(0, 400), kind: "make" };
  }
  return null;
}

export function delegateCallReady(call, parseArgs) {
  if (!call || !call.call_id) return false;
  const args = parseArgs(call.arguments);
  return Boolean(args && args.task);
}
