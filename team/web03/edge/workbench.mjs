import {autoSubmit} from './auto-personal.mjs'
import {tests} from './pilots.mjs'
import {remember} from "./proof.mjs";
import {local,admitsRelease} from "./local.mjs";
const label = "w-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
// The gateway has already issued a runtime offer. Never accept a caller-chosen target.
export function publicLocation(location, id, domain) {
  if (location === "/web-index.html") return location;
  const prefix = "/web-index.html#pairing=";
  if (!location?.startsWith(prefix)) throw Error();
  const match = /^orca:\/\/pair\?code=([\w-]+)$/.exec(
    decodeURIComponent(location.slice(prefix.length)),
  );
  if (!match) throw Error();
  const offer = JSON.parse(Buffer.from(match[1], "base64url"));
  if (
    offer.v !== 2 ||
    offer.scope !== "runtime" ||
    offer.endpoint !== "wss://" + id + ".team.test:8443" ||
    !offer.deviceToken ||
    !offer.pairedDeviceId ||
    !offer.publicKeyB64
  )
    throw Error();
  offer.endpoint = "wss://" + domain;
  return (
    prefix +
    encodeURIComponent(
      "orca://pair?code=" + Buffer.from(JSON.stringify(offer)).toString("base64url"),
    )
  );
}
const action = new RegExp(
  '(<form method="post" action="https://)(' + label + ')[.]team[.]test:8443(/redeem">)',
);
export function launch(reply, res, out, fail, map,personal=false,automatic=false) {
  let body = "";
  reply.setEncoding("utf8");
  let finished = false;
  const abort = () => {
    if (!finished) {
      finished = true;
      fail(502);
    }
  };
  reply.on("error", abort);
  reply.on("close", abort);
  reply.on("data", (part) => {
    body += part;
    if (body.length > 262144) reply.destroy(Error("too large"));
  });
  reply.on("end", () => {
    if (finished) return;
    finished = true;
    if (!reply.complete || !out["content-type"]?.startsWith("text/html")) return fail(502);
    const hit = action.exec(body);
    if (!hit) return fail(502);
    if (reply.headers["content-encoding"] || body.split('/redeem"').length !== 2) return fail(502);
    const account=body.match(/<div class="account"><div><strong>([a-z][a-z0-9_-]{2,63})<\/strong><span>(Administrator|Member)<\/span>/)
    if(!account)return fail(403)
    const [,name,role]=account
    const owner=name==='@OWNER@'&&role==='Administrator'
    if(!owner&&(!personal||role!=='Member'||!tests.includes(name)))return fail(403)
    {
      if (!out["content-security-policy"]?.includes("https://*.team.test:8443")) return fail(502);
      const host = map.bind(hit[2],owner?"":name);
      if (!host) return fail(503);
      body = body.replace(action, "$1" + host + "$3");
      out["content-security-policy"] = out["content-security-policy"].replaceAll(
        "https://*.team.test:8443",
        "https://" + host,
      );
    }
    if(automatic&&personal&&body.includes('<h1>Personal workspace</h1>')){body=autoSubmit(body,out,'redeem');console.info('personal auto-open')}
    body=body.replace('<div class="actions"><form method="post" action="https://','<p>请在 60 秒内点击下方按钮打开工作台。超时请返回门户重新进入。</p><div class="actions"><form method="post" action="https://');
    out["content-length"] = Buffer.byteLength(body);
    if (
      body.includes(".team.test:8443") ||
      out["content-security-policy"].includes(".team.test:8443")
    )
      return fail(502);

    res.writeHead(reply.statusCode, out).end(body);
  });
}
export async function route(req, res, head, request, portal, map) {
  const h = req.headers;
  const ws = head !== null;
  const deny = (code="transport") => {
    if (ws) { console.warn("workbench ws",code); return res.destroy(); }
    if (res.headersSent || res.destroyed) return res.destroy();
    const reasons = {
      address:"工作台地址未启用",
      scheme:"请使用 HTTPS 重新进入",
      origin:"请从门户在同一浏览器内打开",
      method:"请从门户重新打开工作台",
      cookie:"工作台登录状态不可用",
      form:"打开请求格式不匹配",
      refused:"工作台未能确认本次授权或配对",
      pending:"工作台正在配对，请稍后重新进入",
      busy:"工作台服务暂时繁忙",
      pairing:"工作台连接信息不匹配",
      transport:"暂时无法连接工作台服务",
      upstream:"工作台服务未能完成请求"
    };
    if(typeof code!=="string"||!Object.hasOwn(reasons,code))code="transport";
    if(req.url==="/redeem"||req.url==="/web-index.html")console.warn("workbench rejected",req.url==="/redeem"?"redeem":"index",code);
    const body='<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Orca Team</title><main><h1>Orca Team</h1><h2>'+reasons[code]+'</h2><p>返回门户，重新选择工作台，并在 60 秒内点击 Open workbench。请勿刷新旧的打开页面。</p><p><a href="https://'+portal+'/">返回门户</a></p><small>WB-'+code+'</small></main></html>';
    res.writeHead(403,{"cache-control":"private, no-store","content-type":"text/html; charset=utf-8","content-length":Buffer.byteLength(body),"x-content-type-options":"nosniff","referrer-policy":"no-referrer","content-security-policy":"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"}).end(req.method==="HEAD"?undefined:body);
  };
  const id = map.get(h.host);
  const chat = !ws && req.method==="POST" && req.url==="/team/chat";
  const redeem = !ws && req.method === "POST" && req.url === "/redeem";
  if (!id || req.headersDistinct.host?.length !== 1) return deny("address");
  if (h["x-forwarded-proto"] !== "https") return deny("scheme");
  if (!redeem && !chat && req.method!=="GET") return deny("method");
  if (redeem || chat || ws || h.origin!==undefined) {
    if(req.headersDistinct.origin?.length!==1 || h.origin!=="https://"+(redeem?portal:h.host))return deny("origin");
  }
  if (ws) {
    if (
      !/^\/\?orca-client=web&release=[a-f0-9]{64}$/.test(req.url) ||
      h.upgrade?.toLowerCase() !== "websocket" ||
      h["sec-websocket-version"] !== "13" ||
      !/^[a-zA-Z0-9+/]{22}==$/.test(h["sec-websocket-key"] ?? "")
    )
      return deny(req.url.startsWith("/?orca-client=web&") ? "handshake" : "path");
  } else if (
    !chat && !redeem &&
    (!/^\/(web-index\.html|r2\/[a-f0-9]{64}\/(?:choose.js|(?:mobile|desktop)\/[\w./-]+)|assets\/[\w.-]+)$/.test(req.url) ||
      req.url.includes(".."))
  )
    return deny();
  const servername = id + ".team.test";
  const host = servername + ":8443";
  const headers = { host };
  const cookies = (h.cookie ?? "").split(/;\s*/).filter((v) => v.startsWith("__Host-workbench="));
  if (cookies.length > 1 || (!redeem && !cookies.length)) return deny("cookie");
  if (cookies.length) headers.cookie = cookies[0];
  if (!ws && !redeem) return local(req,res,request,servername,headers,chat,map,portal);
  if (redeem) {
    headers.origin = "https://portal.team.test:8443";
    if(req.headersDistinct["content-type"]?.length!==1||!/^application\/x-www-form-urlencoded(?:;[ \t]*charset=(?:utf-8|"utf-8"))?$/i.test(h["content-type"]??""))return deny("form");
    headers["content-type"] = "application/x-www-form-urlencoded";
    if (h["content-length"]) headers["content-length"] = h["content-length"];
  }
  if (ws) {
    try {
      if(!await admitsRelease(request,servername,headers,req.url.split('release=')[1])||res.destroyed)return deny('version')
    }catch{return deny('admission')}
    req.url='/?orca-client=web'
  }
  if (ws)
    Object.assign(headers, {
      origin: "https://" + host,
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": h["sec-websocket-key"],
    });
  const upstream = request({ servername, headers, method: req.method, path: req.url }, (reply) => {
    if (ws) {
      reply.destroy();
      return deny(reply.statusCode === 403 ? "admission" : "gateway");
    }
    const out = {
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    };
    const fields = reply.headers;
    if (fields["content-type"]) out["content-type"] = fields["content-type"];
    if (fields["content-security-policy"])
      out["content-security-policy"] = fields["content-security-policy"].replaceAll(
        "wss://" + host,
        "wss://" + h.host,
      );
    if (redeem && res.destroyed) {reply.resume();console.warn("pairing client disconnected");return}
    if (redeem && reply.statusCode === 303) {
      if (!/^\/web-index[.]html(?:#.*)?$/.test(fields.location ?? "")) {
        reply.destroy();
        return deny("pairing");
      }
      try {
        out.location = publicLocation(fields.location, id, h.host);
        console.info("workbench launch", fields.location.includes("#") ? "new" : "reuse");
      } catch {
        reply.destroy();
        return deny("pairing");
      }
      if (fields["set-cookie"])
        out["set-cookie"] = fields["set-cookie"].filter(
          (v) => v.startsWith("__Host-workbench=") && !/;\s*domain=/i.test(v),
        );
      remember(h.host, out.location, out["set-cookie"]);
    } else if (redeem || reply.statusCode !== 200 || !out["content-security-policy"]) {
      reply.destroy();
      return deny(({403:"refused",409:"pending",503:"busy"})[reply.statusCode]??"upstream");
    }
    res.writeHead(reply.statusCode, out);
    reply.on("error", () => res.destroy()).pipe(res);
  });
  upstream.on("error", () => deny("transport"));
  upstream.setTimeout(30000, () => upstream.destroy(Error("timeout")));
  res.once("close", () => {
    // Let a fully submitted pairing finish within the gateway deadline.
    if (!redeem || !req.complete || res.writableFinished) upstream.destroy();
  });
  req.on("error", () => upstream.destroy());
  if (!ws) return req.pipe(upstream);
  upstream.on("upgrade", (reply, socket, rest) => {
    const accept = reply.headers["sec-websocket-accept"];
    if (res.destroyed || reply.statusCode !== 101 || !accept) {
      socket.destroy();
      return deny();
    }
    console.info("workbench ws upgraded");
    res.setTimeout(0);
    socket.setTimeout(0);
    socket.on("error", () => res.destroy());
    socket.on("close", () => res.destroy());
    res.on("close", () => socket.destroy());
    res.write(
      "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: " +
        accept +
        "\r\n\r\n",
    );
    if (rest.length) res.write(rest);
    if (head.length) socket.write(head);
    socket.pipe(res).pipe(socket);
  });
  upstream.end();
}
