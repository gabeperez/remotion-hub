import { AbsoluteFill, Audio, Sequence, interpolate, staticFile } from "remotion";
import { Audio as MAudio } from "@remotion/media";

// Every kind of clip the timeline drag handles, plus ones it must refuse.
// scripts/studio-compat.mjs drags each and checks what lands in this file.
const FPS = 30;
const f = (s: number) => Math.round(s * FPS);
const vo = { trim: 1.5 };
const LOOP = [0, 4];

export const Legacy: React.FC = () => (
  <AbsoluteFill style={{ background: "#111" }}>
    <Sequence durationInFrames={f(2)}><Audio src={staticFile("test-track.wav")} trimBefore={f(vo.trim)} /></Sequence>
    <Sequence from={f(3)} durationInFrames={f(1.5)}><Audio src={staticFile("test-track.wav")} trimBefore={f(vo.trim + 2)} /></Sequence>
    <Audio src={staticFile("test-track.wav")} volume={(fr) => interpolate(fr, [0, 30], [0, 0.5], { extrapolateRight: "clamp" })} />
    <MAudio src={staticFile("test-track.wav")} from={f(1)} durationInFrames={f(3)} trimBefore={f(vo.trim)} />
    <MAudio name="Lit" src={staticFile("test-track.wav")} from={150} durationInFrames={60} />
    {LOOP.map((s) => (
      <Sequence key={s} from={f(s)} durationInFrames={f(1)}><Audio src={staticFile("test-track.wav")} /></Sequence>
    ))}
  </AbsoluteFill>
);
