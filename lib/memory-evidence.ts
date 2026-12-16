import type { ForgetSection } from "./memory-forget.ts";
import { fromMarkdown } from "mdast-util-from-markdown";
import { visit } from "unist-util-visit";
import { posix } from "node:path";

/** Resolve relative Markdown links once per source, alongside literal corpus paths. */
export function memoryReferences(text: string, sourcePath: string, onRawThread?: (id: string) => void) {
  const paths = new Set<string>();
  if (text.includes("](") || text.includes("]:")) visit(fromMarkdown(text), node => {
    if (node.type !== "link" && node.type !== "image" && node.type !== "definition") return;
    try {
      const [url, fragment] = node.url.split("#", 2);
      const decoded = decodeURIComponent(url.split("?", 1)[0]);
      if (/^[a-z][a-z0-9+.-]*:/i.test(decoded)) return;
      const path = !decoded ? sourcePath : decoded.startsWith("/") ? posix.normalize(decoded.slice(1)) : posix.join(posix.dirname(sourcePath), decoded);
      if (onRawThread && path === "raw_memories.md" && fragment?.startsWith("thread-")) {
        onRawThread(decodeURIComponent(fragment.slice(7)));
      } else paths.add(path);
    } catch { /* An invalid URL cannot establish a relative path. */ }
  });
  return (candidate: string) => paths.has(candidate) || (onRawThread && candidate === "raw_memories.md"
    ? /raw_memories\.md(?!#thread-)/.test(text) : text.includes(candidate));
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
  inspectOnly: ForgetSection[],
) {
  const byPath = Map.groupBy(proposed, section => section.path);
  const candidates = new Map([...byPath].filter(([, ranges]) =>
    ranges[0].kind === "rollout" || ranges[0].kind === "ad-hoc"));
  for (const section of inspectOnly) candidates.set(section.path, [section]);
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
    const references = memoryReferences(content, path, id => raw.get(id)?.forEach(section => retain(section, path)));
    if (raw.size && references("raw_memories.md")) {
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
