// 端到端核对现场钉稿规则。用 node -I 无关（纯本地模块），直接 node verify-pinning.mjs 运行。
import { builtinPacks } from "./src/catalog/pack.mjs";
import { DraftEditor } from "./src/catalog/editor.mjs";
import { Session } from "./src/walk/session.mjs";
import { Transport } from "./src/walk/media.mjs";

let seconds = 0;
const make = pack => new Session(pack, { transport: new Transport({ now: () => seconds }), makeId: () => "run-1" });
const check = (name, actual, expected) => {
  const ok = actual === expected;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${JSON.stringify(actual)}`);
  if (!ok) process.exitCode = 1;
};

const pack = structuredClone(builtinPacks.get("tidal-pier"));
const session = make(pack);
session.start("front");
session.move({ x: 28, y: 32, accuracy: 2 }, "gps"); // 触发水位尺 v1
check("触发时钉住 v1", session.transport.current.revision, 1);
seconds = 9;

// 工作人员发布纠错稿 v2
const editor = new DraftEditor(session.pack);
editor.editStop("waterline", { x: 28, y: 32, radius: 5, language: "zh-CN", caption: "更正版水位标记", duration: 30 });
editor.publish(session.pack, next => session.replacePack(next));
check("发布后现场仍播原稿版本", session.transport.current.revision, 1);
check("原稿文案未被替换", session.transport.current.track.caption, "靠近水位尺，观察不同潮位留下的颜色。");
check("进度不因换稿跳变", session.transport.position(), 9);

// 段内换语言：仍用开播稿的英文语轨
session.setLanguage("en");
check("换语言仍是 v1", session.transport.current.revision, 1);
check("换语言用开播稿英文", session.transport.current.track.caption,
  "Look for the colors left by different tide levels.");

// 刷新：暂停、同一段、同一份稿。真实浏览器会从本地存储重新载入已发布的 v2 包。
const saved = session.snapshot();
const reopened = new Session(structuredClone(session.pack),
  { transport: new Transport({ now: () => seconds }) });
reopened.restore(saved);
check("刷新后暂停", reopened.transport.snapshot().paused, true);
check("刷新后仍是 v1", reopened.transport.current.revision, 1);
check("刷新后仍是同一段", reopened.transport.current.stopId, "waterline");
check("刷新后进度保留", reopened.transport.position(),
  9 / 18 * reopened.transport.current.track.duration);
check("刷新前无 heard（未听完）", reopened.journal.select("heard").length, 0);

// 继续听完原稿
reopened.togglePlayback();
seconds += reopened.transport.snapshot().duration;
reopened.tick();
const heard = reopened.journal.select("heard")[0];
check("heard 记录真正播完的 v1", heard.revision, 1);
check("heard 记录实际语轨", heard.trackLanguage, "en");

// 游客之后到达还没听过的点：用当前已发布的正确稿
reopened.move({ x: 48, y: 32, accuracy: 2 }, "gps");
reopened.choose("anchor");
// anchor 反向：从 junction(48,32) 往 east(88,23)，铆钉围栏中心 (60,34) 半径 8
reopened.move({ x: 55, y: 30, accuracy: 2 }, "gps");
reopened.move({ x: 60, y: 34, accuracy: 2 }, "gps");
check("新触发点使用最新发布版", reopened.transport.current.revision, 2);

// 连续再改两次，现场不跳稿
for (const caption of ["第三次稿", "第四次稿"]) {
  const e2 = new DraftEditor(reopened.pack);
  e2.editStop("chain-rivet", { x: 60, y: 34, radius: 8, language: "zh-CN", caption, duration: 23 });
  e2.publish(reopened.pack, next => reopened.replacePack(next));
}
check("连续发布不影响在播段", reopened.transport.current.revision, 2);
check("现场版本已到 v4", reopened.pack.revision, 4);
console.log(process.exitCode ? "--- 有失败 ---" : "--- 全部通过 ---");
