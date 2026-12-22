// BB has no settings section field, so the plugin groups settings by label.
import type { PluginSettingDescriptor } from "@get-bb/plugin-sdk";

export type SectionDef = { title: string; keys: readonly string[] };

export const SECTIONS: readonly SectionDef[] = [
{ title: "General", keys: ["ownerName", "cosTitle", "homeProjectId", "hiddenTabs", "showGameBoy", "showCloud", "showFactory", "factoryRefreshMinutes", "scopeDiscussion", "pokemon", "personaPack", "pageBackground", "contentWidth"] },
  { title: "Folders", keys: ["stateDir", "projectsDir", "projectRecord"] },
  { title: "Session management", keys: ["cosContextWindow", "stewardContextWindow", "leadContextWindow", "threadContextWindow", "cosCompactTokens", "newProjectAutocompactPct"] },
  {
    title: "Starting agents",
    keys: ["leadProvider", "leadModel", "leadReasoning", "cosProvider", "cosModel", "cosReasoning", "stewardProvider", "stewardModel", "stewardReasoning", "threadProvider", "threadModel", "threadReasoning", "threadPermissionMode", "threadPermissionProviders"],
  },
  { title: "Mail and inbox", keys: ["ownerActionRecheckHours", "ownerActionStaleHours", "escalateMinutes", "timeoutPlanRule", "batchInbox", "inboxDebounceMs", "inboxGapMs", "inboxSteerAfterMs", "resendMinutes", "integrationRoutes"] },
  { title: "Host alarms", keys: ["diskPct", "swapPct", "memPct", "cpuPct", "sustainSeconds", "sampleSeconds", "diskPath"] },
  { title: "Notifications", keys: ["pushNeedsYou", "notifyOnlyOrchestrator"] },
  { title: "Retention", keys: ["retentionDays", "activityRetentionDays"] },
  {
    title: "Pull requests",
    keys: ["prPollMinutes", "githubLogin", "reviewChannel", "reviewExcludedProjects", "slackHandleMap", "reviewQueueDryRun", "slackToken"],
  },
  { title: "Linear", keys: ["linearWorkspace", "linearTeams", "linearApiKey"] },
  {
    title: "Memory and dreams",
    keys: ["memoryConfig", "memoryConfigEnv", "memorySearch", "dreamsEnabled", "dreamDailyAt", "dreamZone", "memoryUnits", "memoryTimers"],
  },
  { title: "Cloud", keys: ["cloudConfigPath", "gcpLoginConfig"] },
  {
    title: "Game Boy",
    keys: [
      "aiPlayerEndpoint",
      "aiPlayerModel",
      "aiPlayerKeyFile",
      "aiPlayerKeyName",
      "aiPlayerKey",
      "aiPlayerHeaders",
      "aiPlayerName",
      "aiPlayerGapSeconds",
      "aiPlayerSessionCalls",
      "aiPlayerDayCalls",
    ],
  },
];

const OLD_PREFIX = /^(Open PRs|Game Boy AI player|Tools|Cloud tab): /;

export function sectionOf(key: string): string | null {
  return SECTIONS.find((s) => s.keys.includes(key))?.title ?? null;
}

export function sectionLabel(title: string, label: string): string {
  if (label.startsWith(`${title}: `)) return label;
  return `${title}: ${label.replace(OLD_PREFIX, "")}`;
}

export function organize<T extends Record<string, PluginSettingDescriptor>>(descriptors: T): T {
  const out: Record<string, PluginSettingDescriptor> = {};
  for (const s of SECTIONS) {
    for (const key of s.keys) {
      const d = descriptors[key];
      if (d) out[key] = { ...d, label: sectionLabel(s.title, d.label) };
    }
  }
  for (const [key, d] of Object.entries(descriptors)) if (!(key in out)) out[key] = { ...d, label: sectionLabel("Other", d.label) };
  return out as T;
}
