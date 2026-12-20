import { useEffect, useRef, useState } from "react";
import { validateAvatar } from "open-bot-avatar";
import { mountAvatar } from "open-bot-avatar/dom";

/**
 * Bot avatar via open-bot-avatar@0.5.2 (same version as the Threebot web).
 * Only validateAvatar's rebuilt output is ever mounted; anything else falls
 * back to a plain initial tile. Rendering is still/flat: the panel is a
 * narrow surface and list-size avatars should not animate (Vera V3).
 */
export function BotAvatar({
  name,
  color,
  avatarDefinition,
  size = 28,
}: {
  name: string;
  color?: string | null;
  avatarDefinition?: unknown;
  size?: number;
}) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    const host = hostRef.current;
    if (!host || avatarDefinition == null) return;
    const result = validateAvatar(avatarDefinition);
    if (!result.ok) {
      setFailed(true);
      return;
    }
    let mounted: { destroy: () => void } | null = null;
    try {
      mounted = mountAvatar(host, {
        definition: result.value,
        color: color || "#7c3aed",
        eyeColor: "#ffffff",
        state: "idle",
        mood: "neutral",
        material: "flat",
        still: true,
        reducedMotion: true,
        label: "",
      });
    } catch {
      setFailed(true);
    }
    return () => {
      try { mounted?.destroy(); } catch { /* ignore */ }
      host.textContent = "";
    };
  }, [avatarDefinition, color]);

  const initial = (name || "?").trim().charAt(0).toUpperCase() || "?";
  if (failed || avatarDefinition == null) {
    return (
      <span
        aria-hidden="true"
        className="tb-avatar-fallback"
        style={{ width: size, height: size, backgroundColor: color || "#7c3aed" }}
      >
        {initial}
      </span>
    );
  }
  return (
    <span
      ref={hostRef}
      aria-hidden="true"
      className="tb-avatar"
      style={{ width: size, height: size }}
    />
  );
}
