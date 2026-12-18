// Offline initialization only. Never manufacture a replacement for a missing deployed ledger.
import { readFileSync, lstatSync } from "node:fs";
import { openPool } from "./pool.mjs";
const hosts = process.env.TEAM_WORKBENCH_HOSTS.split(",");
const [mode, old] = process.argv.slice(2);
let seed;
if (mode === "--fresh-unused-hosts" && !old) seed = null;
else if (mode === "--import-first" && old) {
  const st = lstatSync(old);
  if (!st.isFile() || st.uid !== process.getuid() || st.nlink !== 1 || st.mode & 0o077)
    throw Error("Invalid migration file");
  seed = { host: hosts[0], id: readFileSync(old, "utf8").replace(/\r?\n$/, "") };
} else throw Error("Choose --import-first <legacy-binding> or --fresh-unused-hosts");
openPool(process.env.TEAM_HOST_LEDGER, hosts, seed).close();
for (const hostname of hosts)
  console.log(
    "  - hostname: " +
      hostname +
      "\n    service: unix:/run/user/" +
      process.getuid() +
      "/orca-team-portal-edge/portal.sock\n    originRequest:\n      httpHostHeader: " +
      hostname,
  );
