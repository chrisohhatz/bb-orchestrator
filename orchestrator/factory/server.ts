import { type BbPluginApi } from "@get-bb/plugin-sdk";
import { factoryPageContract } from "./contract.ts";
import { factoryHostContract } from "./host-contract.ts";
import { attributeSlot } from "./core/parse.ts";
import { hostname } from "node:os";

export type FactorySettings = { showFactory: boolean; factoryRefreshMinutes: number | string; factoryHealthUrl?: string; factoryMegaDir?: string; factoryPoolDir?: string; factoryQaRcptDir?: string; factorySlotQueueMd?: string };
export type FactoryAgent = { address: string; role: string; status: string; project: string | null; threadId: string; parentThreadId?: string | null };
export type FactoryAlarm = { id: string; level: string; at: number; text: string };
export type FactorySource = { agents: () => FactoryAgent[]; alarms: () => FactoryAlarm[] };

export function groupThreads(agents: FactoryAgent[]) {
  const byLead = new Map<string, FactoryAgent[]>();
  const leads = new Map<string, FactoryAgent>();
  for (const agent of agents) {
    if (agent.role === "lead") leads.set(agent.project ?? agent.address, agent);
  }
  const keyFor = (agent: FactoryAgent): string => {
    if (agent.role === "lead") return agent.project ?? agent.address;
    const parent = agent.parentThreadId ? agents.find((entry) => entry.threadId === agent.parentThreadId) : undefined;
    if (parent?.role === "lead") return parent.project ?? parent.address;
    return agent.project ?? "other";
  };
  for (const agent of agents) {
    if (agent.role !== "thread" && agent.role !== "lead") continue;
    if (agent.status === "stopped" || agent.status === "archived") continue;
    const key = keyFor(agent);
    const list = byLead.get(key) ?? [];
    list.push(agent);
    byLead.set(key, list);
  }
  return [...byLead.entries()].map(([project, threads]) => {
    const lead = leads.get(project);
    return {
      lead: lead?.address ?? `lead:${project}`,
      project: lead?.project ?? threads[0]?.project ?? project,
      active: threads.filter((t) => t.status === "active").length,
      idle: threads.filter((t) => t.status === "idle").length,
      error: threads.filter((t) => t.status === "error").length,
      total: threads.length,
      threads: threads.map((t) => ({ address: t.address, role: t.role, status: t.status, project: t.project, threadId: t.threadId })),
    };
  }).sort((a, b) => a.lead.localeCompare(b.lead));
}

export function registerFactory(bb: BbPluginApi, settings: () => FactorySettings, source: FactorySource) {
  const host = bb.hosts.experimental_client({ contract: factoryHostContract });
  const hostCache = new Map<string, { at: number; promise: ReturnType<typeof host.call<"fx.read">> }>();
  const hosts = async () => (await bb.sdk.hosts.list()).filter((h) => h.type === "persistent" && h.lifecycle.phase === "active" && h.status === "connected").map((h) => ({ id: h.id, name: h.name }));
  bb.rpc.register(factoryPageContract, {
    "fx.snapshot": async ({ hostId }) => {
      const refreshMinutes = Number(settings().factoryRefreshMinutes) === 15 ? 15 : 5;
      const hs = await hosts();
      const local = hostname().toLowerCase();
      const preferred = hs.find((h) => h.name.toLowerCase().includes("factory")) ?? hs.find((h) => h.name.toLowerCase() === local) ?? hs[0];
      const id = hs.find((h) => h.id === hostId)?.id ?? preferred?.id ?? null;
      const hostName = hs.find((h) => h.id === id)?.name ?? null;
      let threads: { ok: true; data: { groups: ReturnType<typeof groupThreads> } } | { ok: false; reason: string };
      try { threads = { ok: true, data: { groups: groupThreads(source.agents()) } }; } catch (e) { threads = { ok: false, reason: e instanceof Error ? e.message : String(e) }; }
      let alarms: { ok: true; data: { alarms: FactoryAlarm[] } } | { ok: false; reason: string };
      try { alarms = { ok: true, data: { alarms: source.alarms().slice(0, 10) } }; } catch (e) { alarms = { ok: false, reason: e instanceof Error ? e.message : String(e) }; }
      const empty = (reason: string) => ({ ok: false as const, reason });
      if (!id) {
        return {
          takenAt: Date.now(), refreshMinutes, hostId: null, hostName: null,
          disk: empty("no connected machine"), cpu: empty("no connected machine"), memory: empty("no connected machine"),
          pool: empty("no connected machine"), docker: empty("no connected machine"), preview: empty("no connected machine"), qaQueue: empty("no connected machine"),
          threads, alarms,
        };
      }
      const s = settings();
      const readOpts = {
        healthUrl: s.factoryHealthUrl?.trim() ? s.factoryHealthUrl.trim() : null,
        megaDir: s.factoryMegaDir?.trim() ? s.factoryMegaDir.trim() : null,
        poolDir: s.factoryPoolDir?.trim() ? s.factoryPoolDir.trim() : null,
        qaRcptDir: s.factoryQaRcptDir?.trim() ? s.factoryQaRcptDir.trim() : null,
        slotQueueMd: s.factorySlotQueueMd?.trim() ? s.factorySlotQueueMd.trim() : null,
      };
      const cached = hostCache.get(id);
      let dataPromise: Promise<Awaited<ReturnType<typeof host.call<"fx.read">>>>;
      if (cached && Date.now() - cached.at < 10_000) {
        dataPromise = cached.promise;
      } else {
        dataPromise = host.call("fx.read", readOpts, { hostId: id });
        hostCache.set(id, { at: Date.now(), promise: dataPromise });
      }
      try {
        const data = await dataPromise;
        if (data.pool.ok) {
          const byThread = new Map<string, string>();
          for (const agent of source.agents()) if (agent.project) byThread.set(agent.threadId, agent.project);
          data.pool.data.slots = data.pool.data.slots.map((slot) => ({ ...slot, project: attributeSlot({ holder: slot.holder, branch: slot.branch, ancestorThreads: slot.ancestorThreads }, byThread) }));
        }
        return { ...data, refreshMinutes, hostId: id, hostName, threads, alarms };
      } catch (e) {
        const reason = `machine read failed: ${e instanceof Error ? e.message : String(e)}`;
        bb.log.warn(`factory: ${reason}`);
        const failed = { ok: false as const, reason };
        return { takenAt: Date.now(), refreshMinutes, hostId: id, hostName, disk: failed, cpu: failed, memory: failed, pool: failed, docker: failed, preview: failed, qaQueue: failed, threads, alarms };
      }
    },
  });
}
