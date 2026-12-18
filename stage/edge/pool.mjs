import {tests} from './pilots.mjs'
import { DatabaseSync } from "node:sqlite";
import { lstatSync, realpathSync, openSync, closeSync } from "node:fs";
import { resolve, dirname } from "node:path";
const validId = /^w-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const validHost = /^wb-[a-f0-9]{20}\.example\.invalid$/;
function check(file, dir = false) {
  const st = lstatSync(file);
  if (
    realpathSync(file) !== file ||
    st.uid !== process.getuid() ||
    (st.mode & 0o077) !== 0 ||
    !(dir ? st.isDirectory() : st.isFile() && st.nlink === 1)
  )
    throw Error("Private mapping storage required");
}
export function openPool(file, hosts, seed) {
  file = resolve(file);
  check(dirname(file), true);
  if (
    !hosts.length ||
    new Set(hosts).size !== hosts.length ||
    !hosts.every((x) => validHost.test(x))
  )
    throw Error("Invalid exact host list");
  // Creation is explicit. An absent ledger must never reset previously allocated hostnames.
  if (seed !== undefined) {
    if (seed !== null && (!validId.test(seed.id) || !hosts.includes(seed.host)))
      throw Error("Invalid prior assignment");
    closeSync(openSync(file, "wx", 0o600));
  }
  check(file);
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL");
  try {
    if (seed !== undefined) {
      db.exec(
        "BEGIN IMMEDIATE; CREATE TABLE assignments(host TEXT PRIMARY KEY, generation TEXT UNIQUE NOT NULL) STRICT",
      );
      if (seed) db.prepare("INSERT INTO assignments VALUES (?,?)").run(seed.host, seed.id);
      db.exec("COMMIT");
    }
    db.exec('CREATE TABLE IF NOT EXISTS testers(name TEXT PRIMARY KEY, generation TEXT UNIQUE NOT NULL) STRICT')
    const tester=db.prepare('SELECT generation FROM testers WHERE name=?')
    const lookup = db.prepare("SELECT generation FROM assignments WHERE host=?");
    const assigned = db.prepare("SELECT host FROM assignments WHERE generation=?");
    const claim = db.prepare("INSERT INTO assignments VALUES (?,?)");
    return {
      slot(host){return hosts.indexOf(host)},
      personal(name,id){return tests.includes(name)&&tester.get(name)?.generation===id},
      get(host) {
        if (!hosts.includes(host)) return null;
        try {
          const id = lookup.get(host)?.generation;
          return validId.test(id) ? id : null;
        } catch {
          return null;
        }
      },
      bind(id,name="") {
        if (!validId.test(id)) return null;
        try {
          db.exec("BEGIN IMMEDIATE");
          const previous = assigned.get(id)?.host;
          const slot=name?tests.indexOf(name)+1:0
          const host=hosts[slot]
          if(!host||name&&!slot||previous&&previous!==host||!previous&&lookup.get(host))throw Error()
          if(name){
            if(!previous)db.prepare('INSERT INTO testers VALUES(?,?)').run(name,id)
            if(tester.get(name)?.generation!==id)throw Error()
          }
          if (!previous && host) claim.run(host, id);
          db.exec("COMMIT");
          return hosts.includes(host) ? host : null;
        } catch {
          if (db.isTransaction) db.exec("ROLLBACK");
          return null;
        }
      },
      close() {
        db.close();
      },
    };
  } catch (e) {
    db.close();
    throw e;
  }
}
