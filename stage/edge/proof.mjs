import {createHash} from "node:crypto";
const recent = new Map();
const digest = value => createHash("sha256").update(value).digest("hex");
export function remember(host, location, cookies) {
  if (!location.startsWith("/web-index.html#pairing=") || cookies?.length !== 1) return;
  const key = digest(host+"\n"+cookies[0].split(";")[0]);
  const proof = digest(decodeURIComponent(location.split("#pairing=")[1]));
  const item = {proof, until: performance.now()+60000};
  recent.set(key,item);
  if (recent.size > 256) recent.delete(recent.keys().next().value);
  setTimeout(()=>{if(recent.get(key)===item)recent.delete(key)},60000).unref();
}
export function proofHeaders(host, cookie) {
  const item = recent.get(digest(host+"\n"+cookie));
  return item && performance.now()<item.until ? {"x-team-offer":item.proof} : {};
}
