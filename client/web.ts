import { Platform } from "react-native";

export interface BrowserPointerEvent {
  pointerId: number;
  clientX: number;
  clientY: number;
}

interface BrowserKeyboardEvent {
  key: string;
  preventDefault?(): void;
}

interface BrowserEventTarget {
  addEventListener(type: "pointermove", listener: (event: BrowserPointerEvent) => void): void;
  addEventListener(type: "pointerup", listener: (event: BrowserPointerEvent) => void): void;
  addEventListener(type: "pointercancel", listener: (event: BrowserPointerEvent) => void): void;
  addEventListener(type: "keydown", listener: (event: BrowserKeyboardEvent) => void): void;
  removeEventListener(type: "pointermove", listener: (event: BrowserPointerEvent) => void): void;
  removeEventListener(type: "pointerup", listener: (event: BrowserPointerEvent) => void): void;
  removeEventListener(type: "pointercancel", listener: (event: BrowserPointerEvent) => void): void;
  removeEventListener(type: "keydown", listener: (event: BrowserKeyboardEvent) => void): void;
}

interface ScrollNode {
  addEventListener?(type: "wheel", listener: (event: { deltaY?: number }) => void, options?: { passive?: boolean }): void;
  removeEventListener?(type: "wheel", listener: (event: { deltaY?: number }) => void): void;
}

export function capturePointer(handle: unknown, pointerId: number): void {
  if (Platform.OS !== "web") return;
  const pointerHandle = handle as { setPointerCapture?(id: number): void } | null;
  pointerHandle?.setPointerCapture?.(pointerId);
}

export function subscribeToColumnDrag(
  pointerId: number,
  callbacks: {
    onMove(event: BrowserPointerEvent): void;
    onEnd(event: BrowserPointerEvent): void;
    onCancel(event: BrowserPointerEvent): void;
    onEscape(): void;
  },
): () => void {
  if (Platform.OS !== "web") return () => {};

  const eventTarget = globalThis as unknown as Partial<BrowserEventTarget>;
  if (!eventTarget.addEventListener || !eventTarget.removeEventListener) return () => {};

  const onMove = (event: BrowserPointerEvent) => {
    if (event.pointerId === pointerId) callbacks.onMove(event);
  };
  const onEnd = (event: BrowserPointerEvent) => {
    if (event.pointerId === pointerId) callbacks.onEnd(event);
  };
  const onCancel = (event: BrowserPointerEvent) => {
    if (event.pointerId === pointerId) callbacks.onCancel(event);
  };
  const onKeyDown = (event: BrowserKeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault?.();
    callbacks.onEscape();
  };

  eventTarget.addEventListener("pointermove", onMove);
  eventTarget.addEventListener("pointerup", onEnd);
  eventTarget.addEventListener("pointercancel", onCancel);
  eventTarget.addEventListener("keydown", onKeyDown);
  return () => {
    eventTarget.removeEventListener?.("pointermove", onMove);
    eventTarget.removeEventListener?.("pointerup", onEnd);
    eventTarget.removeEventListener?.("pointercancel", onCancel);
    eventTarget.removeEventListener?.("keydown", onKeyDown);
  };
}

export function subscribeToVerticalWheel(scrollNode: unknown, onWheel: () => void): () => void {
  if (Platform.OS !== "web") return () => {};
  const node = scrollNode as ScrollNode | null;
  if (!node?.addEventListener || !node.removeEventListener) return () => {};

  const handleWheel = (event: { deltaY?: number }) => {
    if ((event.deltaY ?? 0) !== 0) onWheel();
  };
  node.addEventListener("wheel", handleWheel, { passive: true });
  return () => node.removeEventListener?.("wheel", handleWheel);
}
