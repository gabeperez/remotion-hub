import { Composition } from "remotion";
import { Legacy } from "./Legacy";

// re.motion's compatibility check (see upgrade.ts): not a real project.
export const RemotionRoot: React.FC = () => (
  <Composition id="Legacy" component={Legacy} durationInFrames={240} fps={30} width={1920} height={1080} />
);
