# bb-orchestrator

Three plugins for [bb](https://getbb.app), the agent orchestration app:

- **Orchestrator** (`orchestrator/`) gives bb threads roles and runs them as a team. A Chief of Staff (CoS) triages, a
  Steward watches the host, each project has a lead, and the leads start threads. Questions come to you as cards with
  2-4 options. Finished work comes to you as deliverables with proof (screenshots, test output, a PR). Mail between
  agents, the PR status of every lead and thread, and the rest stay in an Activity log until you want them. It also
  carries two optional tabs: **Cloud** (see and swap the active AWS profile and gcloud configuration, see
  [orchestrator/cloud/README.md](orchestrator/cloud/README.md) and [The Cloud tab](#the-cloud-tab)) and **Game Boy** (play your own ROM beside your work, see
  [orchestrator/gameboy/README.md](orchestrator/gameboy/README.md)).
- **Usage Meter** (`usage-meter/`) shows your Claude subscription limits as two rings on a sidebar button, plus a
  Usage page that breaks down where the usage went. See [usage-meter/README.md](usage-meter/README.md).
- **codex-lb** (`codex-lb/`) runs bb's Codex threads through a [codex-lb](https://github.com/Soju06/codex-lb) load
  balancer. The base URL, API key variable, codex binary, `CODEX_HOME` and model are plugin settings, not wrapper
  scripts. `bb codex-lb status` reports health, usage and reset credits, and the pool's limits show in bb's Provider
  usage card. See [codex-lb/README.md](codex-lb/README.md).

Each plugin installs and updates on its own.

## Requirements

- bb 0.49 or newer for the Orchestrator and codex-lb, 0.39 or newer for Usage Meter.
- `git` on the machine running the bb server (bb clones and builds the plugin on install).
- A signed-in agent provider on the execution host. The Orchestrator defaults to Claude Code and lets you configure a provider for each role.

## Install

Add this repository as a bb marketplace, then install any of the plugins from it:

```sh
bb marketplace add git:github.com/alexk-17/bb-orchestrator@main
bb plugin install orchestrator@bb-orchestrator
bb plugin install usage-meter@bb-orchestrator
bb plugin install codex-lb@bb-orchestrator
```

Or install straight from git, without the marketplace. Each plugin has its own release tags (`orchestrator-vX.Y.Z`,
`usage-meter-vX.Y.Z`, `codex-lb-vX.Y.Z`), so give the plugin's folder and tag prefix:

```sh
bb plugin install git:https://github.com/alexk-17/bb-orchestrator.git@^1.0.0 --subdirectory orchestrator --tag-prefix orchestrator-
bb plugin install git:https://github.com/alexk-17/bb-orchestrator.git@^0.3.0 --subdirectory usage-meter --tag-prefix usage-meter-
bb plugin install git:https://github.com/alexk-17/bb-orchestrator.git@^0.1.0 --subdirectory codex-lb --tag-prefix codex-lb-
```

bb shows the exact tag and commit it resolved and asks you to confirm. Plugins run with full trust on your machine, so
read what you install.

## Update

Both install forms track a version range, so new releases reach you without reinstalling:

```sh
bb plugin outdated              # list compatible updates
bb plugin update orchestrator   # apply one (or: bb plugin update --all)
```

bb never applies updates on its own. If an update fails to start, bb rolls back to the version you had. A release is
never retagged: a fix ships as a new version.

## Getting started

1. Open **Orchestrator** in bb's navigation. Start the Chief of Staff (CoS) and the Steward from Home's **Start here**
   or **Projects → Standing agents**. Run `bb orchestrator setup sidebar` to show role metadata and pin both agents.
2. In **Chat**, ask the CoS to create a project with a slug, title, goal, Git repo path on the bb server, and mode. Use
   **How it works → Starter prompts** for examples. Choose **active** for the ordinary workflow or **scoping** to
   work out the plan with the lead first. The CoS creates the project record and `PROJECT.md`.
3. Check that the project appears in **Projects**, then select **Start lead** when ready. Follow **How it works →
   Verify setup** to check the CoS and Steward can exchange messages.

For day-to-day use (answering cards, reviewing deliverables, messaging a lead, standing rules and the settings that
matter), see the usage guide: [orchestrator/USAGE.md](orchestrator/USAGE.md).

## Settings

**Context:** the plugin never clears an agent's context. Claude Code's auto-compaction handles it. Under **Session management** you can set the context window each role's Claude Code session plans around (below). The plugin's own idle compaction (`cosCompactTokens`) is off by default.

**Sections:** bb lists a plugin's settings in one flat list, so this plugin orders them in groups and starts each label with its group: General, Folders, Session management, Starting agents, Mail and inbox, Host alarms, Notifications, Retention, Pull requests, Linear, Memory and dreams, Cloud, Game Boy. The setting keys did not change, so saved values and `bb plugin config orchestrator set <key>` work as before.

Each plugin's settings are in bb under Settings → Installed plugins, or from the CLI:

```sh
bb plugin config orchestrator                    # show every setting with its current value
bb plugin config orchestrator set <key> <value>  # change one; the running plugin picks it up live
```

The Orchestrator's main settings:

| Setting | Default | What it does |
|---|---|---|
| `ownerName` | empty | Your name as agents and screens say it. Empty: agents say "the owner" and screens say "you". |
| `cosTitle` | `Chief of Staff` | The CoS's name on its thread and in the app. |
| `stateDir` | empty | State folder: a copy of each decision, the CoS and Steward folders, dream jobs. Empty: `state/` in the plugin's data folder. |
| `diskPath` | `/` | The disk whose usage the Steward watches. |
| `projectsDir` | empty | Projects folder, one folder per project. Empty: `projects/` in the plugin's data folder. |
| `projectRecord` | `project.json` | The record file in each project folder; a record with `archived_at` set hides the project. |
| `memoryConfig` | empty | Memory is off unless this names a memory config file (JSON with a `memory` block). Then leads and threads get read-only `memory_search` and `memory_page` tools. |
| `memoryConfigEnv` | `MEMORY_CONFIG` | The environment variable through which the memory tools receive the config's path. Empty: the path is not passed. |
| `memoryUnits`, `memoryTimers` | empty | The daily memory check: systemd user units to watch for failures, and `<unit>.timer=<minutes>` pairs that count as stale when they haven't run for that long. |
| `dreamsEnabled` | off | The nightly dream batch and the daily memory check. Needs a memory config with `memory.dreamDir`. |
| `hiddenTabs` | empty | Tabs to hide from the page, comma-separated, by id or label. The four main pages and How it works stay available. |
| `pageBackground` | empty | What fills the page behind its cards. Empty: see-through, so bb's Ambient background shows. `theme`: bb's own background colour. Anything else: one CSS colour (`#1f2937`, `slategray`, `oklch(0.95 0.02 250)`, a `color-mix()` of colours). Anything that is not one colour is ignored, and so are `inherit`, `initial`, `unset`, `revert` and `var()`, `env()` or `attr()`. |
| `contentWidth` | empty | How wide the page's centred columns may grow (the reading column most pages use, Home's feed, Projects, Scope and Deliverables in a narrow pane, and the chat column). Empty: each keeps its own cap (768 px; Projects 1000, Scope 800, chat 760). `full` (or `100%`): the whole pane. A percentage from 10% to 100%, such as `80%`: that share of the pane. A width in px from 320 to 10000, such as `1400` or `1400px`: at most that wide. Anything else is ignored. A phone keeps the default. |
| `retentionDays` | 0 | Delete finished mail, settled cards, closed PR waits, old Board rows and Steward alarms after this many days, once a day. Open items, and anything they point at, always stay. 0: keep forever. |
| `activityRetentionDays` | 0 | The same for the activity log (the project pages' history). 0: keep forever. `bb orchestrator prune --dry-run` shows what either would delete. |
| `pokemon` | off | Gives each agent a Pokémon that evolves as it levels, and each project a Pokémon type: its lead and threads share the type, and its colour is the project's accent. Off: neutral avatars, no Pokémon name anywhere, and no project accent. See [orchestrator/NOTICE-pokemon.md](orchestrator/NOTICE-pokemon.md). |
| `monTheme` | `pokemon` | `pokemon` or `digimon`, used only when `pokemon` is on. Switching themes preserves assignments and levels. Digimon colour pixel sprites load from Humulos with two-frame CSS animation; reduced motion shows frame 1. See [orchestrator/NOTICE-digimon.md](orchestrator/NOTICE-digimon.md). |

### Session management

One context window limit per role, in tokens. It is passed to each Claude Code session of that role as `CLAUDE_CODE_AUTO_COMPACT_WINDOW`: Claude Code compacts before that window (less a 20 000-token buffer) is full. It wins over an `autoCompactWindow` in your Claude Code settings (checked on Claude Code 2.1.333: 380000 with only the settings file, 103000 with the variable at 123000).

| Setting | Default | Role it applies to |
|---|---|---|
| `cosContextWindow` | 0 | The Chief of Staff. |
| `stewardContextWindow` | 0 | The Steward. |
| `leadContextWindow` | 0 | Every project lead. |
| `threadContextWindow` | 0 | Every thread a lead starts. |

- **0** leaves the role on Claude Code's own window. A positive value below 50 000 is raised to 50 000.
- **Claude Code sessions only.** Other providers are not changed.
- **When it applies:** the limit is read when bb starts the session, so a change reaches sessions that start after it. A session already running keeps the window it started with until it is restarted. A thread is matched by its role as the plugin recorded it when it was spawned.
- `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` (the percent threshold the plugin writes to each role's folder) is not changed by these settings.

Other settings cover how long a question waits before it reaches you, how often PRs are checked, the Steward's host
alarm thresholds, the model and reasoning level of each role, and the Cloud tab's config file. `bb orchestrator --help`
lists the CLI.

### Orchestrator notifications only

`notifyOnlyOrchestrator` (off by default) limits bb's notifications to the orchestrator. Turn it on or off with:

```sh
bb plugin config orchestrator set notifyOnlyOrchestrator true    # or false
```

You can also use the "Orchestrator notifications only" switch under Settings → Installed plugins → Orchestrator.

When it is on:

| Source | Notifies you? |
|---|---|
| A card entering Needs you (a question, plan, merge card or rule offer) | Yes. A click opens the asking agent's thread. |
| A lead's deliverable | Yes. A click opens the lead's thread. |
| The CoS thread (where you talk to the orchestrator) | Yes, at the level it had before you turned the setting on. |
| Leads, threads, the Steward, and every thread outside the orchestrator | No: muted. You follow them through cards and deliverables. |

How it works:

- Turning it on saves the push-notifications plugin's `defaultLevel` and `childLevel`, then sets both to `muted`.
- It gives the CoS thread its own level, so the CoS keeps notifying.
- Cards and deliverables go out through push-notifications' `notifications.send`, which thread levels don't affect.
- A thread you gave its own level (`bb push-notifications thread <id> --level ...`) keeps that level.
- Turning it off puts `defaultLevel` and `childLevel` back exactly as they were, and clears the CoS level the setting
  added. A CoS level you changed yourself in the meantime stays.
- The saved levels survive restarts and reinstalls. While the setting is on, the plugin re-checks every minute and sets
  the two levels back to `muted` if they changed, so change them by turning the setting off.
- Turn the setting off before you disable or remove the plugin. Otherwise the two levels stay `muted`.

Card and deliverable pushes still need `pushNeedsYou` on. They never go to a phone. While the push-notifications
plugin's mobile channel is on (`mobileEnabled`), the orchestrator sends no card or deliverable push at all, and says
so in Activity. Desktop and web then get only the CoS thread's notifications. To get cards on desktop and web, turn mobile push off
(`bb plugin config push-notifications set mobileEnabled false`), then switch `pushNeedsYou` off and on.

### The Pathways tab

Pathways shows a read-only dependency and what's-next map for one project at a time. Every project works out of the box
with a local map built from its lead status steps, active threads, open decision cards, and open PRs. To map a Linear
project instead, set `linearApiKey` in Orchestrator plugin settings and add `linearProjectId` to
`projects/<slug>/project.json` (if `linearProjectId` is set without `linearApiKey`, Pathways falls back to the local
map with a notice). Optionally set `linearMapIssue` to an identifier such as `ENG-123` to use that issue and its
direct sub-issues regardless of labels; otherwise Pathways looks for the `wayfinder:map` label.

Each ticket shows every open PR explicitly linked in its Linear attachments or description, with separate state, proof,
and wait lane; merged and closed PRs leave the forward view. Dependency cycles are highlighted with a warning banner and
red back-edges. The page never writes to Linear; the included
[pathways-linear skill](orchestrator/skills/pathways-linear/SKILL.md) tells agents how to build and update a map in
Linear with a key you give them. Wheel or pinch to zoom, drag to pan, and use `+`, `−`, `Next`, or `Fit` to navigate
the canvas.

### The Cloud tab

The Cloud tab is always on the page. It stays empty until the machine has a config file that says which AWS accounts
and GCP projects are dev or prod. Until then, the tab shows the path it looked for. To turn it on, on the machine bb
runs on:

1. Install the `aws` CLI v2, `gcloud`, or both.
2. Copy the example config to the default path, then list your own accounts and projects in it:

   ```sh
   mkdir -p ~/.config/bb-cloud-switch && chmod 700 ~/.config/bb-cloud-switch
   cp orchestrator/cloud/config.example.json ~/.config/bb-cloud-switch/config.json
   chmod 600 ~/.config/bb-cloud-switch/config.json
   ```

   To keep the file somewhere else, set `cloudConfigPath` ("Cloud tab config file").
3. Click **Check again** on the Cloud tab.

The config is required because the tab must know which targets are prod: prod is never one click. See
[orchestrator/cloud/README.md](orchestrator/cloud/README.md) for the file's format.

### The Open PRs tab

The Open PRs tab lists every open PR your GitHub login authored, across repos. It reads GitHub with the `gh` login on
the machine bb runs on, and only reads: it never comments, reviews, labels or posts.

Each row shows:
- the title, which opens the PR in a bb pane;
- the project and lead, when one of the orchestrator's threads made the PR (matched by its PR or its branch);
- draft or ready, the review state with approvals against what the branch requires, CI and mergeability;
- a 1–2 line summary from the PR body's TL;DR section, else its first paragraph. It's extracted by code, with no model,
  and recomputed only when the PR's head commit changes.

**Needs review** lists the PRs that are ready (not drafts), not yet fully approved, and not failing CI. **All** lists
every open PR. In a wide pane each PR is one row (title, PR link, review state, CI, reviewers, age); in a narrow pane, a
card with the same facts. Expanding a row or a card shows the summary, the project and lead, and the rest.

**First review**, **Re-review** and **Approved on head** split the PRs by who has reviewed them. Only people count:
bots (CodeRabbit included) and the PR's author never do, and a comment after an approval doesn't take it back.
- First review: no person has reviewed it yet. Its ask names the requested reviewers, else up to three suggested ones.
- Re-review: someone's latest review is on an older commit. Its ask names those reviewers under "Reviewers to re-ask".
- Approved on head: a person approved the current commit.

On Needs review, First review and Re-review, the review ask and Post use that filter's PRs. After a copy or a post
succeeds, **Since your last copy** lists what changed in that filter's PRs: new ones, new commits, review, CI or title
changes, and PRs merged or closed (only when GitHub says so). The ticked box puts that list above the copied text,
and nothing is added when nothing changed. A failed copy or post never resets it. Post's confirm says who gets pinged.

Suggested reviewers are the CODEOWNERS of the changed files, then whoever reviewed the same folders in the repo's recent
merged PRs. A login is tagged `@handle` only if `slackHandleMap` maps it. Anyone else is shown by plain name, never
guessed.

**Post to code reviews…** opens one dialog over the list with the review ask: each PR's full URL on its own line with a
summary bullet under it, then the reviewers. It has a tick per PR, Since your last copy, who it pings, and **Copy**.
PRs from `reviewExcludedProjects` start unticked, and Copy copies only the ticked PRs.
Confirm copies the text and opens `reviewChannel` in Slack, then says "Copied. Paste it in #<channel>". You paste and
send it yourself; the plugin has no Slack token and sends nothing.

The tab checks GitHub no more often than `prPollMinutes`, and only while it is open. Its settings are all empty by
default:

| Setting | What it does |
|---|---|
| `githubLogin` | Your GitHub login. Empty: the tab says to set it. |
| `reviewChannel` | The code-review channel: a name (`team-reviews`) or an https link to it. |
| `reviewExcludedProjects` | Project slugs, separated by commas or spaces, whose PRs start unticked in Post. |
| `slackHandleMap` | A JSON object of GitHub login to Slack handle, e.g. `{"some-login": "slackname"}`. |

```sh
bb plugin config orchestrator set githubLogin <your-login>
bb plugin config orchestrator set reviewChannel <channel-name>
bb plugin config orchestrator set slackHandleMap '{"<github-login>": "<slack-handle>"}'
```

### The CodeRabbit review queue

The **CodeRabbit** tab posts `@coderabbitai review` on one queued PR at a time, at most once an hour, through the `gh`
login on a connected machine. You add, reorder and pin PRs; a pinned PR goes first, then one human approval on the head,
then queue order. An optional model picker (off by default) can rank the eligible PRs from numbers only, in a short bb
thread that is archived after it answers; any failure falls back to that order. Heads CodeRabbit already reviewed, drafts and PRs asked in the last 3 hours are
skipped. **Schedule** (every 65 minutes) and **Auto** (adds your own PRs with passing required checks) start off.
**`reviewQueueDryRun` starts on**: the queue picks a PR and shows what it would post, and posts nothing, until you
turn it off in the plugin settings. With dry-run off, **Run now** shows the PR and the exact comment, and posts only
when you confirm. Agents can read the queue but can't change it.

## Development

```sh
(cd orchestrator && npm install && npm test && npm run typecheck)
(cd usage-meter && npm install)
(cd codex-lb && npm install && npm test && npm run typecheck)
bb plugin install path:$PWD/orchestrator   # run your checkout in bb; bb plugin reload orchestrator after a change
```

## Licenses and third-party notices

- This repository is under the MIT License, see [LICENSE](LICENSE). Usage Meter carries its own MIT license with its
  original author's copyright, see [usage-meter/LICENSE](usage-meter/LICENSE).
- **shadcn/ui** components are copied into `orchestrator/app/ui/` under the MIT License, see
  [orchestrator/app/ui/LICENSE](orchestrator/app/ui/LICENSE).
- **EmulatorJS** (GPL-3.0) and its **mGBA** core (MPL-2.0) are not part of this repository. The Game Boy tab loads them
  at runtime from the EmulatorJS CDN, and their licenses apply to that code. No game ROM is included: you supply your
  own, legally obtained.
- **Pokémon** are off by default and no Pokémon images are part of this repository. With the `pokemon` setting on and
  `monTheme` set to `pokemon`, sprites load at runtime from the PokeAPI sprites project. See [orchestrator/NOTICE-pokemon.md](orchestrator/NOTICE-pokemon.md).
- **Digimon** colour V-pet pixel sprites load at runtime from [Humulos's Digitama Hatchery](https://humulos.com/digimon/) when `pokemon` is on and `monTheme` is `digimon`. CSS alternates two single-frame GIFs; reduced motion shows frame 1. No images are bundled. See [orchestrator/NOTICE-digimon.md](orchestrator/NOTICE-digimon.md).

### Trademarks

Pokémon and the Pokémon character names are trademarks of Nintendo, Creatures Inc. and GAME FREAK inc. Game Boy and
Game Boy Advance are trademarks of Nintendo. Other names belong to their owners. This project is not affiliated with,
sponsored by or endorsed by any of them; the names are used only to identify the things they refer to.

### Inbound Slack bot watchers

Onboard a personal bot with `bb orchestrator slack-watch setup`, route allowed channels to local inboxes, and track
full-scan heartbeats in Multiplayer. Setup starts paused and the watcher never posts. See the
[setup and troubleshooting guide](orchestrator/slack-watch/README.md).
