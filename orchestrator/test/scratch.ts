import { join } from "node:path";

export function testScratchDir(): string {
  return process.env.TMPDIR
    ? join(process.env.TMPDIR, `bb-orchestrator-scratch-${process.pid}`)
    : join(import.meta.dirname, "..", ".scratch-test");
}
