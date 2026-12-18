// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * Resolves model and landmark tile archive or addressed `{z}/{x}/{y}` template
 * URLs into worker config and stable query-stripped IndexedDB cache namespaces.
 */

import { ImmersiveMapTilesService } from "../../configuration/tiles-service.ts";
import type { TileAddresses } from "../../tile/loading/tile-address-client.ts";

/** Whether `url` is an addressed tile URL template containing `{z}`, `{x}`, and `{y}`. */
export function isAddressedTileURLTemplate(url: string): boolean {
  return url.includes("{z}") && url.includes("{x}") && url.includes("{y}");
}

/**
 * Normalizes a tile archive or template URL into a stable IndexedDB cache
 * namespace by stripping rotating query strings (e.g. CloudFront signed URL
 * `Policy`/`Signature`/`Key-Pair-Id` parameters) and URL fragments so cached
 * tiles and their ETags survive signature refreshes (`If-None-Match` -> `304`).
 */
export function cacheNamespaceForURL(url: string, base?: string): string {
  try {
    const parsed = base === undefined ? new URL(url) : new URL(url, base);
    parsed.search = "";
    parsed.hash = "";
    return parsed.href;
  } catch {
    return url.split(/[?#]/, 1)[0] ?? url;
  }
}

export interface ResolvedModelTileSourceConfig {
  readonly archiveURL: string;
  readonly tileAddresses: TileAddresses | undefined;
  readonly cacheNamespace: string;
}

/**
 * Resolves a model or landmark archive URL into worker config:
 * - The hosted sentinel (`ImmersiveMapTilesService.modelArchiveURL`) uses the
 *   hosted addressed tile template.
 * - Any URL template containing `{z}`, `{x}`, and `{y}` (e.g. signed CloudFront
 *   `.../v7/{z}/{x}/{y}.tile?Policy=...&Signature=...&Key-Pair-Id=...`) uses
 *   addressed mode directly, preserving query strings verbatim on every tile
 *   request while stripping query strings from the disk cache namespace.
 * - Any other URL (e.g. `.pmtiles`) uses PMTiles range-request mode.
 */
export function resolveModelTileSourceConfig(archiveURL: string, base: string): ResolvedModelTileSourceConfig {
  const resolvedArchiveURL = new URL(archiveURL, base).href;
  const cacheNamespace = cacheNamespaceForURL(resolvedArchiveURL);
  if (archiveURL === ImmersiveMapTilesService.modelArchiveURL) {
    return {
      archiveURL: resolvedArchiveURL,
      tileAddresses: { template: ImmersiveMapTilesService.modelTileURLTemplate, base, maximumZoom: Infinity },
      cacheNamespace,
    };
  }
  if (isAddressedTileURLTemplate(archiveURL)) {
    return {
      archiveURL: resolvedArchiveURL,
      // Keep the raw template so `{z}`, `{x}`, `{y}` are substituted before `new URL(...)` percent-encodes braces,
      // and so any signed query string survives substitution intact.
      tileAddresses: { template: archiveURL, base, maximumZoom: Infinity },
      cacheNamespace,
    };
  }
  return {
    archiveURL: resolvedArchiveURL,
    tileAddresses: undefined,
    cacheNamespace,
  };
}
