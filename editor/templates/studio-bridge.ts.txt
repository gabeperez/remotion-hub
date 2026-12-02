// Studio-only: connects this Studio to the re.motion hub (~/code/remotion-hub)
// so Claude Code can see the live timeline, selection and playhead, and so a
// chat panel appears in the Studio. Does nothing while rendering.
//
// Called explicitly from index.ts: package.json marks only CSS as having side
// effects, so a bare `import "./studio-bridge"` would be tree-shaken away.
//
// Remotion Studio registers its WebMCP tools on `document.modelContext` when a
// browser provides one. Chrome doesn't yet, so we provide a tiny one that keeps
// the tools in a map, then load the hub's client, which relays them.
type Tool = {
  name: string;
  description?: string;
  title?: string;
  inputSchema?: unknown;
  execute: (...a: unknown[]) => unknown;
};
type Bridge = {
  tools: Map<string, Tool>;
  onChange: Set<() => void>;
  client?: boolean;
};

export const connectStudioBridge = () => {
  const w =
    typeof window === "undefined"
      ? null
      : (window as unknown as {
          remotion_isStudio?: boolean;
          __reBridge?: Bridge;
        });
  const doc =
    typeof document === "undefined"
      ? null
      : (document as unknown as { modelContext?: unknown });

  if (w?.remotion_isStudio && doc && !doc.modelContext && !w.__reBridge) {
    const bridge: Bridge = { tools: new Map(), onChange: new Set() };
    const changed = () => bridge.onChange.forEach((fn) => fn());
    w.__reBridge = bridge;
    doc.modelContext = {
      registerTool(tool: Tool, opts?: { signal?: AbortSignal }) {
        bridge.tools.set(tool.name, tool);
        changed();
        opts?.signal?.addEventListener("abort", () => {
          if (bridge.tools.get(tool.name) === tool)
            bridge.tools.delete(tool.name);
          changed();
        });
        return Promise.resolve();
      },
    };
    const s = document.createElement("script");
    // Opened through the hub (re.motion, or this Mac's Tailscale name on a
    // phone): load it from the same origin. A loopback Studio: the hub's port.
    s.src = /^(localhost|127\.0\.0\.1)$/.test(location.hostname)
      ? "http://127.0.0.1:4480/bridge/client.js"
      : `${location.origin}/bridge/client.js`;
    s.async = true;
    document.head.appendChild(s);
  }
};
