import { AbsoluteFill, Easing, Interactive, interpolate, useCurrentFrame, useVideoConfig } from "remotion";

// Starter scene. Every element is a named Interactive layer, so it can be
// selected, dragged, restyled and keyframed right on the canvas in Studio.
export const Main: React.FC<{ title: string; subtitle: string }> = ({ title, subtitle }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  return (
    <AbsoluteFill style={{ background: "#0c0d10", justifyContent: "center", alignItems: "center" }}>
      <Interactive.Div
        name="Title"
        style={{
          color: "#ffffff",
          fontFamily: "Inter, system-ui, sans-serif",
          fontWeight: 800,
          fontSize: 120,
          letterSpacing: -4,
          textAlign: "center",
          opacity: interpolate(frame, [0, 0.6 * fps], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" }),
          translate: interpolate(frame, [0, 0.8 * fps], ["0px 40px", "0px 0px"], {
            easing: Easing.bezier(0.16, 1, 0.3, 1),
            extrapolateLeft: "clamp",
            extrapolateRight: "clamp",
          }),
        }}
      >
        {title}
      </Interactive.Div>
      <Interactive.Div
        name="Subtitle"
        style={{
          color: "#8a92a3",
          fontFamily: "Inter, system-ui, sans-serif",
          fontWeight: 500,
          fontSize: 44,
          marginTop: 24,
          opacity: interpolate(frame, [0.4 * fps, 1 * fps], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" }),
        }}
      >
        {subtitle}
      </Interactive.Div>
    </AbsoluteFill>
  );
};
