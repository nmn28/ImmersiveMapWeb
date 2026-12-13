// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

export { ImmersiveMapEndureController } from "./endure-controller.ts";
export type { EndureControllerRuntimeHost, StoredMvtRouteOverlay } from "./endure-controller.ts";
export { EndureWorldSubsystem } from "./endure-world-subsystem.ts";
export type { EndureWorldFrameInput } from "./endure-world-subsystem.ts";
export {
  clusterPoints,
  clusterPointsFlat,
  ENDURE_CLUSTER_OUTPUT_STRIDE,
  ENDURE_DEFAULT_CLUSTER_MAX_ZOOM,
  ENDURE_DEFAULT_CLUSTER_RADIUS_PX,
} from "./endure-cluster.ts";
export type { EndureClusterInputPoint, EndureClusterItem } from "./endure-cluster.ts";
export { computeRasterZoomOpacity, pointToSegmentDistance2d, tileUvToGeo } from "./endure-2d-projection.ts";
export { ENDURE_MAX_RASTER_LRU_TILES, EndureRasterOverlayRenderer } from "./endure-raster-overlay.ts";
export type { EndureVisibleTileTarget } from "./endure-raster-overlay.ts";
export {
  decodeMvtRouteTile,
  decodeMvtRouteTileSync,
  ENDURE_MAX_MVT_LRU_TILES,
  EndureMvtRouteOverlayRenderer,
  ensureLayerWasmReady,
  pickMvtRoutesFromFeatures,
  routeActivityColor,
} from "./endure-mvt-routes.ts";
export type { DecodedMvtRouteFeature } from "./endure-mvt-routes.ts";
export { EndureUserLocationRenderer } from "./endure-user-location.ts";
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
  EndureMvtRouteHit,
  EndureMvtRouteOverlayConfig,
  EndureOverlayVolume,
  EndureOverlayVolumeKind,
  EndurePickResult,
  EndureProceduralBuildingTileInput,
  EndureRasterOverlayConfig,
  EndureTextureSource,
  EndureUserLocation,
  EndureWeatherConfig,
  EndureWeatherSpecies,
} from "./endure-types.ts";
