import { assertExternalMemoryBackup } from "./memory-backup.ts";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openReadonly } from "./database.ts";
import { atomicMemoryWrite, memoryHash, MemoryConflictError, MemoryRepository, resolveMemoryMarkdownPath } from "./memory.ts";
import { codexSessionsRoot, scanJsonl, SessionRepository } from "./sessions.ts";
import { sessionFileRevision } from "./session-file-cache.ts";
import { isAggregateMemoryFile } from "./memory-orphan.ts";
import { protectSharedEvidence, threadReferences, withoutRanges } from "./memory-evidence.ts";

export type ForgetSectionKind = "summary" | "durable" | "raw" | "rollout" | "ad-hoc";

export type ForgetSection = {
  id: string;
  kind: ForgetSectionKind;
  path: string;
  expectedHash: string;
  startOffset: number;
  endOffset: number;
  startLine: number;
  endLine: number;
  content: string;
  match?: "exact" | "related";
  signals?: string[];
};

export type ForgetSelection = {
  summaryLine: number;
  expectedSummaryHash: string;
  confirmedDurableIds?: string[];
};

export type ForgetPlan = {
  fingerprint: string;
  target: string;
  targets: string[];
  actionable: boolean;
  reason: string | null;
  selection: ForgetSelection;
  durableCandidates: ForgetSection[];
  retainedShared: ForgetSection[];
  sections: ForgetSection[];
};

export type ProjectForgetSelection = { kind: "project"; directory: string };

export type ProjectForgetPlan = {
  kind: "project";
  selection: ProjectForgetSelection;
  directory: string;
  knownProjectScopes: string[];
  fingerprint: string;
  actionable: boolean;
  reason: string | null;
  blockers: string[];
  sections: ForgetSection[];
  retainedShared: ForgetSection[];
  database: { path: string | null; expectedHash: string | null; rows: Record<string, string | number | null>[] };
  sourceRevisions: { path: string; expectedHash: string }[];
  sessionRevision: string;
  matchedSessionIds: string[];
  untouchedSessionCount: number;
};

export type ForgetResult = {
  changedPaths: string[];
  manifestPath: string;
  rolledBack: boolean;
  tombstonePath: string;
  verification: "suppressed";
  verifiedRoot: string;
  removedDatabaseRows?: number;
};

const ALLOWED_ROOT_FILES = new Map<string, ForgetSectionKind>([
  ["memory_summary.md", "summary"],
  ["MEMORY.md", "durable"],
  ["raw_memories.md", "raw"],
] as const);
const TOMBSTONE_MARKER = "codex-explorer-forget:";

function canonical(content: string) {
  const text = content
    .replace(/^\s*-\s*/, "")
    .replace(/(?:\[(?:Task\s+\d+|ad-hoc note)\]\s*)+$/i, "")
    .trim().replace(/\r?\n\s*/g, " ");
  // Path case, separators and punctuation can identify different projects.
  if (/[/\\]/.test(text)) return text;
  return text.replace(/[^\p{L}\p{N}]+/gu, " ").trim().toLocaleLowerCase();
}

function significantTerms(content: string) {
  const words = content.replace(/(?<![\p{L}\p{N}])(?:\/[\p{L}\p{N}.@+_-]+){2,}/gu, " ");
  return new Set(words.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter((term) => term.length >= 4));
}

function matchCandidate(section: ForgetSection, target: string, selectedContent: string, threshold = 0.6): ForgetSection | null {
  const candidate = canonical(section.content);
  if (target && candidate === target) return { ...section, match: "exact", signals: ["exact normalized text"] };
  const targetTerms = significantTerms(target);
  const candidateTerms = significantTerms(candidate);
  const shared = [...targetTerms].filter((term) => candidateTerms.has(term)).length;
  if (shared / Math.max(1, Math.min(targetTerms.size, candidateTerms.size)) < threshold) return null;
  const signals = ["normalized terms"];
  if (/\[ad-hoc note\]/i.test(selectedContent) && /\[ad-hoc note\]/i.test(section.content)) signals.push("ad-hoc marker");
  return { ...section, match: "related", signals };
}

function matchAny(section: ForgetSection, targets: Set<string>, signals: string[] = [], threshold = 0.6) {
  const candidate = canonical(section.content);
  for (const target of targets) {
    // Only the explicit source picker may propose matches across different paths.
    if (candidate !== target && (/[/\\]/.test(candidate) || /[/\\]/.test(target))) continue;
    const match = matchCandidate(section, target, "", threshold);
    if (match) return { ...match, signals: [...new Set([...(match.signals ?? []), ...signals])] };
  }
  return null;
}

function taskAt(content: string, offset: number, headingLevel: 2 | 3) {
  const matches = [...content.matchAll(new RegExp(`^#{${headingLevel}} Task (\\d+)\\b`, "gm"))];
  return matches.findLast((match) => (match.index ?? 0) <= offset)?.[1] ?? null;
}

function rolloutThreadId(content: string) {
  return content.match(/^thread_id:[ \t]*([a-z0-9_-]+)[ \t]*$/im)?.[1];
}

function durableProvenance(content: string, sections: ForgetSection[]) {
  const rolloutPaths = new Set<string>();
  const threadIds = new Set<string>();
  const groupStarts = [...content.matchAll(/^# Task Group:/gm)].map((match) => match.index ?? 0);

  for (const section of sections) {
    const groupStart = groupStarts.findLast((start) => start <= section.startOffset) ?? 0;
    const groupEnd = groupStarts.find((start) => start > section.startOffset) ?? content.length;
    const group = content.slice(groupStart, groupEnd);
    const taggedTasks = new Set([...section.content.matchAll(/\[Task (\d+)\]/g)].map((match) => match[1]));
    const containingTask = taskAt(group, section.startOffset - groupStart, 2);
    if (containingTask) taggedTasks.add(containingTask);
    for (const taskNumber of taggedTasks) {
      const taskStart = group.search(new RegExp(`^## Task ${taskNumber}\\b`, "m"));
      if (taskStart < 0) continue;
      const afterTask = group.slice(taskStart);
      const nextTask = afterTask.slice(1).search(/^## Task \d+\b/m);
      const task = nextTask < 0 ? afterTask : afterTask.slice(0, nextTask + 1);
      for (const match of task.matchAll(/rollout_summaries\/[^\s)]+\.md/g)) rolloutPaths.add(match[0]);
      for (const id of threadReferences(task, "ownership")) threadIds.add(id);
    }
  }
  return { rolloutPaths, threadIds };
}

function kindFor(path: string): ForgetSectionKind | null {
  const rootKind = ALLOWED_ROOT_FILES.get(path);
  if (rootKind) return rootKind;
  if (/^rollout_summaries\/[^/]+\.md$/.test(path)) return "rollout";
  if (/^extensions\/ad_hoc\/notes\/[^/]+\.md$/.test(path)) return "ad-hoc";
  return null;
}

function sectionId(section: Omit<ForgetSection, "id">) {
  return memoryHash(`${section.path}:${section.expectedHash}:${section.startOffset}:${section.endOffset}`);
}

function bulletSections(path: string, kind: ForgetSectionKind, content: string): ForgetSection[] {
  const fileHash = memoryHash(content);
  const lines = content.match(/.*(?:\r?\n|$)/g)?.filter(Boolean) ?? [];
  const offsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    offsets.push(offset);
    offset += line.length;
  }

  return lines.flatMap((line, index) => {
    if (!/^-\s+\S/.test(line)) return [];
    let endIndex = index + 1;
    while (endIndex < lines.length && !/^(?:-\s+\S|#{1,6}\s+\S)/.test(lines[endIndex])) endIndex += 1;
    const startOffset = offsets[index];
    const endOffset = endIndex < lines.length ? offsets[endIndex] : content.length;
    const base = {
      kind,
      path,
      expectedHash: fileHash,
      startOffset,
      endOffset,
      startLine: index + 1,
      endLine: endIndex,
      content: content.slice(startOffset, endOffset),
    };
    return [{ ...base, id: sectionId(base) }];
  });
}

function reconcileEvidence(files: Map<string, string>, proposed: ForgetSection[], targets: Set<string>, independent = new Set<string>()) {
  const exclusive = new Set([...targets].filter(target => !independent.has(target)));
  const normalizeMarkers = (content: string) => content.replace(/^ {0,3}(?:[+*]|\d{1,9}[.)])[ \t]+/gm, "- ");
  const hasExact = (content: string) => content.split(/\r?\n/).some(line => exclusive.has(canonical(line)));
  // A linked document can contain the Memory outside any generated bullet.
  // Inspect these sources for conflicts without ever proposing them for removal.
  const inspectOnly: ForgetSection[] = [];
  const selectedPaths = new Set(proposed.map(section => section.path));
  for (const [path, content] of files) {
    const kind = kindFor(path);
    if ((kind === "ad-hoc" || kind === "rollout") && !selectedPaths.has(path) && hasExact(normalizeMarkers(content))) {
      inspectOnly.push(rangeSection(path, kind, content, 0, content.length, "exact", []));
    }
  }
  return protectSharedEvidence(files, proposed, section => {
    // Protected sources can use prose or other Markdown markers than the generated summary.
    const content = normalizeMarkers(section.content);
    if (hasExact(content)) return "exact";
    let related = false;
    for (const bullet of bulletSections(section.path, section.kind, content)) {
      if (bullet.content.includes(TOMBSTONE_MARKER)) continue;
      const text = canonical(bullet.content);
      if (independent.has(text)) continue;
      if (exclusive.has(text)) return "exact";
      if (matchAny(bullet, exclusive)) related = true;
    }
    return related ? "related" : undefined;
  }, inspectOnly);
}

function rangeSection(
  path: string,
  kind: ForgetSectionKind,
  content: string,
  startOffset: number,
  endOffset: number,
  match: "exact" | "related",
  signals: string[],
): ForgetSection {
  const before = content.slice(0, startOffset);
  const through = content.slice(0, endOffset);
  const base = {
    kind,
    path,
    expectedHash: memoryHash(content),
    startOffset,
    endOffset,
    startLine: (before.match(/\n/g)?.length ?? 0) + 1,
    endLine: Math.max(1, (through.match(/\n/g)?.length ?? 0) + (through.endsWith("\n") ? 0 : 1)),
    content: content.slice(startOffset, endOffset),
    match,
    signals,
  };
  return { ...base, id: sectionId(base) };
}

function durableTaskGroup(content: string, section: ForgetSection) {
  const groups = [...content.matchAll(/^# Task Group:/gm)];
  const groupIndex = groups.findLastIndex((match) => (match.index ?? 0) <= section.startOffset);
  if (groupIndex < 0) return section;
  const startOffset = groups[groupIndex].index ?? 0;
  const endOffset = groups[groupIndex + 1]?.index ?? content.length;
  return rangeSection(
    section.path,
    section.kind,
    content,
    startOffset,
    endOffset,
    section.match ?? "related",
    [...new Set([...(section.signals ?? []), "task group"])],
  );
}

function projectDirectory(value: string) {
  const directory = value.trim();
  return isAbsolute(directory) && !/[\0\r\n]/.test(value) ? resolve(directory) : null;
}

function insideProject(cwd: string, directory: string) {
  return cwd === directory || cwd.startsWith(directory.endsWith(sep) ? directory : `${directory}${sep}`);
}

function projectGroups(content: string) {
  const starts = [...content.matchAll(/^# Task Group:/gm)];
  return starts.map((start, index) => {
    const section = rangeSection("MEMORY.md", "durable", content, start.index, starts[index + 1]?.index ?? content.length, "exact", ["Task Group applies_to"]);
    const header = section.content.split(/^##\s/m, 1)[0];
    const appliesTo = header.match(/^applies_to:[ \t]*(.+)$/m)?.[1] ?? "";
    const workingDirectories = [...appliesTo.matchAll(/\bcwd\s*=\s*(?:`([^`]+)`|"([^"]+)"|'([^']+)'|([^;,\r\n]+))/g)]
      .map((match) => projectDirectory(match[1] ?? match[2] ?? match[3] ?? match[4]));
    const directories = workingDirectories
      .filter((directory): directory is string => directory !== null);
    // Only structured source entries establish provenance. Inline links can still protect a source.
    const paths = [...section.content.matchAll(/^- ((?:rollout_summaries|extensions\/ad_hoc\/notes)\/[^\s)\]`]+\.md)(?=\s|$)/gm)].map(match => match[1]);
    return { section, directories, invalidDirectory: workingDirectories.includes(null), paths };
  });
}

function independentlyScoped(groups: ReturnType<typeof projectGroups>, directory: string) {
  return groups.filter(group => !group.invalidDirectory && group.directories.length
    && group.directories.every(cwd => !insideProject(cwd, directory)));
}

function projectDatabaseRows(path: string) {
  // SQLite readOnly still writes WAL reader marks. Only open a private copy, including uncheckpointed commits.
  const sources = [path, `${path}-wal`, `${path}-journal`];
  const revisions = () => sources.map((source) => {
    if (!existsSync(/* turbopackIgnore: true */ source)) return null;
    const { dev, ino, size, mtimeNs, ctimeNs } = statSync(/* turbopackIgnore: true */ source, { bigint: true });
    return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
  });
  const before = revisions();
  const temporary = mkdtempSync(join(tmpdir(), "codex-project-preview-db-"));
  let db;
  try {
    for (const [index, source] of sources.entries()) {
      if (before[index] !== null) copyFileSync(source, join(temporary, basename(source)));
    }
    if (JSON.stringify(revisions()) !== JSON.stringify(before)) throw new MemoryConflictError("The Memory database changed while building its preview. Refresh the preview.");
    db = openReadonly(join(temporary, basename(path)));
    return db.prepare("SELECT * FROM stage1_outputs ORDER BY thread_id").all();
  } finally {
    db?.close();
    rmSync(temporary, { recursive: true, force: true });
  }
}

export class MemoryForgetService {
  readonly root: string;
  readonly backupRoot: string;
  private readonly turnDirectories = new Map<string, { revision: string; directories: Set<string> }>();

  constructor(root: string, backupRoot = join(dirname(resolve(root)), "memory-forget-backups")) {
    this.root = resolve(/* turbopackIgnore: true */ root);
    this.backupRoot = resolve(/* turbopackIgnore: true */ backupRoot);
    if (this.backupRoot === this.root || this.backupRoot.startsWith(`${this.root}${sep}`)) {
      throw new Error("Forget backups must be stored outside the Memory corpus.");
    }
  }

  preview(selection: ForgetSelection): ForgetPlan {
    const repository = new MemoryRepository(this.root);
    const summary = repository.read("memory_summary.md");
    if (summary.hash !== selection.expectedSummaryHash) throw new MemoryConflictError();
    const selected = bulletSections("memory_summary.md", "summary", summary.content)
      .find((section) => section.startLine === selection.summaryLine);
    if (!selected) throw new Error("Select a top-level Memory Summary entry.");

    const target = canonical(selected.content);
    const durableDocument = repository.read("MEMORY.md");
    const durableCandidates = bulletSections("MEMORY.md", "durable", durableDocument.content)
      .map((section) => matchCandidate(section, target, selected.content))
      .filter((section): section is ForgetSection => section !== null);
    const confirmed = selection.confirmedDurableIds?.length
      ? durableCandidates.filter((section) => selection.confirmedDurableIds?.includes(section.id))
      : durableCandidates.length === 1 && durableCandidates[0].match === "exact" ? durableCandidates : [];
    if (selection.confirmedDurableIds?.length && confirmed.length !== selection.confirmedDurableIds.length) {
      throw new MemoryConflictError("A selected source changed. Refresh the preview and confirm the sources again.");
    }
    const actionable = confirmed.length > 0;
    const reason = durableCandidates.length === 0
      ? "No durable Memory match was found."
      : actionable ? null : "Confirm the exact durable Memory sections to forget.";

    const sourceTargets = new Set([target, ...confirmed.map((section) => canonical(section.content))]);
    const unconfirmed = durableCandidates.filter(candidate => !confirmed.includes(candidate));
    const durableSections = confirmed.map(section => {
      const group = durableTaskGroup(durableDocument.content, section);
      return unconfirmed.some(other => other.startOffset >= group.startOffset && other.endOffset <= group.endOffset)
        ? section : group;
    });
    const contents = actionable ? this.contents() : new Map<string, string>();
    const related = actionable ? this.relatedSections(contents, sourceTargets, confirmed, selected.content, durableDocument.content) : [];
    const kindOrder: ForgetSectionKind[] = ["summary", "durable", "raw", "rollout", "ad-hoc"];
    const sections = [selected, ...durableSections, ...related]
      .filter((section, index, all) => all.findIndex(({ id }) => id === section.id) === index)
      .sort((left, right) => kindOrder.indexOf(left.kind) - kindOrder.indexOf(right.kind) || left.path.localeCompare(right.path));

    const shared = reconcileEvidence(contents, sections, sourceTargets);
    return {
      fingerprint: memoryHash(target),
      target,
      targets: [...sourceTargets],
      actionable: actionable && !shared.reason,
      reason: reason ?? shared.reason,
      selection,
      durableCandidates,
      sections: shared.sections,
      retainedShared: shared.retainedShared,
    };
  }

  // A chat can change directories. Reuse only unchanged scans during backup and verification.
  private async sessionDirectories(path: string) {
    const revision = sessionFileRevision(path);
    const cached = this.turnDirectories.get(path);
    if (cached?.revision === revision) return cached.directories;
    const directories = new Set<string>();
    let invalid = false;
    const scan = await scanJsonl(path, Infinity, ({ type, payload }) => {
      if (type !== "turn_context" || !payload || typeof payload !== "object" || !("cwd" in payload)) return;
      const directory = typeof payload.cwd === "string" ? projectDirectory(payload.cwd) : null;
      if (directory) directories.add(directory);
      else invalid = true;
    }, { maxRecordBytes: 32 * 1024 * 1024 });
    if (invalid || scan.skippedLines || revision !== sessionFileRevision(path)) return null;
    this.turnDirectories.set(path, { revision, directories });
    return directories;
  }

  async previewProject(selection: ProjectForgetSelection, database?: DatabaseSync): Promise<ProjectForgetPlan> {
    const repository = new MemoryRepository(this.root);
    const documents = repository.paths().map(path => repository.read(path));
    const contents = new Map(documents.map(({ path, content }) => [path, content]));
    const durable = contents.get("MEMORY.md") ?? "";
    const groups = projectGroups(durable);
    const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");
    const repositories = [
      new SessionRepository(codexSessionsRoot()),
      new SessionRepository(process.env.CODEX_ARCHIVED_SESSIONS_DIRECTORY || join(codexHome, "archived_sessions")),
    ];
    const sessions = (await Promise.all(repositories.map(async repository =>
      (await repository.catalog({ refresh: true })).sessions.map(session => ({ ...session, repository }))))).flat();
    const directory = projectDirectory(selection.directory);
    const blockers: string[] = [];
    const plan: ProjectForgetPlan = {
      kind: "project",
      selection: { kind: "project", directory: directory ?? selection.directory },
      directory: directory ?? selection.directory,
      knownProjectScopes: [...new Set([...groups.flatMap((group) => group.directories), ...sessions.flatMap(({ cwd }) => projectDirectory(cwd) ?? [])])].sort(),
      fingerprint: memoryHash(`project:${directory ?? selection.directory}`),
      actionable: false,
      reason: null,
      blockers,
      sections: [],
      retainedShared: [],
      database: { path: null, expectedHash: null, rows: [] },
      sourceRevisions: documents.map(({ path, hash }) => ({ path, expectedHash: hash })),
      sessionRevision: memoryHash(JSON.stringify(sessions.map(({ id, cwd, path }) => ({ id, cwd, path })))),
      matchedSessionIds: [],
      untouchedSessionCount: 0,
    };
    if (!directory) {
      blockers.push("Enter one absolute project directory.");
      return { ...plan, reason: blockers[0] };
    }
    if (directory === dirname(directory)) {
      blockers.push("Project Forget cannot target the filesystem root.");
      return { ...plan, reason: blockers[0] };
    }
    const unresolved = sessions.find(session => session.incompleteMetadata);
    if (unresolved) blockers.push("Session metadata could not be verified for " + unresolved.path + ".");

    const selected = groups.filter((group) => group.directories.length > 0 && group.directories.every((cwd) => insideProject(cwd, directory)));
    const outside = groups.filter((group) => !selected.includes(group));
    const independentGroups = independentlyScoped(outside, directory);
    const scoped = groups.filter((group) => group.directories.length > 0);
    if (selected.length > 0 && selected.length === scoped.length) blockers.push("This directory covers every project-scoped Task Group. Project Forget cannot erase the complete corpus.");
    for (const group of selected.filter((group) => group.invalidDirectory)) blockers.push(`Unresolved provenance: ${group.section.path}:${group.section.startLine} has an invalid applies_to working directory.`);
    for (const group of outside.filter((group) => group.directories.some((cwd) => insideProject(cwd, directory)))) {
      blockers.push(`Unresolved provenance: ${group.section.path}:${group.section.startLine} spans this directory and another project.`);
      plan.retainedShared.push(group.section);
    }
    plan.sections.push(...selected.map((group) => group.section));
    const sessionsById = Map.groupBy(sessions, ({ id }) => id);
    const sessionScope = (id: string) => {
      const matches = sessionsById.get(id) ?? [];
      const directories = matches.map(({ cwd }) => projectDirectory(cwd));
      if (!directories.length || directories.some((cwd) => cwd === null)) return "unknown";
      const inside = directories.filter((cwd) => cwd !== null && insideProject(cwd, directory));
      return inside.length === directories.length ? "inside" : inside.length > 0 ? "conflict" : "outside";
    };
    plan.matchedSessionIds = [...new Set(sessions.filter(({ cwd }) => {
      const normalized = projectDirectory(cwd);
      return normalized !== null && insideProject(normalized, directory);
    }).map(({ id }) => id))].sort();
    plan.untouchedSessionCount = plan.matchedSessionIds.length;
    for (const id of plan.matchedSessionIds) {
      if (sessionScope(id) !== "inside") {
        blockers.push(`Unresolved provenance: conflicting or unknown working directories for session ${id}.`);
        continue;
      }
      for (const session of sessionsById.get(id) ?? []) {
        const turns = await this.sessionDirectories(session.repository.resolveSessionPath(session.path));
        if (!turns) {
          blockers.push(`Session working directories could not be verified for ${session.path}.`);
        } else if ([...turns].some(cwd => !insideProject(cwd, directory))) {
          blockers.push(`Unresolved provenance: conflicting working directories for session ${id} in ${session.path}.`);
        }
      }
    }
    const selectedThreads = new Set(selected.flatMap(group => [...threadReferences(group.section.content, "ownership")]));
    const outsideOwners = new Set(independentGroups.flatMap(group => [...threadReferences(group.section.content, "ownership")]));
    const outsideThreads = new Set(outside.flatMap(group => [...threadReferences(group.section.content, "retention")]));
    const selectedPaths = new Set(selected.flatMap((group) => group.paths));
    const outsidePaths = new Set(outside.flatMap((group) => group.paths));
    const durableBullets = bulletSections("MEMORY.md", "durable", durable);
    const belongsTo = (section: ForgetSection, candidates: typeof groups) => candidates.some(({ section: group }) => section.startOffset >= group.startOffset && section.endOffset <= group.endOffset);
    const selectedBullets = durableBullets.filter((section) => belongsTo(section, selected));
    const outsideBullets = durableBullets.filter((section) => !belongsTo(section, selected));
    const targets = new Set(selectedBullets.map(({ content }) => canonical(content)));

    // Only exact positive copies inherit a Task Group's scope; fuzzy matches need provenance repair.
    const considerCopy = (section: ForgetSection) => {
      if (section.content.includes(TOMBSTONE_MARKER)) return;
      const target = canonical(section.content);
      if (!targets.has(target)) {
        if (selectedBullets.some((source) => matchCandidate(source, target, section.content))) {
          blockers.push(`Unresolved provenance: ${section.path}:${section.startLine} only has a related text match.`);
        }
        return;
      }
      const remainingSources = outsideBullets.filter((source) => canonical(source.content) === target);
      if (remainingSources.length) {
        plan.retainedShared.push({ ...section, signals: ["durable source remains outside this directory"] });
        if (remainingSources.some((source) => !belongsTo(source, independentGroups))) blockers.push(`Unresolved provenance: a durable source of ${section.path}:${section.startLine} has no valid outside project scope.`);
      } else {
        if (outsideBullets.some((source) => matchCandidate(source, target, section.content))) blockers.push(`Unresolved provenance: ${section.path}:${section.startLine} also has a related durable source outside this directory.`);
        plan.sections.push({ ...section, match: "exact", signals: ["exact positive copy of a selected durable Memory"] });
      }
    };
    for (const section of bulletSections("memory_summary.md", "summary", contents.get("memory_summary.md") ?? "")) considerCopy(section);

    for (const path of selectedPaths) {
      if (!contents.has(path)) blockers.push(`Unresolved provenance: referenced source ${path} is missing.`);
    }
    for (const document of documents.filter(({ path }) => kindFor(path) === "rollout")) {
      const { path, content } = document;
      const threadId = rolloutThreadId(content);
      if (threadId && selectedPaths.has(path)) selectedThreads.add(threadId);
      if (threadId && outsidePaths.has(path)) {
        outsideThreads.add(threadId);
        outsideOwners.add(threadId);
      }
      const scope = threadId ? sessionScope(threadId) : "unknown";
      if (!selectedPaths.has(path) && scope !== "inside" && scope !== "conflict") {
        if (scope === "unknown" && !outsidePaths.has(path)) {
          for (const section of bulletSections(path, "rollout", content)) considerCopy(section);
        }
        continue;
      }
      const section = rangeSection(path, "rollout", content, 0, content.length, "exact", [selectedPaths.has(path) ? "Task Group rollout reference" : `session metadata ${threadId}`]);
      if (scope === "conflict" || selectedPaths.has(path) && !outsidePaths.has(path) && scope === "outside") {
        blockers.push(`Unresolved provenance: ${path} has conflicting Task Group or session project evidence.`);
      } else {
        plan.sections.push(section);
      }
    }
    for (const id of outsideOwners) {
      if (sessionScope(id) === "inside") {
        blockers.push(`Unresolved provenance: outside Task Group ownership conflicts with session ${id}.`);
      }
    }
    const raw = contents.get("raw_memories.md") ?? "";
    const threads = [...raw.matchAll(/^## Thread `([^`]+)`/gm)];
    for (const [index, thread] of threads.entries()) {
      const scope = sessionScope(thread[1]);
      if (!selectedThreads.has(thread[1]) && scope !== "inside" && scope !== "conflict") {
        if (scope === "unknown" && !outsideThreads.has(thread[1])) {
          const threadContent = raw.slice(thread.index, threads[index + 1]?.index ?? raw.length);
          if (bulletSections("raw_memories.md", "raw", threadContent).some((section) => matchAny(section, targets))) blockers.push(`Unresolved provenance: raw thread ${thread[1]} contains a matching Memory without a known project.`);
        }
        continue;
      }
      const section = rangeSection("raw_memories.md", "raw", raw, thread.index, threads[index + 1]?.index ?? raw.length, "exact", [`thread id ${thread[1]}`]);
      if (scope === "conflict" || selectedThreads.has(thread[1]) && !outsideThreads.has(thread[1]) && scope === "outside") blockers.push(`Unresolved provenance: raw thread ${thread[1]} has conflicting project evidence.`);
      else plan.sections.push(section);
    }
    for (const section of bulletSections("raw_memories.md", "raw", raw)) {
      if (!plan.sections.some((range) => range.path === section.path && range.startOffset <= section.startOffset && range.endOffset >= section.endOffset)
        && !threads.some((thread, index) => thread.index <= section.startOffset && (threads[index + 1]?.index ?? raw.length) >= section.endOffset)) considerCopy(section);
    }
    for (const document of documents.filter(({ path }) => kindFor(path) === "ad-hoc")) {
      // A reference alone cannot assign an entire note to a project.
      if (selectedPaths.has(document.path) && outsidePaths.has(document.path)) {
        // Check the whole shared note for conflicts with the selected Memories.
        plan.sections.push(rangeSection(document.path, "ad-hoc", document.content, 0, document.content.length, "related", ["Shared Task Group source"]));
      } else {
        for (const section of bulletSections(document.path, "ad-hoc", document.content)) considerCopy(section);
      }
    }
    for (const group of outside.filter(group => !group.directories.length || group.invalidDirectory)) {
      if ([...threadReferences(group.section.content, "retention")].some(id => sessionScope(id) === "inside") || group.paths.some((path) => plan.sections.some((section) => section.path === path))) {
        blockers.push(`Unresolved provenance: ${group.section.path}:${group.section.startLine} has no valid applies_to working directory.`);
      }
    }

    // A durable copy independently scoped to another project is allowed to survive.
    const independent = new Set(outsideBullets.filter(section => belongsTo(section, independentGroups)).map(section => canonical(section.content)));
    const shared = reconcileEvidence(contents, plan.sections, targets, independent);
    plan.sections = shared.sections;
    plan.retainedShared.push(...shared.retainedShared);
    if (shared.reason) blockers.push(shared.reason);

    const databasePaths = existsSync(/* turbopackIgnore: true */ codexHome) ? readdirSync(/* turbopackIgnore: true */ codexHome, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^memories_\d+\.sqlite$/.test(entry.name)).map(({ name }) => join(codexHome, name)) : [];
    if (databasePaths.length > 1) blockers.push("The active Memory database is ambiguous: multiple memories databases exist in the Codex home.");
    else if (databasePaths.length === 1) {
      plan.database.path = databasePaths[0];
      try {
        const rows = database ? database.prepare("SELECT * FROM stage1_outputs ORDER BY thread_id").all() : projectDatabaseRows(databasePaths[0]);
        for (const row of rows) {
          const id = String(row.thread_id ?? "");
          const scope = sessionScope(id);
          if (scope === "unknown" || scope === "conflict") {
            blockers.push(`Unresolved provenance: stage1_outputs thread ${id || "(missing id)"} has no unambiguous session working directory.`);
          } else if (scope === "inside") {
            if (Object.values(row).some((value) => value instanceof Uint8Array || typeof value === "bigint")) throw new Error("Unsupported Memory database payload type.");
            plan.database.rows.push(row as Record<string, string | number | null>);
          }
        }
        if (!scoped.length && rows.length && rows.length === plan.database.rows.length) {
          blockers.push("This directory covers every active Memory database row. Project Forget cannot erase the complete corpus.");
        }
        const { dev, ino } = statSync(databasePaths[0]);
        plan.database.expectedHash = memoryHash(JSON.stringify({ path: databasePaths[0], dev, ino, rows: plan.database.rows }));
      } catch (error) {
        blockers.push(`The active Memory database could not be fully inspected: ${error instanceof Error ? error.message : "unknown error"}`);
      }
    }
    if (!plan.sections.length && !plan.database.rows.length) blockers.push("No project Memories match this directory.");
    plan.sections.sort((left, right) => left.path.localeCompare(right.path) || left.startOffset - right.startOffset);
    plan.blockers = [...new Set(blockers)];
    plan.reason = plan.blockers.length ? plan.blockers.join(" ") : null;
    plan.actionable = plan.blockers.length === 0;
    return plan;
  }

  private verifiedPlan(plan: ForgetPlan) {
    const fresh = this.preview(plan.selection);
    if (!fresh.actionable || fresh.fingerprint !== plan.fingerprint || fresh.sections.map(({ id }) => id).join() !== plan.sections.map(({ id }) => id).join()) {
      throw new MemoryConflictError("The Forget plan no longer matches the Memory corpus. Refresh its preview.");
    }
    return fresh;
  }

  async apply(plan: ForgetPlan | ProjectForgetPlan, confirmedDirectory?: string): Promise<ForgetResult> {
    if ("kind" in plan) {
      if (confirmedDirectory !== plan.directory) throw new Error("Confirm the exact project directory before applying its Forget plan.");
      if (!plan.actionable) throw new Error("The Project Forget plan is blocked.");
      if (JSON.stringify(await this.previewProject(plan.selection)) !== JSON.stringify(plan)) {
        throw new MemoryConflictError("The Project Forget plan changed. Refresh its preview and confirm it again.");
      }
    } else {
      if (!plan.actionable || !plan.sections.some(({ kind }) => kind === "durable")) throw new Error("The Forget plan is not confirmed.");
      plan = this.verifiedPlan(plan);
    }
    const project = "kind" in plan ? plan : null;
    const byPath = Map.groupBy(plan.sections, (section) => section.path);
    const originals = new Map<string, string>();
    for (const [path, sections] of byPath) {
      const absolute = this.safePath(path);
      const content = readFileSync(absolute, "utf8");
      if (memoryHash(content) !== sections[0].expectedHash) throw new MemoryConflictError();
      for (const section of sections) {
        if (content.slice(section.startOffset, section.endOffset) !== section.content) throw new MemoryConflictError();
      }
      originals.set(path, content);
    }

    const protectedNote = plan.retainedShared.some(section => section.kind === "ad-hoc");
    const linkedNote = protectedNote ? undefined : plan.sections.find(({ kind }) => kind === "ad-hoc");
    const tombstonePath = linkedNote?.path ?? `extensions/ad_hoc/notes/${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-forget-${plan.fingerprint.slice(0, 10)}-${randomUUID().slice(0, 8)}.md`;
    this.rejectDuplicateTombstone(plan.fingerprint, tombstonePath);
    if (!linkedNote && existsSync(this.safeNewPath(tombstonePath))) throw new MemoryConflictError("The planned tombstone path already exists.");
    assertExternalMemoryBackup(this.root, this.backupRoot);
    const transactionRoot = join(this.backupRoot, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`);
    mkdirSync(transactionRoot, { recursive: true, mode: 0o700 });
    for (const [path, content] of originals) {
      const backup = join(transactionRoot, "files", path);
      mkdirSync(dirname(backup), { recursive: true, mode: 0o700 });
      writeFileSync(backup, content, { mode: 0o600 });
      if (memoryHash(readFileSync(backup, "utf8")) !== memoryHash(content)) throw new Error(`Could not verify backup for ${path}.`);
    }
    const manifestPath = join(transactionRoot, "manifest.json");
    const manifest = {
      fingerprint: plan.fingerprint,
      paths: [...originals.keys()],
      files: [...originals].map(([path, content]) => ({ path, expectedHash: memoryHash(content) })),
      tombstonePath,
      ...(project ? { directory: project.directory, database: project.database } : {}),
    };
    const prepared = JSON.stringify({ ...manifest, status: "prepared" }, null, 2);
    writeFileSync(manifestPath, prepared, { mode: 0o600 });
    if (readFileSync(manifestPath, "utf8") !== prepared) throw new Error("Could not verify the Forget backup manifest.");

    const target = "kind" in plan ? "Memories assigned to " + plan.directory : plan.target;
    const tombstone = `# Delete memory\n\n- action: delete\n  ${TOMBSTONE_MARKER} sha256:${plan.fingerprint}\n  memory: ${target}\n`;
    const outputs = new Map<string, string | null>();
    for (const [path, sections] of byPath) {
      let next = withoutRanges(originals.get(path) ?? "", sections);
      if (path === linkedNote?.path) next = `${next.trimEnd()}\n\n${tombstone}`;
      outputs.set(path, !project && kindFor(path) === "rollout" && next.trim() === "" ? null : next);
    }
    if (!linkedNote) outputs.set(tombstonePath, tombstone);
    if (project) {
      for (const [path, content] of outputs) {
        if (content?.trim() === "" && !isAggregateMemoryFile(this.root, path)) outputs.set(path, null);
      }
    }

    const written: string[] = [];
    let database: DatabaseSync | undefined;
    let originalRows: Record<string, unknown>[] = [];
    let originalJobs: string | null = null;
    try {
      if (project?.database.path) {
        if (!existsSync(project.database.path)) throw new MemoryConflictError("The active Memory database disappeared. Refresh its preview.");
        database = new DatabaseSync(project.database.path);
        database.exec("BEGIN IMMEDIATE");
        originalRows = database.prepare("SELECT * FROM stage1_outputs ORDER BY thread_id").all();
        if (database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'jobs'").get()) {
          originalJobs = JSON.stringify(database.prepare("SELECT * FROM jobs").all());
        }
      }
      // Revalidate the complete preview after backup, with database writers excluded.
      if (project && JSON.stringify(await this.previewProject(project.selection, database)) !== JSON.stringify(project)) {
        throw new MemoryConflictError("The Project Forget plan became stale during backup. Refresh its preview.");
      }
      if (!("kind" in plan)) this.verifiedPlan(plan);
      for (const [path, content] of outputs) {
        const expected = originals.has(path) ? memoryHash(originals.get(path) ?? "") : undefined;
        const absolute = this.safeNewPath(path);
        if (content === null) {
          if (expected === undefined || memoryHash(readFileSync(absolute, "utf8")) !== expected) throw new MemoryConflictError();
          if (project) {
            const quarantine = join(dirname(absolute), "." + basename(absolute) + "." + randomUUID() + ".forget-delete");
            renameSync(absolute, quarantine);
            try {
              if (memoryHash(readFileSync(quarantine, "utf8")) !== expected) throw new MemoryConflictError();
              unlinkSync(quarantine);
            } catch (error) {
              if (existsSync(quarantine) && !existsSync(absolute)) renameSync(quarantine, absolute);
              throw error;
            }
          } else unlinkSync(absolute);
        } else {
          atomicMemoryWrite(absolute, content, expected);
        }
        written.push(path);
      }
      if (database && project) {
        const remove = database.prepare("DELETE FROM stage1_outputs WHERE thread_id = ?");
        for (const row of project.database.rows) {
          if (remove.run(row.thread_id).changes !== 1) {
            throw new MemoryConflictError("A targeted Memory database row changed before deletion.");
          }
        }
        const remaining = database.prepare("SELECT * FROM stage1_outputs ORDER BY thread_id").all();
        const expected = originalRows.filter((row) => !project.matchedSessionIds.includes(String(row.thread_id)));
        // This fresh connection should only have the approved deletes, including any trigger or cascade effects.
        const changes = database.prepare("SELECT total_changes() AS n").get();
        if (changes?.n !== project.database.rows.length
          || JSON.stringify(remaining) !== JSON.stringify(expected)
          || originalJobs !== null && JSON.stringify(database.prepare("SELECT * FROM jobs").all()) !== originalJobs) {
          throw new Error("Database verification found changes outside the targeted Memory rows.");
        }
      }
      if (project) {
        for (const [path, content] of outputs) {
          const absolute = this.safeNewPath(path);
          if (content === null ? existsSync(absolute) : memoryHash(readFileSync(absolute, "utf8")) !== memoryHash(content)) {
            throw new Error("Post-apply file verification failed for " + path + ".");
          }
        }
      }
      const verification = "kind" in plan ? await this.recheckProject(plan, database) : this.recheck(plan);
      if (verification.status === "resurfaced") {
        throw new Error("Post-apply verification still found targeted positive Memory.");
      }
      writeFileSync(manifestPath, JSON.stringify({ ...manifest, status: "committed", paths: [...outputs.keys()] }, null, 2));
      // COMMIT is the final fallible operation; runtime failures before it restore both stores.
      database?.exec("COMMIT");
      return { verifiedRoot: this.root, changedPaths: [...outputs.keys()], manifestPath, rolledBack: false, tombstonePath, verification: "suppressed", ...(project ? { removedDatabaseRows: project.database.rows.length } : {}) };
    } catch (error) {
      const rollbackFailures: string[] = [];
      if (database) {
        try {
          if (database.isTransaction) database.exec("ROLLBACK");
          if (written.length && JSON.stringify(database.prepare("SELECT * FROM stage1_outputs ORDER BY thread_id").all()) !== JSON.stringify(originalRows)) {
            rollbackFailures.push("stage1_outputs");
          }
        } catch { rollbackFailures.push("stage1_outputs"); }
      }
      for (const path of [...written].reverse()) {
        try {
          const absolute = this.safeNewPath(path);
          const output = outputs.get(path);
          const outputMatches = output === null ? !existsSync(absolute) : existsSync(absolute) && memoryHash(readFileSync(absolute, "utf8")) === memoryHash(output ?? "");
          if (!outputMatches) {
            rollbackFailures.push(path);
            continue;
          }
          if (originals.has(path)) {
            const restored = readFileSync(join(transactionRoot, "files", path), "utf8");
            if (memoryHash(restored) !== memoryHash(originals.get(path) ?? "")) throw new Error("The backup revision changed.");
            atomicMemoryWrite(absolute, restored, output === null ? undefined : memoryHash(output ?? ""));
          }
          else unlinkSync(absolute);
        } catch {
          rollbackFailures.push(path);
        }
      }
      writeFileSync(manifestPath, JSON.stringify({ ...manifest, status: rollbackFailures.length ? "rollback-conflict" : "rolled-back", paths: written, rollbackFailures }, null, 2));
      if (!written.length && !rollbackFailures.length && error instanceof MemoryConflictError) throw error;
      throw new Error(rollbackFailures.length
        ? `Forget failed; rollback conflicts: ${rollbackFailures.join(", ")}. Backup: ${manifestPath}`
        : `Forget failed and was rolled back: ${error instanceof Error ? error.message : "unknown error"} Backup: ${manifestPath}`);
    } finally { database?.close(); }
  }

  private async recheckProject(plan: ProjectForgetPlan, database?: DatabaseSync) {
    const fresh = await this.previewProject(plan.selection, database);
    const positive = (sections: ForgetSection[]) => sections.flatMap((section) =>
      bulletSections(section.path, section.kind, section.content).map(({ content }) => canonical(content)));
    const targets = new Set(positive(plan.sections));
    const durable = existsSync(join(this.root, "MEMORY.md")) ? new MemoryRepository(this.root).read("MEMORY.md").content : "";
    const outside = independentlyScoped(projectGroups(durable), plan.directory);
    const retained = new Set(positive([...plan.retainedShared, ...outside.map(({ section }) => section)]));
    const resurfaced = this.allSections().filter((section) => !section.content.includes(TOMBSTONE_MARKER)
      && targets.has(canonical(section.content)) && !retained.has(canonical(section.content)));
    const blocked = fresh.blockers.some((blocker) => blocker !== "No project Memories match this directory.");
    return { status: blocked || fresh.sections.length || fresh.database.rows.length || resurfaced.length ? "resurfaced" as const : "suppressed" as const, resurfaced };
  }

  recheck(plan: Pick<ForgetPlan, "fingerprint" | "target"> & Partial<Pick<ForgetPlan, "targets">>) {
    const targets = new Set(plan.targets ?? [plan.target]);
    const resurfaced = this.allSections()
      .filter((section) => !section.content.includes(`${TOMBSTONE_MARKER} sha256:${plan.fingerprint}`))
      .map((section) => matchAny(section, targets))
      .filter((section) => section !== null);
    return { status: resurfaced.length ? "resurfaced" as const : "suppressed" as const, resurfaced };
  }

  private relatedSections(files: Map<string, string>, targets: Set<string>, durable: ForgetSection[], summaryContent: string, durableContent: string) {
    const provenance = durableProvenance(durableContent, durable);
    const bullets = this.allSections(files);
    const exact = bullets
      .filter((section) => section.kind !== "summary" && section.kind !== "durable")
      .map((section) => targets.has(canonical(section.content)) ? { ...section, match: "exact" as const, signals: ["exact normalized text"] } : null);
    const linked: Array<ForgetSection | null> = [];

    for (const path of provenance.rolloutPaths) {
      const content = files.get(path);
      if (content === undefined) continue;
      const threadId = rolloutThreadId(content)
        ?? content.match(/rollout-[^\s]*?([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl/i)?.[1];
      if (threadId) provenance.threadIds.add(threadId);
      linked.push(rangeSection(path, "rollout", content, 0, content.length, "related", ["rollout reference"]));
    }

    const content = files.get("raw_memories.md");
    if (content && provenance.threadIds.size > 0) {
      const threads = [...content.matchAll(/^## Thread `([^`]+)`/gm)];
      for (const [index, thread] of threads.entries()) {
        if (!provenance.threadIds.has(thread[1])) continue;
        linked.push(rangeSection(
          "raw_memories.md",
          "raw",
          content,
          thread.index ?? 0,
          threads[index + 1]?.index ?? content.length,
          "related",
          [`thread id ${thread[1]}`],
        ));
      }
    }

    const hasAdHocMarker = /\[ad-hoc note\]/i.test(summaryContent) || durable.some((section) => /\[ad-hoc note\]/i.test(section.content));
    if (hasAdHocMarker) {
      for (const section of bullets.filter(({ kind }) => kind === "ad-hoc")) {
        linked.push(matchAny(section, targets, ["ad-hoc marker"], 0.4));
      }
    }

    const sections = [...exact, ...linked]
      .filter((section): section is ForgetSection => section !== null)
      .filter((section, index, all) => all.findIndex(({ id }) => id === section.id) === index);
    return sections.filter((section, index) => !sections.some((candidate, candidateIndex) =>
      candidateIndex !== index
      && candidate.path === section.path
      && candidate.startOffset <= section.startOffset
      && candidate.endOffset >= section.endOffset
      && (candidate.startOffset < section.startOffset || candidate.endOffset > section.endOffset)));
  }

  private contents() {
    const repository = new MemoryRepository(this.root);
    return new Map(repository.paths().map(path => [path, readFileSync(resolveMemoryMarkdownPath(this.root, path), "utf8")]));
  }

  private allSections(files = this.contents()) {
    return [...files].flatMap(([path, content]) => {
      const kind = kindFor(path);
      return kind ? bulletSections(path, kind, content) : [];
    });
  }

  private rejectDuplicateTombstone(fingerprint: string, selectedPath: string) {
    const marker = `${TOMBSTONE_MARKER} sha256:${fingerprint}`;
    const matches = this.allSections().filter((section) => section.content.includes(marker));
    if (matches.some(({ path }) => path !== selectedPath) || matches.length > 1) throw new Error("A delete tombstone already exists for this Memory.");
  }

  private safePath(path: string) {
    if (!kindFor(path)) throw new Error(`Forget cannot modify ${path}.`);
    return resolveMemoryMarkdownPath(this.root, path);
  }

  private safeNewPath(path: string) {
    if (!kindFor(path)) throw new Error(`Forget cannot modify ${path}.`);
    return resolveMemoryMarkdownPath(this.root, path, false);
  }
}
