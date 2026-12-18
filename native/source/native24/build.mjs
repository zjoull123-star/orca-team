import { createRequire } from "node:module";
import fs from "node:fs";
import { brotliDecompressSync } from "node:zlib";
import { createHash } from "node:crypto";
import path from "node:path";
const portal = new URL(process.env.TEAM_PORTAL || "https://gbos.example.invalid/");
if (portal.protocol !== "https:" || portal.href !== portal.origin + "/")
  throw Error("Expected HTTPS portal origin");
const root = process.env.ORCA_ROOT || path.resolve("../upstream");
const require = createRequire(root + "/package.json");
const base = root + "/out/mobile-web/";
const { assets, buildId, routes, desktopVersion } = require(base + "manifest.json");
// The bundle ID changes with any mobile source edit; the per-asset digests
// below still bind every file to this build's own manifest.
if (desktopVersion !== "1.4.310" || !/^[0-9a-f]{64}$/.test(buildId))
  throw Error("Unexpected bundle");
for (const a of assets) {
  if (
    (a.path !== "index.html" && !/^(assets|catalogs)\/[\w./-]+$/.test(a.path)) ||
    a.path.includes("..")
  )
    throw Error(a.path);
  const data = fs.existsSync(base + a.path)
    ? fs.readFileSync(base + a.path)
    : brotliDecompressSync(fs.readFileSync(base + a.path + ".br"));
  if (createHash("sha256").update(data).digest("hex") !== a.sha256) throw Error(a.path);
  if (a.path === "index.html") continue;
  fs.mkdirSync(path.dirname("dist/" + a.path), { recursive: true });
  fs.writeFileSync("dist/" + a.path, data);
}
await require("esbuild").build({
  entryPoints: ["adapter.ts"],
  outfile: "dist/assets/team.js",
  bundle: true,
  platform: "browser",
  target: "es2022",
  alias: {
    "orca-shared": root + "/src/shared",
    "mobile-src": root + "/mobile/src",
    "web-src": root + "/src/renderer/src/web",
    "@": root + "/src/renderer/src",
  },
  define: {
    PORTAL: JSON.stringify(portal.href),
    BUILD: JSON.stringify(buildId),
    ROUTES: JSON.stringify(routes),
    "process.env.NODE_ENV": '"production"',
    "import.meta.env.DEV": "false",
  },
  plugins: [
    {
      name: "translation",
      setup(b) {
        b.onResolve({filter:/^expo-crypto$/},()=>({path:"crypto",namespace:"webcrypto"}));b.onLoad({filter:/.*/,namespace:"webcrypto"},()=>({contents:"export const getRandomBytes=n=>globalThis.crypto.getRandomValues(new Uint8Array(n))"}))
        b.onResolve({filter:/\/mobile-i18n$/},()=>({path:"translate",namespace:"fallback"}));
        b.onResolve({ filter: /^@\/i18n\/i18n$/ }, () => ({
          path: "translate",
          namespace: "fallback",
        }));
        b.onLoad({ filter: /.*/, namespace: "fallback" }, () => ({
          contents: "export const translate=(key,english)=>english||key",
        }));
      },
    },
  ],
});
const html = fs.readFileSync(base + "index.html", "utf8");
const entry = html.match(/<script type="module" src="(.*?)"><\/script>/)[1];
fs.writeFileSync(
  "dist/web-index.html",
  html
    .replace("<title>Orca</title>", "<title>Orca Team</title>")
    .replace(
      /<script type="module" src=".*?"><\/script>/,
      '<script defer src="/assets/team.js" data-entry="' + entry + '"></script>',
    ),
);
fs.copyFileSync(root + "/LICENSE", "dist/LICENSE");
console.log(assets.length, "verified assets", routes.length, "routes");
const dest = "dist/web-index.html";
fs.writeFileSync(
  dest,
  fs.readFileSync(dest, "utf8").replace(
    "</head>",
    `<meta name="referrer" content="no-referrer"><style>
body{margin:0;display:flex;flex-direction:column;font:16px system-ui;color:#162844;background:#f4f7fc}
#team-status{display:flex;gap:6px;flex-wrap:wrap;align-items:center;justify-content:space-between;background:#102647;color:white;padding:9px clamp(14px,3vw,40px);font-size:14px}
#team-status span{flex:1;min-width:72px}
#team-status > button{color:white;background:#254579;border:1px solid #7396ca;border-radius:8px;padding:8px 14px;cursor:pointer;white-space:nowrap}
#root{min-height:0;height:0;flex:1 1 0;width:100%;max-width:1360px;margin:0 auto;justify-content:center;align-items:stretch}
#root{overflow:hidden}
#team-ai{box-sizing:border-box;width:min(94vw,680px);height:min(82dvh,780px);background:#f6f8fc;color:#152744;border:0;border-radius:18px;padding:16px;margin:auto;font:16px/1.5 system-ui}
#team-ai[open]{display:flex;flex-direction:column;gap:12px}
#team-ai::backdrop{background:#08193388}
#team-ai header,#team-ai form{display:flex;align-items:center;justify-content:space-between;gap:8px}
#team-ai section{flex:1;overflow:auto}
#team-ai article{padding:10px 14px;white-space:pre-wrap;overflow-wrap:anywhere;background:white;border-radius:14px;margin:10px 10% 10px 0}
#team-ai .user{background:#dfeafa;margin:10px 0 10px 10%}
#team-ai p,#team-ai div{color:#506787;font-size:14px}
#team-ai textarea{font:inherit;flex:1;min-width:0;background:white;color:#162844;border:1px solid #abc;border-radius:10px;padding:8px}
#team-ai button{color:white;background:#184990;border:0;border-radius:9px;padding:10px 14px;font:inherit;cursor:pointer}
#team-ai section button{display:block;width:100%;margin:10px 0;text-align:left;overflow-wrap:anywhere}#team-ai section div button{background:#225aca}
#team-ai button:disabled{opacity:.55}
@media(max-width:510px){#team-status > button{font-size:13px;padding:7px}#team-status span{font-size:12px}}
</style></head>`,
  ),
);
