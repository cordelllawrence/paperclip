// These hints only narrow local provider capabilities. They never grant access
// and do not replace connection policy or network isolation.
export function openCodeRestrictions(description: string) {
  const flags: Record<string, "1"> = {};
  const prefix = /\b(?:no|without|avoid|do not use)\s+/gi;
  const item = /^(?:the\s+)?(webfetch|web fetch|bash|shell|delegation|(?:opencode )?subagents)\b/i;
  for (const match of description.matchAll(prefix)) {
    let rest = description.slice(match.index + match[0].length);
    while (rest) {
      const tool = item.exec(rest);
      if (!tool) break;
      const name = tool[1]!.toLowerCase();
      if (name.startsWith("web")) flags.PAPERCLIP_NO_WEBFETCH = "1";
      else if (name === "bash" || name === "shell") flags.PAPERCLIP_NO_SHELL = "1";
      else flags.PAPERCLIP_NO_SUBAGENTS = "1";
      rest = rest.slice(tool[0].length);
      const separator = /^(?:\s*,\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+)/i.exec(rest);
      if (!separator) break;
      rest = rest.slice(separator[0].length);
    }
  }
  if (/\bdo not delegate\b/i.test(description)) flags.PAPERCLIP_NO_SUBAGENTS = "1";
  return flags;
}
