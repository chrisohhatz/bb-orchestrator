import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { diskPanel, cpuPanel, memoryPanel, poolPanel, dockerPanel, previewPanel, receiptsPanel } from "./host-contract.ts";

const threadsPanel = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), data: z.object({ groups: z.array(z.object({
    lead: z.string(), project: z.string().nullable(), active: z.number(), idle: z.number(), error: z.number(), total: z.number(),
    threads: z.array(z.object({ address: z.string(), role: z.string(), status: z.string(), project: z.string().nullable(), threadId: z.string() })),
  })) }) }),
  z.object({ ok: z.literal(false), reason: z.string() }),
]);
const alarmsPanel = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), data: z.object({ alarms: z.array(z.object({ id: z.string(), level: z.string(), at: z.number(), text: z.string() })) }) }),
  z.object({ ok: z.literal(false), reason: z.string() }),
]);
export const factorySnapshotSchema = z.object({
  takenAt: z.number(), refreshMinutes: z.number(), hostId: z.string().nullable(), hostName: z.string().nullable(),
  disk: diskPanel, cpu: cpuPanel, memory: memoryPanel, pool: poolPanel, docker: dockerPanel, preview: previewPanel, qaQueue: receiptsPanel,
  threads: threadsPanel, alarms: alarmsPanel,
});
export type FactorySnapshot = z.infer<typeof factorySnapshotSchema>;

export const factoryPageContract = defineRpcContract({
  "fx.snapshot": {
    input: z.object({ hostId: z.string().nullable() }).strict(),
    output: factorySnapshotSchema,
  },
});
