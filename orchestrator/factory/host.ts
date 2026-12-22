import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { factoryHostContract } from "./host-contract.ts";
import { readFactoryHost } from "./core/read.ts";

export default experimental_defineHostEntry({
  contract: factoryHostContract,
  handlers: {
    "fx.read": () => readFactoryHost({ allowDu: process.env.FX_DISABLE_DU !== "1" }),
  },
});
