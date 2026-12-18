// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

// The page on GitHub Pages: the globe, and the city's 3D models from the
// hosted model archive, named here whatever the style file holds. Nothing
// else: no panel, no samples.
//   npm run dev -w github-app-page

import { ImmersiveMap, ImmersiveMapSettings, ImmersiveMapTilesService, dayStyleFile } from "@artembobkin/immersive-map";

await ImmersiveMap.create({
  container: document.getElementById("map")!,
  settings: ImmersiveMapSettings.fromStyleFile(dayStyleFile)
    .modelArchive(ImmersiveMapTilesService.modelArchiveURL)
    // No corner zones on touch: a drag there moves the map like anywhere else.
    .cameraControlZones({ pitch: false, zoom: false }),
  // Moscow, from far enough to see the globe.
  camera: { center: [37.6175, 55.752], zoom: 3 },
});
