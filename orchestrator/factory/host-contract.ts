import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const panel = <T extends z.ZodTypeAny>(data: T) => z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), data }),
  z.object({ ok: z.literal(false), reason: z.string() }),
]);

export const diskPanel = panel(z.object({
  mounts: z.array(z.object({ filesystem: z.string(), size: z.string(), used: z.string(), avail: z.string(), percent: z.number(), mount: z.string() })),
  tmpInodes: z.object({ filesystem: z.string(), usedI: z.string(), availI: z.string(), percent: z.number(), mount: z.string() }).nullable(),
}));
export const cpuPanel = panel(z.object({
  busyPct: z.number(), idlePct: z.number(), iowaitPct: z.number(), load1: z.number(), load5: z.number(), load15: z.number(), cores: z.number(),
}));
export const memoryPanel = panel(z.object({
  memTotalKb: z.number(), memAvailableKb: z.number(), swapTotalKb: z.number(), swapFreeKb: z.number(), swapPct: z.number(), swapPagesPerSec: z.number(),
}));
export const poolPanel = panel(z.object({
  total: z.number(), available: z.number(), leased: z.number(), quarantined: z.number(), updatedAt: z.number(),
  slots: z.array(z.object({ slot: z.number(), status: z.string(), state: z.enum(["working", "idle", "stale", "quarantined"]), holder: z.string().nullable(), branch: z.string().nullable(), leasedAt: z.number().nullable(), quarantined: z.boolean(), reason: z.string().nullable(), path: z.string(), activityAt: z.number().nullable(), sizeBytes: z.number().nullable(), sizeAt: z.number().nullable(), large: z.boolean(), checkout: z.boolean(), project: z.string().nullable(), procCpuPct: z.number().nullable(), procRssKb: z.number().nullable(), procCount: z.number(), topProcesses: z.array(z.object({ name: z.string(), cpuPct: z.number() })), ancestorThreads: z.array(z.string()) })),
}));
export const dockerPanel = panel(z.object({
  containers: z.array(z.object({ name: z.string(), image: z.string(), state: z.string(), status: z.string() })),
}));
export const previewPanel = panel(z.object({
  branch: z.string(), servingSha: z.string(), baseSha: z.string(), readAt: z.string(), members: z.array(z.number()),
  verified: z.boolean(), healthConfigured: z.boolean(), liveSha: z.string().nullable(), preparing: z.array(z.string()), preparingCount: z.number(),
  frozen: z.array(z.object({ at: z.string(), label: z.string() })),
  latestRunDir: z.string().nullable(), latestRunAt: z.number().nullable(), rowsState: z.enum(["running", "not-running", "unknown"]), rowsSignalAt: z.number().nullable(),
}));
export const receiptsPanel = panel(z.object({
  queued: z.array(z.object({ wrapper: z.string(), pr: z.string(), sha: z.string(), lane: z.string() })),
  running: z.array(z.object({ lane: z.string(), pr: z.string(), sha: z.string(), startedAt: z.string() })),
  results: z.array(z.object({ time: z.string(), pr: z.string(), sha: z.string(), outcome: z.string() })),
  lastLaunched: z.object({ pr: z.string(), lane: z.string(), time: z.string() }).nullable(),
  queueUpdatedAt: z.number(),
}));
export const hostSnapshotSchema = z.object({
  takenAt: z.number(),
  disk: diskPanel,
  cpu: cpuPanel,
  memory: memoryPanel,
  pool: poolPanel,
  docker: dockerPanel,
  preview: previewPanel,
  qaQueue: receiptsPanel,
});
export type HostSnapshot = z.infer<typeof hostSnapshotSchema>;

export const factoryHostDefs = {
  "fx.read": { input: z.object({ healthUrl: z.string().nullable(), megaDir: z.string().nullable(), poolDir: z.string().nullable(), qaRcptDir: z.string().nullable(), slotQueueMd: z.string().nullable() }).strict(), output: hostSnapshotSchema, experimental_retryable: true },
} as const;
export const factoryHostContract = defineRpcContract(factoryHostDefs);
