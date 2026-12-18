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
