import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { DIGIMON_LINES, allDigimonNames } from "../digimon.ts";
import { COLOR_DIGIMON_DEVICES, DIGIMON_SPRITES, digimonFrames } from "../digimon-sprites.ts";
import { LINES, MON_POOLS, RETIRED_MONS, allMonNames, baseOf, monByName, monSprite, themedFormAt, tokensForLevel } from "../mons.ts";
import { BRIEFS, BRIEF_VARS, loadBrief, pokemonSentence } from "../core/start.ts";
import { Engine } from "../core/engine.ts";

const escaped = (name: string) => name.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
const pokemon = new RegExp(`\\b(${allMonNames().map(escaped).join("|")})\\b|pok[eé]mon|PokeAPI`, "i");
const digimon = new RegExp(`\\b(${allDigimonNames().map(escaped).join("|")})\\b|digimon|humulos`, "i");

function setup() {
  const db = new DatabaseSync(":memory:");
  const e = new Engine(db as never, {
    now: () => 1, deliver: async () => ({ delivery: "sent" }),
    mirror: () => {}, changed: () => {}, log: () => {},
  }, { pokemon: true, monTheme: "digimon" });
  e.register("T-cos", "cos", null);
  e.register("T-st", "steward", null);
  e.register("T-lead", "lead", "alpha");
  e.register("T-thread", "thread", "alpha", "T-lead");
  return { db, e };
}

function output(e: Engine) {
  const agents = e.agents();
  const briefs = BRIEFS.map((role) => {
    const vars = { slug: "alpha", address: "lead:alpha", pokemon: pokemonSentence(e.monForStart(role, role === "lead" ? "alpha" : null), e.settings.monTheme) };
    return loadBrief(join(import.meta.dirname, "..", "briefs"), role, Object.fromEntries(BRIEF_VARS[role].map((key) => [key, vars[key as keyof typeof vars] ?? "x"])));
  });
  return JSON.stringify({
    agents, board: e.board(), briefs,
    lookups: agents.flatMap((a) => [e.agentByAddress(a.address), e.agentByThread(a.threadId)]),
    sprites: agents.map((a) => a.mon ? monSprite(monByName(a.mon)!, true, true) : null),
  });
}

test("all assignable Pokémon bases have distinct Digimon lines", () => {
  for (const mon of [...Object.values(MON_POOLS).flat(), ...RETIRED_MONS]) assert.ok(DIGIMON_LINES[baseOf(mon.name)], mon.name);
  for (const name of Object.keys(LINES)) assert.ok(DIGIMON_LINES[name], name);
  const lines = Object.values(DIGIMON_LINES).map((line) => line.join(">"));
  assert.equal(new Set(lines).size, lines.length);
  assert.ok(Object.values(DIGIMON_LINES).every((line) => [1, 3, 4].includes(line.length)));
  for (const [base, name] of [["Rayquaza", "Omegamon"], ["Chansey", "Alphamon"], ["Happiny", "Alphamon"], ["Blissey", "Alphamon"], ["Regigigas", "JESmon"]]) {
    assert.equal(themedFormAt(base, 1, "digimon")!.name, name);
    assert.equal(themedFormAt(base, 100, "digimon")!.name, name);
  }
});

test("Digimon stages follow the line's level boundaries", () => {
  assert.deepEqual([9, 10, 25].map((level) => themedFormAt("Caterpie", level, "digimon")!.name), ["Koromon", "Agumon", "Greymon"]);
  assert.deepEqual([19, 20, 35, 50].map((level) => themedFormAt("Bagon", level, "digimon")!.name), ["Agumon", "Greymon", "Metal Greymon", "War Greymon"]);
  for (const [base, line] of Object.entries(DIGIMON_LINES)) {
    const levels = line.length === 4 ? [1, 20, 35, 50] : line.length === 3 ? [1, 10, 25] : [1];
    assert.deepEqual(levels.map((level) => themedFormAt(base, level, "digimon")!.name), line, base);
  }
  assert.equal(themedFormAt(null, 50, "digimon"), null);
  assert.equal(themedFormAt("missing", 50, "digimon"), null);
});

test("Digimon sprites are Humulos colour frames, shown the same for motion and shiny", () => {
  const unsprited = ["Lopmon", "Sleipmon", "Budmon", "Kyaromon", "Tsumemon", "Pinamon", "Chicchimon", "Puroromon", "Chapmon", "Torikara Ballmon", "Pusurimon", "Xiaomon", "Labramon", "Kozenimon", "Zenimon", "Ganemon"];
  assert.deepEqual(COLOR_DIGIMON_DEVICES, ["vbdm", "vbbe", "dvc", "d3c", "dac", "dmh", "penc", "dmc", "dmgz", "pengz"]);
  assert.deepEqual(allDigimonNames().filter((name) => !DIGIMON_SPRITES[name]), unsprited);
  assert.deepEqual(Object.keys(DIGIMON_SPRITES).filter((name) => !allDigimonNames().includes(name)), []);
  for (const name of allDigimonNames()) {
    const mon = monByName(name)!;
    assert.equal(mon.theme, "digimon");
    const sprite = DIGIMON_SPRITES[name];
    if (!sprite) {
      assert.equal(digimonFrames(mon), null, name);
      assert.equal(monSprite(mon, true, true), "", name);
      continue;
    }
    assert.ok(COLOR_DIGIMON_DEVICES.includes(sprite.device), name);
    assert.match(sprite.slug, /^[a-z0-9_]+$/);
    const base: string = `https://humulos.com/digimon/images/dot/${sprite.device}`;
    const frames: readonly [string, string] = [`${base}/${sprite.slug}.gif`, `${base}/frame2/${sprite.slug}.gif`];
    assert.deepEqual(digimonFrames(mon), frames, name);
    for (const animated of [false, true]) for (const shiny of [false, true]) assert.equal(monSprite(mon, animated, shiny), frames[0]);
    for (const url of frames) assert.doesNotMatch(url, /PokeAPI|pok[eé]mon/i);
  }
  assert.equal(digimonFrames(monByName("Caterpie")!), null);
  assert.equal(digimonFrames({ name: "missing", theme: "digimon" }), null);
});

test("Digimon presentation keeps stored assignments and evolves without Pokémon leaks", () => {
  const { e, db } = setup();
  const stored = db.prepare("SELECT thread_id, mon FROM agents ORDER BY thread_id").all();
  assert.equal(e.agentByThread("T-cos")!.mon, "Omegamon");
  assert.equal(db.prepare("SELECT mon FROM agents WHERE thread_id = 'T-cos'").get()!.mon, "Rayquaza");
  assert.doesNotMatch(output(e), pokemon);
  assert.equal(pokemonSentence(e.monForStart("cos", null), e.settings.monTheme), "Your Digimon is Omegamon. ");
  for (const [id, level] of [["T-thread", 25], ["T-lead", 50]] as const) e.gainXp(id, tokensForLevel(level), 1);
  const leadBase = stored.find((r) => r.thread_id === "T-lead")!.mon as string;
  const threadBase = stored.find((r) => r.thread_id === "T-thread")!.mon as string;
  assert.equal(e.agentByThread("T-thread")!.mon, themedFormAt(threadBase, 25, "digimon")!.name);
  assert.equal(e.agentByThread("T-lead")!.mon, themedFormAt(leadBase, 50, "digimon")!.name);
  assert.ok(e.board().some((r) => /evolved into/.test(r.title)));
  e.takeOver("T-thread", "T-successor", "handoff.md");
  assert.equal(e.agentByThread("T-successor")!.mon, themedFormAt(threadBase, 25, "digimon")!.name);
  assert.doesNotMatch(output(e), pokemon);
  const restarted = new Engine(db as never, { now: () => 1, deliver: async () => ({ delivery: "sent" }), mirror: () => {}, changed: () => {}, log: () => {} }, e.settings);
  assert.equal(restarted.agentByThread("T-successor")!.mon, themedFormAt(threadBase, 25, "digimon")!.name);
  assert.doesNotMatch(output(restarted), pokemon);
  assert.deepEqual(db.prepare("SELECT thread_id, mon FROM agents WHERE thread_id != 'T-successor' ORDER BY thread_id").all(), stored);
  db.close();
});

test("theme and master switches retain XP, assignments and historical notices", () => {
  const { e, db } = setup();
  e.settings = { ...e.settings, monTheme: "pokemon" };
  const stored = db.prepare("SELECT thread_id, mon FROM agents ORDER BY thread_id").all();
  const base = stored.find((r) => r.thread_id === "T-thread")!.mon as string;
  e.gainXp("T-thread", tokensForLevel(25), 1);
  const pokemonBoard = e.board();
  const notice = pokemonBoard.find((r) => /evolved into/.test(r.title));
  assert.ok(notice);
  e.boardAdd("notice", "thread:alpha:1", "alpha", `${base} evolved into ${themedFormAt(base, 25)!.name}!`, "thread:alpha:1 reached level 25.", "T-thread");
  e.settings = { ...e.settings, monTheme: "digimon" };
  assert.equal(e.agentByThread("T-thread")!.mon, themedFormAt(base, 25, "digimon")!.name);
  assert.doesNotMatch(output(e), pokemon);
  assert.ok(e.board().some((r) => /reached level 25/.test(r.title)));
  e.settings = { ...e.settings, pokemon: false };
  assert.doesNotMatch(output(e), pokemon);
  assert.doesNotMatch(output(e), digimon);
  e.settings = { ...e.settings, pokemon: true, monTheme: "pokemon" };
  assert.deepEqual(e.board().filter((r) => pokemonBoard.some((old) => old.id === r.id)), pokemonBoard);
  assert.deepEqual(db.prepare("SELECT thread_id, mon FROM agents ORDER BY thread_id").all(), stored);
  assert.equal(e.xpOf("thread:alpha:1").level, 25);
  db.close();
});

test("a returning lead brief uses its retained Digimon level", () => {
  const { e, db } = setup();
  e.gainXp("T-lead", tokensForLevel(35), 1);
  e.setStatus("T-lead", "archived");
  const promised = e.monForStart("lead", "alpha");
  const base = db.prepare("SELECT mon FROM agents WHERE thread_id = 'T-lead'").get()!.mon as string;
  assert.equal(promised, themedFormAt(base, 35, "digimon")!.name);
  assert.equal(pokemonSentence(promised, e.settings.monTheme), `Your Digimon is ${promised}. `);
  assert.equal(e.registerStarted("T-returned", "lead", "alpha").mon, promised);
  assert.equal(db.prepare("SELECT mon FROM agents WHERE thread_id = 'T-returned'").get()!.mon, base);
  db.close();
});

test("Digimon evolution notices occur once per XP sequence", () => {
  const { e, db } = setup();
  const base = db.prepare("SELECT mon FROM agents WHERE thread_id = 'T-thread'").get()!.mon as string;
  e.gainXp("T-thread", tokensForLevel(9), 1);
  assert.equal(e.board().filter((r) => /evolved/.test(r.title)).length, 0);
  e.gainXp("T-thread", tokensForLevel(10) - tokensForLevel(9), 2);
  e.gainXp("T-thread", tokensForLevel(25) - tokensForLevel(10), 2);
  e.gainXp("T-thread", tokensForLevel(25) - tokensForLevel(10), 3);
  const line = DIGIMON_LINES[base]!;
  assert.deepEqual(e.board().filter((r) => /evolved/.test(r.title)).map((r) => r.title).sort(), [`${line[0]} evolved into ${line[1]}!`, `${line[1]} evolved into ${line[2]}!`].sort());
  db.close();
});
