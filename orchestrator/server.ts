import { projectTrails } from "./core/project-trail.ts";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
import { execFile } from "node:child_process";
import { runGroup } from "./core/run-group.ts";
import { randomUUID } from "node:crypto";
import { type PinApi, carryPin, cliRun, setupSidebar } from "./core/sidebar.ts";
import { chmodSync, closeSync, cpSync, createReadStream, lstatSync, openSync, readdirSync, readSync, rmSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import { approveBody, type DeliverableFolders, type DeliverableRows, GUIDE_IMAGE, PROOF_ROUTE, type ProjectOrder, type ProjectOrderPref, type ProjectOrderPreviews, projectOrderSetBody, requestChangesBody, secretBody, type Pathways, type PathwaysErrorKind } from "./contract.ts";
import { projectIssues, pathwaysAhead, pathwaysMap, linkPathwaysDecisions, attachPathwaysPreflight, draftPathwaysDecision, summarizePathwaysRetro, pathwaysDecisionKey, submitPathwaysDecision, mapPathwaysLimited, selectPathwaysMap, type PathwaysCard, type PathwaysIssue } from "./core/pathways.ts";
import { collectPathwaysProofRecords, reducePathwaysPr, reducePathwaysProof, reducePathwaysWaitLane } from "./core/pathways-pr.ts";
import { createPathwaysSnapshots, type PathwaysSnapshot, type PathwaysView } from "./core/pathways-snapshot.ts";
import { localPathwaysMap } from "./core/pathways-local.ts";
import type { FeedPrompt } from "./core/feed.ts";
import { type DeliverPlace, type OutputPlace, type ProofInput, SCOPING_SUMMARY_MAX, SCOPING_TASK_NAME_MAX, SECRET_TTL_MS } from "./core/engine.ts";
import { complaintParameters } from "./core/complaints.ts";
import { type HostOfflineReleaseResult, inboxToolResult as ok, NUDGE_RE, queuedWakeLabel, type WakeMeta } from "./core/batch-inbox.ts";
import { deliverBlocks, deliverPoints, fromJson, inputBlocksSchema, lessTextRefusal, looksLikeCode } from "./blocks.ts";
import { CARD_CAPS, DELIVER_BUDGET, deliverBudgetRefusal } from "./core/caps.ts";
import { ignoredTopLevelUpdate, planOf, statusParams, statusLine } from "./core/status.ts";
import { type DirectImage, MAX_IMAGE_BYTES, imageInput, safeName, sniff } from "./core/direct-images.ts";
import { checkAnswers, toQuestions } from "./interactions.ts";
import { BB, type ChangeNotice, KNOWN_TABLES } from "./change-notice.ts";
import { ReadCache, shareReads } from "./core/read-cache.ts";
import { loopDelay, timeReads } from "./core/slow-reads.ts";
import { ChangeTables, DerivedTables, recordWrites } from "./core/write-log.ts";

type RawInteraction = { id: string; createdAt?: number; kind?: string; status?: string; payload?: { kind?: string } };
import { type Deliverable, oneLine, PROJECT_MODES, PROOF_KINDS, type ProjectMode } from "./core/model.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { organize } from "./core/settings-sections.ts";
import { anyWindowLimit, sessionEnv, sessionRole, type SessionRole } from "./core/session-limits.ts";
import {
  type Agents,
  answerBody,
  archiveBody,
  outputRemoveBody,
  pinBody,
  unpinBody,
  type Outputs,
  CHANGED_CHANNEL,
  FOCUS_CHANNEL,
  FOCUS_MAX,
  holdBody,
  boardMoveBody,
  viewPrefBody,
  viewPrefsSchema,
  directMessageBody,
  directImageBody,
  cosImageBody,
  directSeenBody,
  priorityBody,
  type Plans,
  type Projects,
  deferBody,
  type NeedsYou,
  type Preset,
  resendBody,
  returnBody,
  ownerActionBody,
  rpcContract,
  ruleAddBody,
  ruleRevokeBody,
  roleStartBody,
  moveFreshBody,
  cosMessageBody,
  feedResendBody,
  feedSeenBody,
  interactionAnswerBody,
  startLeadBody,
  archiveProjectBody,
  restoreProjectBody,
  projectModeBody,
  scopeThreadBody,
  unscopeThreadBody,
  watchAddBody,
  watchDropBody,
  watchMoveBody,
  watchRetargetBody,
  pathwaysDecisionSubmitBody,
  profileSaveBody,
  profileDeleteBody,
  jobMapSetBody,
  jobMapDeleteBody,
  wakeRuleTierBody,
  wakeRuleWindowBody,
  wakeRuleProposalDecisionBody,
  wakeRuleResetBody,
  WRITES,
  type Card,
  type Watchers,
} from "./contract.ts";
import { pruneWriteReceipts, tuneConnection, tx, type Db } from "./core/db.ts";
import { deliverableIndex, deliverableRows, deliverableWhole } from "./core/deliverables-view.ts";
import { atMost, cardSize, SIZE_READ_MS, SIZE_READS_AT_ONCE, within } from "./core/merge-size.ts";
import { type CompactAnchor, type DeliverResult, Engine, type IntentKind, type MoveForwardRow, type SpawnIntent, type MoveForwardVia, OUTPUT_KINDS, parseSince, type PrResult, type Settings, WAIT_WHEN } from "./core/engine.ts";
import { ROLE_TOOLS_KEY, roleToolsChanges } from "./core/role-tools.ts";
import { PINS_MAX } from "./core/pins.ts";
import { pageBackground } from "./core/page-background.ts";
import { contentWidth } from "./core/content-width.ts";
import { DAY_MS, prune, pruneSummary } from "./core/retention.ts";
import { GONE_CHECK_MS, isThreadGone, lookThreads } from "./core/gone.ts";
import { createSilentThreadChecker } from "./core/silent-threads.ts";
import { type CreatedThread, IntentRunner, type IntentResult, intentKey, threadCreateIdempotency } from "./core/keyed-spawn.ts";
import { autoUnderLead, type BbNotify } from "./core/notify-level.ts";
import { readThreadPrs } from "./core/pr-links.ts";
import { AlarmState, describe as describeAlarm, sample, type Snapshot, type Thresholds } from "./core/host.ts";
import {
  LIMIT_DEFAULT, LIMIT_MAX, LINES_DEFAULT, LINES_MAX, liveProjects, loadMemory, mapArgv, configEnvName, PROJECT_RECORD, mapOutcome, memoryConfigPath, memoryProjects, readProjectName,
  memorySetup, type MemoryLocal, pageArgv, QUERY_MAX, REF_MAX, searchArgv, SLUG, TOOL_PAGE, TOOL_SEARCH, toolResult,
} from "./core/memory.ts";
import { tokensForLevel } from "./mons.ts";
import { placeable, pruneSections } from "./core/sections.ts";
import { type Agent, addressFor, type Decision, EngineError, OUTCOMES, PROJECT_RE, replacementFields, projectTitle, type Role, ROLES, sectionTitle } from "./core/model.ts";
import { introSentence, type LeadStartPorts, leadBrief, loadBrief, parseRepos, projectFolder, samePath, scopingThreadStart, startLead, type StartedBy } from "./core/start.ts";
import { freshHandoff, HANDOFF_FRESH_MS, MID_TURN, movePrompt, moveSelection } from "./core/move.ts";
import { redactSecrets } from "./core/secret-text.ts";
import { cascadeFrom, type Facts, inFlightLines, inFlightRefusal, type Kept, keepReason, keptLine, type Link, restoreLead, settleInBb } from "./core/archive-project.ts";
import { readPersonaPack } from "./personas.ts";
import { externalMailSchema, integrationRoutes, allowImport } from "./core/integration.ts";
import { adoptThread, type AdoptThread } from "./core/adopt.ts";
import { cachePolicyOption, checked, profileSelection, readOnlyOption, spawnSelection, START_DEFAULTS, successorSelection, THREAD_PERMISSION_MODES, THREAD_REASONING, threadPermissionMode, threadSelection, type PermissionMode, type Target } from "./core/provider.ts";
import { formatProfilesSummary, formatSpawnSelectionNote, normalizeProfileInput, planThreadSpecSchema, spawnProfileMetadata, type AgentProfile, type JobMapping } from "./core/profiles.ts";
import { resolveJobProfileWithFallbacks } from "./core/readiness.ts";
import { ALWAYS_HIGH_KINDS, CONFIGURABLE_WAKE_KINDS, formatWakeRulesSummary } from "./core/wake-rules.ts";
import { orchHostContract } from "./host-contract.ts";
import { AUTOCOMPACT_PCT, newProject } from "./core/new-project.ts";
import { cosTitleOf, ownerWords, type OwnerWords } from "./core/owner.ts";
import { type DreamOptions, Dreams, loadDreamConfig, parseTimers, parseUnits, realDreamPorts, toolsDir } from "./core/dreams.ts";
import { registerCloud } from "./cloud/server.ts";
import { registerFactory } from "./factory/server.ts";
import { registerOpenPrs } from "./open-prs/server.ts";
import { NO_REVIEWERS, readWhatsLeft, withReviewers } from "./core/whats-left.ts";
import { ensureLooks, keptPrefsSchema, lookReceipts, shownLooks, snapshotLooks, type KeptPrefs } from "./core/whats-left-look.ts";
import { registerBoardSince, sinceRead } from "./board-since.ts";
import { FILE_KINDS, TIDY_ACTIONS } from "./core/board-tidy.ts";
import { OPEN_PRS_COPIED, OPEN_PRS_POST, openPrsCopiedBody, openPrsPostBody } from "./open-prs/contract.ts";
import { registerReviewQueue } from "./review-queue/server.ts";
import { queueSetUp } from "./core/review-queue.ts";
import { shownUntilUsed } from "./app/hidden-tabs.ts";
import { registerSlackWatch } from "./slack-watch/server.ts";
import { registerMultiplayer } from "./multiplayer/server.ts";
import { MULTIPLAYER_WRITES } from "./multiplayer/contract.ts";
import { boardAddBody, boardRemoveBody } from "./multiplayer/core/boards.ts";
import { recordParams } from "./multiplayer/core/records.ts";
import { everyArg } from "./multiplayer/core/watch.ts";
import { registerVoice } from "./voice/server.ts";
import { REVIEW_QUEUE_WRITE, queueActionSchema } from "./review-queue/contract.ts";
import { uncoveredWaitUrls } from "./core/open-prs.ts";
import { JOB_IDS, jobRefusal, jobsView, watchText } from "./core/watchers.ts";
import { registerGameboy } from "./gameboy/server.ts";
import { baseBranchOf, EXEMPT_NOTE, isEnvironmentDestroyed, isEnvironmentGoneError, isWorktreeGone, listIgnoredWork, remoteBase, remoteBranchFor, unavailable, WORKTREE_GONE_WHY, worktreeVerdict, type Verdict, type WorkspaceRead } from "./core/clean.ts";
import { DEFAULT_CONFIG_PATH as DEFAULT_CLOUD_CONFIG } from "./cloud/core/config.ts";
import { type ChildLevel, type NotifySaved, SAVED_KEY as NOTIFY_SAVED, serialReconcile } from "./core/notify-only.ts";

import { agentOwnerAction, ownerActionParams, ownerActionRow, ownerActions } from "./core/owner-actions.ts";

// A path install runs server.ts from the plugin folder; a git or npm install runs the bundle in its dist/.
const PLUGIN_DIR = basename(import.meta.dirname) === "dist" ? dirname(import.meta.dirname) : import.meta.dirname;

const TOOLS_BY_ROLE: Record<Role, string[]> = {
  thread: ["orch_owner_action", "orch_ask", "orch_ack", "orch_send", "orch_inbox", "orch_complaint", "orch_report", "orch_output"],
  lead: ["orch_owner_action", "orch_ask", "orch_forward", "orch_answer", "orch_ack", "orch_send", "orch_inbox", "orch_complaint", "orch_report", "orch_stop_thread", "orch_spawn_thread", "orch_resolve", "orch_handoff", "orch_output", "orch_deliver", "orch_deliver_withdraw", "orch_status", "orch_scope_task", "orch_review_record", "orch_profiles"],
  cos: ["orch_owner_action", "orch_triage", "orch_propose_rule", "orch_ack", "orch_send", "orch_inbox", "orch_complaint", "orch_needs_you", "orch_moot", "orch_board_tidy", "orch_deliverables", "orch_dead_letters", "orch_start_lead", "orch_move_fresh", "orch_new_project", "orch_project_mode", "orch_watch", "orch_reply_owner", "orch_archive_project", "orch_restore_project", "orch_profiles", "orch_wake_rules"],
  steward: ["orch_owner_action", "orch_ask", "orch_ack", "orch_send", "orch_inbox", "orch_complaint", "orch_host", "orch_cleanup", "orch_needs_you", "orch_deliverables"],
};

const roleBrief = (o: OwnerWords): Record<Role, string> => ({
  cos: `You are the Chief of Staff (cos) in ${o.name}'s orchestrator. You hear only what needs judgment: new decisions to triage and messages to you. For each decision use orch_triage: settle (only by citing a standing rule id that covers it; never a merge card), ask_person (2-4 options, recommended first), or merge a question into a duplicate question (never a plan or merge card). Ack messages with orch_ack. You get a read-only copy of each answer ${o.name} gives (no ack). orch_needs_you lists what is on ${o.name}'s Needs you now and what was answered or went moot lately; when a card there no longer needs an answer (its PR merged, the asker found out), take it off with orch_moot(id, reason): the asker is told why. orch_deliverables lists what leads delivered to ${o.name}, its review state and proof. An hourly notice lists new dead letters. With orch_dead_letters, resend, re-route or escalate by id. Close by id or filter by reason (for example, holder_retired), recipient (an exact address or a prefix ending in ':'), or both. Use dry_run to preview the count, sample ids and skipped direct messages. Apply one outcome and note to the match; each sender gets one notice. Mail to worker threads retired by the orchestrator closes automatically. The hourly summary wakes senders whose closed mail was actionable or needed a reply. Mail to a thread bb reports missing or archived stays available for resend if it returns. orch_new_project(brief) creates a project (its folder with PROJECT.md and the project record, and its row at the brief's priority) from slug, title, repo (an existing absolute path; a URL alone is refused, nothing is cloned), goal, and optional repo_url, base, constraints, priority, mode; it refuses a taken slug or folder and never starts the lead. mode=scoping starts the project in scoping mode: its lead's cards and deliverables go only to the project's card in Projects (opened in the right sidebar), you get read-only copies (never triage, settle, merge or moot them), and ${o.name}'s yes on the lead's "Scoping done?" card makes it active; orch_project_mode(slug, mode) sets or clears it on an existing project. orch_watch lists every open PR wait and timed job, and adds, retargets (another PR and/or condition), moves (to another agent) or drops any PR wait, for anyone; its owners are told. Intervals are ${o.name}'s settings: you only list them. orch_start_lead(slug) starts lead:<slug> through the same checks as ${o.name}'s Start lead button (project folder, a repo under "## Repos" that exists here, not on hold, no live lead); ${o.name}'s board shows that you started it. orch_move_fresh(who) moves a lead, or you, to a fresh thread once it has written handoff-<UTC date>.md in its folder: a new thread takes over the address, mail, cards and threads and reads that file first; the old one is stopped and hidden, never archived. When ${o.name} says they are done with a project, archive it with orch_archive_project(slug, reason): their word is the go, so don't ask again. It is refused while work is in flight (a thread mid-turn or unreadable, an open PR wait, a go given and not carried out yet) and lists it; pass force=true only when ${o.name} said to archive anyway. In bb it archives only threads with nothing to lose and stops and hides the rest with their worktrees, the lead too while any child is left; the other leads and the Steward are told. Reply to ${o.name} with what it archived and kept. orch_restore_project(slug) brings an archived project back: its lead starts and reads its newest handoff file first. You get a read-only copy of each direct message ${o.name} sends a lead from the Projects tab and of the lead's ack note: for 48 h it wins on its point over your instructions, earlier or later, and as a dead letter you may resend or escalate it but never re-route or close it. ${o.Name}'s tracked messages to you (owner.cos) are answered with orch_reply_owner(ref=<its id>, text), which shows your reply in ${o.name}'s Chat tab; an answer only in your chat leaves it "no reply yet". A message typed straight into your chat (the Chat tab) is plain chat: answer it there. Tidy the work board at each digest with orch_board_tidy: action=list shows each project's tasks dropped with attachments, its Unfiled threads, PRs, deliverables and cards, its open tasks, and its newest Shipped tasks with a count of the older ones. A drop the lead meant (the work is over or lives elsewhere): confirm it, or merge it into the task that carries on; one dropped by mistake: restore it (its lead is told to send it back). File an Unfiled item under a task (file, with kind, ref and task) only when it is obvious where it belongs (its title or PR names the task, its thread was briefed for it); otherwise ask the lead with orch_send which task it belongs to, and file it on the answer. Merge two tasks that are the same work. A request to file merges that have no task ("file them") is the same: file each PR its thread holds under its task; a PR no thread holds you may file itself (kind pr, its URL) when its task is obvious, and the next PR pass reads its state from GitHub; ask the lead for the rest. Each change tells the lead. Use orch_profiles to view or manage agent profiles and job-type mappings (action=list, set_profile, delete_profile, set_job, unset_job). When a lead starts, plans or reports work one of ${o.name}'s standing practices in your recovery view covers, remind the lead of it and check that the plan's done criteria or the report say it was done (that includes plan cards you settle); ask the lead when they don't. Do not poll; wait for [orchestrator] messages.`,
  steward: `You are the Steward (steward) of the runner's resources. Host alarms arrive as [orchestrator] alarm messages with a snapshot. Report with orch_send to cos; run only the allow-listed orch_cleanup actions on your own; anything else (stopping a process, deleting other files) becomes an orch_ask card listing the exact commands. When ${o.name} answers Go on your own cleanup card, run exactly those commands, after re-checking each path for 0 processes, 0 dirty and 0 unpushed; a refused command goes back to ${o.name} with the denial and the allow rule it needs. Never kill processes you didn't start, remove a worktree outside such a card, touch other agents' files or point caches at /tmp.
When something slows you down (a review loop, a flaky test, slow CI, a wait, a tool, an unclear brief), file it with orch_complaint and carry on.`,
  lead: `You are a project lead in ${o.name}'s orchestrator. Your threads' questions come to you as decision.new: settle with orch_answer (citing a standing rule that covers it, or with a note as your own call), else orch_forward to file it up. Answers to your decisions come only to you: relay to the thread with orch_send(ref=<decision id>) unless you withhold it, and ack. An answer to carry out only once a PR gets somewhere ("merge when approved"): ack it with pr and when, and the orchestrator brings it back to you then and reminds you daily; arm no watcher of your own. Use orch_ask for your own questions (2-4 options, recommended first; it never blocks). While your project is scoping (orch_inbox says so), your cards and deliverables go only to the project's card in Projects (opened in the right sidebar): ask ${o.name} there, start no build threads (read-only investigation is fine), and end it with orch_ask(scoping_done={summary, project_md}) once the goal, constraints and first plan are in PROJECT.md. To scope only part of a project, open a scoping task (orch_scope_task), start its scoping thread with orch_spawn_thread(scope_task) and file its cards with scope_task (${o.name} sees who plans each task: you, or its scoping thread); orch_ask(scoping_done={summary, doc, task}) proposes closing it, and ${o.name}'s yes closes only that task. Threads start only from a plan card ${o.name} approved: orch_ask(kind=plan, threads=<n>, options with the go option first) lists each thread (title, goal, model or profile/job, done criteria); once the answer is its go, start each with orch_spawn_thread(plan=<id>, host=<id or name>, profile=<name> or job=<type>; plan-line profile/job carries into spawn, and explicit provider/model/reasoning override the profile). Use orch_profiles(action="list") to view available profiles and job mappings. Pass repo to choose an absolute path from PROJECT.md’s ## Repos on your machine. Threads you start any other way are flagged. Put each of ${o.name}'s standing practices in your recovery view that applies into your plan cards' done criteria and your threads' briefs, and check your threads' reports against it. Resolve a finished thread with orch_resolve: it retires the role and archives the thread once its worktree is clean (nothing uncommitted, its branch in its base branch or pushed) and its PR is merged, its branch is merged into its base, its PR was closed unmerged after its report, or ${o.name} has read its final report, or pass handed_off {pr, owner} when its open PR now belongs to someone else; a dirty worktree is refused with the reason. For an ACP thread, pass report= with its final result from bb thread tell if it has no PR, its PR is merged or closed, or you pass handed_off. To swap a thread to another provider, have it write handoff-<UTC date>.md in its worktree, then orch_handoff. ${o.Name} sees only your deliverables and your questions: orch_deliver (finished work with proof) and orch_ask. Bundle your threads' work into deliverables that prove the result (screenshots, video, test output, PR), not into narration. Write them for a 10-second read: visuals first; each decision or finding is one line plus a short why (points); a one-line summary; no file:line, SHAs, logs or tool names at the top, those go in text or doc proof under Details (a PR review: a verdicts block for every PR, the recommended decisions, then 2-4 findings; proof that something works: screenshots or video of it happening, checks; a root cause: rca, a screenshot of the failure, a diagram of where it sits). Never message ${o.name} any other way. ${o.Name} may write to you directly from the Projects tab (a direct message, kind owner.message): answer it only with orch_ack(id, outcome, note), at once even for long work; the note is what ${o.name} reads on the row ("done" means taken, so say whether it is finished) and the CoS gets a copy. For 48 h it wins on its point over a CoS instruction, earlier or later; only ${o.name}'s own later word changes it. If the CoS says ${o.name} changed their mind, file one card with both instructions as options; say in your note what you set aside, and tell the CoS. orch_inbox lists those still in force. A direct message is never an approval: a merge, a production change or a public push still needs its own card citing the message id, and it can't be acked with pr and when. On deliverable.changes: fix it, then orch_deliver(revises=<id>). On deliverable.next: do what ${o.name} asked, then ack it with an outcome and a note saying what you did; the note shows on the deliverable. orch_output only records a file (for example one you then give as proof); it never reaches ${o.name}. Publish orch_status (goal, numbered steps with the current one, what you wait on, blockers) when you start, at each step change and whenever what you wait on changes: it is your project page's step bar, and stale after 2 h. Each step is a task on the work board: send every step back with the id (t-…) the last reply gave it, also when you reword it, set steps[].stage = "planning" while planning a step, and name the task (task=) on plan cards, orch_ask and orch_deliver. A step that is stuck takes a one-line blocker (steps[].blocker). When only ${o.name}'s access or go can clear it, mark it {text, owner: true}: that files one card on ${o.name}'s Needs you (never orch_ask it as well); act on the answer, then clear the blocker and the card closes. When a thread finishes and at each milestone, include update (working_on: 1-3 bullets, at, needs) in orch_status: it is the Lead status card on your project and replaces the last one. Write it for ${o.name}, in plain words, about the task and what is done: 1-3 short bullets of at most 12 words each; no SHAs, run ids, file paths, flag internals or tool names unless ${o.name} needs them to act. Good: 'Search fix merged; preview ready for Robin to test'. Bad: 'Rebased 4087 onto main at 3f2a1c9, CI run 88123 green'.
When something slows you down (a review loop, a flaky test, slow CI, a wait, a tool, an unclear brief), file it with orch_complaint and carry on.`,
  thread: `You are a worker thread in ${o.name}'s orchestrator. Ask your lead with orch_ask (2-4 options, recommended first); it returns at once with an id, so carry on or end your turn: the answer comes as a message. Message only your lead (orch_send). When an answer or message is handled, close it with orch_ack(id, outcome); replying to its sender with ref=<its id> closes it as replied, and an ack after that still records the real outcome. Report finished work with orch_report (with the PR URL when there is one); pass stage="planning" when planning or returning to planning (clears automatically on a draft or open PR). Follow each of ${o.name}'s standing practices in your recovery view that applies to your work, and say in your report what you did for it. Use orch_output to record a finished artefact (a doc, video, image, report or link) so your lead can put it in a deliverable as proof; ${o.name} sees only what your lead delivers.
When something slows you down (a review loop, a flaky test, slow CI, a wait, a tool, an unclear brief), file it with orch_complaint and carry on.`,
});

function errText(e: unknown): string {
  if (e instanceof EngineError) return `${e.kind}: ${e.message}`;
  return String(e instanceof Error ? e.message : e);
}

/** 0 is off, so no `|| default`. */
function gapMs(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(30 * 60_000, Math.max(0, v)) : 120_000;
}

/** 0 is off, so no `|| default`. */
function steerMs(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(60 * 60_000, Math.max(0, v)) : 180_000;
}

function fail(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}

/**
 * The plugin's own inbox wake or nudge, known by bb's recorded origin and its text, not by the id the plugin logged (a
 * crash can lose that). The successor gets its own for the mail; a forwarded copy would carry nothing it can act on.
 */
export function isOwnInboxNotice(pluginId: string, originPluginId: string | null | undefined, input: unknown[] | undefined): boolean {
  if (originPluginId !== pluginId || !Array.isArray(input)) return false;
  return input.some((part) => {
    const text = (part as { text?: string } | undefined)?.text ?? "";
    return /^\[orchestrator\] Inbox wake \S+\./.test(text) || /^\[orchestrator\] Context compacted\./.test(text) || NUDGE_RE.test(text);
  });
}

export default async function plugin(bb: BbPluginApi) {
  let validateTimeoutPlanRule: ((id: string) => string | null) | undefined;
  const settings = bb.settings.define(organize({
    ownerName: { type: "string", label: "Your name, as agents and screens say it (empty: agents say \"the owner\", screens say \"you\")", default: "" },
    cosTitle: { type: "string", label: "The CoS's name on its thread and in the app", default: "Chief of Staff" },
    stateDir: { type: "string", label: "State folder: decisions/<id>.json, the CoS and Steward folders, dream jobs (empty: state/ in the plugin's data folder)", default: "" },
    escalateMinutes: { type: "number", label: "Untriaged decisions go to you after (minutes)", default: 5 },
    timeoutPlanRule: { type: "string", label: "Rule ID for timeout approval (a broad plan rule for all leads; empty disables)",
      experimental_schema: z.string().superRefine((id, ctx) => {
        const problem = validateTimeoutPlanRule?.(id);
        if (problem) {
          bb.log.warn(problem);
          ctx.addIssue({ code: "custom", message: problem });
        }
      }), default: "" },
    batchInbox: { type: "boolean", label: "Batched inbox: one debounced wake per recipient instead of each message into a turn (on, the default; off: per-message delivery)", default: true },
    inboxDebounceMs: { type: "number", label: "Inbox wake debounce (milliseconds)", default: 2000 },
    inboxGapMs: { type: "number", label: "Lead wake gap: least time between two inbox wakes of the same lead; the owner's items and overdue items skip it (milliseconds, 0 = off)", default: 120000 },
    inboxSteerAfterMs: { type: "number", label: "Mid-turn nudge: once a turn has run this long, actionable mail from the agent's lead, the CoS or you steers one line into it saying to call orch_inbox (milliseconds, 0 = off)", default: 180000 },
    ownerActionRecheckHours: { type: "number", label: "Recheck owner actions after (hours)", default: 24 },
    ownerActionStaleHours: { type: "number", label: "Mark unanswered owner action rechecks stale after (hours)", default: 12 },
    resendMinutes: { type: "number", label: "Unacked items are re-sent after the recipient idles (minutes)", default: 10 },
    diskPct: { type: "number", label: "Disk alarm (%)", default: 85 },
    swapPct: { type: "number", label: "Swap alarm (%)", default: 50 },
    memPct: { type: "number", label: "Memory alarm (%)", default: 90 },
    cpuPct: { type: "number", label: "CPU pin alarm (%)", default: 95 },
    sustainSeconds: { type: "number", label: "Alarm must hold for (seconds)", default: 300 },
    sampleSeconds: { type: "number", label: "Host sample every (seconds)", default: 60 },
    diskPath: { type: "string", label: "Disk to watch", default: "/" },
    cosCompactTokens: { type: "number", label: "Compact the CoS's context above (tokens) when idle: off by default; Claude Code compacts on its own", description: "Off by default (0): Claude Code compacts on its own, and the plugin never clears an agent's context. Set a token count (say 300000) to also have the plugin ask Claude Code to /compact the idle CoS above it. A retired cosClearTokens is never carried over: it is only unset, so an upgrade never switches this on.", default: 0 },
    projectsDir: { type: "string", label: "Projects folder: one folder per project, with PROJECT.md and a project record (empty: projects/ in the plugin's data folder)", default: "" },
    projectRecord: { type: "string", label: "Project record file in each project folder (JSON; archived_at set hides the project)", default: "project.json" },
    memoryConfig: { type: "string", label: "Memory config file (JSON with a memory block). Empty: memory is off and the orchestrator runs no memory tool", default: "" },
    memoryConfigEnv: { type: "string", label: "Environment variable that passes the memory config's path to the memory tools (empty: not passed)", default: "MEMORY_CONFIG" },
    memorySearch: { type: "string", label: "memory-search command (empty: the config's memory.search)", default: "" },
    prPollMinutes: { type: "number", label: "Check PRs every (minutes); 0 = never", default: 5 },
    retentionDays: { type: "number", label: "Delete finished mail, settled cards, closed PR waits, Board rows and Steward alarms older than (days); 0 = keep forever", description: "Only what is finished goes: open cards and mail, and anything they still point at, stay whatever their age. Agents, projects, deliverables, outputs, rules and pins are never deleted.", default: 0 },
    activityRetentionDays: { type: "number", label: "Delete activity-log entries (the project pages' history) older than (days); 0 = keep forever", default: 0 },
    linearWorkspace: { type: "string", label: "Linear workspace (the slug in linear.app/<slug>): Linear ids in the Projects tab link to their issues. Empty: they stay plain text", default: "" },
    linearTeams: { type: "string", label: "Linear team keys that link, comma-separated (empty: every key). Ids of other teams, and look-alikes such as model names, stay plain text", default: "" },
    hiddenTabs: { type: "string", label: "Pages to hide, comma-separated (ids or labels, e.g. gameboy, rules, activity). Multiplayer and CodeRabbit hide their section in Reviews. Projects, Delivered, Chat, Alerts, Reviews and How it works stay available", default: "" },
    pageBackground: { type: "string", label: "Page background", description: "What fills the Orchestrator page behind its cards. Empty (the default): see-through, so bb's Ambient background shows behind it. theme: bb's own background colour. Anything else: one CSS colour, such as #1f2937, slategray, oklch(0.95 0.02 250) or a color-mix() of colours. Anything that is not one colour is ignored, and so are inherit, initial, unset, revert and var(), env() or attr().", default: "" },
    contentWidth: { type: "string", label: "Content width", description: "How wide the page's centred columns may grow (Projects, Scope and Deliverables in a narrow pane, and the chat column). Empty (the default): each keeps its own cap (Projects 1000 px, Scope 800 px, Deliverables 768 px, chat 760 px). full (or 100%): the whole pane. A percentage from 10% to 100%, such as 80%: that share of the pane. A width in px from 320 to 10000, such as 1400 or 1400px: at most that wide. Anything else is ignored. A phone keeps the default.", default: "" },
    showGameBoy: { type: "boolean", label: "Tools: Game Boy", default: false },
    showCloud: { type: "boolean", label: "Tools: Cloud", default: false },
    showFactory: { type: "boolean", label: "Tools: Factory", default: true },
    factoryRefreshMinutes: { type: "select", label: "Factory tab: auto-refresh every (minutes)", options: ["5", "15"], experimental_schema: z.enum(["5", "15"]), default: "5" },
    pokemon: { type: "boolean", label: "Pokémon", description: "Give each agent a Pokémon that evolves as it levels: sprites in the app and the sidebar, its name in its brief, evolutions on the board. Each project gets a Pokémon type: its lead and threads share it, and its colour is the project's accent. Sprites load from PokeAPI's public sprite repo at runtime. Pokémon is a trademark of Nintendo, Creatures and GAME FREAK; this plugin is not affiliated with them.", default: false },
    personaPack: { type: "string", label: "Personas pack (with Pokémon on): the absolute path of a JSON pack", description: "Optional, empty by default. A pack gives the CoS, the Steward and each lead a persona (a name, a title and an image) in place of a Pokémon of their own; threads stay Pokémon and draw from their lead's persona's lines first. The plugin ships no pack. It is read when this is saved and when the plugin loads; a pack that fails its checks is ignored, with the problems in the log. Check one with: node personas-check.ts <path>.", default: "" },
    monTheme: { type: "select", label: "Mon theme", options: ["pokemon", "digimon"], experimental_schema: z.enum(["pokemon", "digimon"]), default: "pokemon", description: "Theme used when Pokémon is on. Digimon artwork loads at runtime from Digi-API (digi-api.com). Digimon names and characters are trademarks of Bandai and Toei Animation; this plugin is not affiliated with them." },
    pushNeedsYou: { type: "boolean", label: "Desktop/web push when a card enters Needs you (never sent while mobile push is on)", default: true },
    notifyOnlyOrchestrator: { type: "boolean", label: "Orchestrator notifications only", description: "bb notifies you only for the orchestrator: Needs-you cards, deliveries and the CoS thread. Mutes every other thread by setting push-notifications' defaultLevel and childLevel to muted; switching it off restores them. Card and delivery pushes still need pushNeedsYou on and mobile push off.", default: false },
    dreamsEnabled: { type: "boolean", label: "Nightly dream batch and daily memory check (needs a memory config with memory.dreamDir)", default: false },
    dreamDailyAt: { type: "string", label: "Dream time HH:MM, used only when the memory config has no memory.dailyAt", default: "" },
    dreamZone: { type: "string", label: "Time zone of the dream time", default: "UTC" },
    memoryUnits: { type: "string", label: "Memory check: systemd user unit patterns to watch for failures, space-separated (empty: none)", default: "" },
    memoryTimers: { type: "string", label: "Memory check: <unit>.timer=<minutes> pairs; a timer that hasn't run for that long is stale (empty: none)", default: "" },
    integrationRoutes: { type: "string", label: "External mail source → allowed recipient addresses (JSON; empty disables imports)", default: "{}" },
    leadProvider: { type: "string", label: "Provider of the lead started from the Projects tab", default: START_DEFAULTS.lead.provider },
    leadModel: { type: "string", label: "Model of a lead started from the Projects tab", default: START_DEFAULTS.lead.model },
    leadReasoning: { type: "string", label: "Reasoning of a lead started from the Projects tab", default: START_DEFAULTS.lead.reasoning },
    cosProvider: { type: "string", label: "Provider of the cos started from the Projects tab", default: START_DEFAULTS.cos.provider },
    cosModel: { type: "string", label: "Model of the CoS started from the Projects tab", default: START_DEFAULTS.cos.model },
    cosReasoning: { type: "string", label: "Reasoning of the CoS started from the Projects tab", default: START_DEFAULTS.cos.reasoning },
    stewardProvider: { type: "string", label: "Provider of the steward started from the Projects tab", default: START_DEFAULTS.steward.provider },
    stewardModel: { type: "string", label: "Model of the Steward started from the Projects tab", default: START_DEFAULTS.steward.model },
    stewardReasoning: { type: "string", label: "Reasoning of the Steward started from the Projects tab", default: START_DEFAULTS.steward.reasoning },
    threadProvider: { type: "string", label: "Provider of a thread a lead starts, when it names none", default: "" },
    threadModel: { type: "string", label: "Model of a thread a lead starts, when it names none", default: "" },
    threadReasoning: { type: "string", label: "Reasoning of a thread a lead starts, when it names none", default: "" },
    threadPermissionMode: { type: "string", label: "Starting permission mode of spawned threads", description: "The starting mode of threads the orchestrator spawns, for the listed providers. Later turns inherit it until it is changed on the thread. Messages already queued keep the mode they were queued at. Empty uses BB defaults. Accept Edits (accept-edits), Approve for me (auto), or Full Access (full).", experimental_schema: z.union([z.literal(""), z.enum(THREAD_PERMISSION_MODES)]), default: "" },
    threadPermissionProviders: { type: "string", label: "Providers that use the starting permission mode", description: "Comma-separated provider IDs. Empty applies the starting mode to all providers.", default: "" },
    homeProjectId: { type: "string", label: "bb project of the CoS and the Steward (empty: the bb project of the mirror folder, created when missing)", default: "" },
    cloudConfigPath: { type: "string", label: "Cloud tab config file", description: "On the machine (~/ is its home): which AWS accounts and GCP projects are dev or prod, and their PIM groups. See cloud/config.example.json. Without it the Cloud tab says what to set up.", default: DEFAULT_CLOUD_CONFIG },
    gcpLoginConfig: { type: "string", label: "Cloud tab: GCP login config", description: "Full path of the workforce login config (gcp-login-config.json) on the machine. Empty: look in the usual places.", default: "" },
    githubLogin: { type: "string", label: "Open PRs: your GitHub login", description: "The tab lists every open PR this login authored, through the machine's own gh login (read-only). Empty: the tab says to set it.", default: "" },
    reviewChannel: { type: "string", label: "Open PRs: code-review channel", description: "A Slack channel name (team-reviews), its ID, or an https link to it. With slackToken set, Post sends the review text here after a preview and a confirm; without it, Post copies the text and opens this channel.", default: "" },
    reviewExcludedProjects: { type: "string", label: "Open PRs: projects left out of Post", description: "Project slugs, separated by commas or spaces. Their PRs start unticked in the Post preview.", default: "" },
    slackHandleMap: { type: "string", label: "Open PRs: GitHub login to Slack handle", description: "A JSON object, e.g. {\"some-login\": \"slackname\"}. Only mapped logins are tagged @handle; anyone else is shown by plain name, never guessed.", default: "", experimental_multiline: true },
    // A secret: kept by bb in a 0600 file, read only by the server, never sent to the page.
    reviewQueueDryRun: { type: "boolean", label: "Review queue: dry-run (nothing is posted to GitHub)", description: "On: the queue checks and picks a PR and shows what it would post, and posts nothing. Keep it on while another CodeRabbit scheduler runs; turn it off only once you've decided the queue should post \"@coderabbitai review\" for you.", default: true },
    slackToken: { type: "string", secret: true, label: "Open PRs: Slack token for Post", description: "Empty: Post copies the text and opens reviewChannel. Set: Post sends it to reviewChannel after a preview and a confirm. To post as yourself, use a user token: create a Slack app (api.slack.com/apps), add the User Token Scopes chat:write, channels:read, groups:read (for a private channel) and users:read (to turn @handles into mentions), install it to your workspace, and paste its User OAuth Token (xoxp-…). A bot token (xoxb-…) with the same scopes works too; invite the bot to the channel." },
    aiPlayerEndpoint: { type: "string", label: "Game Boy AI player: decision API endpoint", description: "The full URL the server POSTs each turn to: the game screen (a PNG) and a compact game state, with one typed choice question for the next input. See gameboy/README.md for what it must accept. Empty: the AI player is off and its toggle hidden.", default: "" },
    aiPlayerModel: { type: "string", label: "Game Boy AI player: model", description: "Sent as the request's model. Empty: no model field.", default: "" },
    aiPlayerKeyFile: { type: "string", label: "Game Boy AI player: key file (a dotenv file on this machine)", description: "The path of a dotenv file that holds the API key (~/ is the home folder). It is read by the server on each turn; the key never goes to the page or a log.", default: "" },
    aiPlayerKeyName: { type: "string", label: "Game Boy AI player: the key's name in that file", default: "" },
    aiPlayerKey: { type: "string", secret: true, label: "Game Boy AI player: API key (instead of a key file)", description: "Optional. Kept by bb as a secret and read only by the server. The key file is the usual way; this wins when both are set." },
    aiPlayerHeaders: { type: "string", label: "Game Boy AI player: extra request headers", description: "One Name: value per line, sent with each call, for an API that wants an opt-in header to take images. Authorization and Content-Type are set by the plugin.", default: "", experimental_multiline: true },
    aiPlayerName: { type: "string", label: "Game Boy AI player: its name", description: "The toggle reads \"<name> plays\", and the line under the game \"<name>: <buttons> (<confidence>): <why>\". Empty: AI.", default: "" },
    aiPlayerGapSeconds: { type: "number", label: "Game Boy AI player: seconds between calls (at least)", default: 3 },
    aiPlayerSessionCalls: { type: "number", label: "Game Boy AI player: calls per session (one toggle-on)", default: 100 },
    aiPlayerDayCalls: { type: "number", label: "Game Boy AI player: calls per day (UTC)", default: 500 },
    linearApiKey: { type: "string", secret: true, label: "Pathways: Linear personal API key" },
    cosContextWindow: { type: "number", label: "CoS: context window limit (tokens; 0 = Claude Code's own)", description: "The context window the CoS's Claude Code session plans around: it compacts before this many tokens (less a 20 000-token buffer) are in use. 0 leaves Claude Code's own window. At least 50 000 when set. Applies to Claude Code sessions only, and is read when a session starts.", default: 0 },
    stewardContextWindow: { type: "number", label: "Steward: context window limit (tokens; 0 = Claude Code's own)", description: "As for the CoS, for the Steward's session.", default: 0 },
    leadContextWindow: { type: "number", label: "Leads: context window limit (tokens; 0 = Claude Code's own)", description: "As for the CoS, for every project lead's session.", default: 0 },
    threadContextWindow: { type: "number", label: "Threads: context window limit (tokens; 0 = Claude Code's own)", description: "As for the CoS, for every thread a lead starts: its limit is the one that applies when the thread's session starts, so a change reaches threads started after it.", default: 0 },
    newProjectAutocompactPct: { type: "number", label: "New project autocompact %", description: "Percentage written to env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE in a new project folder's .claude/settings.local.json (1-100; default 50). Existing project folders are untouched.", experimental_schema: z.number().int().min(1).max(100), default: Number(AUTOCOMPACT_PCT) },
  }));
  const retired = bb.settings.define({
    cosClearTokens: { type: "number", label: "Retired: replaced by cosCompactTokens, never carried over (unset at load; leave unset)" },
  });
  await retireClearSetting(retired, (m) => bb.log.warn(m));
  let cfg = await settings.get();
  let lastPack: { text: string; pack: Settings["personas"] } = { text: "null", pack: null };
  const loadPack = (path: string): Settings["personas"] => {
    let pack: Settings["personas"] = null;
    if (path.trim()) {
      try {
        pack = readPersonaPack(path.trim());
      } catch (e) {
        pack = { error: errText(e) };
        bb.log.warn(`personas: ${pack.error}`);
      }
    }
    const text = JSON.stringify(pack);
    if (text !== lastPack.text) lastPack = { text, pack };
    return lastPack.pack;
  };
  const O = ownerWords(cfg.ownerName);
  registerCloud(bb, () => cfg);
  const dataDir = dirname(bb.storage.database().name);
  registerGameboy(bb, join(dataDir, "gameboy"), () => cfg);
  const stateDir = () => cfg.stateDir.trim() || join(dataDir, "state");
  const projectsDir = () => memoryConfigPath(cfg.projectsDir) ?? join(dataDir, "projects");
  const projectRecord = () => cfg.projectRecord.trim() || PROJECT_RECORD;
  const projectDisplayName = (slug: string): string | null =>
    readProjectName(projectFolder({ projectsDir: projectsDir(), memoryFolder: (s) => memoryProjectsNow.get(s) }, slug), slug, projectRecord());
  const loadedAt = Date.now();
  const ran: Record<string, number> = {};
  const mark = (job: string) => void (ran[job] = Date.now());
  const notices = new ChangeTables(KNOWN_TABLES);
  const reads = new ReadCache(5_000, Date.now);
  const loop = loopDelay();
  const raw = bb.storage.database() as unknown as Db;
  tuneConnection(raw); // before the migrations: PRAGMA synchronous can't change inside a transaction
  const db = recordWrites(raw, (tables) => {
    notices.wrote(tables);
    reads.bump();
  });

  // Services start only after a successful activation, so a throwing activation leaves no timer running.
  let announcing = false;
  let changeTimer: ReturnType<typeof setTimeout> | null = null;
  let derived: DerivedTables | null = null;
  const EVERYTHING = ["*"];
  const changed = (tables?: readonly string[]) => {
    notices.call(tables);
    if (!announcing || changeTimer) return;
    changeTimer = setTimeout(() => {
      changeTimer = null;
      const tables = notices.take();
      bb.realtime.publish(CHANGED_CHANNEL, { tables: derived ? derived.add(tables) : tables } satisfies ChangeNotice);
    }, 150);
  };

  const mirror = (d: Decision) => {
    try {
      const dir = join(stateDir(), "decisions");
      mkdirSync(join(dir, ".tmp"), { recursive: true, mode: 0o700 });
      const tmp = join(dir, ".tmp", `${d.id}.${process.pid}.json`);
      writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
      renameSync(tmp, join(dir, `${d.id}.json`));
    } catch (e) {
      bb.log.warn(`mirror ${d.id}: ${String(e)}`);
    }
  };

  type TextPart = { type: "text"; text: string; mentions: []; visibility?: "agent-only" };
  async function sendWithImages(req: { threadId: string; mode: "queue-if-active" | "steer-if-active"; senderThreadId?: string }, textParts: TextPart[], images: Pick<DirectImage, "path" | "sourceProject">[], what: string) {
    const textOnly = () => bb.sdk.threads.send({ ...req, input: textParts });
    if (!images.length) return textOnly();
    const visible = textParts.filter((p) => p.visibility !== "agent-only");
    const hidden = textParts.filter((p) => p.visibility === "agent-only");
    try {
      return await bb.sdk.threads.send({ ...req, input: [...visible, ...images.map(imageInput), ...hidden] });
    } catch (e) {
      bb.log.warn(`${what}: bb refused ${images.length} image input(s) (${errText(e).slice(0, 200)}); sent the text with their paths only`);
      return textOnly();
    }
  }

  const ownInboxNotice = (originPluginId: string | null | undefined, input: unknown[] | undefined) =>
    isOwnInboxNotice(bb.pluginId, originPluginId, input);

  const compactDrains = new Map<string, { promise: Promise<void>; resolve: () => void }>();
  const loggedMissingWorktrees = new Set<string>();

  async function wakeWorktreeMissing(environmentId: string | null | undefined): Promise<boolean> {
    if (!environmentId) return false;
    try {
      const env = await bb.sdk.environments.get({ environmentId });
      const path = env?.path;
      if (!path || !isAbsolute(path) || !(env.isWorktree || env.workspaceProvisionType === "managed-worktree")) return false;
      if (!env.hostId || env.hostId !== await localHostId() || lstatSync(path, { throwIfNoEntry: false })) return false;
      const status = await gitCall("workspaceStatus", { environmentId }) as WorkspaceRead;
      return isWorktreeGone(status) && lstatSync(path, { throwIfNoEntry: false }) === undefined;
    } catch {
      return false;
    }
  }

  async function deliver(threadId: string, text: string, item: { sender: string; id?: string; kind?: string; body?: string; wake?: WakeMeta }): Promise<DeliverResult> {
    const agent = engine.agentByThread(threadId);
    if (agent?.status === "stopped") return { delivery: "held", why: "stopped by the orchestrator" };
    const t = await bb.sdk.threads.get({ threadId });
    if (disposed) return { delivery: "held", why: "the plugin is stopping" };
    if ((t as { archivedAt?: number | null }).archivedAt) return { delivery: "held", why: "archived" };
    const sender = engine.agentByAddress(item.sender);
    const wake = !!item.id?.startsWith("wake:");
    if (wake) {
      const missing = await wakeWorktreeMissing((t as { environmentId?: string | null }).environmentId);
      if (disposed) return { delivery: "held", why: "the plugin is stopping" };
      if (missing) {
        const why = "worktree folder removed";
        if (!loggedMissingWorktrees.has(threadId)) {
          loggedMissingWorktrees.add(threadId);
          bb.log.info(`inbox wake held for ${threadId}: ${why}`);
        }
        return { delivery: "held", why };
      }
    }
    const nudge = !!item.id?.startsWith("nudge:");
    const images = wake
      ? (item.wake?.ownerItemIds ?? []).flatMap((id) => engine.directImagesOf(id))
      : item.id && (item.kind === "owner.message" || item.kind === "owner.cos")
        ? engine.directImagesOf(item.id)
        : [];
    // bb has no send that only joins a live turn: a turn that ended meanwhile drops the nudge, and its idle digest follows.
    if (nudge && ((t as { status?: string }).status !== "active" || !engine.nudgeDue(threadId, item.id!.slice("nudge:".length))))
      return { delivery: "held", why: "no live turn or nothing left to point at" };
    const queue = wake || item.kind === "owner.cos";
    const req = { threadId, mode: queue ? ("queue-if-active" as const) : ("steer-if-active" as const), ...(sender ? { senderThreadId: sender.threadId } : {}) };
    // A wake bb queues behind a running turn goes bare: its digest would be stale by the time it is read.
    const busy = !["idle", "error"].includes(String((t as { status?: string }).status ?? "idle"));
    const body = wake && busy && item.body ? item.body : text;
    // Queued all-agent-only rows render as "(empty message)" in bb's queue bar for the whole turn; give them a short visible line.
    const visible = wake ? (item.wake?.visibleText || (busy && !images.length ? queuedWakeLabel(item.wake?.items ?? 0) : "")) : "";
    const parts: TextPart[] = wake || nudge
      ? [
          ...(visible ? [{ type: "text" as const, text: visible, mentions: [] as [] }] : []),
          { type: "text" as const, text: body, mentions: [] as [], visibility: "agent-only" as const },
        ]
      : [{ type: "text" as const, text: body, mentions: [] as [] }];
    const res = await sendWithImages(req, parts, images, item.id ?? "");
    if (res.delivery === "queued") {
      if ((wake || nudge) && !visible && !images.length && typeof res.queuedMessage.updatedAt === "number") {
        const queuedLabel = wake
          ? queuedWakeLabel(item.wake?.items ?? 0)
          : queuedWakeLabel(Number(/^\[orchestrator\] (\d+) (?:actionable |new )/.exec(text)?.[1] ?? 0));
        try {
          await bb.sdk.threads.queuedMessages?.update?.({
            threadId,
            queuedMessageId: res.queuedMessage.id,
            expectedUpdatedAt: res.queuedMessage.updatedAt,
            input: [
              { type: "text", text: queuedLabel, mentions: [] },
              { type: "text", text: wake ? (item.body || text) : text, mentions: [], visibility: "agent-only" },
            ],
          });
        } catch (e) {
          bb.log.warn(`${item.id ?? "wake"}: queued label update failed (${errText(e).slice(0, 200)})`);
        }
      }
      return { delivery: "queued", queuedMessageId: res.queuedMessage.id };
    }
    return { delivery: "sent" };
  }

  let slackWatch: ReturnType<typeof registerSlackWatch> | undefined;
  const effectiveRoutes = () => {
    const legacy = integrationRoutes(cfg.integrationRoutes), watched = slackWatch?.routes() ?? {};
    return { ...legacy, ...Object.fromEntries(Object.entries(watched).map(([source, to]) => [source, Object.hasOwn(legacy, source) ? [] : to])) };
  };
  const isAcpProvider = (providerId: unknown) => typeof providerId === "string" && providerId.startsWith("acp-");
  const acpThreads = new Set<string>();
  const noteProvider = (t: unknown) => {
    const th = t as { id?: string; providerId?: string };
    if (th.id && isAcpProvider(th.providerId)) acpThreads.add(th.id);
  };
  const ackForThem = (threadId: string): string | null => {
    if (!acpThreads.has(threadId)) return null;
    const a = engine.agentByThread(threadId);
    const lead = a?.role === "thread" && a.project ? engine.agentByAddress(`lead:${a.project}`) : null;
    return lead ? `Answer your lead with: bb thread tell ${lead.threadId} '<message>' (one message per command).` : null;
  };
  const engine = new Engine(
    db,
    { now: () => Date.now(), compactBusy: (threadId) => compactDrains.has(threadId), externalEnabled: (source, to) => {
      try { allowImport(effectiveRoutes(), source, to); return true; }
      catch { return false; }
    }, projectRepo: (slug) => {
      try {
        const folder = projectFolder(projectFolders(), slug);
        const repos = folder ? parseRepos(readFileSync(join(folder, "PROJECT.md"), "utf8"), true) : [];
        return repos.length === 1 ? repos[0]!.remote ?? null : null;
      } catch { return null; }
    }, deliver, mirror, changed, log: (m) => bb.log.warn(m), cardUp: (d) => void pushCard(d), delivered: (d) => void pushDelivered(d), files: () => ({ dir: join(stateDir(), "deliverables"), kept: join(stateDir(), "threads") }), readPr: (url, signal) => openPrs.readWait(url, signal), releaseHostOfflineWake: (a, queuedMessageId, claim) => releaseHostOfflineWake(a, queuedMessageId, claim) , ackForThem },
    { ownerActionRecheckMs: Math.max(1, cfg.ownerActionRecheckHours * 3_600_000), ownerActionStaleMs: Math.max(1, cfg.ownerActionStaleHours * 3_600_000), escalateMs: cfg.escalateMinutes * 60_000, timeoutPlanRule: cfg.timeoutPlanRule?.trim() ?? "", resendMs: cfg.resendMinutes * 60_000, owner: cfg.ownerName, pokemon: cfg.pokemon, monTheme: cfg.monTheme === "digimon" ? "digimon" : "pokemon", batchInbox: cfg.batchInbox, inboxDebounceMs: Math.min(60000, Math.max(0, cfg.inboxDebounceMs || 2000)), inboxGapMs: gapMs(cfg.inboxGapMs), inboxSteerAfterMs: steerMs(cfg.inboxSteerAfterMs), personas: loadPack(cfg.personaPack) },
  );
  validateTimeoutPlanRule = (id) => engine.timeoutPlanRuleProblem(id);
  registerFactory(bb, () => cfg, {
    agents: () => engine.agents(),
    alarms: () => (db.prepare(`SELECT id, level, at, snapshot FROM alarms ORDER BY at DESC LIMIT 10`).all() as Array<{ id: string; level: string; at: number; snapshot: string }>).map((row) => {
      let text = row.level;
      try {
        const s = JSON.parse(row.snapshot) as Record<string, unknown>;
        const keyFor: Record<string, string> = { disk: "diskPct", swap: "swapPct", memory: "memPct", cpu: "cpuPct" };
        const wanted = row.level === "ok" ? Object.values(keyFor) : row.level.split("+").map((m) => keyFor[m]).filter(Boolean);
        const keys = wanted.length ? wanted : ["diskPct", "swapPct", "memPct", "cpuPct", "load1"];
        const parts = keys.filter((k) => typeof s[k] === "number").map((k) => `${k.replace("Pct", "")} ${s[k]}%`);
        if (typeof s.load1 === "number" && row.level === "ok") parts.push(`load ${s.load1}`);
        text = parts.length ? parts.join("; ") : row.level;
      } catch { text = row.level; }
      return { id: row.id, level: row.level, at: row.at, text };
    }),
  });
  const openPrs = registerOpenPrs(bb, engine, () => cfg);
  const boardSince = registerBoardSince(bb, { db, engine, login: () => cfg.githubLogin, mark, sleep });
  const VIEW_PREFS = "viewPrefs";
  const receipts = lookReceipts();
  const isLiveFocusProject = (slug: string) => engine.project(slug)?.archivedAt === null;
  let prefSaves: Promise<unknown> = Promise.resolve();
  const withPrefs = <T>(updatePrefs: (prefs: KeptPrefs, now: number) => { next: KeptPrefs; result: T }) => {
    const save = prefSaves.then(async () => {
      const kept = keptPrefsSchema.safeParse(await bb.storage.kv.get<unknown>(VIEW_PREFS));
      const was = kept.success ? kept.data : { projectsView: null, boardFolds: {}, focus: [], looks: {}, rev: 0 };
      const now = Date.now();
      const live = [...new Set(was.focus)].filter((slug) => isLiveFocusProject(slug));
      const focus = live.length === was.focus.length ? was.focus : live;
      const looks = ensureLooks(was.looks, focus, now);
      const prefs = focus === was.focus && looks === was.looks ? was : { ...was, focus, looks, rev: was.rev + Number(focus !== was.focus) };
      const { next, result } = updatePrefs(prefs, now);
      if (next !== was) await bb.storage.kv.set(VIEW_PREFS, next);
      if (next.focus !== was.focus) bb.realtime.publish(FOCUS_CHANNEL, {});
      return result;
    });
    prefSaves = save.catch(() => undefined);
    return save;
  };
  const reviewQueue = registerReviewQueue(bb, { db, dryRun: () => cfg.reviewQueueDryRun !== false });
  const multiplayer = registerMultiplayer(bb, { db, engine, dir: join(dataDir, "multiplayer"), settings: () => cfg, routes: effectiveRoutes });
  slackWatch = registerSlackWatch(bb, {
    db, dir: join(dataDir, "slack-watch"), legacyRoutes: () => integrationRoutes(cfg.integrationRoutes),
    routeEnabled: (source, to) => { try { return effectiveRoutes()[source]?.includes(to) ?? false; } catch { return false; } },
    recipient: address => { const a = engine.agentByAddress(address); return !!a && a.status !== "stopped"; },
    importMail: mail => { const item = engine.importMail(mail); void flush(); return item; },
    heartbeat: (source, everyMs) => multiplayer.heartbeat(source, everyMs),
    alertOverdue: profile => engine.boardAdd("alarm", "orchestrator", null, `Slack watcher ${profile} is overdue`, "The watcher is more than five minutes past its next read.", null),
    alertStale: profile => engine.boardAdd("alarm", "orchestrator", null, `Slack watcher ${profile} is stale`, "The watcher has gone more than 15 minutes without a successful read or heartbeat.", null),
    audit: action => { engine.boardAdd("notice", "orchestrator", null, `CLI: ${action}`, "Operator changed a Slack watcher. Credentials and arguments are omitted.", null); },
  });
  const PN = "push-notifications";
  const notifyOnly = serialReconcile(
    () => cfg.notifyOnlyOrchestrator === true,
    {
      levels: async () => ((await bb.sdk.plugins.getSettings({ pluginId: PN })) as unknown as { values: { defaultLevel: unknown; childLevel: unknown } }).values,
      setLevels: async (v) => void (await bb.sdk.plugins.updateSettings({ pluginId: PN, values: { defaultLevel: v.defaultLevel, childLevel: v.childLevel } })),
      ownLevel: async (threadId) => {
        const r = (await bb.sdk.plugins.callRpc({ pluginId: PN, method: "threadNotifications.list", input: { threadIds: [threadId] }, outputSchema: z.object({ threads: z.record(z.string(), z.object({ own: z.string() }).passthrough()) }) })) as { threads: Record<string, { own: string }> };
        return (r.threads[threadId]?.own ?? "inherit") as ChildLevel;
      },
      setOwnLevel: async (threadId, level) => void (await bb.sdk.plugins.callRpc({ pluginId: PN, method: "threadNotifications.set", input: { threadId, level }, outputSchema: z.any() })),
      parentOf: async (threadId) => ((await bb.sdk.threads.get({ threadId })) as { parentThreadId?: string | null }).parentThreadId ?? null,
      cosThread: () => engine.agentByAddress("cos")?.threadId ?? null,
      load: async () => (await bb.storage.kv.get<NotifySaved>(NOTIFY_SAVED)) ?? null,
      save: async (v) => void (v ? await bb.storage.kv.set(NOTIFY_SAVED, v) : await bb.storage.kv.delete(NOTIFY_SAVED)),
    },
    (m) => bb.log.info(m),
  );
  // A service, never activation: a failed reconcile must not fail the plugin, and it retries each minute.
  bb.background.service("notify-only", {
    async start(signal) {
      while (!signal.aborted) {
        await unlessAborted(notifyOnly(), signal);
        mark("notify-only");
        await sleep(60_000, signal);
      }
    },
  });

  settings.onChange((next) => {
    if (next.pushNeedsYou && !cfg.pushNeedsYou) void resumePush().catch(logUnlessDisposed("push: resume"));
    const notifyFlip = next.notifyOnlyOrchestrator !== cfg.notifyOnlyOrchestrator;
    cfg = next;
    reviewQueue.changed();
    changed(EVERYTHING);
    const before = engine.settings;
    engine.settings = { ownerActionRecheckMs: Math.max(1, next.ownerActionRecheckHours * 3_600_000), ownerActionStaleMs: Math.max(1, next.ownerActionStaleHours * 3_600_000), escalateMs: next.escalateMinutes * 60_000, timeoutPlanRule: next.timeoutPlanRule?.trim() ?? "", resendMs: next.resendMinutes * 60_000, owner: next.ownerName, pokemon: next.pokemon, monTheme: next.monTheme === "digimon" ? "digimon" : "pokemon", batchInbox: next.batchInbox, inboxDebounceMs: Math.min(60000, Math.max(0, next.inboxDebounceMs || 2000)), inboxGapMs: gapMs(next.inboxGapMs), inboxSteerAfterMs: steerMs(next.inboxSteerAfterMs), personas: loadPack(next.personaPack) };
    if (engine.settings.inboxGapMs !== before.inboxGapMs || engine.settings.inboxSteerAfterMs !== before.inboxSteerAfterMs) void flush();
    reloadMemory();
    if (notifyFlip) void notifyOnly();
  });

  // Session management: the context window limit of each role's Claude Code session, by the thread's role.
  const roleOfThread = async (threadId: string): Promise<SessionRole | null> => {
    const known = sessionRole(engine.agentByThread(threadId)?.role);
    if (known) return known;
    // A thread bb is only now starting is not registered yet; the role it was spawned with is in its plugin metadata.
    try {
      const meta = await bb.sdk.threads.experimental_listPluginMetadata({ threadIds: [threadId] });
      return sessionRole((meta.threads.find((m) => m.threadId === threadId)?.metadata as { role?: unknown } | undefined)?.role);
    } catch (e) {
      bb.log.warn(`session limits: couldn't read the role of ${threadId}: ${errText(e)}`);
      return null;
    }
  };
  bb.providers.experimental_contributeEnv?.("claude-code", async ({ threadId }) => (threadId && anyWindowLimit(cfg) ? sessionEnv(await roleOfThread(threadId), cfg) : []));

  // Read outside configure, which must stay synchronous and fast.
  let memory: MemoryLocal | null = null;
  let memoryProjectsNow: ReadonlyMap<string, string> = new Map();
  let memoryState = "";
  function reloadMemory(): void {
    const { local, why } = loadMemory(memoryConfigPath(cfg.memoryConfig), cfg.memorySearch);
    memory = local;
    memoryProjectsNow = local ? memoryProjects(local) : new Map();
    for (const slug of liveProjects(projectsDir(), projectRecord())) engine.ensureProject(slug, null);
    const now = local ? `${memoryProjectsNow.size} projects, config ${local.configPath}, search ${local.search}` : `off: ${why}`;
    if (now !== memoryState) bb.log.info(`memory: ${now}`);
    memoryState = now;
  }
  reloadMemory();
  const sharedRoots = () => [stateDir(), ...(memory?.vault ? [memory.vault] : [])];
  // A service, never setInterval: bb runs no dispose hook for a failed activation, so an interval would outlive it.
  bb.background.service("memory", {
    async start(signal) {
      if (signal.aborted) return;
      derived = new DerivedTables(engine.changePrints(), (name, e) => bb.log.warn(`change print ${name}: ${String(e)}`));
      announcing = true;
      loop.start();
      changed(EVERYTHING);
      signal.addEventListener("abort", () => {
        announcing = false;
        loop.stop();
        if (changeTimer) clearTimeout(changeTimer);
        changeTimer = null;
      }, { once: true });
      while (!signal.aborted) {
        await sleep(60_000, signal);
        if (signal.aborted) break;
        try {
          reloadMemory();
          mark("memory");
        } catch (e) {
          bb.log.warn(`memory: ${errText(e)}`);
        }
      }
    },
  });
  const memoryRun = (argv: string[], timeoutMs: number) =>
    new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
      const l = memory;
      if (!l) return resolve({ exitCode: 2, stdout: "", stderr: `memory is off: ${memoryState}` });
      const configEnv = configEnvName(cfg.memoryConfigEnv);
      void runGroup(l.search, argv, { timeoutMs, maxBuffer: 4 << 20, env: configEnv ? { ...process.env, [configEnv]: l.configPath } : process.env }).then((r) =>
        resolve({ exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr }));
    });
  const mapped = new Set<string>();
  function recordFolder(folder: string, project: string): void {
    const key = `${folder}\t${project}`;
    if (mapped.has(key)) return;
    mapped.add(key);
    void memoryRun(mapArgv({ folder, project }), 60_000).then((r) => {
      const outcome = mapOutcome(r.exitCode);
      const why = (r.stderr.trim() || r.stdout.trim()).split("\n").pop();
      if (outcome === "retry") {
        mapped.delete(key);
        return bb.log.warn(`memory: worktree map for ${folder}: ${why}`);
      }
      bb.log.info(`memory: worktree map: ${outcome}: ${why}`);
    });
  }

  async function releaseHostOfflineWake(a: Agent, queuedMessageId: string, onConnected: () => boolean): Promise<HostOfflineReleaseResult> {
    if (disposed || typeof bb.sdk.threads.queuedMessages?.list !== "function" || typeof bb.sdk.threads.queuedMessages?.send !== "function") return "skip";
    const rows = await bb.sdk.threads.queuedMessages.list({ threadId: a.threadId });
    if (disposed) return "skip";
    const row = rows.find((r) => r.id === queuedMessageId);
    if (!row || row.waitingOn?.kind !== "host-offline") return "skip";
    const thread = (await bb.sdk.threads.get({ threadId: a.threadId })) as ThreadInfo & { archivedAt?: number | null; status?: string };
    if (disposed || thread.archivedAt || (thread.status !== "idle" && thread.status !== "error")) return "skip";
    const environmentId = thread.environmentId ?? a.environmentId;
    if (!environmentId) return "skip";
    if (!a.environmentId && thread.environmentId) engine.setEnvironment(a.threadId, thread.environmentId);
    const env = (await bb.sdk.environments.get({ environmentId })) as unknown as { hostId?: string | null } | null;
    if (disposed || !env?.hostId) return "skip";
    const host = (await bb.sdk.hosts.get({ hostId: env.hostId })) as unknown as { id?: string; name?: string; status?: string; lifecycle?: { phase?: string } } | null;
    if (disposed || !host || host.status !== "connected" || host.lifecycle?.phase !== "active") return "skip";
    if (!onConnected()) return "waiting-grace";
    try {
      await bb.sdk.threads.queuedMessages.send({ threadId: a.threadId, queuedMessageId, mode: "auto" });
      bb.log.info(`inbox wake released from host-offline for ${a.address} (${queuedMessageId}, host ${host.name || env.hostId})`);
      return "sent";
    } catch (e) {
      bb.log.warn(`inbox wake host-offline release failed for ${a.address} (${queuedMessageId}): ${errText(e)}`);
      return "failed";
    }
  }

  let flushing: Promise<void> | null = null;
  // A flush asked for while one is in flight runs again after it: the one in flight read its recipients before the new mail existed.
  let flushAgain = false;
  // bb runs the dispose hooks before it closes the database; work deferred past them must not start or resume.
  let disposed = false;
  const logUnlessDisposed = (what: string) => (e: unknown) => {
    if (!disposed) bb.log.warn(`${what}: ${errText(e)}`);
  };
  const flush = (): Promise<void> => {
    if (disposed) return Promise.resolve();
    if (flushing) {
      flushAgain = true;
      return flushing;
    }
    const run = engine.flush().finally(() => {
      flushing = null;
      if (disposed) return;
      if (flushAgain) {
        flushAgain = false;
        void flush();
      } else armWake();
    });
    // most callers drop the promise: a failure is logged here, never left unhandled
    run.catch(logUnlessDisposed("flush"));
    flushing = run;
    return run;
  };
  const MAX_TIMER_MS = 2_147_483_647; // setTimeout's largest delay; a longer one fires after 1 ms
  let wakeTimers = false;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeAt = Infinity;
  function armWake(): void {
    if (disposed || !wakeTimers || !engine.settings.batchInbox) return;
    const now = Date.now();
    const again = engine.flushAgain;
    const next = again ? now : engine.nextWakeAt();
    if (next === null || (!again && next <= now) || (wakeTimer && wakeAt <= next)) return;
    if (wakeTimer) clearTimeout(wakeTimer);
    const delay = again ? 0 : Math.min(next - now + 20, MAX_TIMER_MS);
    wakeAt = now + delay;
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      wakeAt = Infinity;
      void flush();
    }, delay);
    wakeTimer.unref?.();
  }

  bb.onDispose(() => {
    disposed = true;
    announcing = false;
    loop.stop();
    if (changeTimer) clearTimeout(changeTimer);
    changeTimer = null;
    wakeTimers = false;
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = null;
    flushAgain = false;
    for (const t of compactThrottleTimers.values()) clearTimeout(t);
    compactThrottleTimers.clear();
    compactThrottleHints.clear();
    compactLastLiveAt.clear();
    compactLiveScanned.clear();
    compactPending.clear();
    compactIdleDeferred.clear();
    for (const d of compactDrains.values()) d.resolve();
    compactDrains.clear();
    engine.close();
  });

  const caller = (threadId: string | undefined | null): Agent => {
    const a = threadId ? engine.agentByThread(threadId) : null;
    if (!a) throw new EngineError("forbidden", "this thread has no orchestrator role");
    return a;
  };
  const guard = <T>(f: () => T): T => {
    try {
      return f();
    } catch (e) {
      throw e instanceof EngineError ? e : new EngineError("invalid", errText(e));
    }
  };
  const run = async (threadId: string | undefined, fn: (a: Agent) => string, flushAfter = true) => {
    try {
      const out = fn(caller(threadId));
      if (flushAfter) void flush();
      return ok(out);
    } catch (e) {
      return fail(errText(e));
    }
  };
  const optionsSchema = z.array(z.object({ label: z.string().min(1).max(80), detail: z.string().max(300).optional() })).min(2).max(4);
  const SCOPING_DONE = z.preprocess(fromJson, z.object({ summary: z.string().optional(), project_md: z.string().optional(), doc: z.string().optional(), task: z.string().optional() }).or(z.string()));
  const scopingDoneIn = (v: unknown): { summary: string; projectMd: string; doc?: string; task?: string } => {
    const o = typeof v === "string" ? fromJson(v) : v;
    if (!o || typeof o !== "object") throw new EngineError("invalid", 'scoping_done is {summary, project_md}: the goal, constraints and first plan, and the PROJECT.md they are in (for a scoping task: {summary, doc, task})');
    const { summary, project_md, doc, task } = o as { summary?: unknown; project_md?: unknown; doc?: unknown; task?: unknown };
    const md = typeof project_md === "string" ? project_md.trim() : "";
    const file = typeof doc === "string" ? doc.trim() : "";
    for (const [what, f] of [["doc", file], ["project_md", md]] as const)
      if (f && isAbsolute(f) && !existsSync(f)) throw new EngineError("not_found", `scoping_done.${what} ${f} doesn't exist: write ${typeof task === "string" && task.trim() ? "the task's findings" : "the goal, constraints and first plan"} there first`);
    return { summary: typeof summary === "string" ? summary : "", projectMd: md, ...(file ? { doc: file } : {}), ...(typeof task === "string" && task.trim() ? { task: task.trim() } : {}) };
  };
  const SCOPE_TASK = z.preprocess((v) => (typeof v === "string" && /^\s*"/.test(v) ? (() => { try { return JSON.parse(v); } catch { return v; } })() : v), z.string().max(80));
  const scopeWhere = (project: string | null, task: string | null | undefined) => {
    const t = task ? engine.task(task) : null;
    return t ? `scoping task ${t.id} ${JSON.stringify(t.name)}` : `${project} is scoping`;
  };

  bb.agents.registerTool({
    name: "orch_ask",
    description: `File a question with 2-4 options, the recommended one FIRST. A thread's goes to its lead; a lead's or the Steward's to the CoS and on to ${O.name}. Returns the decision id at once; never blocks. The answer arrives later as an [orchestrator] message. When an answer or a direct message from ${O.name} makes your open card stale, revise it (revises=<its id>, why, and the full new card) instead of filing another.`,
    presentation: { label: { pending: "Filing a question", completed: "Filed a question" } },
    parameters: z.object({
      title: z.string().min(1).max(60).describe("Short label, ends in ? where natural"),
      question: z.string().min(1).max(600).describe(`The question, one line, at most ${CARD_CAPS.question} characters`),
      context: z.string().max(8000).optional().describe(`Why it matters, at most ${CARD_CAPS.context} characters (blocks don't count). For a plan: the numbered thread list (title, goal, model, done criteria, size), at most ${CARD_CAPS.planContext}`),
      options: z.array(z.object({ label: z.string().min(1).max(80), detail: z.string().max(300).optional().describe(`What it does, at most ${CARD_CAPS.detail} characters`), go: z.boolean().optional().describe("plan only: the approving option (default: the first)") })).min(2).max(4),
      kind: z.enum(["question", "plan"]).optional().describe("plan: a lead's thread plan; its go lets you orch_spawn_thread"),
      threads: z.number().int().min(1).max(10).optional().describe("plan only: how many threads the go starts"),
      plan_threads: z.array(planThreadSpecSchema).max(10).optional().describe("plan only: optional per-thread profile or job specs (opt-in; free-text context is never parsed)"),
      merge: z.boolean().optional().describe(`true for a PR merge card (only ${O.name} may answer it). The engine reads the PR from GitHub and draws its size on the card (commits, files, lines, base), and flags a head that moves after filing, so don't type counts. The answer tells you the head ${O.name} approved and the head now`),
      key: z.string().max(80).optional().describe("Dedupe key, e.g. <project>:<topic>"),
      blocks: inputBlocksSchema
        .optional()
        .describe(
          `Typed parts ${O.name}'s card draws as components instead of prose: login (a sign-in link, its code and expiry; paste=true when ${O.name} must paste a code back, which reaches you only as a file path), steps (what to do and what ${O.name} should see), pr (drawn with its live state), list (an exact list; selectable lets ${O.name} untick items), facts (figures, sizes, before/after), command (the exact command), decisions (one line each, a short why). Use them instead of putting links, codes, lists or commands in the context. A merge card needs a pr block: the card leads with it.`,
        ),
      scoping_done: SCOPING_DONE.optional().describe(
        `Lead of a scoping project only: this card asks ${O.name} "Scoping done?". summary: the goal, constraints and first plan (at most ${SCOPING_SUMMARY_MAX} characters); project_md: the absolute path of the PROJECT.md they are written in. The options you pass are replaced by the fixed Yes / Not yet; a yes makes the project active. Refused when the project isn't scoping. With task (an open scoping task's id or name) and doc (the absolute path of the file its findings are in) instead of project_md: a yes closes only that task, in a project of either mode`,
      ),
      scope_task: SCOPE_TASK.optional().describe(
        `Lead only: an open scoping task's id (st-…) or name (orch_scope_task). The card goes only to the project's card in Projects under that task (opened in the right sidebar): no CoS triage, no standing rule; the CoS gets a read-only copy. Leave it out for the normal route. Refused for a task that is done, dropped or unknown`,
      ),
      revises: z.string().optional().describe(`The id of your own unanswered card to replace with this title, question, context and options (same id, same place on ${O.name}'s Needs you; an answer to the old version is refused). A plan keeps exactly one go; threads may change`),
      why: z.string().max(300).optional().describe("With revises: one line on what made the card stale (the CoS reads it)"),
      task: z.string().max(80).optional().describe("The work-board task it is about: its id (t-…, from orch_status) or an open step's title. On a plan card, the threads it starts work on that task. Default: your thread's task"),
    }),
    execute: (p, { threadId }) =>
      run(threadId, (a) => {
        if (p.merge && !p.revises && !p.blocks?.some((b) => b.kind === "pr")) throw new EngineError("invalid", "a merge card needs a pr block (the PR's URL, and a one-line verdict as its note)");
        const done = p.scoping_done === undefined ? null : scopingDoneIn(p.scoping_done);
        const d = engine.ask(a, { title: p.title, question: p.question, context: p.context, options: p.options, kind: p.kind, threads: p.threads, planThreads: p.plan_threads, action: p.merge ? "merge" : null, key: p.key ?? null, blocks: p.blocks, scopingDone: done, scopeTask: p.scope_task ?? null, revises: p.revises ?? null, why: p.why ?? null, task: p.task ?? null });
        if (p.revises) return `Revised ${d.id} (revision ${d.orchestrator.revised?.count ?? 1}) in place${d.state === "asked" ? `: ${O.name} sees the new version` : ""}. The answer will come as a message; don't wait on it.`;
        if (d.orchestrator.scope) return `Filed ${d.id} on the project's card in Projects (${scopeWhere(a.project, d.orchestrator.scope_task)}: no CoS triage, no standing rule; the CoS gets a read-only copy). The answer will come as a message; don't wait on it.`;
        return `Filed ${d.id} (${d.orchestrator.at_level === "lead" ? `with ${`lead:${a.project}`}` : "with the CoS"}). The answer will come as a message; don't wait on it.`;
      }),
  });

  bb.agents.registerTool({
    name: "orch_forward",
    description: `Lead only: file your thread's question up to the CoS (and ${O.name}). You become its asker: the answer comes to you, and you relay it. A question from a scoping thread (started with scope_task) goes to the project's card in Projects under its task while the task is open; scope_task files any question there.`,
    presentation: { label: { pending: "Filing a question up", completed: "Filed a question up" } },
    parameters: z.object({
      id: z.string(),
      note: z.string().max(2000).optional(),
      scope_task: SCOPE_TASK.optional().describe(`An open scoping task's id or name: the question goes only to the project's card in Projects under that task (default: the asking thread's task, if it is a scoping thread)`),
    }),
    execute: (p, { threadId }) =>
      run(threadId, (a) => {
        const d = engine.forward(a, p.id, p.note ?? null, p.scope_task ?? null);
        return d.orchestrator.scope ? `Filed ${d.id} on the project's card in Projects (${scopeWhere(a.project, d.orchestrator.scope_task)}: no CoS triage; the CoS gets a read-only copy).` : `Filed ${d.id} with the CoS.`;
      }),
  });

  bb.agents.registerTool({
    name: "orch_scope_task",
    description: `Lead only: scope one part of your project with ${O.name} while the rest goes the normal way. action=open with name (one line of at most ${SCOPING_TASK_NAME_MAX} characters, not one of your open tasks') opens a scoping task and returns its id: what you file with scope_task=<id> (orch_ask, orch_forward, orch_deliver) goes only to the project's card in Projects under it (no CoS triage, no standing rule; the CoS gets read-only copies), and orch_spawn_thread(scope_task) starts its scoping thread. orch_ask(scoping_done={summary, doc, task}) proposes closing it; ${O.name}'s yes closes only that task. action=drop with task (its id or name) drops one you no longer need: what still waits under it goes the normal way. orch_inbox lists your open tasks.`,
    presentation: { label: { pending: "Changing a scoping task", completed: "Changed a scoping task" } },
    parameters: z.object({
      action: z.string().max(10).optional().describe("open | drop"),
      name: z.string().max(200).optional().describe(`open: the task's name, one line of at most ${SCOPING_TASK_NAME_MAX} characters`),
      task: SCOPE_TASK.optional().describe("drop: the task's id (st-…) or name"),
    }),
    execute: (p, { threadId }) =>
      run(threadId, (a) => {
        if (a.role !== "lead") throw new EngineError("forbidden", "lead only");
        const action = String(p.action ?? "").trim();
        if (action === "open") {
          if (!p.name?.trim()) throw new EngineError("invalid", "give name: the part of the project to scope, in one line");
          const t = engine.openTask(a, p.name);
          return `Opened scoping task ${t.id} ${JSON.stringify(t.name)} in ${t.project}. You are planning it until you start a scoping thread with scope_task (the project's card in Projects shows who plans it). File its cards and deliverables with scope_task="${t.id}" (orch_ask, orch_forward, orch_deliver): they go only to the project's card in Projects, under it. Start its scoping thread from an approved plan with orch_spawn_thread(scope_task="${t.id}"). Propose closing it with orch_ask(scoping_done={summary, doc, task: "${t.id}"}).`;
        }
        if (action === "drop") {
          const ref = p.task ?? p.name;
          if (!ref?.trim()) throw new EngineError("invalid", "give task: the id (st-…) or name of the scoping task to drop");
          const r = engine.dropTask(a, ref);
          return `Dropped scoping task ${r.task.id} ${JSON.stringify(r.task.name)}.${r.moved ? ` ${r.moved} still open under it moved to ${engine.isScoping(a.project) ? "the project's card in Projects (project-level scoping)" : "Needs you and Deliverables"}.` : ""}`;
        }
        throw new EngineError("invalid", 'give action: "open" (with name) or "drop" (with task)');
      }),
  });

  bb.agents.registerTool({
    name: "orch_answer",
    description: "Lead only: settle your own thread's question. Cite a standing rule that covers it (rule id from orch_inbox), or leave rule_id out (or empty) and give a note saying why: it is recorded as your own call.",
    presentation: { label: { pending: "Settling a question", completed: "Settled a question" } },
    parameters: z.object({
      id: z.string(),
      rule_id: z.string().optional(),
      option: z.string().describe("option id, e.g. \"1\""),
      note: z.string().max(2000).optional(),
      revision: z.number().int().min(0).optional().describe("The revision of the question you answer, from its thread's revision notice; leave out for one never revised. A newer revision is refused as stale"),
    }),
    execute: (p, { threadId }) => run(threadId, (a) => `Settled ${engine.leadAnswer(a, p.id, p.rule_id ?? null, p.option, p.note ?? null, p.revision ?? 0).id}; the answer goes to the thread.`),
  });

  bb.agents.registerTool({
    name: "orch_triage",
    description: `CoS only. action=settle: answer from a standing rule (rule_id + option; refused for merge cards). action=ask_person: put it to ${O.name} (question + 2-4 options, recommended first; question at most ${CARD_CAPS.question} characters, details ${CARD_CAPS.detail}, context ${CARD_CAPS.context}). action=merge: it duplicates \`into\`. action=bounce: send it back to its asker instead of on to ${O.name}, note = what to fix (no where or how, a stale claim, a step it can take itself). action=propose_rule: give id of a card in a rule offer or evidence (2–50 owner-answered card ids) with a rule matcher. note is the rule in one line (at most 120). ${O.name} gets one "Make this a rule?" card.`,
    presentation: { label: { pending: "Triaging a decision", completed: "Triaged a decision" } },
    parameters: z.object({
      id: z.string().optional(),
      action: z.enum(["settle", "ask_person", "merge", "bounce", "propose_rule"]),
      supersedes: z.preprocess(fromJson, z.array(z.string()).min(1).max(10)).optional().describe("propose_rule only: live rule ids with the same project and kinds to retire on approval"),
      evidence: z.preprocess(fromJson, z.array(z.string()).min(2).max(50)).optional().describe("propose_rule only: owner-answered card ids in place of an offer card id"),
      rule_id: z.string().optional(),
      option: z.string().optional(),
      note: z.string().max(2000).optional(),
      title: z.string().max(60).optional(),
      question: z.string().max(600).optional(),
      context: z.string().max(8000).optional(),
      options: optionsSchema.optional(),
      allow_text: z.boolean().optional(),
      into: z.string().optional(),
      revision: z.number().int().min(0).optional().describe("settle, ask_person, merge, bounce: the revision of the card you triaged, from its asker's revision notice; leave out for a card never revised. A newer revision is refused as stale"),
      into_revision: z.number().int().min(0).optional().describe("merge only: the revision of the card you merge into, as you read it; leave out for one never revised. A newer revision is refused as stale"),
      rule: z
        .preprocess(fromJson, z.object({
          from: z.array(z.string()).optional(),
          words: z.array(z.string()).optional(),
          without: z.array(z.string()).optional(),
          key_prefix: z.preprocess((v) => (typeof v === "string" && v.trim() === "null" ? null : v), z.string().nullable()).optional(),
          option: z.array(z.string()).optional(),
        }))
        .optional()
        .describe("propose_rule only: a matcher for named evidence, or refinements to the offer's matcher"),
    }),
    execute: (p, { threadId }) =>
      run(threadId, (a) => {
        if (p.action === "propose_rule") {
          if (!p.note) throw new EngineError("invalid", "propose_rule needs note: the rule in one line");
          const d = engine.proposeRule(a, p.id ?? null, p.note, p.rule ?? null, p.evidence, p.supersedes);
          if (d.answer) return `${d.id} "Make this a rule?" was already answered: ${d.answer.label ?? d.answer.text ?? "no option"}.`;
          return `${d.id} "Make this a rule?" is in ${O.name}'s Needs you. A yes adds the rule; the answer comes to you.`;
        }
        if (!p.id) throw new EngineError("invalid", `${p.action} needs id`);
        if (p.action === "bounce") {
          if (!p.note) throw new EngineError("invalid", "bounce needs note: what the asker should fix");
          return `Sent ${engine.triageBounce(a, p.id, p.note, p.revision).id} back to its asker with your note; it never reaches ${O.name}.`;
        }
        if (p.action === "settle") {
          if (!p.rule_id || !p.option) throw new EngineError("invalid", "settle needs rule_id and option");
          return `Settled ${engine.triageSettle(a, p.id, p.rule_id, p.option, p.note ?? null, p.revision).id} from ${p.rule_id}.`;
        }
        if (p.action === "merge") {
          if (!p.into) throw new EngineError("invalid", "merge needs into");
          return `Merged ${engine.triageMerge(a, p.id, p.into, p.revision, p.into_revision ?? 0).id} into ${p.into}.`;
        }
        if (!p.question || !p.options) throw new EngineError("invalid", "ask_person needs question and options");
        return `${engine.triageAskPerson(a, p.id, { title: p.title, question: p.question, context: p.context, options: p.options, allowText: p.allow_text ?? true, revision: p.revision }).id} is in ${O.name}'s Needs you.`;
      }),
  });

  const cosOrSteward = (a: Agent) => {
    if (a.role !== "cos" && a.role !== "steward") throw new EngineError("forbidden", "CoS and Steward only");
  };
  bb.agents.registerTool({
    name: "orch_propose_rule",
    description: `CoS only: propose a standing instruction from ${O.name}'s own words in chat or a card note. Give it in one line (at most 120 characters: the card shows it whole and a yes saves exactly that), quote the words, and optionally name a project. kind: practice (the default) for an instruction agents follow, such as "always use this tool"; it settles no card. plan only when it really settles plan decisions: a plan rule lets you approve the plan cards it covers without ${O.name}. ${O.name} gets one "Make this a practice?" or "Make this a rule?" card; only their yes adds it to Rules.`,
    presentation: { label: { pending: "Proposing a standing rule", completed: "Proposed a standing rule" } },
    parameters: z.object({
      text: z.string().max(120),
      quote: z.string().max(600),
      project: z.string().nullable().optional(),
      kind: z.enum(["practice", "plan"]).optional().describe("practice (default): followed, settles nothing; plan: lets you approve the plan cards it covers"),
    }),
    execute: (p, { threadId }) => run(threadId, (a) => {
      const d = engine.proposeStatedRule(a, p.text, p.quote, p.project ?? null, p.kind ?? "practice");
      return `${d.id} ${JSON.stringify(d.request.title)} is in ${O.name}'s Needs you. A yes adds it to Rules; the answer comes to you.`;
    }),
  });

  bb.agents.registerTool({
    name: "orch_needs_you",
    description: `CoS and Steward only: what is on ${O.name}'s Needs you now (each card's id, project, asker, title, how long it has waited; deferred ones; ones still with the CoS), and what ${O.name} answered (with the option chosen) or what went moot, in the last 24h and newest 20 by default (widen with \`since\` and \`limit\`).`,
    presentation: { label: { pending: "Reading Needs you", completed: "Read Needs you" } },
    parameters: z.object({
      since: z.string().max(40).optional().describe("Answered and moot cards since: an ISO time or a span like 24h or 7d (default 24h)"),
      limit: z.number().int().min(1).max(200).optional().describe("At most this many answered (and moot) cards, newest first (default 20)"),
      project: z.string().max(40).optional().describe("Only this project's cards"),
    }),
    execute: (p, { threadId }) =>
      run(threadId, (a) => {
        cosOrSteward(a);
        return engine.needsYouView({ since: p.since ? parseSince(p.since, Date.now(), 0) : null, limit: p.limit ?? null, project: p.project || null }).text;
      }),
  });

  bb.agents.registerTool({
    name: "orch_deliverables",
    description: `CoS and Steward only: the deliverables leads handed ${O.name}, per project, from the same table the Deliverables tab reads: id, lead, title, rev, state (in review, approved, changes requested with ${O.name}'s note, withdrawn), dates, and the latest revision's proof (PR and link URLs, file paths, captions).`,
    presentation: { label: { pending: "Reading deliverables", completed: "Read deliverables" } },
    parameters: z.object({
      project: z.string().max(40).optional().describe("Only this project's"),
      state: z.enum(["review", "approved", "changes", "withdrawn"]).optional().describe("review = in review; changes = changes requested"),
      since: z.string().max(40).optional().describe("Only those updated since: an ISO time or a span like 24h or 7d"),
      limit: z.number().int().min(1).max(200).optional().describe("At most this many, newest change first (default 50)"),
    }),
    execute: (p, { threadId }) =>
      run(threadId, (a) => {
        cosOrSteward(a);
        const since = p.since ? parseSince(p.since, Date.now(), 0) : null;
        return engine.deliverablesView({ project: p.project || null, state: p.state ?? null, since, limit: p.limit }).text;
      }),
  });

  bb.agents.registerTool({
    name: "orch_dead_letters",
    description: `CoS only. action=list (default) shows dead letters with their reason. Resend, reroute (to), or escalate (note, puts it on ${O.name}'s board) by id. Close by id or with reason and/or recipient filters. Close applies one outcome and note and sends one notice per sender. Use dry_run to preview the count and sample ids. Filters skip the owner's direct messages.`,
    presentation: { label: { pending: "Handling dead letters", completed: "Handled dead letters" } },
    parameters: z.object({
      action: z.enum(["list", "resend", "reroute", "close", "escalate"]).optional(),
      id: z.string().optional().describe("The dead letter's item id, i-…"),
      reason: z.string().refine((reason) => !!reason.trim(), "reason cannot be blank").optional().describe("Close filter: exact stored reason or holder_retired"),
      recipient: z.string().trim().min(1).optional().describe("Close filter: exact recipient address, or a prefix ending in ':'"),
      dry_run: z.boolean().optional().describe("Close preview: return count and sample ids without changes"),
      to: z.string().optional().describe("reroute: the address to send it to"),
      outcome: z.enum(["done", "refused", "failed", "superseded"]).optional().describe("close: the outcome on the recipient's behalf"),
      note: z.string().max(2000).optional().describe(`close/reroute: why; escalate (needed): what ${O.name} should do, one line`),
    }),
    execute: (p, { threadId }) =>
      run(threadId, (a) => {
        if (a.role !== "cos") throw new EngineError("forbidden", "CoS only");
        const action = p.action ?? "list";
        if (action === "close") {
          if (!p.outcome && !p.dry_run) throw new EngineError("invalid", "close needs outcome");
          const outcome = p.outcome ?? "superseded";
          if (p.id) {
            if (p.reason || p.recipient) throw new EngineError("invalid", "close takes an id or filters");
            const it = engine.closeDead(a, p.id, outcome, p.note ?? null, p.dry_run);
            return p.dry_run ? `Would close 1 letter. Sample ids: ${it.id}.` : `Closed ${it.id}: ${outcome}.`;
          }
          const { count, sample, skipped } = engine.closeDeadFiltered(a, p, outcome, p.note ?? null, p.dry_run);
          return `${p.dry_run ? "Would close" : "Closed"} ${count} letter(s). Sample ids: ${sample.join(", ") || "none"}. Skipped ${skipped} owner direct message(s).`;
        }
        if (p.reason || p.recipient || p.dry_run) throw new EngineError("invalid", "reason, recipient and dry_run are for close");
        if (action === "list") return engine.deadLettersText(a).text;
        if (!p.id) throw new EngineError("invalid", `${action} needs id`);
        if (action === "resend") { const it = engine.resend(p.id, a.address); return `Resent ${it.id} to ${it.recipient}.`; }
        if (action === "reroute") {
          if (!p.to) throw new EngineError("invalid", "reroute needs to");
          return `Re-routed ${engine.reroute(a, p.id, p.to, p.note ?? null).id} to ${p.to}.`;
        }
        if (!p.note) throw new EngineError("invalid", `escalate needs a note: what ${O.name} should do`);
        return `${engine.escalateDead(a, p.id, p.note).id} is on ${O.name}'s board with your note.`;
      }, !p.dry_run),
  });

  bb.agents.registerTool({
    name: "orch_reply_owner",
    description: `CoS only: answer ${O.name}'s message to you (an owner.cos item, i-…). Your reply shows in ${O.name}'s Chat tab, and a delegated request stays open until you send final=true with its outcome. It reaches no thread; it approves nothing.`,
    presentation: { label: { pending: `Replying to ${O.name}`, completed: `Replied to ${O.name}` } },
    parameters: z.object({ ref: z.string().describe(`The id of ${O.name}'s message, i-…`), stop_waiting: z.string().trim().min(1).max(300).optional().describe("Reason to end a final follow-up before an outstanding lead answers; shown to the owner"), final: z.boolean().optional().describe("Close the delegated follow-up once you can give the owner its outcome"), text: z.string().min(1).max(4000).describe("Your answer, in plain words") }),
    execute: (p, { threadId }) =>
      run(threadId, (a) => {
        const r = engine.replyOwner(a, p.ref, p.text, p.final, p.stop_waiting);
        return `Replied to ${p.ref} (${r.id}): it shows in ${O.name}'s Chat tab.`;
      }),
  });

  bb.agents.registerTool({
    name: "orch_board_tidy",
    description: `CoS only: read and tidy the work board. action=list (default): per project, the tasks dropped with attachments, the Unfiled threads, PRs, deliverables and cards, the open tasks, and the newest Shipped tasks with a count of the rest (ids t-…). merge(task, into): fold task into into, a task of the same project; its threads, deliverables and cards move, and its id redirects to into. restore(task): a dropped task opens again, with what its drop moved to Unfiled; its lead is told to send it back in its steps. file(kind, ref, task): attach an Unfiled thread (address or bb thread id), PR (URL; it files the thread that holds it, or, when no thread holds it, the PR itself: its state is unknown until the next PR pass reads it from GitHub), deliverable (dl-…) or card (d-…) to a task of its project. confirm(task): accept a drop; it leaves the dropped list and its things stay Unfiled. Each change is logged on the board as yours and its lead gets a notice.`,
    presentation: { label: { pending: "Tidying the board", completed: "Tidied the board" } },
    parameters: z.object({
      action: z.enum(TIDY_ACTIONS).optional(),
      task: z.string().max(80).optional().describe("merge: the task to fold in; restore/confirm: the dropped task; file: the task to file under (t-…)"),
      into: z.string().max(80).optional().describe("merge: the task that keeps going (t-…)"),
      kind: z.enum(FILE_KINDS).optional().describe("file: what ref is"),
      ref: z.string().max(400).optional().describe("file: a thread address or bb thread id, a PR URL, a deliverable id or a card id"),
      project: z.string().max(40).optional().describe("list: only this project"),
    }),
    // A PR filed with no thread holding it is read by the wait pass, never here: no GitHub on the request path.
    execute: (p, { threadId }) => run(threadId, (a) => engine.boardTidy(a, { ...p, action: p.action ?? "list" })),
  });

  bb.agents.registerTool({
    name: "orch_moot",
    description: `CoS only: take an open card off ${O.name}'s Needs you because it no longer needs an answer (its PR merged, the asker found out). It is withdrawn, never answered; the asker gets a notice with your reason, cards merged into it go too, and an answer ${O.name} sends later is refused.`,
    presentation: { label: { pending: "Marking a card moot", completed: "Marked a card moot" } },
    parameters: z.object({ id: z.string().describe("The decision id, d-…"), reason: z.string().min(1).max(300).describe("One line: why it no longer needs an answer") }),
    execute: (p, { threadId }) =>
      run(threadId, (a) => {
        const d = engine.moot(a, p.id, p.reason);
        return `${d.id} is moot: off ${O.name}'s Needs you${d.merged.length ? ` with ${d.merged.join(", ")}` : ""}; ${d.orchestrator.asker} is told why.`;
      }),
  });

  bb.agents.registerTool({
    name: "orch_ack",
    description: `Close a message (i-…) or an answered decision (d-…) once handled, with an outcome: ${OUTCOMES.join(" | ")}, and an optional note. When the answer is to be carried out only once a PR gets somewhere ("merge when approved", "after CI is green", "when merged"), also give pr (its URL) and when: the orchestrator watches the PR and sends the answer back to you when it is, with a reminder each day until then. No watcher of your own needed. With batchInbox on: ack a handled digest with through=<cursor> alone; decision outcomes still use id/outcome, and a cursor ack is only mail handling.`,
    presentation: { label: { pending: "Acking", completed: "Acked" } },
    parameters: z.object({
      id: z.string().optional(),
      through: z.string().optional().describe("Ack-through cursor returned by your inbox digest"),
      outcome: z.enum(["done", "refused", "failed", "superseded"]).optional(),
      note: z.string().max(2000).optional(),
      pr: z.string().max(300).optional().describe("The PR this answer waits on: its URL"),
      when: z.enum(WAIT_WHEN).optional().describe("What it waits for: approved, green (checks passing), ready (to merge) or merged"),
    }),
    execute: (p, { threadId }) =>
      run(threadId, (a) => {
        if (p.through) {
          if (!engine.settings.batchInbox || p.id || p.outcome || p.pr || p.when || p.note) throw new EngineError("invalid", "use through alone in batch mode");
          return `Acknowledged ${engine.batch.ack(a, p.through)} unread items through this digest.`;
        }
        if (!p.id || !p.outcome) throw new EngineError("invalid", "give through, or id and outcome");
        if (!!p.pr !== !!p.when) throw new EngineError("invalid", "give pr and when together");
        const r = engine.ack(a, p.id, p.outcome, p.note ?? null, p.pr && p.when ? { pr: p.pr, when: p.when } : null);
        if (/^d-[\w-]+$/.test(p.id)) rmSync(join(stateDir(), "secrets", `${p.id}.txt`), { force: true });
        return r;
      }),
  });

  bb.agents.registerTool({
    name: "orch_send",
    description: "Without severity, mail is low urgency (waits for the next digest); set severity=\"ACTION\" or needs_reply=true for a high-urgency wake. When delegating an owner request, the CoS must set ref to the owner.cos message id so the lead result comes back to the owner. Leads answering the CoS must reference its delegation message id. Message another agent by address (cos, steward, lead:<project>, thread:<project>:<n>). A thread may message only its lead; lead-to-lead is copied to the CoS. `key` makes a retry safe; `ref` names the decision a relay is about, or the message (i-…) you are answering: that closes it as replied, so a reply needs no separate ack. With batchInbox on: a reply never acknowledges unread mail (use the digest cursor).",
    presentation: { label: { pending: "Sending a message", completed: "Sent a message" } },
    parameters: z.object({ to: z.string(), text: z.string().min(1).max(4000), key: z.string().max(80).optional(), ref: z.string().optional(), severity: z.enum(["INFO", "ACTION"]).optional(), needs_reply: z.boolean().optional(), due_at: z.number().int().nonnegative().optional() }),
    execute: (p, { threadId }) => run(threadId, (a) => {
      const it = engine.send(a, p.to, p.text, p.key ?? null, p.ref ?? null, { severity: p.severity, needsReply: p.needs_reply, dueAt: p.due_at });
      if (it.state === "closed") return `${it.id} to ${it.recipient} is already closed (${it.outcome ?? "delivered"}).`;
      if (it.state === "dead") return `${it.id} to ${it.recipient} is in the CoS's dead letters. ${it.note ?? ""}`.trimEnd();
      return `Queued ${it.id} to ${p.to}.`;
    }),
  });

  bb.agents.registerTool({
    name: "orch_inbox",
    description:
      "Your recovery view and inbox: unread items, decisions waiting for you, your own open decisions, standing rules and practices. Call orch_inbox(recovery=true) after compacting or resuming to re-pull your full work state from the DB. With batchInbox on: high-urgency items show full text and low-urgency items show one line each (use orch_inbox(id) for full text). CoS copies batch into one line per conversation. For a large high item, read every part by id, then fetch a new page. Ack each cursor after handling its items; reading never acknowledges. The CoS may inspect wakes or retry_wake by recipient.",
    presentation: { label: { pending: "Reading the inbox", completed: "Read the inbox" } },
    parameters: z.object({
      id: z.string().regex(/^i-[a-f0-9]+$/).optional().describe("Read one item addressed to you, including passive INFO"),
      part: z.number().int().positive().optional().describe("Part number for a large item, starting at 1; requires id"),
      recovery: z.boolean().optional().describe("Re-pull your full recovery view from the DB (including longer recent and older work); does not acknowledge unread mail"),
      wakes: z.boolean().optional(),
      retry_wake: z.string().optional(),
    }),
    execute: (p, { threadId }) => run(threadId, (a) => {
      if (p.recovery) {
        if (p.id || p.part !== undefined || p.wakes || p.retry_wake) throw new EngineError("invalid", "recovery cannot be combined with id, part, wakes or retry_wake");
        return engine.inbox(a, { expanded: true }).text;
      }
      if (p.id) return engine.readItem(a, p.id, p.part);
      if (p.part !== undefined) throw new EngineError("invalid", "part requires id");
      if (p.wakes || p.retry_wake) {
        if (a.role !== "cos") throw new EngineError("forbidden", "only CoS manages inbox wakes");
        if (p.retry_wake) engine.batch.retry(p.retry_wake);
        return JSON.stringify(engine.batch.wakes());
      }
      return engine.settings.batchInbox ? JSON.stringify(engine.batch.read(a)) : engine.inbox(a).text;
    }),
  });

  bb.agents.registerTool({
    name: "orch_report",
    description: "Report finished work (optionally a PR URL), or pass stage=\"planning\" when planning or back to planning (clears on a draft or open PR). A lead reporting on a delegated owner request must set ref to the CoS delegation message id; this wakes the CoS to update the owner. Goes to the board and your lead, never to the CoS. `ref`: your lead's message (i-…) this report answers; it closes as replied. With batchInbox on, the digest still needs its cursor ack.",
    presentation: { label: { pending: "Reporting", completed: "Reported" } },
    parameters: z.object({
      title: z.string().min(1).max(120),
      body: z.string().max(8000),
      pr: z.string().url().optional(),
      ref: z.string().max(80).optional(),
      stage: z.enum(["planning"]).nullish().describe("Optional: \"planning\" when planning or returning to planning; null clears it, and opening a draft or PR clears it"),
    }),
    execute: (p, { threadId }) => run(threadId, (a) => engine.report(a, p.title, p.body, p.pr ?? null, p.ref ?? null, p.stage)),
  });

  bb.agents.registerTool({
    name: "orch_complaint",
    description: "File lost time with kind, what, minutes_lost, where, times (default 1) and optional idea. No secrets, customer content, chat text or people's names. Use mine=true to read your own complaints and mark their outcomes read. Only CoS and the workflow-optimizer lead can use action=list, action=group (ids and a lowercase group slug), and action=settle (group, outcome, owner and one-line note). Settlement creates ordinary low-urgency mail. Filing text that matches secret patterns is redacted.",
    presentation: { label: { pending: "Handling complaints", completed: "Handled complaints" } },
    parameters: complaintParameters,
    execute: (p, { threadId }) => {
      if (!threadId || !engine.agentByThread(threadId))
        bb.log.warn(`complaints refused reason=no_role actor=${JSON.stringify(threadId ?? null)}`);
      return run(threadId, (a) => engine.complaints.act(a, p), false);
    },
  });

  bb.agents.registerTool({
    name: "orch_stop_thread",
    description: "Lead only: stop one of your threads. Messages to it wait until it is started again.",
    presentation: { label: { pending: "Stopping a thread", completed: "Stopped a thread" } },
    parameters: z.object({ to: z.string().describe("thread:<project>:<n>") }),
    execute: async (p, { threadId }) => {
      try {
        const a = caller(threadId);
        const t = engine.agentByAddress(p.to);
        if (!t || t.role !== "thread" || t.project !== a.project || a.role !== "lead") throw new EngineError("forbidden", "stop only your own threads");
        await stopAgent(t);
        return ok(`Stopped ${p.to}.`);
      } catch (e) {
        return fail(errText(e));
      }
    },
  });

  type ThreadInfo = { id: string; projectId: string; environmentId: string | null; providerId?: string; title: string | null; lastReadAt: number | null; latestAttentionAt: number | null; status: string; pinnedAt?: number | null; archivedAt?: number | null };
  const threadInfo = async (threadId: string) => (await bb.sdk.threads.get({ threadId })) as unknown as ThreadInfo;

  async function prFetch(envIds: string[]): Promise<Record<string, PrResult>> {
    if (envIds.length === 0) return {};
    return (await bb.sdk.plugins.callRpc({ pluginId: "bb--github-pr-status", method: "pullRequests", input: { keys: envIds.slice(0, 200) }, outputSchema: z.record(z.string(), z.any()) })) as Record<string, PrResult>;
  }

  async function prPass(fake: Record<string, PrResult> | null, signal?: AbortSignal, seen?: PrResult[], byEnv?: Map<string, PrResult>): Promise<string> {
    const live = engine.agents().filter((a) => a.role === "thread" || a.role === "lead");
    for (const a of live) {
      if (signal?.aborted) return "stopped";
      if (a.environmentId) continue;
      const t = await threadInfo(a.threadId).catch(() => null);
      if (signal?.aborted) return "stopped";
      if (t?.environmentId) engine.setEnvironment(a.threadId, t.environmentId);
    }
    const agents = engine.agents().filter((a) => (a.role === "thread" || a.role === "lead") && a.environmentId);
    const res: Record<string, PrResult> | null = fake
      ? Object.fromEntries(agents.filter((a) => fake[a.address]).map((a) => [a.environmentId!, fake[a.address]!]))
      : await unlessAborted(prFetch([...new Set(agents.map((a) => a.environmentId!))]), signal);
    if (!res) return "stopped";
    if (seen && !fake) seen.push(...Object.values(res));
    if (byEnv && !fake) for (const [env, r] of Object.entries(res)) byEnv.set(env, r);
    const changedFor: string[] = [];
    for (const a of agents) {
      const r = res[a.environmentId!];
      if (r && engine.prSeen(a, a.environmentId!, r, { injected: !!fake })) changedFor.push(a.address);
    }
    if (changedFor.length) await flush();
    const summary = agents.map((a) => `${a.address}: ${res[a.environmentId!]?.outcome ?? "no reading"}`).join("; ");
    return `${changedFor.length ? `changed: ${changedFor.join(", ")}` : "no change"} (${summary || "no agents with an environment"})`;
  }

  const prChecked = new Map<string, string>();
  let lastNoHead = "";
  async function linkPass(bbReadings: Map<string, PrResult>, covered: PrResult[], signal?: AbortSignal): Promise<void> {
    const r = await readThreadPrs(engine, bbReadings, covered, {
      heads: async (ids) => {
        const rows = (await bb.sdk.plugins.callRpc({ pluginId: "bb--git", method: "status", input: { keys: ids.slice(0, 200) }, outputSchema: z.record(z.string(), z.any()) })) as Record<string, { outcome?: string; workspace?: { checkout?: { headSha?: string | null } } }>;
        return Object.fromEntries(ids.map((id) => [id, rows[id]?.outcome === "available" ? (rows[id]!.workspace?.checkout?.headSha ?? null) : null]));
      },
      read: (url) => openPrs.readWait(url, signal),
    }, prChecked, signal);
    if (r.linked.length) bb.log.info(`pr-links: linked ${r.linked.join(", ")}`);
    if (r.failed) bb.log.warn(`pr-links: ${r.failed} gh read(s) failed`);
    if (r.headsError) bb.log.warn(`pr-links: bb git status failed, no reported PR was compared: ${r.headsError}`);
    const noHead = r.noHead.join(", ");
    if (noHead && noHead !== lastNoHead) bb.log.info(`pr-links: no HEAD from bb git for ${noHead}; their reported PRs wait for one`);
    if (!r.headsError) lastNoHead = noHead;
    if (r.noHeadRef.length) bb.log.warn(`pr-links: gh read without a head commit, not compared: ${r.noHeadRef.join(", ")}`);
    if (r.unmatched.length) bb.log.info(`pr-links: not linked, the PR's head isn't the environment's HEAD: ${r.unmatched.join("; ")}`);
    if (r.read) await flush();
  }

  async function waitPass(covered: PrResult[], signal?: AbortSignal): Promise<string> {
    const ordinary = uncoveredWaitUrls(engine.waitUrlsToRead(), covered);
    const ordinaryKeys = new Set(ordinary.map((url) => url.toLowerCase()));
    const urls = [...new Map([...ordinary, ...engine.pendingPrCardUrls()].map((url) => [url.toLowerCase(), url])).values()];
    const seen = new Set(urls.map((url) => url.toLowerCase()));
    const sizes = [...new Map(engine.mergeCardPrUrls().filter((url) => !seen.has(url.toLowerCase())).map((url) => [url.toLowerCase(), url])).values()];
    let closed = 0;
    let failed = 0;
    const readOne = async (url: string, timeoutMs: number | null) => {
      const reading = timeoutMs === null
        ? openPrs.readWait(url, signal)
        : within(openPrs.readWait(url, AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeoutMs)])), timeoutMs);
      const matched = await engine.readWaitPr(url, () => unlessAborted(
        reading.catch((e: unknown) => {
          failed++;
          bb.log.warn(`pr-wait ${url}: ${errText(e)}`);
          return null;
        }),
        signal,
      ), !ordinaryKeys.has(url.toLowerCase()));
      closed += matched.length;
      if (matched.length) await flush();
    };
    for (const url of urls) {
      if (signal?.aborted) return "stopped";
      await readOne(url, null);
    }
    await atMost(sizes, SIZE_READS_AT_ONCE, (url) => readOne(url, SIZE_READ_MS), () => !!signal?.aborted);
    if (signal?.aborted) return "stopped";
    engine.pruneWaitReadings();
    if (urls.length || sizes.length) await flush();
    return `${urls.length + sizes.length} read with gh${failed ? ` (${failed} failed)` : ""}, ${closed} closed`;
  }

  const watchersView = (): Watchers => ({ waits: engine.watchList(), jobs: jobsView(cfg, { ...ran, ...engine.watchRuns() }), conditions: [...WAIT_WHEN] });

  bb.agents.registerTool({
    name: "orch_watch",
    description: `CoS only: the Watchers list. list (the default): every open PR wait (whose, which PR, condition, age, last reading) and every timed job (interval, last and next run). add (to, pr, when, note): a PR wait for any live agent; once the PR is there it gets the note back as work. retarget (id, pr and/or when): point a wait at another PR or condition. move (id, to): hand a wait to another live agent. drop (id): stop a wait. Every change tells the wait's old and new owner and shows on ${O.name}'s board. Intervals are ${O.name}'s settings: jobs are listed only, never changed.`,
    presentation: { label: { pending: "Reading the watchers", completed: "Read the watchers" } },
    parameters: z.object({
      action: z.enum(["list", "add", "retarget", "move", "drop"]).optional().describe("list (default), add, retarget, move or drop"),
      id: z.string().max(40).optional().describe("The PR wait's id (w-…) for retarget, move or drop"),
      to: z.string().max(120).optional().describe("add, move: the live agent's address"),
      pr: z.string().max(300).optional().describe("add, retarget: the PR's URL"),
      when: z.enum(WAIT_WHEN).optional().describe("add, retarget: approved, green (checks passing), ready (to merge) or merged"),
      note: z.string().max(600).optional().describe("add: what the agent carries out once the PR is there"),
    }),
    execute: (p, { threadId }) =>
      run(threadId, (a) => {
        if (a.role !== "cos") throw new EngineError("forbidden", "CoS only");
        const action = p.action ?? "list";
        if (action === "list") return watchText(engine.watchList(), jobsView(cfg, { ...ran, ...engine.watchRuns() }), Date.now());
        if (p.id && JOB_IDS.has(p.id)) throw new EngineError("forbidden", jobRefusal(p.id, cfg));
        if (action === "add") {
          if (!p.to || !p.pr || !p.when || !p.note) throw new EngineError("invalid", "add needs to, pr, when and note");
          return engine.watchAdd(a, { to: p.to, pr: p.pr, when: p.when, note: p.note });
        }
        if (!p.id) throw new EngineError("invalid", `${action} needs id: the PR wait (w-…); orch_watch lists them`);
        if (action === "retarget") return engine.watchRetarget(a, p.id, { pr: p.pr ?? null, when: p.when ?? null });
        if (action === "move") {
          if (!p.to) throw new EngineError("invalid", "move needs to: the live agent that gets the wait");
          return engine.watchMove(a, p.id, p.to);
        }
        return engine.watchDrop(a, p.id);
      }),
  });

  async function defaultValidationTarget(): Promise<Target> {
    try {
      const cfgSys = await bb.sdk.system.config();
      if (cfgSys?.primaryHostId) return { hostId: cfgSys.primaryHostId };
    } catch {}
    try {
      const hosts = (await bb.sdk.hosts.list()).filter((h) => h.status === "connected" && h.lifecycle.phase === "active");
      if (hosts[0]?.id) return { hostId: hosts[0].id };
    } catch {}
    return {};
  }

  async function validateProfileForSave(input: { name: string; provider: string; model: string; reasoning?: string | null; permissionMode?: PermissionMode | null; cachePolicy?: string | null; readOnly?: boolean }) {
    const clean = normalizeProfileInput(input);
    const warnings: string[] = [];
    const target = await defaultValidationTarget();
    await checked(
      bb.sdk.providers,
      target,
      { provider: clean.provider, model: clean.model, reasoning: clean.reasoning },
      {
        permissionMode: clean.permissionMode ?? undefined,
        permissionSource: "permission mode",
        cachePolicy: clean.cachePolicy,
        readOnly: clean.readOnly,
        warn: (m) => warnings.push(m),
      },
    );
    return { clean, warnings };
  }

  async function readProfileCatalog() {
    const target = await defaultValidationTarget();
    let entries: { id: string; displayName: string; enabled: boolean }[] = [];
    try {
      entries = (await bb.sdk.providers.catalog()).filter((p) => p.enabled);
    } catch {
      try {
        entries = (await bb.sdk.providers.list()).map((p) => ({ id: p.id, displayName: p.displayName ?? p.id, enabled: true }));
      } catch {
        entries = [];
      }
    }
    let permissionCeiling: PermissionMode | null = null;
    const providers = await Promise.all(
      entries.map(async (entry) => {
        try {
          const res = await bb.sdk.providers.models({ ...target, providerId: entry.id, preferCached: true, signal: AbortSignal.timeout(8_000) });
          if (res.permissionCeiling) permissionCeiling = res.permissionCeiling;
          const info = res.providers.find((p) => p.id === entry.id);
          const permissionModes = (info?.capabilities?.permissionModes ?? []) as PermissionMode[];
          const models = res.models
            .filter((m) => !m.routeProviderId || m.routeProviderId === entry.id || m.id.startsWith(`${m.routeProviderId}/`))
            .map((m) => {
              const cacheOpt = cachePolicyOption(m);
              return {
                id: m.id,
                model: m.model,
                displayName: m.displayName || m.model,
                isDefault: m.isDefault,
                reasoningDiscovery: m.reasoningDiscovery,
                defaultReasoningEffort: m.defaultReasoningEffort,
                supportedReasoningEfforts: m.supportedReasoningEfforts.map((r) => r.reasoningEffort),
                cachePolicyOption: cacheOpt ? { id: cacheOpt.id, label: cacheOpt.label, values: cacheOpt.values.map((v) => v.id) } : null,
                readOnlySupported: readOnlyOption(info ?? { capabilities: { permissionModes } }, m) !== null,
              };
            });
          return {
            id: entry.id,
            displayName: info?.displayName ?? entry.displayName,
            available: !!info?.available && !res.modelLoadError,
            permissionModes,
            models,
            error: res.modelLoadError ? `${res.modelLoadError.code}${res.modelLoadError.detail ? `: ${res.modelLoadError.detail}` : ""}` : null,
          };
        } catch (e) {
          return { id: entry.id, displayName: entry.displayName, available: false, permissionModes: [] as PermissionMode[], models: [], error: errText(e) };
        }
      }),
    );
    return { providers, permissionCeiling };
  }

  type ResolvedSpawnProfile = {
    profile: AgentProfile | null;
    job: string | null;
    mapping: JobMapping | null;
    explicitProfile: boolean;
    fallbackNote: string | null;
  };

  function resolveSpawnProfile(args: { profile?: string; job?: string; plan?: string; title?: string }): ResolvedSpawnProfile {
    if (args.profile && args.job) throw new EngineError("invalid", "give either profile or job, not both");
    let profileName = args.profile?.trim() || null;
    let jobName = args.job?.trim() || null;
    let explicitProfile = Boolean(profileName);
    if (!profileName && !jobName && args.plan && args.title) {
      const spec = engine.planThreadSpec(args.plan, args.title);
      if (spec?.profile) {
        profileName = spec.profile;
        explicitProfile = true;
      } else if (spec?.job) {
        jobName = spec.job;
      }
    }
    if (profileName) {
      const found = engine.profile(profileName);
      if (!found) throw new EngineError("not_found", `unknown profile ${profileName}`);
      return { profile: found, job: null, mapping: null, explicitProfile, fallbackNote: null };
    }
    if (jobName) {
      const mapping = engine.jobMapping(jobName);
      const found = mapping ? engine.profile(mapping.profile) : null;
      if (!mapping || !found) throw new EngineError("not_found", `no profile mapped for job ${jobName}`);
      return { profile: found, job: mapping.job, mapping, explicitProfile: false, fallbackNote: null };
    }
    return { profile: null, job: null, mapping: null, explicitProfile: false, fallbackNote: null };
  }

  async function applyJobFallbacks(
    resolved: ResolvedSpawnProfile,
    target: Target,
    explicitChoice: { provider?: string; model?: string },
  ): Promise<ResolvedSpawnProfile> {
    if (resolved.explicitProfile || explicitChoice.provider?.trim() || explicitChoice.model?.trim()) return resolved;
    if (!resolved.mapping?.fallbacks?.length) return resolved;
    const picked = await resolveJobProfileWithFallbacks(bb.sdk, target, resolved.mapping, (name) => engine.profile(name));
    return { ...resolved, profile: picked.profile, fallbackNote: picked.fallbackNote };
  }

  bb.agents.registerTool({
    name: "orch_profiles",
    description: "View agent profiles and job-type mappings (CoS and leads). CoS only: create, update or delete profiles and set or remove job-type mappings and ordered fallback lists. Profiles are validated against the provider catalog before saving; cache policy is passed only to providers that advertise a cache policy session option.",
    presentation: { label: { pending: "Managing agent profiles", completed: "Managed agent profiles" } },
    parameters: z.object({
      action: z.enum(["list", "set_profile", "delete_profile", "set_job", "unset_job"]).default("list"),
      name: z.string().min(1).max(40).optional().describe("Profile name (for set_profile / delete_profile)"),
      provider: z.string().min(1).max(100).optional().describe("Provider id (for set_profile)"),
      model: z.string().min(1).max(160).optional().describe("Model id (for set_profile)"),
      reasoning: z.string().max(40).nullable().optional().describe("Reasoning effort (for set_profile; omit or null for model default)"),
      permission_mode: z.enum(THREAD_PERMISSION_MODES).nullable().optional().describe("Optional permission mode (for set_profile)"),
      cache_policy: z.string().max(64).nullable().optional().describe("Optional cache policy, passed only when the provider advertises support (for set_profile)"),
      read_only: z.boolean().optional().describe("Require read-only mode or tool restriction; refused if the provider offers none (for set_profile)"),
      job: z.string().min(1).max(40).optional().describe("Job type name (for set_job / unset_job)"),
      profile: z.string().min(1).max(40).optional().describe("Primary profile name (for set_job; may be omitted when updating fallbacks on an existing mapping)"),
      fallbacks: z.array(z.string().min(1).max(40)).nullable().optional().describe("Ordered fallback profile names (for set_job; pass [] or null to clear, omit to keep existing)"),
      history_limit: z.number().int().min(0).max(50).optional().describe("History entries to include in list (default 10)"),
    }),
    execute: async (p, { threadId }) => {
      try {
        const a = caller(threadId);
        const action = p.action ?? "list";
        if (action === "list") {
          if (a.role !== "cos" && a.role !== "lead") throw new EngineError("forbidden", "only the CoS or a lead lists profiles");
          const catalog = await readProfileCatalog();
          const supporting = catalog.providers
            .filter((pr) => pr.models.some((m) => m.cachePolicyOption !== null))
            .map((pr) => pr.id);
          const cacheNote = supporting.length
            ? `${supporting.join(", ")} advertise a cache policy option; other providers omit it.`
            : "none of the currently available providers advertise a cache policy option; any set cache policy is omitted at spawn.";
          return ok(formatProfilesSummary(engine.profiles(), engine.jobMappings(), engine.profileHistory(p.history_limit ?? 10), cacheNote));
        }
        if (a.role !== "cos") throw new EngineError("forbidden", "only the CoS changes profiles and job mappings");
        if (action === "set_profile") {
          if (!p.name || !p.provider || !p.model) throw new EngineError("invalid", "set_profile needs name, provider and model");
          const { clean, warnings } = await validateProfileForSave({
            name: p.name,
            provider: p.provider,
            model: p.model,
            reasoning: p.reasoning ?? null,
            permissionMode: p.permission_mode ?? null,
            cachePolicy: p.cache_policy ?? null,
            readOnly: Boolean(p.read_only),
          });
          const saved = engine.saveProfile(clean, a.address);
          const note = warnings.length ? ` Note: ${warnings.join("; ")}.` : "";
          return ok(`Saved profile ${saved.name} (${saved.provider}/${saved.model}${saved.reasoning ? `, effort=${saved.reasoning}` : ""}${saved.permissionMode ? `, permission=${saved.permissionMode}` : ""}${saved.readOnly ? ", read-only" : ""}${saved.cachePolicy ? `, cache=${saved.cachePolicy}` : ""}).${note}`);
        }
        if (action === "delete_profile") {
          if (!p.name) throw new EngineError("invalid", "delete_profile needs name");
          const gone = engine.deleteProfile(p.name, a.address);
          return ok(`Deleted profile ${gone.name}.`);
        }
        if (action === "set_job") {
          if (!p.job) throw new EngineError("invalid", "set_job needs job and profile");
          const existing = p.profile ? null : engine.jobMapping(p.job);
          const targetProfile = p.profile ?? existing?.profile;
          if (!targetProfile) throw new EngineError("invalid", "set_job needs job and profile");
          const m = engine.setJobMapping(p.job, targetProfile, a.address, p.fallbacks);
          const fb = m.fallbacks?.length ? ` (fallbacks: ${m.fallbacks.join(", ")})` : "";
          return ok(`Mapped job ${m.job} -> ${m.profile}${fb}.`);
        }
        if (!p.job) throw new EngineError("invalid", "unset_job needs job");
        const gone = engine.deleteJobMapping(p.job, a.address);
        return ok(`Removed job mapping ${gone.job} (was ${gone.profile}).`);
      } catch (e) {
        return fail(errText(e));
      }
    },
  });

  bb.agents.registerTool({
    name: "orch_wake_rules",
    description: "CoS tool: read wake urgency rules, fixed always-high kinds, open proposals and history (action=\"list\"), or propose a change to a configurable message kind tier or low-urgency window length for the owner to review on the Wake rules page (action=\"propose\"). Always-high kinds cannot be changed.",
    presentation: { label: { pending: "Checking wake rules", completed: "Checked wake rules" } },
    parameters: z.object({
      action: z.enum(["list", "propose"]).default("list"),
      target: z.string().min(1).max(64).optional().describe("Configurable kind id or low_window_minutes (for propose)"),
      value: z.string().min(1).max(32).optional().describe("Proposed tier (high/low) or window minutes (for propose)"),
      reason: z.string().min(1).max(400).optional().describe("Why this change should be made (for propose)"),
      history_limit: z.number().int().min(0).max(50).optional().describe("History entries to include in list (default 10)"),
    }),
    execute: (p, { threadId }) =>
      run(threadId, (a) => {
        if (a.role !== "cos") throw new EngineError("forbidden", "only the CoS reads or proposes wake rule changes");
        const action = p.action ?? "list";
        if (action === "list") {
          return formatWakeRulesSummary(
            engine.wakeRules(),
            engine.wakeRuleProposals(false),
            engine.wakeRuleHistory(p.history_limit ?? 10),
          );
        }
        if (!p.target || !p.value || !p.reason) throw new EngineError("invalid", "propose needs target, value and reason");
        const prop = engine.proposeWakeRuleChange(p.target, p.value, p.reason, a.address);
        return `Proposed ${prop.id}: ${prop.target} -> ${prop.proposedValue}. The owner can apply or dismiss it on the Wake rules page.`;
      }),
  });

  type WorkerChoice = Parameters<typeof threadSelection>[2];

  function workerStartSettings(choice: WorkerChoice) {
    const settings = { provider: cfg.threadProvider, model: cfg.threadModel, reasoning: cfg.threadReasoning };
    return { settings, permissionMode: threadPermissionMode(cfg.threadPermissionMode, cfg.threadPermissionProviders, choice, settings) };
  }

  const acpLeadLine = (leadThreadId: string) =>
    `Your runtime can't call the orch_* tools: they fail as "unsupported call". Your lead reads only the first 400 characters of your final message each turn, so end every turn with a short report under 400 characters that names the full report file you wrote in your worktree (for example report-<UTC date>.md). To ask your lead something, or to report a blocker at once, run: bb thread tell ${leadThreadId} '<message>' (one message per command).`;
  const withAcpLeadLine = (prompt: string, providerId: unknown, leadThreadId: string) =>
    isAcpProvider(providerId) ? `${prompt.trimEnd()}\n\n${acpLeadLine(leadThreadId)}\n` : prompt;

  function selectThread(
    target: Parameters<typeof threadSelection>[1],
    choice: WorkerChoice,
    allowDefaultFallback = false,
    start = workerStartSettings(choice),
    profile: AgentProfile | null = null,
  ) {
    if (profile) {
      const effectiveChoice = {
        provider: choice.provider ?? profile.provider,
        model: choice.model ?? (choice.provider && choice.provider !== profile.provider ? undefined : profile.model),
        reasoning: choice.reasoning ?? (choice.provider && choice.provider !== profile.provider ? undefined : profile.reasoning),
      };
      const fallbackPerm = profile.permissionMode ? undefined : workerStartSettings(effectiveChoice).permissionMode;
      return profileSelection(bb.sdk.providers, target, profile, choice, {
        warn: (m) => bb.log.warn(m),
        permissionMode: fallbackPerm,
      });
    }
    return threadSelection(bb.sdk.providers, target, choice, start.settings, {
      defaults: allowDefaultFallback ? {} : undefined,
      warn: (m) => bb.log.warn(m),
      permissionMode: start.permissionMode,
    });
  }

  // Read once at start, never per create: the version call can wait on bb's npm lookup, which bb bounds at 5 s.
  const keyedCore: Promise<boolean> = Promise.resolve()
    .then(() => (bb.sdk as unknown as { system: { version(): Promise<unknown> } }).system.version())
    .then(threadCreateIdempotency, (e: unknown) => (bb.log.warn(`system version: ${errText(e)}`), false));
  type SpawnArgs = Parameters<typeof bb.sdk.threads.spawn>[0];
  let intentStop = new AbortController();
  const finishers: Record<IntentKind, (it: SpawnIntent, t: CreatedThread) => Promise<string>> = {
    plan: async (it, t) => {
      const c = it.context as { project: string; plan: string; leadThreadId: string; scopeTask: string | null; scopeName: string | null; selectionNote?: string };
      engine.confirmSpawn(it.slot!, t.id);
      noteProvider({ id: t.id, providerId: (it.body as { providerId?: string }).providerId });
      const parent = engine.agentByAddress(it.lead!)?.threadId ?? c.leadThreadId;
      if (parent !== c.leadThreadId) await bb.sdk.threads.update({ threadId: t.id, parentThreadId: parent }).catch((e: unknown) => bb.log.warn(`spawn: re-parent ${t.id} under ${parent}: ${errText(e)}`));
      const reg = engine.agentByThread(t.id) ?? engine.register(t.id, "thread", c.project, parent, null, Number(it.address.split(":")[2]));
      seedFreshCompactCursor(t.id);
      engine.setEnvironment(t.id, t.environmentId ?? null);
      await bb.sdk.threads.updatePluginMetadata({ threadId: t.id, set: { address: reg.address, role: reg.role } });
      void flush();
      void placeSections();
      return `Started ${reg.address} (${t.id}${reg.mon ? `, ${reg.mon}` : ""}) from ${c.plan}${c.scopeTask ? `, the scoping thread for task ${c.scopeTask} ${JSON.stringify(c.scopeName)}` : ""}${c.selectionNote ?? ""}. It reports to you; a report, a question, a failure or a prompt it waits on wakes you, and each finished turn is an INFO line in your next digest.`;
    },
    start: async (it, t) => {
      const c = it.context as { role: Role; project: string | null; projectId: string; by: StartedBy; model: string; reasoning: string; folder: string };
      const fresh = !engine.agentByThread(t.id);
      const a = engine.agentByThread(t.id) ?? engine.registerStarted(t.id, c.role, c.project, c.by);
      seedFreshCompactCursor(t.id);
      if (a.role === "lead") engine.ensureProject(a.project!, c.projectId);
      engine.setEnvironment(t.id, t.environmentId ?? null);
      await bb.sdk.threads.updatePluginMetadata({ threadId: t.id, set: { address: a.address, role: a.role } });
      void placeSections();
      if (fresh) engine.startedNotice(a, c.by, `Thread ${t.id} (${a.mon ? `${a.mon}, ` : ""}${c.model}${c.reasoning ? ` ${c.reasoning}` : ""}) in ${c.folder}.`, t.id);
      return `Started ${a.address} (${t.id}).`;
    },
    cli: async (it, t) => {
      const c = it.context as { role: Role; project: string | null; projectId: string; parent: string | null };
      const n = c.role === "thread" ? Number(it.address.split(":")[2]) : null;
      const a = engine.agentByThread(t.id) ?? engine.register(t.id, c.role, c.project, c.parent, null, n);
      seedFreshCompactCursor(t.id);
      if (a.role === "lead") engine.ensureProject(a.project!, c.projectId);
      if (a.role === "thread") engine.recordManual(t.id);
      engine.setEnvironment(t.id, t.environmentId ?? null);
      await bb.sdk.threads.updatePluginMetadata({ threadId: t.id, set: { address: a.address } });
      return `${t.id} is ${a.address}`;
    },
    handoff: async (it, t) => {
      const c = it.context as { from: string; note: string; providers: { from: string | null; to: string | null }; leadThreadId: string; provider: string };
      noteProvider({ id: t.id, providerId: c.providers?.to ?? c.provider });
      let succ = engine.agentByThread(t.id);
      if (!succ) {
        try {
          succ = engine.takeOver(c.from, t.id, c.note, c.providers);
        } catch (e) {
          await bb.sdk.threads.stop({ threadId: t.id }).catch((x: unknown) => bb.log.warn(`handoff: stop orphan ${t.id}: ${errText(x)}`));
          throw new EngineError("bad_state", `the handoff didn't complete: ${errText(e)} (the new thread ${t.id} was stopped; ${it.address} is unchanged)`);
        }
      }
      const parent = engine.agentByAddress(it.lead!)?.threadId ?? c.leadThreadId;
      seedFreshCompactCursor(t.id);
      await bb.sdk.threads.update({ threadId: t.id, parentThreadId: parent, parentNotifications: "stuck" } as Parameters<typeof bb.sdk.threads.update>[0]);
      await bb.sdk.threads.updatePluginMetadata({ threadId: t.id, set: { address: succ.address, role: succ.role } });
      await bb.sdk.threads.stop({ threadId: c.from }).catch((e: unknown) => bb.log.warn(`handoff: stop ${c.from}: ${errText(e)}`));
      // Hidden at once, not archived: it shares the successor's worktree, and resolving the successor archives both.
      const hidden = await bb.sdk.threads
        .update({ threadId: c.from, visibility: "hidden" } as Parameters<typeof bb.sdk.threads.update>[0])
        .then(() => true)
        .catch((e: unknown) => (bb.log.warn(`handoff: hide ${c.from}: ${errText(e)}`), false));
      void flush();
      return `${it.address} is now ${t.id} on ${c.provider}; ${c.from} is stopped${hidden ? " and hidden" : " (not hidden: see the log)"}. Resolving ${it.address} archives both.`;
    },
    move: async (it, t) => {
      const c = it.context as { from: string };
      if (!engine.moveOf(c.from)?.to) engine.moveSpawned(c.from, t.id, "sent");
      return `The new thread for ${it.address} is ${t.id}.`;
    },
  };
  const intents = new IntentRunner({
    engine,
    now: () => Date.now(),
    sleep: (ms) => sleep(ms, intentStop.signal),
    stopped: () => intentStop.signal.aborted,
    create: (body, key) => bb.sdk.threads.spawn({ ...body, idempotencyKey: key } as unknown as SpawnArgs) as unknown as Promise<CreatedThread>,
    byKey: (key) => (bb.sdk.threads as unknown as { experimental_getByIdempotencyKey(a: { idempotencyKey: string }): Promise<CreatedThread> }).experimental_getByIdempotencyKey({ idempotencyKey: key }),
    get: (threadId) => threadInfo(threadId) as unknown as Promise<CreatedThread>,
    queued: (threadId) => bb.sdk.threads.queuedMessages.list({ threadId }),
    sendFirst: async (threadId, body) => {
      const execution = Object.fromEntries(["model", "reasoningLevel", "permissionMode"].filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
      await bb.sdk.threads.send({ threadId, mode: "start", input: [{ type: "text", text: String(body.prompt), mentions: [] }], ...execution } as Parameters<typeof bb.sdk.threads.send>[0]);
    },
    finish: async (it, t) => {
      const note = await finishers[it.kind](it, t);
      // bb's status events for it came while it had no role yet
      if (t.status && engine.agentByThread(t.id)?.status === "unknown") engine.setStatus(t.id, t.status);
      return note;
    },
    log: (m) => bb.log.warn(m),
  });
  bb.background.service("spawn-intents", {
    async start(signal) {
      if (signal.aborted) return;
      intentStop = new AbortController();
      signal.addEventListener("abort", () => (intentStop.abort(), intents.stop()), { once: true });
      if (await keyedCore) intents.resumeAll();
      else
        for (const it of engine.pendingIntents()) {
          const mins = Math.round((Date.now() - it.createdAt) / 60_000);
          const escape = it.lead?.startsWith("lead:") ? `orch_resolve(to="${it.address}") frees its plan slot` : `\`bb orchestrator intent abandon ${it.address}\` frees it`;
          engine.intentNotice(it.lead ?? "cos", `intent-held:${it.key}`, `The start of ${it.address} (${mins} min old) is held: this bb no longer offers create idempotency, so it can't be retried or checked safely. It settles on its own once a bb that offers it is back. To settle it by hand, ${escape}; then check bb for a stray thread from it.`);
        }
      await sleep(2 ** 31 - 1, signal);
    },
  });

  async function intentReply(r: IntentResult, address: string, told = "you get a message"): Promise<{ done: boolean; text: string }> {
    if (r.state === "done") return { done: true, text: r.note };
    if (r.state === "pending") return { done: false, text: `The start of ${address} is pending: bb hasn't confirmed it yet. It is retried on its own, and ${told} when it settles. Don't start it again: a repeat takes another slot.` };
    throw new EngineError("bad_state", r.note);
  }
  const plainSpawn = (body: SpawnArgs) => bb.sdk.threads.spawn(body);

  async function resolveConnectedHost(host: string): Promise<string> {
    const connected = (await bb.sdk.hosts.list()).filter((h) => h.status === "connected" && h.lifecycle.phase === "active");
    const matches = connected.filter((h) => h.id === host || h.name === host);
    if (matches.length !== 1) throw new EngineError("invalid", `invalid host ${JSON.stringify(host)}; connected hosts: ${connected.map((h) => `${h.name} (${h.id})`).join(", ") || "none"}`);
    return matches[0]!.id;
  }

  bb.agents.registerTool({
    name: "orch_spawn_thread",
    description: `Lead only: start one thread of a plan card ${O.name} approved (its go option). Each gets its own new worktree, you as its bb parent, and the orchestrator role. Refused without an approved plan, past the plan's thread count, or while the project is on hold. With scope_task it is that scoping task's scoping thread: its brief says so (read-only investigation; questions and findings to you), and orch_forward files its questions under the task. Set host to a connected machine's id or exact name (default: your machine). The provider defaults to threadProvider, else claude-code.`,
    presentation: { label: { pending: "Starting a thread", completed: "Started a thread" } },
    parameters: z.object({
      provider: z.string().min(1).max(100).optional().describe("Provider id; unavailable selections are refused"),
      profile: z.string().min(1).max(40).optional().describe("Agent profile name (explicit provider/model/reasoning override profile fields)"),
      job: z.string().min(1).max(40).optional().describe("Job type mapped to an agent profile (mutually exclusive with profile)"),
      host: z.string().min(1).optional().describe("Connected machine id or exact name (default: the lead's machine)"),
      plan: z.string().describe("The approved plan card's decision id (d-…)"),
      title: z.string().min(1).max(80),
      prompt: z.string().min(1).max(20000).describe("The thread's brief: goal, scope, constraints, done criteria"),
      model: z.string().max(80).optional(),
      reasoning: z.enum(THREAD_REASONING).optional(),
      repo: z.string().optional().describe("Absolute path of a repo listed in the project's PROJECT.md on the lead's machine"),
      base_branch: z.string().max(200).optional().describe("Branch the worktree starts from (default: the repo's default)"),
      scope_task: SCOPE_TASK.optional().describe("An open scoping task's id or name: the thread is its scoping thread"),
    }),
    execute: async (p, { threadId }) => {
      let token: string | null = null;
      let spawnAttempted = false;
      try {
        const a = caller(threadId);
        const task = p.scope_task ? engine.resolveTask(a, p.scope_task) : null;
        const prompt = task ? `${p.prompt.trimEnd()}\n\n${scopingThreadStart(a.project!, task, O.Name, a.address)}\n` : p.prompt;
        const resolved = resolveSpawnProfile({ profile: p.profile, job: p.job, plan: p.plan, title: p.title });
        const keyed = await keyedCore;
        if (!keyed) token = engine.reserveSpawn(a, p.plan, task?.id ?? null, { title: p.title, prompt });
        else engine.checkPlanSlot(a, p.plan, { title: p.title, prompt });
        const lead = await threadInfo(a.threadId);
        engine.ensureProject(a.project!, lead.projectId);
        const leadEnv = !p.host && lead.environmentId ? ((await bb.sdk.environments.get({ environmentId: lead.environmentId })) as unknown as { hostId?: string | null }) : null;
        const hostId = p.host ? await resolveConnectedHost(p.host) : leadEnv?.hostId;
        if (!hostId) throw new EngineError("bad_state", "can't tell which machine the lead runs on");
        const requestedRepo = p.repo;
        const finalResolved = await applyJobFallbacks(
          resolved,
          requestedRepo === undefined ? { hostId, projectId: lead.projectId } : { hostId },
          p,
        );
        const { projectId, selection } = requestedRepo === undefined
          ? { projectId: lead.projectId, selection: await selectThread({ hostId, projectId: lead.projectId }, p, true, undefined, finalResolved.profile) }
          : await oneAtATime(async () => {
              const target = await workerRepoTarget(a.project!, requestedRepo, hostId);
              if (p.base_branch) {
                const host = bb.hosts.experimental_client({ contract: orchHostContract });
                const branch = await host.call("repo.checkBaseBranch", { path: target.path, branch: p.base_branch }, { hostId });
                if (branch === "invalid") throw new EngineError("invalid", `invalid base branch ${JSON.stringify(p.base_branch)}`);
                if (branch === "missing") throw new EngineError("bad_state", `base branch ${JSON.stringify(p.base_branch)} does not exist in ${target.path}`);
              }
              const selection = await selectThread(target.projectId ? { hostId, projectId: target.projectId } : { hostId }, p, true, undefined, finalResolved.profile);
              const projectId = target.projectId ?? (await createBbProject(target.path, hostId)).projectId;
              return { projectId, selection };
            });
        const selectionNote = formatSpawnSelectionNote(finalResolved, selection);
        const body = {
          projectId,
          environment: { type: "host", hostId, workspace: { type: "managed-worktree", baseBranch: p.base_branch ? { kind: "named", name: p.base_branch } : { kind: "default" } } },
          prompt: withAcpLeadLine(prompt, (selection as { providerId?: string }).providerId, a.threadId),
          title: p.title,
          ...selection,
          parentThreadId: a.threadId,
          parentNotifications: "stuck",
          pluginMetadata: {
            role: "thread",
            project: a.project,
            plan: p.plan,
            ...(task ? { scope_task: task.id } : {}),
            ...spawnProfileMetadata(finalResolved),
          },
        } as SpawnArgs;
        if (keyed) {
          const it = engine.intentForPlan(a, p.plan, task?.id ?? null, { title: p.title, prompt }, {
            key: intentKey,
            body,
            context: { project: a.project, plan: p.plan, leadThreadId: a.threadId, scopeTask: task?.id ?? null, scopeName: task?.name ?? null, selectionNote },
          });
          return ok((await intentReply(await intents.run(it.key, true), it.address)).text);
        }
        spawnAttempted = true;
        const t = await plainSpawn(body);
        engine.confirmSpawn(token!, t.id);
        token = null;
        const parent = engine.agentByThread(a.threadId) ? a.threadId : (engine.successorOf(a.threadId)?.threadId ?? a.threadId);
        if (parent !== a.threadId) await bb.sdk.threads.update({ threadId: t.id, parentThreadId: parent }).catch((e: unknown) => bb.log.warn(`spawn: re-parent ${t.id} under ${parent}: ${errText(e)}`));
        const reg = engine.agentByThread(t.id) ?? engine.register(t.id, "thread", a.project, parent);
        seedFreshCompactCursor(t.id);
        engine.setEnvironment(t.id, (t as unknown as ThreadInfo).environmentId ?? null);
        await bb.sdk.threads.updatePluginMetadata({ threadId: t.id, set: { address: reg.address, role: reg.role } });
        void flush();
        void placeSections();
        return ok(`Started ${reg.address} (${t.id}${reg.mon ? `, ${reg.mon}` : ""}) from ${p.plan}${task ? `, the scoping thread for task ${task.id} ${JSON.stringify(task.name)}` : ""}${selectionNote}. It reports to you; a report, a question, a failure or a prompt it waits on wakes you, and each finished turn is an INFO line in your next digest.`);
      } catch (e) {
        if (token) {
          const child = spawnAttempted ? await spawnedAnyway(threadId, p.plan, p.title).catch(() => null) : null;
          if (child) {
            engine.confirmSpawn(token, child);
            return fail(`${errText(e)} (bb did create ${child}; it holds a slot of ${p.plan} — check it before starting another)`);
          }
          engine.releaseSpawn(token);
        }
        return fail(errText(e));
      }
    },
  });

  async function spawnedAnyway(leadThreadId: string | undefined, plan: string, title: string): Promise<string | null> {
    if (!leadThreadId) return null;
    const kids = (await bb.sdk.threads.list({ parentThreadId: leadThreadId, originPluginId: bb.pluginId, limit: 200 })).filter((t) => t.title === title);
    if (!kids.length) return null;
    const meta = await bb.sdk.threads.experimental_listPluginMetadata({ threadIds: kids.map((t) => t.id) });
    const ids = meta.threads.filter((m) => (m.metadata as { plan?: unknown }).plan === plan).map((m) => m.threadId);
    return ids.find((id) => !engine.hasSpawn(id)) ?? null;
  }

  const gitCall = (method: string, input: Record<string, string | number>) => bb.sdk.plugins.callRpc({ pluginId: "bb--git", method, input, outputSchema: z.any() });
  const localHostId = async () =>
    ((await Promise.resolve(bb.sdk.system?.config?.()).catch(() => null)) as { primaryHostId?: string | null } | null)?.primaryHostId ?? null;
  async function worktreeOf(environmentId: string | null, archivedAt: number | null = null, opts?: { discardIgnored?: boolean }): Promise<Verdict> {
    // Nothing to lose when there is no worktree or bb already archived the thread; a refusal here could never clear.
    if (!environmentId) return { clean: true, inBase: false, why: "it has no worktree" };
    if (archivedAt) return { clean: true, inBase: false, why: "bb already archived it" };
    try {
      const env = (await bb.sdk.environments.get({ environmentId }).catch((e: unknown) => {
        if (isEnvironmentGoneError(e)) return null;
        throw e;
      })) as unknown as { mergeBaseBranch?: string | null; path?: string | null; hostId?: string | null; status?: string; lifecycle?: { phase?: string } } | null;
      if (!env) return { clean: true, inBase: false, why: WORKTREE_GONE_WHY };
      const localHost = await localHostId();
      const onThisHost = !!env.hostId && env.hostId === localHost;
      const read = async (mergeBaseBranch?: string | null) => (await gitCall("workspaceStatus", { environmentId, ...(mergeBaseBranch ? { mergeBaseBranch } : {}) })) as WorkspaceRead;
      // Corroborate local path_not_found with existsSync so a missing mount or stale read never drops an existing worktree.
      const goneVerdict = (r: WorkspaceRead | null): Verdict | null => {
        if (!isWorktreeGone(r)) return null;
        if (onThisHost && env.path && existsSync(env.path)) {
          return { clean: false, kind: "unread", why: `its git status reported its worktree missing, but ${env.path} still exists` };
        }
        return { clean: true, inBase: false, why: WORKTREE_GONE_WHY };
      };
      if (isEnvironmentDestroyed(env)) {
        if (!env.path) return { clean: true, inBase: false, why: WORKTREE_GONE_WHY };
        if (onThisHost) {
          return existsSync(env.path)
            ? { clean: false, kind: "unread", why: `its environment is destroyed but its worktree is still at ${env.path}` }
            : { clean: true, inBase: false, why: WORKTREE_GONE_WHY };
        }
        await gitCall("refresh", { environmentId }).catch(() => {});
        const r = await read().catch(() => null);
        return isWorktreeGone(r)
          ? { clean: true, inBase: false, why: WORKTREE_GONE_WHY }
          : { clean: false, kind: "unread", why: `its environment is destroyed but its worktree is still at ${env.path}` };
      }
      await gitCall("refresh", { environmentId });
      // bb lists at most 1000 remote branches, so the base's and the branch's copies are looked up by name.
      const listed = async (query?: string) => ((await gitCall("branches", { environmentId, limit: 1000, ...(query ? { query } : {}) })) as { remoteBranches?: string[] }).remoteBranches ?? [];
      let remotes = await listed();
      let base: WorkspaceRead;
      let baseUnread: string | null = null;
      try {
        base = await read(env.mergeBaseBranch);
        const g1 = goneVerdict(base);
        if (g1) return g1;
        if (base.outcome === "available" && "workspace" in base && !base.workspace.mergeBase) base = await read(base.workspace.branch.defaultBranch);
        const g2 = goneVerdict(base);
        if (g2) return g2;
        const baseName = baseBranchOf(base);
        if (baseName) remotes = [...new Set([...remotes, ...(await listed(baseName))])];
        // Against origin's base, never a stale local one; no fetch, which would write refs in a checkout other agents share.
        const upstream = remoteBase(base, remotes);
        if (upstream) base = await read(upstream);
        const g3 = goneVerdict(base);
        if (g3) return g3;
        // bb answers a timed-out base walk as an unavailable read, not a throw
        if (base.outcome !== "available") throw new Error(unavailable(base));
      } catch (e) {
        baseUnread = errText(e);
        base = await read();
      }
      const g4 = goneVerdict(base);
      if (g4) return g4;
      const branch = base.outcome === "available" && "workspace" in base && base.workspace.checkout.kind === "branch" ? (base.workspace.checkout.branchName ?? null) : null;
      if (branch) remotes = [...new Set([...remotes, ...(await listed(branch))])];
      const remote = remoteBranchFor(branch, remotes);
      const pushed = remote ? await read(remote) : null;
      const baseVerdict = worktreeVerdict(base, remotes, pushed, baseUnread);
      if (!baseVerdict.clean) return baseVerdict;
      if (opts?.discardIgnored) return { ...baseVerdict, why: `${baseVerdict.why} (ignored files discarded)` };
      let ignoredWork: string[] | null = null;
      let ignoredUnread: string | null = null;
      if (!localHost || !env.hostId) ignoredUnread = "couldn't determine local host";
      else if (env.hostId !== localHost) ignoredUnread = "remote worktree ignored files cannot be checked";
      else if (!env.path) ignoredUnread = "worktree path is unknown";
      else {
        try {
          ignoredWork = await listIgnoredWork(env.path);
        } catch (e) {
          ignoredUnread = errText(e);
        }
      }
      return worktreeVerdict(base, remotes, pushed, baseUnread, ignoredWork, ignoredUnread);
    } catch (e) {
      return { clean: false, kind: "unread", why: `its git status couldn't be read (${errText(e)})` };
    }
  }

  /** A failed copy throws: the archive waits rather than lose the notes. */
  function keepFiles(threadId: string, worktree: string | null): string {
    if (!worktree || !existsSync(worktree)) return "";
    const root = realpathSync(worktree);
    const notes = readdirSync(root, { withFileTypes: true }).filter((d) => d.isFile() && EXEMPT_NOTE.test(d.name)).map((d) => d.name);
    const into = engine.deliverableForThread(threadId, root);
    const dir = join(stateDir(), "threads", threadId);
    for (const n of notes) {
      if (into && engine.keepInDeliverable(into.id, join(root, n)).stored === "copied") continue;
      mkdirSync(dir, { recursive: true });
      cpSync(join(root, n), join(dir, n));
    }
    let moved = 0;
    for (const o of into ? engine.threadOutputs(threadId, root) : engine.outputsUnder(root)) {
      if (!existsSync(o.path!)) continue;
      const inWorktree = o.path!.startsWith(root + sep);
      if (into) {
        const k = engine.keepInDeliverable(into.id, o.path!);
        if (k.stored === "copied") {
          if (inWorktree) engine.repointOutput(o.id, k.path);
          moved++;
          continue;
        }
      }
      if (!inWorktree) continue;
      const to = join(dir, "outputs", relative(root, o.path!));
      mkdirSync(dirname(to), { recursive: true });
      cpSync(o.path!, to, { recursive: true });
      engine.repointOutput(o.id, to);
      moved++;
    }
    const what = [...notes, ...(moved ? [`${moved} output(s)`] : [])];
    return what.length ? ` Kept ${what.join(", ")} in ${into ? `${into.id}'s folder ${into.folder}` : dir}.` : "";
  }

  async function archiveThreads(ids: string[], project: string | null): Promise<{ archived: string[]; failed: string[] }> {
    const archived: string[] = [];
    const failed: string[] = [];
    for (const id of ids) {
      const t = (await bb.sdk.threads.get({ threadId: id }).catch(() => null)) as (ThreadInfo & { archivedAt?: number | null }) | null;
      if (!t || t.archivedAt) continue;
      try {
        let envMissing = false;
        const env = t.environmentId
          ? ((await bb.sdk.environments.get({ environmentId: t.environmentId }).catch((e: unknown) => {
              if (isEnvironmentGoneError(e)) {
                envMissing = true;
                return null;
              }
              throw e;
            })) as unknown as { path?: string | null } | null)
          : null;
        const kept = envMissing ? "" : keepFiles(id, env?.path ?? null);
        const r = await bb.sdk.threads.archive({ threadId: id });
        const body = envMissing
          ? `bb archived: ${r.archivedThreadIds.join(", ")}. The branch stays; kept nothing: bb has no record of its environment.`
          : `bb archived: ${r.archivedThreadIds.join(", ")}. The branch stays.${kept}`;
        engine.boardAdd("archived", "orchestrator", project, `Archived ${id}`, body, id);
        archived.push(id);
      } catch (e) {
        failed.push(`${id} (${errText(e)})`);
      }
    }
    if (failed.length) engine.boardAdd("notice", "orchestrator", project, `${failed.length} thread(s) not archived in bb`, `Archive them by hand: ${failed.join(", ")}`, null);
    return { archived, failed };
  }

  // An object, or the JSON string older-schema agents send; parsed again in execute so both reach the engine alike.
  const HANDED_OFF = z.preprocess(fromJson, z.object({ pr: z.string().min(1).max(500).describe("The open PR's https link"), owner: z.string().min(1).max(40).describe("Who has the PR now"), note: z.string().max(200).optional() }));
  const RESOLVE_UPDATE = "Post an update with orch_status (update: working_on 1-3 bullets, at, needs): it is the Lead status card on your project. Plain words about the task and what is done; no SHAs, run ids or tool names.";
  bb.agents.registerTool({
    name: "orch_resolve",
    description: `Lead only: resolve one of your finished threads: retires its role and archives it (with the thread it took over from, if any). Needs a clean worktree: nothing uncommitted or ignored work files (untracked handoff-*.md and report.md at its root don't count; archiving keeps a copy of them and of outputs in the worktree), and its branch in its base branch or pushed; a dirty one is refused with the reason. Pass discard_ignored=true only after reading an ignored-file refusal's path list to skip the ignored-file check (uncommitted and unpushed checks still apply). And its PR merged, its branch merged into its base branch (a local merge counts), its PR closed without merging once it has reported, or ${O.name} has read the thread since its last orch_report, or pass handed_off {pr, owner} when its open PR now belongs to someone else (the project page lists it under Handed off). For an ACP thread, pass report= with its final result from bb thread tell. This records its report and can resolve it if it has no PR, its PR is merged or closed, or you pass handed_off. A thread bb already archived is resolved on its own. A thread bb has no record of (its start failed) that never reported is resolved once its role is 15 minutes old, and its plan slot is freed.`,
    presentation: { label: { pending: "Resolving a thread", completed: "Resolved a thread" } },
    parameters: z.object({
      to: z.string().describe("thread:<project>:<n>"),
      report: z.string().min(1).max(2000).optional().describe("ACP only: the thread's final result from bb thread tell"),
      handed_off: HANDED_OFF.optional().describe("Resolve while its PR is still open because someone else owns it now: {pr, owner, note?}"),
      discard_ignored: z.boolean().optional().describe("Skip the ignored-file check after reading the refusal's path list (uncommitted and unpushed checks still apply)"),
    }),
    execute: async (p, { threadId }) => {
      try {
        const a = caller(threadId);
        const pending = engine.pendingIntentFor(p.to);
        if (pending) {
          if (a.role !== "lead" || !p.to.startsWith(`thread:${a.project}:`)) throw new EngineError("forbidden", "resolve only your own threads");
          if (p.report !== undefined) throw new EngineError("bad_state", `${p.to}'s start is still pending. Give report= once bb has the thread`);
          if (await keyedCore) throw new EngineError("bad_state", `${p.to}'s start is still pending; it settles on its own and you get a message when it does`);
          return ok(engine.resolveHeldIntent(a, pending));
        }
        const t = engine.agentByAddress(p.to);
        const goneFromBb = (id: string) => threadInfo(id).then(() => false, (e: unknown) => {
          if (isThreadGone(e)) return true;
          throw e;
        });
        if (!t) {
          const m = engine.missingHolder(p.to);
          if (m && (await goneFromBb(m.threadId))) {
            if (p.report !== undefined) throw new EngineError("bad_state", `bb has no thread for ${p.to} to record report=`);
            return ok(`${engine.resolveGone(a, m)} ${RESOLVE_UPDATE}`);
          }
          return ok(engine.resolve(a, p.to, { holder: null, prMerged: false, lastReadAt: null }));
        }
        if (t.role !== "thread" || t.project !== a.project) throw new EngineError("forbidden", "resolve only your own threads");
        const th = await threadInfo(t.threadId).catch((e: unknown) => {
          if (isThreadGone(e)) return null;
          throw e;
        });
        if (!th) {
          if (p.report !== undefined) throw new EngineError("bad_state", `bb has no thread for ${p.to} to record report=`);
          return ok(`${engine.resolveGone(a, t)} ${RESOLVE_UPDATE}`);
        }
        if (p.report !== undefined && !(th.providerId === undefined ? acpThreads.has(t.threadId) : isAcpProvider(th.providerId))) {
          throw new EngineError("invalid", "report= is only for ACP threads; the thread must call orch_report");
        }
        const reading = th.environmentId ? (await prFetch([th.environmentId]))[th.environmentId] : undefined;
        if (th.environmentId && reading) engine.prSeen(t, th.environmentId, reading);
        const readState = reading?.outcome === "available" ? reading.pullRequest.state : reading?.outcome;
        const before: string[] = [];
        for (const id of engine.predecessors(t.threadId)) {
          const pt = await threadInfo(id).catch(() => null);
          if (pt && pt.environmentId === th.environmentId) before.push(id);
        }
        const worktree = await worktreeOf(th.environmentId, (th as { archivedAt?: number | null }).archivedAt ?? null, { discardIgnored: p.discard_ignored === true });
        const cachedState = engine.prFor(th.environmentId)?.state;
        const out = engine.resolve(a, p.to, {
          holder: t.threadId,
          prMerged: readState === "merged" || cachedState === "merged",
          prClosed: readState === "closed" || cachedState === "closed",
          prState: readState ?? cachedState ?? (th.environmentId ? "unavailable" : "absent"),
          lastReadAt: th.lastReadAt,
          worktree,
          handedOff: p.handed_off === undefined ? null : HANDED_OFF.parse(p.handed_off),
          report: p.report,
        });
        // Predecessors first: they share the worktree, so it goes only with the last of them.
        const { archived, failed } = await archiveThreads([...before, t.threadId], a.project);
        void flush();
        const said = [archived.length ? `Archived ${archived.join(", ")}.` : "", failed.length ? `Not archived: ${failed.join(", ")}.` : ""].filter(Boolean);
        const tell = p.handed_off ? " Add it to your PROJECT.md 'Open PRs handed off' list if you keep one." : "";
        return ok(`${out} ${said.join(" ") || "bb had already archived it."}${tell} ${RESOLVE_UPDATE}`);
      } catch (e) {
        return fail(errText(e));
      }
    },
  });

  bb.agents.registerTool({
    name: "orch_handoff",
    description: "Lead only: hand one of your threads to a new thread on another provider or agent profile (see orch_profiles), in the same worktree and branch. The thread must first write its handoff file (handoff-<UTC date>.md: PR, what's done and verified, how to test, risks, comments, next step). The successor keeps the address and its mail; the old thread is stopped and hidden. Resolving the successor later archives both.",
    presentation: { label: { pending: "Handing a thread over", completed: "Handed a thread over" } },
    parameters: z.object({
      to: z.string().describe("thread:<project>:<n>"),
      file: z.string().min(1).max(500).describe("The handoff file, relative to the thread's worktree or absolute inside it"),
      provider: z.string().min(1).max(100).optional().describe("Provider id; give this or profile"),
      profile: z.string().min(1).max(40).optional().describe("Agent profile name; give this or provider"),
      model: z.string().max(80).optional(),
      reasoning: z.enum(THREAD_REASONING).optional(),
    }),
    execute: async (p, { threadId }) => {
      try {
        if (!p.provider && !p.profile) throw new EngineError("invalid", "give provider or profile");
        const a = caller(threadId);
        const t = engine.agentByAddress(p.to);
        if (a.role !== "lead" || !t || t.role !== "thread" || t.project !== a.project) throw new EngineError("forbidden", "hand over only your own threads");
        if (engine.project(a.project!)?.heldAt) throw new EngineError("bad_state", `${a.project} is on hold`);
        const th = await threadInfo(t.threadId);
        if (!th.environmentId) throw new EngineError("bad_state", `${p.to} has no environment`);
        const env = (await bb.sdk.environments.get({ environmentId: th.environmentId })) as unknown as { path?: string | null };
        if (!env.path) throw new EngineError("bad_state", `${p.to}'s environment has no folder on this machine`);
        const root = realpathSync(env.path);
        const file = handoffFile(root, p.file);
        const { profile } = resolveSpawnProfile({ profile: p.profile });
        const toProvider = p.provider ?? profile!.provider;
        const selection = await selectThread({ environmentId: th.environmentId }, { provider: p.provider, model: p.model, reasoning: p.reasoning }, false, undefined, profile);
        const task = engine.scopingTaskOfThread(t.threadId);
        const takeover = `You take over ${p.to} (from thread ${t.threadId}) in this worktree. Read ${file} first: it says what is done, how to test, and what to do next. You are ${p.to} in ${ownerWords(cfg.ownerName).name}'s orchestrator; your lead is lead:${a.project}.`;
        // Spawned without a parent so the auto-register for a lead's new child doesn't take it; the parent is set below.
        const body = {
          projectId: th.projectId,
          environment: { type: "reuse", environmentId: th.environmentId },
          prompt: withAcpLeadLine(task ? `${takeover}\n\n${scopingThreadStart(a.project!, task, ownerWords(cfg.ownerName).Name, a.address)}\n` : takeover, (selection as { providerId?: string }).providerId ?? toProvider, a.threadId),
          title: `${th.title ?? p.to} (${toProvider})`,
          ...selection,
          pluginMetadata: { role: "thread", project: a.project, successorOf: t.threadId },
        } as SpawnArgs;
        const note = `${toProvider}${p.model ?? profile?.model ? ` ${p.model ?? profile?.model}` : ""}${profile ? ` (profile ${profile.name})` : ""}; ${file}`;
        const providers = { from: (th as { providerId?: string }).providerId ?? null, to: toProvider };
        if (await keyedCore) {
          const it = engine.intentBegin({ key: intentKey(p.to), kind: "handoff", body, address: p.to, slot: null, lead: a.address, context: { from: t.threadId, note, providers, leadThreadId: a.threadId, provider: toProvider } });
          return ok((await intentReply(await intents.run(it.key, true), p.to)).text);
        }
        const n = await plainSpawn(body);
        noteProvider({ id: n.id, providerId: (selection as { providerId?: string }).providerId ?? toProvider });
        let succ: Agent;
        try {
          succ = engine.takeOver(t.threadId, n.id, note, providers);
        } catch (e) {
          await bb.sdk.threads.stop({ threadId: n.id }).catch((x: unknown) => bb.log.warn(`handoff: stop orphan ${n.id}: ${errText(x)}`));
          throw new Error(`${errText(e)} (the new thread ${n.id} was stopped; ${p.to} is unchanged)`);
        }
        seedFreshCompactCursor(n.id);
        await bb.sdk.threads.update({ threadId: n.id, parentThreadId: a.threadId, parentNotifications: "stuck" } as Parameters<typeof bb.sdk.threads.update>[0]);
        await bb.sdk.threads.updatePluginMetadata({ threadId: n.id, set: { address: succ.address, role: succ.role } });
        await bb.sdk.threads.stop({ threadId: t.threadId }).catch((e: unknown) => bb.log.warn(`handoff: stop ${t.threadId}: ${errText(e)}`));
        // Hidden at once, not archived: it shares the successor's worktree, and resolving the successor archives both.
        const hidden = await bb.sdk.threads
          .update({ threadId: t.threadId, visibility: "hidden" } as Parameters<typeof bb.sdk.threads.update>[0])
          .then(() => true)
          .catch((e: unknown) => (bb.log.warn(`handoff: hide ${t.threadId}: ${errText(e)}`), false));
        void flush();
        return ok(`${p.to} is now ${n.id} on ${toProvider}; ${t.threadId} is stopped${hidden ? " and hidden" : " (not hidden: see the log)"}. Resolving ${p.to} archives both.`);
      } catch (e) {
        return fail(errText(e));
      }
    },
  });

  // A push that reached a phone pauses it across reloads, so a reload can't buy another phone notification.
  const PUSH_PAUSED = "pushPaused";
  let pushBlocked = false;
  try {
    pushBlocked = (await bb.storage.kv.get<boolean>(PUSH_PAUSED)) === true;
  } catch (e) {
    bb.log.warn(`push: read the pause: ${errText(e)}`);
  }
  const pausePush = (title: string, body: string, ref: string | null, keep: boolean) => {
    pushBlocked = true;
    if (keep) void Promise.resolve().then(() => bb.storage.kv.set(PUSH_PAUSED, true)).catch((e: unknown) => bb.log.warn(`push: keep the pause: ${errText(e)}`));
    engine.boardAdd("notice", "orchestrator", null, title, body, ref);
  };
  async function resumePush(): Promise<void> {
    if (!pushBlocked) return;
    pushBlocked = false;
    await Promise.resolve().then(() => bb.storage.kv.delete(PUSH_PAUSED)).catch(logUnlessDisposed("push: lift the pause"));
    if (disposed) return;
    engine.boardAdd("notice", "orchestrator", null, "Needs-you push resumed", "pushNeedsYou was switched back on. It pauses again if mobile push is on.", null);
  }
  /** A thread bb no longer has is refused before anything is sent, so that one goes again without it. */
  async function sendPush(input: { title: string; body: string }, threadId: string | null): Promise<{ channels: string[] }> {
    const send = (withThread: boolean) =>
      bb.sdk.plugins.callRpc({
        pluginId: "push-notifications",
        method: "notifications.send",
        input: withThread && threadId ? { ...input, threadId } : input,
        outputSchema: z.object({ channels: z.array(z.string()) }).passthrough(),
      }) as Promise<{ channels: string[] }>;
    if (!threadId) return send(false);
    try {
      return await send(true);
    } catch (e) {
      if (!/thread_not_found|Thread not found/i.test(errText(e))) throw e;
      return send(false);
    }
  }
  async function pushCard(d: Decision): Promise<void> {
    if (!cfg.pushNeedsYou || pushBlocked) return bb.log.info(`push ${d.id}: off (${pushBlocked ? "paused" : "setting"})`);
    try {
      const ps = (await bb.sdk.plugins.getSettings({ pluginId: "push-notifications" })) as unknown as { values?: { mobileEnabled?: boolean } };
      if (disposed) return;
      if (ps.values?.mobileEnabled !== false) {
        pausePush("Needs-you push is paused: mobile push is on", "The orchestrator never sends a phone notification. Turn mobile push off, then switch pushNeedsYou off and on again (or reload the plugin).", null, false);
        return;
      }
      bb.log.info(`push ${d.id}: sending (mobile push is off)`);
      const res = await sendPush(
        { title: `Needs you: ${d.ask?.title ?? d.request.title}`, body: `${d.project ? `${d.project} · ` : ""}${d.ask?.question ?? d.request.question}`.slice(0, 180) },
        engine.agentByAddress(d.request.by.address)?.threadId ?? d.request.by.thread ?? null,
      );
      if (disposed) return;
      bb.log.info(`push ${d.id}: reached ${JSON.stringify(res.channels)}`);
      if (res.channels.includes("mobile")) pausePush("Needs-you push reached a phone; paused", "Mobile push must be off. Paused (also across reloads) until pushNeedsYou is switched off and on again.", d.id, true);
    } catch (e) {
      logUnlessDisposed(`push ${d.id}`)(e);
    }
  }

  async function pushDelivered(d: Deliverable): Promise<void> {
    if (!cfg.pushNeedsYou || pushBlocked) return bb.log.info(`push ${d.id}: off (${pushBlocked ? "paused" : "setting"})`);
    try {
      const ps = (await bb.sdk.plugins.getSettings({ pluginId: "push-notifications" })) as unknown as { values?: { mobileEnabled?: boolean } };
      if (disposed) return;
      if (ps.values?.mobileEnabled !== false) {
        pushBlocked = true;
        engine.boardAdd("notice", "orchestrator", null, "Needs-you push is paused: mobile push is on", "The orchestrator never sends a phone notification. Turn mobile push off (or pushNeedsYou off) and reload the plugin.", null);
        return;
      }
      const res = await sendPush(
        { title: `Delivered: ${d.title}`, body: `${d.project ? `${d.project} · ` : ""}${d.rev > 1 ? `rev ${d.rev} · ` : ""}${d.summary}`.slice(0, 180) },
        engine.agentByAddress(d.lead)?.threadId ?? null,
      );
      if (disposed) return;
      bb.log.info(`push ${d.id}: reached ${JSON.stringify(res.channels)}`);
      if (res.channels.includes("mobile")) {
        pushBlocked = true;
        engine.boardAdd("notice", "orchestrator", null, "Needs-you push reached a phone; paused", "Mobile push must be off. Paused until the plugin reloads.", d.id);
      }
    } catch (e) {
      logUnlessDisposed(`push ${d.id}`)(e);
    }
  }

  async function deliverPlace(lead: Agent): Promise<DeliverPlace> {
    const envOf = async (a: Agent) => {
      const envId = a.environmentId ?? (await threadInfo(a.threadId).catch(() => null))?.environmentId ?? null;
      if (!envId) return null;
      const env = (await bb.sdk.environments.get({ environmentId: envId }).catch(() => null)) as unknown as { path?: string | null; hostId?: string | null } | null;
      return env?.path ? { path: env.path, hostId: env.hostId ?? null } : null;
    };
    const own = await envOf(lead);
    const threads = engine.agents().filter((t) => t.role === "thread" && t.project === lead.project);
    const theirs = await Promise.all(threads.map(envOf));
    const roots = [own, ...theirs].filter((r): r is { path: string; hostId: string | null } => r !== null);
    for (const path of sharedRoots()) roots.push({ path, hostId: own?.hostId ?? null });
    return { roots };
  }

  async function pinPlace(slug: string): Promise<OutputPlace> {
    const lead = engine.agentByAddress(`lead:${slug}`);
    if (!lead) return { roots: sharedRoots(), hostId: null };
    const { roots } = await deliverPlace(lead);
    return { roots: roots.map((r) => r.path), hostId: roots.find((r) => r.hostId)?.hostId ?? null, hosts: roots };
  }

  // An object, or the JSON string older-schema agents send; parsed again in execute, where the host may pass it raw.
  const DELIVER_BOARD = z.preprocess(fromJson, z.object({ id: z.string().trim().min(1).max(500), record: z.string().trim().max(40).optional(), flag: z.string().trim().max(160).optional() }).strict());
  const boardIn = (a: Agent, raw: unknown): { id: string; record?: string; flag?: string } | null => {
    if (raw === undefined || raw === null || raw === "") return null;
    const parsed = DELIVER_BOARD.safeParse(raw);
    if (!parsed.success) throw new EngineError("invalid", `board: ${parsed.error.issues.map((i) => `${i.path.join(".") || "board"}: ${i.message}`).join("; ")}`);
    const b = multiplayer.store.resolve(parsed.data.id);
    if (!b) throw new EngineError("not_found", `no board ${JSON.stringify(parsed.data.id)}: ${ownerWords(cfg.ownerName).name} adds boards on the Multiplayer tab`);
    const record = parsed.data.record || undefined;
    if (record) {
      const r = multiplayer.store.record(record);
      if (!r || r.lead !== a.address) throw new EngineError("not_found", `${record} is not one of your review records`);
      if (r.board !== b.id) throw new EngineError("invalid", `${record} is on another board`);
    }
    const flag = parsed.data.flag ? oneLine(parsed.data.flag, 160, "board.flag") : undefined;
    return { id: b.id, ...(record ? { record } : {}), ...(flag ? { flag } : {}) };
  };

  bb.agents.registerTool({
    name: "orch_deliver",
    description:
      `Lead only: hand ${O.name} a finished deliverable with proof; this and orch_ask are the only ways to reach ${O.name}. At least one proof item: ` +
      "image, video or text (a file path), doc (a path or URL), pr or link (a URL). A file must be inside your worktree, one of your threads' worktrees, " +
      `${sharedRoots().join(" or ")}; text at most 256 KB; images png/jpg/gif/webp/avif, videos mp4/webm/mov. ` +
      `The summary, points and blocks together show at most ${DELIVER_BUDGET} characters. ` +
      `${O.Name} approves it (maybe with a next action: deliverable.next, do it and ack with a note) or requests changes; on deliverable.changes, fix it and call this again with revises=<id>. When a new deliverable makes one of yours still in review out of date, deliver it with revises=<that id>; if it's a different topic that still makes the old one moot, withdraw the old one (orch_deliver_withdraw).`,
    presentation: { label: { pending: `Delivering to ${O.name}`, completed: `Delivered to ${O.name}` } },
    parameters: z.object({
      title: z.string().min(1).max(120),
      summary: z
        .string()
        .min(1)
        .max(900)
        .describe("One line of context, at most 160 characters: what this is. It sits above the visuals; the points say what was decided and found"),
      points: deliverPoints.describe(
        "2-6 points, drawn first after the visuals: each decision or finding as one plain line (headline) with a short why. No file:line, SHAs, logs or tool names; those go in proof. With points, the summary is one line (160), captions 80, and decisions blocks 70 + a 110 why",
      ),
      proof: z
        .array(
          z.object({
            kind: z.enum(PROOF_KINDS),
            caption: z.string().min(1).max(200).describe("One short line, at most 80 characters: what this proves"),
            path: z.string().min(1).max(4000).optional().describe("Absolute path of the file (image, video, text, doc)"),
            url: z.string().min(1).max(4000).optional().describe("http(s) URL (pr, link, doc)"),
          }),
        )
        .min(1)
        .max(20),
      revises: z.string().optional().describe(`The id of your deliverable ${O.name} sent back with changes, or one still in review that this one replaces (same id, rev + 1)`),
      scope_task: SCOPE_TASK.optional().describe(`An open scoping task's id or name: ${O.name} reviews it on the project's card in Projects under that task (opened in the right sidebar), not on Deliverables; the CoS gets a read-only copy. A revision stays in its task while the task is open`),
      task: z.string().max(80).optional().describe("The work-board task it delivers: its id (t-…, from orch_status) or an open step's title. A revision keeps the last one"),
      board: DELIVER_BOARD.optional().describe(
        `A review a Multiplayer board triggered: {id: the board (mb-…, its channel id or link), record: your review record (rr-…), flag: one line when it needs ${O.name} (couldn't verify, interview pending)}. ${O.Name} reviews it on that board, never on Deliverables; a flag also files a Needs you card. A revision keeps its board`,
      ),
      blocks: deliverBlocks.describe(
        `Typed parts drawn as visuals, under the screenshots: verdicts (a PR review: one tile per PR with a short verdict), decisions (what was decided, proposed or needs ${O.name}, each with a one-line why), ` +
          "diagram (2-14 boxes and arrows, each marked added/changed/removed/same: what a PR changes, or where a bug sits), " +
          "rca (symptom, root cause, fix), changes (what still has to change: must/should/nit, with where), checks (what was proven and how), " +
          "facts (figures, before/after), steps, pr, list, command. Use them instead of prose.",
      ),
    }),
    execute: async (p, { threadId }) => {
      try {
        const a = caller(threadId);
        if (a.role !== "lead") throw new EngineError("forbidden", `only a lead delivers to ${ownerWords(cfg.ownerName).name}`);
        const tooLong = lessTextRefusal(p) ?? deliverBudgetRefusal(p);
        if (tooLong) throw new EngineError("invalid", tooLong);
        const board = boardIn(a, p.board);
        const place = p.proof.some((x) => x.path) ? await deliverPlace(a) : { roots: [] };
        const d = engine.deliver(a, { title: p.title, summary: p.summary, points: p.points, proof: p.proof as ProofInput[], revises: p.revises ?? null, blocks: p.blocks, scopeTask: p.scope_task ?? null, board, task: p.task ?? null }, place);
        if (d.board?.record) multiplayer.store.linkDeliverable(d.board.record, a.address, d.id);
        if (d.board) multiplayer.changed();
        void flush();
        if (d.board) return ok(`Delivered ${d.id} rev ${d.rev}: on its board's review view on the Multiplayer tab, not Deliverables${d.board.card ? `; the flag filed Needs you card ${d.board.card}` : ""}. The approval or requested changes come as a message.`);
        return ok(`Delivered ${d.id} rev ${d.rev}: in ${ownerWords(cfg.ownerName).name}'s review${d.scope ? ` on the project's card in Projects (${scopeWhere(d.project, d.scope_task)}; the CoS gets a read-only copy)` : ""}. The approval or requested changes come as a message.`);
      } catch (e) {
        return fail(errText(e));
      }
    },
  });

  bb.agents.registerTool({
    name: "orch_deliver_withdraw",
    description: "Lead only: take back one of your deliverables that is in review or sent back (never an approved one).",
    presentation: { label: { pending: "Withdrawing a deliverable", completed: "Withdrew a deliverable" } },
    parameters: z.object({ id: z.string(), reason: z.string().max(2000).optional() }),
    execute: (p, { threadId }) => run(threadId, (a) => `Withdrew ${engine.withdrawDeliverable(a, p.id, p.reason ?? null).id}.`),
  });

  bb.agents.registerTool({
    name: "orch_review_record",
    description:
      `Lead only: the review record behind a review request on one of ${O.name}'s Multiplayer boards, drawn on that board's Now, Timeline and review views. ` +
      "File one per request (no id: give board, wake, request and prs) and update it by id at each step: the thread, each GitHub review URL, the Slack reply's link, the deliverable, and state (reviewing, replying, waits, done). " +
      "Each step's time is recorded when it first appears. Store ids and links only, never Slack text. Returns the record's id.",
    presentation: { label: { pending: "Recording a review", completed: "Recorded a review" } },
    parameters: recordParams,
    execute: (p, { threadId }) =>
      run(threadId, (a) => {
        if (a.role !== "lead") throw new EngineError("forbidden", "only a lead files review records");
        const parsed = recordParams.safeParse(p);
        if (!parsed.success) throw new EngineError("invalid", parsed.error.issues.map((i) => `${i.path.join(".") || "record"}: ${i.message}`).join("; "));
        const { record: r, created } = guard(() => multiplayer.file({ address: a.address, project: a.project }, parsed.data));
        return `${created ? "Filed" : "Updated"} ${r.id} on board ${r.board}: ${r.state}, ${r.prs.length} PR(s), ${r.reviews.length} review(s)${r.deliverable ? `, deliverable ${r.deliverable}` : ""}.`;
      }),
  });

  const ownerActionHost = async (a: Agent, requests: { action?: z.infer<typeof ownerActionParams>["action"] }[]) => {
    if (!requests.some(({ action }) => (action?.kind === "command" || action?.kind === "interactive") && !action.host)) return null;
    const thread = await threadInfo(a.threadId).catch(() => null);
    if (!thread?.environmentId) return null;
    const env = await bb.sdk.environments.get({ environmentId: thread.environmentId }).catch(() => null);
    return env?.hostId ?? null;
  };

  bb.agents.registerTool({
    name: "orch_owner_action",
    description: "File only steps that require a human on Needs You. Provide human_only on every new request. Leads, the CoS and the Steward can request a command, an interactive command and steps, a link, a Secrets request name, a bb destination and step, or manual work with a one-line reason. Worker threads ask their lead with orch_ask to file requests. Use bb secret request for any value the owner must paste back. Reuse the key on retry or send revised request fields to update. Confirm a request that is still needed, or withdraw with a reason. List before updating. Accept records an explicit owner commitment. Take over only with existing authority, and say why. If the owner already accepted, coordinate the handoff before starting. Return a blocked action with the specific next step. Complete only with verified evidence or explicit confirmation.",
    parameters: ownerActionParams,
    execute: async (raw, { threadId }) => {
      try {
        const a = caller(threadId);
        const p = ownerActionParams.parse(raw);
        const host = p.op === "request" && a.role !== "thread" ? await ownerActionHost(a, [p]) : null;
        const result = agentOwnerAction(db, a, p, host);
        if (p.op !== "list") changed(["owner_actions"]);
        void flush();
        return ok(JSON.stringify(result));
      } catch (e) {
        return fail(errText(e));
      }
    },
  });

  bb.agents.registerTool({
    name: "orch_status",
    description:
      `Lead only: publish where your project is, drawn as the step bar on its page and a line on Projects. Call it when you start, at each step change and whenever what you wait on changes; after 2 h without one it shows as stale. ` +
      `A field you leave out keeps its last value; null or [] clears it. Set steps[].stage = "planning" while planning a step. waiting_on.kind owner means ${O.name}. ` +
      `update (working_on: 1-3 bullets, at, needs) is the Lead status card on your project: include it when a thread finishes and at each milestone; it replaces the last one.`,
    presentation: { label: { pending: "Publishing status", completed: "Published status" } },
    parameters: statusParams,
    execute: async (p, { threadId }) => {
      try {
        const a = caller(threadId);
        const parsed = statusParams.safeParse(p);
        if (!parsed.success) throw new EngineError("invalid", parsed.error.issues.map((i) => `${i.path.join(".") || "status"}: ${i.message}`).join("; "));
        const host = a.role === "lead" && parsed.data.owner_actions?.length ? await ownerActionHost(a, parsed.data.owner_actions) : null;
        const s = engine.publishStatus(a, parsed.data, host);
        const ignored = ignoredTopLevelUpdate(parsed.data);
        const note = ignored.length ? ` Ignored top-level ${ignored.join(", ")}: update was given and wins; put them inside update.` : "";
        const ids = s.steps.length ? ` Task ids: ${s.steps.map((x) => `${x.id} ${JSON.stringify(x.title)}`).join("; ")}. Send each step back with its id (steps[].id), also when you reword it.` : "";
        const ob = engine.ownerBlockerCards(a).map((d) => `${d.id} for ${d.orchestrator.owner_blocker!.task} (${d.state === "withdrawn" ? "moot" : d.state})`);
        const owner = ob.length ? ` Owner blocker cards: ${ob.join("; ")}; each closes when you clear its blocker. One no longer asked files no new card while its blocker stands: clear it first to ask again.` : "";
        const reminder = s.update?.needs && !p.owner_actions?.length ? " If this needs an external action from the owner, record it in owner_actions or orch_owner_action so it appears on Needs You." : "";
        void flush();
        return ok(`Published: ${statusLine(s, ownerWords(cfg.ownerName).name) || s.goal}.${ids}${owner}${note}${reminder}`);
      } catch (e) {
        return fail(errText(e));
      }
    },
  });

  bb.agents.registerTool({
    name: "orch_output",
    description:
      `Record a finished artefact (a doc, video, image, report or link) for use as deliverable proof. It is listed on the Deliverables tab (inside the deliverable that uses it as proof, else under Files) and in Activity; it does not notify ${O.name}. ` +
      `A file is an absolute path inside your worktree, ${sharedRoots().join(" or ")}; ${O.name} opens it in bb's preview. A link is an http(s) URL. ` +
      `Lead only: pin: true also pins it to your project's Pinned strip (at most ${PINS_MAX}); \`bb orchestrator unpin <project> <path|url|pin id>\` unpins it.`,
    presentation: { label: { pending: "Recording an output", completed: "Recorded an output" } },
    parameters: z.object({
      title: z.string().min(1).max(200),
      kind: z.enum(OUTPUT_KINDS),
      path: z.string().min(1).max(4000).optional().describe("Absolute path of the file (give this or url)"),
      url: z.string().min(1).max(4000).optional().describe("An http(s) link (give this or path)"),
      note: z.string().max(2000).optional().describe(`One or two lines for ${O.name}: what it is, what to look at`),
      pin: z.boolean().optional().describe("Lead only: also pin it to your project's Pinned strip, under the message box"),
    }),
    execute: async (p, { threadId }) => {
      try {
        const a = caller(threadId);
        if (p.pin && (a.role !== "lead" || !a.project)) throw new EngineError("forbidden", "only a lead pins to its project");
        const roots = sharedRoots();
        let hostId: string | null = null;
        if (p.path) {
          const th = await threadInfo(a.threadId);
          if (th.environmentId) {
            const env = (await bb.sdk.environments.get({ environmentId: th.environmentId })) as unknown as { path?: string | null; hostId?: string | null };
            if (env.path) roots.unshift(env.path);
            hostId = env.hostId ?? null;
          }
          if (!hostId) throw new EngineError("bad_state", `your thread has no environment on a bb host, so ${ownerWords(cfg.ownerName).name} couldn't open the file`);
        }
        const { output, created } = engine.addOutput(a, { title: p.title, kind: p.kind, path: p.path ?? null, url: p.url ?? null, note: p.note ?? null }, { roots, hostId });
        const pinned = p.pin ? engine.pin(a.project!, output.path ?? output.url!, { title: p.title, by: a }, { roots, hostId: output.hostId ?? hostId }) : null;
        const pinNote = pinned ? (pinned.created ? ` Pinned as ${pinned.pin.id}.` : ` Already pinned as ${pinned.pin.id}.`) : "";
        return ok((created ? `Recorded ${output.id}: on ${ownerWords(cfg.ownerName).name}'s Deliverables tab (Files until a deliverable uses it as proof) and the Board.` : `Already recorded as ${output.id}.`) + pinNote);
      } catch (e) {
        return fail(errText(e));
      }
    },
  });

  bb.agents.registerTool({
    name: "orch_host",
    description: "Steward only: the host's CPU, memory, swap and disk now.",
    presentation: { label: { pending: "Reading the host", completed: "Read the host" } },
    parameters: z.object({}),
    execute: (_p, { threadId }) =>
      run(threadId, (a) => {
        if (a.role !== "steward") throw new EngineError("forbidden", "Steward only");
        return JSON.stringify(sample(cfg.diskPath, Date.now()));
      }),
  });

  const CLEANUPS: Record<string, string[]> = {
    "bb-plugin-prune": [process.env.BB_CLI || "bb", "plugin", "prune"],
    "npm-cache-verify": ["npm", "cache", "verify"],
    "uv-cache-prune": ["uv", "cache", "prune"],
    "yarn-cache-clean": ["yarn", "cache", "clean"],
  };
  bb.agents.registerTool({
    name: "orch_cleanup",
    description: `Steward only: run one allow-listed cleanup: ${Object.keys(CLEANUPS).join(", ")}. Anything else needs ${O.name} (orch_ask).`,
    presentation: { label: { pending: "Running a cleanup", completed: "Ran a cleanup" } },
    parameters: z.object({ action: z.enum(Object.keys(CLEANUPS) as [string, ...string[]]) }),
    execute: async (p, { threadId }) => {
      try {
        const a = caller(threadId);
        if (a.role !== "steward") throw new EngineError("forbidden", "Steward only");
        const [cmd, ...args] = CLEANUPS[p.action]!;
        const out = await new Promise<string>((resolve) =>
          execFile(cmd!, args, { timeout: 600_000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => resolve(`${err ? `exit ${String((err as { code?: unknown }).code ?? err.message)}\n` : ""}${stdout}${stderr}`.slice(-4000))),
        );
        engine.boardAdd("notice", a.address, null, `Steward ran ${p.action}`, out, null);
        return ok(out || "done");
      } catch (e) {
        return fail(errText(e));
      }
    },
  });

  // Listed only for threads of a memory project; the CoS and the Steward never get them.
  const memoryCaller = (threadId: string | undefined) => {
    const a = threadId ? engine.agentByThread(threadId) : null;
    if (a && (a.role === "cos" || a.role === "steward")) throw new EngineError("forbidden", "not for the CoS or the Steward");
    return a;
  };
  bb.agents.registerTool({
    name: TOOL_SEARCH,
    description:
      "Search the memory: the vault (project pages, decisions), each project's notes and, with transcripts, past Claude " +
      "sessions. Keyword search (ripgrep, BM25): seconds. Each hit is `path:line [project]` and a snippet; read one with memory_page. It stops after 45 s.",
    presentation: { label: { pending: "Searching memory", completed: "Searched memory" } },
    parameters: z.object({
      query: z.string().min(1).max(QUERY_MAX).describe("What to look for, in words"),
      project: z.string().regex(SLUG).optional().describe("Keep to one project: its slug"),
      transcripts: z.boolean().optional().describe("Also search past Claude sessions (slower)"),
      limit: z.number().int().min(1).max(LIMIT_MAX).optional().describe(`Hits per section (default ${LIMIT_DEFAULT})`),
    }),
    execute: async (p, { threadId }) => {
      try {
        memoryCaller(threadId);
        return toolResult(await memoryRun(searchArgv(p), 45_000));
      } catch (e) {
        return fail(errText(e));
      }
    },
  });
  bb.agents.registerTool({
    name: TOOL_PAGE,
    description: "Read a memory page: a project's vault page by its slug, or a memory_search hit by its `path:line`. Read-only.",
    presentation: { label: { pending: "Reading a memory page", completed: "Read a memory page" } },
    parameters: z.object({
      ref: z.string().min(1).max(REF_MAX).describe("A project slug, or a hit's path or path:line"),
      lines: z.number().int().min(1).max(LINES_MAX).optional().describe(`How many lines (default ${LINES_DEFAULT})`),
    }),
    execute: async (p, { threadId }) => {
      try {
        memoryCaller(threadId);
        return toolResult(await memoryRun(pageArgv(p), 60_000));
      } catch (e) {
        return fail(errText(e));
      }
    },
  });

  // Tools per role come from the store, the authority: thread metadata is only a mirror any agent could write.
  bb.agents.configure((context) => {
    const a = engine.agentByThread(context.thread.id);
    const seeded = (context.pluginMetadata as { role?: unknown }).role;
    const role = a?.role ?? (context.origin.pluginId === bb.pluginId && ROLES.includes(seeded as Role) ? (seeded as Role) : null);
    if (!role) {
      const mem = memorySetup({ role: null, project: null }, context.project.name, context.environment.path, memory, memoryProjectsNow, cfg.ownerName);
      if (mem.map) recordFolder(mem.map.folder, mem.map.project);
      return mem.tools.length ? { tools: mem.tools, skills: ["memory"], instructions: mem.instructions } : { tools: [], skills: [] };
    }
    const project = a?.project ?? ((context.pluginMetadata as { project?: unknown }).project as string | null | undefined) ?? null;
    const mem = memorySetup({ role, project }, context.project.name, context.environment.path, memory, memoryProjectsNow, cfg.ownerName);
    if (mem.map) recordFolder(mem.map.folder, mem.map.project);
    return {
      tools: [...TOOLS_BY_ROLE[role], ...mem.tools],
      skills: mem.tools.length ? ["orchestrator", "memory"] : ["orchestrator"],
      instructions: [
        roleBrief(ownerWords(cfg.ownerName))[role],
        role === "thread"
          ? "Use orch_ask to ask your lead to file each external action the owner must take. Include the exact command, interactive steps, link, bb destination and step, Secrets request name, or a one-line reason for manual work. You can list existing actions and update them with orch_owner_action when you have authority."
          : "Record each human-only step with orch_owner_action and its human_only category as soon as it comes up. Give the exact command, an interactive command with up to three steps, a link, a bb destination and step, or a Secrets request name. Use manual with a one-line reason if none applies.",
        "For any value the owner must paste back, including a sign-in code or token, open bb's Secrets form with bb secret request. Use a paste action with the request's name only. Keep values out of the orchestrator. Record explicit commitments and verified outcomes on the same item. Checklist updates grant no approval.",
        mem.instructions,
      ].filter(Boolean).join("\n\n"),
    };
  });

  bb.background.service("role-tools", {
    async start() {
      try {
        const kept = await bb.storage.kv.get<unknown>(ROLE_TOOLS_KEY);
        const { baseline, changes } = roleToolsChanges(kept, TOOLS_BY_ROLE);
        if (changes.length) {
          const told = engine.roleToolsChanged(changes);
          bb.log.info(`role tools: ${changes.map((c) => c.role).join(", ")} changed; told ${told.join(", ") || "no running agent"}`);
          void flush();
        }
        // after the notices: a crash in between replays the same keys, which tell nobody twice
        if (JSON.stringify(baseline) !== JSON.stringify(kept)) await bb.storage.kv.set(ROLE_TOOLS_KEY, baseline);
      } catch (e) {
        bb.log.warn(`role tools: ${errText(e)}`);
      }
    },
  });

  bb.agents.contributeInstructions(({ threadId }) => {
    const a = threadId ? engine.agentByThread(threadId) : null;
    if (!a) return null;
    if (!engine.settings.batchInbox) return `[orchestrator] Your current inbox (as of ${new Date().toISOString()}):\n${engine.inbox(a).text}`;
    const delivery = "Batch inbox: a debounced wake carries your unread mail and its cursor (hidden from the owner's transcript; any owner message stays visible). Handle it, then orch_ack(through=<cursor>). Keep your reply to a wake silent or to one short line (save full replies for the owner's own messages). Replies do not ack unread. INFO stays quiet unless needs_reply or due. Decision outcomes still use orch_ack(id,outcome). After compacting, call orch_inbox(recovery=true) to re-pull fresh state from the DB. ";
    return `[orchestrator] ${delivery}Your current recovery view (not a digest read; as of ${new Date().toISOString()}):\n${engine.inbox(a).text}`;
  });

  bb.events.on("thread.created", async ({ thread }) => {
    const parent = (thread as { parentThreadId?: string | null }).parentThreadId ?? null;
    if (!parent || engine.agentByThread(thread.id)) return;
    // On a keyed core our own creates are registered by their intent, under the role number it reserved.
    if ((thread as { originPluginId?: string | null }).originPluginId === bb.pluginId && (await keyedCore)) return;
    const lead = engine.agentByThread(parent);
    if (lead?.role !== "lead") return;
    try {
      const a = engine.register(thread.id, "thread", lead.project, parent);
      seedFreshCompactCursor(thread.id);
      engine.setEnvironment(thread.id, (thread as { environmentId?: string | null }).environmentId ?? null);
      await bb.sdk.threads.updatePluginMetadata({ threadId: thread.id, set: { address: a.address, role: a.role } });
      bb.log.info(`registered ${thread.id} as ${a.address}`);
    } catch (e) {
      bb.log.warn(`auto-register ${thread.id}: ${errText(e)}`);
    }
  });
  bb.events.on("thread.active", ({ thread }) => {
    reads.forget(thread.id);
    noteProvider(thread);
    engine.threadFound(thread.id, "active");
    if (!engine.agentByThread(thread.id)) return void stopStray(thread.id).catch(logUnlessDisposed("move: stray"));
    engine.setStatus(thread.id, "active");
    void flush();
  });
  const bbParent = (t: unknown) => (t as { parentThreadId?: string | null }).parentThreadId ?? null;
  const bbNotify = (t: unknown) => (t as { parentNotifications?: string }).parentNotifications;
  bb.events.on("experimental_thread.events", ({ thread, sequence }) => {
    const a = engine.agentByThread(thread.id);
    if (!a || a.status === "stopped" || a.status === "archived") return;
    const dbCur = engine.compactCursor(thread.id);
    const knownSeq = Math.max(dbCur ?? 0, compactLiveScanned.get(thread.id) ?? 0);
    if (dbCur !== null && sequence <= knownSeq) return;
    if (compactBusy.has(thread.id) || compactInFlight.has(thread.id)) {
      void checkCompacted(thread.id, { hintSeq: sequence, reason: "experimental_thread.events" });
      return;
    }
    const elapsed = Date.now() - (compactLastLiveAt.get(thread.id) ?? 0);
    if (elapsed >= COMPACT_LIVE_THROTTLE_MS) {
      compactLastLiveAt.set(thread.id, Date.now());
      void checkCompacted(thread.id, { hintSeq: sequence, reason: "experimental_thread.events" });
      return;
    }
    compactThrottleHints.set(thread.id, Math.max(compactThrottleHints.get(thread.id) ?? 0, sequence));
    if (!compactThrottleTimers.has(thread.id)) {
      const t = setTimeout(() => {
        compactThrottleTimers.delete(thread.id);
        const seq = compactThrottleHints.get(thread.id);
        compactThrottleHints.delete(thread.id);
        if (disposed || seq === undefined) return;
        compactLastLiveAt.set(thread.id, Date.now());
        void checkCompacted(thread.id, { hintSeq: seq, reason: "experimental_thread.events" });
      }, Math.max(10, COMPACT_LIVE_THROTTLE_MS - elapsed));
      t.unref?.();
      compactThrottleTimers.set(thread.id, t);
    }
  });
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    reads.forget(thread.id);
    noteProvider(thread);
    engine.threadFound(thread.id, "idle");
    const a = engine.agentByThread(thread.id);
    if (!a) return void stopMovedPredecessor(thread.id).catch(logUnlessDisposed("move: stop"));
    if (a.status !== "stopped") engine.setStatus(thread.id, "idle");
    void collectXp(thread.id);
    if (a.role === "thread" && !engine.bbTellsSupervisor(a, bbParent(thread), bbNotify(thread), "turn"))
      engine.notifySupervisor(a, `finished a turn. Last words: ${JSON.stringify((lastAssistantText ?? "").slice(0, 400))}`);
    clearCompactThrottle(thread.id);
    void checkCompacted(thread.id, { reason: "thread.idle" }).finally(() => void flush());
  });
  bb.events.on("thread.failed", ({ thread, error }) => {
    reads.forget(thread.id);
    const a = engine.agentByThread(thread.id);
    if (!a) return;
    if (a.status !== "stopped") engine.setStatus(thread.id, "error");
    clearCompactThrottle(thread.id);
    if (!engine.bbTellsSupervisor(a, bbParent(thread), bbNotify(thread), "failure"))
      engine.notifySupervisor(a, `failed: ${error ?? "unknown error"}`, a.role === "thread");
    void checkCompacted(thread.id, { reason: "thread.failed" }).finally(() => void flush());
  });
  bb.events.on("turn.failed", (ev) => {
    const a = engine.agentByThread(ev.threadId);
    if (!a) return;
    clearCompactThrottle(ev.threadId);
    const rl = ev.rateLimits ? ` Rate limits: ${JSON.stringify(ev.rateLimits).slice(0, 400)}` : "";
    engine.notifySupervisor(a, `a turn failed (${ev.errorInfo ? JSON.stringify(ev.errorInfo).slice(0, 300) : "no detail"}).${rl}`);
    void checkCompacted(ev.threadId, { reason: "turn.failed" }).finally(() => void flush());
  });
  bb.events.on("thread.archived", ({ thread }) => {
    reads.forget(thread.id);
    forgetCompactState(thread.id);
    if (engine.agentByThread(thread.id)) engine.setStatus(thread.id, "archived");
  });
  bb.events.on("thread.unarchived", ({ thread }) => reads.forget(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => {
    reads.forget(thread.id);
    forgetCompactState(thread.id);
  });
  bb.events.on("experimental_thread.read", ({ thread }) => reads.forget(thread.id));
  bb.events.on("interaction.pending", ({ thread, interaction }) => {
    reads.forget(thread.id);
    const a = engine.agentByThread(thread.id);
    if (!a) return;
    if (a.role === "thread" && !engine.bbTellsSupervisor(a, bbParent(thread), bbNotify(thread), "turn")) {
      engine.notifySupervisor(a, "is waiting on a prompt in its bb thread (a permission or a question); it can't go on until it is answered.", true, `pending:${interaction.id}`);
      void flush();
    }
    changed([BB]);
  });
  bb.events.on("message.dispatched", ({ entry }) => {
    const row = entry as unknown as { originPluginId?: string | null; content?: unknown[] };
    const ours = engine.batch.queuedOn(entry.threadId).includes(entry.id) || ownInboxNotice(row.originPluginId, row.content);
    engine.dispatched(entry.id);
    if (!engine.agentByThread(entry.threadId)) void stopStray(entry.threadId, ours ? undefined : (entry as unknown as HeldRow)).catch(logUnlessDisposed("move: stray"));
  });
  bb.events.on("message.queued", ({ entry }) => {
    if (engine.agentByThread(entry.threadId)) return;
    const to = engine.successorOf(entry.threadId);
    if (to) void forwardLeftovers(entry.threadId, to.threadId).catch(logUnlessDisposed("move: forward"));
  });
  bb.events.on("message.cancelled", ({ entry }) => engine.cancelled(entry.id));

  async function stopAgent(t: Agent) {
    engine.setStatus(t.threadId, "stopped");
    clearCompactThrottle(t.threadId);
    compactLiveScanned.delete(t.threadId);
    await bb.sdk.threads.stop({ threadId: t.threadId });
    engine.boardAdd("notice", "orchestrator", t.project, `${t.address} stopped`, "", t.threadId);
  }
  async function startAgent(t: Agent) {
    engine.setStatus(t.threadId, "active");
    await checkCompacted(t.threadId, { reason: "start" });
    await flush();
  }

  const COMPACT_PAGE_LIMIT = 100;
  const COMPACT_MAX_PAGES = 50;
  const COMPACT_PAIR_MS = 5_000;
  const COMPACT_PAIR_SEQ = 50;
  const COMPACT_PUSH_TTL_MS = 5 * 60_000;
  const COMPACT_LIVE_THROTTLE_MS = 2_500;
  const COMPACT_CALL_TIMEOUT_MS = 10_000;
  type CompactTrigger = { hintSeq?: number; reason: string };
  const compactInFlight = new Set<string>();
  const compactIdleDeferred = new Map<string, CompactTrigger>();
  const compactBusy = new Set<string>();
  const compactPending = new Map<string, CompactTrigger>();
  const compactLiveScanned = new Map<string, number>();
  const compactLastLiveAt = new Map<string, number>();
  const compactThrottleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const compactThrottleHints = new Map<string, number>();

  const seedFreshCompactCursor = (threadId: string) => {
    if (engine.compactCursor(threadId) === null) engine.setCompactCursor(threadId, 0);
  };
  const readExistingCompactCursor = async (threadId: string): Promise<number | null> => {
    if (engine.compactCursor(threadId) !== null || typeof bb.sdk.threads.events?.list !== "function") return null;
    try {
      const seq = await lastSeq(threadId);
      return Number.isFinite(seq) ? seq : null;
    } catch {
      return null;
    }
  };
  const applyExistingCompactCursor = (threadId: string, seq: number | null) => {
    if (seq !== null && engine.compactCursor(threadId) === null) engine.setCompactCursor(threadId, seq);
  };
  const clearCompactThrottle = (threadId: string) => {
    const t = compactThrottleTimers.get(threadId);
    if (t) {
      clearTimeout(t);
      compactThrottleTimers.delete(threadId);
    }
    compactThrottleHints.delete(threadId);
    compactLastLiveAt.delete(threadId);
  };
  const forgetCompactState = (threadId: string) => {
    clearCompactThrottle(threadId);
    compactLiveScanned.delete(threadId);
    compactPending.delete(threadId);
    compactIdleDeferred.delete(threadId);
    settleCompactDrain(threadId);
  };
  const ensureCompactDrain = (threadId: string): Promise<void> => {
    let d = compactDrains.get(threadId);
    if (!d) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));
      d = { promise, resolve };
      compactDrains.set(threadId, d);
    }
    return d.promise;
  };
  const settleCompactDrain = (threadId: string) => {
    if (compactInFlight.has(threadId) || compactBusy.has(threadId) || compactPending.has(threadId) || compactIdleDeferred.has(threadId)) return;
    const d = compactDrains.get(threadId);
    if (d) {
      compactDrains.delete(threadId);
      d.resolve();
      if (!disposed) void flush();
    }
  };

  function compactTimed<T>(fn: (sig: AbortSignal) => Promise<T>, parent?: AbortSignal, timeoutMs = COMPACT_CALL_TIMEOUT_MS): Promise<T> {
    if (parent?.aborted) return Promise.reject(parent.reason instanceof Error ? parent.reason : new Error("aborted"));
    const ac = new AbortController();
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const done = (cb: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        parent?.removeEventListener("abort", onParent);
        cb();
      };
      const onParent = () => {
        const err = parent?.reason instanceof Error ? parent.reason : new Error("aborted");
        ac.abort(err);
        done(() => reject(err));
      };
      parent?.addEventListener("abort", onParent, { once: true });
      const timer = setTimeout(() => {
        const err = new Error(`timed out after ${timeoutMs}ms`);
        ac.abort(err);
        done(() => reject(err));
      }, timeoutMs);
      timer.unref?.();
      Promise.resolve()
        .then(() => fn(ac.signal))
        .then(
          (v) => done(() => resolve(v)),
          (e: unknown) => done(() => reject(e)),
        );
    });
  }

  function isSteerFallbackError(e: unknown): boolean {
    if (disposed) return false;
    const status = typeof e === "object" && e !== null && "status" in e ? Number((e as { status?: unknown }).status) : NaN;
    if (Number.isFinite(status) && (status === 404 || status === 408 || status >= 500)) return false;
    if (e instanceof Error && e.name === "AbortError") return false;
    const msg = errText(e);
    if (/timed out|timeout|aborted|\b404\b|\b5\d\d\b|not[_\s]found/i.test(msg)) return false;
    return /steer.*(unsupported|not supported|unavailable|disabled|rejected)|unsupported.*steer|cannot steer|can't steer|not active|no active turn|turn is not active|invalid[_\s]mode|unsupported[_\s]mode/i.test(msg);
  }

  async function pushRecoveryView(
    threadId: string,
    expectedAddress: string,
    meta: { seq: number; reason: string; forceQueue?: boolean; signal?: AbortSignal },
  ): Promise<"sent" | "skip" | "held"> {
    if (disposed) return "skip";
    const cur = engine.agentByThread(threadId);
    if (!cur || cur.address !== expectedAddress || cur.status === "archived") return "skip";
    if (cur.status === "stopped" || engine.moveHolds(threadId)) return "held";
    if (cur.project && engine.project(cur.project)?.heldAt) return "held";
    let liveStatus: string | undefined = cur.status;
    if (typeof bb.sdk.threads.get === "function") {
      const live = (await compactTimed(
        (sig) => bb.sdk.threads.get({ threadId: cur.threadId, signal: sig }),
        meta.signal,
      )) as { status?: string; archivedAt?: number | null; visibility?: string } | null | undefined;
      if (disposed) return "skip";
      if (live?.archivedAt || live?.visibility === "hidden") return "skip";
      if (typeof live?.status === "string") liveStatus = live.status;
    }
    const fresh = engine.agentByThread(threadId);
    if (!fresh || fresh.address !== expectedAddress || fresh.status === "archived") return "skip";
    if (fresh.status === "stopped" || engine.moveHolds(threadId) || (fresh.project && engine.project(fresh.project)?.heldAt)) return "held";
    const resumeHint =
      fresh.role === "lead"
        ? "Resume your current step; if nothing needs immediate action, keep your reply silent or to one short line:"
        : fresh.role === "thread"
          ? "Resume your current task; if nothing needs immediate action, keep your reply silent or to one short line:"
          : "Keep your reply silent or to one short line unless something needs immediate action:";
    const view = engine.inbox(fresh).text;
    const text = `[orchestrator] Context compacted. Fresh recovery view from the DB (as of ${new Date().toISOString()}; not a digest read — call orch_inbox(recovery=true) for expanded history). ${resumeHint}\n${view}`;
    const input = [{ type: "text" as const, text, mentions: [] as [], visibility: "agent-only" as const }];
    const mode: "queue-if-active" | "steer-if-active" =
      !meta.forceQueue && liveStatus === "active" ? "steer-if-active" : "queue-if-active";
    let usedMode = mode;
    let res: { delivery?: string; queuedMessage?: { id: string; updatedAt?: number } } | undefined;
    try {
      res = (await compactTimed(
        () => bb.sdk.threads.send({ threadId: fresh.threadId, mode, input }),
        meta.signal,
      )) as typeof res;
    } catch (e) {
      if (mode !== "steer-if-active" || !isSteerFallbackError(e)) throw e;
      usedMode = "queue-if-active";
      res = (await compactTimed(
        () => bb.sdk.threads.send({ threadId: fresh.threadId, mode: "queue-if-active", input }),
        meta.signal,
      )) as typeof res;
    }
    bb.log.info(`compact-recovery: pushed to ${fresh.address} (${fresh.threadId}) seq=${meta.seq} reason=${meta.reason} mode=${usedMode} delivery=${res?.delivery ?? "sent"}`);
    if (res?.delivery === "queued" && res.queuedMessage && typeof res.queuedMessage.updatedAt === "number") {
      try {
        await compactTimed(
          () =>
            bb.sdk.threads.queuedMessages?.update?.({
              threadId: fresh.threadId,
              queuedMessageId: res!.queuedMessage!.id,
              expectedUpdatedAt: res!.queuedMessage!.updatedAt!,
              input: [
                { type: "text", text: "Orchestrator · recovery view", mentions: [] },
                { type: "text", text, mentions: [], visibility: "agent-only" },
              ],
            }) ?? Promise.resolve(),
          meta.signal,
        );
      } catch (e) {
        bb.log.warn(`compact-recovery ${threadId}: queued label update failed (${errText(e).slice(0, 200)})`);
      }
    }
    return "sent";
  }

  type CompactEvRow = { seq: number | string; type?: string; createdAt?: number | string; data?: { item?: { type?: string } } };
  const parseEventTime = (v: unknown): number | null => {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string") {
      const t = Date.parse(v);
      if (Number.isFinite(t)) return t;
    }
    return null;
  };
  const compactionKind = (r: CompactEvRow): "thread" | "item" | null =>
    r.type === "thread/compacted"
      ? "thread"
      : r.type === "item/completed" && r.data?.item?.type === "contextCompaction"
        ? "item"
        : null;

  function isSameCompactionPair(a: CompactAnchor, b: CompactAnchor): boolean {
    if (a.kind === b.kind || b.seq < a.seq) return false;
    if (a.createdAt !== null && b.createdAt !== null) {
      return Math.abs(b.createdAt - a.createdAt) <= COMPACT_PAIR_MS && b.seq - a.seq <= COMPACT_PAIR_SEQ;
    }
    return b.seq - a.seq <= 10;
  }

  function compactionEpisodes(
    events: readonly CompactAnchor[],
    prevAnchor: CompactAnchor | null = null,
  ): { episodes: { seq: number; createdAt: number | null }[]; nextAnchor: CompactAnchor | null } {
    const episodes: { seq: number; createdAt: number | null }[] = [];
    let last: CompactAnchor | null = prevAnchor;
    for (const ev of events) {
      const sameEpisode = last !== null && isSameCompactionPair(last, ev);
      if (!sameEpisode) episodes.push({ seq: ev.seq, createdAt: ev.createdAt });
      last = sameEpisode ? null : ev;
    }
    return { episodes, nextAnchor: last };
  }

  async function scanCompactions(
    threadId: string,
    after: number | null,
    signal?: AbortSignal,
  ): Promise<{ maxSeq: number; events: CompactAnchor[]; foundAny: boolean; drained: boolean }> {
    const events: CompactAnchor[] = [];
    let maxSeq = after ?? 0;
    let foundAny = false;
    const types = ["thread/compacted", "item/completed"] as const;

    if (after === null) {
      let before: number | undefined;
      let drained = true;
      for (let page = 0; page < COMPACT_MAX_PAGES; page++) {
        const rows = (await compactTimed(
          (sig) =>
            bb.sdk.threads.events.list({
              threadId,
              types,
              ...(before !== undefined ? { beforeSeq: String(before) } : {}),
              order: "desc",
              limit: String(COMPACT_PAGE_LIMIT),
              signal: sig,
            } as never) as unknown as Promise<CompactEvRow[]>,
          signal,
        )) as CompactEvRow[];
        if (!rows?.length) break;
        let pageMin = Infinity;
        let sawOlder = false;
        for (const r of rows) {
          const s = Number(r.seq);
          if (!Number.isFinite(s) || (before !== undefined && s >= before)) continue;
          foundAny = true;
          if (s > maxSeq) maxSeq = s;
          if (s < pageMin) pageMin = s;
          const createdAt = parseEventTime(r.createdAt);
          if (createdAt !== null && createdAt < loadedAt) {
            sawOlder = true;
          } else {
            const kind = compactionKind(r);
            if (kind) events.push({ seq: s, kind, createdAt });
          }
        }
        if (sawOlder || rows.length < COMPACT_PAGE_LIMIT) break;
        if (!Number.isFinite(pageMin) || (before !== undefined && pageMin >= before)) {
          drained = false;
          break;
        }
        if (pageMin <= 1) break;
        if (page === COMPACT_MAX_PAGES - 1) {
          drained = false;
          break;
        }
        before = pageMin;
      }
      events.sort((x, y) => x.seq - y.seq);
      return { maxSeq, events, foundAny, drained };
    }

    let cursor = after;
    let drained = true;
    for (let page = 0; page < COMPACT_MAX_PAGES; page++) {
      const rows = (await compactTimed(
        (sig) =>
          bb.sdk.threads.events.list({
            threadId,
            types,
            afterSeq: String(cursor),
            order: "asc",
            limit: String(COMPACT_PAGE_LIMIT),
            signal: sig,
          } as never) as unknown as Promise<CompactEvRow[]>,
        signal,
      )) as CompactEvRow[];
      if (!rows?.length) break;
      let pageMax = cursor;
      for (const r of rows) {
        const s = Number(r.seq);
        if (!Number.isFinite(s) || s <= cursor) continue;
        foundAny = true;
        if (s > maxSeq) maxSeq = s;
        if (s > pageMax) pageMax = s;
        const kind = compactionKind(r);
        if (kind) events.push({ seq: s, kind, createdAt: parseEventTime(r.createdAt) });
      }
      if (rows.length < COMPACT_PAGE_LIMIT || pageMax <= cursor) break;
      cursor = pageMax;
      if (page === COMPACT_MAX_PAGES - 1) drained = false;
    }

    events.sort((x, y) => x.seq - y.seq);
    return { maxSeq, events, foundAny, drained };
  }

  const mergePending = (map: Map<string, CompactTrigger>, threadId: string, opts: CompactTrigger) => {
    const prev = map.get(threadId);
    if (!prev) {
      map.set(threadId, { hintSeq: opts.hintSeq, reason: opts.reason });
      return;
    }
    const hintSeq =
      typeof prev.hintSeq === "number" && typeof opts.hintSeq === "number"
        ? Math.max(prev.hintSeq, opts.hintSeq)
        : undefined;
    map.set(threadId, { hintSeq, reason: opts.hintSeq === undefined ? opts.reason : prev.reason });
  };

  async function runCheckCompacted(threadId: string, trigger: CompactTrigger, signal?: AbortSignal): Promise<void> {
    compactBusy.add(threadId);
    try {
      const startAgent = engine.agentByThread(threadId);
      if (!startAgent || startAgent.status === "stopped" || startAgent.status === "archived") return;
      const after = engine.compactCursor(threadId);
      const liveAfter = after !== null ? Math.max(after, compactLiveScanned.get(threadId) ?? 0) : null;
      if (after !== null && typeof trigger.hintSeq === "number" && trigger.hintSeq <= (liveAfter ?? after)) return;
      const scanFrom = trigger.hintSeq !== undefined ? liveAfter : after;
      const { maxSeq, events, foundAny, drained } = await scanCompactions(threadId, scanFrom, signal);
      if (disposed || signal?.aborted) return;
      const baseSeq = scanFrom ?? 0;
      const nextCursor = Math.max(
        baseSeq,
        maxSeq,
        drained && typeof trigger.hintSeq === "number" ? trigger.hintSeq : 0,
      );
      if (!foundAny && nextCursor === baseSeq) {
        if (after === null && drained) engine.setCompactCursor(threadId, 0);
        return;
      }
      const prevAnchor = engine.compactLast(threadId);
      const { episodes, nextAnchor } = compactionEpisodes(events, prevAnchor);
      const pushedFrom = engine.compactPushedFrom(threadId);
      const pushedAt = engine.compactPushedAt(threadId);
      let consumedPush = false;
      let expiredPush = false;
      let needsPush = false;
      let lastEpisodeSeq = maxSeq;
      for (const ep of episodes) {
        lastEpisodeSeq = ep.seq;
        const refAt = ep.createdAt ?? Date.now();
        const stalePush = pushedAt !== null && refAt - pushedAt > COMPACT_PUSH_TTL_MS;
        if (!consumedPush && pushedFrom !== null && ep.seq > pushedFrom && !stalePush) {
          consumedPush = true;
          continue;
        }
        if (stalePush) expiredPush = true;
        needsPush = true;
      }
      if (needsPush) {
        const pushed = await pushRecoveryView(threadId, startAgent.address, {
          seq: lastEpisodeSeq,
          reason: trigger.reason,
          signal,
        });
        if (disposed || signal?.aborted) return;
        if (pushed !== "sent") return;
      }
      if (disposed || signal?.aborted) return;
      if (consumedPush || expiredPush) engine.clearCompactPushedFrom(threadId);
      if (events.length) engine.setCompactLast(threadId, nextAnchor);
      if (after === null && !drained && !needsPush) return;
      if (events.length === 0 && after !== null && trigger.hintSeq !== undefined) {
        compactLiveScanned.set(threadId, nextCursor);
      } else if (after === null || nextCursor > after) {
        engine.setCompactCursor(threadId, nextCursor);
        if ((compactLiveScanned.get(threadId) ?? 0) <= nextCursor) compactLiveScanned.delete(threadId);
      }
      if (!drained && after !== null) mergePending(compactPending, threadId, { reason: trigger.reason });
    } catch (e) {
      if (!signal?.aborted) logUnlessDisposed(`compact-recovery ${threadId}`)(e);
    } finally {
      compactBusy.delete(threadId);
      const next = compactPending.get(threadId);
      if (!disposed && next) {
        compactPending.delete(threadId);
        void runCheckCompacted(threadId, next, signal);
      } else {
        settleCompactDrain(threadId);
      }
    }
  }

  const checkCompacted = (threadId: string, opts?: { hintSeq?: number; reason?: string; signal?: AbortSignal }): Promise<void> => {
    if (disposed || !bb.sdk.threads.events?.list) return Promise.resolve();
    const trigger: CompactTrigger = { hintSeq: opts?.hintSeq, reason: opts?.reason ?? "check" };
    if (compactInFlight.has(threadId)) {
      mergePending(compactIdleDeferred, threadId, trigger);
      return ensureCompactDrain(threadId);
    }
    if (compactBusy.has(threadId)) {
      mergePending(compactPending, threadId, trigger);
      return ensureCompactDrain(threadId);
    }
    const drain = ensureCompactDrain(threadId);
    void runCheckCompacted(threadId, trigger, opts?.signal);
    return drain;
  };

  let lastCompact: { capturedAt: string | null; at: number } | null = null;
  async function compactCos(force: boolean): Promise<string> {
    const cos = engine.agentByAddress("cos");
    if (!cos) return "no CoS";
    if (!force && cfg.cosCompactTokens <= 0) return "compaction is off (cosCompactTokens = 0); Claude Code still auto-compacts on its own";
    const t = await bb.sdk.threads.get({ threadId: cos.threadId });
    if (t.status !== "idle") return `CoS is ${t.status}; not compacting`;
    const ctx = await bb.sdk.threads.context({ threadId: cos.threadId });
    const used = ctx.usage?.usedTokens ?? 0;
    const capturedAt = ctx.usage?.snapshot?.capturedAt ?? null;
    if (!force) {
      if (used < cfg.cosCompactTokens) return `CoS at ${used} tokens; under the threshold`;
      // The reading can lag the compaction: wait for a new one, and at least COMPACT_COOLDOWN_MS, before asking again.
      if (lastCompact && (lastCompact.capturedAt === capturedAt || Date.now() - lastCompact.at < COMPACT_COOLDOWN_MS))
        return `CoS at ${used} tokens; a compaction was requested at ${new Date(lastCompact.at).toISOString()}, waiting for a new reading`;
    }
    compactInFlight.add(cos.threadId);
    ensureCompactDrain(cos.threadId);
    try {
      const prevCursor = engine.compactCursor(cos.threadId);
      let seqBefore = prevCursor ?? 0;
      if (typeof bb.sdk.threads.events?.list === "function") {
        seqBefore = Math.max(seqBefore, await lastSeq(cos.threadId).catch(() => seqBefore));
      }
      try {
        await bb.sdk.threads.compact({ threadId: cos.threadId });
      } catch (e) {
        return `couldn't compact the CoS: ${errText(e)}`;
      }
      lastCompact = { capturedAt, at: Date.now() };
      engine.boardAdd("notice", "orchestrator", null, `Asked Claude Code to compact the CoS's context (${used} tokens)`, "It summarizes the conversation and goes on in the same session; open items also stay in the CoS's instructions and orch_inbox.", cos.threadId);
      if (prevCursor === null) engine.setCompactCursor(cos.threadId, seqBefore);
      engine.setCompactPushedFrom(cos.threadId, seqBefore);
      try {
        const pushed = await pushRecoveryView(cos.threadId, cos.address, { seq: seqBefore, reason: "compact-cos", forceQueue: true });
        if (pushed !== "sent") engine.clearCompactPushedFrom(cos.threadId);
      } catch (e) {
        engine.clearCompactPushedFrom(cos.threadId);
        bb.log.warn(`compact-cos recovery push: ${errText(e)}`);
      }
      return `requested compaction of the CoS's context at ${used} tokens`;
    } finally {
      compactInFlight.delete(cos.threadId);
      const deferred = compactIdleDeferred.get(cos.threadId);
      if (deferred) {
        compactIdleDeferred.delete(cos.threadId);
        void checkCompacted(cos.threadId, deferred);
      } else {
        settleCompactDrain(cos.threadId);
      }
    }
  }

  // Only threads with no section are placed, so a thread the owner moves by hand stays where they put it.
  const placed = new Set<string>();
  let placing: Promise<void> | null = null;
  const placeSections = (): Promise<void> =>
    (placing ??= (async () => {
      try {
        const live = placeable(engine.agents(), placed, engine.projects());
        if (!live.length) return;
        const rank = new Map(engine.projects().map((p, i) => [p.slug, i]));
        live.sort((x, y) => (rank.get(x.project ?? "") ?? 99) - (rank.get(y.project ?? "") ?? 99));
        const sections = await bb.sdk.threadSections.list();
        const byName = new Map(sections.map((x) => [x.name, x.id]));
        for (const a of live) {
          if (disposed) return;
          const name = sectionTitle(a.project);
          const t = await bb.sdk.threads.get({ threadId: a.threadId }).catch(() => null);
          if (!t) continue;
          if ((t as { sectionId?: string | null }).sectionId) {
            placed.add(a.threadId);
            continue;
          }
          let id = byName.get(name);
          if (!id) {
            id = (await bb.sdk.threadSections.create({ name })).id;
            byName.set(name, id);
          }
          await bb.sdk.threads.update({ threadId: a.threadId, sectionId: id });
          placed.add(a.threadId);
        }
      } catch (e) {
        bb.log.warn(`sections: ${errText(e)}`);
      } finally {
        placing = null;
      }
    })());

  let pruning: Promise<void> | null = null;
  let lastKept = "";
  const pruneProjectSections = (): Promise<void> =>
    (pruning ??= (async () => {
      try {
        const r = await pruneSections(
          {
            list: () => bb.sdk.threadSections.list(),
            liveThreadsIn: async (sectionId) => (await bb.sdk.threads.list({ sectionId, archived: false, includeHidden: true, limit: 200 })).map((t) => t.id),
            remove: (id) => bb.sdk.threadSections.delete({ id }),
          },
          engine.projects(),
        );
        if (r.removed.length) bb.log.info(`sections: removed ${r.removed.join(", ")} (archived project${r.removed.length === 1 ? "" : "s"})`);
        const kept = r.kept.join(", ");
        if (kept !== lastKept) {
          lastKept = kept;
          if (kept) bb.log.info(`sections: kept ${kept}`);
        }
      } catch (e) {
        bb.log.warn(`sections prune: ${errText(e)}`);
      } finally {
        pruning = null;
      }
    })());

  const levelInfo = (a: Agent) => {
    const { tokens, level } = engine.xpOf(a.address);
    const form = engine.formOf(a, level);
    return { level, xp: tokens, xpThis: tokensForLevel(level), xpNext: tokensForLevel(level + 1), form: form?.name ?? a.mon, formDex: form?.dex ?? null };
  };
  const xpBusy = new Set<string>();
  const collectXp = async (threadId: string): Promise<void> => {
    if (xpBusy.has(threadId) || !engine.agentByThread(threadId)) return;
    xpBusy.add(threadId);
    try {
      let after = engine.xpCursor(threadId);
      for (let page = 0; page < 50; page++) {
        const rows = (await bb.sdk.threads.events.list({ threadId, types: ["thread/tokenUsage/updated"], afterSeq: String(after), order: "asc", limit: "100" })) as unknown as {
          seq: number | string;
          data?: { tokenUsage?: { last?: { totalTokens?: number } } };
        }[];
        if (disposed || !rows.length) break;
        let tokens = 0;
        for (const r of rows) tokens += r.data?.tokenUsage?.last?.totalTokens ?? 0;
        after = Math.max(...rows.map((r) => Number(r.seq)));
        engine.gainXp(threadId, tokens, after);
        if (rows.length < 100) break;
      }
    } catch (e) {
      logUnlessDisposed(`xp ${threadId}`)(e);
    } finally {
      xpBusy.delete(threadId);
    }
  };

  const runPrune = (dryRun: boolean): string => {
    const { counts, decisions } = prune(db, Date.now(), cfg, dryRun);
    if (dryRun) return `would delete: ${pruneSummary(counts)}`;
    for (const id of decisions) rmSync(join(stateDir(), "decisions", `${id}.json`), { force: true });
    // VACUUM can't run inside a transaction.
    if (Object.values(counts).some((n) => n > 0)) db.exec("VACUUM");
    return `deleted: ${pruneSummary(counts)}`;
  };

  bb.background.service("clock", {
    async start(signal) {
      if (signal.aborted) return;
      try {
        const b = engine.backfillFiles();
        if (b.deliverables) bb.log.info(`deliverable files: ${b.deliverables} folder(s), ${b.copied} copied, ${b.reused} reused, ${b.tooBig} over the cap, ${b.failed} failed, ${b.missing.length} missing`);
      } catch (e) {
        bb.log.warn(`deliverable files: ${errText(e)}`);
      }
      // bb waits 5 s for a stopped service, then fails the reload: a stopped clock stops waiting on a pass and drops a slow call's result.
      const reconcile = async () => {
        const stale = engine.sweepStaleSpawns(loadedAt);
        if (stale) bb.log.info(`spawns: released ${stale} stale reservation(s)`);
        try {
          for (const it of engine.queuedItems()) {
            if (signal.aborted) return;
            const to = engine.agentByAddress(it.recipient);
            if (!to) continue;
            const rows = await bb.sdk.threads.queuedMessages.list({ threadId: to.threadId });
            if (signal.aborted) return;
            if (!rows.some((r) => r.id === it.queuedMessageId)) engine.reconcileQueued((queued) => queued.id === it.id ? false : null);
          }
          for (const wake of engine.batch.wakes().filter((w) => w.state === "queued")) {
            if (signal.aborted) return;
            const to = engine.agentByAddress(wake.recipient);
            if (!to || !wake.queued_id) continue;
            const rows = await bb.sdk.threads.queuedMessages.list({ threadId: to.threadId });
            if (signal.aborted) return;
            if (!rows.some((r) => r.id === wake.queued_id)) engine.batch.missingQueue(wake.queued_id);
          }
          await stopPendingPredecessors();
          if (signal.aborted) return;
          for (const m of engine.committedMoves()) {
            if (signal.aborted) return;
            await sweepMove(m.from, m.to);
          }
          const threads = await lookThreads(engine, engine.agentsToCheck(), (threadId) => bb.sdk.threads.get({ threadId }), signal);
          for (const a of engine.agents()) {
            if (signal.aborted) return;
            const t = threads.get(a.threadId);
            if (!t) continue;
            // bb reports an archived thread's last status (e.g. idle); keep it archived, so a Start can replace it.
            const archived = !!(t as { archivedAt?: number | null }).archivedAt;
            if (a.status === "stopped" && !archived) continue;
            engine.setStatus(a.threadId, archived ? "archived" : t.status);
            if (!a.environmentId) engine.setEnvironment(a.threadId, (t as unknown as ThreadInfo).environmentId ?? null);
          }
          for (const { agent, leadThreadId } of autoUnderLead(engine, threads as unknown as Map<string, BbNotify>)) {
            if (signal.aborted) return;
            try {
              await bb.sdk.threads.update({ threadId: agent.threadId, parentThreadId: leadThreadId, parentNotifications: "stuck" } as Parameters<typeof bb.sdk.threads.update>[0]);
              if (signal.aborted) return;
              bb.log.info(`notify level: ${agent.address} (${agent.threadId}) auto -> stuck under its lead ${leadThreadId}, as orch_spawn_thread sets`);
            } catch (e) {
              bb.log.warn(`notify level: ${agent.address} (${agent.threadId}): ${errText(e)}`);
            }
          }
        } catch (e) {
          bb.log.warn(`reconcile: ${errText(e)}`);
        }
      };
      let lastCompactCheck = 0;
      let lastPrCheck = 0;
      let lastPlace = 0;
      let lastXp = 0;
      let lastPrune = 0;
      let lastReceiptPrune = 0;
      let lastThreads = Date.now();
      const checkSilent = createSilentThreadChecker({
        engine,
        now: () => Date.now(),
        lastActivity: async (threadId, sig) => {
          if (typeof bb.sdk.threads.events?.list !== "function") return { kind: "unknown" };
          const rows = (await bb.sdk.threads.events.list({
            threadId,
            order: "desc",
            limit: "1",
            ...(sig ? { signal: sig } : {}),
          })) as unknown as { seq?: number | string; createdAt?: number | string }[];
          if (!rows?.length) return { kind: "empty" };
          const ev = rows[0]!;
          const at = typeof ev.createdAt === "number" ? ev.createdAt : typeof ev.createdAt === "string" ? Date.parse(ev.createdAt) : NaN;
          if (!Number.isFinite(at) || at <= 0) return { kind: "unknown" };
          const seq = ev.seq !== undefined && Number.isFinite(Number(ev.seq)) ? Number(ev.seq) : null;
          return { kind: "event", at, seq };
        },
        confirmActive: async (threadId, sig) => {
          const t = (await bb.sdk.threads.get({ threadId, ...(sig ? { signal: sig } : {}) } as Parameters<typeof bb.sdk.threads.get>[0])) as { status?: string; archivedAt?: number | null };
          return t && typeof t.status === "string" ? { status: t.status, archivedAt: t.archivedAt ?? null } : null;
        },
        log: (m) => bb.log.warn(m),
      });
      const pass = async () => {
        try {
          engine.tick();
          mark("tick");
          sweepSecrets(join(stateDir(), "secrets"), Date.now() - SECRET_TTL_MS);
          engine.flagUnplanned(60_000);
          await flush();
          if (signal.aborted) return;
          if (cfg.prPollMinutes > 0 && Date.now() - lastPrCheck > cfg.prPollMinutes * 60_000) {
            lastPrCheck = Date.now();
            const seen: PrResult[] = [];
            const byEnv = new Map<string, PrResult>();
            await prPass(null, signal, seen, byEnv).catch((e) => bb.log.warn(`pr-watch: ${errText(e)}`));
            if (!signal.aborted) await linkPass(byEnv, seen, signal).catch((e) => bb.log.warn(`pr-links: ${errText(e)}`));
            if (!signal.aborted) await waitPass(seen, signal).catch((e) => bb.log.warn(`pr-wait: ${errText(e)}`));
            mark("pr-watch");
          }
          if (Date.now() - lastXp > 120_000) {
            lastXp = Date.now();
            mark("xp");
            for (const a of engine.agents()) {
              if (signal.aborted) return;
              if (a.status !== "archived") await collectXp(a.threadId);
            }
          }
          if (signal.aborted) return;
          if (Date.now() - lastPlace > 30_000) {
            lastPlace = Date.now();
            mark("layout");
            await placeSections();
            await pruneProjectSections();
          }
          if (signal.aborted) return;
          if (Date.now() - lastThreads > GONE_CHECK_MS) {
            lastThreads = Date.now();
            await lookThreads(engine, engine.agentsToCheck(), (threadId) => bb.sdk.threads.get({ threadId }), signal, true);
            await flush();
          }
          if (signal.aborted) return;
          void checkSilent(signal)
            .then((flagged) => {
              if (flagged > 0 && !signal.aborted && !disposed) return flush();
            })
            .catch(logUnlessDisposed("silent-threads"));
          if (signal.aborted) return;
          if (Date.now() - lastPrune > DAY_MS && (cfg.retentionDays > 0 || cfg.activityRetentionDays > 0)) {
            lastPrune = Date.now();
            mark("retention");
            bb.log.info(`retention: ${runPrune(false)}`);
          }
          if (Date.now() - lastReceiptPrune > DAY_MS) {
            lastReceiptPrune = Date.now();
            pruneWriteReceipts(db);
          }
          if (signal.aborted) return;
          if (Date.now() - lastCompactCheck > 60_000) {
            lastCompactCheck = Date.now();
            await sweepCompactions();
            if (signal.aborted) return;
            if (cfg.cosCompactTokens > 0) mark("compaction");
            await compactCos(false);
          }
        } catch (e) {
          if (!signal.aborted) bb.log.warn(`clock: ${errText(e)}`);
        }
      };
      const sweepCompactions = async () => {
        for (const a of engine.agents()) {
          if (signal.aborted || disposed) return;
          if (a.status === "stopped" || a.status === "archived") continue;
          await checkCompacted(a.threadId, { reason: "sweep", signal }).catch((e) => {
            if (!signal.aborted) bb.log.warn(`compact-sweep ${a.address}: ${errText(e)}`);
          });
        }
      };
      wakeTimers = true;
      signal.addEventListener("abort", () => {
        wakeTimers = false;
        if (wakeTimer) clearTimeout(wakeTimer);
        wakeTimer = null;
        wakeAt = Infinity;
      }, { once: true });
      await unlessAborted(reconcile(), signal);
      await unlessAborted(sweepCompactions(), signal);
      while (!signal.aborted) {
        await unlessAborted(pass(), signal);
        await sleep(5_000, signal);
      }
    },
  });

  const alarms = new AlarmState();
  const thresholds = (): Thresholds => ({ diskPct: cfg.diskPct, swapPct: cfg.swapPct, memPct: cfg.memPct, cpuPct: cfg.cpuPct, sustainMs: cfg.sustainSeconds * 1000 });
  let lastSnapshot: Snapshot | null = null;
  bb.background.service("steward-sampler", {
    async start(signal) {
      alarms.restore(engine.lastAlarmLevel(), Date.now(), thresholds().sustainMs);
      while (!signal.aborted) {
        try {
          const now = Date.now();
          const s = sample(cfg.diskPath, now);
          mark("sampler");
          lastSnapshot = s;
          const t = thresholds();
          const level = alarms.step(s, t, now);
          if (level !== null) {
            engine.alarm(level, s as unknown as Record<string, unknown>, describeAlarm(level, s, t));
            await flush();
          }
        } catch (e) {
          bb.log.warn(`sampler: ${errText(e)}`);
        }
        await sleep(Math.max(5, cfg.sampleSeconds) * 1000, signal);
      }
    },
  });

  const dreamConfig = () => (memory ? loadDreamConfig(memory.configPath).config : null);
  const dreamOpts = (): DreamOptions => {
    const dc = dreamConfig();
    return {
      enabled: cfg.dreamsEnabled === true && dc !== null,
      dailyAt: dc?.dailyAt || (cfg.dreamDailyAt ?? "").trim(),
      zone: (cfg.dreamZone ?? "").trim() || "UTC",
      carry: dc?.carry ?? [],
      held: engine.projects().filter((p) => p.heldAt !== null).map((p) => p.slug),
      owner: cfg.ownerName,
      timers: parseTimers(cfg.memoryTimers),
    };
  };
  const dreams = new Dreams(
    db,
    engine,
    realDreamPorts({
      jobsDir: join(stateDir(), "dream", "jobs"),
      tools: () => (memory ? toolsDir(memory.search) : null),
      memoryConfig: () => memory?.configPath ?? null,
      configEnv: () => configEnvName(cfg.memoryConfigEnv),
      units: () => parseUnits(cfg.memoryUnits),
      dreamDir: () => dreamConfig()?.dreamDir ?? null,
      vault: () => memory?.vault ?? null,
      log: (m) => bb.log.info(m),
    }),
    dreamOpts,
  );
  bb.background.service("dreams", {
    async start(signal) {
      while (!signal.aborted) {
        // A stopped service stops waiting: bb gives it 5 s, and a step's systemctl and git calls may take 30 s.
        await unlessAborted(dreams.step().catch(logUnlessDisposed("dreams")), signal);
        mark("dreams");
        await sleep(60_000, signal);
      }
    },
  });

  const card = (d: Decision, held: readonly Decision[] = []): Card => ({
    id: d.id,
    rev: d.rev,
    kind: d.kind,
    project: d.project,
    asker: d.orchestrator.asker,
    origin: d.orchestrator.origin,
    title: d.ask?.title ?? d.request.title,
    question: d.ask?.question ?? d.request.question,
    context: d.ask?.context ?? d.request.context,
    options: (d.ask?.options ?? d.request.options).map((o, i) => ({ id: o.id, label: o.label, detail: o.detail, recommended: o.recommended ?? i === 0 })),
    ...(d.orchestrator.board_review ? { boardReview: d.orchestrator.board_review } : {}),
    allowText: d.ask?.allow_text ?? true,
    askedAt: d.ask?.at ?? d.created_at,
    escalated: d.orchestrator.triage.escalated_at !== null,
    merge: d.orchestrator.action === "merge",
    deferred: d.deferred !== null,
    deferredUntil: d.deferred?.until ?? null,
    returnedAt: d.returned?.at ?? null,
    blocks: d.request.blocks ?? [],
    ...replacementFields(d),
    queued: held.filter((h) => h.orchestrator.held?.behind === d.id).length,
    prs: (d.request.blocks ?? []).flatMap((b) => {
      if (b.kind !== "pr") return [];
      const pr = engine.prByUrl(b.url);
      return pr ? [{ ...pr, url: b.url }] : [];
    }),
    scopingDone: d.orchestrator.scoping_done ? { summary: d.orchestrator.scoping_done.summary, projectMd: d.orchestrator.scoping_done.project_md ?? d.orchestrator.scoping_done.doc ?? "" } : null,
    scopeTask: d.orchestrator.scope_task ?? null,
    revised: d.orchestrator.revised?.count ?? 0,
    prSize: cardSize(d),
  });

  const providerOf = new Map<string, string | null>();
  const pathwaysCards = (slug: string): PathwaysCard[] => engine.projectDecisions(slug).map((decision) => ({ id: decision.id, state: decision.state, title: decision.request.title, context: decision.request.context, project: decision.project, prUrls: (decision.request.blocks ?? []).flatMap((block) => block.kind === "pr" ? [block.url] : []) }));
  const pathwaysSnapshotFile = (slug: string) => join(stateDir(), "pathways", `${slug}.json`);
  const pathwaysSnapshots = createPathwaysSnapshots({
    now: () => Date.now(),
    maxAgeMs: 60_000,
    read: (slug) => {
      try {
        return JSON.parse(readFileSync(pathwaysSnapshotFile(slug), "utf8")) as PathwaysSnapshot;
      } catch {
        return null;
      }
    },
    write: (slug, snapshot) => {
      const file = pathwaysSnapshotFile(slug);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(snapshot));
      renameSync(`${file}.tmp`, file);
    },
  });
  const pathwaysSource = (slug: string): { error: string | null; linearProjectId?: string; linearMapIssue?: string; key: string } => {
    const recordRel = `projects/${slug}/${projectRecord()}`;
    let linearProjectId: string | undefined;
    let linearMapIssue: string | undefined;
    const recordPath = join(projectsDir(), slug, projectRecord());
    if (existsSync(recordPath)) {
      try {
        const parsed = JSON.parse(readFileSync(recordPath, "utf8")) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return { error: `Invalid JSON in ${recordRel}: expected a JSON object. Fix the file, then click Refresh.`, key: "invalid" };
        }
        const record = parsed as { linearProjectId?: unknown; linearMapIssue?: unknown };
        linearProjectId = typeof record.linearProjectId === "string" ? record.linearProjectId.trim() : undefined;
        linearMapIssue = typeof record.linearMapIssue === "string" ? record.linearMapIssue.trim() : undefined;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return { error: `Invalid JSON in ${recordRel}: ${detail}. Fix the JSON syntax, then click Refresh.`, key: "invalid" };
      }
    }
    const key = cfg.linearApiKey?.trim() && linearProjectId ? `linear:${linearProjectId}:${linearMapIssue ?? ""}` : `local:${linearProjectId ? "unkeyed" : "direct"}`;
    return { error: null, linearProjectId, linearMapIssue, key };
  };
  let feedPrompts: FeedPrompt[] = [];
  type ThreadRead = ThreadInfo & { environment?: { branchName?: string | null } | null };
  const threadRead = (threadId: string) =>
    reads.lastKnown(threadId, "get", () => (bb.sdk.threads.get({ threadId, include: "environment" } as Parameters<typeof bb.sdk.threads.get>[0]) as Promise<unknown> as Promise<ThreadRead>));
  const contextRead = (threadId: string) => reads.lastKnown(threadId, "context", () => bb.sdk.threads.context({ threadId }));
  const interactionsRead = (threadId: string) =>
    reads.lastKnown(threadId, "interactions", () => (bb.sdk.threads.interactions.list({ threadId }) as Promise<unknown> as Promise<RawInteraction[]>));
  const rosterThreads = async (agents: Agent[]) => {
    type Row = Awaited<ReturnType<typeof bb.sdk.threads.list>>[number];
    const missing: string[] = [];
    const fresh = Promise.resolve().then(async () => {
      const rows = new Map<string, Row>();
      const failed = new Set<string>();
      for (let i = 0; i < missing.length; i += 200) {
        const threadIds = missing.slice(i, i + 200);
        try {
          const page = await bb.sdk.threads.list({ threadIds, limit: threadIds.length, includeHidden: true });
          for (const row of page) (rows.set(row.id, row), noteProvider(row));
        } catch {
          for (const id of threadIds) failed.add(id);
        }
      }
      return { rows, failed };
    });
    const rows = await Promise.all(agents.map(({threadId}) =>
      reads.lastKnown(threadId, "summary", () => {
        missing.push(threadId);
        return fresh.then(({ rows, failed }) => {
          if (failed.has(threadId)) throw new Error("thread roster unavailable");
          return rows.get(threadId);
        });
      }),
    ));
    return new Map(agents.map((a, i) => [a.threadId, rows[i]]));
  };
  const lightRow = (a: Agent, t: Awaited<ReturnType<typeof bb.sdk.threads.list>>[number] | undefined, assigned: ReturnType<typeof engine.personaAssignments>) => ({
    threadId: a.threadId, address: a.address, role: a.role, project: a.project,
    priority: a.project ? engine.project(a.project)?.priority ?? null : null,
    status: t?.status ?? a.status, mon: a.mon, monType: engine.accentType(a.project),
    persona: engine.personaOf(a, assigned), ...levelInfo(a),
    unread: !!(t?.latestAttentionAt && (!t.lastReadAt || t.latestAttentionAt > t.lastReadAt)),
    sectionId: (t as { sectionId?: string | null } | undefined)?.sectionId ?? null,
    projectId: (t as { projectId?: string | null } | undefined)?.projectId ?? null,
  });
  const pendingPrompts = () => reads.share("pending-prompts", async () => {
    const agents = engine.agents();
    const threads = await rosterThreads(agents);
    const list = agents.filter(a => threads.get(a.threadId)?.hasPendingInteraction);
    const perAgent: NeedsYou["interactions"][] = new Array(list.length);
    let next = 0;
    const one = async (a: (typeof list)[number]): Promise<NeedsYou["interactions"]> => {
      const rows = ((await interactionsRead(a.threadId)) ?? []).filter((r) => (r.status ?? "pending") === "pending");
      if (!rows.length) return [];
      const t = threads.get(a.threadId)!;
      return rows.map((r) => {
        const kind = r.kind ?? r.payload?.kind ?? "prompt";
        return { id: r.id, threadId: a.threadId, address: a.address, title: t.title ?? a.address, kind, since: r.createdAt ? new Date(r.createdAt).toISOString() : null, questions: kind === "user_question" ? toQuestions(r.payload) : [] };
      });
    };
    await Promise.all(
      Array.from({ length: Math.min(8, list.length) }, async () => {
        while (next < list.length) {
          const i = next++;
          perAgent[i] = await one(list[i]!);
        }
      }),
    );
    const interactions: NeedsYou["interactions"] = perAgent.flat();
    const was = feedPrompts.map((p) => p.id).join();
    feedPrompts = interactions.filter((i) => !i.address.startsWith("thread:")).map((i) => ({ id: i.id, threadId: i.threadId, address: i.address, title: i.title, since: i.since }));
    if (feedPrompts.map((p) => p.id).join() !== was) changed([BB]);
    return interactions;
  });
  const onSlowRead = (name: string, ms: number) => {
    const d = loop.take();
    bb.log.warn(`slow read ${name}: ${Math.round(ms)} ms (event loop delay since the last slow read: ${d ? `p99 ${d.p99} ms, max ${d.max} ms` : "no new samples"})`);
  };
  bb.rpc.register(rpcContract, timeReads(shareReads(reads, ["needsYou", "agents", "scope"], {
    async howItWorks() {
      return { markdown: readFileSync(join(PLUGIN_DIR, "USAGE.md"), "utf8") };
    },
    profiles() {
      return {
        profiles: engine.profiles(),
        mappings: engine.jobMappings(),
        history: engine.profileHistory(50),
      };
    },
    async profileCatalog() {
      return readProfileCatalog();
    },
    wakeRules() {
      return {
        rules: engine.wakeRules(),
        configurable: [...CONFIGURABLE_WAKE_KINDS],
        alwaysHigh: [...ALWAYS_HIGH_KINDS],
        proposals: engine.wakeRuleProposals(false),
        history: engine.wakeRuleHistory(50),
      };
    },
    async config() {
      const projectNames: Record<string, string> = {};
      for (const p of engine.projects()) {
        const name = projectDisplayName(p.slug);
        if (name) projectNames[p.slug] = name;
      }
      return {
        ownerName: cfg.ownerName.trim(),
        cosTitle: cosTitleOf(cfg.cosTitle),
        linearWorkspace: cfg.linearWorkspace.trim(),
        linearTeams: cfg.linearTeams.split(",").map((t) => t.trim()).filter(Boolean),
        hiddenTabs: cfg.hiddenTabs.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean),
        pageBackground: pageBackground(cfg.pageBackground),
        contentWidth: contentWidth(cfg.contentWidth),
        shown: shownUntilUsed({ boards: multiplayer.store.boards().length, queueSetUp: queueSetUp(reviewQueue.store.get(), cfg.reviewQueueDryRun !== false), gameboy: cfg.showGameBoy === true, cloud: cfg.showCloud === true, factory: cfg.showFactory !== false }),
        reviewQueueDryRun: cfg.reviewQueueDryRun !== false,
        projectNames,
      };
    },
    async needsYouCount() {
      const pending = await pendingPrompts();
      const count = db.prepare(`SELECT
        (SELECT COUNT(*) FROM owner_actions WHERE state IN ('requested','accepted')) +
        (SELECT COUNT(*) FROM decisions WHERE state='asked' AND at_level!='lead'
          AND COALESCE(json_extract(json,'$.orchestrator.scope'),0)=0
          AND json_extract(json,'$.orchestrator.held') IS NULL AND json_extract(json,'$.deferred') IS NULL) AS n`).get() as { n: number };
      return count.n + pending.length;
    },
    async needsYou({ zone }) {
      const v = engine.needsYou();
      const interactions = await pendingPrompts();
      const actions = ownerActions(db);
      return {
        actions: actions.filter(row => row.state !== "withdrawn"),
        recentlyWithdrawn: actions.filter(row => row.state === "withdrawn" && row.updated >= Date.now() - 7 * 86_400_000),
        cards: v.cards.map((d) => card(d, v.held)),
        deferred: v.deferred.map((d) => card(d)),
        triaging: v.triaging.map((d) => ({ id: d.id, title: d.request.title, origin: d.orchestrator.origin, project: d.project, dueAt: d.orchestrator.triage.due_at })),
        interactions,
        presets: presets(zone, Date.now()),
        badge: v.cards.length + interactions.length + actions.filter((a) => a.state === "requested" || a.state === "accepted").length,
      };
    },
    board() {
      const assigned = engine.personaAssignments();
      return {
        rows: engine.board(),
        watchers: watchersView(),
        directUnread: [...engine.directLines()].filter(([, d]) => d.unread).map(([slug]) => slug),
        moves: engine.unfinishedMoves().map((m) => ({ from: m.from, to: m.to, address: m.address, failed: m.failed ?? [] })),
        dead: engine.deadLetters({ board: true }).map((i) => ({ id: i.id, recipient: i.recipient, sender: i.sender, kind: i.kind, body: i.body, note: i.note, createdAt: i.createdAt })),
        agents: engine.agents().map((a) => ({ threadId: a.threadId, address: a.address, role: a.role, project: a.project, status: a.status, mon: a.mon, monType: engine.accentType(a.project), ...engine.faceOf(a, assigned) })),
        rules: engine.rules().map((r) => ({ id: r.id, text: r.text, project: r.project, kinds: r.kinds, expiresAt: r.expiresAt, source: r.source, createdAt: r.createdAt, revokedAt: r.revokedAt })),
        decisions: engine.decisions(50).map((d) => ({
          id: d.id,
          state: d.state,
          title: d.request.title,
          origin: d.orchestrator.origin,
          asker: d.orchestrator.asker,
          level: d.orchestrator.at_level,
          answer: d.answer ? `${d.answer.label ?? ""}${d.answer.text ? ` (${d.answer.text})` : ""} by ${d.answer.by} via ${d.answer.via}` : null,
          ack: d.ack ? `${d.ack.outcome} by ${d.ack.by}${d.ack.note ? `: ${d.ack.note}` : ""}` : null,
          updatedAt: d.updated_at,
        })),
      };
    },
    projects(): Projects {
      const agents = engine.agents();
      const states = engine.prStates();
      const summaries = engine.projectSummaries(states);
      const direct = engine.directLines();
      const prs = engine.knownPrs(states);
      const handedOff = engine.handedOffPrs();
      const assigned = engine.personaAssignments();
      const statuses = engine.leadStatuses();
      const projects = engine.orderedProjects();
      const trails = projectTrails(db, projects.filter(p => !p.archivedAt).map(p => p.slug));
      return projects.map((p) => {
        const lead = agents.find((a) => a.role === "lead" && a.project === p.slug && a.status !== "archived");
        const status = statuses.get(p.slug) ?? null;
        return {
          slug: p.slug,
          name: projectDisplayName(p.slug),
          priority: p.priority,
          heldAt: p.heldAt,
          archivedAt: p.archivedAt,
          createdAt: p.createdAt,
          mode: p.mode,
          lead: lead ? { address: lead.address, threadId: lead.threadId, status: lead.status, mon: lead.mon, persona: engine.personaOf(lead, assigned) } : null,
          monType: engine.accentType(p.slug),
          threads: agents.filter((a) => a.role === "thread" && a.project === p.slug).length,
          openPlans: engine.openPlans(p.slug),
          status,
          summary: summaries.get(p.slug) ?? null,
          trail: trails.get(p.slug) ?? [],
          direct: direct.get(p.slug) ?? null,
          prs: prs.filter((x) => x.project === p.slug).map(({ project: _, ...x }) => x),
          handedOff: handedOff.get(p.slug) ?? [],
          tasks: engine.openTasks(p.slug).map((t) => ({ id: t.id, name: t.name, planner: engine.taskPlanner(t.id)?.address ?? null })),
        };
      });
    },
    async agents() {
      const agents = engine.agents();
      const threads = await rosterThreads(agents);
      const assigned = engine.personaAssignments();
      return agents.map(a => lightRow(a, threads.get(a.threadId), assigned));
    },
    chatNav() {
      const threadId = engine.agentByAddress("cos")?.threadId;
      return { cos: threadId ? { threadId } : null, directUnread: !!db.prepare(`SELECT 1 FROM projects p JOIN events e ON e.project=p.slug
        LEFT JOIN cursors c ON c.name='direct.seen:' || p.slug
        WHERE p.archived_at IS NULL AND e.kind='direct-answer' AND e.at>COALESCE(c.value,0) LIMIT 1`).get() };
    },
    async agentDetail({ threadId }) {
      if (!engine.agentByThread(threadId)) return null;
      const ctx = await contextRead(threadId);
      return { model: ctx?.usage?.snapshot?.model ?? null, usedTokens: ctx?.usage?.usedTokens ?? null,
        contextWindow: ctx?.usage?.modelContextWindow ?? null };
    },
    async projectAgents(): Promise<Agents> {
      const agents = engine.agents();
      const threads = await rosterThreads(agents);
      const assigned = engine.personaAssignments();
      const meta = engine.spawnMeta(agents);
      const prs = engine.prsForEnvironments(agents.map((a) => a.environmentId));
      return agents.map(a => {
        const t = threads.get(a.threadId);
        const m = meta.get(a.threadId);
        const pr = a.environmentId ? (prs.get(a.environmentId) ?? null) : null;
        const task = a.role === "thread" ? engine.scopingTaskOfThread(a.threadId) : null;
        return {
          ...lightRow(a, t, assigned), held: !!(a.project && engine.project(a.project)?.heldAt),
          engineStatus: a.status, idleAt: a.idleAt,
          title: t?.title?.trim() || t?.titleFallback?.trim() || m?.title || task?.name?.trim() || null,
          lastReport: engine.lastReport(a.address), lastReportAt: engine.lastReportAt(a.address),
          provider: t?.providerId ?? m?.provider ?? null,
          model: m?.model ?? null, usedTokens: null, contextWindow: null, branch: t?.environmentBranchName ?? null,
          pr: pr ? { url: pr.url, number: pr.number, state: pr.state, attention: pr.attention, checks: pr.checks, review: pr.review, seenAt: pr.seenAt } : null,
          flags: a.flags?.split(",").filter(Boolean) ?? [], scopeTask: task ? { id: task.id, name: task.name } : null,
          taskId: m?.taskId ?? null,
          stage: a.stage ?? null,
          stageAt: a.stageAt ?? null,
        };
      });
    },
    projectBook({ slug, dayStart }) {
      return engine.projectBook(slug, dayStart);
    },
    async scope() {
      const planner = async (taskId: string) => {
        const a = engine.taskPlanner(taskId);
        if (!a) return null;
        const t = await threadRead(a.threadId);
        const at = engine.lastReportAt(a.address);
        const text = at === null ? null : engine.lastReport(a.address);
        return { address: a.address, threadId: a.threadId, title: t?.title?.trim() || null, status: a.status, idleAt: a.idleAt, report: text !== null && at !== null ? { text, at } : null };
      };
      const projects = await Promise.all(
        engine.scopeView().map(async (p) => ({
          slug: p.slug,
          whole: p.whole,
          tasks: await Promise.all(p.tasks.map(async (t) => ({ id: t.id, name: t.name, openedAt: t.openedAt, planner: await planner(t.id) }))),
          cards: p.cards.map((d) => card(d)),
        })),
      );
      return { projects, badge: projects.reduce((n, p) => n + p.cards.length, 0) };
    },
    async pathways({ slug, refresh }): Promise<PathwaysView> {
      const failure = (error: string, errorKind: PathwaysErrorKind | null = null): PathwaysView => ({ error, errorKind, map: null, retro: null, fetchedAt: null, refreshing: false });
      const recordRel = `projects/${slug}/${projectRecord()}`;
      const retroDecisions = (list: ReturnType<typeof engine.decisions>) =>
        list.map((decision) => ({ id: decision.id, title: decision.ask?.title ?? decision.request.title, state: decision.state }));
      if (!engine.project(slug)) return failure("Pathways project not found.", "project-missing");
      const apiKey = cfg.linearApiKey?.trim();
      const source = pathwaysSource(slug);
      if (source.error) return failure(source.error, "invalid-record");
      const { linearProjectId, linearMapIssue } = source;
      if (!apiKey || !linearProjectId) {
        const readLocal = async (): Promise<Pathways> => {
          const now = Date.now();
          const status = engine.leadStatus(slug);
          const rawThreads = engine.agents().filter((a) => a.role === "thread" && a.project === slug && a.status !== "archived");
          const threads = await mapPathwaysLimited(rawThreads, 8, async (a) => {
            const info = (await bb.sdk.threads.get({ threadId: a.threadId }).catch(() => null)) as { title?: string | null; status?: string | null } | null;
            const pr = engine.prFor(a.environmentId);
            return {
              address: a.address,
              threadId: a.threadId,
              title: info?.title?.trim() || engine.lastReport(a.address)?.split("\n")[0]?.trim() || a.address,
              status: info?.status?.trim() || a.status,
              prUrls: pr?.url ? [pr.url] : [],
            };
          });
          const decisions = engine.projectDecisions(slug);
          const prs = engine.knownPrs().filter((p) => p.project === slug);
          const deliverables = engine.deliverables().filter((deliverable) => deliverable.project === slug);
          const waits = engine.openWaits();
          const map = localPathwaysMap({
            slug,
            status,
            threads,
            decisions: decisions.map((decision) => ({
              id: decision.id,
              state: decision.state,
              title: decision.ask?.title ?? decision.request.title,
              question: decision.ask?.question ?? decision.request.question,
              action: decision.orchestrator.action,
              createdAt: decision.created_at,
              prUrls: (decision.request.blocks ?? []).flatMap((block) => (block.kind === "pr" ? [block.url] : [])),
            })),
            prs,
            deliverables,
            waits,
            now,
          });
          const retroSummary = summarizePathwaysRetro(map, retroDecisions(decisions), now);
          const retro =
            retroSummary.finished.length ||
            retroSummary.mergedPrs.length ||
            retroSummary.decisions.length ||
            retroSummary.stalled.length
              ? { ...retroSummary, doc: null, hostId: null }
              : null;
          const notice = linearProjectId && !apiKey ? "Linear project is linked (linearProjectId is set), but linearApiKey is unset in Orchestrator plugin settings. Showing the local map until you set linearApiKey and refresh." : null;
          return { error: null, notice, map, retro };
        };
        return pathwaysSnapshots.view(slug, refresh ?? false, readLocal, source.key);
      }
      class LinearRequestError extends Error {
        readonly status: number | null;
        readonly retryAfter: number | null;
        readonly graphql: string | null;
        constructor(opts: { status?: number | null; retryAfter?: number | null; graphql?: string | null }) {
          super("Linear request failed");
          this.status = opts.status ?? null;
          this.retryAfter = opts.retryAfter ?? null;
          this.graphql = opts.graphql ?? null;
        }
      }
      const read = async (): Promise<Pathways> => { try {
        const request = async <T,>(query: string, id: string, after: string | null = null): Promise<T> => {
          const response = await fetch("https://api.linear.app/graphql", { method: "POST", headers: { Authorization: apiKey, "Content-Type": "application/json" }, body: JSON.stringify({ query, variables: { id, after } }), signal: AbortSignal.timeout(12_000) });
          if (!response.ok) {
            const rawRetry = response.status === 429 ? response.headers.get("retry-after")?.trim() : undefined;
            const secs = rawRetry && /^\d+$/.test(rawRetry) ? Number(rawRetry) : null;
            throw new LinearRequestError({ status: response.status, retryAfter: secs && secs > 0 ? secs : null });
          }
          const result = await response.json() as { data?: T; errors?: { message?: unknown }[] };
          if (result.errors?.length || !result.data) {
            const firstMsg = result.errors?.find((e) => typeof e?.message === "string" && e.message.trim())?.message;
            const detail = typeof firstMsg === "string" ? firstMsg.replace(/\s+/g, " ").trim().slice(0, 200) : "";
            throw new LinearRequestError({ graphql: detail });
          }
          return result.data;
        };
        const summary = await projectIssues((after) => request<{ project: { issues: { nodes: { identifier: string; parent: { identifier: string } | null; labels: { nodes: { name: string }[] } }[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } | null }>(`query($id: String!, $after: String) { project(id: $id) { issues(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { identifier parent { identifier } labels { nodes { name } } } } } }`, linearProjectId, after));
        if (!summary) return failure(`Linear project "${linearProjectId}" was not found. Update linearProjectId in ${recordRel}, then click Refresh.`, "project-missing");
        const mapIndex = selectPathwaysMap(summary, linearMapIssue);
        if (!mapIndex) return failure(linearMapIssue ? `Map issue "${linearMapIssue}" was not found in Linear project "${linearProjectId}". Update linearMapIssue in ${recordRel}, then click Refresh.` : `No map issue with label "wayfinder:map" was found in Linear project "${linearProjectId}". Add that label in Linear or set linearMapIssue in ${recordRel}, then click Refresh.`, "map-missing");
        const ids = [mapIndex.identifier, ...summary.filter((issue) => issue.parent?.identifier === mapIndex.identifier).map((issue) => issue.identifier)];
        const detailQuery = `query($id: String!) { issue(id: $id) { identifier title url description updatedAt state { type name } priority estimate assignee { name } labels { nodes { name } } parent { identifier } attachments { nodes { id url } } relations { nodes { type relatedIssue { identifier title url state { type } } } } inverseRelations { nodes { type issue { identifier title url state { type } } } } } }`;
        const issues = await mapPathwaysLimited(ids, 8, async (id) => (await request<{ issue: PathwaysIssue | null }>(detailQuery, id)).issue);
        if (issues.some((issue) => !issue)) return failure("Pathways Linear issue details were missing. Try Refresh.");
        const map = pathwaysMap(issues[0]!, issues.slice(1) as PathwaysIssue[]);
        const decisions = engine.projectDecisions(slug);
        linkPathwaysDecisions(map, issues.slice(1) as PathwaysIssue[], pathwaysCards(slug));
        for (const ticket of map.tickets) if (ticket.readiness.state === "needs decision" || ticket.displayState === "blocked") ticket.decisionDraft = draftPathwaysDecision(ticket);
        const deliverables = engine.deliverables().filter((deliverable) => deliverable.project === slug);
        const waits = engine.openWaits();
        const linked = map.tickets.flatMap((ticket) => ticket.prLink.urls.map((url) => ({ ticket, url })));
        await mapPathwaysLimited(linked, 8, async ({ ticket, url }) => {
          const reading = await openPrs.readPathways(url).catch(() => ({ outcome: "unavailable" as const }));
          const pr = reducePathwaysPr(url, reading, Date.now());
          const proof = reducePathwaysProof(pr, collectPathwaysProofRecords(url, deliverables));
          const mergeDecision = decisions.find((decision) => decision.orchestrator.action === "merge" && decision.request.blocks?.some((block) => block.kind === "pr" && block.url.replace(/\/+$/, "").toLowerCase() === url));
          const waitLane = reducePathwaysWaitLane(pr, proof, waits.filter((wait) => wait.prUrl.replace(/\/+$/, "").toLowerCase() === url), mergeDecision ? { id: mergeDecision.id, state: mergeDecision.state, createdAt: Date.parse(mergeDecision.created_at) } : null);
          ticket.prs.push({ pr, proof, waitLane });
        });
        for (const ticket of map.tickets) {
          ticket.prs.sort((a, b) => a.pr.url.localeCompare(b.pr.url));
          const primary = ticket.prs.filter(({ pr }) => pr.state !== "merged" && pr.state !== "closed").sort((a, b) => ({ unavailable: 0, blocked: 1, ready: 2, merged: 3, closed: 4 })[a.pr.state] - ({ unavailable: 0, blocked: 1, ready: 2, merged: 3, closed: 4 })[b.pr.state])[0];
          ticket.pr = primary?.pr ?? null;
          ticket.proof = primary?.proof ?? null;
          ticket.waitLane = primary?.waitLane ?? null;
        }
        attachPathwaysPreflight(map, issues.slice(1) as PathwaysIssue[]);
        map.ahead = pathwaysAhead(map);
        const retroLibrary = join(projectsDir(), slug, "library");
        let retroDoc: string | null = null;
        if (existsSync(retroLibrary)) retroDoc = readdirSync(retroLibrary).filter((name) => /retro/i.test(name) && /\.md$/i.test(name)).sort()[0] ?? null;
        const retro = { ...summarizePathwaysRetro(map, retroDecisions(decisions), Date.now()), doc: retroDoc ? join(retroLibrary, retroDoc) : null, hostId: retroDoc ? await onlyHost().catch(() => null) : null };
        return { error: null, map, retro };
      } catch (error) {
        if (error instanceof LinearRequestError) {
          if (error.status === 401 || error.status === 403) {
            return failure(`Linear rejected linearApiKey (HTTP ${error.status}). Update linearApiKey in Orchestrator plugin settings, then click Refresh.`, "auth");
          }
          if (error.status === 429) {
            const wait = error.retryAfter ? `about ${error.retryAfter}s` : "a minute";
            return failure(`Linear rate limit reached (HTTP 429). Wait ${wait} before clicking Refresh.`, "rate-limit");
          }
          if (error.status != null && error.status >= 500) {
            return failure(`Linear returned a server error (HTTP ${error.status}). Try Refresh again shortly.`, "server");
          }
          if (error.graphql !== null) {
            const detail = error.graphql ? `: ${error.graphql}` : "";
            return failure(`Linear GraphQL error${detail}. Check linearProjectId ("${linearProjectId}") in ${recordRel} and linearApiKey permissions in Orchestrator settings.`, "graphql");
          }
          return failure(`Linear request failed (HTTP ${error.status}). Check your connection and click Refresh.`, "network");
        }
        if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
          return failure("Linear request timed out after 12s. Check Linear status or your connection, then click Refresh.", "timeout");
        }
        return failure("Linear request failed (network error). Check your connection and click Refresh.", "network");
      } };
      return pathwaysSnapshots.view(slug, refresh ?? false, read, source.key);
    },
    feed({ cursor, filter }) {
      return engine.feed({ cursor, filter }, feedPrompts);
    },
    feedThread({ about, before }) {
      return engine.feedThread(about, before);
    },
    cosLine({ before }) {
      return engine.cosLine(before);
    },
    directHistory({ slug, before, limit }) {
      return engine.directHistory(slug, before ?? null, limit ?? 30);
    },
    searchCards({ q }) {
      return engine.searchAnswered(q);
    },
    workBoard({ since, project }) {
      return engine.workBoard({ since: since ?? null, project: project ?? null });
    },
    async boardSince(input) {
      return sinceRead(db, engine, await boardSince.cache(), cfg.githubLogin, input);
    },
    plans(): Plans {
      const statuses = engine.leadStatuses();
      const cols = engine.taskColumns([...statuses.values()].flatMap((s) => s.steps.flatMap((x) => (x.id ? [x.id] : []))));
      return [...statuses].map(([slug, s]) => ({ slug, at: s.updatedAt, plan: planOf(s, (id) => cols.get(id) ?? null) }));
    },
    boardShipped({ project }) {
      return engine.boardShipped(project);
    },
    viewPrefs() {
      return withPrefs((prefs) => ({ next: prefs, result: viewPrefsSchema.parse(prefs) }));
    },
    async whatsLeft({ projects }) {
      const data = await withPrefs((prefs, at) => {
        const snapshot = snapshotLooks(prefs, projects, at);
        const since = new Map(snapshot.projects.map(([slug, from]) => [slug, from]));
        const data = readWhatsLeft(db, { projects: [...since.keys()], since, reviewers: NO_REVIEWERS });
        if (data.focus.length) data.shown = receipts.issue({ at, projects: snapshot.projects.filter(([slug]) => data.focus.includes(slug)) });
        return { next: prefs, result: data };
      });
      return data.open.some((p) => p.wait.kind === "review") ? withReviewers(data, await openPrs.reviewers()) : data;
    },
    async projectHistory({ slug }) {
      const ids = engine.projectThreadIds(slug);
      await Promise.all(
        ids
          .filter((id) => !providerOf.has(id))
          .map(async (id) => {
            const t = (await bb.sdk.threads.get({ threadId: id }).catch(() => null)) as { providerId?: string } | null;
            providerOf.set(id, t?.providerId ?? null);
          }),
      );
      return engine.projectHistory(slug, providerOf);
    },
    projectOrder(): ProjectOrder {
      return engine.orderedProjects().map((p) => ({ slug: p.slug, monType: engine.accentType(p.slug) }));
    },
    projectOrderPref(): ProjectOrderPref {
      return engine.projectOrderPref();
    },
    projectOrderPreviews(): ProjectOrderPreviews {
      return engine.projectOrderPreviews();
    },
    outputs(): Outputs {
      return engine.outputs().map((o) => ({ id: o.id, title: o.title, kind: o.kind, path: o.path, url: o.url, hostId: o.hostId, note: o.note, project: o.project, author: o.author, at: o.at, gone: o.path !== null && !existsSync(o.path) }));
    },
    deliverableFolders(): DeliverableFolders {
      return engine.deliverableFolders();
    },
    deliverables(): DeliverableRows {
      return deliverableRows(engine);
    },
    deliverable({ id }) {
      return deliverableWhole(engine, id);
    },
    deliverableIndex() {
      return deliverableIndex(engine);
    },
  }), onSlowRead));

  // bb's "local" auth lets a request with no Origin through; this also wants the page's own origin and a same-origin fetch.
  const appUrls = (): string[] => {
    const urls: (string | null)[] = [];
    try {
      urls.push(bb.server.experimental_appUrl);
      urls.push(bb.server.loopbackBaseUrl);
    } catch {
    }
    return urls.filter((u): u is string => !!u);
  };
  const notFromScreens = (c: { req: { url: string; header(name: string): string | undefined } }) =>
    writeOriginProblem({ origin: c.req.header("origin"), secFetchSite: c.req.header("sec-fetch-site"), requestUrl: c.req.url, appUrls: appUrls() });
  await registerVoice(bb, { engine, ownerName: () => cfg.ownerName, originProblem: (h) => writeOriginProblem({ ...h, appUrls: appUrls() }) });
  bb.http.route("POST", "/action-timing", async (c) => {
    if (notFromScreens(c)) return c.json({ ok: false }, 403);
    const sample = z.strictObject({
      kind: z.enum(["answer", "defer", "return", "approve", "changes", "reply", "ack"]),
      collapseMs: z.number().int().nonnegative().nullable(),
      writeMs: z.number().int().nonnegative(),
    });
    const samples = z.array(sample).max(32).safeParse(await c.req.json());
    if (!samples.success) return c.json({ ok: false }, 400);
    for (const row of samples.data) bb.log.info(`owner-action ${row.kind} collapseMs=${row.collapseMs} writeMs=${row.writeMs}`);
    return c.json({ ok: true });
  });
  const write = <S extends z.ZodTypeAny>(path: string, schema: S, fn: (body: z.infer<S>, key?: string) => unknown, patch?: (body: z.infer<S>, result: unknown) => unknown) =>
    bb.http.route("POST", path, async (c) => {
      const why = notFromScreens(c);
      if (why) return c.json({ ok: false, error: { kind: "forbidden", message: `writes come only from the app's screens (${why})` } }, 403);
      let body: z.infer<S>;
      try {
        body = schema.parse(await c.req.json());
      } catch (e) {
        return c.json({ ok: false, error: { kind: "invalid", message: errText(e) } }, 400);
      }
      try {
        const started = performance.now();
        const result = await fn(body, c.req.header("idempotency-key"));
        if (!patch) {
          void flush();
          return c.json({ ok: true, result: result ?? null });
        }
        const written = performance.now();
        let update: unknown;
        try {
          update = patch(body, result);
        } catch {
          bb.log.warn("Owner action committed without its read patch");
        }
        const patched = performance.now();
        void flush();
        const serverTiming = `handler;dur=${(written - started).toFixed(1)}, patch;dur=${(patched - written).toFixed(1)}, flush;dur=${(performance.now() - patched).toFixed(1)}`;
        return c.json({ ok: true, result: result ?? null, patch: update }, 200, { "Server-Timing": serverTiming });
      } catch (e) {
        const kind = e instanceof EngineError ? e.kind : "error";
        return c.json({ ok: false, error: { kind, message: errText(e) } }, kind === "conflict" ? 409 : kind === "not_found" ? 404 : 422);
      }
    });

  const screenWrite = <S extends z.ZodTypeAny>(
    path: string,
    schema: S,
    fn: (body: z.infer<S>) => string | number | { id: string; threadId: string | null },
    patch?: (body: z.infer<S>, result: unknown) => unknown,
  ) =>
    write(
      path,
      schema,
      (body, key) => {
        if (!key) return fn(body);
        if (!/^[0-9a-f]{32}$/.test(key)) throw new EngineError("invalid", "Invalid write key");
        return tx(db, () => {
          const prior = db.prepare("SELECT result FROM owner_write_receipts WHERE path = ? AND key = ?").get(path, key) as { result: string } | undefined;
          if (prior) return JSON.parse(prior.result);
          const result = fn(body);
          db.prepare("INSERT INTO owner_write_receipts(path, key, result, created_at) VALUES (?, ?, ?, ?)").run(path, key, JSON.stringify(result), Date.now());
          return result;
        });
      },
      patch,
    );

  // A code the owner pastes: written to a 0600 file, never into the decision.
  const keepSecret = (id: string, rev: number, value: string, via: "desktop" | "phone" | "voice", typed: boolean) => {
    if (engine.decision(id)?.rev !== rev) throw new EngineError("conflict", "This card has changed");
    const dir = join(stateDir(), "secrets");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const file = join(dir, `${id.replace(/[^\w-]/g, "")}.txt`);
    writeFileSync(file, value.trim(), { mode: 0o600, flag: "wx" });
    try {
      return engine.personSecret(id, rev, file, via, typed).rev;
    } catch (e) {
      rmSync(file, { force: true });
      throw e;
    }
  };
  write(WRITES.pathwaysDecision, pathwaysDecisionSubmitBody, (b) => {
    const lead = engine.agentByAddress(`lead:${b.slug}`);
    if (!lead || lead.role !== "lead" || lead.project !== b.slug) throw new EngineError("not_found", "Live project lead not found");
    const prior = engine.decisionByRequestKey(lead.address, pathwaysDecisionKey(b.ticketId, b.question));
    if (prior) return prior.id;
    const project = engine.project(b.slug);
    const snapshot = pathwaysSnapshots.peek(b.slug);
    const source = pathwaysSource(b.slug);
    if (snapshot && (source.error || (snapshot.sourceKey ?? "default") !== source.key)) throw new EngineError("conflict", "The project's Linear link changed; refresh Pathways");
    const snapshotMap = snapshot?.value.map;
    if (snapshotMap?.source === "orchestrator") throw new EngineError("bad_state", "Decision drafts are only supported for Linear maps");
    const ticket = snapshotMap?.tickets.find((item) => item.identifier === b.ticketId);
    if (!project || !ticket) throw new EngineError("not_found", "Project or ticket not found; refresh Pathways");
    if (ticket.readiness.state !== "needs decision" && ticket.displayState !== "blocked") throw new EngineError("bad_state", "Ticket has no recorded decision blocker");
    const draft = draftPathwaysDecision(ticket);
    if (b.question !== draft.question) throw new EngineError("conflict", "Ticket question changed; refresh Pathways");
    draft.options = b.options;
    const live = structuredClone(snapshotMap!);
    // The snapshot keeps no descriptions, so a card the description named at load is carried by its id.
    const named = ticket.decision.cardId ? [{ identifier: ticket.identifier, description: `Decision card: ${ticket.decision.cardId}` } as PathwaysIssue] : [];
    linkPathwaysDecisions(live, named, pathwaysCards(b.slug));
    const now = live.tickets.find((item) => item.identifier === b.ticketId)!.decision;
    if (now.state === "ambiguous") throw new EngineError("conflict", `${b.ticketId} is already linked to more than one decision card; refresh Pathways`);
    if (now.waiting) throw new EngineError("conflict", `${b.ticketId} already has a decision card waiting (${now.cardId}); refresh Pathways`);
    const id = submitPathwaysDecision(draft, { existing: (key) => engine.decisionByRequestKey(lead.address, key)?.id ?? null, create: (key, value) => engine.ask(lead, { title: value.title, question: value.question, context: value.context, options: value.options, key }).id });
    pathwaysSnapshots.markStale(b.slug);
    return id;
  });
  const projectPatch = (project: string | null) => (project ? { project, trail: projectTrails(db, [project]).get(project) } : {});
  const reviewPatch = ({ id }: { id: string }) => {
    const d = engine.deliverable(id)!;
    return { reviewId: id, reviewRev: d.rev, cardId: d.board?.card, review: { state: d.state, feedback: d.feedback.at(-1), updatedAt: d.updatedAt, next: engine.deliverableNext(d) } };
  };
  const cardPatch = ({ id }: { id: string }, rev: unknown) => {
    const decision = engine.decision(id);
    const linked = decision?.orchestrator.board_review;
    const reviewed = linked && decision?.answer && engine.deliverable(linked.deliverable)?.rev === linked.rev;
    return { rev, deferredUntil: decision?.deferred?.until ?? null, ...projectPatch(decision?.project ?? null), ...(reviewed ? reviewPatch({ id: linked.deliverable }) : {}) };
  };
  screenWrite(
    WRITES.answer,
    answerBody,
    (b) =>
      b.option === null && looksLikeCode(b.text) ? keepSecret(b.id, b.rev, b.text!, b.via, true) : engine.personAnswer(b.id, b.rev, b.option, b.text, b.via, b.supersedes).rev,
    cardPatch,
  );
  screenWrite(WRITES.secret, secretBody, (b) => keepSecret(b.id, b.rev, b.value, b.via, false), cardPatch);
  screenWrite(
    WRITES.defer,
    deferBody,
    (b) => {
      const p = presets(b.zone, Date.now()).find((x) => x.id === b.preset);
      if (!p) throw new EngineError("invalid", `preset ${b.preset} isn't offered now`);
      return engine.personDefer(b.id, b.rev, b.preset, p.until ? Date.parse(p.until) : null, b.via).rev;
    },
    cardPatch,
  );
  screenWrite(WRITES.ownerAction, ownerActionBody, (b) => engine.recordOwnerAction(b), (b) => ({ ownerAction: ownerActionRow(db, b.id) }));
  screenWrite(WRITES.return, returnBody, (b) => engine.personReturn(b.id, b.rev).rev, cardPatch);
  write(WRITES.ruleAdd, ruleAddBody, (b) =>
    engine.addRule({ text: b.text, project: b.project || null, kinds: b.kinds, expiresAt: b.expiresInDays ? Date.now() + b.expiresInDays * 86_400_000 : null, source: b.source }).id,
  );
  write(WRITES.ruleRevoke, ruleRevokeBody, (b) => engine.revokeRule(b.id));
  write(WRITES.profileSave, profileSaveBody, async (b) => {
    const { clean, warnings } = await validateProfileForSave(b);
    return { profile: engine.saveProfile(clean, "person"), warnings };
  });
  write(WRITES.profileDelete, profileDeleteBody, (b) => engine.deleteProfile(b.name, "person"));
  write(WRITES.jobMapSet, jobMapSetBody, (b) => engine.setJobMapping(b.job, b.profile, "person", b.fallbacks));
  write(WRITES.jobMapDelete, jobMapDeleteBody, (b) => engine.deleteJobMapping(b.job, "person"));
  write(WRITES.wakeRuleTier, wakeRuleTierBody, (b) => engine.setWakeRuleTier(b.kind, b.tier, "person"));
  write(WRITES.wakeRuleWindow, wakeRuleWindowBody, (b) => engine.setWakeWindowMinutes(b.lowWindowMinutes, "person"));
  write(WRITES.wakeRuleProposal, wakeRuleProposalDecisionBody, (b) => engine.decideWakeRuleProposal(b.id, b.decision, "person"));
  write(WRITES.wakeRuleReset, wakeRuleResetBody, () => engine.resetWakeRules("person"));
  write(OPEN_PRS_POST, openPrsPostBody, (b) => openPrs.post(b.key));
  write(OPEN_PRS_COPIED, openPrsCopiedBody, (b) => openPrs.copied(b));
  write(REVIEW_QUEUE_WRITE, queueActionSchema, (b) => reviewQueue.act(b));
  write(MULTIPLAYER_WRITES.add, boardAddBody, (b) => guard(() => multiplayer.addBoard(b)));
  write(MULTIPLAYER_WRITES.remove, boardRemoveBody, (b) => guard(() => multiplayer.removeBoard(b.id)));
  write(WRITES.resend, resendBody, (b) => engine.resend(b.id).id);
  write(WRITES.priority, priorityBody, (b) => engine.setPriority(b.slug, b.priority));
  write(WRITES.hold, holdBody, (b) => engine.setHold(b.slug, b.held));
  write(WRITES.projectOrder, projectOrderSetBody, (b) => engine.setProjectOrder(b.mode, b.slugs ?? []));
  write(WRITES.boardMove, boardMoveBody, (b) => engine.boardMove(b.task, b.to));
  write(WRITES.viewPref, viewPrefBody, (b) => withPrefs((was, now) => {
    if ("focusPick" in b) {
      const { slug, selected } = b.focusPick;
      const picked = was.focus.includes(slug);
      if (picked === selected || (selected && (was.focus.length >= FOCUS_MAX || !isLiveFocusProject(slug)))) {
        return { next: was, result: { rev: was.rev } };
      }
      const focus = selected ? [...was.focus, slug] : was.focus.filter((p) => p !== slug);
      const rev = was.rev + 1;
      return { next: { ...was, focus, looks: ensureLooks(was.looks, focus, now), rev }, result: { rev } };
    }
    const rev = was.rev + 1;
    const next =
      "projectsView" in b
        ? { ...was, projectsView: b.projectsView, rev }
        : "boardGroup" in b
          ? { ...was, boardGroup: b.boardGroup, rev }
          : "lanes" in b
            ? { ...was, boardLanes: b.lanes, rev }
            : { ...was, boardFolds: { ...was.boardFolds, [b.board]: b.folded }, rev };
    return { next, result: { rev } };
  }));
  write(WRITES.whatsLeftShown, z.object({ shown: z.string().max(2048) }).strict(), ({ shown }) => {
    const receipt = receipts.verify(shown);
    if (!receipt) return false;
    return withPrefs((prefs, now) => {
      const { looks, accepted } = shownLooks(prefs, receipt, now);
      return { next: looks === prefs.looks ? prefs : { ...prefs, looks }, result: accepted };
    });
  });
  write(WRITES.directMessage, directMessageBody, (b) => engine.ownerMessage(b.slug, b.text, b.followUp ?? null, b.images ?? [], b.about ?? null, b.task ?? null).id);
  write(WRITES.feedSeen, feedSeenBody, (b) => engine.markFeedSeen(b.upTo));
  write(WRITES.feedResend, feedResendBody, (b) => engine.resendOwner(b.id).id);
  // Only the branch and the size are logged, never the bytes.
  const keepImage = async (to: string, threadId: string, b: { name: string; data: string }) => {
    const bytes = Buffer.from(b.data, "base64");
    if (bytes.length > MAX_IMAGE_BYTES) throw new EngineError("invalid", `an image is at most ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
    const mime = sniff(bytes);
    if (!mime) throw new EngineError("invalid", "not a png, jpeg, gif or webp image");
    const name = safeName(b.name, mime);
    let kept: { path: string; sourceProject: string | null } | null = null;
    let why = "";
    try {
      const projectId = ((await bb.sdk.threads.get({ threadId })) as { projectId?: string }).projectId;
      if (!projectId) why = "no bb project";
      else {
        const up = await bb.sdk.projects.attachments.upload({ projectId, clientFile: new Uint8Array(bytes), filename: name, mimeType: mime });
        if (up?.path && isAbsolute(up.path)) kept = { path: up.path, sourceProject: projectId };
        else why = "no absolute path";
      }
    } catch (e) {
      why = errText(e).slice(0, 200);
    }
    if (!kept) {
      const dir = join(stateDir(), "direct-images");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, `${Date.now()}-${randomUUID().slice(0, 8)}-${name}`);
      writeFileSync(path, bytes, { mode: 0o600 });
      kept = { path, sourceProject: null };
    }
    bb.log.info(`direct image for ${to}: ${bytes.length} bytes, ${kept.sourceProject ? "bb attachments" : `own folder (${why})`}`);
    return { name, mime, size: bytes.length, path: kept.path, sourceProject: kept.sourceProject };
  };
  write(WRITES.directImage, directImageBody, async (b) => {
    const lead = engine.agentByAddress(`lead:${b.slug}`);
    if (!lead) throw new EngineError("bad_state", `${b.slug} has no live lead: start it first`);
    return engine.addDirectImage(b.slug, await keepImage(b.slug, lead.threadId, b));
  });
  write(WRITES.cosImage, cosImageBody, async (b) => {
    const cos = engine.liveAt("cos");
    if (!cos) throw new EngineError("not_found", "No Chief of Staff is running: start it from the Projects tab");
    return engine.addCosImage(await keepImage("cos", cos.threadId, b));
  });
  write(WRITES.directSeen, directSeenBody, (b) => engine.markDirectSeen(b.slug, b.upTo));
  write(WRITES.outputRemove, outputRemoveBody, (b) => engine.removeOutput(b.id));
  write(WRITES.pin, pinBody, async (b) => engine.pin(b.slug, b.target, { title: b.title ?? null, by: "owner" }, await pinPlace(b.slug)).pin.id);
  write(WRITES.unpin, unpinBody, (b) => engine.unpinDoc(b.id, { by: "owner" }).id);
  screenWrite(WRITES.approve, approveBody, (b) => engine.personApprove(b.id, b.rev, b.note, b.next ?? null).rev, reviewPatch);
  screenWrite(WRITES.requestChanges, requestChangesBody, (b) => engine.personRequestChanges(b.id, b.rev, b.text).rev, reviewPatch);
  write(WRITES.projectMode, projectModeBody, (b) => engine.setMode(b.slug, b.mode, "person").mode);
  write(WRITES.watchAdd, watchAddBody, (b) => engine.watchAdd(null, b));
  write(WRITES.watchRetarget, watchRetargetBody, (b) => engine.watchRetarget(null, b.id, { pr: b.pr ?? null, when: b.when ?? null }));
  write(WRITES.watchMove, watchMoveBody, (b) => engine.watchMove(null, b.id, b.to));
  write(WRITES.watchDrop, watchDropBody, (b) => engine.watchDrop(null, b.id));
  write(WRITES.scopeThread, scopeThreadBody, (b) => engine.ownerScopeThread(b.threadId, { task: b.task ?? null, name: b.name ?? null }).task.id);
  write(WRITES.unscopeThread, unscopeThreadBody, (b) => engine.ownerUnscopeThread(b.threadId)?.id ?? null);
  // Read-only, so bb's "local" auth guards it (a same-origin <img>/<video> sends no Origin); never HTML or SVG, nothing sniffed or run.
  bb.http.route("GET", GUIDE_IMAGE, () => new Response(readFileSync(join(PLUGIN_DIR, GUIDE_IMAGE)), { headers: { "content-type": "image/png" } }));
  bb.http.route("GET", PROOF_ROUTE, async (c) => {
    let f: ReturnType<typeof engine.proofFile>;
    try {
      const output = c.req.query("output");
      f = output ? engine.outputFile(output) : engine.proofFile(String(c.req.query("id") ?? ""));
    } catch (e) {
      return c.json({ ok: false, error: { kind: e instanceof EngineError ? e.kind : "error", message: errText(e) } }, 404);
    }
    const headers: Record<string, string> = {
      "content-type": f.contentType,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "private, no-cache",
    };
    try {
      if (f.maxBytes !== null) {
        const fd = openSync(f.path, "r");
        try {
          const buf = Buffer.alloc(Math.min(statSync(f.path).size, f.maxBytes));
          const n = readSync(fd, buf, 0, buf.length, 0);
          return new Response(buf.subarray(0, n), { headers });
        } finally {
          closeSync(fd);
        }
      }
      const size = statSync(f.path).size;
      headers["accept-ranges"] = "bytes";
      const m = /^bytes=(\d*)-(\d*)$/.exec((c.req.header("range") ?? "").trim());
      let start = 0;
      let end = size - 1;
      let status = 200;
      if (m && (m[1] || m[2])) {
        if (m[1]) {
          start = Number(m[1]);
          end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
        } else {
          start = Math.max(0, size - Number(m[2]));
        }
        if (start > end || start >= size) return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
        status = 206;
        headers["content-range"] = `bytes ${start}-${end}/${size}`;
      }
      headers["content-length"] = String(size === 0 ? 0 : end - start + 1);
      const body = size === 0 ? null : (Readable.toWeb(createReadStream(f.path, { start, end })) as unknown as BodyInit);
      return new Response(body, { status, headers });
    } catch (e) {
      return c.json({ ok: false, error: { kind: "error", message: errText(e) } }, 500);
    }
  });
  bb.http.route("POST", WRITES.archive, async (c) => {
    const why = notFromScreens(c);
    if (why) return c.json({ ok: false, error: { kind: "forbidden", message: `writes come only from the app's screens (${why})` } }, 403);
    try {
      const b = archiveBody.parse(await c.req.json());
      engine.archivable(b.threadId);
      const r = await bb.sdk.threads.archive({ threadId: b.threadId });
      engine.boardAdd("archived", "person", null, `Archived ${b.threadId}`, `bb archived: ${r.archivedThreadIds.join(", ")}. Its worktree goes after bb's grace period; the branch stays.`, b.threadId);
      return c.json({ ok: true, result: r.archivedThreadIds });
    } catch (e) {
      const kind = e instanceof EngineError ? e.kind : "error";
      return c.json({ ok: false, error: { kind, message: errText(e) } }, kind === "forbidden" ? 403 : 422);
    }
  });

  const BRIEF_DIR = join(PLUGIN_DIR, "briefs");
  type BbProject = { id: string; name: string; sources?: { hostId: string; path: string; isDefault?: boolean }[] };

  async function onlyHost(): Promise<string> {
    const hosts = (await bb.sdk.hosts.list()).filter((h) => h.status === "connected" && h.lifecycle.phase === "active");
    if (hosts.length !== 1) throw new EngineError("bad_state", `can't tell which machine to create the bb project on: ${hosts.length} connected hosts`);
    return hosts[0]!.id;
  }

  async function bbProjectFor(path: string): Promise<{ projectId: string; hostId: string }> {
    for (const p of (await bb.sdk.projects.list()) as unknown as BbProject[]) {
      const src = p.sources?.find((s) => samePath(s.path, path));
      if (src) return { projectId: p.id, hostId: src.hostId };
    }
    return createBbProject(path, await onlyHost());
  }

  type SpawnEnvironment = Parameters<typeof bb.sdk.threads.spawn>[0]["environment"];

  async function cliWorkerPlacement(projectId: string, parentId?: string): Promise<{ hostId: string; environment: SpawnEnvironment }> {
    const project = await bb.sdk.projects.get({ projectId });
    const parent = parentId ? await bb.sdk.threads.get({ threadId: parentId }) : null;
    const liveParent = parent && parent.archivedAt === null ? parent : null;
    const personal = project.kind === "personal";
    if (liveParent?.projectId === projectId) {
      if (!liveParent.environmentId) throw new EngineError("bad_state", "cannot determine the parent thread's machine");
      const { hostId } = await bb.sdk.environments.get({ environmentId: liveParent.environmentId });
      const workspace = personal ? { type: "personal" as const } : { type: "unmanaged" as const, path: null };
      return { hostId, environment: { type: "host", hostId, workspace } };
    }

    const { primaryHostId } = await bb.sdk.system.config();
    if (personal) {
      if (!primaryHostId) throw new EngineError("bad_state", "cannot determine the personal project's machine");
      return { hostId: primaryHostId, environment: { type: "host", hostId: primaryHostId, workspace: { type: "personal" } } };
    }

    let source = project.sources.find((s) => s.hostId === primaryHostId);
    if (!source) {
      const persistentHosts = new Set((await bb.sdk.hosts.list()).filter((h) => h.type === "persistent" && !["removing", "destroyed"].includes(h.lifecycle.phase)).map((h) => h.id));
      source = project.sources.filter((s) => persistentHosts.has(s.hostId))
        .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.createdAt - b.createdAt || a.id.localeCompare(b.id))[0];
    }
    if (!source) throw new EngineError("bad_state", "cannot determine the project's checkout machine");

    const { hostId, path } = source;
    if (!liveParent) {
      const branches = await bb.sdk.projects.branches({ projectId, hostId, limit: "1" });
      if (branches.checkout.kind !== "branch" && !branches.defaultWorktreeBaseBranch) {
        return { hostId, environment: { type: "provider", environmentProviderId: "project-checkout", machine: { type: "existing", hostId }, inputs: { path } } };
      }
    }
    return { hostId, environment: { type: "host", hostId, workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } } };
  }

  async function workerRepoTarget(slug: string, requested: string, hostId: string): Promise<{ path: string; projectId?: string }> {
    const folder = projectFolder(projectFolders(), slug);
    const repos = folder ? parseRepos(readFileSync(join(folder, "PROJECT.md"), "utf8")) : [];
    const allowed = repos.map((r) => resolvePath(r.path));
    const allowedText = `Allowed repos: ${allowed.join(", ") || "none"}`;
    const invalid = () => new EngineError("invalid", `repo must resolve to an absolute path listed under ## Repos in PROJECT.md. ${allowedText}`);
    if (!isAbsolute(requested) || !allowed.includes(resolvePath(requested))) throw invalid();

    const canonical = async (path: string) => (await bb.sdk.hosts.directory({ hostId, path })).directory;
    const repo = await canonical(requested).catch((e: unknown) => {
      throw new EngineError("bad_state", `cannot read repo ${requested} on the lead's machine: ${errText(e)}. ${allowedText}`);
    });
    const listed = repos.find((r) => resolvePath(r.path) === repo);
    if (!listed || (listed.path !== requested && await canonical(listed.path).catch(() => null) !== repo)) throw invalid();

    const projects = (await bb.sdk.projects.list()) as unknown as BbProject[];
    const matches = projects.flatMap((p) => (p.sources ?? []).filter((s) => resolvePath(s.path) === repo).map((s) => ({ ...s, projectId: p.id })));
    const local = matches.find((s) => s.hostId === hostId);
    if (local) {
      if (local.path !== requested && await canonical(local.path).catch(() => null) !== repo) {
        throw new EngineError("bad_state", `bb project source ${local.path} no longer resolves to ${repo}. ${allowedText}`);
      }
      return { path: repo, projectId: local.projectId };
    }
    if (matches.length) throw new EngineError("bad_state", `repo ${repo} is in a bb project on a different machine from the lead. ${allowedText}`);
    return { path: repo };
  }

  async function createBbProject(path: string, hostId: string): Promise<{ projectId: string; hostId: string }> {
    try {
      const p = await bb.sdk.projects.create({ name: basename(path), source: { type: "local_path", hostId, path } });
      engine.boardAdd("notice", "orchestrator", null, `Created bb project ${p.name}`, `For ${path} (${p.id}).`, null);
      return { projectId: p.id, hostId };
    } catch (e) {
      throw new EngineError("bad_state", `no bb project has ${path} as its folder, and bb refused to create one: ${errText(e)}`);
    }
  }

  async function homeProject(): Promise<{ projectId: string; hostId: string }> {
    const id = cfg.homeProjectId.trim();
    if (!id) return bbProjectFor(stateDir());
    const p = (await bb.sdk.projects.get({ projectId: id })) as unknown as BbProject;
    const src = p.sources?.find((s) => s.isDefault) ?? p.sources?.[0];
    if (!src) throw new EngineError("bad_state", `the home project ${id} has no folder on a machine`);
    return { projectId: p.id, hostId: src.hostId };
  }

  async function spawnStarted(p: { role: Role; project: string | null; projectId: string; hostId: string; folder: string; prompt: string; title: string; provider: string; model: string; reasoning: string; by: StartedBy }): Promise<Agent> {
    const roleProfile = p.role === "cos" ? engine.profileForJob("cos") : null;
    const selection = roleProfile
      ? await profileSelection(bb.sdk.providers, { hostId: p.hostId, projectId: p.projectId }, roleProfile, {}, { warn: (m) => bb.log.warn(m) })
      : await spawnSelection(bb.sdk.providers, { hostId: p.hostId, projectId: p.projectId }, p, { defaults: p.role === "thread" ? undefined : START_DEFAULTS[p.role], warn: (m) => bb.log.warn(m) });
    const model = roleProfile ? (selection.model ?? roleProfile.model) : p.model;
    const reasoning = roleProfile ? (selection.reasoningLevel ?? "") : p.reasoning;
    const body = {
      projectId: p.projectId,
      environment: { type: "host", hostId: p.hostId, workspace: { type: "unmanaged", path: p.folder } },
      prompt: p.prompt,
      title: p.title,
      ...selection,
      pluginMetadata: { role: p.role, project: p.project, ...spawnProfileMetadata({ profile: roleProfile, job: roleProfile ? p.role : null }) },
    } as SpawnArgs;
    if (await keyedCore) {
      const address = addressFor(p.role, p.role === "lead" ? p.project : null);
      const it = engine.intentBegin({ key: intentKey(address), kind: "start", body, address, slot: null, lead: p.by === "cos" ? "cos" : null, context: { role: p.role, project: p.project, projectId: p.projectId, by: p.by, model, reasoning, folder: p.folder } });
      const r = await intents.run(it.key, true);
      if (r.state === "done") return engine.agentByThread(engine.intent(it.key)!.threadId!)!;
      throw new EngineError("bad_state", r.state === "pending" ? `${address}'s start is pending: bb hasn't confirmed it yet. It is retried on its own, and the CoS gets a message when it settles; don't start it again.` : r.note);
    }
    const t = await plainSpawn(body);
    try {
      const a = engine.registerStarted(t.id, p.role, p.project, p.by);
      seedFreshCompactCursor(t.id);
      if (a.role === "lead") engine.ensureProject(a.project!, p.projectId);
      engine.setEnvironment(t.id, (t as unknown as ThreadInfo).environmentId ?? null);
      await bb.sdk.threads.updatePluginMetadata({ threadId: t.id, set: { address: a.address, role: a.role } });
      void placeSections();
      engine.startedNotice(a, p.by, `Thread ${t.id} (${a.mon ? `${a.mon}, ` : ""}${model}${reasoning ? ` ${reasoning}` : ""}) in ${p.folder}.`, t.id);
      return a;
    } catch (e) {
      throw new EngineError("bad_state", `thread ${t.id} started but didn't register: ${errText(e)}. Give it its role with: bb orchestrator role set ${t.id} ${p.role}${p.project ? ` ${p.project}` : ""}`);
    }
  }

  let starting: Promise<unknown> = Promise.resolve();
  const oneAtATime = <T,>(fn: () => Promise<T>): Promise<T> => {
    const next = starting.then(fn, fn);
    starting = next.catch(() => {});
    return next;
  };
  const startRoute = <S extends z.ZodTypeAny>(path: string, schema: S, fn: (body: z.infer<S>, key?: string) => Promise<unknown>) =>
    bb.http.route("POST", path, async (c) => {
      const why = notFromScreens(c);
      if (why) return c.json({ ok: false, error: { kind: "forbidden", message: `writes come only from the app's screens (${why})` } }, 403);
      let body: z.infer<S>;
      try {
        body = schema.parse(await c.req.json());
      } catch (e) {
        return c.json({ ok: false, error: { kind: "invalid", message: errText(e) } }, 400);
      }
      try {
        const result = await oneAtATime(() => fn(body, c.req.header("idempotency-key")));
        void flush();
        return c.json({ ok: true, result: result ?? null });
      } catch (e) {
        const kind = e instanceof EngineError ? e.kind : "error";
        return c.json({ ok: false, error: { kind, message: errText(e) } }, kind === "conflict" ? 409 : kind === "not_found" ? 404 : 422);
      }
    });

  screenWrite(WRITES.cosMessage, cosMessageBody, ({ text, images = [], about }) => {
    const it = engine.ownerCosMessage(text, images, about ?? null);
    return { id: it.id, threadId: engine.liveAt("cos")?.threadId ?? null };
  });

  startRoute(WRITES.interactionAnswer, interactionAnswerBody, async ({ threadId, interactionId, answers }, key) => {
    if (key && !/^[0-9a-f]{32}$/.test(key)) throw new EngineError("invalid", "Invalid write key");
    if (key) {
      const prior = db.prepare("SELECT result FROM owner_write_receipts WHERE path = ? AND key = ?").get(WRITES.interactionAnswer, key) as { result: string } | undefined;
      if (prior) {
        reads.forget(threadId);
        changed([BB]);
        return JSON.parse(prior.result);
      }
    }
    if (!engine.agents().some((a) => a.threadId === threadId)) throw new EngineError("not_found", "That thread isn't one of the orchestrator's agents");
    let ix: RawInteraction;
    try {
      ix = (await bb.sdk.threads.interactions.get({ threadId, interactionId })) as unknown as RawInteraction;
    } catch {
      throw new EngineError("not_found", "That question is gone: the agent withdrew it or its turn ended");
    }
    if ((ix.status ?? "pending") !== "pending") throw new EngineError("conflict", "That question was already answered");
    if ((ix.kind ?? ix.payload?.kind) !== "user_question") throw new EngineError("bad_state", "Only questions can be answered here: open the thread");
    const checked = checkAnswers(toQuestions(ix.payload), answers);
    await bb.sdk.threads.interactions.resolve({ threadId, interactionId, resolution: { kind: "user_answer", answers: checked } });
    const result = { threadId };
    if (key) {
      db.prepare("INSERT OR IGNORE INTO owner_write_receipts(path, key, result, created_at) VALUES (?, ?, ?, ?)").run(
        WRITES.interactionAnswer,
        key,
        JSON.stringify(result),
        Date.now(),
      );
    }
    reads.forget(threadId);
    changed([BB]);
    return result;
  });

  type Archived = { slug: string; threads: number; archived: string[]; already: string[]; kept: Kept[] };

  async function archiveInFlight(slug: string): Promise<string[]> {
    const p = engine.project(slug);
    if (!p) throw new EngineError("not_found", `no project ${slug}`);
    if (p.archivedAt) throw new EngineError("bad_state", `${slug} is already archived`);
    const midTurn: { address: string; status: string }[] = [];
    const unread: { address: string; why: string }[] = [];
    for (const a of engine.agents().filter((x) => x.project === slug && (x.role === "lead" || x.role === "thread"))) {
      try {
        const t = await threadInfo(a.threadId);
        if (MID_TURN.includes(t.status)) midTurn.push({ address: a.address, status: t.status });
      } catch (e) {
        unread.push({ address: a.address, why: errText(e) });
      }
    }
    return inFlightLines({ midTurn, unread, ...engine.archiveInFlight(slug) });
  }

  /** What bb's archive of a thread would lose. Fails closed: a PR state that can't be read fresh keeps the worktree. */
  async function archiveFacts(threadId: string, precheckedWorktree?: Verdict): Promise<Facts> {
    const t = (await threadInfo(threadId)) as ThreadInfo & { archivedAt?: number | null };
    const archived = !!t.archivedAt;
    const none = { archived, status: t.status, worktree: null, worktreePath: null, openPr: null, prUnread: null };
    if (archived || !t.environmentId) return none;
    const env = (await bb.sdk.environments.get({ environmentId: t.environmentId })) as unknown as { path?: string | null; managed?: boolean };
    // bb removes only the folders it manages; the lead's own project folder is never one
    if (env.managed === false) return none;
    let openPr: string | null = null;
    let prUnread: string | null = null;
    try {
      await bb.sdk.plugins.callRpc({ pluginId: "bb--github-pr-status", method: "refresh", input: { environmentId: t.environmentId }, outputSchema: z.any() });
      const read = (await prFetch([t.environmentId]))[t.environmentId];
      if (!read) prUnread = "no reading";
      else if (read.outcome === "unavailable") prUnread = read.message ?? "unavailable";
      else if (read.outcome === "available" && !["merged", "closed"].includes(read.pullRequest.state)) openPr = read.pullRequest.url;
    } catch (e) {
      prUnread = errText(e);
    }
    return { archived, status: t.status, worktree: precheckedWorktree ?? (await worktreeOf(t.environmentId)), worktreePath: env.path ?? null, openPr, prUnread };
  }

  /** The unarchived threads, hidden ones too, that bb's archive of `threadId` would also archive. */
  async function bbDependents(threadId: string): Promise<string[]> {
    const live: Link[] = [];
    for (;;) {
      const page = (await bb.sdk.threads.list({ archived: false, includeHidden: true, limit: 200, offset: live.length })) as unknown as Link[];
      if (!page.length) break;
      live.push(...page);
    }
    return cascadeFrom(threadId, live, async (id) => {
      try {
        return (await bb.sdk.threads.get({ threadId: id })) as unknown as Link;
      } catch (e) {
        // only a deleted thread is not found, and bb deletes the threads under it with it: a dead end
        if ((e as { code?: string }).code === "thread_not_found" || /thread_not_found|Thread not found/i.test(errText(e))) return null;
        throw e;
      }
    });
  }

  /**
   * bb's archive of one thread. If it took anything else, all of it is unarchived at once (bb keeps a worktree it
   * unarchives within its grace period) and this throws, so the thread is kept.
   */
  async function archiveOnly(threadId: string, project: string | null): Promise<string[]> {
    const r = await bb.sdk.threads.archive({ threadId });
    const extra = r.archivedThreadIds.filter((id) => id !== threadId);
    if (!extra.length) return r.archivedThreadIds;
    const failed: string[] = [];
    // bb unarchives a lifecycle dependent only after its owner; its list has descendants first
    for (const id of [threadId, ...extra.reverse()]) await bb.sdk.threads.unarchive({ threadId: id }).catch((e: unknown) => failed.push(`${id} (${errText(e)})`));
    engine.boardAdd(
      "notice",
      "orchestrator",
      project,
      `bb's archive of ${threadId} took ${extra.length} more thread(s)`,
      failed.length ? `Unarchive these by hand before bb's grace period ends, or their worktrees go: ${failed.join(", ")}.` : `Unarchived ${threadId} and ${extra.join(", ")} at once.`,
      threadId,
    );
    throw new Error(`its archive took ${extra.join(", ")} too; ${failed.length ? `not unarchived: ${failed.join(", ")}` : "all unarchived at once"}`);
  }

  /** Both archive paths, once work in flight is ruled out or forced: retire in the engine, then archive in bb only what is safe. */
  async function archiveProjectSafely(slug: string, by: "person" | "cos", reason: string | null): Promise<Archived> {
    const agents = engine.agents().filter((a) => a.project === slug && (a.role === "lead" || a.role === "thread"));
    engine.archiveProject(slug, by);
    const paths = new Map<string, string | null>();
    const done = await settleInBb(
      agents.map((a) => ({ threadId: a.threadId, address: a.address, lead: a.role === "lead" })),
      {
        facts: async (c) => {
          const f = await archiveFacts(c.threadId);
          paths.set(c.threadId, f.worktreePath);
          return f;
        },
        dependents: bbDependents,
        archive: async (id) => {
          const kept = keepFiles(id, paths.get(id) ?? null);
          const ids = await archiveOnly(id, slug);
          engine.boardAdd("archived", "orchestrator", slug, `Archived ${id}`, `bb archived: ${ids.join(", ")}. The branch stays.${kept}`, id);
        },
        stop: async (id) => void (await bb.sdk.threads.stop({ threadId: id })),
        hide: async (id) => void (await bb.sdk.threads.update({ threadId: id, visibility: "hidden" })),
      },
    );
    const kept = done.kept.map(keptLine);
    engine.boardAdd(
      "notice",
      by,
      slug,
      `${slug}: ${done.archived.length} archived in bb, ${done.kept.length} kept`,
      `${reason ? `Why: ${reason}. ` : ""}Archived in bb: ${done.archived.join(", ") || "none"}.${kept.length ? ` Kept, stopped and hidden unless noted: ${kept.join("; ")}.` : ""}`,
      null,
    );
    engine.archiveNotices(slug, by === "cos" ? "cos" : "orchestrator", `${slug} is archived${reason ? ` (${reason})` : ""}: lead:${slug} and its threads are retired, so mail to them is closed.`, done.kept.filter((k) => k.worktree).map(keptLine));
    void flush();
    await pruneProjectSections();
    return { slug, threads: agents.length, ...done };
  }

  // Not refused: the owner's dialog lists what is in flight and offers to archive anyway.
  startRoute(WRITES.archiveProject, archiveProjectBody, async ({ slug, force }) => {
    const inFlight = await archiveInFlight(slug);
    if (inFlight.length && force !== true) return { slug, inFlight };
    return archiveProjectSafely(slug, "person", null);
  });

  startRoute(WRITES.restoreProject, restoreProjectBody, async ({ slug }) => {
    const a = await restoreLead(leadStart("person"), slug);
    return { threadId: a.threadId, address: a.address, mon: a.mon };
  });

  bb.agents.registerTool({
    name: "orch_archive_project",
    description: `CoS only: archive a project when ${O.name} says they are done with it; their words are the go, so don't ask again. Retires its lead and threads, closes their mail and its PR waits, withdraws its open cards, and moves it to Archived. In bb, a thread is archived only when nothing would be lost (clean worktree, branch in its base or pushed, a fresh PR read showing no open PR, and nothing else bb's archive of it would take); every other thread, and the lead while any child is left, is stopped and hidden with its worktree kept. Refused while any of its threads is mid-turn or its state can't be read, it has open PR waits, or a go was given and isn't carried out yet (a card its lead or threads asked, answered and not yet acked, or an approved plan with threads still to start, a spawn under way included); the refusal lists them. Unanswered cards don't block: they are withdrawn. force=true archives anyway (mid-turn threads are stopped). The other leads get one line; the Steward gets the kept worktrees. Reply to ${O.name} with what was archived and kept.`,
    presentation: { label: { pending: "Archiving a project", completed: "Archived a project" } },
    parameters: z.object({
      slug: z.string().max(80).describe("The project's slug"),
      reason: z.string().max(300).describe(`Why, in ${O.name}'s words`),
      force: z.boolean().optional().describe("Archive even with work in flight"),
    }),
    execute: async (p, { threadId }) => {
      try {
        const a = caller(threadId);
        if (a.role !== "cos") throw new EngineError("forbidden", "CoS only");
        const slug = String(p.slug ?? "").trim();
        if (!slug) throw new EngineError("invalid", "give slug: the project to archive");
        const r = await oneAtATime(async () => {
          const inFlight = await archiveInFlight(slug);
          if (inFlight.length && p.force !== true) throw new EngineError("bad_state", inFlightRefusal(slug, inFlight));
          return archiveProjectSafely(slug, "cos", String(p.reason ?? "").trim() || null);
        });
        const kept = r.kept.map(keptLine);
        return ok(
          `Archived ${slug}: ${r.threads} agent(s) retired. In bb, archived: ${r.archived.join(", ") || "none"}${r.already.length ? `; already archived: ${r.already.join(", ")}` : ""}. ${kept.length ? `Kept, stopped and hidden unless noted: ${kept.join("; ")}. The Steward has the list for cleanup.` : "Nothing kept."} The other leads were told. Bring it back with orch_restore_project(slug="${slug}").`,
        );
      } catch (e) {
        return fail(errText(e));
      }
    },
  });

  bb.agents.registerTool({
    name: "orch_restore_project",
    description: `CoS only: bring back an archived project, as ${O.name}'s "Bring back" on its Archived row does. Starts lead:<slug> in its project folder, told to read its newest handoff-*.md first; the project returns to the active list. Refused for a project that isn't archived, is on hold, or whose folder or repo is missing.`,
    presentation: { label: { pending: "Bringing a project back", completed: "Brought a project back" } },
    parameters: z.object({ slug: z.string().max(80).describe("The project's slug") }),
    execute: async (p, { threadId }) => {
      try {
        const a = caller(threadId);
        if (a.role !== "cos") throw new EngineError("forbidden", "CoS only");
        const slug = String(p.slug ?? "").trim();
        if (!slug) throw new EngineError("invalid", "give slug: the project to bring back");
        const lead = await oneAtATime(() => restoreLead(leadStart("cos"), slug));
        void flush();
        return ok(`Brought ${slug} back: ${lead.address} started (${lead.threadId}) and reads its newest handoff first.`);
      } catch (e) {
        return fail(errText(e));
      }
    },
  });

  const projectFolders = () => ({
    projectsDir: projectsDir(),
    memoryFolder: (slug: string) => memoryProjectsNow.get(slug),
  });
  const leadStart = (by: StartedBy): LeadStartPorts => ({
    engine,
    ...projectFolders(),
    memoryState,
    briefDir: BRIEF_DIR,
    owner: ownerWords(cfg.ownerName).name,
    bbProject: bbProjectFor,
    spawn: ({ slug, projectId, hostId, folder, prompt }) =>
      spawnStarted({ role: "lead", project: slug, projectId, hostId, folder, prompt, title: `Lead · ${projectDisplayName(slug) ?? projectTitle(slug)}`, provider: cfg.leadProvider, model: cfg.leadModel, reasoning: cfg.leadReasoning, by }),
  });

  startRoute(WRITES.startLead, startLeadBody, async ({ slug }) => {
    const a = await startLead(leadStart("person"), slug);
    return { threadId: a.threadId, address: a.address, mon: a.mon };
  });

  bb.agents.registerTool({
    name: "orch_start_lead",
    description: `CoS only: start lead:<slug>, exactly as ${O.name}'s Start lead button does. Refused when the project folder (<projects folder>/<slug>/PROJECT.md, or a memory project folder) is missing, its PROJECT.md names no repo under "## Repos" or that repo isn't on this machine, the project is on hold, or its lead is already running. ${O.Name}'s board shows "cos started lead:<slug>".`,
    presentation: { label: { pending: "Starting a lead", completed: "Started a lead" } },
    parameters: z.object({ slug: z.string().max(80).optional().describe("The project's slug, e.g. the folder name in the projects folder") }),
    execute: async (p, { threadId }) => {
      try {
        const a = caller(threadId);
        if (a.role !== "cos") throw new EngineError("forbidden", "CoS only");
        const slug = String(p.slug ?? "").trim();
        if (!slug) throw new EngineError("invalid", "give slug: the project to start the lead of");
        const lead = await oneAtATime(() => startLead(leadStart("cos"), slug));
        void flush();
        return ok(`Started ${lead.address} (${lead.threadId}${lead.mon ? `, ${lead.mon}` : ""}). ${O.Name}'s board shows "cos started ${lead.address}".`);
      } catch (e) {
        return fail(errText(e));
      }
    },
  });

  bb.agents.registerTool({
    name: "orch_new_project",
    description: `CoS only: create a project from a brief: its folder in the projects folder with PROJECT.md and the project record, and its row in Projects at the brief's priority. It does not start the lead (orch_start_lead does). Refused when a field is missing, the slug is taken (an existing folder, memory project or project, archived ones included), or the repo isn't an existing folder on this machine; a repo URL alone is refused (clone it first: this tool never clones). ${O.Name}'s board shows "cos created project <slug>".`,
    presentation: { label: { pending: "Creating a project", completed: "Created a project" } },
    parameters: z.object({
      brief: z
        .preprocess(
          fromJson,
          z.object({
            slug: z.string().optional().describe("lowercase letters, digits and -, at most 40"),
            title: z.string().optional().describe("The project's name, one line"),
            repo: z.string().optional().describe("The repo's absolute path on this machine (must exist)"),
            repo_url: z.string().optional().describe("Its remote URL, recorded in PROJECT.md"),
            base: z.string().optional().describe("The branch threads start from (default: the repo's default)"),
            goal: z.string().optional(),
            constraints: z.array(z.string()).or(z.string()).optional().describe("A list of one-line limits, or one per line"),
            priority: z.string().optional().describe("urgent | high | normal | low (default normal)"),
            mode: z.string().optional().describe(`scoping: ${O.name} settles its scope with the lead first on the project's card in Projects | active (default)`),
          }),
        )
        .optional()
        .describe("slug, title, repo, goal (needed); repo_url, base, constraints, priority, mode"),
    }),
    execute: async (p, { threadId }) => {
      try {
        const a = caller(threadId);
        if (a.role !== "cos") throw new EngineError("forbidden", "CoS only");
        if (!p.brief || typeof p.brief !== "object") throw new EngineError("invalid", "give brief: {slug, title, repo, goal, repo_url?, base?, constraints?, priority?, mode?}");
        const r = await oneAtATime(async () =>
          newProject({ engine, root: projectsDir(), record: projectRecord(), memoryFolder: (slug) => memoryProjectsNow.get(slug), now: Date.now(), by: "cos", autocompactPct: cfg.newProjectAutocompactPct, log: (m) => bb.log.warn(m) }, p.brief!),
        );
        void flush();
        return ok(`Created ${r.slug} (priority ${r.priority}${r.mode === "scoping" ? ", scoping mode" : ""}) in ${r.folder}: ${r.files.map((f) => basename(f)).join(", ")}. No lead yet: start it with orch_start_lead(slug="${r.slug}").`);
      } catch (e) {
        return fail(errText(e));
      }
    },
  });

  bb.agents.registerTool({
    name: "orch_project_mode",
    description: `CoS only: set a project's mode. scoping: its lead's cards and deliverables go only to the project's card in Projects (no triage for you, no standing rule; you get read-only copies), and its lead is told to start no build threads. active: the normal flow; what waits in scoping moves to Needs you and Deliverables. The lead's "Scoping done?" card, answered yes, sets active by itself.`,
    presentation: { label: { pending: "Setting a project's mode", completed: "Set a project's mode" } },
    parameters: z.object({
      slug: z.string().max(80).optional().describe("The project's slug"),
      mode: z.string().max(20).optional().describe("scoping | active"),
    }),
    execute: (p, { threadId }) =>
      run(threadId, (a) => {
        if (a.role !== "cos") throw new EngineError("forbidden", "CoS only");
        const slug = String(p.slug ?? "").trim();
        const mode = String(p.mode ?? "").trim();
        if (!slug || !mode) throw new EngineError("invalid", "give slug and mode (scoping | active)");
        if (!PROJECT_MODES.includes(mode as ProjectMode)) throw new EngineError("invalid", `mode is one of ${PROJECT_MODES.join(", ")}`);
        const before = engine.project(slug)?.mode;
        const r = engine.setMode(slug, mode as ProjectMode, "cos");
        if (before === r.mode) return `${slug} is already ${r.mode}; nothing changed.`;
        return `${slug} is ${r.mode} now.${r.mode === "scoping" ? ` Its lead's cards go to the project's card in Projects; you get read-only copies.` : " Its cards take the normal route; what waited in scoping moved to Needs you and Deliverables."}`;
      }),
  });

  startRoute(WRITES.roleStart, roleStartBody, async ({ role }) => {
    engine.checkStart(role, null);
    const folder = join(stateDir(), role);
    const prompt = loadBrief(BRIEF_DIR, role, { pokemon: introSentence(engine.monForStart(role, null), engine.personaForStart(role, null), engine.settings.monTheme), folder, owner: ownerWords(cfg.ownerName).name });
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const { projectId, hostId } = await homeProject();
    engine.checkStart(role, null);
    const a = await spawnStarted({
      role,
      project: null,
      projectId,
      hostId,
      folder,
      prompt,
      title: role === "cos" ? cosTitleOf(cfg.cosTitle) : "Steward",
      provider: role === "cos" ? cfg.cosProvider : cfg.stewardProvider,
      model: role === "cos" ? cfg.cosModel : cfg.stewardModel,
      reasoning: role === "cos" ? cfg.cosReasoning : cfg.stewardReasoning,
      by: "person",
    });
    return { threadId: a.threadId, address: a.address, mon: a.mon };
  });

  type MoveResult = { address: string; threadId: string; from: string; handoff: string | null; already: boolean; children: { threadId: string; ok: boolean; why: string | null }[]; stop: "stopped" | "at turn end" | "failed"; hidden: boolean; failed: string[]; pin?: string };
  type SuccessorOverride = { provider: string; model: string; reasoning?: string };
  const moveHandoff = (folder: string, threadId: string) =>
    freshHandoff(folder, Math.max(Date.now() - HANDOFF_FRESH_MS, engine.roleSince(threadId) ?? 0));

  /** A retry finishes what a failed run left undone and never starts a second successor. */
  async function moveFresh(fromThreadId: string, caller: string | null, override?: SuccessorOverride): Promise<MoveResult> {
    const was = engine.agentByThreadEver(fromThreadId);
    if (!was) throw new EngineError("not_found", `${fromThreadId} is not the thread of a live CoS or lead`);
    if (was.role !== "cos" && was.role !== "lead") throw new EngineError("forbidden", `only the CoS or a lead moves to a fresh thread, not ${was.address}`);
    const done = engine.successorOf(fromThreadId);
    if (done) {
      const pinnedAt = await threadInfo(fromThreadId).then(
        (t) => t.pinnedAt,
        (e: unknown) => bb.log.warn(`move: ${fromThreadId}'s pin unread: ${errText(e)}`),
      );
      return finishMove(fromThreadId, done, true, caller === fromThreadId, pinnedAt);
    }
    const old = engine.agentByThread(fromThreadId);
    if (!old) throw new EngineError("not_found", `${fromThreadId} is not the thread of a live CoS or lead`);
    if (!engine.settings.batchInbox) throw new EngineError("bad_state", "turn on batchInbox to move: a per-message send in flight can't be handed over");
    if (old.project && engine.project(old.project)?.heldAt) throw new EngineError("bad_state", `${old.project} is on hold: resume it first`);
    const self = caller === old.threadId;
    const th = (await threadInfo(old.threadId)) as ThreadInfo & { providerId?: string; parentThreadId?: string | null; parentNotifications?: "auto" | "off" | "stuck" };
    if (!self && MID_TURN.includes(th.status)) throw new EngineError("bad_state", `${old.address} is mid-turn (${th.status}): wait for idle, then move it`);
    engine.fence(old.threadId);
    let committed = false;
    try {
      const succ = await takeOver(old, th, self, override);
      committed = true;
      return succ;
    } finally {
      engine.unfence(old.threadId);
      if (!committed) {
        void flush();
        void dispatchHooks()?.recheck("message.dispatch").catch(() => {});
      }
    }
  }

  async function takeOver(old: Agent, th: ThreadInfo & { providerId?: string; parentThreadId?: string | null; parentNotifications?: "auto" | "off" | "stuck" }, self: boolean, override?: SuccessorOverride): Promise<MoveResult> {
    if (!th.environmentId) throw new EngineError("bad_state", `${old.address} has no environment`);
    const env = (await bb.sdk.environments.get({ environmentId: th.environmentId })) as unknown as { path?: string | null; hostId?: string | null };
    if (!env.path || !env.hostId) throw new EngineError("bad_state", `${old.address}'s environment has no folder on a machine`);
    const folder = realpathSync(env.path);
    const handoff = moveHandoff(folder, old.threadId);
    if (!handoff)
      throw new EngineError(
        "bad_state",
        engine.predecessors(old.threadId).length && freshHandoff(folder, Date.now() - HANDOFF_FRESH_MS)
          ? `${old.address} is already on a fresh thread (${old.threadId}); its handoff file is older than that thread`
          : `${old.address} has no handoff-<UTC date>.md from the last 24 h in ${folder}: have it write one first`,
      );
    const intro = introSentence(old.mon, engine.personaOf(old), engine.settings.monTheme);
    const owner = ownerWords(cfg.ownerName).name;
    const brief = old.role === "lead" ? leadBrief(leadStart("person"), old.project!, old.address, intro).prompt : loadBrief(BRIEF_DIR, "cos", { pokemon: intro, folder, owner });
    const configured = old.role === "lead" ? { provider: cfg.leadProvider, model: cfg.leadModel, reasoning: cfg.leadReasoning } : { provider: cfg.cosProvider, model: cfg.cosModel, reasoning: cfg.cosReasoning };
    const roleProfile = old.role === "cos" ? engine.profileForJob("cos") : null;
    const ran = roleProfile ? null : await bb.sdk.threads.defaultExecutionOptions({ threadId: old.threadId }).catch((e: unknown) => (bb.log.warn(`move: ${old.address}'s model unread: ${errText(e)}`), null));
    let conf = roleProfile
      ? { provider: roleProfile.provider, model: roleProfile.model, reasoning: roleProfile.reasoning ?? "", carried: false }
      : moveSelection(th.providerId, ran, configured);
    const first = movePrompt(brief, handoff);
    const rec = override ? engine.moveOf(old.threadId) : engine.moveBegin(old.threadId, first);
    let spawned: { id: string; environmentId?: string | null } | null = null;
    const keyed = await keyedCore;
    let newId = rec?.to ?? (keyed ? null : await orphanSuccessor(old.threadId, th.projectId));
    if (newId) {
      if (override) engine.moveBegin(old.threadId, first);
      const successor = (await threadInfo(newId)) as ThreadInfo & { providerId?: string };
      const options = await bb.sdk.threads.defaultExecutionOptions({ threadId: newId }).catch(() => null);
      conf = moveSelection(successor.providerId, options, roleProfile ? conf : (successor.providerId === configured.provider ? configured : conf));
    } else {
      const target = { hostId: env.hostId, projectId: th.projectId };
      const selection = override
        ? await spawnSelection(bb.sdk.providers, target, override)
        : roleProfile
          ? await profileSelection(bb.sdk.providers, target, roleProfile, {}, { warn: (m) => bb.log.warn(m) })
          : await successorSelection(bb.sdk, target, conf, configured, { defaults: START_DEFAULTS[old.role as "lead" | "cos"], warn: (m) => bb.log.warn(m), dropUnlistedReasoning: conf.carried });
      if (override) engine.moveBegin(old.threadId, first);
      conf = { provider: selection.providerId, model: selection.model ?? "", reasoning: selection.reasoningLevel ?? "" };
      const body = {
        projectId: th.projectId,
        environment: { type: "host", hostId: env.hostId, workspace: { type: "unmanaged", path: folder } },
        prompt: first,
        title: th.title ?? (old.role === "lead" ? `Lead · ${projectDisplayName(old.project!) ?? projectTitle(old.project!)}` : cosTitleOf(cfg.cosTitle)),
        ...selection,
        ...(th.parentThreadId ? { parentThreadId: th.parentThreadId, ...(th.parentNotifications ? { parentNotifications: th.parentNotifications } : {}) } : {}),
        pluginMetadata: { role: old.role, project: old.project, successorOf: old.threadId, ...spawnProfileMetadata({ profile: roleProfile, job: roleProfile ? old.role : null }) },
      } as SpawnArgs;
      if (keyed) {
        const it = engine.intentBegin({ key: intentKey(old.address), kind: "move", body, address: old.address, slot: null, lead: null, context: { from: old.threadId } });
        const r = await intents.run(it.key, true);
        if (r.state !== "done") throw new EngineError("bad_state", r.state === "pending" ? `the new thread for ${old.address} is still starting: move it again once bb has confirmed it` : r.note);
        newId = engine.intent(it.key)!.threadId!;
      } else {
        spawned = (await plainSpawn(body)) as unknown as { id: string; environmentId?: string | null };
        newId = spawned.id;
      }
    }
    if (!rec?.to) engine.moveSpawned(old.threadId, newId, "sent");
    const discard = async (why: string): Promise<never> => {
      engine.moveSpawned(old.threadId, newId!, "interrupted");
      await bb.sdk.threads.stop({ threadId: newId! }).catch((x: unknown) => bb.log.warn(`move: stop ${newId}: ${errText(x)}`));
      await bb.sdk.threads.update({ threadId: newId!, visibility: "hidden" }).catch((x: unknown) => bb.log.warn(`move: hide ${newId}: ${errText(x)}`));
      throw new EngineError("bad_state", `${why} (the new thread ${newId} is stopped; ${old.address} is unchanged, and the next move takes that thread)`);
    };
    const { busy, cut } = await quietBeforeCommit(old.threadId, self);
    if (busy) await discard(`${old.address} went mid-turn (${busy}) during the move: wait for idle, then move it again`);
    let succ: Agent;
    try {
      succ = engine.moveRole(old.threadId, newId, `${conf.provider}${conf.model ? ` ${conf.model}` : ""}; ${handoff}`, { from: th.providerId ?? null, to: conf.provider }, cut);
    } catch (e) {
      return discard(errText(e));
    }
    if (self) selfMoves.add(old.threadId);
    seedFreshCompactCursor(newId);
    engine.setEnvironment(newId, spawned?.environmentId ?? (await threadInfo(newId)).environmentId ?? null);
    return finishMove(old.threadId, succ, false, self, th.pinnedAt, handoff);
  }

  const lastSeq = async (threadId: string) => Number((await bb.sdk.threads.events.list({ threadId, order: "desc", limit: "1" }))[0]?.seq ?? 0);

  /**
   * The old thread is fenced, so only a flush from before the fence can still be sending to it: wait that one out. Then
   * refuse if bb admitted a turn on it, which bb lists as starting while its status still says idle. bb's running list is a
   * snapshot outside its dispatch hook: a warm follow-up admitted just before the cut can be missing from it.
   */
  async function quietBeforeCommit(threadId: string, self: boolean): Promise<{ busy: string | null; cut: number | null }> {
    await flushing?.catch(() => {});
    if (self) return { busy: null, cut: null };
    try {
      // the cut is read before the running list: a turn bb admits after this read is past the cut and forwarded if it starts
      const cut = await lastSeq(threadId);
      const { status } = await threadInfo(threadId);
      if (MID_TURN.includes(status)) return { busy: status, cut };
      const running = await bb.sdk.threads.listRunning();
      return { busy: running.some((t) => t.id === threadId) ? "starting" : null, cut };
    } catch (e) {
      return { busy: `unknown: ${errText(e)}`, cut: null };
    }
  }

  /** A thread spawned for a move whose engine step never ran (the plugin stopped in between): it is the successor. */
  async function orphanSuccessor(oldThreadId: string, projectId: string): Promise<string | null> {
    const kids = await bb.sdk.threads.list({ projectId, originPluginId: bb.pluginId, includeHidden: true, limit: 200 });
    if (!kids.length) return null;
    const meta = await bb.sdk.threads.experimental_listPluginMetadata({ threadIds: kids.map((t) => t.id) });
    const ids = meta.threads.filter((m) => (m.metadata as { successorOf?: unknown }).successorOf === oldThreadId).map((m) => m.threadId);
    return ids.find((id) => !engine.agentByThreadEver(id)) ?? null;
  }

  /** Every bb child of `parentThreadId` that isn't archived, hidden ones too. */
  async function bbChildren(parentThreadId: string): Promise<{ id: string; parentNotifications?: string; environmentId?: string | null }[]> {
    const out: { id: string; archivedAt?: number | null }[] = [];
    for (let offset = 0; ; offset += 200) {
      const page = (await bb.sdk.threads.list({ parentThreadId, includeHidden: true, limit: 200, offset })) as unknown as { id: string; archivedAt?: number | null }[];
      out.push(...page);
      if (page.length < 200) break;
    }
    return out.filter((t) => !t.archivedAt);
  }

  type KidView = { parentThreadId?: string | null; parentNotifications?: string; environmentId?: string | null };

  /**
   * bb tells a child's old parent it was removed only at notify level auto, and a queued notice would start the stopped thread.
   * The level from before the first try is on the move record, so a retry restores it even once the parent is the successor.
   */
  async function reparent(from: string, kidId: string, to: string): Promise<string | null> {
    const now = (await bb.sdk.threads.get({ threadId: kidId })) as unknown as KidView;
    if (now.parentThreadId !== from && now.parentThreadId !== to) return null;
    engine.moveChildSeen(from, kidId, now.parentNotifications ?? null);
    const level = engine.moveOf(from)?.children[kidId] ?? null;
    if (now.parentThreadId === from) {
      if (now.parentNotifications === "auto") await bb.sdk.threads.update({ threadId: kidId, parentNotifications: "stuck" } as Parameters<typeof bb.sdk.threads.update>[0]);
      await bb.sdk.threads.update({ threadId: kidId, parentThreadId: to });
    }
    const moved = (await bb.sdk.threads.get({ threadId: kidId })) as unknown as KidView;
    if (level && moved.parentNotifications !== level) await bb.sdk.threads.update({ threadId: kidId, parentNotifications: level } as Parameters<typeof bb.sdk.threads.update>[0]);
    const after = (await bb.sdk.threads.get({ threadId: kidId })) as unknown as KidView;
    return after.parentThreadId !== to ? `bb still names ${after.parentThreadId ?? "no"} parent` : after.environmentId !== now.environmentId ? "its environment changed" : level && after.parentNotifications !== level ? `its notify level is ${after.parentNotifications}, not ${level}` : null;
  }

  const dispatchHooks = () => (bb as { experimental_hooks?: typeof bb.experimental_hooks }).experimental_hooks;
  let forwarding: Promise<unknown> = Promise.resolve();
  type HeldRow = MoveForwardRow;
  /** What a sweep couldn't send, and why it couldn't read what bb holds, if it couldn't. */
  type Swept = { failed: string[]; unread: string | null };
  const swept = (r: Swept) => (r.unread ? [...r.failed, r.unread] : r.failed);
  /** One wording per message whichever sweep fails it, so a message that keeps failing stays one Retry line. */
  const notSent = (from: string, id: string, via: MoveForwardVia, e: unknown) =>
    `${via === "turn" ? `the turn ${id.slice("turn:".length)}` : `message ${id}`} ${via === "held" ? "held on" : "that started"} ${from}: ${errText(e)}`;
  const unreadHeld = (from: string) => (e: unknown): Swept => ({ failed: [], unread: `messages held on ${from}: ${errText(e)}` });
  /** Old CoS threads whose own turn moved them: they run to that turn's end. */
  const selfMoves = new Set<string>();

  /** Sends one message bb had for `from` to `to`, once per id. */
  async function forwardRow(from: string, to: string, row: HeldRow, via: MoveForwardVia): Promise<void> {
    if (engine.moveForwarded(row.id)) return;
    engine.moveForwardSave(row.id, from, to, row, via);
    await bb.sdk.threads.send({ threadId: to, mode: "queue-if-active", input: row.content, ...(row.senderThreadId ? { senderThreadId: row.senderThreadId } : {}) } as Parameters<typeof bb.sdk.threads.send>[0]);
    engine.moveForwardSent(row.id);
  }

  /**
   * A turn bb admits on the old thread too late for the commit's check to see it starts there after the commit. It is stopped
   * at once and what started it goes to the successor. Until the stop lands it can still run shell and file tools in the old
   * thread's folder; its orch tools refuse, since the thread holds no role.
   */
  async function stopStray(threadId: string, row?: HeldRow): Promise<void> {
    if (selfMoves.has(threadId)) return;
    const to = engine.successorOf(threadId);
    if (!to) return;
    if (row) {
      // bb links no row to the turn it starts, so both go: the successor may read the message twice, never zero times
      const run = forwarding.then(() => forwardRow(threadId, to.threadId, row, "dispatched"));
      forwarding = run.catch(() => {});
      await run.catch((e: unknown) => engine.moveFailed(threadId, notSent(threadId, row.id, "dispatched", e)));
    }
    await bb.sdk.threads.stop({ threadId }).then(
      () => engine.moveStopped(threadId),
      (e: unknown) => engine.moveFailed(threadId, `${threadId} not stopped after a stray turn: ${errText(e)}`),
    );
    for (const why of swept(await forwardStray(threadId, to.threadId))) engine.moveFailed(threadId, why);
  }

  const inboxWake = (ev: { originPluginId?: string; input: unknown[] }) => ownInboxNotice(ev.originPluginId, ev.input);

  /** Sends the successor each turn requested on `from` after the move's cut, other than the plugin's inbox wakes and nudges, once per request. */
  function forwardStray(from: string, to: string): Promise<Swept> {
    const cut = engine.moveOf(from)?.cutSeq;
    if (cut == null) return Promise.resolve({ failed: [], unread: null });
    const run = forwarding.then(async (): Promise<Swept> => {
      const failed: string[] = [];
      try {
        const pending = new Set(engine.unsentForwards(from).map((r) => r.id));
        // a turn requested after this read is the next sweep's: a thread that keeps getting turns can't hold the scan open
        const end = await lastSeq(from);
        for (let after = cut; after < end; ) {
          const rows = ((await bb.sdk.threads.events.list({ threadId: from, afterSeq: String(after), types: ["client/turn/requested"], order: "asc", limit: "100" })) as unknown as { seq: number | string; data: { requestId: string; input: unknown[]; senderThreadId: string | null; originPluginId?: string } }[]).filter((r) => Number(r.seq) <= end);
          if (!rows.length) break;
          for (const { data: ev } of rows) {
            const id = `turn:${ev.requestId}`;
            if (inboxWake(ev) || pending.has(id)) continue;
            await forwardRow(from, to, { id, content: ev.input, senderThreadId: ev.senderThreadId }, "turn").catch((e: unknown) => failed.push(notSent(from, id, "turn", e)));
          }
          const next = Math.max(...rows.map((r) => Number(r.seq)));
          if (!(next > after)) break;
          after = next;
        }
      } catch (e) {
        return { failed, unread: `turns requested on ${from} after the move unread: ${errText(e)}` };
      }
      return { failed, unread: null };
    });
    forwarding = run.catch(() => {});
    return run;
  }

  /**
   * Sends what bb still holds for the old thread (child notices, messages typed into it) to the thread that holds its address
   * now, then removes it there. One sweep at a time, so a row is never sent twice.
   */
  function forwardHeld(from: string, to: string): Promise<Swept> {
    const run = forwarding.then(async (): Promise<Swept> => {
      const failed: string[] = [];
      const unsent = new Set<string>();
      for (const row of engine.unsentForwards(from))
        await forwardRow(from, to, row, row.via).catch((e: unknown) => (unsent.add(row.id), failed.push(notSent(from, row.id, row.via, e))));
      const ours = new Set(engine.batch.queuedOn(from));
      let rows: HeldRow[];
      try {
        rows = (await bb.sdk.threads.queuedMessages.list({ threadId: from })) as unknown as HeldRow[];
      } catch (e) {
        return { failed, unread: `messages held on ${from}: ${errText(e)}` };
      }
      for (const row of rows) {
        if (ours.has(row.id) || unsent.has(row.id)) continue;
        try {
          if (!ownInboxNotice((row as { originPluginId?: string | null }).originPluginId, row.content)) await forwardRow(from, to, row, "held");
          await bb.sdk.threads.queuedMessages.delete({ threadId: from, queuedMessageId: row.id });
        } catch (e) {
          failed.push(notSent(from, row.id, "held", e));
        }
      }
      return { failed, unread: null };
    });
    forwarding = run.catch(() => {});
    return run;
  }

  async function forwardLeftovers(from: string, to: string): Promise<void> {
    const failed = swept(await forwardHeld(from, to).catch(unreadHeld(from)));
    for (const why of failed) engine.moveFailed(from, why);
    if (failed.length) bb.log.warn(`move: ${failed.join("; ")}`);
  }

  /**
   * At start, a message that fails to send reopens its move for Retry, once however often the plugin starts. A read bb refuses
   * only logs, so an old thread bb no longer lists can't reopen a finished move.
   */
  async function sweepMove(from: string, to: string): Promise<void> {
    const held = await forwardHeld(from, to).catch(unreadHeld(from));
    const stray = await forwardStray(from, to);
    const known = new Set(engine.moveOf(from)?.failures.map((f) => f.why));
    for (const why of [...held.failed, ...stray.failed]) if (!known.has(why)) known.add(why), engine.moveFailed(from, why);
    const all = [...swept(held), ...swept(stray)];
    if (all.length) bb.log.warn(`move: ${all.join("; ")}`);
  }

  const unhooked = "move: no message.dispatch hook, so a notice reaching a moved thread starts it until it is stopped again";
  try {
    const hooks = dispatchHooks();
    if (!hooks) bb.log.warn(`${unhooked}: this bb has no plugin hooks`);
    hooks?.on("message.dispatch", ({ thread }) => {
      try {
        return engine.moveHolds(thread.id) ? { action: "wait", reason: "moving to a fresh thread" } : { action: "proceed" };
      } catch {
        return { action: "proceed" };
      }
    });
  } catch (e) {
    bb.log.warn(`${unhooked}: ${errText(e)}`);
  }

  async function finishMove(oldThreadId: string, succ: Agent, already: boolean, self: boolean, oldPinnedAt: unknown, handoff: string | null = null): Promise<MoveResult> {
    const rec = engine.moveOf(oldThreadId);
    const taken = new Set(rec?.failures.map((f) => f.id));
    const failed: string[] = [];
    await bb.sdk.threads.updatePluginMetadata({ threadId: succ.threadId, set: { address: succ.address, role: succ.role } }).catch((e: unknown) => failed.push(`${succ.threadId}'s role metadata: ${errText(e)}`));
    if (rec?.prompt === "interrupted" && rec.to === succ.threadId && rec.firstPrompt) {
      try {
        await bb.sdk.threads.update({ threadId: succ.threadId, visibility: "visible" });
        await bb.sdk.threads.send({ threadId: succ.threadId, mode: "queue-if-active", input: [{ type: "text", text: rec.firstPrompt, mentions: [] }] });
        engine.moveSpawned(oldThreadId, succ.threadId, "resent");
      } catch (e) {
        failed.push(`first prompt to ${succ.threadId}: ${errText(e)}`);
      }
    }
    for (const id of engine.batch.queuedOn(oldThreadId)) {
      try {
        await bb.sdk.threads.queuedMessages.delete({ threadId: oldThreadId, queuedMessageId: id });
        engine.batch.unqueued(id);
      } catch (e) {
        failed.push(`queued wake ${id} on ${oldThreadId}: ${errText(e)}`);
      }
    }
    const children: MoveResult["children"] = [];
    const kids = await bbChildren(oldThreadId).then(
      (list) => [...new Set([...list.map((k) => k.id), ...Object.keys(engine.moveOf(oldThreadId)?.children ?? {})])],
      (e: unknown) => (failed.push(`${oldThreadId}'s threads unread: ${errText(e)}`), Object.keys(engine.moveOf(oldThreadId)?.children ?? {})),
    );
    for (const kid of kids) {
      const why = await reparent(oldThreadId, kid, succ.threadId).catch((e: unknown) => errText(e));
      children.push({ threadId: kid, ok: why === null, why });
      if (why) failed.push(`${kid} not under the new thread: ${why}`);
    }
    failed.push(...swept(await forwardHeld(oldThreadId, succ.threadId).catch(unreadHeld(oldThreadId))));
    // before the hide: bb's pinned order leaves out hidden threads, and the successor is placed next to the old one
    const pin = await carryPin(pinApi, oldThreadId, oldPinnedAt, succ.threadId).catch((e: unknown) => `${succ.threadId} is not pinned: ${errText(e)}.`);
    let stop: MoveResult["stop"] = "at turn end";
    if (!self) stop = await bb.sdk.threads.stop({ threadId: oldThreadId }).then(() => "stopped" as const, (e: unknown) => (bb.log.warn(`move: stop ${oldThreadId}: ${errText(e)}`), "failed" as const));
    if (stop === "failed") failed.push(`${oldThreadId} not stopped`);
    // after the stop: a turn bb cancels while it is still starting raises no thread.active
    failed.push(...swept(await forwardStray(oldThreadId, succ.threadId)));
    const hidden = await bb.sdk.threads
      .update({ threadId: oldThreadId, visibility: "hidden" })
      .then(() => true)
      .catch((e: unknown) => (bb.log.warn(`move: hide ${oldThreadId}: ${errText(e)}`), false));
    if (!hidden) failed.push(`${oldThreadId} not hidden`);
    engine.moveCleanup(oldThreadId, failed, stop !== "stopped", taken);
    failed.splice(0, failed.length, ...(engine.moveOf(oldThreadId)?.failed ?? []));
    if (failed.length) engine.boardAdd("notice", "orchestrator", succ.project, `${succ.address}: the move to a fresh thread didn't finish`, `${failed.join("; ")}. Retry it on the Projects page.`, succ.threadId);
    void placeSections();
    return { address: succ.address, threadId: succ.threadId, from: oldThreadId, handoff, already, children, stop, hidden, failed, ...(pin ? { pin } : {}) };
  }

  const pinApi: PinApi = {
    pinnedAt: async (threadId) => (await threadInfo(threadId)).pinnedAt,
    pin: async (threadId) => bb.sdk.threads.pin({ threadId }),
    unpin: async (threadId) => bb.sdk.threads.unpin({ threadId }),
    reorderPinned: async (threadId, previousThreadId, nextThreadId) => bb.sdk.threads.reorderPinned({ threadId, previousThreadId, nextThreadId }),
  };

  async function stopMovedPredecessor(threadId: string): Promise<void> {
    if (!engine.moveOf(threadId)?.to) return;
    await bb.sdk.threads.stop({ threadId }).then(
      () => (engine.moveStopped(threadId), selfMoves.delete(threadId)),
      (e: unknown) => bb.log.warn(`move: stop ${threadId} at turn end: ${errText(e)}`),
    );
  }

  async function stopPendingPredecessors(): Promise<void> {
    for (const id of engine.pendingMoveStops()) {
      const t = await threadInfo(id).catch(() => null);
      if (t && !MID_TURN.includes(t.status)) await stopMovedPredecessor(id);
    }
  }

  const moveText = (r: MoveResult): string => {
    const kids = r.children.length ? ` ${r.children.filter((c) => c.ok).length} of ${r.children.length} thread(s) now report under it in bb.` : "";
    const old = `${r.from} is ${r.stop === "stopped" ? "stopped" : r.stop === "at turn end" ? "stopped when this turn ends" : "not stopped"}${r.hidden ? " and hidden" : ""}, never archived.`;
    const left = r.failed.length ? ` Not finished: ${r.failed.join("; ")}. Run the same move again to retry.` : "";
    return `${r.already ? "Already moved: " : ""}${r.address} is now ${r.threadId}${r.handoff ? `, told to read ${r.handoff} first` : ""}.${kids} ${old}${r.pin ? ` ${r.pin}` : ""}${left}`;
  };

  startRoute(WRITES.moveFresh, moveFreshBody, async ({ threadId }) => moveFresh(threadId, null));

  bb.agents.registerTool({
    name: "orch_move_fresh",
    description: `CoS only: move a lead, or yourself, to a fresh thread, as ${O.name}'s "Move to a fresh thread" does. The agent must first write handoff-<UTC date>.md in its folder (what it is doing, open threads and cards, what to do next). A new thread in the same folder takes over its address, mail, cards and threads, and is told to read that file first; the old thread is stopped and hidden, never archived. Refused while the lead is mid-turn (wait for idle), without a handoff file from the last 24 h, or for a project on hold. A retry finishes the same move; it never starts a second thread.`,
    presentation: { label: { pending: "Moving to a fresh thread", completed: "Moved to a fresh thread" } },
    parameters: z.object({ who: z.string().max(120).optional().describe('"cos" (yourself), lead:<slug>, or the thread id a move was for (to finish it)') }),
    execute: async (p, { threadId }) => {
      try {
        const a = caller(threadId);
        if (a.role !== "cos") throw new EngineError("forbidden", "CoS only");
        const who = String(p.who ?? "").trim();
        if (!who) throw new EngineError("invalid", 'give who: "cos", lead:<slug>, or a thread id');
        const from = who === "cos" || who.startsWith("lead:") ? engine.liveAt(who)?.threadId : who;
        if (!from) throw new EngineError("not_found", `no live ${who}`);
        const r = await oneAtATime(() => moveFresh(from, threadId ?? null));
        void flush();
        return ok(moveText(r));
      } catch (e) {
        return fail(errText(e));
      }
    },
  });

  const moveFreshUsage = "bb orchestrator move-fresh <lead:slug> [--provider P --model M [--reasoning L]]";
  const moveLeadAddress = (address: string | undefined): address is string =>
    !!address?.startsWith("lead:") && PROJECT_RE.test(address.slice("lead:".length));
  const privateCliText = (value: string) => redactSecrets(value).replace(/[\w.!#$%&'*+\/=?^`{|}~-]+@[\w.-]+\.[a-z]{2,}/gi, "[redacted]");

  function successorOverride(args: string[]): SuccessorOverride | undefined {
    if (!args.length) return;
    const flags = new Map<string, string>();
    for (let i = 0; i < args.length; i += 2) {
      const flag = args[i]!;
      const value = args[i + 1]?.trim();
      if (!["--provider", "--model", "--reasoning"].includes(flag) || !value || value.startsWith("--") || flags.has(flag))
        throw new EngineError("invalid", moveFreshUsage);
      flags.set(flag, value);
    }
    const provider = flags.get("--provider");
    const model = flags.get("--model");
    if (!provider || !model) throw new EngineError("invalid", moveFreshUsage);
    return { provider, model, reasoning: flags.get("--reasoning") };
  }

  async function leadStatusJson() {
    const agents = engine.agents().filter((a) => a.status !== "archived");
    const leads = agents.filter((a) => a.role === "lead");
    const parents = new Set(agents.filter((a) => a.role === "thread").map((a) => a.parentThreadId));
    const inboxes = new Set(leads.length ? engine.items(-1)
      .filter((item) => item.state === "pending" || item.state === "queued" || item.state === "delivered")
      .map((item) => item.recipient) : []);
    const rows = await Promise.all(leads.map(async (lead) => {
      const thread = await threadInfo(lead.threadId);
      if (thread.archivedAt != null) return null;
      const [options, handoffFresh] = await Promise.all([
        bb.sdk.threads.defaultExecutionOptions({ threadId: lead.threadId }).catch(() => null),
        thread.environmentId ? bb.sdk.environments.get({ environmentId: thread.environmentId })
          .then((env) => Boolean(env.path && moveHandoff(env.path, lead.threadId))).catch(() => false) : false,
      ]);
      return {
        address: lead.address,
        threadId: lead.threadId,
        threadStatus: thread.status,
        midTurn: MID_TURN.includes(thread.status),
        held: Boolean(engine.project(lead.project!)?.heldAt),
        openWork: inboxes.has(lead.address) || parents.has(lead.threadId) ||
          Boolean(engine.leadStatus(lead.project!)?.steps.some((step) => step.state === "current")),
        handoffFresh,
        provider: thread.providerId ? privateCliText(thread.providerId) : null,
        model: options?.model ? privateCliText(options.model) : null,
      };
    }));
    return { leads: rows.filter((row) => row !== null) };
  }

  const usage = [
    "bb orchestrator status [--json]",
    moveFreshUsage,
    "bb orchestrator integration import <json-file> | integration receipts <source> [after-sequence] [limit] | integration heartbeat <source> [--every <minutes>]",
    "bb orchestrator adopt <threadId> <role> --approval <reference> [--project <slug>] [--parent <threadId>]",
    "bb orchestrator role set <threadId> <cos|steward|lead|thread> [<project>]",
    "bb orchestrator role clear <threadId>",
    "bb orchestrator spawn <role> [<project>] --project-id <id> --title T --prompt-file F [--parent <threadId>] [--provider P] [--model M] [--reasoning L] [--host <id-or-name>]",
    "bb orchestrator intent abandon <address>",
    "bb orchestrator inbox [--thread <id>] [--hook]",
    "bb orchestrator stop <address> | start <address>",
    "bb orchestrator compact-cos [--force]",
    "bb orchestrator host",
    "bb orchestrator decision <id>",
    "bb orchestrator tick",
    "bb orchestrator pr-check [--fake <file: {address: PrResult}>]",
    "bb orchestrator project <slug> [--priority urgent|high|normal|low] [--hold|--resume]",
    "bb orchestrator dreams run-now [--dry-run] | dreams status",
    "bb orchestrator sweep [--apply]",
    "bb orchestrator setup sidebar",
    "bb orchestrator pin <project> <path|url|deliverable> [--title T]",
    "bb orchestrator unpin <project> <path|url|deliverable|pin id>",
    "bb orchestrator prune [--dry-run]",
  ];
  bb.cli.register({
    name: "orchestrator",
    summary: "Roles, decisions and mail of the bb orchestrator",
    commands: [...usage.map((u) => ({ name: u.split(" ")[2]!, summary: u, usage: u })), ...slackWatch.cli.commands!],
    async run(argv, ctx) {
      if (argv[0] === "slack-watch") return slackWatch!.cli.run(argv, ctx);
      const out = (s: string, code = 0) => ({ exitCode: code, stdout: s.endsWith("\n") ? s : `${s}\n` });
      const [cmd, ...rest] = argv;
      try {
        // ctx.threadId is the caller's BB_THREAD_ID, unverified: the `self` checks stop honest mistakes, and privileged commands leave a Board line.
        const self = ctx.threadId ? engine.agentByThread(ctx.threadId) : null;
        if (privileged(cmd, rest)) {
          if (cmd === "move-fresh") {
            const title = `CLI: bb orchestrator move-fresh${moveLeadAddress(rest[0]) ? ` ${rest[0]}` : ""}`;
            const source = self?.address ?? (ctx.threadId ? "an unregistered bb thread" : "a terminal");
            engine.boardAdd("notice", "orchestrator", null, privateCliText(title), `Run from ${source}.`, null);
          } else {
            engine.boardAdd("notice", "orchestrator", null, `CLI: bb orchestrator ${argv.join(" ")}`.slice(0, 200), `Run from ${self ? self.address : ctx.threadId ? `thread ${ctx.threadId}` : "no bb thread (a terminal, or a caller that dropped BB_THREAD_ID)"}${ctx.cwd ? ` in ${ctx.cwd}` : ""}.`, null);
          }
        }
        switch (cmd) {
          case "move-fresh": {
            const r = await oneAtATime(() => {
              const callerId = ctx.threadId ?? null;
              if (callerId !== null && engine.liveAt("cos")?.threadId !== callerId) throw new EngineError("forbidden", "CoS only");
              const [address, ...flags] = rest;
              if (!moveLeadAddress(address)) throw new EngineError("invalid", moveFreshUsage);
              const lead = engine.liveAt(address);
              if (lead?.role !== "lead") throw new EngineError("not_found", `no live ${address}`);
              const unfinished = engine.unfinishedMoves().find((m) => m.address === address && m.to === lead.threadId);
              return moveFresh(unfinished?.from ?? lead.threadId, callerId, successorOverride(flags));
            });
            void flush();
            return out(privateCliText(moveText(r)));
          }
          case "pin":
          case "unpin": {
            const [slug, target] = rest;
            if (!slug || !target || target.startsWith("--")) throw new EngineError("invalid", cmd === "pin" ? "pin <project> <path|url|deliverable> [--title T]" : "unpin <project> <path|url|deliverable|pin id>");
            const by = self ?? "owner";
            if (cmd === "unpin") return out(`unpinned ${engine.unpinDoc(target, { by, project: slug }).id}`);
            const ti = rest.indexOf("--title");
            const r = engine.pin(slug, target, { title: ti >= 0 ? (rest[ti + 1] ?? null) : null, by }, await pinPlace(slug));
            return out(`${r.created ? "pinned" : "already pinned"} ${r.pin.id}: ${r.pin.title}`);
          }
          case "status": {
            if (rest.includes("--json")) return out(JSON.stringify(await leadStatusJson()));
            const lines = engine.agents().map((a) => `${a.address.padEnd(24)} ${a.role.padEnd(8)} ${a.status.padEnd(8)} ${a.threadId} parent=${a.parentThreadId ?? "none"}`);
            const ny = engine.needsYou();
            return out(`${lines.join("\n") || "no agents"}\nNeeds you: ${ny.cards.length} card(s), ${ny.triaging.length} being triaged, ${ny.deferred.length} deferred; dead letters: ${engine.deadLetters().length}`);
          }
          case "integration": {
            if (ctx.threadId) throw new EngineError("forbidden", "external integration is operator-only");
            if (rest[0] === "import" && rest.length === 2) {
              const { readFileSync, statSync } = await import("node:fs");
              if (statSync(rest[1]!).size > 65536) throw new EngineError("invalid", "external mail file exceeds 64 KiB");
              const mail = externalMailSchema.parse(JSON.parse(readFileSync(rest[1]!, "utf8")));
              if (Object.hasOwn(slackWatch!.routes(), mail.source)) throw new EngineError("forbidden", "watcher sources are reserved for slack-watch");
              allowImport(integrationRoutes(cfg.integrationRoutes), mail.source, mail.to);
              const item = engine.importMail(mail);
              void flush();
              return out(JSON.stringify({ itemId: item.id, state: item.state }));
            }
            if (rest[0] === "receipts" && rest[1]) {
              return out(JSON.stringify(engine.externalReceipts(rest[1], Number(rest[2] ?? 0), Number(rest[3] ?? 100))));
            }
            if (rest[0] === "heartbeat" && rest[1] && !rest[1].startsWith("--")) {
              if (Object.hasOwn(slackWatch!.routes(), rest[1]!)) throw new EngineError("forbidden", "watcher heartbeats require a completed scan");
              allowImport(integrationRoutes(cfg.integrationRoutes), rest[1]!);
              const b = guard(() => multiplayer.heartbeat(rest[1]!, everyArg(rest)));
              return out(JSON.stringify({ source: b.source, lastAt: b.lastAt, everyMs: b.everyMs, reads: b.reads }));
            }
            throw new EngineError("invalid", "integration import <json-file> | integration receipts <source> [after-sequence] [limit] | integration heartbeat <source> [--every <minutes>]");
          }
          case "adopt": {
            if (ctx.threadId) throw new EngineError("forbidden", "agents cannot adopt role threads");
            const flag = (name: string) => { const i = rest.indexOf(`--${name}`); return i < 0 ? null : rest[i + 1] ?? null; };
            const [threadId, role] = rest;
            if (!threadId || !ROLES.includes(role as Role)) throw new EngineError("invalid", "adopt <threadId> <role> --approval <reference> [--project <slug>] [--parent <threadId>]");
            const existingSeq = await readExistingCompactCursor(threadId);
            const a = await oneAtATime(() => adoptThread({
              engine,
              get: async (id) => await bb.sdk.threads.get({ threadId: id }) as unknown as AdoptThread,
              queued: async (id) => (await bb.sdk.threads.queuedMessages.list({ threadId: id })).length > 0,
              parent: async (id, parentThreadId, notify) => { await bb.sdk.threads.update({ threadId: id, parentThreadId, parentNotifications: notify }); },
              mirror: async (id, address, role) => {
                applyExistingCompactCursor(id, existingSeq);
                await bb.sdk.threads.updatePluginMetadata({ threadId: id, set: { address, role } });
              },
            }, { threadId, role: role as Role, project: flag("project"), parentThreadId: flag("parent"), approval: flag("approval") ?? "" }));
            return out(`${a.threadId} is ${a.address}; parent=${a.parentThreadId ?? "none"}`);
          }
          case "role": {
            if (self) throw new EngineError("forbidden", `${self.address} can't change roles`);
            const [sub, threadId, role, project] = rest;
            if (!threadId) throw new EngineError("invalid", "role set <threadId> <cos|steward|lead|thread> [<project>]");
            if (sub === "clear") {
              engine.clearRole(threadId);
              forgetCompactState(threadId);
              return out(`cleared ${threadId}`);
            }
            if (sub !== "set" || !ROLES.includes(role as Role)) throw new EngineError("invalid", "role set <threadId> <cos|steward|lead|thread> [<project>]");
            const th = await threadInfo(threadId);
            const existingSeq = await readExistingCompactCursor(threadId);
            const a = engine.register(threadId, role as Role, project ?? null);
            applyExistingCompactCursor(threadId, existingSeq);
            if (a.role === "lead") engine.ensureProject(a.project!, th.projectId);
            if (a.role === "thread") engine.recordManual(threadId);
            engine.setEnvironment(threadId, th.environmentId);
            await bb.sdk.threads.updatePluginMetadata({ threadId, set: { address: a.address, role: a.role } });
            return out(`${threadId} is ${a.address}`);
          }
          case "intent": {
            if (self) throw new EngineError("forbidden", "agents don't settle starts");
            if (rest[0] !== "abandon" || !rest[1]) throw new EngineError("invalid", "intent abandon <address>");
            if (await keyedCore) throw new EngineError("bad_state", `${rest[1]}'s start settles on its own on this bb; abandon only a start held on a bb without create idempotency`);
            return out(engine.abandonHeldIntent(rest[1]));
          }
          case "spawn": {
            if (self) throw new EngineError("forbidden", "agents don't spawn role threads");
            const flag = (n: string) => {
              const i = rest.indexOf(`--${n}`);
              return i >= 0 ? rest[i + 1] : undefined;
            };
            const [role, maybeProject] = rest;
            const project = maybeProject && !maybeProject.startsWith("--") ? maybeProject : null;
            const projectId = flag("project-id");
            const promptFile = flag("prompt-file");
            if (!ROLES.includes(role as Role) || !projectId || !promptFile) throw new EngineError("invalid", "spawn <role> [<project>] --project-id <id> --title T --prompt-file F [--parent <threadId>] [--provider P] [--model M] [--reasoning L] [--host <id-or-name>]");
            const host = flag("host");
            if (rest.includes("--host") && (!host || host.startsWith("--"))) throw new EngineError("invalid", "spawn --host requires a connected machine id or exact name");
            const hostId = host ? await resolveConnectedHost(host) : null;
            const { readFileSync } = await import("node:fs");
            const prompt = readFileSync(promptFile, "utf8");
            const parent = flag("parent");
            const choice = { provider: flag("provider"), model: flag("model"), reasoning: flag("reasoning") };
            const resolved = resolveSpawnProfile({ profile: flag("profile"), job: flag("job") });
            const workerStart = role === "thread" ? workerStartSettings(choice) : undefined;
            const needsPlacement = Boolean(workerStart?.permissionMode || resolved.profile?.permissionMode || resolved.mapping?.fallbacks?.length);
            const placement = needsPlacement && !hostId ? await cliWorkerPlacement(projectId, parent) : undefined;
            const targetHostId = hostId ?? placement?.hostId;
            const target = targetHostId ? { hostId: targetHostId, projectId } : { projectId };
            const finalResolved = await applyJobFallbacks(resolved, target, choice);
            const selection = finalResolved.profile
              ? await selectThread(target, choice, true, workerStart, finalResolved.profile)
              : workerStart
                ? await selectThread(target, choice, true, workerStart)
                : await spawnSelection(bb.sdk.providers, target, choice, { defaults: {}, warn: (m) => bb.log.warn(m) });
            const body = {
              projectId,
              environment: hostId
                ? { type: "host", hostId, workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } }
                : placement?.environment ?? { type: "project-default" },
              prompt,
              title: flag("title") ?? `${role}${project ? ` ${project}` : ""}`,
              ...selection,
              ...(parent ? { parentThreadId: parent } : {}),
              pluginMetadata: {
                role: role!,
                project,
                ...spawnProfileMetadata(finalResolved),
              },
            } as SpawnArgs;
            if (await keyedCore) {
              const context = { role, project, projectId, parent: parent ?? null };
              const it = role === "thread" && project
                ? engine.intentForRole({ project }, { key: intentKey, kind: "cli", body, lead: null, context })
                : engine.intentForRole({ address: addressFor(role as Role, project) }, { key: intentKey, kind: "cli", body, lead: null, context });
              return out((await intentReply(await intents.run(it.key, true), it.address, "the CoS gets a message")).text);
            }
            const t = await plainSpawn(body);
            const a = engine.agentByThread(t.id) ?? engine.register(t.id, role as Role, project, parent ?? null);
            seedFreshCompactCursor(t.id);
            if (a.role === "lead") engine.ensureProject(a.project!, projectId);
            if (a.role === "thread") engine.recordManual(t.id);
            engine.setEnvironment(t.id, (t as unknown as ThreadInfo).environmentId ?? null);
            await bb.sdk.threads.updatePluginMetadata({ threadId: t.id, set: { address: a.address } });
            return out(`${t.id} is ${a.address}`);
          }
          case "setup": {
            if (rest[0] !== "sidebar") throw new EngineError("invalid", "setup sidebar");
            if (self) throw new EngineError("forbidden", "agents don't change the sidebar layout");
            const pins = engine.agents().filter((a) => a.role === "cos" || a.role === "steward").map((a) => ({ label: a.role === "cos" ? "Chief of Staff" : "Steward", threadId: a.threadId }));
            const run = cliRun(process.env.BB_CLI || "bb", bb.server.loopbackBaseUrl);
            return out((await setupSidebar(run, pins)).join("\n"));
          }
          case "inbox": {
            const i = rest.indexOf("--thread");
            const tid = i >= 0 ? rest[i + 1] : ctx.threadId;
            if (self && tid !== self.threadId) throw new EngineError("forbidden", `${self.address} reads only its own inbox`);
            const a = tid ? engine.agentByThread(tid) : null;
            if (!a) return out(rest.includes("--hook") ? "" : "this thread has no orchestrator role", rest.includes("--hook") ? 0 : 1);
            return out(engine.settings.batchInbox && !rest.includes("--hook") ? JSON.stringify(engine.batch.read(a)) : engine.inbox(a).text);
          }
          case "stop":
          case "start": {
            if (self) throw new EngineError("forbidden", "agents use orch_stop_thread");
            const a = rest[0] ? engine.agentByAddress(rest[0]) : null;
            if (!a) throw new EngineError("not_found", `no agent ${rest[0] ?? ""}`);
            if (cmd === "stop") await stopAgent(a);
            else await startAgent(a);
            return out(`${cmd === "stop" ? "stopped" : "started"} ${a.address}`);
          }
          case "compact-cos":
            if (self) throw new EngineError("forbidden", "not from an agent");
            return out(await compactCos(rest.includes("--force")));
          case "host":
            return out(JSON.stringify({ snapshot: lastSnapshot ?? sample(cfg.diskPath, Date.now()), level: alarms.level, thresholds: thresholds() }, null, 2));
          case "decision": {
            const d = rest[0] ? engine.decision(rest[0]) : null;
            if (!d) throw new EngineError("not_found", `no decision ${rest[0] ?? ""}`);
            if (self && !mayRead(self, d)) throw new EngineError("forbidden", `${self.address} reads only its own decisions`);
            return out(JSON.stringify(d, null, 2));
          }
          case "prune": {
            const why = pruneRefusal(self, rest.includes("--dry-run"));
            if (why) throw new EngineError("forbidden", why);
            return out(runPrune(rest.includes("--dry-run")));
          }
          case "tick":
            engine.tick();
            await flush();
            return out("ticked");
          case "pr-check": {
            if (self) throw new EngineError("forbidden", "not from an agent");
            const i = rest.indexOf("--fake");
            const { readFileSync } = await import("node:fs");
            const fake = i >= 0 ? (JSON.parse(readFileSync(rest[i + 1]!, "utf8")) as Record<string, PrResult>) : null;
            return out(await prPass(fake));
          }
          case "project": {
            if (self) throw new EngineError("forbidden", "not from an agent");
            const slug = rest[0];
            if (!slug || !engine.project(slug)) throw new EngineError("not_found", `no project ${slug ?? ""}`);
            const i = rest.indexOf("--priority");
            if (i >= 0) engine.setPriority(slug, rest[i + 1] as never);
            if (rest.includes("--hold")) engine.setHold(slug, true);
            if (rest.includes("--resume")) {
              engine.setHold(slug, false);
              await flush();
            }
            return out(JSON.stringify(engine.project(slug)));
          }
          case "sweep": {
            if (self) throw new EngineError("forbidden", "agents don't sweep threads");
            const apply = rest.includes("--apply");
            const lines: string[] = [];
            let hid = 0;
            let archived = 0;
            for (const r of engine.retiredThreads()) {
              const t = (await bb.sdk.threads.get({ threadId: r.threadId }).catch(() => null)) as (ThreadInfo & { archivedAt?: number | null }) | null;
              if (!t || t.archivedAt) continue;
              const v = await worktreeOf(t.environmentId ?? r.environmentId);
              const kind = r.predecessor ? "handoff predecessor" : "retired";
              lines.push(`${r.threadId}  ${r.address.padEnd(24)} ${kind.padEnd(19)} ${new Date(r.retiredAt).toISOString()}  ${v.clean ? "clean" : "dirty"}: ${v.why}`);
              if (!apply) continue;
              if (r.predecessor) {
                const ok = await bb.sdk.threads
                  .update({ threadId: r.threadId, visibility: "hidden" } as Parameters<typeof bb.sdk.threads.update>[0])
                  .then(() => true)
                  .catch((e: unknown) => (lines.push(`  ${r.threadId}: not hidden (${errText(e)})`), false));
                if (ok) hid++;
              }
              if (!v.clean) {
                lines.push(`  ${r.threadId}: kept: ${v.kind === "unread" ? "git status unread" : v.kind}: ${v.why}`);
                continue;
              }
              const why = await Promise.all([archiveFacts(r.threadId, v), bbDependents(r.threadId)]).then(([f, d]) => keepReason(f, d), (e: unknown) => `its bb state couldn't be read (${errText(e)})`);
              if (why) lines.push(`  ${r.threadId}: kept: ${why}`);
              else if ((await archiveThreads([r.threadId], r.project)).archived.length) archived++;
            }
            const tail = apply ? `applied: hid ${hid}, archived ${archived}` : `${lines.length} thread(s); --apply hides the handoff predecessors and archives the clean ones`;
            return out(`${lines.length ? lines.join("\n") : "no retired threads left unarchived"}\n${tail}`);
          }
          case "dreams": {
            if (self) throw new EngineError("forbidden", "not from an agent");
            if (rest[0] === "status") return out(dreams.status());
            if (rest[0] !== "run-now") throw new EngineError("invalid", usage[usage.length - 1]!);
            const { date } = dreams.due();
            const existing = dreams.batch(date);
            if (rest.includes("--dry-run")) {
              const p = dreams.plan(date);
              const tools = memory ? toolsDir(memory.search) : null;
              return out(JSON.stringify({ date, enabled: dreamOpts().enabled, existing: existing?.state ?? null, run: p.run, skipped: p.skipped, carry: p.carry, command: ["python3", "-I", tools ? join(tools, "memory-dream-launch") : "(memory tools not found)", ...p.args] }, null, 2));
            }
            if (!dreamOpts().enabled) throw new EngineError("bad_state", "dreams are off: turn on dreamsEnabled (the memory config needs memory.dreamDir)");
            if (existing) throw new EngineError("bad_state", `the batch of ${date} exists (${existing.state})`);
            const b = await dreams.start(date);
            return out(`${b.date} ${b.run}: ${b.state}${b.note ? ` (${b.note})` : ""}`);
          }
          default:
            return out(usage.join("\n"), cmd ? 2 : 0);
        }
      } catch (e) {
        const message = errText(e);
        return { exitCode: 1, stdout: "", stderr: `${cmd === "move-fresh" || (cmd === "status" && rest.includes("--json")) ? privateCliText(message) : message}\n` };
      }
    },
  });

}

/** A real prune never comes from an agent: it deletes the owner's record. */
export function pruneRefusal(self: Agent | null, dryRun: boolean): string | null {
  if (!self || (dryRun && self.role === "steward")) return null;
  const rule = "only the Steward may run `bb orchestrator prune --dry-run` (it counts, and deletes nothing); the real prune runs once a day under the owner's retention settings, or from the owner's terminal";
  return self.role === "steward" ? `the Steward may run only \`bb orchestrator prune --dry-run\`: ${rule}` : rule;
}

export function mayRead(a: Agent, d: Decision): boolean {
  if (a.role === "cos") return true;
  if (a.address === d.orchestrator.asker || a.address === d.orchestrator.origin) return true;
  return a.role === "lead" && d.project === a.project;
}

const COMPACT_COOLDOWN_MS = 10 * 60_000;

/** bb reads a stored value only through a descriptor, so the old key keeps one and is unset once at load; its value is never carried over. */
export async function retireClearSetting(
  old: { get(): Promise<{ cosClearTokens?: number }>; experimental_set?: (v: { cosClearTokens: null }) => Promise<unknown> },
  log: (m: string) => void,
): Promise<void> {
  try {
    const was = (await old.get()).cosClearTokens;
    if (typeof was !== "number" || !old.experimental_set) return;
    await old.experimental_set({ cosClearTokens: null });
  } catch (e) {
    log(`unsetting the retired cosClearTokens: ${errText(e)}`);
  }
}

export function privileged(cmd: string | undefined, rest: string[]): boolean {
  switch (cmd) {
    case "adopt":
    case "role":
    case "spawn":
    case "move-fresh":
    case "intent":
    case "stop":
    case "start":
    case "compact-cos":
    case "pr-check":
    case "setup":
    case "sweep":
    case "pin":
    case "unpin":
      return true;
    case "integration":
      return rest[0] === "import";
    case "project":
      return rest.includes("--priority") || rest.includes("--hold") || rest.includes("--resume");
    case "dreams":
      return rest[0] === "run-now" && !rest.includes("--dry-run");
    case "prune":
      return !rest.includes("--dry-run");
    default:
      return false;
  }
}

/** Why a write isn't from the app's own page, or null; a tunnel rewrites both Origin and host to loopback. */
export function writeOriginProblem(h: { origin: string | undefined; secFetchSite: string | undefined; requestUrl: string; appUrls: string[] }): string | null {
  if (!h.origin) return "no Origin";
  let host: string;
  try {
    host = new URL(h.origin).host;
  } catch {
    return `bad Origin ${h.origin}`;
  }
  const ok = [h.requestUrl, ...h.appUrls].some((u) => {
    try {
      return new URL(u).host === host;
    } catch {
      return false;
    }
  });
  if (!ok) return `Origin ${h.origin} isn't this app`;
  if (h.secFetchSite !== undefined && h.secFetchSite !== "same-origin") return `Sec-Fetch-Site ${h.secFetchSite}`;
  return null;
}

export function handoffFile(root: string, given: string): string {
  const inside = (f: string) => isAbsolute(f) && (f === root || f.startsWith(root + sep));
  const named = resolvePath(root, given);
  if (!inside(named) || !existsSync(named)) throw new EngineError("invalid", `no handoff file ${given} in ${root}`);
  const file = realpathSync(named); // a symlink in the worktree must not point the successor outside it
  if (!inside(file)) throw new EngineError("invalid", `${given} resolves outside ${root}`);
  return file;
}

export function unlessAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return p;
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.resolve(null);
  }
  return new Promise<T | null>((resolve, reject) => {
    const stop = () => resolve(null);
    signal.addEventListener("abort", stop, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", stop);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", stop);
        reject(e);
      },
    );
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Wall-clock times in one IANA zone (UTC when `zone` isn't one), its formatter built once for the request. */
function zoneClock(zone: string) {
  const parts = { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false } as const;
  let wall: Intl.DateTimeFormat;
  try {
    wall = new Intl.DateTimeFormat("en-US", { timeZone: zone, ...parts });
  } catch {
    wall = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...parts });
  }
  /** The zone's wall time at `ms`, written as if it were UTC. */
  const asZone = (ms: number) => {
    const q = Object.fromEntries(wall.formatToParts(new Date(ms)).map((p) => [p.type, p.value])) as Record<string, string>;
    return Date.UTC(Number(q.year), Number(q.month) - 1, Number(q.day), Number(q.hour) % 24, Number(q.minute));
  };
  /** The instant the zone's clock reads `hour`:00 on the day `dayOffset` days from `now`'s. */
  const at = (now: number, dayOffset: number, hour: number) => {
    const today = new Date(asZone(now));
    const guess = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + dayOffset, hour);
    const first = guess - (asZone(guess) - guess);
    const firstWall = asZone(first);
    if (firstWall === guess) return first;
    const second = guess - (firstWall - first);
    if (asZone(second) === guess) return second;
    // The clocks skip this wall time: the first instant after the gap.
    return Math.max(first, second);
  };
  return { zone: wall.resolvedOptions().timeZone, at, hour: (now: number) => new Date(asZone(now)).getUTCHours() };
}

export function presets(zone: string, now: number): Preset[] {
  const c = zoneClock(zone);
  const label = new Intl.DateTimeFormat("en-GB", { timeZone: c.zone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const fmt = (ms: number) => label.format(new Date(ms));
  const out: Preset[] = [{ id: "1h", label: "1 hour", until: new Date(now + 3600_000).toISOString() }];
  if (c.hour(now) < 17) {
    const ev = c.at(now, 0, 18);
    out.push({ id: "evening", label: `This evening (${fmt(ev)})`, until: new Date(ev).toISOString() });
  }
  const tm = c.at(now, 1, 9);
  out.push({ id: "tomorrow", label: `Tomorrow (${fmt(tm)})`, until: new Date(tm).toISOString() });
  out.push({ id: "manual", label: "Until I bring it back", until: null });
  return out;
}

function sweepSecrets(dir: string, before: number): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    const f = join(dir, n);
    try {
      if (statSync(f).mtimeMs < before) rmSync(f, { force: true });
    } catch {
    }
  }
}
