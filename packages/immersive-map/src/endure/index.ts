// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

export {
  ENDURE_BUILDING_VERTEX_FLOATS,
  ImmersiveMapEndureController,
  validateProceduralBuildingBuffer,
} from "./endure-controller.ts";
export type { EndureControllerRuntimeHost, StoredMvtRouteOverlay } from "./endure-controller.ts";
export { EndurePipelines } from "./endure-pipelines.ts";
export type { EndureBuiltPipelines } from "./endure-pipelines.ts";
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
  computeKitTileDrawCount,
  DEFAULT_KIT_MESH_BUDGET_BYTES,
  ENDURE_KIT_TILE_INSTANCE_FLOATS,
  ENDURE_KIT_TILE_INSTANCE_STRIDE,
  ENDURE_KIT_TILE_SLOT_BYTES,
  ENDURE_KIT_TILE_VERTEX_FLOATS,
  ENDURE_KIT_TILE_VERTEX_STRIDE,
  EndureKitTileRenderer,
  EndureKitTileState,
  KIT_FULL_DENSITY_ZOOM,
  KIT_MAX_DRAW_DISTANCE_METRES,
  KIT_MINIMUM_ZOOM,
  kitTileAabbWithinDistance,
  resolveKitTileSpanLiftsM,
} from "./endure-kit-tiles.ts";
export {
  ENDURE_ENVIRONMENT_UNIFORM_BYTES,
  applyEndureEnvironmentToSettings,
  defaultEndureEnvironment,
  mergeEndureEnvironment,
  sunDirectionFromAngles,
  writeEndureEnvironmentUniform,
} from "./endure-uniform.ts";
export type { ResolvedEndureEnvironment } from "./endure-uniform.ts";
export {
  buildEndureTreeSuppression,
  buildingSpansHitExpanded,
  computeBuildingSpanBounds,
  computeInstancedBatchBounds,
  computeVertexHorizontalRadiusXY,
  ENDURE_DEFAULT_CULL_DISTANCE_METERS,
  ENDURE_TREE_CHM_TILE_THRESHOLD,
  ENDURE_TREE_SUPPRESSION_MIN_ZOOM,
  ENDURE_TREE_SUPPRESSION_RADIUS_M,
  isEndureFoliageAssetId,
  isEndureTreeAssetId,
  isInstanceSuppressedByBuildingClearance,
  isLowGroundcoverAssetId,
  parseTilePropKey,
  partitionAndSortTileQuarters,
  propBuildingClearanceRadiusMeters,
  propDensityShare,
  propThinnedCount,
  reliefLiftWorldZ,
  TILE_PROP_FULL_DENSITY_ZOOM,
  TILE_PROP_FULL_DETAIL_ZOOM,
  TILE_PROP_GROUND_SCATTER_MIN_ZOOM,
  TILE_PROP_MAXIMUM_PER_TILE,
  TILE_PROP_MINIMUM_ZOOM,
  TILE_PROP_NEAR_DETAIL_ZOOM,
  TILE_PROP_QUARTER_LOD0_MAX_DISTANCE_M,
  tileAabbCenterXyDistance,
  tileAabbWithinXyDistance,
  tileAabbXyDistance,
  tileCenterGeo,
  tilePropDensityShare,
  tilePropDetailLevel,
  tilePropQuarter,
  tilePropQuarterDetailLevel,
  tilePropQuarterDrawnCount,
  treeInstancePriority,
  treePriorityHash,
} from "./endure-math.ts";
export type { BuildingSpanBounds, InstancedBatchBounds } from "./endure-math.ts";
export {
  ENDURE_RELIEF_UNIFORM_BYTES,
  EndureBuildingReliefLifts,
  EndurePropGroundCache,
  parseSlippyTileKey,
  resolveEndureDisplacement,
  resolveEndureGroundAtGeo,
  resolveEndureGroundRelief,
  sampleEndureGroundMetresAtGeo,
  tileFromGeo,
  tileSizeMetres,
} from "./endure-relief-lifts.ts";
export type { EndureBuildingTileLifts, ResolvedGeoGround } from "./endure-relief-lifts.ts";
export type {
  EndureAvatarCutout,
  EndureBuildingPickSpan,
  EndureDrapedRoute,
  EndureDrapedRoutePoint,
  EndureEnvironmentConfig,
  EndureGpuStats,
  EndureGroundContactErrorReport,
  EndureGroundContactSample,
  EndureGroundWaterTileInput,
  EndureInstanceCategory,
  EndureInstanceInput,
  EndureInstancedAssetMesh,
  EndureKitModuleMesh,
  EndureKitTileInstancesInput,
  EndureKitTileRange,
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
  ImmKitV2DirEntry,
  ImmKitV2Directory,
  ImmKitV2Header,
} from "./endure-types.ts";
