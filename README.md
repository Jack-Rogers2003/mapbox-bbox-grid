# mapbox-bbox-grid

Give it a bounding box and a resolution; it builds GeoJSON line grids and draws them on a **Mapbox GL JS** map. TypeScript, ESM + CommonJS. `proj4` is a runtime dependency for projected grids; Mapbox GL JS is an optional peer dependency.

Live Demo: https://jack-rogers2003.github.io/mapbox-bbox-grid/

<img width="2560" height="1328" alt="image" src="https://github.com/user-attachments/assets/410cfc09-dc0d-4b48-bae7-61fb18498b72" />


```bash
pnpm add @jack_rogers/mapbox-bbox-grid     # or: npm install / yarn add
# mapbox-gl is an optional peer dependency: you already have it if you use Mapbox
```

## Draw a grid on your map

```ts
import mapboxgl from "mapbox-gl";
import { addBBoxGrid } from "@jack_rogers/mapbox-bbox-grid";

const map = new mapboxgl.Map({ container: "map", accessToken: "pk.YOUR_TOKEN" });

const grid = addBBoxGrid(map, {
  bbox: [-2.7, 51.4, -2.5, 51.5], // [west, south, east, north]
  resolution: 2,
  units: "kilometres",
  viewport: true, // only draw what's on screen (see Performance)
  fit: true, // zoom the map to the bbox
  paint: { "line-color": "#0077ff" }, // any Mapbox line paint props
});

grid.update({ resolution: 1 }); // redraw
grid.hide(); // hide without rebuilding
grid.show();
grid.remove(); // remove layer, source and listeners
```

Safe to call before the map's style has loaded; it waits for `load`.

## Just the GeoJSON

```ts
import { createGrid, BBoxGrid } from "@jack_rogers/mapbox-bbox-grid";
import {
  addProjectedGrid,
  createProjectedGrid,
  createProjectedGridFromBounds,
  projectedCellAt,
  addTilePixelGrid,
  fromGeoTransform,
} from "@jack_rogers/mapbox-bbox-grid";

createGrid([-2.7, 51.4, -2.5, 51.5], { resolution: 0.05 }); // one LineString per grid line
createGrid([-2.7, 51.4, -2.5, 51.5], { resolution: 0.05, mode: "cells" }); // one closed ring per cell, with row/col
const projected = createProjectedGrid([1.4, 42.43, 1.79, 42.66], {
  resolution: 20,
  crs: "EPSG:32631",
}); // WGS84 bbox in, projected grid aligned to CRS origin, WGS84 GeoJSON out
const chartGrid = createProjectedGridFromBounds([400000, 100000, 500000, 200000], {
  resolution: 500,
  crs: "EPSG:32631",
  origin: [0, 0],
}); // bounds, resolution and origin are in the chart CRS
projectedCellAt([1.5, 42.5], { resolution: 20, crs: "EPSG:32631" }); // { col, row }

const g = new BBoxGrid([-2.7, 51.4, -2.5, 51.5], { cells: [20, 10] });
g.cols;
g.rows;
g.xs;
g.ys;
g.linesInView([-2.6, 51.42, -2.55, 51.45]); // only the lines in a given view
```

## Draw a chart-CRS grid on the map

When the chart provides its bbox in its own projected CRS, use `addProjectedGrid`. Grid spacing and
alignment are calculated in that CRS before the lines are transformed to WGS84 GeoJSON for Mapbox
or MapLibre rendering:

```ts
const grid = addProjectedGrid(
  map,
  [400000, 100000, 500000, 200000], // [minX, minY, maxX, maxY] in chart CRS coordinates
  {
    crs: "EPSG:32631",
    resolution: 500, // native CRS units (metres for EPSG:32631)
    origin: [0, 0], // use the chart's actual grid origin
    viewport: { padding: 0.2, maxLines: 1500 },
  },
);

grid.update({ paint: { "line-color": "#f80" }, beforeId: "place-labels" });
grid.hide();
grid.show();
grid.remove();
```

For a custom CRS, pass the Proj4 definition string as `crs`. This avoids relying on Proj4js
registration being shared when an application and this package bundle separate copies of `proj4`:

```ts
const chartCrs =
  "+proj=tmerc +lat_0=49 +lon_0=-2 +k=0.9996 +x_0=400000 +y_0=-100000 +ellps=airy +units=m +no_defs";
const grid = addProjectedGrid(map, chartBounds, {
  crs: chartCrs,
  resolution: 500,
});
```

CRS bounds must be projected and use supported linear units. Definitions and any required
datum-shift grids must be available to the Proj4js instance used by the package.
Datum-transformation accuracy depends on the selected CRS definition and available transformation grids; the library does not
automatically download CRS databases or datum grids. Mapbox/MapLibre renders the result in Web
Mercator, so a grid may look curved on screen even though it is straight and aligned in the chart
CRS.

## On-demand vector tiles

For large grids, generate one MVT per requested XYZ tile instead of sending a full GeoJSON grid to
the browser. The tile generator works for both geographic and projected grids, and vector tiles
continue to use Mapbox/MapLibre's normal projection and layer rendering.

```ts
import { addVectorGridTileLayer, createBBoxGridTileGenerator } from "@jack_rogers/mapbox-bbox-grid";

// On your tile server, create this once and serve its output at /grid/{z}/{x}/{y}.pbf.
const tileGenerator = createBBoxGridTileGenerator({
  bbox: [-2.7, 51.4, -2.5, 51.5],
  resolution: 0.001,
});

// Example Express route. Return the bytes with the MVT content type.
app.get("/grid/:z/:x/:y.pbf", (request, response) => {
  const bytes = tileGenerator.getTile(
    Number(request.params.z),
    Number(request.params.x),
    Number(request.params.y),
  );
  response.type("application/vnd.mapbox-vector-tile").send(Buffer.from(bytes));
});

// In the browser, point Mapbox GL JS at that endpoint.
const grid = addVectorGridTileLayer(map, "https://example.com/grid/{z}/{x}/{y}.pbf", {
  id: "bboxgrid",
  paint: { "line-color": "#0077ff", "line-width": 1 },
});
grid.hide();
grid.show();
grid.remove();
```

For projected grids, use `createProjectedGridTileGenerator(bounds, { crs, resolution, origin })`.
It derives each tile's requested lines in the grid CRS and returns WGS84-aligned vector-tile
geometry. `maxTileLines` (default 1000) limits/thins lines per tile.

Mapbox GL JS does not expose the custom `addProtocol` hook used by this package's optional
MapLibre adapter. For Mapbox, serve generated tiles from an HTTP endpoint as above; the library
provides the generator but does not start a web server. If using MapLibre GL JS, the
`installGridTileProtocol(maplibregl)` adapter can generate tiles on demand without a separate
server:

```ts
import { installGridTileProtocol } from "@jack_rogers/mapbox-bbox-grid";

const tileProtocol = installGridTileProtocol(maplibregl);
const grid = tileProtocol.addBBoxGrid(map, {
  bbox: [-2.7, 51.4, -2.5, 51.5],
  resolution: 0.001,
});
// When finished with all grids created by this protocol:
tileProtocol.remove();
```

The MapLibre protocol handler generates tile data in the application thread. For lower-spec
devices, prefer generating tiles on a server and let the map cache the requested tiles.

## WebGL shader grids

For regular grids that need no per-line feature properties, use a custom WebGL layer to calculate
line coverage in the fragment shader instead of generating grid-line GeoJSON or vector-tile
geometry:

```ts
import {
  addShaderBBoxGrid,
  addShaderProjectedGrid,
  addShaderTilePixelGrid,
  addShaderTileSnappedGrid,
} from "@jack_rogers/mapbox-bbox-grid";

const shaderGrid = addShaderBBoxGrid(map, {
  bbox: [-2.7, 51.4, -2.5, 51.5],
  resolution: 0.001,
  lineColor: "#0077ff",
  lineWidth: 1,
  lineOpacity: 0.9,
});
shaderGrid.hide();
shaderGrid.show();
shaderGrid.update({ lineWidth: 2 });
shaderGrid.remove();

// EPSG:3857 uses a fragment-shader lattice; other projected CRSs
// use Proj4 to prepare a WebGL line mesh:
const projectedShaderGrid = addShaderProjectedGrid(map, [400_000, 100_000, 500_000, 200_000], {
  crs: "EPSG:32631",
  resolution: 10_000,
  maxLines: 1000,
});

const tilePixelShaderGrid = addShaderTilePixelGrid(map, mercatorBounds, {
  zoom: 12,
  tileSize: 256,
});

const tileSnappedGrid = addShaderTileSnappedGrid(map, {
  crs: chartCrs,
  affine_transform: maskedTransform,
  shape: [rows, columns],
  zoom: 13,
  tileSize: 1024,
  resampling: "gdal-approx",
});
```

Shader grids use a Mapbox/MapLibre custom layer and render directly on Mercator and globe
projections. On globe, the shader path builds a tessellated surface mesh, maps vertices into Mapbox's
globe coordinate space, clips the far side of the globe, and follows Mapbox's globe-to-Mercator
zoom transition. Other projections use the viewport-aware GeoJSON fallback (or throw with
`fallback: "error"`). The geographic API supports the same degree/metric grid spacing as
`addBBoxGrid`. Projected grids use the supplied Proj4 CRS and native linear units. EPSG:3857 uses a
fragment-shader lattice. Other projected CRSs are transformed with Proj4 and rendered as
screen-space WebGL line meshes. WebGL paths use coordinates relative to CPU-computed reference
points to reduce float precision loss at fine resolutions.

When Mapbox GL JS provides the custom-layer `renderToTile` hook, shader grids use compact tile-local
WebGL draws so Mapbox can drape them over active terrain. Older Mapbox GL JS and MapLibre versions
continue using the regular custom-layer render path.

Unsupported-projection fallback uses viewport generation by default, updates on map movement, and
logs a warning; set `viewport: false` to request full-grid GeoJSON generation. The returned handle's
`renderer` property identifies `"webgl"` or `"geojson"`. Set `fallback: "error"` to reject projection
fallback. `maxLines` is opt-in and throws only when the projected WebGL mesh exceeds that limit; it
does not impose a default line cap. `addShaderTilePixelGrid` derives the Web Mercator pixel spacing
and origin from `zoom` and `tileSize`. The shader handle can update `lineColor`, `lineWidth`,
`lineOpacity`, `beforeId`, `minzoom`, `maxzoom` and `slot`.
`addShaderTileSnappedGrid` derives chart-cell transitions from tile-pixel centres using the rendered
affine transform. Pass the rendered transform (including any crop), shape, fixed tile zoom and tile
size; the map's current zoom does not affect pixel classification. `resampling: "gdal-approx"` is
the default and matches GDAL's row approximation: a straight line joins the first and last pixel,
the midpoint checks the summed absolute source-pixel error against `0.125`, and failing spans are
halved and checked again. Tile seams use the neighboring tile's pixel samples. `resampling: "nearest"`
classifies every pixel using exact projection and will not match a GDAL-rendered backend. Its geometry
refreshes for the visible area on map movement and supports Mercator and globe.
Mesh generation defaults to a minimum map zoom one level below the fixed tile `zoom`, traces all
visible tiles unless `maxTiles` is explicitly supplied, and processes rows asynchronously in short
time-bounded slices to keep the main thread responsive. Each tile is uploaded as soon as tracing
finishes. Traced tiles are retained in a per-map least-recently-used cache shared across snapped
grids, up to `240` tiles by default. The cache survives overlay removal and recreation, while
different raster/grid definitions use separate entries. An unchanged visible tile set also reuses
its merged mesh without rebuilding or re-uploading it. Configure the work limits with `minZoom`,
`maxTiles` and `maxCachedTiles`.

Shader styling is intentionally limited to solid `#rgb` or `#rrggbb` colors, positive line widths,
and opacity from 0 to 1. It does not support Mapbox paint expressions, per-line feature properties,
or cell fills. Use `addBBoxGrid`/`addProjectedGrid` or vector tiles when those features are needed.
Shader grids still use GPU work across the map viewport; benchmark dense grids on target devices.

## Options

| Option                                                                   | Meaning                                                                                                                                                     |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bbox`                                                                   | `[west, south, east, north]` in degrees                                                                                                                     |
| `resolution`                                                             | cell size: `number` or `[x, y]`                                                                                                                             |
| `units`                                                                  | `"degrees"` (default), `"metres"`, `"kilometres"`; US spellings `"meters"` and `"kilometers"` are also accepted                                             |
| `geodesic`                                                               | `true` (default for metric resolutions): use a WGS84 ellipsoid approximation for metric-to-degree conversion; `false` keeps the legacy flat-Earth behaviour |
| `cells`                                                                  | instead of `resolution`: `[cols, rows]` or one number                                                                                                       |
| `mode`                                                                   | `"lines"` (default, efficient) or `"cells"` (per-cell properties)                                                                                           |
| `viewport`                                                               | `true` or `{ padding, maxLines, minSpacingPx }`: draw only visible lines; `maxLines` is optional and thins only when supplied                               |
| `id`, `paint`, `layout`, `beforeId`, `minzoom`, `maxzoom`, `slot`, `fit` | layer id, styling, layer order, zoom range, Standard style slot, fit-to-bbox                                                                                |
| `maxCells`                                                               | optional safety limit on cell count for full-grid output; unset by default and not applied in viewport mode                                                 |

TypeScript callers must specify exactly one of `resolution` or `cells`. The bounding box is a four-number tuple, and viewport mode cannot be combined with cell mode. Runtime validation remains for invalid numeric values and untyped JavaScript callers.

`createGrid` and `addBBoxGrid` create longitude/latitude grids; their metric `units` option converts metres at the bbox's centre latitude and is only an approximation. For a WGS84 geographic bbox with a projected grid, use `createProjectedGrid`. For chart bounds already expressed in the chart CRS, use `createProjectedGridFromBounds` or `addProjectedGrid`, with bounds ordered `[minX, minY, maxX, maxY]`. These chart-bounds APIs align to resolution multiples in the CRS's native linear units, from `[0, 0]` by default; provide a non-zero `origin` when the chart's grid uses another anchor. Projected output contains one MultiLineString feature per axis, with an `indices` array parallel to its line components. Use `projectedCellAt` with the same CRS, resolution and origin to look up a point's `{ col, row }`; points exactly on a grid line belong to the positive x/y side. Output coordinates are transformed back to WGS84 for Mapbox GeoJSON.

For raster data, pass its GDAL transform and `[rows, columns]` shape directly. `fromGeoTransform` is also available when you need the derived bounds, origin and pixel resolution separately. Rotated affine transforms are not supported by this axis-aligned grid API.

```ts
const rasterGrid = addProjectedGrid(
  map,
  { affine_transform: [400000, 20, 0, 200000, 0, -20], shape: [5000, 6000] },
  { crs: "EPSG:27700" }, // origin and pixel spacing come from the transform
);

// For EPSG:3857 bounds, draw a grid at one pixel per tile pixel:
const pixelGrid = addTilePixelGrid(map, mercatorBounds, { zoom: 12, tileSize: 256 });
```

For very large grids, provide a module worker and install the package's handler in its entrypoint.
Generation runs in the worker; layer updates still happen on the main thread. The worker remains
owned by the caller.

```ts
// projected-grid.worker.ts
import { installProjectedGridWorker } from "@jack_rogers/mapbox-bbox-grid";
installProjectedGridWorker(self);

// app.ts
const worker = new Worker(new URL("./projected-grid.worker.ts", import.meta.url), {
  type: "module",
});
const grid = addProjectedGrid(map, chartBounds, {
  crs: "EPSG:32631",
  resolution: 20,
  viewport: true,
  worker,
  onWorkerError: (error) => console.error(error),
});
```

## Performance

- Use `mode: "lines"` (the default) for visuals. Geographic grids create one feature per grid line; projected grids group lines into one MultiLineString feature per axis.
- For large areas or fine resolutions turn on `viewport: true`. It finds visible line indices directly from the grid steps, without creating or retaining tick arrays for the full bbox. Only visible lines (plus padding) are generated; after a pan/zoom, the source is updated on `moveend`. By default all visible lines are drawn. Set `maxLines` to thin by whole grid-index multiples when you want a limit. Lines stay on the real grid and never shift while panning. This works with `lines` mode only.
- Map overlays can use `viewport: { minSpacingPx: 4 }` to thin lines by their screen-space separation while keeping them aligned to whole grid-index multiples. It requires `map.project()`, measures line spacing at representative points, and keeps viewport boundary lines. An explicit `maxLines` remains an additional upper bound; pixel spacing is a target rather than a guarantee under pitch, rotation, or strongly curved projected grids.
- In viewport mode, memory and GeoJSON work are proportional to the displayed lines rather than the total grid size. `maxLines` is opt-in; bbox border lines can add a small number beyond it.
- The grid dimensions (`cols`, `rows`, `cellCount`) are inexpensive to read. Accessing `xs`/`ys`, or requesting full output with `lines()`, `cells()`, `createGrid()` or `toGeoJSON()`, materializes or returns the entire grid. Those APIs can use substantial time and memory for fine resolutions or large extents. Use viewport mode for map display and set `maxCells` when producing full-grid output.
- Cell mode creates one feature per cell with duplicated shared edges, so avoid it for large grids unless per-cell properties are needed. A `maxCells` limit applies to full-grid generation, not viewport rendering.
- `addProjectedGrid` accepts `viewport: true` or `{ padding, maxLines }` to generate visible lines only. It refreshes on `moveend`, skips unchanged snapped views, and thins by whole multiples of the resolution, so lines remain on the original CRS grid. Its optional top-level `maxLines` limits full-grid output; viewport mode uses its own `viewport.maxLines` as a thinning target instead of failing.
- `createBBoxGridTileGenerator` and `createProjectedGridTileGenerator` generate MVT data on demand per XYZ request, with a default cap of 1000 lines per tile. Serve those bytes from an HTTP tile endpoint for Mapbox GL JS; its vector source cache handles repeat tile requests. Tile generation itself still costs CPU on a cache miss, so coarser grids or a server-side cache may be appropriate for very dense grids.
- Grid transforms are cached for viewport refreshes. EPSG:3857 lines use two vertices by default; other projected grids densify curved lines for display. `addTilePixelGrid` derives the EPSG:3857 origin and pixel spacing from zoom and tile size.
- Projected shader grids outside EPSG:3857 use Proj4 to build a WebGL mesh, including on globe projections. Set `maxLines` when the CRS bounds or resolution could produce a dense grid.
- The optional worker moves projected GeoJSON generation off the main thread; it does not change Mapbox's GeoJSON source tiling or line-rendering cost. Shader rendering and on-demand vector-tile sources are available as separate map-overlay options.
- Default line width and opacity fade with zoom so far-out views stay light.

## Notes

For `createGrid` and `addBBoxGrid`, metric sizes are converted to degrees at the bbox's centre latitude using a WGS84 ellipsoid approximation when `geodesic` is enabled (the default for metric resolutions), so cells are only exactly square on the ground there. Set `geodesic: false` to keep the legacy flat-Earth approximation. Projected chart grids instead use exact resolution multiples in the supplied CRS; their geographic rendering accuracy depends on the CRS's datum transformation. If a bbox isn't an exact multiple of the resolution, its outer extent can clip the last cell. Geographic boxes crossing the antimeridian aren't supported; split them in two.

Projected grids use the selected CRS's alignment, not Mapbox's display projection. `createProjectedGrid` accepts a WGS84 bbox and uses a metre-based grid CRS. `createProjectedGridFromBounds` and `addProjectedGrid` accept chart bounds already in the projected CRS; their resolution and origin use that CRS's native linear units. Choose the exact CRS and datum operation used by the chart. The library does not provide a global EPSG database or automatically fetch datum-shift grids: register custom definitions and any required grids with Proj4js. A CRS only has meaningful accuracy in its intended area, and no single projected CRS is distortion-free worldwide.

## Development

```bash
pnpm install
pnpm check     # typecheck (tsc strict) + lint (Biome) + tests
pnpm test      # run tests with Vitest
pnpm lint:fix  # auto-format and fix lint issues
pnpm build
pnpm benchmark # run repeatable CPU benchmarks for grid and tile workloads
```

`pnpm benchmark` prints median timings and generated feature, tile-byte or mesh-vertex counts.
Timings are informational and vary by runtime and hardware.

## Local playground

The ignored `playground/` folder is for local demos and generated data. With Bash and pnpm installed, run this from the project root:

```bash
bash scripts/playground.sh
```

The script builds the package, writes `playground/generated/grid.geojson`, and starts a server. The demo uses a 500 m grid aligned to British National Grid (EPSG:27700) coordinates, converted to WGS84 GeoJSON for display. Open `http://localhost:8000/playground/demo.html`; stop the server with Ctrl+C. The demo uses MapLibre and OpenFreeMap, so it does not need a Mapbox token. The playground and generated GeoJSON are intentionally not included in version control.

MIT licence.
