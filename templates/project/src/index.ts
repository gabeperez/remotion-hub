// Must stay first: routes Google Fonts through the re.motion cache.
import { fontCache } from "./font-cache";
import { registerRoot } from "remotion";
import { RemotionRoot } from "./Root";
import { connectStudioBridge } from "./studio-bridge";

connectStudioBridge();

registerRoot(RemotionRoot);

void fontCache;
