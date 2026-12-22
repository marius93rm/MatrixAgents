import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FlatList as NativeFlatList,
  Keyboard,
  Linking,
  Platform,
  Pressable,
  Text,
  View,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type PointerEvent as NativePointerEvent,
  type PressableProps,
} from "react-native";
import {
  FlatList,
  Icon,
  Modal,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import {
  useAgent,
  useWorkspace,
  type PluginPaseoApi,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import {
  createTimelineRow,
  timelineItemMarkdown,
  upsertTimelineRows,
  type BoardTimelineRow,
} from "./timeline";
import { capturePointer, subscribeToVerticalWheel } from "./web";
import { useReduceMotion } from "./motion";

const TIMELINE_PAGE_SIZE = 96;
const MAX_TIMELINE_PAGES = 8;
const MAX_VISIBLE_MESSAGES = 8;
const MAX_VISIBLE_ACTIVITY_ROWS = 28;
const STREAM_UPDATE_INTERVAL_MS = 160;

function previewTimelineRows(rows: readonly BoardTimelineRow[]): {
  rows: BoardTimelineRow[];
  messageCount: number;
} {
  const preview: BoardTimelineRow[] = [];
  let messageCount = 0;
  let activityCount = 0;

  for (let index = rows.length - 1; index >= 0; index -= 1) {
    // Stop as soon as both caps are reached instead of scanning the entire timeline.
    if (messageCount >= MAX_VISIBLE_MESSAGES && activityCount >= MAX_VISIBLE_ACTIVITY_ROWS) break;
    const row = rows[index];
    if (isConversationMessage(row)) {
      if (messageCount >= MAX_VISIBLE_MESSAGES) continue;
      messageCount += 1;
    } else {
      if (activityCount >= MAX_VISIBLE_ACTIVITY_ROWS) continue;
      activityCount += 1;
    }

    preview.push(row);
  }

  preview.reverse();
  return { rows: preview, messageCount };
}

function mergeRecentRows(
  current: readonly BoardTimelineRow[],
  next: readonly BoardTimelineRow[],
): BoardTimelineRow[] {
  return upsertTimelineRows(current, next);
}

function isConversationMessage(row: BoardTimelineRow): boolean {
  return row.item.type === "user_message" || row.item.type === "assistant_message" || row.item.type === "error";
}

function timelineUpdateKey(row: BoardTimelineRow): string {
  return row.item.type === "assistant_message" && !row.item.messageId
    ? "assistant:live"
    : row.key;
}

function timelineKeyExtractor(row: BoardTimelineRow): string {
  return row.key;
}

const EMPTY_PREVIEW = { rows: [] as BoardTimelineRow[], messageCount: 0 };

type Theme = PluginScreenProps["theme"];
type Navigation = PluginScreenProps["navigation"];

interface AgentColumnProps {
  agentId: string;
  workspaceId: string;
  customTitle?: string;
  paseo: PluginPaseoApi;
  theme: Theme;
  navigation?: Navigation;
  compact: boolean;
  platform: PluginScreenProps["layout"]["platform"];
  columnWidth: number;
  columnPosition: number;
  columnCount: number;
  reorderDisabled: boolean;
  removeDisabled: boolean;
  isDragging: boolean;
  isDropTarget: boolean;
  dragOffsetX: number;
  onDragStart(agentId: string, pointerId: number, x: number, y: number, title: string): void;
  onRenameTitle(agentId: string, title: string): Promise<boolean>;
  onMove(agentId: string, offset: -1 | 1, title: string): void;
  onRemove(agentId: string): void;
}

export const AgentColumn = memo(function AgentColumn({
  agentId,
  workspaceId,
  customTitle,
  paseo,
  theme,
  navigation,
  compact,
  platform,
  columnWidth,
  columnPosition,
  columnCount,
  reorderDisabled,
  removeDisabled,
  isDragging,
  isDropTarget,
  dragOffsetX,
  onDragStart,
  onRenameTitle,
  onMove,
  onRemove,
}: AgentColumnProps) {
  const agent = useAgent(agentId);
  const workspace = useWorkspace(workspaceId);
  const [rows, setRows] = useState<BoardTimelineRow[]>([]);
  const rowsRef = useRef<BoardTimelineRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(true);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [savingTitle, setSavingTitle] = useState(false);
  const [titleError, setTitleError] = useState<string | null>(null);
  const [heartbeatOpen, setHeartbeatOpen] = useState(false);
  const [olderAvailable, setOlderAvailable] = useState(false);
  const [olderCursor, setOlderCursor] = useState<{ epoch: string; seq: number } | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderLoadError, setOlderLoadError] = useState<string | null>(null);
  const [showAllLoadedRows, setShowAllLoadedRows] = useState(false);
  const [timelineRetry, setTimelineRetry] = useState(0);
  const feedRef = useRef<NativeFlatList<BoardTimelineRow> | null>(null);
  const followLatest = useRef(true);
  const userScrollIntent = useRef(false);
  const scrollMetrics = useRef({ contentHeight: 0, viewportHeight: 0 });
  const pendingFollowTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const canSendRef = useRef(false);
  canSendRef.current = Boolean(agent && agent.status !== "closed");

  const commitRows = useCallback(
    (update: BoardTimelineRow[] | ((current: BoardTimelineRow[]) => BoardTimelineRow[])) => {
      const nextRows = typeof update === "function" ? update(rowsRef.current) : update;
      rowsRef.current = nextRows;
      if (expandedRef.current) setRows(nextRows);
    },
    [],
  );

  useEffect(() => {
    let disposed = false;
    let syncing = true;
    let generation = 0;
    const pendingRows = new Map<string, BoardTimelineRow>();
    const queuedRows = new Map<string, BoardTimelineRow>();
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const handle = paseo.agents.ref(agentId);

    const clearQueuedRows = () => {
      if (flushTimer !== null) clearTimeout(flushTimer);
      flushTimer = null;
      queuedRows.clear();
    };

    const flushQueuedRows = () => {
      if (flushTimer !== null) clearTimeout(flushTimer);
      flushTimer = null;
      if (disposed || syncing || queuedRows.size === 0) return;
      const batch = [...queuedRows.values()];
      queuedRows.clear();
      commitRows((current) => mergeRecentRows(current, batch));
    };

    const queueRow = (row: BoardTimelineRow, immediate = false) => {
      queuedRows.set(timelineUpdateKey(row), row);
      if (immediate) {
        flushQueuedRows();
        return;
      }
      if (flushTimer === null) {
        flushTimer = setTimeout(flushQueuedRows, STREAM_UPDATE_INTERVAL_MS);
      }
    };

    const reload = async () => {
      const currentGeneration = ++generation;
      syncing = true;
      pendingRows.clear();
      clearQueuedRows();
      setLoading(true);
      setLoadError(null);
      try {
        const page = await handle.timeline.refetch({
          direction: "tail",
          limit: TIMELINE_PAGE_SIZE,
        });
        if (disposed || currentGeneration !== generation) return;

        const pages = [page];
        let cursor = page.startCursor;
        let hasOlder = page.hasOlder;
        const countMessages = (entries: typeof page.entries) => {
          let count = 0;
          for (const entry of entries) {
            if (
              entry.item.type === "user_message" ||
              entry.item.type === "assistant_message" ||
              entry.item.type === "error"
            ) {
              count += 1;
            }
          }
          return count;
        };
        let loadedMessageCount = countMessages(page.entries);
        // Load older pages sequentially (bounded) until we have enough recent messages.
        while (
          loadedMessageCount < MAX_VISIBLE_MESSAGES &&
          hasOlder &&
          cursor &&
          pages.length < MAX_TIMELINE_PAGES
        ) {
          let olderPage: typeof page;
          try {
            olderPage = await handle.timeline.refetch({
              direction: "before",
              cursor,
              limit: TIMELINE_PAGE_SIZE,
            });
          } catch {
            break;
          }
          if (disposed || currentGeneration !== generation) return;
          if (olderPage.epoch !== page.epoch || olderPage.reset || olderPage.staleCursor) break;

          pages.unshift(olderPage);
          loadedMessageCount += countMessages(olderPage.entries);
          const nextCursor = olderPage.startCursor;
          const cursorDidNotAdvance =
            nextCursor?.epoch === cursor.epoch && nextCursor.seq === cursor.seq;
          hasOlder = olderPage.hasOlder && !cursorDidNotAdvance;
          cursor = nextCursor;
        }

        const nextRows: BoardTimelineRow[] = [];
        for (const currentPage of pages) {
          for (const entry of currentPage.entries) {
            if (entry.item.type === "reasoning") continue;
            nextRows.push(createTimelineRow(entry.item, entry.timestamp, entry.seqStart, "complete"));
          }
        }
        nextRows.sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0));
        const mergedRows = mergeRecentRows(nextRows, [...pendingRows.values()]);
        pendingRows.clear();
        commitRows(mergedRows);
        setOlderCursor(cursor);
        setOlderAvailable(hasOlder && cursor !== null);
        setOlderLoadError(null);
        syncing = false;
        setLoading(false);
      } catch (error) {
        if (disposed || currentGeneration !== generation) return;
        syncing = false;
        if (pendingRows.size > 0) {
          const batch = [...pendingRows.values()];
          pendingRows.clear();
          commitRows((current) => mergeRecentRows(current, batch));
        }
        setLoadError(error instanceof Error ? error.message : String(error));
        setLoading(false);
      }
    };

    const subscription = handle.timeline.subscribe((update) => {
      if (update.event.type === "timeline" && "timestamp" in update) {
        if (update.event.item.type === "reasoning") return;
        const phase =
          update.event.item.type === "assistant_message" ? "streaming" : "complete";
        const row = createTimelineRow(
          update.event.item,
          update.timestamp,
          update.seq,
          phase,
        );
        if (syncing) pendingRows.set(timelineUpdateKey(row), row);
        else queueRow(row, row.phase !== "streaming");
      } else if (update.event.type === "turn_completed") {
        if (syncing) {
          for (const [key, row] of pendingRows) {
            if (row.phase === "streaming") pendingRows.set(key, { ...row, phase: "complete" });
          }
        } else {
          flushQueuedRows();
          commitRows((current) =>
            current.map((row) =>
              row.phase === "streaming" ? { ...row, phase: "complete" } : row,
            ),
          );
        }
      } else if (update.event.type === "replacement") {
        void reload();
      } else if (update.event.type === "error") {
        setLoadError(update.event.error);
      }
    });

    void subscription.ready
      .then(reload)
      .catch((error: unknown) => {
        if (disposed) return;
        syncing = false;
        if (pendingRows.size > 0) {
          const batch = [...pendingRows.values()];
          pendingRows.clear();
          commitRows((current) => mergeRecentRows(current, batch));
        }
        setLoadError(error instanceof Error ? error.message : String(error));
        setLoading(false);
      });

    return () => {
      disposed = true;
      generation += 1;
      clearQueuedRows();
      void subscription.release();
    };
  }, [agentId, commitRows, paseo, timelineRetry]);

  const loadOlderTimeline = useCallback(async () => {
    if (!olderAvailable || !olderCursor || loadingOlder) return;
    setLoadingOlder(true);
    setOlderLoadError(null);
    setShowAllLoadedRows(true);
    try {
      const page = await paseo.agents.ref(agentId).timeline.refetch({
        direction: "before",
        cursor: olderCursor,
        limit: TIMELINE_PAGE_SIZE,
      });
      if (page.reset || page.staleCursor || page.epoch !== olderCursor.epoch) {
        setTimelineRetry((current) => current + 1);
        return;
      }
      const rowsToAdd: BoardTimelineRow[] = [];
      for (const entry of page.entries) {
        if (entry.item.type === "reasoning") continue;
        rowsToAdd.push(createTimelineRow(entry.item, entry.timestamp, entry.seqStart, "complete"));
      }
      commitRows((current) => mergeRecentRows(current, rowsToAdd));
      const cursorDidNotAdvance =
        page.startCursor?.epoch === olderCursor.epoch && page.startCursor.seq === olderCursor.seq;
      setOlderCursor(page.startCursor);
      setOlderAvailable(page.hasOlder && !cursorDidNotAdvance && page.startCursor !== null);
    } catch (error) {
      setOlderLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingOlder(false);
    }
  }, [agentId, commitRows, olderAvailable, olderCursor, loadingOlder, paseo]);

  const sendMessage = useCallback(async (message: string): Promise<boolean> => {
    const text = message.trim();
    if (!text || sending || !canSendRef.current) return false;

    setSending(true);
    setSendError(null);
    try {
      await paseo.agents.ref(agentId).send(text, { activeTurnBehavior: "queue" });
      return true;
    } catch (error) {
      setSendError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setSending(false);
    }
  }, [agentId, paseo, sending]);

  const status = agent?.requiresAttention
    ? agent.attentionReason === "error"
      ? "Errore"
      : "Richiede attenzione"
    : agent?.status === "running"
      ? "In esecuzione"
      : agent?.status === "initializing"
        ? "Avvio"
        : agent?.status === "error"
          ? "Errore"
          : agent?.status === "closed"
            ? "Chiuso"
            : agent
              ? "In attesa"
              : "Agente non disponibile";
  const statusColor = agent?.status === "error"
    ? theme.colors.statusDanger
    : agent?.requiresAttention
      ? theme.colors.statusWarning
      : agent?.status === "running"
        ? theme.colors.accent
        : theme.colors.foregroundMuted;
  const nativeTitle = agent?.title ?? "Chat agente";
  const title = customTitle?.trim() || nativeTitle;
  const workspaceTitle = workspace?.title ?? workspace?.name ?? "Workspace";
  const projectTitle = workspace?.projectDisplayName ?? "Progetto";
  const branch = workspace?.branch ? " · " + workspace.branch : "";
  const sendDisabled = !agent || agent.status === "closed";

  const editTitle = useCallback(() => {
    setTitleDraft(title);
    setTitleError(null);
    setEditingTitle(true);
  }, [title]);

  const cancelTitleEdit = useCallback(() => {
    setEditingTitle(false);
    setTitleError(null);
  }, []);

  const saveAgentTitle = useCallback(async () => {
    const nextTitle = titleDraft.trim();
    if (!nextTitle) {
      setTitleError("Inserisci un titolo.");
      return;
    }
    if (nextTitle === title) {
      setEditingTitle(false);
      setTitleError(null);
      return;
    }

    setSavingTitle(true);
    setTitleError(null);
    try {
      const saved = await onRenameTitle(agentId, nextTitle === nativeTitle ? "" : nextTitle);
      if (saved) setEditingTitle(false);
      else setTitleError("Impossibile salvare il titolo nella lavagna.");
    } catch (error) {
      setTitleError(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingTitle(false);
    }
  }, [agentId, nativeTitle, onRenameTitle, title, titleDraft]);
  const preview = useMemo(
    () => (expanded ? previewTimelineRows(rows) : EMPTY_PREVIEW),
    [expanded, rows],
  );
  const previewRows = preview.rows;
  const visibleRows = expanded ? (showAllLoadedRows ? rows : previewRows) : EMPTY_PREVIEW.rows;
  const totalMessageCount = useMemo(() => {
    let count = 0;
    for (const row of rows) {
      if (isConversationMessage(row)) count += 1;
    }
    return count;
  }, [rows]);
  const visibleMessageCount = showAllLoadedRows ? totalMessageCount : preview.messageCount;

  const actionButtonStyle = (pressed: boolean, disabled = false) => ({
    width: 44,
    height: 44,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface2,
    opacity: disabled ? 0.45 : pressed ? 0.72 : 1,
  });

  const onReorderKeyDown = useCallback((event: unknown) => {
    const keyEvent = event as {
      key?: string;
      altKey?: boolean;
      nativeEvent?: { key?: string; altKey?: boolean };
      preventDefault?(): void;
    };
    const key = keyEvent.nativeEvent?.key ?? keyEvent.key;
    const altKey = keyEvent.nativeEvent?.altKey ?? keyEvent.altKey;
    if (!altKey || reorderDisabled) return;
    if (key === "ArrowLeft" && columnPosition > 1) {
      keyEvent.preventDefault?.();
      onMove(agentId, -1, title);
    } else if (key === "ArrowRight" && columnPosition < columnCount) {
      keyEvent.preventDefault?.();
      onMove(agentId, 1, title);
    }
  }, [agentId, columnCount, columnPosition, onMove, reorderDisabled, title]);
  const webHandleKeyProps = platform === "web"
    ? ({ onKeyDown: onReorderKeyDown } as unknown as PressableProps)
    : {};

  const reduceMotion = useReduceMotion();

  const toggleExpanded = useCallback(() => {
    if (expanded) {
      Keyboard.dismiss();
      setExpanded(false);
      return;
    }
    setRows(rowsRef.current);
    followLatest.current = true;
    userScrollIntent.current = false;
    setShowJumpToLatest(false);
    setExpanded(true);
  }, [expanded]);

  const scrollToLatest = useCallback((animated: boolean) => {
    const list = feedRef.current;
    if (!list) return;
    const shouldAnimate = animated && !reduceMotion;
    if (pendingFollowTimer.current !== null) {
      clearTimeout(pendingFollowTimer.current);
      pendingFollowTimer.current = null;
    }
    // Single scroll primitive to avoid competing scroll commands during streaming.
    list.scrollToEnd({ animated: shouldAnimate });
    if (shouldAnimate) {
      // One follow-up after layout settles; no repeated timer loop.
      pendingFollowTimer.current = setTimeout(() => {
        pendingFollowTimer.current = null;
        if (!followLatest.current) return;
        feedRef.current?.scrollToEnd({ animated: false });
      }, 120);
    }
  }, [reduceMotion]);

  useEffect(() => () => {
    if (pendingFollowTimer.current !== null) clearTimeout(pendingFollowTimer.current);
  }, []);

  const onFeedScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    scrollMetrics.current = {
      contentHeight: contentSize.height,
      viewportHeight: layoutMeasurement.height,
    };
    const distanceFromBottom = contentSize.height - (contentOffset.y + layoutMeasurement.height);
    const atBottom = distanceFromBottom < 56;
    if (atBottom) {
      if (!followLatest.current) followLatest.current = true;
      if (userScrollIntent.current) userScrollIntent.current = false;
      setShowJumpToLatest((current) => (current ? false : current));
    } else if (userScrollIntent.current) {
      if (followLatest.current) followLatest.current = false;
      setShowJumpToLatest((current) => (current ? current : true));
    }
  }, []);

  const onFeedScrollBeginDrag = useCallback(() => {
    userScrollIntent.current = true;
  }, []);

  useEffect(() => {
    if (platform !== "web" || !expanded) return;
    return subscribeToVerticalWheel(feedRef.current?.getScrollableNode(), () => {
      userScrollIntent.current = true;
    });
  }, [expanded, platform]);

  const jumpToLatest = useCallback(() => {
    followLatest.current = true;
    userScrollIntent.current = false;
    setShowJumpToLatest(false);
    scrollToLatest(!reduceMotion);
  }, [reduceMotion, scrollToLatest]);

  const onFeedContentSizeChange = useCallback((_width: number, height: number) => {
    scrollMetrics.current.contentHeight = height;
    if (followLatest.current) {
      setShowJumpToLatest(false);
      scrollToLatest(false);
    }
  }, [scrollToLatest]);

  const renderTimelineRow = useCallback(
    ({ item }: ListRenderItemInfo<BoardTimelineRow>) => (
      <TimelineMessage row={item} theme={theme} compact={compact} />
    ),
    [compact, theme],
  );

  return (
    <View
      style={{
        width: columnWidth,
        flexGrow: 0,
        flexShrink: 0,
        alignSelf: expanded ? "stretch" : "flex-start",
        minHeight: 0,
        borderWidth: isDropTarget ? 2 : 1,
        borderColor: isDragging || isDropTarget ? theme.colors.accent : theme.colors.border,
        borderRadius: 10,
        backgroundColor: isDropTarget ? theme.colors.surface2 : theme.colors.surface1,
        overflow: "hidden",
        zIndex: isDragging ? 10 : 0,
        transform: isDragging
          ? reduceMotion
            ? undefined
            : [{ translateX: dragOffsetX }, { scale: 1.02 }]
          : undefined,
        shadowColor: theme.colors.foreground,
        shadowOffset: { width: 0, height: isDragging ? 6 : 0 },
        shadowOpacity: isDragging ? 0.2 : 0,
        shadowRadius: isDragging ? 12 : 0,
        elevation: isDragging ? 8 : 0,
      }}
    >
      <View
        style={{
          padding: compact ? 12 : 16,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          gap: 8,
        }}
      >
        <View style={{ gap: 4 }}>
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
          >
            {projectTitle} / {workspaceTitle}
            {branch}
          </Text>
          {!workspace && !agent ? (
            <Text style={{ color: theme.colors.statusWarning, fontSize: 11 }}>
              Colonna orfana: workspace o agente non disponibile su questo host.
            </Text>
          ) : null}
          {editingTitle ? (
            <View style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <TextInput
                  accessibilityLabel="Modifica il titolo della colonna Matrix"
                  value={titleDraft}
                  onChangeText={setTitleDraft}
                  onSubmitEditing={() => void saveAgentTitle()}
                  autoFocus
                  editable={!savingTitle}
                  returnKeyType="done"
                  style={{
                    flex: 1,
                    minHeight: 44,
                    paddingHorizontal: 10,
                    borderWidth: 1,
                    borderColor: theme.colors.accent,
                    borderRadius: 8,
                    backgroundColor: theme.colors.surface2,
                    color: theme.colors.foreground,
                    fontSize: 15,
                    fontWeight: "600",
                  }}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Salva il titolo Matrix"
                  accessibilityState={{ disabled: savingTitle }}
                  disabled={savingTitle}
                  onPress={() => void saveAgentTitle()}
                  style={({ pressed }) => ({
                    width: 44,
                    height: 44,
                    alignItems: "center",
                    justifyContent: "center",
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    borderRadius: 8,
                    backgroundColor: theme.colors.surface2,
                    opacity: savingTitle ? 0.55 : pressed ? 0.72 : 1,
                  })}
                >
                  <Icon name="Check" size={17} color={theme.colors.accent} />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Annulla la modifica del titolo"
                  disabled={savingTitle}
                  onPress={cancelTitleEdit}
                  style={({ pressed }) => ({
                    width: 44,
                    height: 44,
                    alignItems: "center",
                    justifyContent: "center",
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    borderRadius: 8,
                    backgroundColor: theme.colors.surface2,
                    opacity: savingTitle ? 0.55 : pressed ? 0.72 : 1,
                  })}
                >
                  <Icon name="X" size={17} color={theme.colors.foregroundMuted} />
                </Pressable>
              </View>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                Titolo personalizzato visibile in Matrix
              </Text>
              {titleError ? (
                <Text selectable numberOfLines={2} style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                  {titleError.length > 200 ? titleError.slice(0, 200) + "…" : titleError}
                </Text>
              ) : null}
            </View>
          ) : (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Modifica il titolo Matrix: ${title}`}
                accessibilityHint="Apre la modifica del titolo mostrato in questa colonna."
                onPress={editTitle}
                style={{ flex: 1, minHeight: 32, flexDirection: "row", alignItems: "center", gap: 6 }}
              >
                <Text
                  numberOfLines={2}
                  style={{ flex: 1, color: theme.colors.foreground, fontSize: 16, fontWeight: "600" }}
                >
                  {title}
                </Text>
                <Icon name="Pencil" size={14} color={theme.colors.foregroundMuted} />
              </Pressable>
              <Pressable
                accessibilityRole="button"
                {...webHandleKeyProps}
                accessibilityLabel={`Sposta ${title}, posizione ${columnPosition} di ${columnCount}`}
                accessibilityHint="Con la tastiera usa Alt più freccia sinistra o destra; puoi anche usare le azioni accessibili."
                accessibilityState={{ disabled: reorderDisabled }}
                accessibilityActions={[
                  ...(columnPosition > 1 ? [{ name: "moveLeft", label: "Sposta a sinistra" }] : []),
                  ...(columnPosition < columnCount ? [{ name: "moveRight", label: "Sposta a destra" }] : []),
                ]}
                disabled={reorderDisabled}
                onAccessibilityAction={(event) => {
                  if (reorderDisabled) return;
                  if (event.nativeEvent.actionName === "moveLeft") onMove(agentId, -1, title);
                  if (event.nativeEvent.actionName === "moveRight") onMove(agentId, 1, title);
                }}
                onPointerDown={(event: NativePointerEvent) => {
                  const pointer = event.nativeEvent;
                  if (platform !== "web" || pointer.pointerType !== "mouse" || pointer.button !== 0 || reorderDisabled) return;
                  event.preventDefault();
                  capturePointer(event.currentTarget, pointer.pointerId);
                  onDragStart(agentId, pointer.pointerId, pointer.clientX, pointer.clientY, title);
                }}
                style={({ pressed }) => ({
                  width: 44,
                  height: 44,
                  alignItems: "center",
                  justifyContent: "center",
                  borderWidth: 1,
                  borderColor: isDragging || isDropTarget ? theme.colors.accent : theme.colors.border,
                  borderRadius: 8,
                  backgroundColor: theme.colors.surface2,
                  opacity: reorderDisabled ? 0.5 : pressed ? 0.72 : 1,
                  // React Native's shared cursor type omits the browser grab cursors.
                  cursor: (platform === "web" ? (isDragging ? "grabbing" : "grab") : "pointer") as "pointer",
                  userSelect: "none",
                })}
              >
                <Icon name="GripVertical" size={17} color={theme.colors.foregroundMuted} />
              </Pressable>
            </View>
          )}
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {agent?.provider ?? "Agente"}
            {agent?.model ? " · " + agent.model : ""}
            {agent?.thinkingOptionId ? " · Reasoning: " + agent.thinkingOptionId : ""}
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ color: statusColor, fontSize: 12, fontWeight: "600", flexShrink: 1 }}>
            {status}
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {navigation ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Apri la chat agente in Paseo"
                onPress={() => {
                  Keyboard.dismiss();
                  navigation.openAgent({ agentId });
                }}
                style={({ pressed }) => actionButtonStyle(pressed)}
              >
                <Icon name="MessageSquare" size={18} color={theme.colors.accent} />
              </Pressable>
            ) : null}
            {agent?.status !== "closed" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Invia una richiesta di heartbeat per questo agente"
                accessibilityHint="Matrix invia la richiesta all’agente, ma non può verificare se il heartbeat viene creato."
                onPress={() => {
                  Keyboard.dismiss();
                  setSendError(null);
                  setHeartbeatOpen(true);
                }}
                style={({ pressed }) => actionButtonStyle(pressed)}
              >
                <Icon name="Clock" size={18} color={theme.colors.foregroundMuted} />
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={expanded ? "Chiudi la colonna della chat" : "Apri la colonna della chat"}
              accessibilityState={{ expanded }}
              onPress={toggleExpanded}
              style={({ pressed }) => actionButtonStyle(pressed)}
            >
              <Icon
                name={expanded ? "ChevronUp" : "ChevronDown"}
                size={18}
                color={theme.colors.foreground}
              />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Rimuovi la chat dalla lavagna"
              accessibilityHint="Rimuove solo questa colonna, senza eliminare la chat agente."
              accessibilityState={{ disabled: removeDisabled }}
              disabled={removeDisabled}
              onPress={() => {
                Keyboard.dismiss();
                onRemove(agentId);
              }}
              style={({ pressed }) => actionButtonStyle(pressed, removeDisabled)}
            >
              <Icon name="Trash2" size={18} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
        </View>
      </View>

      {expanded ? <>
        {showJumpToLatest ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Vai in fondo alla conversazione"
            onPress={jumpToLatest}
            style={({ pressed }) => ({
              minHeight: 40,
              paddingHorizontal: 12,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              borderBottomWidth: 1,
              borderBottomColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
              opacity: pressed ? 0.72 : 1,
            })}
          >
            <Icon name="ArrowDown" size={16} color={theme.colors.accent} />
            <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
              Vai in fondo
            </Text>
          </Pressable>
        ) : null}
        <FlatList
          ref={feedRef}
          style={{ flex: 1, minHeight: 0 }}
          data={visibleRows}
          keyExtractor={timelineKeyExtractor}
          renderItem={renderTimelineRow}
          initialNumToRender={8}
          maxToRenderPerBatch={6}
          windowSize={5}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={
            platform === "ios" ? "interactive" : platform === "web" ? "none" : "on-drag"
          }
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{
            padding: compact ? 9 : 12,
            gap: 7,
            flexGrow: 1,
          }}
          scrollEventThrottle={16}
          onScroll={onFeedScroll}
          onScrollBeginDrag={onFeedScrollBeginDrag}
          onLayout={(event) => {
            scrollMetrics.current.viewportHeight = event.nativeEvent.layout.height;
          }}
          ListHeaderComponent={
            <View style={{ gap: 8 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
                {showAllLoadedRows
                  ? `CRONOLOGIA CARICATA · ${visibleMessageCount} MESSAGGI`
                  : `ULTIMI ${Math.min(MAX_VISIBLE_MESSAGES, visibleMessageCount)} MESSAGGI · ATTIVITÀ RECENTI`}
              </Text>
              {!showAllLoadedRows && rows.length > previewRows.length ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setShowAllLoadedRows(true)}
                  style={{ minHeight: 40, justifyContent: "center", alignItems: "center", borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8 }}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
                    Mostra tutti gli elementi caricati ({rows.length})
                  </Text>
                </Pressable>
              ) : null}
              {showAllLoadedRows && rows.length > previewRows.length ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Torna alla vista compatta della cronologia"
                  onPress={() => setShowAllLoadedRows(false)}
                  style={{ minHeight: 40, justifyContent: "center", alignItems: "center" }}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
                    Mostra solo i messaggi e le attività recenti
                  </Text>
                </Pressable>
              ) : null}
              {olderAvailable ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={loadingOlder}
                  onPress={() => void loadOlderTimeline()}
                  style={({ pressed }) => ({
                    minHeight: 40,
                    paddingHorizontal: 10,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    borderRadius: 8,
                    opacity: loadingOlder ? 0.6 : pressed ? 0.72 : 1,
                  })}
                >
                  <Icon name="ArrowUp" size={15} color={theme.colors.accent} />
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
                    {loadingOlder ? "Caricamento…" : "Carica messaggi e attività precedenti"}
                  </Text>
                </Pressable>
              ) : null}
              {olderLoadError ? (
                <View style={{ gap: 5 }}>
                  <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{olderLoadError}</Text>
                  <Pressable accessibilityRole="button" onPress={() => void loadOlderTimeline()}>
                    <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>Riprova</Text>
                  </Pressable>
                </View>
              ) : null}
              {rows.length > 0 && loadError ? (
                <View style={{ gap: 5 }}>
                  <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{loadError}</Text>
                  <Pressable accessibilityRole="button" onPress={() => setTimelineRetry((current) => current + 1)}>
                    <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>Riprova caricamento</Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          }
          ListEmptyComponent={
            <View style={{ gap: 8 }}>
              <Text
                style={{
                  color: loadError ? theme.colors.statusDanger : theme.colors.foregroundMuted,
                  fontSize: 13,
                  lineHeight: 18,
                }}
              >
                {loadError ??
                  (loading
                    ? "Caricamento della conversazione…"
                    : agent?.status === "running"
                      ? "L’agente sta lavorando. Qui compariranno i suoi messaggi e le attività recenti."
                      : "La conversazione non contiene ancora messaggi o attività recenti.")}
              </Text>
              {loadError ? (
                <Pressable accessibilityRole="button" onPress={() => setTimelineRetry((current) => current + 1)}>
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>Riprova</Text>
                </Pressable>
              ) : null}
            </View>
          }
          onContentSizeChange={onFeedContentSizeChange}
        />

        <MessageComposer
          theme={theme}
          disabled={sendDisabled}
          sending={sending}
          error={sendError}
          isAgentRunning={agent?.status === "running"}
          onSend={sendMessage}
        />
      </> : null}
      <HeartbeatComposer
        open={heartbeatOpen}
        theme={theme}
        agentTitle={title}
        sending={sending}
        error={sendError}
        onOpenChange={setHeartbeatOpen}
        onSend={sendMessage}
      />
    </View>
  );
});

const TimelineMessage = memo(function TimelineMessage({
  row,
  theme,
  compact,
}: {
  row: BoardTimelineRow;
  theme: Theme;
  compact: boolean;
}) {
  const item = row.item;
  const isConversation = isConversationMessage(row);
  const label =
    item.type === "user_message"
      ? "Tu"
      : item.type === "assistant_message"
        ? "Agente"
        : item.type === "error"
          ? "Errore"
          : item.type === "tool_call"
            ? "Attività"
            : item.type === "todo"
              ? "Piano"
              : item.type === "notification"
                ? "Notifica"
                : item.type === "compaction"
                  ? "Contesto"
                  : item.type === "plugin"
                    ? item.kind
                    : "Attività";
  const content = useMemo(
    () =>
      item.type === "user_message" || item.type === "assistant_message"
        ? item.text
        : item.type === "error"
          ? item.message
          : timelineItemMarkdown(item),
    [item],
  );
  const background = item.type === "user_message" ? theme.colors.surface2 : theme.colors.surface0;
  const labelColor =
    item.type === "assistant_message" || !isConversation
      ? theme.colors.accent
      : item.type === "error"
        ? theme.colors.statusDanger
        : theme.colors.foreground;
  const time = formatTime(row.timestamp);

  return (
    <View
      style={{
        padding: compact ? 8 : 10,
        gap: 5,
        borderRadius: 8,
        backgroundColor: background,
        borderWidth: 1,
        borderColor: theme.colors.border,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: labelColor,
            fontSize: 12,
            fontWeight: "600",
          }}
        >
          {label}
          {row.phase === "streaming" ? " · in scrittura" : ""}
        </Text>
        {time ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{time}</Text> : null}
      </View>
      <CompactMessageText text={content} theme={theme} compact={compact} />
    </View>
  );
});

const MessageComposer = memo(function MessageComposer({
  theme,
  disabled,
  sending,
  error,
  isAgentRunning,
  onSend,
}: {
  theme: Theme;
  disabled: boolean;
  sending: boolean;
  error: string | null;
  isAgentRunning: boolean;
  onSend(message: string): Promise<boolean>;
}) {
  const [draft, setDraft] = useState("");
  const [focused, setFocused] = useState(false);
  const submit = useCallback(() => {
    const message = draft.trim();
    if (!message || disabled || sending) return;
    void onSend(message).then((sent) => {
      if (sent) setDraft("");
    });
  }, [disabled, draft, onSend, sending]);

  const onKeyDown = useCallback((event: unknown) => {
    const keyEvent = event as { key?: string; nativeEvent?: { key?: string }; preventDefault?(): void };
    const key = keyEvent.nativeEvent?.key ?? keyEvent.key;
    const modifier = (keyEvent as { ctrlKey?: boolean; metaKey?: boolean }).ctrlKey ||
      (keyEvent as { ctrlKey?: boolean; metaKey?: boolean }).metaKey;
    if (key === "Enter" && modifier) {
      keyEvent.preventDefault?.();
      submit();
    }
  }, [submit]);

  return (
    <View style={{ padding: 10, borderTopWidth: 1, borderTopColor: theme.colors.border, gap: 6 }}>
      {error ? (
        <Text selectable numberOfLines={3} style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
          {error.length > 320 ? error.slice(0, 320) + "…" : error}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 7 }}>
        <TextInput
          accessibilityLabel="Scrivi il prossimo messaggio per l'agente"
          value={draft}
          onChangeText={setDraft}
          placeholder="Scrivi un messaggio…"
          placeholderTextColor={theme.colors.foregroundMuted}
          multiline
          editable={!disabled && !sending}
          {...({ onKeyDown } as unknown as React.ComponentProps<typeof TextInput>)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          style={{
            flex: 1,
            minHeight: 44,
            maxHeight: 96,
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderWidth: 1,
            borderColor: focused ? theme.colors.accent : theme.colors.border,
            borderRadius: 8,
            backgroundColor: theme.colors.surface2,
            color: theme.colors.foreground,
            fontSize: 13,
            lineHeight: 18,
          }}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Invia il messaggio all'agente"
          disabled={disabled || sending || !draft.trim()}
          onPress={submit}
          style={({ pressed }) => ({
            minWidth: 52,
            minHeight: 44,
            paddingHorizontal: 10,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 5,
            borderRadius: 8,
            backgroundColor: theme.colors.accent,
            opacity: disabled || sending || !draft.trim() ? 0.55 : pressed ? 0.78 : 1,
          })}
        >
          <Icon name="Send" size={15} color={theme.colors.accentForeground} />
          <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>
            {sending ? "Invio" : "Invia"}
          </Text>
        </Pressable>
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
        {isAgentRunning
          ? "Il messaggio verrà messo in coda al turno in corso. Su web: Ctrl/Cmd+Invio per inviare."
          : "Su web: Ctrl/Cmd+Invio per inviare."}
      </Text>
    </View>
  );
});

const HeartbeatComposer = memo(function HeartbeatComposer({
  open,
  theme,
  agentTitle,
  sending,
  error,
  onOpenChange,
  onSend,
}: {
  open: boolean;
  theme: Theme;
  agentTitle: string;
  sending: boolean;
  error: string | null;
  onOpenChange(open: boolean): void;
  onSend(message: string): Promise<boolean>;
}) {
  const [cadence, setCadence] = useState("");
  const [task, setTask] = useState("");
  const [stopCondition, setStopCondition] = useState("");
  const [submitted, setSubmitted] = useState(false);
  useEffect(() => {
    if (!open) {
      setSubmitted(false);
      setCadence("");
      setTask("");
      setStopCondition("");
    }
  }, [open]);
  const submit = useCallback(async () => {
    const interval = cadence.trim();
    const work = task.trim();
    if (!interval || !work || sending) return;
    const stop = stopCondition.trim() || "the task is complete or I ask you to stop";
    const prompt = [
      `Create a Paseo heartbeat for yourself using your create_heartbeat tool (${agentTitle}).`,
      `Cadence: ${interval}.`,
      `At each run: ${work}`,
      `Stop and delete this heartbeat when: ${stop}.`,
      "Confirm whether it was created and summarize its cadence and stop condition. If the heartbeat tool is unavailable, say so instead of claiming it was set.",
    ].join("\n");
    if (await onSend(prompt)) setSubmitted(true);
  }, [agentTitle, cadence, onSend, sending, stopCondition, task]);
  const inputStyle = {
    minHeight: 44,
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface2,
    color: theme.colors.foreground,
    fontSize: 13,
  } as const;

  return (
    <Modal
      title="Richiedi heartbeat"
      icon={<Icon name="Clock" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={onOpenChange}
    >
      <Modal.Content
        style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}
        contentContainerStyle={{ padding: 16, gap: 10 }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }} numberOfLines={2}>
          {agentTitle}
        </Text>
        {submitted ? (
          <View
            accessibilityLiveRegion="polite"
            style={{ padding: 12, gap: 8, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
              Richiesta inviata
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 19 }}>
              L’invio non verifica che l’heartbeat sia stato creato. Controlla la risposta dell’agente nella conversazione.
            </Text>
          </View>
        ) : (
          <>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
              Questa azione invia una richiesta all’agente; la creazione non può essere verificata da Matrix.
            </Text>
            <TextInput
              accessibilityLabel="Frequenza heartbeat"
              value={cadence}
              onChangeText={setCadence}
              placeholder="Frequenza · es. ogni 15 minuti"
              placeholderTextColor={theme.colors.foregroundMuted}
              autoCorrect={false}
              autoFocus={open}
              style={inputStyle}
            />
            <TextInput
              accessibilityLabel="Attività heartbeat"
              value={task}
              onChangeText={setTask}
              placeholder="Cosa deve fare a ogni esecuzione?"
              placeholderTextColor={theme.colors.foregroundMuted}
              multiline
              style={[inputStyle, { minHeight: 76, textAlignVertical: "top" }]}
            />
            <TextInput
              accessibilityLabel="Condizione di arresto heartbeat"
              value={stopCondition}
              onChangeText={setStopCondition}
              placeholder="Quando deve fermarsi? (facoltativo)"
              placeholderTextColor={theme.colors.foregroundMuted}
              multiline
              style={[inputStyle, { minHeight: 60, textAlignVertical: "top" }]}
            />
            {error ? (
              <Text selectable numberOfLines={3} style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                {error.length > 320 ? error.slice(0, 320) + "…" : error}
              </Text>
            ) : null}
          </>
        )}
        <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={submitted ? "Chiudi" : "Annulla richiesta heartbeat"}
            disabled={sending}
            onPress={() => onOpenChange(false)}
            style={{ minHeight: 44, paddingHorizontal: 12, flexDirection: "row", alignItems: "center", gap: 5, justifyContent: "center" }}
          >
            <Icon name={submitted ? "Check" : "X"} size={15} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{submitted ? "Fine" : "Annulla"}</Text>
          </Pressable>
          {!submitted ? (
            <Pressable
            accessibilityRole="button"
            accessibilityLabel="Invia richiesta heartbeat"
            disabled={sending || !cadence.trim() || !task.trim()}
            onPress={() => void submit()}
            style={({ pressed }) => ({
              minHeight: 44,
              paddingHorizontal: 12,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              borderRadius: 8,
              backgroundColor: theme.colors.accent,
              opacity: sending || !cadence.trim() || !task.trim() ? 0.55 : pressed ? 0.78 : 1,
            })}
          >
            <Icon name="Send" size={15} color={theme.colors.accentForeground} />
            <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>
              {sending ? "Invio…" : "Invia richiesta"}
            </Text>
            </Pressable>
          ) : null}
        </View>
      </Modal.Content>
    </Modal>
  );
});

const MONO_FONT = Platform.select({ ios: "Menlo", android: "monospace", default: "ui-monospace, SFMono-Regular, Menlo, monospace" }) as string;

function openExternalLink(url: string) {
  if (!/^https?:\/\//i.test(url)) return;
  void Linking.openURL(url).catch(() => {});
}

const CompactMessageText = memo(function CompactMessageText({
  text,
  theme,
  compact,
}: {
  text: string;
  theme: Theme;
  compact: boolean;
}) {
  const [showFullText, setShowFullText] = useState(false);
  const normalized = text.trim();
  const isLong = normalized.length > 1200;
  const clipped = isLong && !showFullText ? normalized.slice(0, 1200).trimEnd() + "…" : normalized;
  const blocks: Array<{ kind: "text" | "code"; lines: string[] }> = [];
  let codeLines: string[] | null = null;
  for (const line of clipped.split(/\r?\n/)) {
    if (line.trimStart().startsWith("```")) {
      if (codeLines === null) codeLines = [];
      else {
        blocks.push({ kind: "code", lines: codeLines });
        codeLines = null;
      }
    } else if (codeLines !== null) codeLines.push(line);
    else blocks.push({ kind: "text", lines: [line] });
  }
  if (codeLines !== null) blocks.push({ kind: "code", lines: codeLines });
  const fontSize = compact ? 12 : 13;

  return (
    <View style={{ gap: 4 }}>
      {blocks.map((block, index) => {
        if (block.kind === "code") {
          return (
            <View key={`code-${index}`} style={{ padding: 6, borderRadius: 5, backgroundColor: theme.colors.surface2 }}>
              <Text selectable style={{ color: theme.colors.foreground, fontSize: 11, lineHeight: 16, fontFamily: MONO_FONT }}>
                {block.lines.join("\n")}
              </Text>
            </View>
          );
        }
        const source = block.lines[0];
        if (!source.trim()) return <View key={`space-${index}`} style={{ height: 2 }} />;
        const heading = source.match(/^#{1,4}\s+(.*)$/);
        const list = source.match(/^\s*(?:[-*+]\s+|\d+[.)]\s+)(.*)$/);
        const quote = source.match(/^\s*>\s?(.*)$/);
        const content = heading?.[1] ?? list?.[1] ?? quote?.[1] ?? source;
        return (
          <View key={`line-${index}`} style={{ flexDirection: "row", alignItems: "flex-start" }}>
            {list ? <Text style={{ color: theme.colors.accent, fontSize, lineHeight: 19 }}>• </Text> : null}
            {quote ? <Text style={{ color: theme.colors.accent, fontSize, lineHeight: 19 }}>› </Text> : null}
            <Text selectable style={{ flex: 1, color: quote ? theme.colors.foregroundMuted : theme.colors.foreground, fontSize, lineHeight: 19 }}>
              {inlineMessageParts(content, theme, Boolean(heading))}
            </Text>
          </View>
        );
      })}
      {isLong ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={showFullText ? "Riduci il messaggio" : "Mostra il messaggio completo"}
          accessibilityState={{ expanded: showFullText }}
          onPress={() => setShowFullText((current) => !current)}
          style={{ minHeight: 36, justifyContent: "center", alignSelf: "flex-start" }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
            {showFullText ? "Mostra meno" : "Mostra tutto"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
});

function inlineMessageParts(text: string, theme: Theme, heading: boolean) {
  // Support markdown links, inline code, bold, italic, and raw URLs.
  const tokenRe = /(\[[^\]]+\]\((https?:\/\/[^)\s]+)\)|\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*|https?:\/\/[^\s)]+)/g;
  const nodes: Array<string | { label: string; url?: string; bold?: boolean; code?: boolean; italic?: boolean }> = [];
  let lastIndex = 0;
  for (const match of text.matchAll(tokenRe)) {
    const index = match.index ?? 0;
    if (index > lastIndex) nodes.push(text.slice(lastIndex, index));
    const token = match[0];
    const mdLabel = match[1];
    const mdUrl = match[2];
    if (mdLabel && mdUrl) {
      nodes.push({ label: mdLabel.slice(1, mdLabel.indexOf("](")), url: mdUrl });
    } else if (/^https?:\/\//.test(token)) {
      const clean = token.replace(/[.,;:!?]+$/, "");
      const trailing = token.slice(clean.length);
      nodes.push({ label: clean, url: clean });
      if (trailing) nodes.push(trailing);
    } else if (token.startsWith("**")) {
      nodes.push({ label: token.slice(2, -2), bold: true });
    } else if (token.startsWith("`")) {
      nodes.push({ label: token.slice(1, -1), code: true });
    } else if (token.startsWith("*")) {
      nodes.push({ label: token.slice(1, -1), italic: true });
    } else {
      nodes.push(token);
    }
    lastIndex = index + token.length;
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  if (nodes.length === 0) nodes.push(text);

  return nodes.map((node, index) => {
    if (typeof node === "string") {
      if (!heading) return node;
      return <Text key={index} style={{ fontWeight: "700", color: theme.colors.foreground }}>{node}</Text>;
    }
    if (node.url) {
      return (
        <Text
          key={index}
          accessibilityRole="link"
          onPress={() => openExternalLink(node.url!)}
          style={{ color: theme.colors.accent, textDecorationLine: "underline" }}
        >
          {node.label}
        </Text>
      );
    }
    return (
      <Text
        key={index}
        style={{
          color: node.code ? theme.colors.accent : theme.colors.foreground,
          fontWeight: node.bold || heading ? "700" : "400",
          fontStyle: node.italic ? "italic" : "normal",
          fontFamily: node.code ? MONO_FONT : undefined,
        }}
      >
        {node.label}
      </Text>
    );
  });
}

function formatTime(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
