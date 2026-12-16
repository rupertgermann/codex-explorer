import type { ForgetSection } from "./memory-forget.ts";
import { posix } from "node:path";

// An unquoted Markdown destination can contain balanced or escaped parentheses.
function destination(token: string) {
  let depth = 0;
  for (let i = 0; i < token.length; i++) {
    if (token[i] === "\\") i++;
    else if (token[i] === "(") depth++;
    else if (token[i] === ")" && depth-- === 0) return token.slice(0, i);
  }
  return token;
}

/** Resolve relative Markdown links once per source, alongside literal corpus paths. */
export function memoryReferences(text: string, sourcePath: string) {
  const paths = new Set<string>();
  for (const match of text.matchAll(/(?:\]\(|^[ \t]*\[[^\]\n]+\]:)\s*(?:<([^>\n]+)>|(?=(\S+)))/gm)) {
    const target = match[1] ?? destination(match[2]);
    try {
      const decoded = decodeURIComponent(target.split(/[?#]/, 1)[0].replace(/\\([()])/g, "$1"));
      if (/^[a-z][a-z0-9+.-]*:/i.test(decoded)) continue;
      paths.add(decoded.startsWith("/") ? posix.normalize(decoded.slice(1)) : posix.join(posix.dirname(sourcePath), decoded));
    } catch { /* An invalid URL cannot establish a relative path. */ }
  }
  return (candidate: string) => text.includes(candidate) || paths.has(candidate);
}

export function* threadReferences(content: string, purpose: "ownership" | "retention") {
  // Prose, quotes and parent links can protect evidence. Only a complete own ID selects it.
  const field = purpose === "retention"
    ? /\b(?:parent_)?thread_id[ \t]*[:=][ \t]*["'`]?([a-z0-9_-]+)/gi
    : /\bthread_id[ \t]*[:=][ \t]*([a-z0-9_-]+)(?=[\s,;)\]}`]|$)/gi;
  for (const match of content.matchAll(field)) yield match[1];
  for (const match of content.matchAll(/rollout-[^\s)]*?([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl/gi)) yield match[1];
}

export function withoutRanges(content: string, sections: ForgetSection[]) {
  return [...sections]
    .sort((left, right) => right.startOffset - left.startOffset)
    .reduce((next, section) => next.slice(0, section.startOffset) + next.slice(section.endOffset), content);
}

/** Only text surviving the plan can protect evidence. Restoring one source can rescue another. */
export function protectSharedEvidence(
  files: Map<string, string>,
  proposed: ForgetSection[],
  matchTarget: (section: ForgetSection) => ForgetSection["match"],
) {
  const byPath = Map.groupBy(proposed, section => section.path);
  const candidates = new Map([...byPath].filter(([, ranges]) =>
    ranges[0].kind === "rollout" || ranges[0].kind === "ad-hoc"));
  const headers = [...(files.get("raw_memories.md") ?? "").matchAll(/^## Thread `([^`]+)`/gm)];
  const raw = Map.groupBy(byPath.get("raw_memories.md") ?? [], section =>
    headers.findLast(header => header.index <= section.startOffset)?.[1]);
  const pending = Array.from(files, ([path, content]) => ({
    path, content: withoutRanges(content, byPath.get(path) ?? []),
  }));
  const retained = new Map<ForgetSection, string>();
  const conflicts: string[] = [];
  function retain(section: ForgetSection, source: string) {
    if (retained.has(section)) return;
    retained.set(section, source);
    pending.push(section);
    const match = matchTarget(section);
    if (match) {
      const problem = match === "exact" ? "The selected Memory is still present" : "A related Memory has unresolved provenance";
      conflicts.push(`${problem} in a shared source (${section.path}:${section.startLine}) referenced by ${source}.`);
    }
  }

  // Visit each restored range once, even when a rollout and a raw thread refer to each other.
  for (const { path, content } of pending) {
    if (!content) continue;
    for (const id of threadReferences(content, "retention")) {
      raw.get(id)?.forEach(section => retain(section, path));
    }
    if (!candidates.size && !raw.size) break;
    const references = memoryReferences(content, path);
    if (raw.size && path !== "raw_memories.md" && references("raw_memories.md")) {
      byPath.get("raw_memories.md")?.forEach(section => retain(section, path));
    }
    for (const [target, ranges] of candidates) {
      if (path === target || !references(target)) continue;
      candidates.delete(target);
      ranges.forEach(section => retain(section, path));
    }
  }
  return {
    sections: proposed.filter(section => !retained.has(section)),
    retainedShared: Array.from(retained, ([section, source]) => ({
      ...section, signals: [`Referenced by ${source}`],
    })),
    reason: conflicts.length ? conflicts.join(" ") : null,
  };
}
