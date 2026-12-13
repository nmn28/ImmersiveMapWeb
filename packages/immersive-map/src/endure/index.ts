// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

export { ImmersiveMapEndureController } from "./endure-controller.ts";
export type { EndureControllerRuntimeHost } from "./endure-controller.ts";
export { EndureWorldSubsystem } from "./endure-world-subsystem.ts";
export type { EndureWorldFrameInput } from "./endure-world-subsystem.ts";
export {
  ENDURE_ENVIRONMENT_UNIFORM_BYTES,
  applyEndureEnvironmentToSettings,
  defaultEndureEnvironment,
  mergeEndureEnvironment,
  sunDirectionFromAngles,
  writeEndureEnvironmentUniform,
} from "./endure-uniform.ts";
export type { ResolvedEndureEnvironment } from "./endure-uniform.ts";
export { ENDURE_DEFAULT_CULL_DISTANCE_METERS } from "./endure-math.ts";
export type {
  EndureAvatarCutout,
  EndureBuildingPickSpan,
  EndureDrapedRoute,
  EndureDrapedRoutePoint,
  EndureEnvironmentConfig,
  EndureGroundWaterTileInput,
  EndureInstanceCategory,
  EndureInstanceInput,
  EndureInstancedAssetMesh,
  EndureLightningBolt,
  EndureOverlayVolume,
  EndureOverlayVolumeKind,
  EndurePickResult,
  EndureProceduralBuildingTileInput,
  EndureTextureSource,
  EndureWeatherConfig,
  EndureWeatherSpecies,
} from "./endure-types.ts";
