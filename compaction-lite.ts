import type {
  BoundaryResult,
  BoundaryState,
  ExtensionAPI,
  ExtensionContext,
  SessionBoundaryDraft,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const HANDOFF_TYPE = "compaction-lite";
const RESET_TOOL = "context_reset";
const LOG_TOOL = "session_log";
const STATUS_KEY = "compaction-lite";
const DEFAULT_RESERVE_TOKENS = 16384;
const DEFAULT_KEEP_RECENT_TOKENS = 20000;
const DEFAULT_LIMIT = 25;
const DEFAULT_MAX_CHARS = 250;
const MAX_LIMIT = 200;
const MAX_CHARS = 2000;
const SNIPPET_CHARS = 240;

type CompactionLike = Extract<SessionEntry, { type: "compaction" }>;

interface ResetDetails {
  compactionLite?: boolean;
  /** Written by the retain-none version of this extension, which kept no tail. */
  noCompaction?: boolean;
  reset?: number;
  fromEntry?: string;
  tokensAtReset?: number;
  keptTokens?: number;
  handoff?: string;
}

// Kept in the extension closure so a reload mid-session still knows where the log is.
let transcriptPath = "";
// What the model wants the next context to know: written by the tool, consumed at the next boundary.
let pendingHandoff: string | undefined;
// Reconstructed from the active branch, so /tree, /resume and /reload stay honest.
let resets = 0;

function recordPath(ctx: ExtensionContext): void {
  const path = ctx.sessionManager.getSessionFile();
  if (path) transcriptPath = path;
}

function resetOf(entry: SessionEntry): { entry: CompactionLike; details: ResetDetails } | undefined {
  if (entry.type !== "compaction") return undefined;
  const details = entry.details as ResetDetails | undefined;
  if (!(details?.compactionLite || details?.noCompaction)) return undefined;
  return { entry, details };
}

function countResets(ctx: ExtensionContext): number {
  return ctx.sessionManager.getBranch().filter((entry) => resetOf(entry)).length;
}

function num(value: number): string {
  return value.toLocaleString("en-US");
}

function clip(text: string, maxChars: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars)}...` : flat;
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text") parts.push(String(b.text ?? ""));
    else if (b.type === "toolCall") parts.push(`${b.name}(${JSON.stringify(b.arguments ?? {})})`);
    else if (b.type === "image") parts.push("<image>");
  }
  return parts.join(" ");
}

// The part of an entry that carries content, and how it is named. Entries that are only
// state (label, usage, model_change, ...) have no body and are neither described nor searched.
function entryBody(entry: SessionEntry): { prefix: string; body: string } | undefined {
  switch (entry.type) {
    case "message": {
      const message = entry.message as { role: string; content?: unknown };
      return { prefix: `${message.role}: `, body: contentToText(message.content) };
    }
    case "compaction": {
      const found = resetOf(entry);
      return {
        prefix: `pointer${found ? ` (reset #${found.details.reset ?? "?"})` : ""}: `,
        body: entry.summary,
      };
    }
    case "branch_summary":
      return { prefix: `branch summary of the abandoned branch from ${entry.fromId}: `, body: entry.summary };
    case "custom_message":
      return { prefix: `custom message (${entry.customType}): `, body: contentToText(entry.content) };
    case "context_edit":
      return {
        prefix: `edit on ${entry.targetId}: `,
        body: entry.replacement === null ? "that entry is omitted from context" : contentToText(entry.replacement),
      };
    default:
      return undefined;
  }
}

function describeEntry(entry: SessionEntry, maxChars: number): string {
  const body = entryBody(entry);
  if (!body) return entry.type;
  return `${body.prefix}${clip(body.body, maxChars) || "(empty)"}`;
}

export default function (pi: ExtensionAPI) {
  // Line numbers in the log file: the header is line 1, entries follow in append order.
  function lineNumbers(ctx: ExtensionContext): Map<string, number> {
    const lines = new Map<string, number>();
    ctx.sessionManager.getEntries().forEach((entry, index) => lines.set(entry.id, index + 2));
    return lines;
  }

  function lineOf(lines: Map<string, number>, id: string): string {
    return lines.get(id) ? num(lines.get(id)!) : "?";
  }

  function budget(ctx: ExtensionContext) {
    const settings = pi.getSettings().compaction ?? {};
    const model = ctx.model;
    const override = model ? settings.modelOverrides?.[`${model.provider}/${model.id}`] : undefined;
    const reserve = override?.reserveTokens ?? settings.reserveTokens ?? DEFAULT_RESERVE_TOKENS;
    const keep = override?.keepRecentTokens ?? settings.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS;
    const window = model?.contextWindow ?? 0;
    const measured = ctx.getContextUsage()?.tokens ?? null;
    let tokens = measured ?? 0;
    if (measured === null) {
      for (const message of ctx.sessionManager.buildSessionProjection().messages) tokens += estimateTokens(message);
    }
    return { tokens, measured, window, reserve, keep, firesAt: Math.max(0, window - reserve), enabled: settings.enabled !== false };
  }

  // What each entry currently in context costs, in the same character estimate the
  // budget falls back to. System messages cost nothing here: they are rebuilt at every
  // boundary, so a reset can neither keep nor drop them.
  function contextCost(ctx: ExtensionContext): { id: string; tokens: number }[] {
    const costs: { id: string; tokens: number }[] = [];
    for (const projected of ctx.sessionManager.buildSessionProjection().entries) {
      let tokens = 0;
      for (const message of projected.messages) {
        if ((message as { role?: string }).role === "system") continue;
        tokens += estimateTokens(message);
      }
      costs.push({ id: projected.sourceEntry.id, tokens });
    }
    return costs;
  }

  // The tail to keep: walk back from the newest entry until the keep window is full.
  // The newest entry is kept even if it alone is over budget, so there is always a cut.
  function keepTail(costs: { id: string; tokens: number }[], keep: number): string | null {
    let kept = 0;
    let firstKeptEntryId: string | undefined;
    for (let index = costs.length - 1; index >= 0; index--) {
      if (firstKeptEntryId && kept + costs[index].tokens > keep) break;
      kept += costs[index].tokens;
      firstKeptEntryId = costs[index].id;
    }
    return firstKeptEntryId ?? null;
  }

  interface Plan {
    fromEntry: string;
    rootId: string;
    firstKeptEntryId: string | null;
    lastHiddenId: string;
    pathLength: number;
    hiddenCount: number;
    keptCount: number;
    keptTokens: number;
    droppedTokens: number;
  }

  // Everything one reset is about: where it happens, and what it removes from context.
  // Everything one reset is about: where it happens, and what it removes from context.
  function resetPlan(ctx: ExtensionContext, firstKeptEntryId: string | null): Plan {
    const branch = ctx.sessionManager.getBranch();
    const costs = contextCost(ctx);
    const total = costs.reduce((sum, cost) => sum + cost.tokens, 0);
    const cutEntry = firstKeptEntryId ? branch.findIndex((entry) => entry.id === firstKeptEntryId) : -1;
    const cutCost = firstKeptEntryId ? costs.findIndex((cost) => cost.id === firstKeptEntryId) : -1;
    const hidden = cutEntry < 0 ? branch : branch.slice(0, cutEntry);
    const keptTokens = cutCost < 0 ? total : costs.slice(cutCost).reduce((sum, cost) => sum + cost.tokens, 0);
    return {
      fromEntry: ctx.sessionManager.getLeafId() ?? "",
      rootId: branch[0]?.id ?? "",
      firstKeptEntryId,
      lastHiddenId: hidden[hidden.length - 1]?.id ?? "",
      pathLength: branch.length,
      hiddenCount: hidden.length,
      keptCount: branch.length - hidden.length,
      keptTokens,
      droppedTokens: total - keptTokens,
    };
  }

  function usageText(ctx: ExtensionContext): string {
    const b = budget(ctx);
    if (b.window <= 0) return "No context window is known for the current model, so there is nothing to report.";
    const plan = resetPlan(ctx, keepTail(contextCost(ctx), b.keep));
    const percent = ((b.tokens / b.window) * 100).toFixed(1);
    const lines = [
      `Your context now: ${num(b.tokens)} tokens, ${percent}% of a ${num(b.window)} token window` +
        (b.measured === null ? " (character estimate, no measured usage yet)." : "."),
      b.enabled
        ? `The next reset fires above ${num(b.firesAt)} tokens, so about ${num(Math.max(0, b.firesAt - b.tokens))} tokens are left.`
        : "Compaction is off, so no reset will fire on its own.",
      `A reset keeps the last ${num(b.keep)} tokens of this conversation and drops what is older: ` +
        `one now would drop about ${num(Math.max(0, plan.droppedTokens))} tokens and keep about ${num(plan.keptTokens)}. ` +
        `Nothing is deleted, and ${LOG_TOOL} reads the dropped part back.`,
      `pi only resets on its own once there is something older than the keep window to drop, so below ${num(b.keep)} tokens only this tool can reset.`,
      `Do not guess usage from the size of the session log: the log spans every previous reset, while your context is only what is in front of you. Ask ${RESET_TOOL} for the real number.`,
    ];
    return lines.join("\n");
  }

  // The pointer message is one of only three things the new context holds, so it has to
  // carry the shape of what is missing and how to get it back.
  function pointerMessage(ctx: ExtensionContext, handoff: string | undefined, plan: Plan): string {
    const path = transcriptPath || ctx.sessionManager.getSessionFile() || "(no persisted log)";
    const lines = lineNumbers(ctx);
    const b = budget(ctx);
    const afterReset = Math.max(0, b.tokens - plan.droppedTokens);
    const room = Math.max(0, b.firesAt - afterReset);
    const out = [
      `Compaction-lite reset #${resets + 1}. Nothing was summarized: your context holds this pointer` +
        (handoff ? ", the handoff that follows it," : "") +
        ` and the last ${num(plan.keptTokens)} tokens of the conversation. What is older is out of view, not deleted.`,
      "",
      `The history is the session log, an ordinary file you can read: ${path}`,
      "",
      "It is JSONL, one entry per line, entries linked by `id`/`parentId`. Line order is append order,",
      "not conversation order, so one path is spread through the file rather than sitting in one block.",
      `Your conversation is the path from root ${plan.rootId} to entry ${plan.fromEntry} (line ${lineOf(lines, plan.fromEntry)}),`,
      `the entry this reset was made on. Of its ${plan.pathLength} entries, ${plan.hiddenCount} are out of your`,
      `context, and those are all ${LOG_TOOL} reads: the newest of them is ${plan.lastHiddenId}`,
      `(line ${lineOf(lines, plan.lastHiddenId)}), and what you can still see starts at ${plan.firstKeptEntryId ?? "(nothing)"}.`,
      "",
      `Reach it through the ${LOG_TOOL} tool rather than raw cat/tail: action "search" takes the words you`,
      "need and returns the matching entries with their file line numbers and their offsets; action",
      `\"entries\" prints entries oldest-first, offset 0 being the newest one out of view. Search first for`,
      "the names, numbers and decisions you are missing, then read only around what matched: what you",
      "read counts against your own context, so cap each entry to a few hundred characters.",
      "",
      `Do not estimate how much context you have used from the size of the log. Ask ${RESET_TOOL}`,
      `(action "status") for the actual number. At this reset your context was about ${num(b.tokens)} tokens,`,
      `of which ${num(plan.droppedTokens)} are gone: it now starts near ${num(afterReset)}, which leaves roughly ${num(room)} tokens`,
      `of room before the next reset (${num(b.window)} window minus the ${num(b.reserve)} reserved for output). When you are`,
      `close to that limit and at a clean break point, call ${RESET_TOOL} (action "reset") with a handoff note:`,
      "work continues here in a smaller context, so do not wrap up early and do not hand control back",
      "to the user unless the work is truly finished.",
    ];
    return out.join("\n");
  }


  // The one range the log tool can serve: what the newest reset on this branch dropped.
  type Range =
    | { error: string }
    | { path: SessionEntry[]; hidden: SessionEntry[]; kept: SessionEntry[]; details: ResetDetails };

  function readRange(ctx: ExtensionContext): Range {
    const branch = ctx.sessionManager.getBranch();
    let marker: { entry: CompactionLike; details: ResetDetails } | undefined;
    for (const entry of branch) {
      const found = resetOf(entry);
      if (found) marker = found;
    }
    if (!marker) {
      return {
        error:
          `Nothing is out of view yet: this branch has never been reset, so the whole conversation is already in your context. ` +
          `${RESET_TOOL} (action "status") reports how much room is left.`,
      };
    }
    const fromId = marker.details.fromEntry ?? marker.entry.parentId ?? "";
    let path = fromId ? ctx.sessionManager.getBranch(fromId) : [];
    if (path.length === 0) {
      const at = branch.findIndex((entry) => entry.id === marker.entry.id);
      path = at > 0 ? branch.slice(0, at) : [];
    }
    if (path.length === 0) {
      return { error: `Reset #${marker.details.reset ?? "?"} does not name a readable path in this log.` };
    }
    const cut = path.findIndex((entry) => entry.id === marker.entry.firstKeptEntryId);
    return {
      path,
      hidden: cut < 0 ? path : path.slice(0, cut),
      kept: cut < 0 ? [] : path.slice(cut),
      details: marker.details,
    };
  }

  function rangeHeader(range: Extract<Range, { path: SessionEntry[] }>, path: string, lines: Map<string, number>): string[] {
    const root = range.path[0];
    const end = range.path[range.path.length - 1];
    const out = [
      `Session log ${path}. Reset #${range.details.reset ?? "?"} was made on entry ${end.id} (line ${lineOf(lines, end.id)}).`,
      `Its conversation is the path root ${root.id} (line ${lineOf(lines, root.id)}) to entry ${end.id}: ${range.path.length} entries.`,
      `${range.hidden.length} of them are out of your context, and that is all this tool reads.`,
    ];
    if (range.kept.length > 0) {
      out.push(`The ${range.kept.length} newer entries were kept in your context, starting at ${range.kept[0].id} (line ${lineOf(lines, range.kept[0].id)}).`);
    }
    return out;
  }

  function showStatus(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    const b = budget(ctx);
    if (b.window <= 0) return;
    ctx.ui.setStatus(STATUS_KEY, `cl ${b.measured === null ? "~" : ""}${((b.tokens / b.window) * 100).toFixed(0)}% · ${num(b.tokens)}/${num(b.window)} · resets: ${resets}`);
  }

  pi.on("session_start", async (_event, ctx) => {
    recordPath(ctx);
    resets = countResets(ctx);
    showStatus(ctx);
  });
  pi.on("before_agent_start", async (_event, ctx) => {
    recordPath(ctx);
    resets = countResets(ctx);
    showStatus(ctx);
  });
  pi.on("session_tree", async (_event, ctx) => {
    recordPath(ctx);
    resets = countResets(ctx);
    showStatus(ctx);
  });
  // Any other writer of a compaction (pi's own threshold, /compact, an overflow retry) is
  // counted from the log rather than guessed at.
  pi.on("session_compact", async (_event, ctx) => {
    resets = countResets(ctx);
    showStatus(ctx);
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    pendingHandoff = undefined;
    ctx.ui.setStatus(STATUS_KEY, undefined);
  });

  // The cheap half: pi has already decided which tail to keep, so the only thing to
  // replace is the summary. The older part is not summarized, it is pointed at.
  pi.on("session_before_compact", async (event, ctx) => {
    const path = transcriptPath || ctx.sessionManager.getSessionFile();
    if (!path) {
      ctx.ui.notify("compaction-lite: transcript path unknown, using normal compaction", "warning");
      return;
    }

    try {
      const plan = resetPlan(ctx, event.preparation.firstKeptEntryId);
      return {
        compaction: {
          summary: pointerMessage(ctx, undefined, plan),
          firstKeptEntryId: event.preparation.firstKeptEntryId,
          tokensBefore: event.preparation.tokensBefore,
          details: {
            compactionLite: true,
            reset: resets + 1,
            fromEntry: ctx.sessionManager.getLeafId(),
            tokensAtReset: event.preparation.tokensBefore,
          },
        },
      };
    } catch {
      // Never end up with an empty context: fall back to normal compaction.
      return;
    }
  });

  // Boundary handler: the tool asked for a reset, so keep the tail, carry the handoff
  // into the new context, and make sure the run continues instead of returning control to the user.
  function boundaryReset(event: BoundaryState, ctx: ExtensionContext): BoundaryResult | undefined {
    if (!pendingHandoff) return undefined;
    const handoff = pendingHandoff;
    pendingHandoff = undefined;

    const b = budget(ctx);
    const leaf = ctx.sessionManager.getLeafEntry();
    const plan = resetPlan(ctx, keepTail(contextCost(ctx), b.keep));
    const drafts: SessionBoundaryDraft[] = [...event.entries];

    // A null firstKeptEntryId records the entry's own id, which keeps nothing. That is the
    // fallback only if the current context turned out to have no keepable entry.
    drafts.push({
      type: "compaction",
      summary: pointerMessage(ctx, handoff, plan),
      firstKeptEntryId: plan.firstKeptEntryId,
      details: {
        compactionLite: true,
        reset: resets + 1,
        fromEntry: leaf?.id,
        tokensAtReset: b.tokens,
        keptTokens: plan.keptTokens,
        handoff,
      },
    });
    drafts.push({
      type: "custom_message",
      customType: HANDOFF_TYPE,
      content: `Handoff from the context that ended at line ${lineOf(lineNumbers(ctx), leaf?.id ?? "")} (entry ${leaf?.id ?? "?"}): ${handoff}`,
      display: true,
      details: { handoff: true },
    });

    // The pointer counts itself, so the count has to move with the entry it is written into.
    resets += 1;
    return { entries: drafts, continue: event.continue || event.context.canContinue };
  }

  pi.on("turn_end", async (event, ctx) => {
    showStatus(ctx);
    return boundaryReset(event, ctx);
  });
  // Fallback for a reset requested at a boundary that cannot continue on its own.
  pi.on("agent_before_settle", async (event, ctx) => {
    return boundaryReset(event, ctx);
  });

  pi.registerTool({
    name: RESET_TOOL,
    label: "Context reset",
    description:
      "Your own context budget, and your own choice of when to reset it. action \"status\" reports the " +
      "real usage in place of guessing from the size of the session log. action \"reset\" drops what is " +
      "older than the keep window at the end of this turn and keeps working: the pointer to the log, " +
      "your handoff note, and the recent tail of this conversation are what survive, so call it at a " +
      "clean break point and write a handoff the next context can continue from alone.",
    promptSnippet: "Report real context usage, or reset the context at a break point and keep working",
    promptGuidelines: [
      `Do not estimate context usage from the size of the session log; the log spans all previous resets. Call ${RESET_TOOL} (action "status") for the actual number instead of guessing.`,
      `Do not wrap up work early to reach a context boundary. When ${RESET_TOOL} reports you are genuinely close to the limit and you are at a clean break point, call it with action "reset" and a handoff note; the run continues after the reset, so stop only when the work is really done.`,
      `Call ${RESET_TOOL} with action "reset" as the only tool call of a turn: the tool results of that turn are dropped by the reset.`,
    ],
    parameters: Type.Object({
      action: Type.String({ enum: ["status", "reset"], description: "\"status\" reports usage; \"reset\" drops what is older than the keep window at the end of this turn." }),
      handoff: Type.Optional(Type.String({ description: "For action \"reset\": what the next context must know - the goal, what is done, what comes next, the files involved. It is read alongside the log pointer and the kept tail, and it is the only thing written into the new context that does not already exist." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      recordPath(ctx);
      const report = usageText(ctx);
      const path = transcriptPath;
      if (!path) {
        return {
          content: [{ type: "text", text: `No session log: this session is not persisted, so the compaction-lite workflow cannot run and normal summarization applies. ${report}` }],
          details: { action: params.action, persisted: false },
        };
      }
      if (params.action === "status") {
        return { content: [{ type: "text", text: `${report}\nLog: ${path}` }], details: { action: "status", tokens: budget(ctx).tokens } };
      }

      const handoff = (params.handoff ?? "").trim();
      if (!handoff) {
        return {
          content: [{ type: "text", text: `Reset needs a handoff: the new context holds the pointer to ${path}, the kept tail, and what you write here. ${report}` }],
          details: { action: "reset", handoff: "" },
          isError: true,
        };
      }

      const b = budget(ctx);
      const plan = resetPlan(ctx, keepTail(contextCost(ctx), b.keep));
      if (plan.droppedTokens <= 0) {
        return {
          content: [
            {
              type: "text",
              text:
                `A reset here would change nothing: this whole conversation fits inside the ${num(b.keep)} token keep window, so there is nothing older to drop. ` +
                `Keep working, and reset once there is more history than that.\n\n${report}`,
            },
          ],
          details: { action: "reset", handoff, dropped: plan.droppedTokens },
          isError: true,
        };
      }

      pendingHandoff = handoff;
      const nearLimit = b.tokens <= b.firesAt * 0.25;
      return {
        content: [
          {
            type: "text",
            text:
              `Reset scheduled for the end of this turn. The new context will hold the pointer to ${path}, your handoff, and the last ${plan.keptCount} entries (about ${num(plan.keptTokens)} tokens); the older ${plan.hiddenCount} entries (about ${num(plan.droppedTokens)} tokens) leave your context and stay in the log, reachable through ${LOG_TOOL}. Everything in this turn, including this result, is on the side that is dropped.\n\n` +
              `Handoff as it will be carried:\n${handoff}\n\n${report}\n` +
              `${nearLimit ? "That is not close to the limit: this is a clean restart rather than a rescue, and you have plenty of room left." : "That is close to the limit, so resetting here is the right call."}\n` +
              "Do not wrap up for the user now; work on.",
          },
        ],
        details: { action: "reset", handoff, tokens: b.tokens, firesAt: b.firesAt, dropped: plan.droppedTokens, kept: plan.keptTokens },
      };
    },
  });

  pi.registerTool({
    name: LOG_TOOL,
    label: "Session log",
    description:
      "Read the part of the session log that is no longer in your context. The log is JSONL, one entry " +
      "per line, with entries linked by id/parentId, so a conversation is a path spread through the file " +
      "in append order rather than in one block. This tool reads only the path the newest reset was made " +
      "on, and only the entries the reset dropped. action \"search\" finds the entries containing all the " +
      "words you name, newest first, with file line numbers and offsets; action \"entries\" prints entries " +
      "oldest-first with line numbers, offset 0 being the newest one out of view. Output is capped: " +
      "default 25 entries at 250 characters each, max 200 entries at 2000.",
    promptSnippet: "Read the history that is out of context: search it, or page through it with line numbers",
    promptGuidelines: [
      `Use ${LOG_TOOL} instead of reading the session log top-to-bottom: it reads only what is out of your context, and search first costs far less than paging.`,
      `In ${LOG_TOOL}, offset and limit count entries of one path, not file lines: offset 0 is the newest entry out of your context, and higher offsets go back in time.`,
    ],
    parameters: Type.Object({
      action: Type.String({ enum: ["search", "entries"], description: "\"search\" finds entries matching the words given; \"entries\" pages through the history oldest-first." }),
      query: Type.Optional(Type.String({ description: "For action \"search\": words to look for, matched case-insensitively as substrings; an entry matches when all of them appear in it. Not a regex." })),
      offset: Type.Optional(Type.Number({ description: "For action \"entries\": entries to skip back from the newest one out of view (default 0, i.e. the newest)" })),
      limit: Type.Optional(Type.Number({ description: "Maximum entries to return (default 25, max 200)" })),
      maxChars: Type.Optional(Type.Number({ description: "Maximum characters per entry (default 250, max 2000). Search snippets are always short." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      recordPath(ctx);
      const path = transcriptPath || ctx.sessionManager.getSessionFile();
      if (!path) return { content: [{ type: "text", text: "No session log: this session is not persisted." }], details: {}, isError: true };

      const range = readRange(ctx);
      if ("error" in range) return { content: [{ type: "text", text: range.error }], details: {}, isError: true };
      if (range.hidden.length === 0) {
        return {
          content: [{ type: "text", text: `Reset #${range.details.reset ?? "?"} kept every entry of this path, so nothing of it is out of view. ${RESET_TOOL} (action "status") reports the remaining room.` }],
          details: { action: params.action, hidden: 0 },
        };
      }

      const limit = Math.min(Math.max(1, params.limit ?? DEFAULT_LIMIT), MAX_LIMIT);
      const maxChars = Math.min(Math.max(20, params.maxChars ?? DEFAULT_MAX_CHARS), MAX_CHARS);
      const lines = lineNumbers(ctx);
      const total = range.hidden.length;

      if (params.action === "search") {
        const terms = (params.query ?? "").toLowerCase().split(/\s+/).filter((term) => term.length > 0);
        if (terms.length === 0) {
          return { content: [{ type: "text", text: "Search needs query words: name what you are looking for, then read only what matches." }], details: {}, isError: true };
        }
        const hits: string[] = [];
        let matches = 0;
        for (let index = total - 1; index >= 0; index--) {
          const entry = range.hidden[index];
          const body = entryBody(entry);
          if (!body) continue;
          const flat = body.body.replace(/\s+/g, " ");
          const lower = flat.toLowerCase();
          if (!terms.every((term) => lower.includes(term))) continue;
          matches++;
          if (hits.length >= limit) continue;
          let at = -1;
          for (const term of terms) {
            const found = lower.indexOf(term);
            if (found >= 0 && (at < 0 || found < at)) at = found;
          }
          const from = Math.max(0, at - Math.floor(SNIPPET_CHARS / 2));
          const to = Math.min(flat.length, at + Math.ceil(SNIPPET_CHARS / 2));
          const snippet = `${from > 0 ? "... " : ""}${flat.slice(from, to).trim()}${to < flat.length ? " ..." : ""}`;
          hits.push(`line ${lineOf(lines, entry.id)} | offset ${total - 1 - index} | ${entry.id} | ${body.prefix}${snippet}`);
        }
        const out = [
          ...rangeHeader(range, path, lines),
          "",
          matches === 0
            ? `No entry of that history contains all of: ${terms.join(", ")}. Try fewer or different words: file names, function names, numbers, or a phrase you remember.`
            : `${matches} matching entries, newest first, showing ${hits.length}. Read any of them with action "entries" and its offset.`,
          "",
          ...hits,
        ];
        if (matches > hits.length) out.push(`(${matches - hits.length} older matches not shown: raise limit, or narrow the query.)`);
        return { content: [{ type: "text", text: out.join("\n") }], details: { action: "search", matches, shown: hits.length } };
      }

      const offset = Math.max(0, Math.trunc(params.offset ?? 0));
      const end = Math.max(0, total - offset);
      const start = Math.max(0, end - limit);
      const shown = range.hidden.slice(start, end);
      if (shown.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: [...rangeHeader(range, path, lines), "", `Offset ${offset} is past the oldest entry out of view: there are ${total} of them, so the oldest is offset ${total - 1}.`].join("\n"),
            },
          ],
          details: { action: "entries", hidden: total, shown: 0, offset },
        };
      }
      const out = [
        ...rangeHeader(range, path, lines),
        "",
        `Showing entries ${start + 1}-${end} of ${total} in path order, oldest first${offset > 0 ? `, after skipping ${offset} newer entries` : ""}.`,
        "",
      ];
      for (let index = start; index < end; index++) {
        const entry = range.hidden[index];
        out.push(`line ${lineOf(lines, entry.id)} | offset ${total - 1 - index} | ${entry.id} <- ${entry.parentId ?? "(root)"} | ${describeEntry(entry, maxChars)}`);
      }
      if (start > 0) out.push(`(Older still: the next page is offset ${offset + limit}.)`);
      if (end < total) out.push(`(${offset} newer entries skipped; offset 0 is the newest one out of your context.)`);
      return { content: [{ type: "text", text: out.join("\n") }], details: { action: "entries", hidden: total, shown: shown.length, offset } };
    },
  });
}
