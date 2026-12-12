import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MonTheme } from "../digimon.ts";
import { EngineError } from "./model.ts";
import { SLUG as SLUG_RE } from "./memory.ts";
import { personaSentence } from "../personas.ts";
import { restorePrompt } from "./move.ts";

export type Repo = { path: string; base: string | null; remote?: string };

/**
 * The repos PROJECT.md names under "## Repos", in order: each line's first backticked absolute path, and the branch
 * in its "base `<branch>`" when it has one. The section ends at the next "## " heading. Backticked words that aren't
 * absolute paths (`dev`, `origin/main`) are not repos.
 */
export function parseRepos(projectMd: string, includeRemote = false): Repo[] {
  const out: Repo[] = [];
  let inside = false;
  for (const line of projectMd.split(/\r?\n/)) {
    if (/^##\s/.test(line)) {
      inside = /^##\s+Repos\s*(?:\(.*\))?\s*$/i.test(line); // "## Repos" or "## Repos (…)", not "## Repos history"
      continue;
    }
    if (!inside) continue;
    const path = /`(\/[^`\s]*)`/.exec(line)?.[1];
    if (!path) continue;
    const base = /\bbase\s+`([^`\s]+)`/i.exec(line)?.[1] ?? null;
    const remote = includeRemote ? /\bRemote:\s*`?(?:https:\/\/|ssh:\/\/(?:[^@/`\s]+@)?|git@)([a-z0-9.-]+)[/:]([\w.-]+\/[\w.-]+)(?=[`\s]|$)/i.exec(line) : null;
    out.push({ path: path.length > 1 ? path.replace(/\/+$/, "") : path, base, ...(remote && {
      remote: `https://${remote[1]}/${remote[2]!.replace(/\.$/, "").replace(/\.git$/i, "")}`,
    }) });
  }
  return out;
}

export function primaryRepo(projectMd: string): Repo | null {
  return parseRepos(projectMd)[0] ?? null;
}

export function projectFolder(p: Pick<LeadStartPorts, "projectsDir" | "memoryFolder">, slug: string) {
  const own = join(p.projectsDir, slug);
  return SLUG_RE.test(slug) && existsSync(join(own, "PROJECT.md")) ? own : p.memoryFolder(slug);
}

export const BRIEFS = ["lead", "cos", "steward"] as const;
export type BriefName = (typeof BRIEFS)[number];

/**
 * Fill a brief's {placeholders} (lowercase letters, digits and _) in one pass, so a value is never read as a
 * placeholder. An unknown placeholder throws: a literal {mon} must never reach an agent.
 */
export function fillBrief(template: string, vars: Readonly<Record<string, string>>): string {
  const missing = new Set<string>();
  const out = template.replace(/\{([a-z][a-z0-9_]*)\}/g, (whole, key: string) => {
    if (Object.hasOwn(vars, key)) return vars[key]!;
    missing.add(key);
    return whole;
  });
  if (missing.size) throw new Error(`the brief has unknown placeholders: ${[...missing].map((k) => `{${k}}`).join(", ")}`);
  return out;
}

/** briefs/<name>.md from `dir`, filled. Read on each start, so an edit takes effect without a reload. */
export function loadBrief(dir: string, name: BriefName, vars: Readonly<Record<string, string>>): string {
  const file = join(dir, `${name}.md`);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new Error(`no brief at ${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return fillBrief(text, vars).trim();
}

/** The variables each brief may use; the server passes exactly these. */
export const BRIEF_VARS: Record<BriefName, readonly string[]> = {
  lead: ["slug", "address", "pokemon", "folder", "repo", "base", "owner"],
  cos: ["pokemon", "folder", "owner"],
  steward: ["pokemon", "folder", "owner"],
};

/**
 * The brief's {pokemon}: a sentence naming the agent's Pokémon, followed by a space, or nothing when it has none
 * (the pokemon setting is off: Engine.monForStart gives null).
 */
export const pokemonSentence = (mon: string | null, theme: MonTheme = "pokemon"): string => (mon ? `Your ${theme === "digimon" ? "Digimon" : "Pokémon"} is ${mon}. ` : "");

/**
 * The brief's {pokemon} with the personas hook (personas.ts): an agent with a persona is told who it is ("You are Pilot
 * Vesna. ", with the partner for the CoS and the Steward) instead of its Pokémon; any other, as pokemonSentence.
 */
export const introSentence = (mon: string | null, persona: { name: string; title: string; partner: string | null } | null, theme: MonTheme = "pokemon"): string => (persona ? personaSentence(persona) : pokemonSentence(mon, theme));

/** Path equality for a bb project source: trailing slashes don't count. */
export const samePath = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/** Who pressed Start: the owner from the app, or the CoS with orch_start_lead. Recorded on the spawn and the notice. */
export type StartedBy = "person" | "cos";

/** What startLead needs from the server: the engine's checks, the folders, bb's project lookup and the spawn. */
export type LeadStartPorts = {
  engine: {
    settings?: { monTheme: MonTheme };
    checkStart(role: "lead", project: string): string;
    monForStart(role: "lead", project: string): string | null;
    personaForStart?(role: "lead", project: string): { name: string; title: string; partner: string | null } | null;
    project(slug: string): { mode: "scoping" | "active"; archivedAt?: number | null } | null;
  };
  /** The projects folder (the projectsDir setting). */
  projectsDir: string;
  /** A project folder the memory config names for this slug, if any. */
  memoryFolder(slug: string): string | undefined;
  /** The memory engine's state, for the "no project folder" refusal. */
  memoryState: string;
  briefDir: string;
  owner: string;
  /** The bb project whose folder is the repo (created when missing). */
  bbProject(repoPath: string): Promise<{ projectId: string; hostId: string }>;
  /** Spawn and register the lead; the caller binds who started it. */
  spawn(p: { slug: string; address: string; projectId: string; hostId: string; folder: string; prompt: string }): Promise<{ threadId: string; address: string; mon: string | null }>;
};

export function scopingStart(slug: string, owner: string, folder: string): string {
  return [
    `## ${slug} is in scoping mode`,
    `${owner} settles this project's scope with you directly on the project's card in Projects, opened in the right sidebar. Until scoping is done:`,
    `- Ask ${owner} with orch_ask (questions and plan cards): your cards and deliverables go only to the project's card in Projects. The CoS gets a read-only copy, does not triage them, and no standing rule settles them. ${owner}'s chat messages are direct messages: answer each with orch_ack(id, outcome, note), as always.`,
    `- Start no build threads. Read-only investigation is fine.`,
    `- Write what you settle (the goal, the constraints, the first plan) into ${folder}/PROJECT.md.`,
    `- When it is all there, propose the end: orch_ask with scoping_done={summary, project_md: "${folder}/PROJECT.md"}, a summary of the goal, constraints and first plan. The options are fixed: ${owner}'s yes makes the project active (the normal card flow from then on); a no comes back to you with their note.`,
  ].join("\n");
}

export function scopingThreadStart(project: string, task: { id: string; name: string }, owner: string, lead: string): string {
  return [
    `## You are the scoping thread for ${project}'s task ${JSON.stringify(task.name)} (${task.id})`,
    `${owner} and ${lead} are scoping this part of ${project} before anything is built. Your job is read-only investigation: read code, docs and data, and change nothing (no commits, no PRs, no pushes).`,
    `- Ask ${lead} with orch_ask, and send it your findings with orch_send or orch_report. ${lead} takes your questions and findings to the project's card in Projects, under this task.`,
    `- Write your findings into one file and say where it is in your report: ${lead} proposes closing the task to ${owner} with it.`,
  ].join("\n");
}

export function leadBrief(p: Omit<LeadStartPorts, "bbProject" | "spawn">, slug: string, address: string, intro: string) {
  const folder = projectFolder(p, slug);
  if (!folder) throw new EngineError("not_found", `${slug} has no project folder: no ${slug}/PROJECT.md in ${p.projectsDir} or the memory config's project roots (memory: ${p.memoryState})`);
  const repo = primaryRepo(readFileSync(join(folder, "PROJECT.md"), "utf8"));
  if (!repo) throw new EngineError("bad_state", `${folder}/PROJECT.md names no repo: put its absolute path in backticks under "## Repos"`);
  if (!existsSync(repo.path)) throw new EngineError("bad_state", `${slug}'s repo ${repo.path} isn't on this machine`);
  const base = repo.base ?? "not named in PROJECT.md (leave base_branch out: the repo's default branch)";
  const brief = loadBrief(p.briefDir, "lead", { slug, address, pokemon: intro, folder, repo: repo.path, base, owner: p.owner });
  const prompt = p.engine.project(slug)?.mode === "scoping" ? `${brief.trimEnd()}\n\n${scopingStart(slug, p.owner, folder)}\n` : brief;
  return { folder, repo, prompt };
}

export async function startLead(p: LeadStartPorts, slug: string) {
  const address = p.engine.checkStart("lead", slug);
  const { folder, repo, prompt } = leadBrief(p, slug, address, introSentence(p.engine.monForStart("lead", slug), p.engine.personaForStart?.("lead", slug) ?? null, p.engine.settings?.monTheme));
  const { projectId, hostId } = await p.bbProject(repo.path);
  p.engine.checkStart("lead", slug); // The project can be put on hold during project lookup.
  return p.spawn({ slug, address, projectId, hostId, folder, prompt: p.engine.project(slug)?.archivedAt ? restorePrompt(prompt, folder) : prompt });
}
