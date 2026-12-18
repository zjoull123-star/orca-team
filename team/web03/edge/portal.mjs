import {afterLogin,landing} from './auto-personal.mjs'
import {enroll,membersForm} from './enroll.mjs'
import { openPool } from "./pool.mjs";
import { route, launch } from "./workbench.mjs";
import { allowed } from "./routes.mjs";
import { authBudget, cloudflareAddress, countsAgainstAuthBudget } from "./admission.mjs";
import http from "node:http";
import https from "node:https";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";

const requestFields = [
  "content-type",
  "content-length",
  "accept",
  "accept-language",
  "last-event-id",
  "range",
  "if-none-match",
  "sec-fetch-site",
  "sec-fetch-mode",
  "sec-fetch-dest",
];
const responseFields = [
  "content-type",
  "content-length",
  "content-security-policy",
  "referrer-policy",
  "x-frame-options",
  "x-content-type-options",
  "content-disposition",
  "retry-after",
  "content-range",
  "accept-ranges",
  "etag",
];

export function portalServer({
  publicHost,
  internal,
  requestUpstream,
  enable = false,
  map,
  reserve = authBudget(),
}) {
  if (enable && !map) throw Error("Missing host ledger");
  const jump=afterLogin()
  const server = http.createServer(
    { headersTimeout: 15000, requestTimeout: 120000 },
    (req, res) => {
      const incoming = req.headers;
      if (enable && incoming.host !== publicHost)
        return route(req, res, null, requestUpstream, publicHost, map);
      const open =
        enable &&
        req.method === "POST" &&
        (req.url === "/open" ||
          /^\/projects\/[a-z0-9_-]{1,64}\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/open$/.test(
            req.url,
          ));
      function reject(code) {
        if (res.headersSent) return res.destroy();
        const workbench =
          code === 404 &&
          (req.url === "/open" ||
            /^\/projects\/[a-z0-9_-]{1,64}\/[a-f0-9-]{36}\/open$/.test(req.url));
        const title =
          code === 503
            ? "此工作台尚未分配独立地址"
            : workbench
              ? "此入口暂不支持工作台"
              : "请求未完成";
        const message =
          code === 503
            ? "请联系管理员增加独立工作台域名。"
            : workbench
              ? "公网门户可管理项目和成员。工作台需要独立的安全连接，请从 681f 本机的专用浏览器打开。"
              : code === 429
                ? "请求过于频繁，请稍后再试。"
                : "请返回门户后再试。";
        const html =
          '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
          "<title>" +
          title +
          " · Orca Team</title><main><p>Orca Team</p><h2>" +
          title +
          "</h2><p>" +
          message +
          '</p><a href="/">返回门户</a></main></html>';
        res
          .writeHead(code, {
            "Cache-Control": "no-store",
            Connection: "close",
            "Content-Type": "text/html; charset=utf-8",
            "Content-Length": Buffer.byteLength(html),
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy":
              "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
          })
          .end(html);
      }

      if (
        req.headersDistinct.host?.length !== 1 ||
        incoming.host !== publicHost ||
        incoming["x-forwarded-proto"] !== "https" ||
        !/^\/(?!\/)/.test(req.url) ||
        req.url.includes("\\")
      )
        return reject(400);
      if (!["GET", "POST"].includes(req.method)) {
        res.setHeader("Allow", "GET, POST");
        return reject(405);
      }
      const batch=req.method==="GET"&&req.url==="/team-test"
      if (!batch && !open && !allowed(req.method, req.url)) return reject(404);
      if (
        (incoming.origin !== undefined || req.method === "POST") &&
        incoming.origin !== "https://" + publicHost
      )
        return reject(403);

      const headers = { host: internal };
      if (incoming.origin) headers.origin = "https://" + internal;
      for (const name of requestFields) {
        if (incoming[name] !== undefined) headers[name] = incoming[name];
      }
      const cookies = (incoming.cookie ?? "")
        .split(/;\s*/)
        .filter((value) => value.startsWith("__Host-session="));
      if (cookies.length > 1) return reject(400);
      if (cookies.length) headers.cookie = cookies[0];

      let admission;
      if (countsAgainstAuthBudget(req.method, req.url)) {
        const source = cloudflareAddress(req.headersDistinct["cf-connecting-ip"]);
        if (!source) return reject(400);
        admission = reserve(source);
        if (admission.retryAfter !== undefined) {
          res.setHeader("Retry-After", String(admission.retryAfter));
          return reject(429);
        }
      }

      const home=enable&&req.method==='GET'&&req.url==='/'
      const personal=open&&req.url==='/open'
      const advance=(home||personal)&&jump.take(headers.cookie,home?'home':'open')
      let upstream;
      try {
        upstream = requestUpstream({ method: req.method, path: batch?"/members":req.url, headers }, (reply) => {
          if(batch)return enroll(reply,res,reject)
          const out = { "cache-control": "no-store" };
          if (!req.complete && reply.statusCode === 403) out.connection = "close";
          for (const name of responseFields) {
            if (reply.headers[name] !== undefined) out[name] = reply.headers[name];
          }
          if (reply.headers["set-cookie"]) {
            const scoped = reply.headers["set-cookie"].filter((value) =>
              value.startsWith("__Host-session="),
            );
            if (scoped.length) out["set-cookie"] = scoped;
          }
          const location = reply.headers.location;
          if (location) {
            const internalOrigin = "https://" + internal;
            if (!URL.canParse(location, internalOrigin)) {
              reply.destroy();
              return reject(502);
            }
            const target = new URL(location, internalOrigin);
            if (target.origin !== internalOrigin) {
              reply.destroy();
              return reject(502);
            }
            out.location = "https://" + publicHost + target.pathname + target.search + target.hash;
          }
          if(enable&&req.method==='POST'&&req.url==='/sessions'&&reply.statusCode===303&&location==='/'&&out['set-cookie']?.length===1)jump.login(out['set-cookie'][0])
          if(advance&&((home&&reply.statusCode===200)||(personal&&reply.statusCode===202)))
            return landing(reply,res,out,reject,advance,personal)
          if(req.method==='GET' && ['/members','/members?disabled=1'].includes(req.url) && reply.statusCode===200)
            return membersForm(reply,res,out,reject)
          if (open && reply.statusCode === 200) return launch(reply, res, out, reject, map,personal,!!advance);
          res.writeHead(reply.statusCode, out);
          reply.on("error", () => res.destroy());
          reply.pipe(res);
        });
      } catch {
        admission?.complete();
        return reject(502);
      }
      upstream.once("close", () => admission?.complete());
      upstream.on("error", () => reject(502));
      upstream.setTimeout(120000, () => upstream.destroy());
      req.on("error", () => upstream.destroy());
      res.on("close", () => upstream.destroy());
      req.pipe(upstream);
    },
  );
  if (enable)
    server.on("upgrade", (req, socket, head) => {
      socket.on("error", () => socket.destroy());
      route(req, socket, head, requestUpstream, publicHost, map);
    });
  return server;
}

export async function listenPrivate(server, socketPath) {
  const parent = dirname(socketPath);
  const directory = lstatSync(parent);
  if (
    process.getuid() === 0 ||
    directory.uid !== process.getuid() ||
    !directory.isDirectory() ||
    (directory.mode & 0o777) !== 0o700 ||
    realpathSync(parent) !== parent
  ) {
    throw Error("edge socket directory must be canonical, owner-only and unprivileged");
  }
  if (lstatSync(socketPath, { throwIfNoEntry: false }))
    throw Error("edge socket path already occupied");
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ path: socketPath, exclusive: true }, () => {
      server.off("error", reject);
      const entry = lstatSync(socketPath);
      if (!entry.isSocket() || entry.uid !== process.getuid() || (entry.mode & 0o777) !== 0o600) {
        server.close(() => reject(Error("edge socket owner or mode differs")));
        return;
      }
      resolve();
    });
  });
}

if (import.meta.main) {
  process.umask(0o177);
  const {
    TEAM_PORTAL_CA: cert,
    TEAM_PORTAL_SHA256: digest,
    TEAM_HOST_LEDGER: file,
    TEAM_WORKBENCH_HOSTS: list,
  } = process.env;
  const ca = readFileSync(cert);
  if (createHash("sha256").update(ca).digest("hex") !== digest)
    throw Error("Portal certificate mismatch");
  const agent = new https.Agent({ ca, keepAlive: false, maxSockets: 64 });
  const requestUpstream = (options, reply) =>
    https.request(
      { hostname: "127.0.0.1", port: 18444, servername: "portal.team.test", agent, ...options },
      reply,
    );
  const map = openPool(file, list.split(","));
  const server = portalServer({
    publicHost: "gbos.example.invalid",
    internal: "portal.team.test:8443",
    requestUpstream,
    map,
    enable: true,
  });
  await listenPrivate(server, process.argv[2]);
}
