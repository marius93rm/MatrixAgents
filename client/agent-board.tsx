import { type ComponentRef, useCallback, useDeferredValue, useLayoutEffect, useRef, useState } from "react";
import {
  AccessibilityInfo,
  KeyboardAvoidingView,
  Pressable,
  ScrollView as NativeScrollView,
  Text,
  useWindowDimensions,
  View,
  type ListRenderItemInfo,
} from "react-native";
import {
  useAgent,
  useAgents,
  usePaseo,
  useProject,
  useProjects,
  useSettings,
  useWorkspace,
  useWorkspaces,
  type AgentRef,
  type PluginScreenProps,
  type ProjectRef,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { FlatList, Icon, Loading, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { AgentColumn } from "./agent-column";
import { agentBoardSettings } from "../shared/board-settings";
import { subscribeToColumnDrag, type BrowserPointerEvent } from "./web";
import { useReduceMotion } from "./motion";

type Theme = PluginScreenProps["theme"];

interface BoardColumnConfig {
  agentId: string;
  workspaceId: string;
  projectId: string;
  title?: string;
}

interface BoardDragSession {
  agentId: string;
  title: string;
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  startIndex: number;
  targetIndex: number;
  startScrollOffset: number;
  offsetX: number;
  columns: BoardColumnConfig[];
  moved: boolean;
}

interface DragVisualState {
  agentId: string;
  targetAgentId: string;
  offsetX: number;
}

type PickerStep = "project" | "workspace" | "agent";

export function AgentBoardScreen({ host, theme, layout, navigation }: PluginScreenProps) {
  const paseo = usePaseo();
  const settings = useSettings(agentBoardSettings);
  const toast = useToast();
  const reduceMotion = useReduceMotion();
  const { width: viewportWidth } = useWindowDimensions();
  const [pickerOpen, setPickerOpen] = useState(false);
  const addButtonRef = useRef<ComponentRef<typeof Pressable> | null>(null);
  const [removedColumns, setRemovedColumns] = useState<Array<{ column: BoardColumnConfig; index: number }>>([]);
  const [savingColumns, setSavingColumns] = useState(false);
  const [pointerDragActive, setPointerDragActive] = useState(false);
  const [dragVisual, setDragVisual] = useState<DragVisualState | null>(null);
  const savingColumnsRef = useRef(false);
  const boardScrollRef = useRef<NativeScrollView | null>(null);
  const boardViewportRef = useRef<View | null>(null);
  const boardScrollLeftRef = useRef(0);
  const boardScrollWidthRef = useRef(viewportWidth);
  const boardScrollOffsetRef = useRef(0);
  const boardScrollContentWidthRef = useRef(0);
  const columnsRef = useRef<BoardColumnConfig[]>([]);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const pendingColumnsRef = useRef<BoardColumnConfig[] | null>(null);
  const persistLoopRef = useRef<Promise<boolean> | null>(null);
  const saveColumnsRef = useRef<(columns: BoardColumnConfig[]) => Promise<boolean>>(async () => false);
  const dragSessionRef = useRef<BoardDragSession | null>(null);
  const columnActionsRef = useRef<{
    moveAgent(agentId: string, offset: -1 | 1, title?: string): Promise<void>;
    removeAgent(agentId: string): Promise<void>;
    renameAgent(agentId: string, title: string): Promise<boolean>;
  }>({
    moveAgent: async () => {},
    removeAgent: async () => {},
    renameAgent: async () => false,
  });
  const handleColumnMove = useCallback((agentId: string, offset: -1 | 1, title?: string) => {
    void columnActionsRef.current.moveAgent(agentId, offset, title);
  }, []);
  const handleColumnRemove = useCallback((agentId: string) => {
    void columnActionsRef.current.removeAgent(agentId);
  }, []);
  const handleColumnRename = useCallback((agentId: string, title: string) => {
    return columnActionsRef.current.renameAgent(agentId, title);
  }, []);
  const columnWidth = layout.compact
    ? Math.max(280, Math.min(390, viewportWidth - 24))
    : 390;
  const columns = settings.status === "ready" ? settings.values.columns : [];
  columnsRef.current = columns;

  const startColumnDrag = useCallback((agentId: string, pointerId: number, x: number, y: number, title: string) => {
    if (layout.platform !== "web" || savingColumnsRef.current) return;
    const sourceColumns = columnsRef.current;
    const startIndex = sourceColumns.findIndex((column) => column.agentId === agentId);
    if (startIndex < 0) return;

    dragSessionRef.current = {
      agentId,
      title,
      pointerId,
      startX: x,
      startY: y,
      lastX: x,
      startIndex,
      targetIndex: startIndex,
      startScrollOffset: boardScrollOffsetRef.current,
      offsetX: 0,
      columns: [...sourceColumns],
      moved: false,
    };
    boardViewportRef.current?.measureInWindow((left, _top, width) => {
      boardScrollLeftRef.current = left;
      boardScrollWidthRef.current = width;
    });
    setPointerDragActive(true);
    setDragVisual({ agentId, targetAgentId: agentId, offsetX: 0 });
  }, [layout.platform]);

  const isDraggingColumns = dragVisual !== null;

  useLayoutEffect(() => {
    if (!pointerDragActive || layout.platform !== "web") return;
    const pointerId = dragSessionRef.current?.pointerId;
    if (pointerId === undefined) return;

    const moveColumn = (source: BoardColumnConfig[], from: number, to: number) => {
      const next = [...source];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    };
    const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
    let pendingVisual: DragVisualState | null = null;
    let visualFrameHandle = 0;
    const queueVisual = (next: DragVisualState) => {
      pendingVisual = next;
      if (visualFrameHandle !== 0) return;
      visualFrameHandle = requestAnimationFrame(() => {
        visualFrameHandle = 0;
        if (!pendingVisual) return;
        setDragVisual(pendingVisual);
        pendingVisual = null;
      });
    };
    const cancelQueuedVisual = () => {
      if (visualFrameHandle !== 0) cancelAnimationFrame(visualFrameHandle);
      visualFrameHandle = 0;
      pendingVisual = null;
    };
    const updateTarget = (session: BoardDragSession, pointerX: number, scrollOffset: number) => {
      const targetIndex = clamp(
        session.startIndex + Math.round((pointerX - session.startX + scrollOffset - session.startScrollOffset) / (columnWidth + 12)),
        0,
        session.columns.length - 1,
      );
      const offsetX = pointerX - session.startX + scrollOffset - session.startScrollOffset;
      session.offsetX = offsetX;
      if (session.targetIndex !== targetIndex) session.targetIndex = targetIndex;
      queueVisual({
        agentId: session.agentId,
        targetAgentId: session.columns[targetIndex]?.agentId ?? session.agentId,
        offsetX,
      });
    };

    const onPointerMove = (event: BrowserPointerEvent) => {
      const session = dragSessionRef.current;
      if (!session || event.pointerId !== session.pointerId) return;
      const deltaX = event.clientX - session.startX;
      const deltaY = event.clientY - session.startY;
      if (!session.moved && Math.hypot(deltaX, deltaY) < 6) return;

      session.moved = true;
      session.lastX = event.clientX;
      updateTarget(session, event.clientX, boardScrollOffsetRef.current);
    };

    let previousFrame = 0;
    let frameHandle = 0;
    const scrollAtEdges = (timestamp: number) => {
      const session = dragSessionRef.current;
      if (!session) return;
      const elapsedMs = previousFrame === 0 ? 16 : Math.min(50, timestamp - previousFrame);
      previousFrame = timestamp;
      if (session.moved) {
        // Refresh viewport rect in case layout changed while dragging.
        boardViewportRef.current?.measureInWindow((left, _top, width) => {
          if (Number.isFinite(left) && width > 0) {
            boardScrollLeftRef.current = left;
            boardScrollWidthRef.current = width;
          }
        });
        const left = boardScrollLeftRef.current;
        const width = boardScrollWidthRef.current;
        const edgeSize = Math.min(columnWidth, Math.max(60, width / 3));
        const right = left + width;
        const currentOffset = boardScrollOffsetRef.current;
        let velocity = 0;
        if (session.lastX < left + edgeSize) {
          velocity = -720 * clamp((left + edgeSize - session.lastX) / edgeSize, 0, 1);
        } else if (session.lastX > right - edgeSize) {
          velocity = 720 * clamp((session.lastX - (right - edgeSize)) / edgeSize, 0, 1);
        }
        if (velocity !== 0 && !reduceMotion) {
          const maxOffset = Math.max(0, boardScrollContentWidthRef.current - width);
          const nextOffset = clamp(currentOffset + velocity * elapsedMs / 1000, 0, maxOffset);
          if (nextOffset !== currentOffset) {
            boardScrollOffsetRef.current = nextOffset;
            boardScrollRef.current?.scrollTo({ x: nextOffset, animated: false });
            updateTarget(session, session.lastX, nextOffset);
          }
        }
      }
      frameHandle = requestAnimationFrame(scrollAtEdges);
    };
    frameHandle = requestAnimationFrame(scrollAtEdges);

    const finishDrag = (event: BrowserPointerEvent) => {
      const session = dragSessionRef.current;
      if (!session || event.pointerId !== session.pointerId) return;
      dragSessionRef.current = null;
      cancelQueuedVisual();
      setPointerDragActive(false);
      if (session.moved && session.targetIndex !== session.startIndex) {
        const nextColumns = moveColumn(session.columns, session.startIndex, session.targetIndex);
        const reorderOffset = (session.targetIndex - session.startIndex) * (columnWidth + 12);
        setDragVisual({
          agentId: session.agentId,
          targetAgentId: session.agentId,
          offsetX: session.offsetX - reorderOffset,
        });
        void saveColumnsRef.current(nextColumns).then((saved) => {
          if (saved) {
            AccessibilityInfo.announceForAccessibility(
              `${session.title}, posizione ${session.targetIndex + 1} di ${nextColumns.length}.`,
            );
          }
        }).finally(() => setDragVisual(null));
      } else setDragVisual(null);
    };

    const cancelDrag = (event: BrowserPointerEvent) => {
      const session = dragSessionRef.current;
      if (!session || event.pointerId !== session.pointerId) return;
      dragSessionRef.current = null;
      cancelQueuedVisual();
      setPointerDragActive(false);
      setDragVisual(null);
    };
    const cancelWithEscape = () => {
      if (!dragSessionRef.current) return;
      dragSessionRef.current = null;
      cancelQueuedVisual();
      setPointerDragActive(false);
      setDragVisual(null);
      AccessibilityInfo.announceForAccessibility("Riordino annullato.");
    };

    const unsubscribeDrag = subscribeToColumnDrag(pointerId, {
      onMove: onPointerMove,
      onEnd: finishDrag,
      onCancel: cancelDrag,
      onEscape: cancelWithEscape,
    });
    return () => {
      cancelAnimationFrame(frameHandle);
      cancelQueuedVisual();
      unsubscribeDrag();
    };
  }, [columnWidth, layout.platform, pointerDragActive, reduceMotion, viewportWidth]);

  if (settings.status === "loading") return <Loading />;

  if (settings.status !== "ready") {
    return (
      <View
        style={{
          flex: 1,
          justifyContent: "center",
          alignItems: "center",
          padding: 24,
          gap: 12,
          backgroundColor: theme.colors.surface0,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 16 }}>
          Impossibile caricare le impostazioni della lavagna.
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, textAlign: "center" }}>
          {settings.error}
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => void settings.reload()}
          style={{
            minHeight: 44,
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderRadius: 8,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: theme.colors.accent,
          }}
        >
          <Text style={{ color: theme.colors.accentForeground }}>Riprova</Text>
        </Pressable>
      </View>
    );
  }

  const queueSaveColumns = useCallback((nextColumns: BoardColumnConfig[]) => {
    pendingColumnsRef.current = nextColumns;
    if (persistLoopRef.current) return persistLoopRef.current;

    const loop = (async () => {
      let ok = true;
      savingColumnsRef.current = true;
      setSavingColumns(true);
      try {
        while (pendingColumnsRef.current) {
          const target = pendingColumnsRef.current;
          pendingColumnsRef.current = null;
          const current = settingsRef.current;
          if (current.status !== "ready") {
            ok = false;
            break;
          }
          const saved = await current.save({ columns: target }, current.revision);
          if (saved) {
            // Refresh settings so the next queued save uses the new revision, and give React
            // one frame to publish the updated `settingsRef` before continuing the loop.
            await current.reload();
            if (pendingColumnsRef.current) {
              await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            }
          } else {
            ok = false;
            pendingColumnsRef.current = null;
            toast.error("La lavagna non è stata salvata. Ricarico le impostazioni.");
            await settingsRef.current.reload();
            break;
          }
        }
      } catch (error) {
        ok = false;
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        savingColumnsRef.current = false;
        setSavingColumns(false);
        persistLoopRef.current = null;
      }
      return ok;
    })();

    persistLoopRef.current = loop;
    return loop;
  }, [toast]);

  saveColumnsRef.current = queueSaveColumns;

  const handlePickerOpenChange = useCallback((open: boolean) => {
    setPickerOpen(open);
    if (!open && layout.platform === "web") {
      (addButtonRef.current as unknown as { focus?: () => void } | null)?.focus?.();
    }
  }, [layout.platform]);

  const addAgent = async (column: BoardColumnConfig) => {
    if (columns.some((current) => current.agentId === column.agentId)) {
      toast.show("Questa chat è già nella lavagna.");
      return false;
    }
    const saved = await queueSaveColumns([...columns, column]);
    if (saved) toast.show("Chat aggiunta alla lavagna.", { variant: "success" });
    return saved;
  };

  const removeAgent = async (agentId: string) => {
    const index = columns.findIndex((column) => column.agentId === agentId);
    if (index < 0) return;
    const column = columns[index];
    const saved = await queueSaveColumns(columns.filter((current) => current.agentId !== agentId));
    if (saved) {
      setRemovedColumns((current) => [{ column, index }, ...current].slice(0, 5));
      toast.show("Chat rimossa dalla lavagna.");
    }
  };

  const undoRemoveAgent = async () => {
    const lastRemoved = removedColumns[0];
    if (!lastRemoved) return;
    const nextColumns = [...columns];
    nextColumns.splice(Math.min(lastRemoved.index, nextColumns.length), 0, lastRemoved.column);
    if (await queueSaveColumns(nextColumns)) {
      setRemovedColumns((current) => current.slice(1));
      toast.show("Chat ripristinata nella lavagna.", { variant: "success" });
    }
  };

  const moveAgent = async (agentId: string, offset: -1 | 1, title?: string) => {
    const index = columns.findIndex((column) => column.agentId === agentId);
    const nextIndex = index + offset;
    if (index < 0 || nextIndex < 0 || nextIndex >= columns.length) return;
    const nextColumns = [...columns];
    [nextColumns[index], nextColumns[nextIndex]] = [nextColumns[nextIndex], nextColumns[index]];
    if (await queueSaveColumns(nextColumns)) {
      AccessibilityInfo.announceForAccessibility(
        `${title ?? nextColumns[nextIndex].title ?? "Chat agente"}, posizione ${nextIndex + 1} di ${nextColumns.length}.`,
      );
    }
  };

  const renameAgent = async (agentId: string, title: string) => {
    const nextTitle = title.trim();
    const nextColumns = columns.map((column) => {
      if (column.agentId !== agentId) return column;
      if (!nextTitle) {
        const { title: _title, ...withoutTitle } = column;
        return withoutTitle;
      }
      return { ...column, title: nextTitle };
    });
    return queueSaveColumns(nextColumns);
  };

  const visibleColumns = columns;

  columnActionsRef.current = { moveAgent, removeAgent, renameAgent };

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, minHeight: 0 }}
      enabled={layout.platform !== "web"}
      behavior={
        layout.platform === "ios"
          ? "padding"
          : layout.platform === "android"
            ? "height"
            : undefined
      }
    >
      <View ref={boardViewportRef} style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}>
        {removedColumns[0] ? (
          <View
            accessibilityLiveRegion="polite"
            style={{
              paddingHorizontal: layout.compact ? 16 : 24,
              paddingVertical: 8,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              borderBottomWidth: 1,
              borderBottomColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ flex: 1, color: theme.colors.foreground, fontSize: 13 }}>
              {removedColumns.length > 1
                ? `${removedColumns.length} chat rimosse dalla lavagna.`
                : "Chat rimossa dalla lavagna."}
            </Text>
            <Pressable
              accessibilityRole="button"
              disabled={savingColumns}
              onPress={() => void undoRemoveAgent()}
              style={{ minHeight: 44, paddingHorizontal: 10, justifyContent: "center", opacity: savingColumns ? 0.55 : 1 }}
            >
              <Text style={{ color: theme.colors.accent, fontWeight: "600" }}>
                {removedColumns.length > 1 ? "Annulla ultima" : "Annulla"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Chiudi avviso di rimozione"
              onPress={() => setRemovedColumns([])}
              style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
            >
              <Icon name="X" size={16} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
        ) : null}

        {columns.length > 0 ? (
          <ScrollView
            ref={boardScrollRef}
            horizontal
            style={{ flex: 1, minHeight: 0 }}
            keyboardShouldPersistTaps="handled"
            scrollEventThrottle={16}
            onScroll={(event: { nativeEvent: { contentOffset: { x: number } } }) => {
              boardScrollOffsetRef.current = event.nativeEvent.contentOffset.x;
            }}
            onContentSizeChange={(width: number) => {
              boardScrollContentWidthRef.current = width;
            }}
            contentContainerStyle={{
              flexGrow: 1,
              flexDirection: "row",
              alignItems: "stretch",
              padding: layout.compact ? 12 : 16,
              gap: 12,
            }}
            showsHorizontalScrollIndicator
          >
            <Pressable
              ref={addButtonRef}
              accessibilityRole="button"
              accessibilityLabel="Aggiungi una chat agente alla lavagna"
              disabled={settings.saving || savingColumns || isDraggingColumns}
              onPress={() => setPickerOpen(true)}
              style={({ pressed }) => ({
                width: 44,
                height: 44,
                flexShrink: 0,
                alignSelf: "flex-start",
                borderRadius: 22,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: theme.colors.accent,
                opacity: settings.saving || savingColumns || isDraggingColumns ? 0.6 : pressed ? 0.78 : 1,
              })}
            >
              <Icon name="Plus" size={20} color={theme.colors.accentForeground} />
            </Pressable>
            {visibleColumns.map((column, index) => (
              <AgentColumn
                key={column.agentId}
                agentId={column.agentId}
                workspaceId={column.workspaceId}
                customTitle={column.title}
                paseo={paseo}
                theme={theme}
                navigation={navigation}
                compact={layout.compact}
                platform={layout.platform}
                columnWidth={columnWidth}
                columnPosition={index + 1}
                columnCount={visibleColumns.length}
                reorderDisabled={settings.saving || savingColumns}
                removeDisabled={settings.saving || savingColumns}
                isDragging={dragVisual?.agentId === column.agentId}
                isDropTarget={dragVisual?.targetAgentId === column.agentId && dragVisual.agentId !== column.agentId}
                dragOffsetX={!reduceMotion && dragVisual?.agentId === column.agentId ? dragVisual.offsetX : 0}
                onDragStart={startColumnDrag}
                onRenameTitle={handleColumnRename}
                onMove={handleColumnMove}
                onRemove={handleColumnRemove}
              />
            ))}
          </ScrollView>
        ) : (
          <View
            style={{
              flex: 1,
              alignItems: "center",
              justifyContent: "center",
              padding: 24,
              gap: 12,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 18, fontWeight: "600" }}>
              La lavagna è vuota
            </Text>
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                maxWidth: 440,
                textAlign: "center",
                lineHeight: 21,
              }}
            >
              Aggiungi una chat agente scegliendo prima il progetto, poi il workspace e infine
              l’agente.
            </Text>
            <Pressable
              ref={addButtonRef}
              accessibilityRole="button"
              accessibilityLabel="Aggiungi una chat agente alla lavagna"
              disabled={settings.saving || savingColumns}
              onPress={() => setPickerOpen(true)}
              style={({ pressed }) => ({
                marginTop: 4,
                width: 44,
                height: 44,
                borderRadius: 22,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: theme.colors.accent,
                opacity: settings.saving || savingColumns ? 0.6 : pressed ? 0.78 : 1,
              })}
            >
              <Icon name="Plus" size={20} color={theme.colors.accentForeground} />
            </Pressable>
          </View>
        )}

        <AgentPickerDialog
          open={pickerOpen}
          hostId={host.id}
          theme={theme}
          pinnedAgentIds={columns.map((column) => column.agentId)}
          onOpenChange={handlePickerOpenChange}
          onChooseAgent={addAgent}
        />
      </View>
    </KeyboardAvoidingView>
  );
}

interface AgentPickerProps {
  open: boolean;
  hostId: string;
  theme: Theme;
  pinnedAgentIds: readonly string[];
  onOpenChange(open: boolean): void;
  onChooseAgent(column: BoardColumnConfig): Promise<boolean>;
}

type AgentPickerContentProps = Omit<AgentPickerProps, "open">;

function AgentPickerDialog({
  open,
  hostId,
  theme,
  pinnedAgentIds,
  onOpenChange,
  onChooseAgent,
}: AgentPickerProps) {
  return (
    <Modal title="Aggiungi una chat" open={open} onOpenChange={onOpenChange}>
      {open ? (
        <AgentPickerContent
          hostId={hostId}
          theme={theme}
          pinnedAgentIds={pinnedAgentIds}
          onOpenChange={onOpenChange}
          onChooseAgent={onChooseAgent}
        />
      ) : null}
    </Modal>
  );
}

function AgentPickerContent({
  hostId,
  theme,
  pinnedAgentIds,
  onOpenChange,
  onChooseAgent,
}: AgentPickerContentProps) {
  const [step, setStep] = useState<PickerStep>("project");
  const [projectRef, setProjectRef] = useState<ProjectRef | null>(null);
  const [workspaceRef, setWorkspaceRef] = useState<WorkspaceRef | null>(null);
  const [choosingAgentId, setChoosingAgentId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  // Keep typing responsive while filtering large project/workspace/agent lists.
  const deferredSearch = useDeferredValue(searchQuery);
  const normalizedSearch = deferredSearch.trim().toLocaleLowerCase();
  const projectId = projectRef?.id ?? null;
  const workspaceId = workspaceRef?.id ?? null;

  // Plugin client-state hooks read a synchronous snapshot; no artificial loading delay is needed.
  const projects = useProjects({
    hosts: [hostId],
    orderBy: "displayName",
    where: (project) =>
      !normalizedSearch ||
      project.displayName.toLocaleLowerCase().includes(normalizedSearch) ||
      project.rootPath.toLocaleLowerCase().includes(normalizedSearch),
  });
  const workspaces = useWorkspaces({
    hosts: [hostId],
    where: (workspace) =>
      projectId !== null &&
      workspace.project.id === projectId &&
      (!normalizedSearch ||
        (workspace.title ?? workspace.name).toLocaleLowerCase().includes(normalizedSearch) ||
        (workspace.branch ?? "").toLocaleLowerCase().includes(normalizedSearch) ||
        (workspace.directory ?? "").toLocaleLowerCase().includes(normalizedSearch)) &&
      !workspace.background &&
      workspace.archivingAt === null,
    orderBy: ["lastPromptAt", "desc"],
  });
  const agents = useAgents({
    hosts: [hostId],
    where: (agent) =>
      workspaceId !== null &&
      agent.workspace.id === workspaceId &&
      (!normalizedSearch ||
        (agent.title ?? "").toLocaleLowerCase().includes(normalizedSearch) ||
        agent.provider.toLocaleLowerCase().includes(normalizedSearch) ||
        (agent.model ?? "").toLocaleLowerCase().includes(normalizedSearch)) &&
      !agent.background,
    orderBy: ["lastActivityAt", "desc"],
  });

  const chooseAgent = async (agentId: string) => {
    if (!projectId || !workspaceId || choosingAgentId) return;
    setChoosingAgentId(agentId);
    const saved = await onChooseAgent({ agentId, workspaceId, projectId });
    setChoosingAgentId(null);
    if (saved) onOpenChange(false);
  };

  const stepTitle =
    step === "project" ? "1. Scegli un progetto" : step === "workspace" ? "2. Scegli un workspace" : "3. Scegli un agente";

  const listItems: Array<ProjectRef | WorkspaceRef | AgentRef> =
    step === "project" ? [...projects] : step === "workspace" ? [...workspaces] : [...agents];

  const renderPickerItem = ({ item }: ListRenderItemInfo<ProjectRef | WorkspaceRef | AgentRef>) => {
    if (item.kind === "project") {
      return (
        <ProjectOption
          projectRef={item}
          theme={theme}
          onSelect={(id, ref) => {
            setProjectRef(ref);
            setWorkspaceRef(null);
            setSearchQuery("");
            setStep("workspace");
          }}
        />
      );
    }
    if (item.kind === "workspace") {
      return (
        <WorkspaceOption
          workspaceRef={item}
          theme={theme}
          onSelect={(id, ref) => {
            setWorkspaceRef(ref);
            setSearchQuery("");
            setStep("agent");
          }}
        />
      );
    }
    return (
      <AgentOption
        agentRef={item}
        theme={theme}
        pinned={pinnedAgentIds.includes(item.id)}
        busy={choosingAgentId !== null}
        onSelect={chooseAgent}
      />
    );
  };

  return (
    <Modal.Content
      scrollable={false}
      style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: 16, gap: 12 }}
    >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            {step !== "project" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Torna al passaggio precedente"
                hitSlop={4}
                onPress={() => {
                  setSearchQuery("");
                  if (step === "agent") {
                    setWorkspaceRef(null);
                    setStep("workspace");
                  } else {
                    setProjectRef(null);
                    setWorkspaceRef(null);
                    setStep("project");
                  }
                }}
                style={{ minHeight: 44, justifyContent: "center" }}
              >
                <Text style={{ color: theme.colors.accent }}>Indietro</Text>
              </Pressable>
            ) : null}
            <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>
              {stepTitle}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Annulla"
            hitSlop={4}
            onPress={() => onOpenChange(false)}
            style={{ minHeight: 44, justifyContent: "center" }}
          >
            <Text style={{ color: theme.colors.foregroundMuted }}>Annulla</Text>
          </Pressable>
        </View>

        {projectRef || workspaceRef ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }} numberOfLines={2}>
            {projectRef ? <PickerProjectName projectRef={projectRef} /> : null}
            {projectRef && workspaceRef ? " / " : null}
            {workspaceRef ? <PickerWorkspaceName workspaceRef={workspaceRef} /> : null}
          </Text>
        ) : null}

        <TextInput
          key={step}
          accessibilityLabel={
            step === "project"
              ? "Cerca un progetto"
              : step === "workspace"
                ? "Cerca un workspace"
                : "Cerca un agente"
          }
          value={searchQuery}
          onChangeText={setSearchQuery}
          autoFocus
          placeholder={
            step === "project"
              ? "Cerca un progetto…"
              : step === "workspace"
                ? "Cerca un workspace…"
                : "Cerca un agente…"
          }
          placeholderTextColor={theme.colors.foregroundMuted}
          style={{
            minHeight: 44,
            paddingHorizontal: 12,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 8,
            backgroundColor: theme.colors.surface1,
            color: theme.colors.foreground,
            fontSize: 14,
          }}
        />

        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {`${listItems.length} risultati`}
        </Text>

        <FlatList
          key={step}
          style={{ flex: 1, minHeight: 0 }}
          data={listItems}
          keyExtractor={(item) => item.key}
          renderItem={renderPickerItem}
          keyboardShouldPersistTaps="handled"
          initialNumToRender={12}
          maxToRenderPerBatch={10}
          windowSize={7}
          contentContainerStyle={{ gap: 8, paddingBottom: 8 }}
          ListEmptyComponent={
            <PickerEmpty
              theme={theme}
              text={
                normalizedSearch
                  ? (step === "project"
                      ? "Nessun progetto corrisponde alla ricerca."
                      : step === "workspace"
                        ? "Nessun workspace corrisponde alla ricerca."
                        : "Nessuna chat agente corrisponde alla ricerca.")
                  : (step === "project"
                      ? "Non ci sono progetti registrati su questo host."
                      : step === "workspace"
                        ? "Questo progetto non ha workspace attivi da selezionare."
                        : "Questo workspace non contiene chat agente selezionabili.")
              }
            />
          }
        />

    </Modal.Content>
  );
}

function PickerProjectName({ projectRef }: { projectRef: ProjectRef }) {
  const project = useProject(projectRef);
  return <>{project?.displayName ?? ""}</>;
}

function PickerWorkspaceName({ workspaceRef }: { workspaceRef: WorkspaceRef }) {
  const workspace = useWorkspace(workspaceRef);
  return <>{workspace ? (workspace.title ?? workspace.name) : ""}</>;
}

function ProjectOption({
  projectRef,
  theme,
  onSelect,
}: {
  projectRef: ProjectRef;
  theme: Theme;
  onSelect(projectId: string, ref: ProjectRef): void;
}) {
  const project = useProject(projectRef);
  if (!project) return null;

  return (
    <PickerRow
      title={project.displayName}
      detail={project.rootPath}
      theme={theme}
      onPress={() => onSelect(project.ref.id, project.ref)}
    />
  );
}

function WorkspaceOption({
  workspaceRef,
  theme,
  onSelect,
}: {
  workspaceRef: WorkspaceRef;
  theme: Theme;
  onSelect(workspaceId: string, ref: WorkspaceRef): void;
}) {
  const workspace = useWorkspace(workspaceRef);
  if (!workspace) return null;

  const title = workspace.title ?? workspace.name;
  const detail = [
    workspace.branch,
    workspace.indicatorLabel,
    workspace.directory,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <PickerRow
      title={title}
      detail={detail}
      theme={theme}
      onPress={() => onSelect(workspace.id, workspace.ref)}
    />
  );
}

function AgentOption({
  agentRef,
  theme,
  pinned,
  busy,
  onSelect,
}: {
  agentRef: AgentRef;
  theme: Theme;
  pinned: boolean;
  busy: boolean;
  onSelect(agentId: string): void;
}) {
  const agent = useAgent(agentRef);
  if (!agent) return null;

  const status = pinned
    ? "Già nella lavagna"
    : agent.requiresAttention
      ? "Richiede attenzione"
      : agent.status === "running"
        ? "In esecuzione"
        : agent.status === "error"
          ? "Errore"
          : agent.status === "closed"
            ? "Chiuso"
            : "In attesa";
  const color =
    agent.status === "error"
      ? theme.colors.statusDanger
      : agent.requiresAttention
        ? theme.colors.statusWarning
        : agent.status === "running"
          ? theme.colors.accent
          : theme.colors.foregroundMuted;

  return (
    <PickerRow
      title={agent.title ?? "Chat agente"}
      detail={(agent.provider || "Agente") + " · " + status}
      detailColor={color}
      theme={theme}
      disabled={pinned || busy}
      onPress={() => onSelect(agent.id)}
    />
  );
}

function PickerRow({
  title,
  detail,
  detailColor,
  theme,
  disabled = false,
  onPress,
}: {
  title: string;
  detail: string;
  detailColor?: string;
  theme: Theme;
  disabled?: boolean;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={{
        padding: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
        gap: 5,
        opacity: disabled ? 0.55 : 1,
      }}
    >
      <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontWeight: "600" }}>
        {title}
      </Text>
      {detail ? (
        <Text
          numberOfLines={2}
          style={{ color: detailColor ?? theme.colors.foregroundMuted, fontSize: 12 }}
        >
          {detail}
        </Text>
      ) : null}
    </Pressable>
  );
}

function PickerEmpty({ theme, text }: { theme: Theme; text: string }) {
  return (
    <Text style={{ paddingVertical: 12, color: theme.colors.foregroundMuted, lineHeight: 20 }}>
      {text}
    </Text>
  );
}
