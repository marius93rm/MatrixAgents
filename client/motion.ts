import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";

/** Tracks the OS "reduce motion" preference on both web and native. */
export function useReduceMotion(): boolean {
  const [reduceMotion, setReduceMotion] = useState(false);

  useEffect(() => {
    let mounted = true;
    const initial = AccessibilityInfo.isReduceMotionEnabled?.();
    if (initial && typeof (initial as Promise<boolean>).then === "function") {
      void (initial as Promise<boolean>)
        .then((value) => {
          if (mounted) setReduceMotion(Boolean(value));
        })
        .catch(() => {});
    }
    const subscription = AccessibilityInfo.addEventListener?.(
      "reduceMotionChanged" as never,
      ((value: boolean) => setReduceMotion(Boolean(value))) as never,
    ) as { remove?: () => void } | undefined;
    return () => {
      mounted = false;
      subscription?.remove?.();
    };
  }, []);

  return reduceMotion;
}
