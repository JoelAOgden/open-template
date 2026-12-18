export function publicAgentText(line: string): string | undefined {
  try {
    const event = JSON.parse(line);
    // Only public assistant text contributes to progress displays.
    const message = event.type === "item.completed" && event.item?.type === "agent_message" ? event.item.text
      : event.type === "message" && event.role === "assistant" ? event.content
      : event.type === "assistant" && Array.isArray(event.message?.content)
        ? event.message.content.filter((block: { type?: string; text?: unknown }) => block.type === "text" && typeof block.text === "string")
          .map((block: { text: string }) => block.text).join(" ")
        : undefined;
    return typeof message === "string" ? message : undefined;
  } catch {
    return undefined;
  }
}
