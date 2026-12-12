import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DIGIMON_LINES, allDigimonNames } from "../digimon.ts";
import { monByName, monSprite } from "../mons.ts";

const run = promisify(execFile);
const names = allDigimonNames().sort();
const expected = new Map<string, Set<string>>();
for (const line of Object.values(DIGIMON_LINES)) {
  const stages = line.length === 4 ? ["Child", "Adult", "Perfect", "Ultimate"] : line.length === 3 ? ["Baby II", "Child", "Adult"] : ["Ultimate"];
  line.forEach((name, i) => expected.set(name, new Set([...(expected.get(name) ?? []), stages[i]!])));
}
let next = 0;
let failures = 0;
const results = new Map<string, string>();
await Promise.all(Array.from({ length: 6 }, async () => {
  while (next < names.length) {
    const name = names[next++]!;
    const api = `https://digi-api.com/api/v1/digimon/${encodeURIComponent(name)}`;
    const image = monSprite(monByName(name)!, false);
    try {
      const args = ["-s", "--retry", "2", "--max-time", "45"];
      const { stdout: body } = await run("curl", [...args, api]);
      const data = JSON.parse(body);
      const canonical = data.name;
      const stages: string[] = (data.levels ?? []).map((level: { level: string }) => level.level);
      const { stdout: status } = await run("curl", [...args, "-o", "/dev/null", "-w", "%{http_code} %{content_type}", image]);
      const pass = canonical === name && status === "200 image/png" && [...expected.get(name)!].every((stage) => stages.includes(stage));
      if (!pass) failures++;
      results.set(name, `${pass ? "PASS" : "FAIL"} ${name} | API ${canonical} (${stages.join(", ")}) | ${status} | ${image}`);
    } catch (error) {
      failures++;
      results.set(name, `FAIL ${name} | ${String(error)}`);
    }
  }
}));
console.log('curl -s --retry 2 --max-time 45 https://digi-api.com/api/v1/digimon/<encoded-name>');
console.log('curl -s --retry 2 --max-time 45 -o /dev/null -w "%{http_code} %{content_type}" https://digi-api.com/images/digimon/w/<encoded-name>.png');
for (const name of names) console.log(results.get(name));
console.log(`${names.length} names checked; ${failures} failures`);
process.exitCode = failures ? 1 : 0;
