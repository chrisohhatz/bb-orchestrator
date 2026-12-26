import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import cloud from "./cloud/host.ts";
import { orchHostContract } from "./host-contract.ts";
import { gh, prHandlers } from "./open-prs/host.ts";
import { parseLogin, parseMerged, parseReleases, sinceGhArgs } from "./core/since.ts";
import { queueHandlers } from "./review-queue/host.ts";
import { mpHandlers } from "./multiplayer/host.ts";
import factory from "./factory/host.ts";

const sinceHandlers = {
  "board.repoActivity": async ({ repo, day }: { repo: string; day: string }) => ({
    merged: parseMerged(await gh(sinceGhArgs.merged(repo, day))),
    releases: await gh(sinceGhArgs.releases(repo)).then((r) => parseReleases(r, repo), () => []),
  }),
  "board.ghLogin": async () => {
    const login = parseLogin(await gh(sinceGhArgs.login(), true));
    if (!login) throw new Error("gh api user gave no login");
    return { login };
  },
};

const exec = promisify(execFile);
const pseudoRefs = new Set(["AUTO_MERGE", "BISECT_HEAD", "CHERRY_PICK_HEAD", "FETCH_HEAD", "HEAD", "MERGE_HEAD", "ORIG_HEAD", "REVERT_HEAD"]);

export async function checkBaseBranch({ path, branch }: { path: string; branch: string }): Promise<"ok" | "invalid" | "missing"> {
  const git = async (args: string[]) => exec("git", args, { cwd: path, timeout: 5000 }).then(({ stdout }) => stdout.replace(/\r?\n$/, ""), (error: { code?: string | number }) => {
    if (typeof error.code !== "number") throw error;
    return null;
  });
  if (pseudoRefs.has(branch) || (await git(["check-ref-format", "--branch", branch])) !== branch) return "invalid";
  const refs = branch.startsWith("refs/") ? [branch] : [`refs/heads/${branch}`, `refs/remotes/${branch}`, `refs/remotes/origin/${branch}`, `refs/tags/${branch}`];
  const commits = await Promise.all(refs.map((ref) => git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`])));
  return commits.some(Boolean) ? "ok" : "missing";
}

export default experimental_defineHostEntry({
  contract: orchHostContract,
  handlers: { ...cloud.handlers, ...prHandlers, ...queueHandlers, ...mpHandlers, ...factory.handlers, ...sinceHandlers, "repo.checkBaseBranch": checkBaseBranch },
});
