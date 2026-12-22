# Matrix — Paseo Agent Board Plugin

Matrix is a **Paseo plugin** that displays multiple Paseo agent chats side by side in a real-time, horizontally scrollable board. Each column shows a compact live timeline of one agent (recent messages and activity), lets you send messages directly, and persists the chosen columns and their order per Paseo host.

> **Important for contributors and AI agents:** all user-facing strings in this codebase are intentionally in **Italian** (including `paseo-plugin.json` description, `OVERVIEW.md`, labels, toasts and accessibility text). Keep new UI copy in Italian unless the user explicitly asks to change language. Code identifiers, comments and this README are in English.

---

## 1. Project identity & setup

| Item | Value |
| --- | --- |
| Plugin ID | `agent-board` |
| Display name | `Matrix` |
| Icon | `assets/matrix-icon.png` (sidebar), `client/matrix-icon.tsx` (SVG) |
| Paseo requirement | `>= 0.18.2` |
| Runtime | React 19 + React Native (rendered by the Paseo host on web/desktop), TypeScript strict |
| Repo | `https://github.com/marius93rm/MatrixAgents.git` (`main`) |
| Product docs | `OVERVIEW.md` (Italian functional description) |
| User-facing guidance | https://github.com/googlechrome/modern-web-guidance |

```bash
npm install
npm run typecheck   # tsc --noEmit; the only automated verification gate
```

There is **no dev server, bundler, test suite or build step** in this repo. The plugin is loaded by the Paseo host from the checkout; runtime verification must be done manually inside Paseo. `tsconfig.json` uses `strict: true`, `noEmit: true`, `jsx: react-jsx`, `moduleResolution: Bundler`.

### Key dependencies (see `package.json`)

- `@getpaseo/plugin` `0.18.2` — plugin contracts, React hooks, UI primitives (`FlatList`, `Modal`, `ScrollView`, `TextInput`, `SidebarRow`, `Loading`, `Icon`, `useToast`)
- `@getpaseo/protocol` `^0.18.2` — `AgentTimelineItem` types
- `react-native` `0.81.5`, `react` `19.1.0`, `zod` `^4.4.3`

---

## 2. File map

```
paseo-plugin.json          Plugin manifest (id, name, icon, description, Paseo version requirement)
index.client.tsx           Client entry point: registers screen "board" + "Matrix" sidebar item
index.server.ts            Server entry point: registers host-scoped settings schema
shared/board-settings.ts   Zod schema + defineSettings for board columns (shared client/server)
client/
  agent-board.tsx          Main screen: board layout, persistence queue, undo, picker dialog, drag
  agent-column.tsx         Single agent column: timeline sync, preview, composer, heartbeat, markdown
  timeline.ts              Row model, key/seq upsert, non-message timeline items -> Markdown
  web.ts                   Web-only pointer capture, global drag listeners, wheel listener
  motion.ts                useReduceMotion() hook shared by board and columns
  matrix-icon.tsx          Sidebar SVG icon
assets/matrix-icon.png     Plugin icon
OVERVIEW.md                Italian functional overview
```

`server/` is currently an empty directory; `index.server.ts` at the root is the server entry point.

---

## 3. Architecture & data flow

### 3.1 Entry points and persistence schema

- `index.client.tsx` default-exports `contribute(client)` which calls `client.addScreen({ id: "board", title: "Matrix", Component: AgentBoardScreen })` and `client.addSidebarHeaderItem(...)`, returning a cleanup function that removes both.
- `index.server.ts` calls `server.registerSettings(agentBoardSettings)`.
- `shared/board-settings.ts` defines host-scoped settings with id `"board"`, version `1`:

```ts
columns: Array<{ agentId: string; workspaceId: string; projectId: string; title?: string }>
```

Settings are **revisioned**: `useSettings(agentBoardSettings)` returns `{ status, values, revision, saving, saveError, save(values, revision), reload(), reset() }`. A successful `save` bumps the revision on the server; a stale revision causes `save` to return `false` (conflict). The board must always save against the latest revision displayed.

### 3.2 `client/agent-board.tsx` — `AgentBoardScreen`

Renders a `KeyboardAvoidingView` containing:

- An optional undo banner for removed columns (stack of up to 5, `removedColumns`).
- A horizontal `@getpaseo/plugin/client/ui` `ScrollView` with a `+` button and one `AgentColumn` per configured column (`columnWidth` = 390 desktop, 280–390 compact).
- `AgentPickerDialog` (modal).

**Important mechanisms:**

1. **Serial save queue — `queueSaveColumns(nextColumns)`**
   - Never call `settings.save` directly from action handlers; all mutations (add, remove, undo, move, rename, drag reorder) go through `queueSaveColumns`.
   - `pendingColumnsRef` holds the latest desired columns; `persistLoopRef` holds the active loop promise so concurrent calls do not spawn competing writes.
   - After each successful `save`, `await current.reload()` refreshes settings; if another write is already pending, the loop waits one `requestAnimationFrame` so React publishes the new `settingsRef.current.revision` before the next write.
   - On conflict/failure it clears `pendingColumnsRef`, shows a toast, calls `settingsRef.current.reload()`, and returns `false`.
   - `settingsRef` is assigned during render; the screen returns `<Loading />` for `status === "loading"` and an error/retry view for other non-`ready` statuses.
   - `columnActionsRef` bridges stable callbacks (`handleColumnMove`, `handleColumnRemove`, `handleColumnRename`) into `AgentColumn` without recreating the memoized columns on every render.

2. **Three-step agent picker — `AgentPickerDialog` / `AgentPickerContent`**
   - Steps: `"project"` → `"workspace"` → `"agent"`.
   - Uses `useProjects`, `useWorkspaces`, `useAgents` from `@getpaseo/plugin/client`. **These hooks read a synchronous snapshot** (`source.getSnapshot()`); there is no async loading/error state to display. `useDeferredValue(searchQuery)` keeps typing responsive while filtering.
   - Selected `ProjectRef` / `WorkspaceRef` objects are kept in state (not raw string IDs), avoiding unsafe ref casts. `PickerProjectName` / `PickerWorkspaceName` render the breadcrumb via `useProject` / `useWorkspace`.
   - A virtualized `FlatList` (keyed by `step` to reset scroll and re-focus the search input) replaces the old `ScrollView + .map()`. `ProjectOption`, `WorkspaceOption`, `AgentOption` call `useProject`/`useWorkspace`/`useAgent` on their ref. `ListEmptyComponent` distinguishes "no search matches" from "nothing available on this host".
   - `handlePickerOpenChange` returns focus to the `+` button (`addButtonRef`) on web when the modal closes.

3. **Web column drag & drop**
   - Mouse-only (`platform === "web"`, `pointerType === "mouse"`, `button === 0`) on the grip handle in `AgentColumn`; pointer capture via `capturePointer` in `web.ts`.
   - `startColumnDrag` snapshots `columnsRef.current` into `boardScrollOffsetRef` / `dragSessionRef`; `useLayoutEffect` subscribes to global pointer/keyboard events via `subscribeToColumnDrag` (web.ts) and runs a `requestAnimationFrame` loop `scrollAtEdges` for edge autoscroll.
   - Visual updates are coalesced with `requestAnimationFrame` (`queueVisual`) into `dragVisual` (`{ agentId, targetAgentId, offsetX }`), passed to columns as `isDragging`, `isDropTarget`, `dragOffsetX`.
   - On drop, saves the reordered array through `saveColumnsRef.current` and announces the new position with `AccessibilityInfo.announceForAccessibility`. `Escape` cancels.
   - `useReduceMotion()` disables edge autoscroll and horizontal drag transform; keyboard alternative: `Alt + ArrowLeft/ArrowRight` and accessibility actions `moveLeft`/`moveRight` on the grip button.

### 3.3 `client/agent-column.tsx` — `AgentColumn`

Memoized per-column component receiving `agentId`, `workspaceId`, `customTitle`, `paseo`, `theme`, `navigation`, `compact`, `platform`, `columnWidth`, `columnPosition`, `columnCount`, drag/undo flags and callbacks.

**Timeline synchronization (`useEffect` on `agentId`, `paseo`, `timelineRetry`):**

- `handle = paseo.agents.ref(agentId)`; `subscription = handle.timeline.subscribe(...)`; `subscription.ready.then(reload)`.
- `reload()` calls `handle.timeline.refetch({ direction: "tail", limit: 96 })`, then optionally fetches older pages (`direction: "before"`, bounded by 8 pages) until at least `MAX_VISIBLE_MESSAGES = 8` conversation messages are loaded. `reasoning` entries are skipped. `loadedMessageCount` is maintained incrementally.
- While `syncing`, incoming events are collected in `pendingRows` (keyed by `timelineUpdateKey`) and merged when the initial page load completes. Afterwards:
  - Streaming assistant messages are coalesced in `queuedRows` and flushed every `STREAM_UPDATE_INTERVAL_MS = 160` (`queueRow`).
  - Non-streaming events flush immediately; `turn_completed` flushes queued rows and marks all `streaming` rows `complete`.
  - `replacement` triggers `reload()`; `error` sets `loadError`.
- `commitRows` updates `rowsRef` synchronously and calls `setRows` only while `expanded`, so collapsed columns still keep data without rendering.
- `loadOlderTimeline()` loads one older page on demand and sets `showAllLoadedRows(true)`.

**Rendering & performance:**

- `previewTimelineRows(rows)` selects the most recent `MAX_VISIBLE_MESSAGES = 8` conversation messages and `MAX_VISIBLE_ACTIVITY_ROWS = 28` activity rows, stopping as soon as both caps are reached. `showAllLoadedRows` toggles between preview and full loaded rows.
- `FlatList` virtualizes the feed (`initialNumToRender={8}`, `maxToRenderPerBatch={6}`, `windowSize={5}`) with `TimelineMessage` / `CompactMessageText` memoized rows.
- Auto-follow: `followLatest` + `userScrollIntent` refs; web wheel listener (`subscribeToVerticalWheel`) and `onScrollBeginDrag` mark user intent. `onFeedContentSizeChange` triggers a single `scrollToEnd({ animated: false })` when following; `jumpToLatest` button appears when the user scrolled away. `useReduceMotion()` disables animated scrolling.
- `MessageComposer` sends via `paseo.agents.ref(agentId).send(text, { activeTurnBehavior: "queue" })`; on web supports `Ctrl/Cmd + Enter` via `onKeyDown` prop. Errors are truncated (320 chars) and selectable.
- `HeartbeatComposer` is a modal that builds an English prompt instructing the agent to call its `create_heartbeat` tool (cadence, task, stop condition). **Matrix cannot verify that the heartbeat was created** — the UI says so explicitly. Fields reset when the modal closes; the first input autofocuses.
- `CompactMessageText` / `inlineMessageParts` render a small Markdown subset (headings, lists, quotes, fenced code, bold, italic, inline code, `[label](https://…)` links and bare URLs) with `Linking.openURL` for links, selectable text and `MONO_FONT` fallback. Long messages (>1200 chars) are clipped with an "expand" toggle.
- Header shows project/workspace/branch, custom title editing, provider/model/reasoning info, status, plus buttons: open agent in Paseo, heartbeat request, expand/collapse, remove from board, drag grip. An orphan-column warning appears when both `workspace` and `agent` are unavailable on this host.

### 3.4 `client/timeline.ts`

- `BoardTimelineRow = { key, item: AgentTimelineItem, timestamp, seq?, phase: "streaming" | "complete" }`.
- `createTimelineRow` derives a stable key (`assistant:<messageId>`, `user:<id>`, `tool:<callId>`, `"todo"`, or `<type>:<seq|timestamp>`).
- `upsertTimelineRows` / `upsertTimelineRow` call `upsertTimelineRowsInPlace`: builds a `Map<string, number>` key index once, then updates rows in O(n + m). Handles streaming assistant rows without `messageId` (merges into the last streaming assistant row) and seq changes via binary-search insertion (`findTimelineInsertionIndex`).
- `timelineItemMarkdown(item)` converts non-message items (`tool_call`, `todo`, `notification`, `compaction`, `plugin`) into Markdown for `CompactMessageText`. Shell/read/edit/write/search/fetch/worktree_setup/sub_agent/plain_text/plan/unknown tool details each have dedicated formatting.

### 3.5 `client/web.ts` and `client/motion.ts`

- `web.ts` guards all DOM access with `Platform.OS === "web"`: `capturePointer` calls `setPointerCapture`, `subscribeToColumnDrag` attaches global `pointermove`/`pointerup`/`pointercancel`/`keydown` (Escape) filtered by `pointerId`, `subscribeToVerticalWheel` attaches a passive `wheel` listener to the feed's scrollable node to detect user scroll intent.
- `motion.ts` exports `useReduceMotion()` built on `AccessibilityInfo.isReduceMotionEnabled()` and `reduceMotionChanged` events.

---

## 4. Design decisions and invariants (read before editing)

1. **Keep UI copy in Italian.** `OVERVIEW.md` and `paseo-plugin.json` are Italian too.
2. **Settings concurrency:** always mutate columns through `queueSaveColumns` and pass `settings.revision` read from `settingsRef.current` inside the loop. Because `useSettings` publishes a new revision only after a React render, the loop reloads and waits one animation frame before issuing a second write. Removing `reload()`/the frame wait reintroduces stale-revision failures on rapid successive actions.
3. **Synchronous client-state hooks:** `useProjects`/`useWorkspaces`/`useAgents`/`useAgent`/`useWorkspace`/`useProject` never report loading; do not reintroduce artificial "Caricamento…" timers. If asynchronous loading is ever needed, it must come from a different API.
4. **Render isolation:** `AgentColumn` is `memo`-ized and receives stable callbacks via `columnActionsRef`; avoid creating new inline object/array props on every `AgentBoardScreen` render unless necessary.
5. **Streaming smoothness:** keep the 160 ms batch window, single `scrollToEnd` follow primitive, and key-indexed `upsertTimelineRows`. Older-page loading must stay bounded (`MAX_TIMELINE_PAGES = 8`).
6. **Accessibility:** 44px touch targets on primary controls, `accessibilityRole`/`accessibilityLabel`/`accessibilityHint`, live regions for undo and heartbeat submission, `AccessibilityInfo.announceForAccessibility` for reorder, keyboard + accessibility alternatives to mouse drag, reduced-motion support.
7. **Modern Web Guidance alignment:** `defer-rendering-heavy-content` (virtualized `FlatList` picker and feed, capped preview), `motion` (reduced motion, transform-only drag, no competing scroll animations), `break-up-long-tasks` (batched streaming commits, `useDeferredValue` search, O(n+m) merges). Re-read with `npx --yes modern-web-guidance@latest retrieve <id>`.

---

## 5. How to continue work

1. `npm install && npm run typecheck` before and after changes.
2. Load the plugin in Paseo (`>= 0.18.2`) to verify runtime behavior — typecheck does not validate RN Web event forwarding or Paseo host APIs.
3. Manual verification checklist:
   - Auto-follow during streaming, scrolling away, "Vai in fondo", reduced motion.
   - Picker: 3 steps, search, back, breadcrumb, focus after closing, empty states.
   - `Ctrl/Cmd + Enter` in the message composer, error display, long message expand, link clicking.
   - Drag reorder, `Escape` cancel, `Alt + ArrowLeft/Right`, undo stack.
   - Rapid consecutive column mutations (add/remove/rename/reorder) to confirm revision handling.
   - Heartbeat modal submission, reset on close, orphan column warning.
4. Commit and push to `origin/main`. Recent history:
   - `00e816a` Initial commit: Matrix agent board plugin
   - `0f68434` Migliora performance, salvataggi e UX della lavagna Matrix

---

## 6. Known limitations

- There are no automated tests; `npm run typecheck` is the only CI-like gate.
- Heartbeat creation is requested via a prompt; Matrix cannot confirm the tool ran successfully.
- Web-only features (`Ctrl/Cmd + Enter`, drag with pointer capture, `onKeyDown` accessibility actions) depend on the Paseo RN Web host forwarding those DOM events.
- Columns referencing agents/workspaces deleted or unavailable on the current host stay in settings and show an orphan warning rather than being auto-pruned.
