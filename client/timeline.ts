import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";

export interface BoardTimelineRow {
  key: string;
  item: AgentTimelineItem;
  timestamp: string;
  seq?: number;
  phase: "streaming" | "complete";
}

export function createTimelineRow(
  item: AgentTimelineItem,
  timestamp: string,
  seq?: number,
  phase: BoardTimelineRow["phase"] = "complete",
): BoardTimelineRow {
  return {
    key: timelineItemKey(item, timestamp, seq),
    item,
    timestamp,
    seq,
    phase,
  };
}

function timelineItemKey(item: AgentTimelineItem, timestamp: string, seq?: number): string {
  if (item.type === "assistant_message" && item.messageId) return "assistant:" + item.messageId;
  if (item.type === "user_message") {
    const messageId = item.messageId ?? item.clientMessageId;
    if (messageId) return "user:" + messageId;
  }
  if (item.type === "tool_call") return "tool:" + item.callId;
  if (item.type === "todo") return "todo";
  if (seq !== undefined) return item.type + ":" + seq;
  return item.type + ":" + timestamp;
}

export function upsertTimelineRow(
  rows: readonly BoardTimelineRow[],
  next: BoardTimelineRow,
): BoardTimelineRow[] {
  const updated = [...rows];
  upsertTimelineRowsInPlace(updated, [next]);
  return updated;
}

export function upsertTimelineRows(
  rows: readonly BoardTimelineRow[],
  nextRows: readonly BoardTimelineRow[],
): BoardTimelineRow[] {
  const updated = [...rows];
  upsertTimelineRowsInPlace(updated, nextRows);
  return updated;
}

function upsertTimelineRowsInPlace(
  rows: BoardTimelineRow[],
  nextRows: readonly BoardTimelineRow[],
): void {
  // Index keys once so merging a streaming batch stays O(n + m) instead of O(n * m).
  const indexByKey = new Map<string, number>();
  for (let index = 0; index < rows.length; index += 1) indexByKey.set(rows[index].key, index);
  const reindexFrom = (start: number) => {
    for (let index = start; index < rows.length; index += 1) {
      indexByKey.set(rows[index].key, index);
    }
  };

  for (const next of nextRows) {
    let index = indexByKey.get(next.key) ?? -1;

    if (
      index === -1 &&
      next.item.type === "assistant_message" &&
      !next.item.messageId &&
      rows.length > 0
    ) {
      const lastIndex = rows.length - 1;
      const last = rows[lastIndex];
      if (last.item.type === "assistant_message" && last.phase === "streaming") index = lastIndex;
    }

    if (index >= 0) {
      const previous = rows[index];
      const replacement = { ...next, key: previous.key };
      if (
        replacement.seq !== undefined &&
        replacement.seq !== previous.seq
      ) {
        rows.splice(index, 1);
        const insertionIndex = findTimelineInsertionIndex(rows, replacement.seq);
        rows.splice(insertionIndex, 0, replacement);
        reindexFrom(Math.min(index, insertionIndex));
      } else {
        rows[index] = replacement;
      }
      continue;
    }

    const insertionIndex =
      next.seq === undefined ? rows.length : findTimelineInsertionIndex(rows, next.seq);
    rows.splice(insertionIndex, 0, next);
    reindexFrom(insertionIndex);
  }
}

function findTimelineInsertionIndex(rows: readonly BoardTimelineRow[], seq: number): number {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const currentSeq = rows[middle].seq;
    if (currentSeq === undefined || currentSeq <= seq) low = middle + 1;
    else high = middle;
  }
  return low;
}

function fence(content: string, language = "text"): string {
  const marker = String.fromCharCode(96);
  const runs = content.match(new RegExp(marker + "{3,}", "g")) ?? [];
  const longest = runs.reduce((size, run) => Math.max(size, run.length), 2);
  const delimiter = marker.repeat(longest + 1);
  return delimiter + language + "\n" + content + "\n" + delimiter;
}

function inlineCode(value: string): string {
  const marker = String.fromCharCode(96);
  return marker + value.replaceAll(marker, "\\" + marker) + marker;
}

function printable(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function toolCallMarkdown(
  item: Extract<AgentTimelineItem, { type: "tool_call" }>,
): string {
  const detail = item.detail;
  const lines = ["**" + item.name + "** · " + item.status];

  switch (detail.type) {
    case "shell":
      if (detail.cwd) lines.push("Directory: " + inlineCode(detail.cwd));
      lines.push(fence(detail.command, "sh"));
      if (detail.output) lines.push(fence(detail.output, "text"));
      if (detail.exitCode !== undefined && detail.exitCode !== null) {
        lines.push("Exit code: " + detail.exitCode);
      }
      break;
    case "read":
      lines.push("File: " + inlineCode(detail.filePath));
      if (detail.content) lines.push(fence(detail.content));
      break;
    case "edit":
      lines.push("File: " + inlineCode(detail.filePath));
      if (detail.unifiedDiff) lines.push(fence(detail.unifiedDiff, "diff"));
      else {
        if (detail.oldString) lines.push("**Before**\n\n" + fence(detail.oldString));
        if (detail.newString) lines.push("**After**\n\n" + fence(detail.newString));
      }
      break;
    case "write":
      lines.push("File: " + inlineCode(detail.filePath));
      if (detail.content) lines.push(fence(detail.content));
      break;
    case "search":
      lines.push("Query: " + inlineCode(detail.query));
      if (detail.content) lines.push(fence(detail.content));
      if (detail.filePaths?.length) {
        lines.push(detail.filePaths.map((path) => "- " + inlineCode(path)).join("\n"));
      }
      if (detail.numMatches !== undefined) lines.push("Matches: " + detail.numMatches);
      break;
    case "fetch":
      lines.push("URL: " + detail.url);
      if (detail.prompt) lines.push(detail.prompt);
      if (detail.result) lines.push(fence(detail.result));
      break;
    case "worktree_setup":
      lines.push("Branch: " + inlineCode(detail.branchName));
      lines.push("Path: " + inlineCode(detail.worktreePath));
      for (const command of detail.commands) {
        lines.push("**" + command.status + "** · " + inlineCode(command.cwd));
        lines.push(fence(command.command, "sh"));
        if (command.log) lines.push(fence(command.log));
      }
      if (detail.log) lines.push(fence(detail.log));
      break;
    case "sub_agent":
      if (detail.subAgentType) lines.push("Agent: " + detail.subAgentType);
      if (detail.description) lines.push(detail.description);
      if (detail.log) lines.push(fence(detail.log));
      if (detail.actions?.length) {
        lines.push(
          detail.actions
            .map((action) => "- " + action.toolName + (action.summary ? ": " + action.summary : ""))
            .join("\n"),
        );
      }
      break;
    case "plain_text":
      if (detail.label) lines.push("**" + detail.label + "**");
      if (detail.text) lines.push(detail.text);
      break;
    case "plan":
      lines.push(detail.text);
      break;
    case "unknown":
      lines.push(fence(printable({ input: detail.input, output: detail.output }), "json"));
      break;
  }

  if (item.error) lines.push("**Errore**\n\n" + fence(printable(item.error)));
  return lines.join("\n\n");
}

export function timelineItemMarkdown(item: AgentTimelineItem): string {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "tool_call":
      return toolCallMarkdown(item);
    case "todo":
      return item.items
        .map((task) => "- [" + (task.completed ? "x" : " ") + "] " + task.text)
        .join("\n");
    case "error":
      return item.message;
    case "notification":
      return "**" + item.level.toUpperCase() + "**\n\n" + item.message;
    case "compaction":
      return "**Contesto aggiornato**";
    case "plugin":
      return "**" + item.kind + "**\n\n" + fence(printable(item.data), "json");
  }
}
