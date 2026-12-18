// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

// The look of the built-in style (the Protomaps basemap) as plain values,
// mirroring Swift's `ProtomapsBasemapTheme` field for field. Every field
// name is the Swift property's, which is also the JSON name the `map-style`
// crate reads and writes (serde camelCase), so a theme crosses to the Rust
// worker as it is. Colours are RGBA (`Rgba`) or RGB (`Rgb`) in 0...1, zoom
// curves are `{ zoom: value }`, and an absent Swift optional is `null`.
//
// The rules that read a theme (the layer logic, the route signs' matching,
// the cache fingerprint) live with the style in the `map-style` crate. This
// module holds the shape of the values and the few readings the settings
// need. The values themselves are a style file's (`mapStyle.theme`).

import type { Rgb, Rgba } from "../configuration/color.ts";
import { deepEqual, deepFreeze } from "../configuration/deep.ts";
import type { DeepMutable } from "../configuration/deep.ts";
import { colorCurveValue, zoomCurveValue } from "../configuration/zoom-curve.ts";
import type { ImmersiveMapZoomCurve, RgbaCurve, RgbCurve } from "../configuration/zoom-curve.ts";

// MARK: Labels

/** The two faces of the label font. */
export type LabelFontWeight = "bold" | "thin";

export interface LabelAppearance {
  readonly fillColor: RgbCurve;
  readonly strokeColor: RgbCurve;
  /** Halo width as a fraction of the em, so it tracks the text size. */
  readonly haloEm: number;
  /**
   * Em size in layout points (CSS pixels), not device pixels: the engine
   * multiplies by the display's pixels-per-point at render time, so a value
   * here reads at the same physical size on a 2x desktop display and a 3x
   * phone.
   */
  readonly sizePoints: number;
  readonly weight: LabelFontWeight;
  /** Whether the label is set in capitals. */
  readonly uppercased: boolean;
  /** How far the letters are grown past the font's outline, in layout points. */
  readonly emboldenPoints: number;
  /**
   * Extra room after every letter, in ems: the tracking of a name spaced
   * out over the land it names.
   */
  readonly letterSpacingEm: number;
  /**
   * The opacity of the label, fill and halo alike: 1 solid, less lets the
   * map show through a name laid over it.
   */
  readonly opacity: number;
  /**
   * How softly the halo ends: the share of its width over which it fades
   * out into the map, 0 a halo solid to its edge.
   */
  readonly haloSoftness: number;
}

/**
 * The colours of the POI icons' plates, one per category of place, RGB in
 * `0...1`: the icon stands white on the plate, and the POI's name is set in
 * the same colour. The categories are the built-in style's reading of the
 * basemap's POI kinds.
 */
export interface PoiCategoryColors {
  /** Restaurants and fast food. */
  readonly food: RgbCurve;
  /** Cafés and bakeries. */
  readonly coffee: RgbCurve;
  /** Bars, pubs and clubs. */
  readonly bar: RgbCurve;
  /** Shops and markets. */
  readonly shop: RgbCurve;
  /** Hotels and hostels. */
  readonly hotel: RgbCurve;
  /** Hospitals, pharmacies and clinics. */
  readonly health: RgbCurve;
  /** Schools, universities and libraries. */
  readonly education: RgbCurve;
  /** Museums, theatres and attractions. */
  readonly culture: RgbCurve;
  /** Parks, gardens and sports grounds. */
  readonly leisure: RgbCurve;
  /** Stations, stops, fuel and parking. */
  readonly transport: RgbCurve;
  /** Offices and public services. */
  readonly civic: RgbCurve;
  /** Places of worship. */
  readonly worship: RgbCurve;
}

export interface LabelStyles {
  readonly city: LabelAppearance;
  readonly town: LabelAppearance;
  /**
   * The districts of a city: its neighbourhoods and the larger quarters
   * they make up, and the places smaller than a town (a village, a hamlet,
   * a named square).
   */
  readonly district: LabelAppearance;
  /**
   * A country's name: the name of a land, not of a point, so in the day's file it
   * is set apart from the places in it, in spaced capitals above every
   * city's size.
   */
  readonly country: LabelAppearance;
  /**
   * A region's name (a state, a province, a land): under the country's, in
   * the same manner, above a city's.
   */
  readonly region: LabelAppearance;
  readonly poi: LabelAppearance;
  readonly water: LabelAppearance;
  readonly road: LabelAppearance;
  /**
   * The plates of the POI icons, one colour per category of place
   * (`PoiCategoryColors`). A POI of no category wears `poi`'s fill.
   */
  readonly poiCategories: PoiCategoryColors;
  /**
   * The fill of a house number: `poi`'s appearance otherwise, two points
   * smaller and thin, in this grey, so a number reads as a detail of the
   * street and not as a place.
   */
  readonly addressFillColor: RgbCurve;
}

/**
 * The zoom a POI category waits for, whatever the basemap ranks the POI
 * at. The categories not named here follow the basemap alone.
 */
export interface PoiCategoryZooms {
  /**
   * Universities, colleges and institutes: many, large and named at
   * length, so they would crowd out the landmarks at z13.
   */
  readonly campus: number;
  /** Shops, other than malls, department stores and markets. */
  readonly shop: number;
  /**
   * The street-level services: post and parcel offices, banks and cash
   * machines, pharmacies, clinics and doctors, schools and kindergartens,
   * offices of the state, embassies, police and fire stations, public
   * toilets, fuel and charging.
   */
  readonly service: number;
  /**
   * The pieces of transit: stops, platforms, metro entrances, taxi ranks,
   * parking and bike docks. The stations themselves follow the basemap.
   */
  readonly transitDetail: number;
}

/**
 * Zoom thresholds that decide whether a label class is drawn at all (as
 * opposed to `LabelStyles`, which only decides how a drawn label looks).
 *
 * The day's values are a density curve, not a filter: a city centre reads at
 * every zoom instead of drowning in names. A POI shows from the zoom the
 * basemap ranks it at (its `min_zoom`), so the landmarks, the parks and the
 * metro lead at z13 and z14, and the restaurants, cafés and shops come in
 * at z16 and z17. On top of that, the categories that help only someone
 * standing in the street (post offices, cash machines, clinics, schools,
 * stops and entrances, parking, named plots without a symbol) wait for the
 * street zooms, and so do the house numbers and the longest names.
 */
export interface LabelVisibility {
  /**
   * Whether a POI needs an icon to be labelled at all.
   *
   * A category the icon set does not recognize (an office, a company, a
   * monument, a named building) has nothing to draw but its name, and those
   * names are the bulk of a city centre's POIs: bare text over the
   * buildings, in the type size of a landmark, saying nothing about what the
   * place is. False draws their names alone, without an icon, from
   * `poiIconlessMinimumZoom` on. Set to `true` to leave them out altogether.
   */
  readonly poiRequiresIcon: boolean;
  /**
   * Minimum camera zoom from which icon-less POIs (offices, companies, and
   * other categories outside the set of recognized icons) are drawn. POIs
   * with an icon draw from the regular threshold, so overview zooms keep
   * only icon POIs while the dense scatter of text-only labels kicks in
   * deeper. Read only when `poiRequiresIcon` is `false`, since otherwise
   * icon-less POIs are not drawn at any zoom.
   */
  readonly poiIconlessMinimumZoom: number;
  /**
   * Minimum camera zoom from which any POI label (icon or icon-less) is
   * drawn, applied on top of the rank-derived thresholds. 0 keeps
   * the rank behavior. A value above the camera's maximum zoom hides
   * POIs entirely (useful for clean cinematic footage).
   */
  readonly poiMinimumZoom: number;
  /**
   * Whether a POI waits for the zoom the basemap ranks it at, its
   * `min_zoom`. Off, every POI a tile ships competes from the tile's own
   * zoom, and only the collisions thin them out.
   */
  readonly poiFollowsSourceMinimumZoom: boolean;
  /** The zooms whole POI categories wait for. */
  readonly poiCategoryMinimumZoom: PoiCategoryZooms;
  /**
   * A POI whose name runs past `poiLongNameCharacterCount` characters waits
   * for this zoom: a name that wraps to three lines is a block of text, not
   * a label, until the map has room for it.
   */
  readonly poiLongNameMinimumZoom: number;
  readonly poiLongNameCharacterCount: number;
  /** Minimum camera zoom of the house numbers. */
  readonly addressMinimumZoom: number;
  /**
   * The camera zoom a country's name goes away at: shown below it, hidden
   * from it on. The basemap ships the names of the countries into the
   * street zooms, where a name that stands for the whole land reads as one
   * more town among the towns. The day's file keeps it to the views that hold
   * a country, up to zoom 7.
   */
  readonly countryMaximumZoom: number;
  /**
   * The camera zoom a region's name goes away at, as `countryMaximumZoom`:
   * a state or a province is read a couple of zooms deeper than its
   * country.
   */
  readonly regionMaximumZoom: number;
  /**
   * Whether the local detail, the icon-less POIs (a memorial, an office, a
   * ticket window) and the house numbers, shows only near the camera: in
   * the three by three tiles around the look-at tile, and there within
   * `LabelBaseSettings.localDetailMaximumDistanceMeters` of the camera. They
   * are what one reads standing next to them, and on a tilted map the
   * street beyond would fill with small text saying nothing at that
   * distance. Off, they show wherever their zoom lets them. Baked into the
   * prepared tiles, so a change re-parses them.
   */
  readonly localDetailInLookAtTileOnly: boolean;
}

// MARK: Roads

/**
 * The road classes the style draws, the tiers it folds the Protomaps
 * `roads` layer's `kind` and `kind_detail` into: a `highway` is a motorway,
 * a `major_road` is a trunk, primary, secondary or tertiary by its detail, a
 * `minor_road` is minor or service, a `path` is a path. `other` stands for
 * every road the style draws without naming its class.
 */
export type RoadClass = "motorway" | "trunk" | "primary" | "secondary" | "tertiary" | "minor" | "service" | "path" | "other";

/** Every road class, in the order declared. */
export const roadClasses: readonly RoadClass[] = Object.freeze([
  "motorway",
  "trunk",
  "primary",
  "secondary",
  "tertiary",
  "minor",
  "service",
  "path",
  "other",
]);

/**
 * One colour per road class, plus the rail and the paint on the asphalt.
 * The automobile roads of the files wear the tones of the overview's network
 * (`OverviewRoadStyles`) under a veil up to zoom 7 and their asphalt,
 * opaque, from it. An opaque road is shaded once a pixel, so a veil belongs
 * below zoom 8, where the roads are few.
 */
export interface RoadLayerStyles {
  readonly motorway: RgbaCurve;
  readonly trunk: RgbaCurve;
  readonly primary: RgbaCurve;
  readonly secondary: RgbaCurve;
  readonly tertiary: RgbaCurve;
  readonly minor: RgbaCurve;
  readonly service: RgbaCurve;
  readonly path: RgbaCurve;
  readonly rail: RgbaCurve;
  /**
   * The paint on the asphalt: the arrows of a one-way street. Fully opaque,
   * since two overlapping quads of a translucent colour composite twice and
   * stamp a denser patch.
   */
  readonly marking: RgbaCurve;
}

/**
 * One value per road class (`RoadClass`), `other` standing for every road
 * the style draws without naming its class.
 */
export interface RoadClassValues<Value> {
  readonly motorway: Value;
  readonly trunk: Value;
  readonly primary: Value;
  readonly secondary: Value;
  readonly tertiary: Value;
  readonly minor: Value;
  readonly service: Value;
  readonly path: Value;
  readonly other: Value;
}

/** The value of a road class. */
export function roadClassValue<Value>(values: RoadClassValues<Value>, roadClass: RoadClass): Value {
  return values[roadClass];
}

/**
 * How wide the roads of the street era draw and from where, as opposed to
 * `RoadLayerStyles`, which is only their colours.
 */
export interface RoadMetrics {
  /**
   * The width of a class as a symbol, in points: what it draws at on screen
   * from `symbolZoom` up to `worldLockZoom`.
   */
  readonly symbolWidthPoints: RoadClassValues<number>;
  /**
   * The width of a class over a country view, in points: what it draws at
   * up to `overviewZoom`. Between `overviewZoom` and `symbolZoom` the width
   * grows from this to `symbolWidthPoints` by the same ratio per zoom level,
   * continuous in camera zoom, so a road never steps in width, neither with
   * the camera nor when the engine swaps the tile level serving it.
   */
  readonly overviewWidthPoints: RoadClassValues<number>;
  /** The camera zoom up to which a road is its overview stroke. */
  readonly overviewZoom: number;
  /** The camera zoom from which a road is its full symbol. */
  readonly symbolZoom: number;
  /**
   * The opacity of the overview stroke. It grows to one along with the
   * width, by `symbolZoom`. One in the day's file: a road is opaque at every zoom,
   * which is what lets the engine shade each of its pixels once, with no
   * blending. Below one the stroke is a veil that lets the ground colours
   * stay the picture over a country view, and the roads blend until
   * `symbolZoom`.
   */
  readonly overviewOpacity: number;
  /**
   * The camera zoom from which a road's width is fixed on the ground
   * instead of on screen. Up to it a road is a symbol of
   * `symbolWidthPoints`. Past it the road keeps the ground width the symbol
   * had at this zoom, so it doubles on screen with every zoom level, like
   * the blocks and the buildings around it, and never thins into a hairline
   * at street level. The handover is continuous in camera zoom. Zero keeps
   * every road a symbol at every zoom.
   */
  readonly worldLockZoom: number;
  /**
   * Whether the automobile roads wear a casing: an outline a point wide on
   * each side of a road's symbol that eases in at street zoom, and the kerb
   * of a measured junction surface. Off in the day's file: the roads read as one
   * sheet of asphalt against the ground, and an outline around every street
   * turns the sheet back into separate ribbons.
   */
  readonly drawsCasing: boolean;
  /**
   * The tile zoom a class first draws at. The style draws what the tiles
   * carry from this zoom on. The day's file has 0 for every class, so a road
   * shows from the first tile the Protomaps basemap ships it in (motorways
   * from z4, trunks from z6, primaries from z7, secondaries from z10, the
   * minor network from z12).
   */
  readonly minimumTileZoom: RoadClassValues<number>;
}

// MARK: The globe's overview

/**
 * The biomes of the globe's overview: the colour of each of the fourteen
 * biomes of RESOLVE Ecoregions 2017 the engine lays into the tiles of the
 * overview zooms, the tones the tiles' own land cover draws over them in,
 * and the zooms of both. A biome is a region of one climate and vegetation,
 * so the palette is a physical atlas's: the forests in the greens, deepest
 * in the tropics and bluest in the taiga, the grasslands and the savannas in
 * the pale yellow-greens, the deserts alone in the sand, the tundra in a
 * grey-green a step off the ice. Everything that grows is a green, so a
 * cream on the map is dry ground and nothing else. Every value is baked into
 * the prepared tiles, so a change re-parses them.
 */
export interface BiomeStyles {
  /** `tropical_moist_forest`: the Amazon, the Congo, Southeast Asia. */
  readonly tropicalMoistForest: RgbaCurve;
  /** `tropical_dry_forest`: the deciduous forests of India, Mexico, the Chaco. */
  readonly tropicalDryForest: RgbaCurve;
  /** `tropical_conifer_forest`: the pine forests of Mexico and the Caribbean. */
  readonly tropicalConiferForest: RgbaCurve;
  /** `temperate_broadleaf_forest`: Europe, the eastern United States, East Asia. */
  readonly temperateBroadleafForest: RgbaCurve;
  /** `temperate_conifer_forest`: the Rockies, the Cascades, the Alps, Siberia's south. */
  readonly temperateConiferForest: RgbaCurve;
  /** `boreal_forest`: the taiga of Canada, Scandinavia and Siberia. */
  readonly borealForest: RgbaCurve;
  /** `tropical_grassland`: the savannas of Africa, the Cerrado, northern Australia. */
  readonly tropicalGrassland: RgbaCurve;
  /** `temperate_grassland`: the prairies, the pampas, the steppes. */
  readonly temperateGrassland: RgbaCurve;
  /** `flooded_grassland`: the Pantanal, the Sudd, the Okavango. */
  readonly floodedGrassland: RgbaCurve;
  /** `montane_grassland`: the Tibetan plateau, the Andean puna, the Ethiopian highlands. */
  readonly montaneGrassland: RgbaCurve;
  /** `tundra`: the Arctic coasts, the Antarctic shore, the high north. */
  readonly tundra: RgbaCurve;
  /** `mediterranean_scrub`: the Mediterranean, California, the Cape, southwest Australia. */
  readonly mediterraneanScrub: RgbaCurve;
  /** `desert`: the Sahara, Arabia, Central Asia, the Australian outback. */
  readonly desert: RgbaCurve;
  /** `mangrove`: the tropical tidal forests. */
  readonly mangrove: RgbaCurve;
  /**
   * The forests of the tiles' own land cover and land use drawn over the
   * biomes, from `coverMinimumTileZoom`: a step darker than the forest
   * biomes, so a wood reads on them.
   */
  readonly forestCover: RgbaCurve;
  /**
   * The fields drawn over the biomes: the hue of the temperate forest biomes
   * they mostly lie on, a shade lighter (the same hue and chroma, the
   * lightness up by a twentieth), so a plain reads as open land on a wooded
   * biome and the greens layer in one tone, the biome, the fields on it, the
   * woods on both. Not a wheat, which stood in one row with the deserts and
   * made France read as the Sahara, and not a yellower green, which cut the
   * fields out of the map instead of laying them on it.
   */
  readonly farmlandCover: RgbaCurve;
  /**
   * The bare ground (the basemap's `barren`, the sand and the rock of the
   * land use) drawn over the biomes: the sand.
   */
  readonly barrenCover: RgbaCurve;
  /**
   * The deepest tile zoom the biomes draw at, 7 in the day's file, the last zoom
   * the basemap ships its land cover for. Through it the biomes paint the
   * land in place of the tiles' own land cover and land use, which draw over
   * them from `coverMinimumTileZoom`, and the biomes fade out with the land
   * cover over camera zoom 7 to 8, where the street map's land tone and land
   * use take over. The overview archive goes to tile zoom 7, so a deeper
   * zoom draws no biomes. A lower zoom hands the land to the source's land
   * cover earlier, and a negative zoom never draws the biomes.
   */
  readonly maximumTileZoom: number;
  /**
   * The tile zoom from which the tiles' own forests, fields, bare ground,
   * wetlands and ice draw over the biomes, in the cover tones above, 2 in the
   * day's file. Under it the globe is the biomes alone, with the ice and the
   * cities: a region of one climate in one tone. From it the cover gives the
   * ground its structure, the fields against the woods, and the holes
   * between the land cover's raster-derived blobs show the biome instead of
   * bare land.
   */
  readonly coverMinimumTileZoom: number;
  /**
   * How many camera zooms the cover takes to come in over the biomes from
   * `coverMinimumTileZoom`, 1 in the day's file: the forests, the fields and the
   * bare ground of the first cover tiles fade in with the camera over that
   * span rather than appearing whole at the zoom, a fixed fade by the
   * camera's zoom, not an animation. Zero shows them whole from the zoom. A
   * span longer than one zoom fades the tiles of the next zooms too, while
   * the camera is within it.
   */
  readonly coverFadeInZooms: number;
}

/** The colour fields of the biomes, in the order declared. */
export const biomeColorKeys = Object.freeze([
  "tropicalMoistForest",
  "tropicalDryForest",
  "tropicalConiferForest",
  "temperateBroadleafForest",
  "temperateConiferForest",
  "borealForest",
  "tropicalGrassland",
  "temperateGrassland",
  "floodedGrassland",
  "montaneGrassland",
  "tundra",
  "mediterraneanScrub",
  "desert",
  "mangrove",
  "forestCover",
  "farmlandCover",
  "barrenCover",
] as const);

/**
 * The road network of the globe's overview: the Natural Earth 1:10m roads
 * the engine lays into the tiles of the overview zooms (layer `road`) in
 * place of the basemap's own roads, which at those zooms are the motorways
 * alone, a few pieces in most of the world, since the trunks arrive at tile
 * zoom 6. The network is one continuous line per road, ranked 3
 * (continental) to 7 (regional), and draws through `maximumTileZoom`, where
 * the basemap's trunks take over. The roads of the map's own tiles are
 * hidden through that zoom. The colours are read by the frame, every other
 * value is baked into the prepared tiles, so a change of it re-parses them.
 */
export interface OverviewRoadStyles {
  /** The main roads, rank up to `majorMaximumRank`: the yellow of an atlas's highways over the painted land. */
  readonly major: RgbaCurve;
  /** The rest of the network, thinner and paler. */
  readonly minor: RgbaCurve;
  readonly majorWidthPoints: number;
  readonly minorWidthPoints: number;
  /** The last rank that draws as a main road, 4 in the day's file: the continental routes and the first regional ones. */
  readonly majorMaximumRank: number;
  /**
   * The last tile zoom the network draws at, 5 in the day's file, the zoom before
   * the basemap ships its trunks. The archive carries the roads through
   * tile zoom 5, so a higher value shows nothing more.
   */
  readonly maximumTileZoom: number;
}

// MARK: Trees

/**
 * The trees a fill grows: the engine's tree model stood on a lattice over
 * the fill, at `spacingMetres`, each tree of its own height.
 */
export interface TreeFillStyle {
  /**
   * The distance between neighbouring trees in metres, the lattice's cell:
   * 9 for a wood whose crowns touch, 20 and more for the scattered trees of
   * a park.
   */
  readonly spacingMetres: number;
  /** The height of the shortest tree in metres: every tree takes its own height between the two. */
  readonly minimumHeightMetres: number;
  /** The height of the tallest tree in metres. */
  readonly maximumHeightMetres: number;
  /**
   * How far from a road's edge a tree keeps, in metres, beyond the road's
   * own width as the style draws it: the verge no trunk stands on, whatever
   * the fill says. Every road of the ground counts, a park's paths among
   * them, not the tunnels and the bridges. 3 in the day's file.
   */
  readonly roadClearanceMetres: number;
}

/**
 * A tree that stands at a point the data maps it at (OpenStreetMap's
 * `natural=tree`): one tree of the engine's model there, sized and turned
 * by a hash of its place, among the trees the fills grow (`TreeFillStyle`).
 * The scattered trees keep off its crown, so a mapped tree in a park is
 * never doubled.
 */
export interface TreePointStyle {
  /**
   * The height of the shortest mapped tree in metres: each takes its own
   * between the two, since the data states none.
   */
  readonly minimumHeightMetres: number;
  /** The height of the tallest mapped tree in metres. */
  readonly maximumHeightMetres: number;
  /** How far from a mapped tree no scattered tree stands, in metres: about its crown's radius. */
  readonly crownClearanceMetres: number;
}

/**
 * The colours of the trees that stand on the woods and the parks
 * (`TreeFillStyle`, `TreeSettings`). The tree model carries no colour of its
 * own, only which part a point belongs to and how deep in the crown it
 * lies, and the frame colours it from here: the crown runs from
 * `crownShadeColor` at its underside to `crownColor` at its top, the trunk
 * is `trunkColor`, each tree a shade lighter or darker than the next. Drawn
 * at frame time, never baked into the prepared tiles, so a change needs no
 * re-parse. RGB in 0...1.
 */
export interface ImmersiveMapTreePalette {
  /** The crown's top, in the light. */
  readonly crownColor: RgbCurve;
  /** The crown's underside, in its own shade. */
  readonly crownShadeColor: RgbCurve;
  readonly trunkColor: RgbCurve;
}

/**
 * The kinds of tree the engine has a model of, in the order the shared core
 * numbers them. Which a tile stands follows the land it is in, on the basis
 * of a table the engine ships, and is no setting.
 */
export const treeKinds = Object.freeze(["broadleaf", "palm", "conifer", "umbrellaPine", "acacia"] as const);
export type TreeKind = (typeof treeKinds)[number];

/**
 * The trees the street zooms' greenery grows (`TreeFillStyle`): the
 * engine's tree models stood over the fills, each kind at its own spacing
 * and height, null for a kind that grows none. When they draw is the
 * settings' (`TreeSettings`). Baked into the prepared tiles, so a change
 * re-parses them.
 */
export interface TreeStyles {
  /** The trees of a wood or a forest (`landuse` forest and wood): a close stand, the crowns touching. */
  readonly wood: TreeFillStyle | null;
  /** The trees of the parks, the gardens, the cemeteries and the reserves: scattered, with lawn between them. */
  readonly park: TreeFillStyle | null;
  /**
   * The trees the data maps one by one, at their points (the basemap's
   * `pois` of kind `tree`, OpenStreetMap's `natural=tree`): the street
   * trees, the trees of a square. Null plants none.
   */
  readonly mapped: TreePointStyle | null;
  /** The colours of the broadleaf trees, the ones of the temperate lands (`ImmersiveMapTreePalette`). Every palette is drawn at frame time: a change needs no re-parse. */
  readonly palette: ImmersiveMapTreePalette;
  /** The colours of the palms, the trees of the tropics and the deserts. */
  readonly palmPalette: ImmersiveMapTreePalette;
  /** The colours of the conifers, the trees of the north and the mountains. */
  readonly coniferPalette: ImmersiveMapTreePalette;
  /** The colours of the umbrella pines, the trees of the Mediterranean. */
  readonly umbrellaPinePalette: ImmersiveMapTreePalette;
  /** The colours of the acacias, the trees of the savannas. */
  readonly acaciaPalette: ImmersiveMapTreePalette;
}

// MARK: Layers and features

export interface LayerStyles {
  readonly land: RgbaCurve;
  readonly water: RgbaCurve;
  readonly wood: RgbaCurve;
  readonly grass: RgbaCurve;
  readonly farmland: RgbaCurve;
  readonly ice: RgbaCurve;
  readonly sand: RgbaCurve;
  readonly wetland: RgbaCurve;
  readonly residential: RgbaCurve;
  readonly industrial: RgbaCurve;
  readonly boundary: RgbaCurve;
  readonly aeroway: RgbaCurve;
  readonly roads: RoadLayerStyles;
  /** The biomes of the globe's overview, over the land of the overview zooms in place of the land cover (`BiomeStyles`). */
  readonly biomes: BiomeStyles;
  /** The road network of the globe's overview (`OverviewRoadStyles`). */
  readonly overviewRoads: OverviewRoadStyles;
  /** The trees of the street zooms' woods and parks (`TreeStyles`). */
  readonly trees: TreeStyles;
}

export interface FeatureStyles {
  readonly buildingFillColor: RgbaCurve;
  /**
   * Whether buildings rise out of their footprints on the flat map. Off,
   * every footprint stays a flat fill in the building colour, the way
   * buildings draw on the globe. Baked into the prepared tiles, so a change
   * re-parses them, like any other theme change.
   */
  readonly buildingExtrusion: boolean;
  /**
   * Whether the POIs and the house numbers inside an extruded building
   * belong to it: the POI naming the building itself (a hotel, a mall, the
   * same OSM element as the building) stands on its roof, the way a
   * skyscraper's name sits on its top, and the places inside it stay on the
   * ground but are never hidden by the building they are in, only by the
   * buildings in front of it. Off, every label stays on the ground and any
   * building can hide it. Baked into the prepared tiles, so a change
   * re-parses them.
   */
  readonly labelsStandOnRoofs: boolean;
  /**
   * The radius, in metres, an extruded building's edges are rounded by: the
   * corners of its footprint and the rim of its roof, so the blocks read
   * soft rather than as sharp boxes. Zero keeps the boxes. Baked into the
   * prepared tiles, so a change re-parses them.
   */
  readonly buildingEdgeRadius: number;
}

// MARK: Route signs

/**
 * The outline of a route sign. `rectangle` has corners rounded by
 * `cornerRadiusEm`: the plate most countries number their roads on.
 * `capsule` is a rectangle with fully round ends. `escutcheon` is a
 * heraldic shield: a flat top, straight sides, and a bottom that comes to a
 * point, the United States' Interstate and US highway signs.
 */
export type RouteShieldShape = "rectangle" | "capsule" | "escutcheon";

/** What a route's number is drawn on. */
export interface RouteShieldAppearance {
  readonly shape: RouteShieldShape;
  readonly fillColor: RgbCurve;
  readonly textColor: RgbCurve;
  readonly borderColor: RgbCurve;
  /** The width of the border inside the outline, as a fraction of the em. Zero draws none. */
  readonly borderEm: number;
  /** The corner radius of a `rectangle` (and of an `escutcheon`'s top corners), as a fraction of the em. */
  readonly cornerRadiusEm: number;
  /** The room between the number and each side of the sign, as a fraction of the em. A sign is never narrower than it is tall. */
  readonly paddingEm: number;
  /**
   * A band across the top of the sign in its own colour (the red crown of
   * an Interstate sign), null for a sign in one colour. The number sits in
   * the part below it.
   */
  readonly headerColor: RgbCurve | null;
  /** The band's height as a fraction of the sign's. */
  readonly headerFraction: number;
}

/** One network's sign. */
export interface RouteShieldRule {
  /**
   * The network pattern, compared without regard to case, one segment per
   * colon. `*` stands for any one segment, and as the last segment for one
   * or more: `US:*` matches `US:CA` and `US:NJ:CR`, `US:*:*` only the
   * second.
   */
  readonly network: string;
  /** The sign, null for a network that is not signed at all. */
  readonly appearance: RouteShieldAppearance | null;
}

/**
 * The route signs: which networks are signed and on what sign, how large
 * the numbers are, how often a road repeats them, and from which tile zoom
 * each road class carries them.
 *
 * A route is matched against `rules` in order, and the first rule whose
 * network pattern matches decides its sign. The same order is the order the
 * signs stand in on a road that carries several routes, so the rules list
 * the national networks before the European one: a road signed `М-9` and
 * `E22` reads `М-9` first. A route no rule matches (and a route of no
 * network, a bare `ref`) takes `fallback`.
 */
export interface RouteShields {
  readonly rules: readonly RouteShieldRule[];
  /** The sign of a route no rule matches, null to leave such routes unsigned. */
  readonly fallback: RouteShieldAppearance | null;
  /** The em size of the numbers in layout points. */
  readonly sizePoints: number;
  readonly weight: LabelFontWeight;
  /** The least distance between two copies of a road's signs, in layout points at the tile's zoom. */
  readonly spacingPoints: number;
  /** The most signs one road carries side by side. */
  readonly maximumCount: number;
  /** The tile zoom a road class first carries its signs at. */
  readonly minimumTileZoom: RoadClassValues<number>;
}

// MARK: The relief and the labels' opacity

/**
 * How the ground's slopes are shaded where the relief stands
 * (`GroundReliefSettings`), stated by the style like every other colour of
 * the map: a slope turned toward the light takes the highlight, a slope
 * turned away from it the shadow, and level ground keeps its own colour.
 * The light is the scene's (`SceneLightSettings.direction`, the sun the
 * buildings cast their shadows by), and the slopes are the terrain's own,
 * read per pixel from the terrain tiles, so the shading is finer than the
 * relief's grid. Drawn at frame time, never baked into the prepared tiles,
 * so a change needs no re-parse.
 */
export interface ImmersiveMapHillshade {
  /**
   * How strongly the slopes are shaded: 0 draws none, 1 takes a slope that
   * faces the light square on, or turns away from it entirely, all the way
   * to its colour. 0.76 in the day's file.
   */
  readonly intensity: ImmersiveMapZoomCurve;
  /** The colour a slope turned away from the light is drawn toward, RGBA in 0...1. The alpha caps how far, 0.34 in the day's file. */
  readonly shadowColor: RgbaCurve;
  /**
   * The colour a slope turned toward the light is drawn toward, RGBA in
   * 0...1. The alpha caps how far, 0.18 in the day's file: the light side of a
   * mountain keeps the map's colour, the shade side carries the form.
   */
  readonly highlightColor: RgbaCurve;
  /**
   * Where the shading starts to fade, in metres from the eye, by the camera
   * zoom (read at the zoom the relief stands by): 60 km at zoom 10, 4 km at
   * 14 and 250 m at 18 in the day's file, halving with every zoom between the stops
   * as the map's scale does (the curve runs geometrically), which keeps the
   * fade at about the same place on screen. The shading is for the ground
   * near the camera. Far off, a pixel spans many of the terrain's heights
   * and the slopes it falls on change from frame to frame, so the shading
   * there only shimmers, and the far ground is read by its outline anyway.
   * In metres, like the ground fog's lengths, so the same curve means the
   * same ground on every screen and at every pitch.
   */
  readonly fadeStartMeters: ImmersiveMapZoomCurve;
  /**
   * Where the shading has faded out, in the same metres by the zoom: twice
   * the start in the day's file (120 km at zoom 10 to 500 m at 18). Past it no
   * slope is shaded, and the ground there costs nothing for it. Raise both
   * to shade further out, lower them if the far ground still shimmers.
   */
  readonly fadeEndMeters: ImmersiveMapZoomCurve;
}

/**
 * How much the ground is darkened where the terrain around it hides the
 * sky, where the relief stands (`GroundReliefSettings`), stated by the
 * style like the hillshade: the floor of a valley sees a strip of sky
 * between the ridges and takes less of its light than a summit or an open
 * slope, which see it all. The occlusion is computed from the terrain tiles
 * themselves, once a tile lands: for a grid of points over the tile, how
 * high the terrain rises against the sky in each of `directions` directions
 * out to `radiusMeters`, averaged. In metres on the ground, so it reads the
 * same at every zoom, a valley kilometres wide as dark from afar as from
 * near. Drawn at frame time, never baked into the prepared tiles, so a
 * change needs no re-parse, only the terrain tiles computed again.
 */
export interface ImmersiveMapTerrainOcclusion {
  /** Whether the ground is darkened. True in the day's file. */
  readonly isEnabled: boolean;
  /**
   * How dark a point the terrain hides the sky from entirely is drawn, 0 to
   * 1: 0 draws nothing, 1 draws it black. 0.6 in the day's file: a deep valley reads
   * clearly darker, the colours of the map still show.
   */
  readonly strength: ImmersiveMapZoomCurve;
  /**
   * How far out the terrain is looked at for what hides the sky, in metres
   * on the ground. 3000 in the day's file: a valley between ridges a few kilometres
   * apart is read whole, a hill reads against its own surroundings. Farther
   * reads wider valleys at more computing per tile, nearer only the folds.
   */
  readonly radiusMeters: number;
  /**
   * How many directions the sky is looked at in, 4 to 32. 8 in the day's file. More
   * directions smooth the result, at a cost in computing that grows with
   * them.
   */
  readonly directions: number;
  /**
   * How many points a side the occlusion is computed for over a terrain
   * tile, 16 to 1024. 128 in the day's file: with the terrain tiles of 512 texels,
   * one point for every four texels, finer than the relief's grid. Raise it
   * for sharper folds at four times the computing with each doubling.
   */
  readonly resolution: number;
}

/**
 * How opaque the map's names and its POIs are, by the zoom: a factor over
 * each label's own opacity (`LabelAppearance.opacity`), 0 to 1, so a name
 * laid over the land can fade as the map grows busy, or the POIs give way
 * to the places at the zooms where both stand.
 *
 * Read at the zoom the labels are planned by on every frame, so a zoom
 * gesture plays the change. Drawn at frame time, never baked into the
 * prepared tiles: a change needs no re-parse.
 *
 * ```ts
 * applyTheme(settings.data.mapStyle.theme, (theme) => {
 *   theme.labelOpacity.pois = { 14: 0.6, 16: 1 };
 * });
 * ```
 */
export interface ImmersiveMapLabelOpacity {
  /**
   * Every name but the POIs': the places, the countries and the regions,
   * the waters and the streets. 1 at every zoom in the day's file.
   */
  readonly names: ImmersiveMapZoomCurve;
  /** The POIs, their icon plates and their names alike. 1 at every zoom in the day's file. */
  readonly pois: ImmersiveMapZoomCurve;
}

/** The label opacity of one frame: the two factors read at the frame's zoom, each held to 0...1. */
export interface LabelOpacityFrame {
  readonly names: number;
  readonly pois: number;
}

/** The two factors of the label opacity at a zoom, each held to 0...1. */
export function labelOpacityFrame(opacity: ImmersiveMapLabelOpacity, zoom: number): LabelOpacityFrame {
  return {
    names: Math.min(Math.max(zoomCurveValue(opacity.names, zoom), 0), 1),
    pois: Math.min(Math.max(zoomCurveValue(opacity.pois, zoom), 0), 1),
  };
}

// MARK: The theme

/**
 * The colours of what no tile paints, stated by the style like every other
 * colour of the map: the map's ground where no tile has arrived yet (the
 * flat map's clear colour, and the tint of its horizon fog), and the two
 * polar caps past the last Mercator tile row, the north continuing the open
 * ocean and the south the ice sheet.
 */
export interface ImmersiveMapBaseColors {
  readonly map: Rgba;
  readonly northCap: Rgba;
  readonly southCap: Rgba;
}

/**
 * The look of the built-in style (the Protomaps basemap) as plain values:
 * the colour of every layer and road class, the building fill, the label
 * appearances and which labels show, and the route signs. An app recolours
 * the map by changing a field of the style file's theme and never touches
 * the layer logic:
 *
 * ```ts
 * settings.mapStyle(protomapsBasemapMapStyle(applyTheme(settings.data.mapStyle.theme, (theme) => {
 *   theme.layers.water = [0.2, 0.4, 0.8, 1];
 *   theme.layers.roads.motorway = [0.95, 0.6, 0.2, 1];
 * })));
 * ```
 *
 * Colours are RGBA in 0...1. A colour the tiles draw in is a curve of the
 * camera zoom (`RgbaCurve`, `RgbCurve`): the bare colour, or stops by zoom,
 * so a map wears another colour over a country view than in its streets
 * whatever surface it is drawn on:
 *
 * ```ts
 * theme.layers.water = { 6: [0.64, 0.8, 0.94, 1], 8: [0.05, 0.1, 0.2, 1] };
 * ```
 *
 * Every value but the colours is part of the prepared tiles'
 * identity, so a change rebakes the prepared tiles by itself, and so are
 * which colours are opaque at every zoom, but not the colours or the
 * values drawn at frame time (the hillshade, the terrain occlusion, the
 * labels' opacity and the trees' palettes), which are baked into nothing.
 */
export interface ProtomapsBasemapTheme {
  readonly labels: LabelStyles;
  readonly labelVisibility: LabelVisibility;
  readonly layers: LayerStyles;
  readonly features: FeatureStyles;
  readonly roadMetrics: RoadMetrics;
  readonly routeShields: RouteShields;
  /** How the slopes are shaded where the ground relief stands (`ImmersiveMapHillshade`). */
  readonly hillshade: ImmersiveMapHillshade;
  /** How the ground is darkened where the terrain hides the sky, where the ground relief stands (`ImmersiveMapTerrainOcclusion`). */
  readonly terrainOcclusion: ImmersiveMapTerrainOcclusion;
  /**
   * How opaque the names and the POIs are by the zoom, a factor over each
   * label's own opacity (`ImmersiveMapLabelOpacity`). Drawn at frame time, so
   * a change re-parses nothing.
   */
  readonly labelOpacity: ImmersiveMapLabelOpacity;
}

/**
 * A copy of `theme` with the changes the function makes to a draft of it:
 * the way to state a theme as a style file's plus a few differences. The
 * original is untouched, and the copy is frozen like every theme.
 */
export function applyTheme(
  theme: ProtomapsBasemapTheme,
  change: (theme: DeepMutable<ProtomapsBasemapTheme>) => void,
): ProtomapsBasemapTheme {
  const draft = structuredClone(theme) as DeepMutable<ProtomapsBasemapTheme>;
  change(draft);
  return deepFreeze(draft as ProtomapsBasemapTheme);
}

/** The palette of each kind, by its field in `TreeStyles`. */
const treePaletteFields = { broadleaf: "palette", palm: "palmPalette", conifer: "coniferPalette", umbrellaPine: "umbrellaPinePalette", acacia: "acaciaPalette" } as const satisfies Record<TreeKind, keyof TreeStyles>;

/** The colours of a kind of tree (`TreeStyles`). */
export function themeTreePalette(theme: ProtomapsBasemapTheme, kind: TreeKind): ImmersiveMapTreePalette {
  return theme.layers.trees[treePaletteFields[kind]];
}

/**
 * What no tile paints at a camera zoom, from the same palette: the land
 * where no tile has arrived, the water past the northern rim, the ice past
 * the southern one.
 */
export function themeBaseColors(theme: ProtomapsBasemapTheme, zoom: number): ImmersiveMapBaseColors {
  const { land, water, ice } = theme.layers;
  return { map: colorCurveValue(land, zoom), northCap: colorCurveValue(water, zoom), southCap: colorCurveValue(ice, zoom) };
}

/** The stops of a colour, bare or by zoom, as `[zoom, colour]`, and undefined for a value that is none. */
function colorStops(value: unknown): [number, readonly number[]][] | undefined {
  const isColor = (x: unknown): x is readonly number[] => Array.isArray(x) && (x.length === 3 || x.length === 4) && x.every((part) => typeof part === "number");
  if (isColor(value)) return [[0, value]];
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const stops = Object.entries(value).filter(([key]) => key !== "interpolation");
  if (stops.length === 0 || !stops.every(([key, color]) => key !== "" && Number.isFinite(Number(key)) && isColor(color))) return undefined;
  return stops.map(([key, color]) => [Number(key), color as readonly number[]]);
}

/** A value with every colour in it, a curve of one included, replaced by what `color` makes of its stops. */
function replacedColors(value: unknown, color: (stops: [number, readonly number[]][]) => unknown): unknown {
  const stops = colorStops(value);
  if (stops !== undefined) return color(stops);
  if (Array.isArray(value)) return value.map((item) => replacedColors(item, color));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(value)) out[key] = replacedColors(field, color);
    return out;
  }
  return value;
}

/**
 * The colours' place in what the tiles are prepared by: whether each is
 * opaque at every zoom, and the alphas of its stops where it is not. The
 * tiles name a colour by its place in the frame's palette and keep nothing
 * else of it.
 */
function preparedColors(value: unknown): unknown {
  return replacedColors(value, (stops) => {
    const alphas = stops.map(([, color]) => color[3] ?? 1);
    if (alphas.every((alpha) => alpha >= 1)) return "opaque";
    // One alpha at every zoom is that alpha, whatever the stops.
    return alphas.every((alpha) => alpha === alphas[0]) ? alphas[0] : stops.map(([zoom], index) => ({ zoom, alpha: alphas[index] }));
  });
}

/** A theme's prepared part: `colors` is what becomes of the colours the frame's palette carries. */
function preparedPart(theme: ProtomapsBasemapTheme, colors: "alphas" | "none"): unknown {
  const none = colors === "none";
  const layerColors = (value: unknown): unknown => (none ? strippedColors(value) : preparedColors(value));
  const noPalettes = Object.fromEntries(Object.values(treePaletteFields).map((field) => [field, null]));
  const layersPart = (layers: LayerStyles): unknown => layerColors({ ...layers, trees: { ...layers.trees, ...noPalettes } });
  const signPart = (sign: RouteShieldAppearance | null): unknown => (sign === null ? null : { ...(strippedColors({ ...sign, headerColor: null }) as object), hasHeader: sign.headerColor !== null });
  return {
    ...theme,
    layers: layersPart(theme.layers),
    labels: strippedColors(theme.labels),
    routeShields: { ...theme.routeShields, rules: theme.routeShields.rules.map((rule) => ({ network: rule.network, appearance: signPart(rule.appearance) })), fallback: signPart(theme.routeShields.fallback) },
    features: { ...theme.features, buildingFillColor: layerColors(theme.features.buildingFillColor) },
    // Drawn at frame time: no part of what the tiles are prepared by.
    hillshade: null,
    terrainOcclusion: null,
    labelOpacity: null,
  };
}

/** A value with every colour in it left out. */
function strippedColors(value: unknown): unknown {
  return replacedColors(value, () => null);
}

/**
 * Whether two themes prepare the same tiles, read from the themes alone:
 * equal in every value but the ones drawn at frame time (the hillshade, the
 * terrain occlusion, the labels' opacity, the trees' palettes) and the
 * colours the frame's palette carries. Of those, the labels', the POI
 * plates', the house numbers' and the route signs' are left out wholly, and
 * the layers' (the ground's and the buildings') keep whether they are
 * opaque at every zoom, what the tiles are prepared by, and the stops'
 * alphas where they are not.
 *
 * The core's `AnyMapStyle::prepares_tiles_alike` keeps less, that
 * answer for each colour of the palette: two themes alike here are alike
 * there, and a change of an alpha re-prepares the tiles here where the core
 * may not need it. `stylesPrepareAlike` (tile/palette/tile-palette.ts)
 * asks the core's palette and is exact: the map applies its settings by it.
 */
export function themesPrepareAlike(a: ProtomapsBasemapTheme, b: ProtomapsBasemapTheme): boolean {
  return deepEqual(preparedPart(a, "alphas"), preparedPart(b, "alphas"));
}

/**
 * Whether two themes prepare the same tiles whatever their palettes: equal
 * in every value but the ones drawn at frame time and every colour the
 * frame's palette carries, alphas included. What of the palette the tiles
 * are prepared by (which colours are opaque) is the
 * palette's layout, compared apart (`stylesPrepareAlike`).
 */
export function themesPrepareAlikeButPalette(a: ProtomapsBasemapTheme, b: ProtomapsBasemapTheme): boolean {
  return deepEqual(preparedPart(a, "none"), preparedPart(b, "none"));
}

// MARK: The style

/**
 * The built-in style: draws the Protomaps basemap tiles of the hosted
 * archive with a theme, the one a style file holds.
 * `protomapsBasemapMapStyle(applyTheme(settings.data.mapStyle.theme, ...))`
 * is the same look with a few colours changed.
 */
export interface ProtomapsBasemapMapStyle {
  readonly theme: ProtomapsBasemapTheme;
}

/** The built-in style in a theme. */
export function protomapsBasemapMapStyle(theme: ProtomapsBasemapTheme): ProtomapsBasemapMapStyle {
  return Object.freeze({ theme });
}

