import { Composition, Folder } from "remotion";
import { Main } from "./Main";

export const RemotionRoot: React.FC = () => (
  <Folder name="__FOLDER__">
    <Composition
      id="Main"
      component={Main}
      durationInFrames={__FRAMES__}
      fps={__FPS__}
      width={__WIDTH__}
      height={__HEIGHT__}
      defaultProps={{ title: "__NAME__", subtitle: "Made in re.motion" }}
    />
  </Folder>
);
