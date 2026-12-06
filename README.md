# Compaction-lite: a pi extension

Adapted from [No-compaction: a Claude Code mod](https://gist.github.com/Tomcc/b7b0f348b1628ad94bdef918e449b330) by [Tommaso Checchi](https://gist.github.com/Tomcc)

When the context fills up, pi summarizes the conversation, and the summary loses detail.
This extension keeps the recent tail pi would have kept and drops the rest *without
summarizing it*, pointing pi at the session's own transcript file instead. The history is
never compressed on the way out; it is compressed at read time, by the model deciding what
it actually needs to look up.

Keeping the tail is what makes the pointer usable: it tells the model what it was doing, so
it knows what to search for. Pointing at a log with nothing in front of you leaves the model
guessing which questions to ask of it.

So the extension gives pi two tools - one to read the part of the log that is no longer in
context, one to report real context usage and to choose its own reset, carrying a handoff
note into the fresh context and continuing the run instead of handing control back to the
user.

Requires a pi that can hook `session_before_compact` (the hook that answers a compaction with
a custom summary instead of running the summarizer).

## Install

Put the file below in an extensions folder pi discovers on its own:

```
~/.pi/agent/extensions/compaction-lite.ts   # user
.pi/extensions/compaction-lite.ts           # project
```

Restart any open sessions (`pi --resume` keeps your history). Pi reports extensions that fail to
load on startup, so that is the whole check.

## Tools

### `context_reset`

- `action: "status"` reports the actual context usage: tokens used, window, the point where the
  next reset fires, and how much a reset would free right now. This is the cure for guessing
  usage from the size of the log, which made the model wrap up early and leave the machine idle.
- `action: "reset"` with a `handoff` note performs a reset at the end of that turn, writes the
  handoff into the new context as an extra message, and asks pi to continue, so work goes on
  without a user present. The new context holds the pointer, the handoff, and the recent tail;
  the handoff is the only part of it that does not already exist, so it must stand on its own.
  Call it at a clean break point as the only tool call of a turn.

### `session_log`

Reads one thing: the part of the conversation path that the newest reset dropped. The log file
can hold other paths, and they are not offered - see Caveats.

- `action: "search"` takes words and returns the entries containing all of them, newest first,
  with the file line number and offset of each. This is the cheap way in.
- `action: "entries"` prints entries oldest-first with line numbers. `offset` counts entries of
  the path, not file lines: `offset: 0` is the newest entry out of context, higher offsets go
  back in time. Capped to 25 entries at 250 characters by default (max 200 entries at 2000).

## How it works

- Hooks on session start and on every prompt save the transcript path, since that is where pi
  exposes it, and pi fires `session_start` again on reload.
- The `session_before_compact` hook returns a compaction that uses pi's own `firstKeptEntryId`
  from the preparation it was handed, and puts the pointer where the summary would go. So the
  keep window is pi's normal one (`compaction.keepRecentTokens`, including `modelOverrides`),
  and no summarizer call is made.
- A tool-requested reset goes through the `turn_end` boundary as a compaction draft whose
  `firstKeptEntryId` the extension picks by walking the current context backwards until the keep
  window is full, plus the handoff as a `custom_message`, followed by a continuation request.
  `ctx.compact()` cannot be used for it: manual compaction aborts the running turn first, so the
  tool only records the request and the boundary performs it. `agent_before_settle` is the
  fallback for a boundary that cannot continue.
- The pointer names the path the reset was made on (root, the entry the reset happened on, the
  entry where the visible part starts) and says how many entries are out of view. Entry ids and
  line numbers are exact; token counts are the same character estimate pi's own budget falls back
  to, and the pointer says so.
- `session_log` finds the newest reset on the active branch, reads the `fromEntry` and
  `firstKeptEntryId` off that entry, and serves exactly the entries between the root and the
  visible tail. Log entries written by the earlier retain-none version (marker
  `details.noCompaction`, `firstKeptEntryId` pointing at the entry itself) are still understood,
  and their whole path is readable.
- State lives in the extension closure: the path, the pending handoff, and the reset count, which
  is rebuilt from the active branch on `/tree`, `/resume` and `/reload`. Tool result `details`
  carry the same data, and the pointer compaction entries are marked `details.compactionLite`.
- A footer status shows the real usage, so you can see the model is not actually near the limit.

## Caveats

- Picking up where it left off costs pi a few tool calls to read the log. In return, it gets the
  real history instead of a lossy summary. Reading the log back in spends context, so the tool
  caps output, and search is much cheaper than paging.
- Only the path a reset was made on is readable. Abandoned branches are reachable in the file and
  deliberately not offered through the tool: they are conversations that never happened, and
  reading them spends context to inject history the model never acted on. If you take the session
  to another branch with `/tree`, the reset on that branch defines the readable range.
- A tool-requested reset keeps the last `keepRecentTokens` of the conversation, so below that
  much history a reset would drop nothing and the tool says so instead of performing it. This is
  also why an agent-initiated reset at low usage is a clean restart with a handoff, not a way to
  buy room.
- pi only calls the hook when it has something to summarize. If the projected context is under
  `keepRecentTokens`, or the session is not persisted at all (`--no-session`), no compaction is
  attempted, so the pointer never appears and `context_reset` says so. That is pi's behavior, not
  the extension's.
- A tool-requested reset drops the whole turn it was called in, including its own tool results:
  the handoff and the kept tail are what survive. The tool refuses a reset with an empty handoff
  for that reason.
- Continuation is requested, not guaranteed: an aborted run suppresses it, and a model that decides
  the work is finished still stops. The pointer tells it not to stop early.
