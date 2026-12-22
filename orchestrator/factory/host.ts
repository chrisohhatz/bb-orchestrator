import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { factoryHostContract } from "./host-contract.ts";
import { readFactoryHost } from "./core/read.ts";

export default experimental_defineHostEntry({
  contract: factoryHostContract,
  handlers: {
    "fx.read": (input) => readFactoryHost({ allowDu: process.env.FX_DISABLE_DU !== "1", healthUrl: input.healthUrl, megaDir: input.megaDir, poolDir: input.poolDir, qaRcptDir: input.qaRcptDir, slotQueueMd: input.slotQueueMd }),
  },
});
