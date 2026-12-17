// 角色卡存在这台浏览器里。填了访问口令时，网页会另存一份到私有存储，别的设备可以读同一张。
// 导出的文件名建议用 .card.json。仓库的 .gitignore 会忽略这种文件，避免不小心提交。

const StudyCard = (() => {
  const KEY = "studybuddy.card.v1";
  const MAX_AVATAR = 1200000; // data: 地址的长度上限（约 880KB 的图片）

  function load() {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return null;
      return normalize(JSON.parse(raw));
    } catch (err) {
      console.warn("角色卡读不出来。", err);
      return null;
    }
  }

  function save(card) {
    const clean = normalize(card);
    if (!clean) throw new Error("角色卡至少要写名字或性格。");
    localStorage.setItem(KEY, JSON.stringify(clean));
    return clean;
  }

  function remove() {
    localStorage.removeItem(KEY);
  }

  // 发给后端时不要带头像。图片很大，模型也用不上。
  function forRequest(card) {
    const clean = normalize(card);
    if (!clean) return null;
    const copy = { ...clean };
    delete copy.avatar;
    return copy;
  }

  function displayName(card) {
    return (card && card.name) || "AI 学习搭档";
  }

  function avatarSrc(card) {
    if (card && typeof card.avatar === "string" && card.avatar.startsWith("data:image/")) return card.avatar;
    return "assets/placeholder.svg";
  }

  function clip(value, max) {
    const text = String(value || "").replace(/\s+/g, " ").trim();
    if (!text) return "";
    return text.length > max ? text.slice(0, max) : text;
  }

  function normalize(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) return null;
    const nicknames = input.nicknames && typeof input.nicknames === "object" ? input.nicknames : {};
    const examples = [];
    if (Array.isArray(input.examples)) {
      for (const item of input.examples) {
        if (examples.length >= 8) break;
        if (!item || typeof item !== "object") continue;
        const line = clip(item.line, 200);
        if (!line) continue;
        examples.push({ situation: clip(item.situation, 20) || "例句", line });
      }
    }
    let avatar = "";
    if (typeof input.avatar === "string" && input.avatar.startsWith("data:image/") && input.avatar.length <= MAX_AVATAR) {
      avatar = input.avatar;
    }
    const card = {
      version: 1,
      name: clip(input.name, 40),
      userName: clip(input.userName, 40),
      age: clip(input.age, 40),
      appearance: clip(input.appearance, 400),
      personality: clip(input.personality, 800),
      speakingStyle: clip(input.speakingStyle, 800),
      examples,
      nicknames: {
        daily: clip(nicknames.daily, 40),
        caring: clip(nicknames.caring, 40),
        teasing: clip(nicknames.teasing, 40),
        comforting: clip(nicknames.comforting, 40),
      },
      emotionalSupport: clip(input.emotionalSupport, 800),
      studyBuddy: clip(input.studyBuddy, 800),
      avatar,
    };
    const hasText = [card.name, card.personality, card.speakingStyle, card.studyBuddy, card.emotionalSupport, card.appearance].some(Boolean);
    return hasText ? card : null;
  }

  // 「场合|句子」每行一条，方便在表单里编辑。
  function examplesToText(card) {
    if (!card || !card.examples) return "";
    return card.examples.map((item) => item.situation + "|" + item.line).join("\n");
  }

  function textToExamples(text) {
    const examples = [];
    for (const line of String(text || "").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || examples.length >= 8) continue;
      const cut = trimmed.indexOf("|");
      if (cut === -1) examples.push({ situation: "例句", line: trimmed });
      else examples.push({ situation: trimmed.slice(0, cut).trim() || "例句", line: trimmed.slice(cut + 1).trim() });
    }
    return examples;
  }

  return { KEY, load, save, remove, forRequest, displayName, avatarSrc, normalize, examplesToText, textToExamples, MAX_AVATAR };
})();
