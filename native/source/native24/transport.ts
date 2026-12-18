// Only the bundled mobile client invokes this adapter. Authorization stays on the
// Team gateway (portal identity) and on Orcad itself, as in upstream Orca.
export function watch(remote, method, params, deliver, current, failed) {
  if (!current()) return () => {};
  const ctrl = new AbortController();
  let handle;
  function stop() {
    if (ctrl.signal.aborted) return;
    ctrl.abort();
    handle?.unsubscribe();
  }
  function fail() {
    if (ctrl.signal.aborted) return;
    stop();
    failed();
  }
  remote
    .subscribe(
      method,
      params,
      {
        onResponse: (r) => {
          if (ctrl.signal.aborted || !current()) return;
          if (!r.ok) return fail();
          if (r.result?.type === "end") {
            if(method==="agentSession.subscribeStatus" || method==="agentSession.subscribe") return fail();
            stop();
            return;
          }
          if (method === "agentSession.subscribe" && r.result?.sessionId !== params.sessionId)
            return fail();
          deliver(r.result);
        },
        onClose: fail,
        onError: fail,
        onTransportInterrupted: fail,
      },
      { signal: ctrl.signal },
    )
    .then((sub) => {
      if (ctrl.signal.aborted) sub.unsubscribe();
      else handle = sub;
    })
    .catch(fail);
  return stop;
}
