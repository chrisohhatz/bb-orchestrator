import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { cloudHostDefs } from "./cloud/host-contract.ts";
import { prHostDefs } from "./open-prs/host-contract.ts";
import { queueHostDefs } from "./review-queue/host-contract.ts";
import { mpHostDefs } from "./multiplayer/host-contract.ts";
import { sinceHostDefs } from "./core/since.ts";
import { factoryHostDefs } from "./factory/host-contract.ts";

export const orchHostContract = defineRpcContract({
  ...cloudHostDefs, ...prHostDefs, ...queueHostDefs, ...mpHostDefs, ...sinceHostDefs, ...factoryHostDefs,
  "repo.checkBaseBranch": {
    input: z.object({ path: z.string(), branch: z.string() }),
    output: z.enum(["ok", "invalid", "missing"]),
  },
});
