import { responses } from "./inference.mjs";
import { once } from "node:events";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
export async function provider(tmp, observe, engine = resolve("runtime/inference.sock")) {
  const path = "/" + randomBytes(24).toString("hex") + "/v1";

  const server = responses(
    engine,
    (r) => r.url === path + "/responses" && r.headers.origin === undefined,
    observe,
  );
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    mkdirSync(tmp + "/bin");
    symlinkSync(process.env.HOME + "/.npm-global/bin/codex", tmp + "/bin/codex");
    mkdirSync(tmp + "/.codex");
    writeFileSync(
      tmp + "/.codex/config.toml",
      `model_provider="team"
model="team-qwen"
[model_providers.team]
name="Local Qwen"
base_url="http://127.0.0.1:${server.address().port}${path}"
wire_api="responses"
requires_openai_auth=false
supports_websockets=false
`,
      { mode: 0o600 },
    );
    return {
      stop() {
        server.close();
        server.closeAllConnections();
      },
    };
  } catch (e) {
    server.close();
    throw e;
  }
}
