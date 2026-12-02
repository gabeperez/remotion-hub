/**
 * CLI defaults for `npx remotion render` / `still` and the Studio render button.
 * All options: https://remotion.dev/docs/config
 */
import { Config } from "@remotion/cli/config";

// Master quality: frames as high-quality JPEG, H.264 at CRF 18.
Config.setVideoImageFormat("jpeg");
Config.setJpegQuality(92);
Config.setCodec("h264");
Config.setCrf(18);
Config.setPixelFormat("yuv420p");
Config.setOverwriteOutput(true);
