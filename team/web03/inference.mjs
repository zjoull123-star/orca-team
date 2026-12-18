import http from "node:http";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname } from "node:path";

// Only text from the current conversation goes to the local engine. No tools or filesystem access.
export function conversation(input) {
  if (!Array.isArray(input)) throw Error("Missing messages");
  const messages = [];
  for (const item of input) {
    if (!["user", "assistant"].includes(item.role)) continue;
    const content =
      typeof item.content === "string"
        ? item.content
        : item.content
            ?.filter((c) => ["input_text", "output_text"].includes(c.type))
            .map((c) => c.text)
            .join("\n");
    if (content?.trim()) messages.push({ role: item.role, content });
  }
  if (messages.at(-1)?.role !== "user") throw Error("Missing question");
  const selected = [];
  let remaining = 5200;
  for (const msg of messages.reverse()) {
    if (msg.content.length > remaining) break;
    selected.unshift(msg);
    remaining -= msg.content.length;
  }
  if (!selected.length) throw Error("Message too long");
  while (selected[0].role !== "user") selected.shift();
  return [
    {
      role: "system",
      content:
        "You are Orca Team, a local text assistant. Answer the latest user question directly in their language. You cannot run commands or use tools.",
    },
    ...selected,
  ];
}
export function infer(socketPath, messages, signal) {
  const parent = lstatSync(dirname(socketPath));
  if (
    !parent.isDirectory() ||
    parent.uid !== process.getuid() ||
    parent.mode & 0o077 ||
    !lstatSync(socketPath).isSocket()
  )
    throw Error("Private engine not ready");
  const data = JSON.stringify({
    model: "qwen4-35b-a3b-uncensored-fp8",
    messages,
    max_tokens: 512,
    temperature: 0,
    stream: false,
    chat_template_kwargs: { enable_thinking: false },
  });
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath,
        path: "/v1/chat/completions",
        method: "POST",
        agent: false,
        signal,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          body += c;
          if (body.length > 262144) res.destroy(Error("Oversize"));
        });
        res.on("error", reject);
        res.on("end", () => {
          try {
            if (res.statusCode !== 200) throw Error("Model HTTP " + res.statusCode);
            const { choices, usage, model } = JSON.parse(body);
            const text = choices[0].message.content;
            if (
              model !== "qwen4-35b-a3b-uncensored-fp8" ||
              typeof text !== "string" ||
              !text.trim() ||
              choices[0].finish_reason !== "stop"
            )
              throw Error("Incomplete reply");
            resolve({ text, usage, model });
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    request.on("error", reject);
    request.end(data);
  });
}
export function responses(socketPath, accept, observe = () => {}) {
  let busy = false;
  return http.createServer(async (req, res) => {
    if (req.method !== "POST" || !accept(req)) return res.writeHead(404).end();
    if (busy) return res.writeHead(429).end();
    busy = true;
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    try {
      const chunks = [];
      let size = 0;
      for await (const buf of req) {
        size += buf.length;
        if (size > 2097152) return res.writeHead(413).end();
        chunks.push(buf);
      }
      const body = JSON.parse(Buffer.concat(chunks));
      if (body.stream !== true || body.model !== "team-qwen") return res.writeHead(400).end();
      const messages = conversation(body.input);
      const { text, model, usage } = await infer(
        socketPath,
        messages,
        AbortSignal.any([abort.signal, AbortSignal.timeout(90000)]),
      );
      observe(messages.at(-1).content, text, usage);
      const message = {
        type: "message",
        id: "msg_" + randomUUID(),
        role: "assistant",
        phase: "final_answer",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      };
      const response = {
        id: "resp_" + randomUUID(),
        object: "response",
        created_at: Math.floor(Date.now() / 1000),
        model,
        status: "completed",
        output: [message],
        usage: {
          input_tokens: usage.prompt_tokens,
          output_tokens: usage.completion_tokens,
          total_tokens: usage.total_tokens,
        },
      };
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      let n = 0;
      const event = (type, fields) =>
        res.write(
          "event: " +
            type +
            "\ndata: " +
            JSON.stringify({ type, sequence_number: n++, ...fields }) +
            "\n\n",
        );
      event("response.created", { response: { ...response, output: [], status: "in_progress" } });
      event("response.output_item.added", {
        output_index: 0,
        item: { ...message, content: [], status: "in_progress" },
      });
      event("response.output_text.delta", {
        output_index: 0,
        item_id: message.id,
        content_index: 0,
        delta: text,
      });
      event("response.output_item.done", { output_index: 0, item: message });
      event("response.completed", { response });
      res.end();
    } catch (e) {
      console.error("local inference failed", e.code || e.name);
      if (!res.headersSent) res.writeHead(502);
      res.end();
    } finally {
      busy = false;
    }
  });
}
