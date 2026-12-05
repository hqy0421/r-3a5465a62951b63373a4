import test from "node:test";
import assert from "node:assert/strict";
import { builtinPacks, parsePack, serializePack, validatePack } from "../src/catalog/pack.mjs";
import { DraftEditor } from "../src/catalog/editor.mjs";
import { exportJournal, readState, storageKey, writeState } from "../src/walk/journal.mjs";
import { Transport } from "../src/walk/media.mjs";
import { Session } from "../src/walk/session.mjs";

const pack = () => structuredClone(builtinPacks.get("tidal-pier"));
const sessionFor = (exhibit = pack()) => {
  let seconds = 0;
  const session = new Session(exhibit, { transport: new Transport({ now: () => seconds }), makeId: () => "walk-a" });
  return { session, clock: () => seconds, advance: delta => seconds += delta, at: time => { seconds = time; } };
};
const visit = (session, x, y, accuracy = 2) => session.move({x, y, accuracy}, "gps");
const cues = session => session.journal.select("cue").map(entry => [entry.legId, entry.stopId]);

test("alternate entrance splits one overlapping landmark by route ownership", () => {
  const {session} = sessionFor();
  session.start("reverse");
  assert.equal(session.cursor.direction, -1);
  visit(session, 60, 34);
  visit(session, 72, 25);
  visit(session, 60, 34);
  assert.deepEqual(cues(session), [["anchor", "chain-rivet"]]);
  visit(session, 48, 32);
  assert.equal(session.cursor.status, "branch");
  assert.deepEqual(session.options().map(leg => leg.id), ["arrival", "reed"]);
  assert.throws(() => session.choose("archive-walk"), /分岔/);
  session.choose("reed");
  visit(session, 60, 34);
  assert.deepEqual(cues(session), [["anchor", "chain-rivet"], ["reed", "reed-rivet"]]);
  assert.deepEqual(session.journal.select("choice").map(event => [event.previousLeg, event.legId, event.direction]), [["anchor","reed",1]]);
});

test("location quality rejection cannot advance cursor or claim a cue", () => {
  const {session} = sessionFor();
  session.start("front");
  assert.equal(visit(session, 28, 32, 15).accepted, false);
  assert.equal(visit(session, -10, 32).accepted, false);
  assert.equal(session.cursor.x, 9);
  assert.deepEqual(cues(session), []);
  assert.equal(visit(session, 23, 32).accepted, true);
  assert.deepEqual(cues(session), [["arrival","waterline"]]);
});

test("layer switch retains cursor identity and language uses proportional media progress", () => {
  const {session, advance} = sessionFor();
  session.start("reverse");
  visit(session, 60, 34);
  advance(11.5);
  assert.equal(session.transport.position(), 11.5);
  session.setLayer("survey");
  assert.equal(session.transport.position(), 11.5);
  session.setLanguage("en");
  assert.deepEqual(session.transport.snapshot(),
    {stopId:"chain-rivet", language:"en", revision:1, offset:13.5, duration:27, paused:false});
  assert.deepEqual([session.cursor.x, session.cursor.y, session.cursor.direction, session.journal.runId], [60,34,-1,"walk-a"]);
  advance(20);
  assert.equal(session.tick(), true);
  assert.equal(session.tick(), false);
  assert.equal(session.journal.select("heard")[0].trackLanguage, "en");
  assert.equal(cues(session).length, 1);
});

test("missing English media falls back while requested language remains English", () => {
  const {session} = sessionFor();
  session.setLanguage("en");
  session.start("front");
  visit(session, 48, 32);
  session.choose("reed");
  visit(session, 88, 44);
  session.choose("archive-walk");
  visit(session, 73, 48);
  assert.equal(session.language, "en");
  assert.equal(session.transport.snapshot().language, "zh-CN");
  assert.equal(session.journal.select("cue")[0].trackLanguage, "zh-CN");
});

test("a published revision never interrupts the active segment, which stays pinned to its opening draft", () => {
  const {session, advance} = sessionFor();
  session.start("front");
  visit(session, 28, 32);
  advance(9);
  const editor = new DraftEditor(session.pack);
  editor.editStop("waterline", {x:30, y:32, radius:4, language:"zh-CN", caption:"更正版水位标记", duration:30});
  assert.equal(editor.preview("waterline", {x:24,y:32}, "zh-CN").inside, false);
  assert.equal(session.stop("waterline").center.x, 28);
  editor.publish(session.pack, next => session.replacePack(next));
  assert.equal(session.pack.revision, 2);
  // 正在播的一段保持开播时的原稿，比例进度不被换稿改写。
  assert.equal(session.transport.current.revision, 1);
  assert.equal(session.transport.current.track.caption, "靠近水位尺，观察不同潮位留下的颜色。");
  assert.equal(session.transport.position(), 9);
  assert.equal(session.journal.select("cue")[0].revision, 1);
  assert.equal(session.journal.select("revision")[0].previousRevision, 1);
  // 段内换语言仍取开播版本的英文语轨，而不是新发布版本。
  session.setLanguage("en");
  assert.equal(session.transport.current.revision, 1);
  assert.equal(session.transport.current.track.caption, "Look for the colors left by different tide levels.");
  advance(session.transport.snapshot().duration - session.transport.position());
  assert.equal(session.tick(), true);
  const heard = session.journal.select("heard")[0];
  assert.equal(heard.revision, 1);
  assert.equal(heard.trackLanguage, "en");
  assert.throws(() => editor.publish(pack(), () => assert.fail()), /现场版/);
});

test("a refresh restores the pinned segment paused with its opening multilingual draft", () => {
  const {session, advance, clock} = sessionFor();
  session.start("front");
  visit(session, 28, 32);
  advance(9);
  const editor = new DraftEditor(session.pack);
  editor.editStop("waterline", {x:28, y:32, radius:5, language:"zh-CN", caption:"更正版水位标记", duration:30});
  editor.publish(session.pack, next => session.replacePack(next));
  assert.equal(session.transport.current.track.caption, "靠近水位尺，观察不同潮位留下的颜色。");
  const saved = session.snapshot();
  assert.equal(saved.pin.revision, 1);
  assert.equal(saved.pin.stopId, "waterline");
  assert.ok(saved.pin.tracks.en);
  const reopened = new Session(pack(), { transport: new Transport({ now: clock }), makeId: () => "walk-b" });
  reopened.restore(saved);
  assert.equal(reopened.transport.snapshot().paused, true);
  assert.equal(reopened.transport.current.revision, 1);
  assert.equal(reopened.transport.current.track.caption, "靠近水位尺，观察不同潮位留下的颜色。");
  assert.equal(reopened.transport.position(), 9);
  // 刷新后换语言，仍然是开播那份稿的英文内容。
  reopened.setLanguage("en");
  assert.equal(reopened.transport.current.revision, 1);
  assert.equal(reopened.transport.current.track.caption, "Look for the colors left by different tide levels.");
  reopened.togglePlayback();
  advance(20);
  assert.equal(reopened.tick(), true);
  assert.equal(reopened.journal.select("heard")[0].revision, 1);
});

test("repeated corrections never bounce the active segment but newly reached stops use the current release", () => {
  const {session, advance} = sessionFor();
  session.start("front");
  visit(session, 28, 32);
  advance(9);
  const publishRevision = caption => {
    const editor = new DraftEditor(session.pack);
    editor.editStop("waterline", {x:28, y:32, radius:5, language:"zh-CN", caption, duration:30});
    editor.publish(session.pack, next => session.replacePack(next));
  };
  publishRevision("第一次更正");
  publishRevision("第二次更正");
  publishRevision("第三次更正");
  assert.equal(session.pack.revision, 4);
  assert.equal(session.transport.current.revision, 1);
  assert.equal(session.transport.current.track.caption, "靠近水位尺，观察不同潮位留下的颜色。");
  advance(9);
  assert.equal(session.tick(), true);
  // 原稿播完后，后续新触发的讲解点直接使用当时已发布的正确稿件（v4）。
  visit(session, 48, 32);
  session.choose("anchor");
  visit(session, 60, 34);
  assert.equal(session.transport.current.revision, 4);
  assert.equal(session.transport.current.track.caption, "从锚链侧看，铆钉用来固定索具。");
  advance(23);
  assert.equal(session.tick(), true);
  const heard = session.journal.select("heard");
  assert.deepEqual(heard.map(event => [event.stopId, event.revision]), [["waterline", 1], ["chain-rivet", 4]]);
});

test("a handover halfway through a segment is not recorded as heard until the pinned draft actually finishes", () => {
  const {session, advance, clock} = sessionFor();
  session.start("front");
  visit(session, 28, 32);
  advance(9);
  const editor = new DraftEditor(session.pack);
  editor.editStop("waterline", {x:28, y:32, radius:5, language:"zh-CN", caption:"更正版水位标记", duration:30});
  editor.publish(session.pack, next => session.replacePack(next));
  // 听到一半交接：刷新恢复、再次换包，都不应产生 heard。
  const reopened = new Session(pack(), { transport: new Transport({ now: clock }), makeId: () => "walk-b" });
  reopened.restore(session.snapshot());
  assert.equal(reopened.journal.select("heard").length, 0);
  const editorAgain = new DraftEditor(reopened.pack);
  editorAgain.editStop("waterline", {x:28, y:32, radius:5, language:"zh-CN", caption:"交接后再改", duration:30});
  editorAgain.publish(reopened.pack, next => reopened.replacePack(next));
  assert.equal(reopened.transport.current.revision, 1);
  assert.equal(reopened.journal.select("heard").length, 0);
  reopened.togglePlayback();
  advance(reopened.transport.snapshot().duration - reopened.transport.position() + 0.1);
  assert.equal(reopened.tick(), true);
  assert.equal(reopened.journal.select("heard").length, 1);
  assert.equal(reopened.journal.select("heard")[0].revision, 1);
});

test("pinned segment keeps fallback behavior on a language missing in the opening draft", () => {
  const {session, advance} = sessionFor();
  session.setLanguage("en");
  session.start("front");
  visit(session, 48, 32);
  session.choose("reed");
  visit(session, 88, 44);
  session.choose("archive-walk");
  visit(session, 73, 48);
  assert.equal(session.transport.snapshot().language, "zh-CN");
  assert.equal(session.transport.current.revision, 1);
  const editor = new DraftEditor(session.pack);
  editor.editStop("specimen", {x:73, y:48, radius:6, language:"zh-CN", caption:"更正后的潮泥说明", duration:20});
  editor.publish(session.pack, next => session.replacePack(next));
  assert.equal(session.transport.current.revision, 1);
  assert.equal(session.transport.current.track.caption, "请看桌上的三层潮泥样本。");
  assert.equal(session.transport.snapshot().language, "zh-CN");
  advance(16);
  assert.equal(session.tick(), true);
  assert.deepEqual(session.journal.select("heard").map(event => [event.trackLanguage, event.revision]), [["zh-CN", 1]]);
});

test("branch editor validates target connectivity and removes only the directed choice", () => {
  const {session} = sessionFor();
  const editor = new DraftEditor(session.pack);
  assert.throws(() => editor.editBranch("arrival", 1, ["archive-walk"]), /终点/);
  editor.editBranch("anchor", -1, ["arrival"]);
  editor.publish(session.pack, next => session.replacePack(next));
  session.start("reverse");
  visit(session, 48, 32);
  assert.deepEqual(session.options().map(leg => leg.id), ["arrival"]);
  session.choose("arrival");
  assert.equal(session.cursor.direction, -1);
  visit(session, 28, 32);
  assert.deepEqual(cues(session), [["arrival","waterline"]]);
});

test("pack validation enforces track, reachability and identity contracts", () => {
  for (const fixture of builtinPacks.values()) assert.deepEqual(parsePack(serializePack(fixture)), fixture);
  const broken = pack();
  broken.branches = broken.branches.filter(item => item.legId !== "reed");
  assert.throws(() => validatePack(broken), /无法从入口/);
  const tracks = pack();
  delete tracks.stops[0].tracks["zh-CN"];
  assert.throws(() => validatePack(tracks), /主语言/);
  const distant = pack();
  distant.stops[0].center.y = 50;
  assert.throws(() => validatePack(distant), /没有覆盖/);
  assert.throws(() => parsePack(" ".repeat(500001)), /过大/);
});

test("workspace restore keeps claims and a different exhibit can reuse identifiers", () => {
  const {session, advance} = sessionFor();
  session.start("front");
  visit(session, 28, 32);
  advance(7);
  session.setLayer("survey");
  const saved = new Map();
  const storage = { setItem: (key, value) => saved.set(key, value), getItem: key => saved.get(key) };
  assert.equal(writeState(storage, {schema:1, packs:{}, sessions:{"tidal-pier":session.snapshot()}}), true);
  const restored = sessionFor().session;
  restored.restore(readState(storage).sessions["tidal-pier"]);
  assert.equal(restored.layerId, "survey");
  assert.equal(restored.transport.position(), 7);
  assert.equal(restored.transport.snapshot().paused, true);
  visit(restored, 28, 32);
  assert.equal(cues(restored).length, 1);
  const glass = sessionFor(builtinPacks.get("glasshouse")).session;
  glass.restore(readState(storage).sessions["tidal-pier"]);
  assert.equal(glass.cursor, null);
  glass.start("front");
  visit(glass, 34, 31);
  const record = JSON.parse(exportJournal(glass.pack, glass.journal));
  assert.equal(record.exhibitId, "glasshouse");
  assert.equal(record.events[1].title, "种子架");
  assert.equal(record.events[1].number, 2);
  saved.set(storageKey, "malformed");
  assert.deepEqual(readState(storage).sessions, {});
});

test("legacy snapshots without a pin payload still restore from the current pack", () => {
  const {session, advance, clock} = sessionFor();
  session.start("front");
  visit(session, 28, 32);
  advance(7);
  const legacy = session.snapshot();
  delete legacy.pin;
  const reopened = new Session(pack(), { transport: new Transport({ now: clock }), makeId: () => "walk-b" });
  reopened.restore(legacy);
  assert.equal(reopened.transport.current.stopId, "waterline");
  assert.equal(reopened.transport.current.revision, 1);
  assert.equal(reopened.transport.snapshot().paused, true);
  assert.equal(reopened.transport.position(), 7);
});

test("a pin newer than the loaded pack falls back to the current release instead of leaking future copy", () => {
  const {session, advance, clock} = sessionFor();
  session.start("front");
  visit(session, 28, 32);
  advance(7);
  const saved = session.snapshot();
  saved.pin.revision = 99;
  const reopened = new Session(pack(), { transport: new Transport({ now: clock }), makeId: () => "walk-b" });
  reopened.restore(saved);
  assert.equal(reopened.transport.current.revision, 1);
  assert.equal(reopened.transport.current.track.caption, "靠近水位尺，观察不同潮位留下的颜色。");
  assert.equal(reopened.pinnedPack, reopened.pack);
});
