import proj4 from "proj4";
import { assert, test, vi } from "vitest";
import type {
  AddGridOptions,
  BBox,
  GridTileProtocolHost,
  LineFeatureCollection,
  MapLike,
  ProjectedGridWorkerMessageEvent,
  ProjectedGridWorkerScope,
} from "../src/index";
import {
  addBBoxGrid,
  addProjectedGrid,
  addShaderBBoxGrid,
  addShaderProjectedGrid,
  addShaderTilePixelGrid,
  addShaderTileSnappedGrid,
  addTilePixelGrid,
  addVectorGridTileLayer,
  createBBoxGridTileGenerator,
  GridError,
  installGridTileProtocol,
  installProjectedGridWorker,
  type ProjectedGridWorker,
} from "../src/index";

test("tile-snapped grids get unique default ids and accept a custom id", () => {
  const fake = createFakeMap({ bounds: [-180, -85, 180, 85] });
  const snappedOptions = {
    crs: "EPSG:3857",
    affine_transform: [0, 1, 0, 0, 0, -1] as const,
    shape: [1, 1] as const,
    zoom: 0,
    tileSize: 1,
    minZoom: 0,
  };
  const first = addShaderTileSnappedGrid(fake.map, snappedOptions);
  const second = addBBoxGrid(fake.map, { bbox: [0, 0, 1, 1], resolution: 1 });
  const custom = addShaderTileSnappedGrid(fake.map, {
    ...snappedOptions,
    id: "custom-snapped-grid",
  });

  assert.ok(fake.layers.has("bboxgrid"));
  assert.ok(fake.layers.has("bboxgrid-2"));
  assert.ok(fake.layers.has("custom-snapped-grid"));
  first.remove();
  second.remove();
  custom.remove();
});

test("tile-snapped trace cache survives removing and recreating a grid", async () => {
  const fake = createFakeMap({ bounds: [-180, -85, 180, 85] });
  const options = {
    id: "persistent-tile-snapped-grid",
    crs: "EPSG:3857",
    affine_transform: [
      -20_037_508.342789244, 2_504_688.542786156, 0, 20_037_508.342789244, 0, -2_504_688.542786156,
    ] as const,
    shape: [16, 16] as const,
    zoom: 0,
    tileSize: 16,
  };
  let clock = 0;
  const performanceSpy = vi.spyOn(globalThis.performance, "now").mockImplementation(() => {
    clock += 10;
    return clock;
  });

  const buildGrid = async (): Promise<{ traceClockCalls: number; mesh: number[] }> => {
    const handle = addShaderTileSnappedGrid(fake.map, options);
    const rawLayer = fake.layers.get("persistent-tile-snapped-grid");
    if (!rawLayer) throw new Error("custom persistent tile-snapped layer missing");
    const layer = rawLayer as unknown as {
      onAdd(map: unknown, gl: unknown): void;
      onRemove(map: unknown, gl: unknown): void;
    };
    const webgl = createFakeWebGLContext();
    const callsBeforeBuild = performanceSpy.mock.calls.length;
    layer.onAdd(fake.map, webgl.context);
    await waitForBufferUploads(webgl.bufferUploads, 2);
    const result = {
      traceClockCalls: performanceSpy.mock.calls.length - callsBeforeBuild,
      mesh: webgl.bufferUploads[1],
    };
    handle.remove();
    layer.onRemove(fake.map, webgl.context);
    return result;
  };

  try {
    const first = await buildGrid();
    const recreated = await buildGrid();
    assert.ok(
      first.traceClockCalls > recreated.traceClockCalls,
      "recreating the same grid reuses cached tile geometry",
    );
    assert.deepEqual(recreated.mesh, first.mesh);
  } finally {
    performanceSpy.mockRestore();
  }
});

test("tile-snapped shader swaps the complete visible tile mesh after generation", async () => {
  const worldSize = 40_075_016.68557849;
  const halfWorld = worldSize / 2;
  const fake = createFakeMap({ zoom: 1, bounds: [-180, -85, 180, 85] });
  const handle = addShaderTileSnappedGrid(fake.map, {
    crs: "EPSG:3857",
    affine_transform: [-halfWorld, worldSize / 8, 0, halfWorld, 0, -worldSize / 8],
    shape: [8, 8],
    zoom: 1,
    tileSize: 4,
    minZoom: 0,
  });
  const rawLayer = fake.layers.get("bboxgrid");
  if (!rawLayer) throw new Error("custom progressive tile-snapped layer missing");
  const webgl = createFakeWebGLContext();
  (rawLayer as unknown as { onAdd(map: unknown, gl: unknown): void }).onAdd(
    fake.map,
    webgl.context,
  );

  await waitForBufferUploads(webgl.bufferUploads, 2);
  assert.equal(webgl.bufferUploads.length, 2);
  assert.ok(webgl.bufferUploads[1].length > 0);
  handle.remove();
  (rawLayer as unknown as { onRemove(map: unknown, gl: unknown): void }).onRemove(
    fake.map,
    webgl.context,
  );
});

test("tile-snapped shader includes all tiles in single-row and single-column views", async () => {
  const worldSize = 40_075_016.68557849;
  const halfWorld = worldSize / 2;
  const options = {
    crs: "EPSG:3857",
    affine_transform: [-halfWorld, worldSize / 8, 0, halfWorld, 0, -worldSize / 8] as const,
    shape: [8, 8] as const,
    zoom: 1,
    tileSize: 4,
    minZoom: 0,
  };
  const meshLengthFor = async (bounds: BBox): Promise<number> => {
    const fake = createFakeMap({ zoom: 1, bounds });
    const handle = addShaderTileSnappedGrid(fake.map, options);
    const rawLayer = fake.layers.get("bboxgrid");
    if (!rawLayer) throw new Error("custom single-row snapped layer missing");
    const webgl = createFakeWebGLContext();
    const layer = rawLayer as unknown as {
      onAdd(map: unknown, gl: unknown): void;
      onRemove(map: unknown, gl: unknown): void;
    };
    layer.onAdd(fake.map, webgl.context);
    await waitForBufferUploads(webgl.bufferUploads, 2);
    const meshLength = webgl.bufferUploads[webgl.bufferUploads.length - 1].length;
    handle.remove();
    layer.onRemove(fake.map, webgl.context);
    return meshLength;
  };

  const leftTile = await meshLengthFor([-180, -85, 0, 0]);
  const rightTile = await meshLengthFor([0, -85, 180, 0]);
  const fullRow = await meshLengthFor([-180, -85, 180, 0]);
  assert.ok(leftTile > 0);
  assert.ok(rightTile > 0);
  assert.equal(fullRow, leftTile + rightTile);

  const topTile = await meshLengthFor([-180, 0, 0, 85]);
  const bottomTile = await meshLengthFor([-180, -85, 0, 0]);
  const fullColumn = await meshLengthFor([-180, -85, 0, 85]);
  assert.ok(topTile > 0);
  assert.ok(bottomTile > 0);
  assert.equal(fullColumn, topTile + bottomTile);
});

/** A GeoJSON source recorded by the fake map. */
interface FakeSource {
  source:
    | { type: "geojson"; data: LineFeatureCollection }
    | { type: "vector"; tiles: string[]; minzoom?: number; maxzoom?: number };
  data?: LineFeatureCollection;
  setData(data: LineFeatureCollection): void;
}

/**
 * Create a minimal stand-in for `mapboxgl.Map` that records what the plugin does.
 * @param options - Initial style-loaded flag and visible bounds.
 */
function createFakeMap(
  options: {
    styleLoaded?: boolean;
    styleJsonLoaded?: boolean;
    bounds?: BBox;
    pixelsPerDegree?: number;
    projection?: string;
    zoom?: number;
  } = {},
) {
  const sources = new Map<string, FakeSource>();
  const layers = new Map<string, Record<string, unknown>>();
  const moveEndListeners = new Set<() => void>();
  const zoomEndListeners = new Set<() => void>();
  const contextRestoredListeners = new Set<() => void>();
  const contextLostListeners = new Set<() => void>();
  const log: string[] = [];
  const styleLoadListeners = new Set<() => void>();
  let bounds: BBox = options.bounds ?? [-180, -90, 180, 90];

  const map: MapLike = {
    addSource(id, source) {
      log.push("addSource");
      sources.set(id, {
        source,
        data: source.type === "geojson" ? source.data : undefined,
        setData(data) {
          log.push("setData");
          this.data = data;
        },
      });
    },
    getSource: (id) => sources.get(id),
    removeSource(id) {
      log.push("removeSource");
      sources.delete(id);
    },
    addLayer(layer) {
      log.push("addLayer");
      layers.set(String(layer.id), { ...layer });
    },
    getLayer: (id) => layers.get(id),
    removeLayer(id) {
      log.push("removeLayer");
      layers.delete(id);
    },
    setPaintProperty(_layerId, name) {
      log.push(`setPaintProperty ${name}`);
    },
    setLayoutProperty(_layerId, name) {
      log.push(`setLayoutProperty ${name}`);
    },
    setLayerZoomRange(_layerId, minzoom, maxzoom) {
      log.push(`setLayerZoomRange ${minzoom} ${maxzoom}`);
    },
    setSlot(_layerId, slot) {
      log.push(`setSlot ${slot}`);
    },
    moveLayer(_id, beforeId) {
      log.push(`moveLayer ${beforeId}`);
    },
    isStyleLoaded: () => options.styleLoaded ?? true,
    getStyle: () => ((options.styleJsonLoaded ?? options.styleLoaded ?? true) ? {} : undefined),
    once(_type, listener) {
      styleLoadListeners.add(listener);
    },
    on(type, listener) {
      if (type === "webglcontextrestored") {
        contextRestoredListeners.add(listener);
      } else if (type === "webglcontextlost") {
        contextLostListeners.add(listener);
      } else if (type === "zoomend") {
        zoomEndListeners.add(listener);
      } else {
        moveEndListeners.add(listener);
      }
    },
    off(type, listener) {
      if (type === "webglcontextrestored") {
        contextRestoredListeners.delete(listener);
      } else if (type === "webglcontextlost") {
        contextLostListeners.delete(listener);
      } else if (type === "zoomend") {
        zoomEndListeners.delete(listener);
      } else {
        moveEndListeners.delete(listener);
      }
    },
    getBounds: () => ({
      getWest: () => bounds[0],
      getSouth: () => bounds[1],
      getEast: () => bounds[2],
      getNorth: () => bounds[3],
    }),
    project: (coordinate) => {
      const scale = options.pixelsPerDegree ?? 1;
      return { x: coordinate[0] * scale, y: coordinate[1] * scale };
    },
    getProjection: () => ({ name: options.projection ?? "mercator" }),
    getZoom: () => options.zoom ?? 5,
    triggerRepaint() {
      log.push("triggerRepaint");
    },
    fitBounds(b, o) {
      log.push(`fitBounds ${JSON.stringify(b)} ${JSON.stringify(o)}`);
    },
  };

  return {
    map,
    sources,
    layers,
    log,
    moveEndListeners,
    zoomEndListeners,
    contextRestoredListeners,
    contextLostListeners,
    fireStyleLoad() {
      options.styleJsonLoaded = true;
      const listeners = [...styleLoadListeners];
      styleLoadListeners.clear();
      for (const listener of listeners) {
        listener();
      }
    },
    moveTo(next: BBox) {
      bounds = next;
      for (const listener of [...moveEndListeners]) {
        listener();
      }
    },
    zoomTo(next: number) {
      options.zoom = next;
      for (const listener of [...zoomEndListeners]) {
        listener();
      }
    },
  };
}

/** Create a WebGL context double sufficient to exercise custom-layer lifecycle. */
function createFakeWebGLContext() {
  let drawCalls = 0;
  const drawVertexCounts: number[] = [];
  const shaderSources: string[] = [];
  const bufferUploads: number[][] = [];
  const uniform2Values = new Map<string, [number, number]>();
  const uniform3Values = new Map<string, [number, number, number]>();
  const uniform1Values = new Map<string, number>();
  const uniform4Values = new Map<string, [number, number, number, number]>();
  const matrixUploads: number[][] = [];
  const context = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    COMPILE_STATUS: 3,
    LINK_STATUS: 4,
    ARRAY_BUFFER: 5,
    STATIC_DRAW: 6,
    CURRENT_PROGRAM: 7,
    ARRAY_BUFFER_BINDING: 8,
    BLEND: 9,
    DEPTH_TEST: 10,
    BLEND_SRC_RGB: 11,
    BLEND_DST_RGB: 12,
    BLEND_SRC_ALPHA: 13,
    BLEND_DST_ALPHA: 14,
    BLEND_EQUATION_RGB: 15,
    BLEND_EQUATION_ALPHA: 16,
    DEPTH_WRITEMASK: 17,
    VERTEX_ATTRIB_ARRAY_BUFFER_BINDING: 18,
    VERTEX_ATTRIB_ARRAY_ENABLED: 19,
    VERTEX_ATTRIB_ARRAY_SIZE: 20,
    VERTEX_ATTRIB_ARRAY_TYPE: 21,
    VERTEX_ATTRIB_ARRAY_NORMALIZED: 22,
    VERTEX_ATTRIB_ARRAY_STRIDE: 23,
    VERTEX_ATTRIB_ARRAY_POINTER: 24,
    FLOAT: 25,
    FUNC_ADD: 26,
    SRC_ALPHA: 27,
    ONE_MINUS_SRC_ALPHA: 28,
    ONE: 29,
    TRIANGLE_STRIP: 30,
    VERSION: 31,
    TRIANGLES: 32,
    VIEWPORT: 33,
    createShader: () => ({}),
    shaderSource(_shader: object, source: string) {
      shaderSources.push(source);
    },
    compileShader() {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => null,
    deleteShader() {},
    createProgram: () => ({}),
    attachShader() {},
    linkProgram() {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => null,
    deleteProgram() {},
    getAttribLocation: (_program: object, name: string) =>
      ["a_pos", "a_other", "a_side", "a_globe_pos", "a_globe_other", "a_grid"].indexOf(name),
    getUniformLocation: (_program: object, name: string) => ({ name }),
    createBuffer: () => ({}),
    bindBuffer() {},
    bufferData(_target: number, data: Float32Array) {
      bufferUploads.push([...data]);
    },
    deleteBuffer() {},
    getVertexAttrib: (_index: number, parameter: number) => {
      if (parameter === 20) {
        return 2;
      }
      if (parameter === 21) {
        return 25;
      }
      return parameter === 18 ? null : false;
    },
    getVertexAttribOffset: () => 0,
    getParameter: (parameter: number) => {
      if (parameter === 17) {
        return true;
      }
      if (parameter === 31) {
        return "WebGL 2.0 mock";
      }
      if (parameter === 33) {
        return [0, 0, 800, 600];
      }
      return null;
    },
    isEnabled: () => false,
    enable() {},
    disable() {},
    useProgram() {},
    blendEquationSeparate() {},
    blendFuncSeparate() {},
    depthMask() {},
    vertexAttribPointer() {},
    enableVertexAttribArray() {},
    disableVertexAttribArray() {},
    uniformMatrix4fv(_location: object, _transpose: boolean, value: Float32Array) {
      matrixUploads.push([...value]);
    },
    uniform4f(location: { name: string }, x: number, y: number, z: number, w: number) {
      uniform4Values.set(location.name, [x, y, z, w]);
    },
    uniform2f(location: { name: string }, x: number, y: number) {
      uniform2Values.set(location.name, [x, y]);
    },
    uniform3f(location: { name: string }, x: number, y: number, z: number) {
      uniform3Values.set(location.name, [x, y, z]);
    },
    uniform1i() {},
    uniform1f(location: { name: string }, value: number) {
      uniform1Values.set(location.name, value);
    },
    drawArrays(_mode: number, _first: number, count: number) {
      drawCalls += 1;
      drawVertexCounts.push(count);
    },
  };
  return {
    context,
    drawCalls: () => drawCalls,
    drawVertexCounts: () => drawVertexCounts,
    shaderSources,
    bufferUploads,
    uniform2Values,
    uniform3Values,
    uniform1Values,
    uniform4Values,
    matrixUploads,
  };
}

/**
 * Read the data currently held by a fake source.
 * @param fake - The fake map.
 * @param id - Source id.
 */
function dataOf(fake: ReturnType<typeof createFakeMap>, id = "bboxgrid"): LineFeatureCollection {
  const source = fake.sources.get(id);
  if (!source?.data) {
    throw new Error(`no source ${id}`);
  }
  return source.data;
}

/** Wait for asynchronous custom-layer mesh uploads. */
async function waitForBufferUploads(uploads: number[][], expectedCount: number): Promise<void> {
  for (let attempt = 0; attempt < 2_000 && uploads.length < expectedCount; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.ok(
    uploads.length >= expectedCount,
    `expected at least ${expectedCount} WebGL buffer uploads`,
  );
}

async function waitForLogEntries(
  log: string[],
  entry: string,
  expectedCount: number,
): Promise<void> {
  for (let attempt = 0; attempt < 2_000; attempt += 1) {
    if (log.filter((value) => value === entry).length >= expectedCount) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.fail(`expected at least ${expectedCount} "${entry}" log entries`);
}

/** Create a protocol registry that records handlers for test tile requests. */
function createFakeTileProtocolHost() {
  const handlers = new Map<
    string,
    (request: { url: string }, abortController: AbortController) => Promise<{ data: ArrayBuffer }>
  >();
  const removed: string[] = [];
  const host: GridTileProtocolHost = {
    addProtocol(protocol, handler) {
      handlers.set(protocol, handler);
    },
    removeProtocol(protocol) {
      removed.push(protocol);
      handlers.delete(protocol);
    },
  };
  return { host, handlers, removed };
}

/** Connect a fake main-thread Worker to the package's worker message handler. */
function createGridWorker(): ProjectedGridWorker {
  const workerListeners = new Set<(event: ProjectedGridWorkerMessageEvent) => void>();
  const scopeListeners = new Set<(event: ProjectedGridWorkerMessageEvent) => void>();
  const scope: ProjectedGridWorkerScope = {
    addEventListener(_type, listener) {
      scopeListeners.add(listener);
    },
    postMessage(message) {
      for (const listener of [...workerListeners]) {
        listener({ data: message });
      }
    },
  };
  installProjectedGridWorker(scope);
  return {
    postMessage(message) {
      for (const listener of [...scopeListeners]) {
        listener({ data: message });
      }
    },
    addEventListener(_type, listener) {
      workerListeners.add(listener);
    },
    removeEventListener(_type, listener) {
      workerListeners.delete(listener);
    },
  };
}

test("adds a source and a line layer immediately when the style is loaded", () => {
  const fake = createFakeMap();
  addBBoxGrid(fake.map, { bbox: [0, 0, 1, 1], resolution: 0.5, paint: { "line-color": "#000" } });
  assert.deepEqual(fake.log, ["addSource", "addLayer"]);
  const layer = fake.layers.get("bboxgrid");
  if (!layer) {
    throw new Error("layer missing");
  }
  const paint = layer.paint as Record<string, unknown>;
  assert.equal(layer.type, "line");
  assert.equal(paint["line-color"], "#000");
  assert.ok("line-width" in paint, "default paint kept");
});

test("waits for style.load when the style JSON is not ready", () => {
  const fake = createFakeMap({ styleLoaded: false });
  addBBoxGrid(fake.map, { bbox: [0, 0, 1, 1], resolution: 0.5 });
  assert.deepEqual(fake.log, []);
  fake.fireStyleLoad();
  assert.deepEqual(fake.log, ["addSource", "addLayer"]);
});

test("adds immediately when style JSON is ready but source tiles are still loading", () => {
  const fake = createFakeMap({ styleLoaded: false, styleJsonLoaded: true });
  const handle = addBBoxGrid(fake.map, { bbox: [0, 0, 1, 1], resolution: 0.5 });
  assert.deepEqual(fake.log, ["addSource", "addLayer"]);

  handle.remove();
  const replacement = addBBoxGrid(fake.map, {
    id: "bboxgrid",
    bbox: [0, 0, 1, 1],
    resolution: 0.5,
  });
  assert.deepEqual(fake.log, [
    "addSource",
    "addLayer",
    "removeLayer",
    "removeSource",
    "addSource",
    "addLayer",
  ]);
  replacement.remove();
});

test("removing before style.load prevents a pending add", () => {
  const fake = createFakeMap({ styleLoaded: false });
  const handle = addBBoxGrid(fake.map, { bbox: [0, 0, 1, 1], resolution: 0.5 });

  handle.remove();
  fake.fireStyleLoad();

  assert.deepEqual(fake.log, []);
});

test("update reuses the source and swaps resolution for cells", () => {
  const fake = createFakeMap();
  const handle = addBBoxGrid(fake.map, { bbox: [0, 0, 1, 1], resolution: 0.5 });
  handle.update({ cells: [4, 4] });
  assert.equal(handle.grid.cols, 4);
  assert.deepEqual(fake.log, ["addSource", "addLayer", "setData"]);
  assert.equal(dataOf(fake).features.length, 10);
});

test("a bad update throws and leaves the map untouched", () => {
  const fake = createFakeMap();
  const handle = addBBoxGrid(fake.map, { bbox: [0, 0, 1, 1], resolution: 0.5 });
  assert.throws(() => handle.update({ resolution: -1 }), GridError);
  assert.equal(handle.grid.cols, 2);
  assert.deepEqual(fake.log, ["addSource", "addLayer"]);
});

test("update with paint restyles the existing layer", () => {
  const fake = createFakeMap();
  const handle = addBBoxGrid(fake.map, { bbox: [0, 0, 1, 1], resolution: 0.5 });
  handle.update({ paint: { "line-color": "#00f" } });
  assert.ok(fake.log.includes("setPaintProperty line-color"));
});

test("remove deletes layer and source; later updates draw nothing", () => {
  const fake = createFakeMap();
  const handle = addBBoxGrid(fake.map, { bbox: [0, 0, 1, 1], resolution: 0.5 });
  handle.remove();
  assert.equal(fake.layers.size + fake.sources.size, 0);
  handle.update({ resolution: 0.25 });
  assert.equal(fake.layers.size + fake.sources.size, 0);
});

test("fit: true calls fitBounds with padding", () => {
  const fake = createFakeMap();
  addBBoxGrid(fake.map, { bbox: [0, 1, 2, 3], resolution: 1, fit: true });
  assert.ok(fake.log.includes('fitBounds [[0,1],[2,3]] {"padding":40}'));
});

test("invalid options throw before touching the map", () => {
  const fake = createFakeMap();
  assert.throws(
    () => addBBoxGrid(fake.map, { bbox: [0, 0, 1, 1] } as unknown as AddGridOptions),
    GridError,
  );
  assert.deepEqual(fake.log, []);
});

test("viewport mode draws only the visible lines and follows the camera", () => {
  const fake = createFakeMap({ bounds: [1, 1, 3, 3] });
  const handle = addBBoxGrid(fake.map, {
    bbox: [0, 0, 80, 80],
    resolution: 1,
    viewport: { padding: 0 },
  });
  const first = dataOf(fake).features.length;
  assert.ok(first > 0 && first < 20, `expected a handful of lines, got ${first}`);

  fake.moveTo([50, 50, 60, 60]);
  const second = dataOf(fake);
  const xs = second.features
    .filter((f) => f.properties.axis === "x")
    .map((f) => f.geometry.coordinates[0][0]);
  assert.deepEqual(xs, [50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60]);

  handle.remove();
  assert.equal(fake.moveEndListeners.size, 0, "moveend listener removed");
});

test("viewport minSpacingPx thins geographic lines by grid-index multiples", () => {
  const fake = createFakeMap({ bounds: [0, 0, 1, 1], pixelsPerDegree: 100 });
  addBBoxGrid(fake.map, {
    bbox: [0, 0, 1, 1],
    resolution: 0.01,
    viewport: { padding: 0, minSpacingPx: 4 },
  });

  const data = dataOf(fake);
  for (const axis of ["x", "y"]) {
    const indices = data.features
      .filter((feature) => feature.properties.axis === axis)
      .map((feature) => Number(feature.properties.index));
    assert.ok(indices.length < 30, `expected pixel thinning on ${axis}`);
    assert.ok(
      indices.slice(1, -1).every((index, position) => {
        return index - indices[position] >= 4;
      }),
    );
    assert.ok(indices.includes(0));
    assert.ok(indices.includes(100));
  }
});

test("projected viewport minSpacingPx thins MultiLineString components", () => {
  const fake = createFakeMap({ bounds: [-1, -1, 1, 1], pixelsPerDegree: 100 });
  addProjectedGrid(fake.map, [-100_000, -100_000, 100_000, 100_000], {
    crs: "EPSG:3857",
    resolution: 1000,
    viewport: { padding: 0, minSpacingPx: 4 },
  });

  const data = dataOf(fake);
  assert.ok(data.features.length > 0);
  for (const feature of data.features) {
    assert.equal(feature.geometry.type, "MultiLineString");
    const indices = feature.properties.indices as number[];
    assert.ok(indices.length < 100);
    assert.ok(
      indices.slice(1, -1).every((index, position) => {
        return index - indices[position] >= 4;
      }),
    );
  }
});

test("viewport mode lifts the cell cap for lines", () => {
  const fake = createFakeMap({ bounds: [0, 0, 1, 1] });
  // 100 m cells over ~10 degrees is ~10 billion cells, far over the default cap.
  const handle = addBBoxGrid(fake.map, {
    bbox: [0, 0, 10, 10],
    resolution: 0.001,
    viewport: true,
  });
  assert.ok(handle.grid.cols > 5000);
  assert.ok(dataOf(fake).features.length > 2000);
});

test("viewport mode rejects cells mode", () => {
  const fake = createFakeMap();
  assert.throws(
    () =>
      addBBoxGrid(fake.map, {
        bbox: [0, 0, 1, 1],
        resolution: 0.5,
        mode: "cells",
        viewport: true,
      } as unknown as AddGridOptions),
    GridError,
  );
  assert.deepEqual(fake.log, []);
});

test("adds and removes a projected grid aligned to chart-CRS bounds", () => {
  const fake = createFakeMap();
  const handle = addProjectedGrid(fake.map, [-1000, 0, 1000, 2000], {
    resolution: 500,
    crs: "+proj=tmerc +lat_0=49 +lon_0=-2 +k=0.9996012717 +x_0=400000 +y_0=-100000 +ellps=airy +datum=OSGB36 +units=m +no_defs",
  });

  assert.equal(dataOf(fake).features.length, 2);
  assert.deepEqual(fake.log, ["addSource", "addLayer"]);
  handle.remove();
  assert.equal(fake.layers.size + fake.sources.size, 0);
});

test("projected viewport grids thin on the origin-aligned lattice and skip unchanged views", () => {
  const fake = createFakeMap({ bounds: [-1, -1, 1, 1] });
  const handle = addProjectedGrid(fake.map, [-1_000_000, -1_000_000, 1_000_000, 1_000_000], {
    crs: "EPSG:3857",
    resolution: 1000,
    maxLines: 1,
    viewport: { padding: 0, maxLines: 10 },
  });
  const features = dataOf(fake).features;
  assert.ok(features.length <= 2);
  for (const feature of features) {
    const indices = feature.properties.indices as number[];
    assert.ok(indices.every((index) => index % 45 === 0));
    assert.ok(feature.geometry.type === "MultiLineString");
    if (feature.geometry.type === "MultiLineString") {
      assert.ok(feature.geometry.coordinates.every((segment) => segment.length === 2));
    }
  }

  const updateCount = fake.log.filter((entry) => entry === "setData").length;
  fake.moveTo([-1, -1, 1, 1]);
  assert.equal(fake.log.filter((entry) => entry === "setData").length, updateCount);
  fake.moveTo([10, 10, 12, 12]);
  assert.equal(fake.log.filter((entry) => entry === "setData").length, updateCount + 1);
  handle.remove();
});

test("projected grid handles show, hide and update layer settings in place", () => {
  const fake = createFakeMap();
  const handle = addProjectedGrid(fake.map, [-1000, -1000, 1000, 1000], {
    crs: "EPSG:3857",
    resolution: 500,
  });
  handle.hide();
  handle.show();
  handle.update({ paint: { "line-color": "#00f" }, minzoom: 2, maxzoom: 8, slot: "middle" });
  handle.update({ beforeId: "labels" });
  assert.ok(fake.log.includes("setLayoutProperty visibility"));
  assert.ok(fake.log.includes("setLayerZoomRange 2 8"));
  assert.ok(fake.log.includes("setSlot middle"));
  assert.ok(fake.log.includes("moveLayer labels"));
  assert.equal(fake.log.filter((entry) => entry === "setData").length, 0);
});

test("accepts GDAL transform input and derives raster alignment", () => {
  const fake = createFakeMap();
  const handle = addProjectedGrid(
    fake.map,
    { affine_transform: [-1000, 200, 0, 2000, 0, -500], shape: [4, 10] },
    { crs: "EPSG:3857" },
  );
  assert.equal(dataOf(fake).features.length, 2);
  const x = dataOf(fake).features.find((feature) => feature.properties.axis === "x");
  assert.ok(x && x.geometry.type === "MultiLineString");
  assert.deepEqual(x.properties.indices, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  handle.remove();
});

test("tile-pixel helper derives Web Mercator pixel resolution", () => {
  const fake = createFakeMap();
  const handle = addTilePixelGrid(
    fake.map,
    [-20_037_508.342789244, -20_037_508.342789244, 20_037_508.342789244, 20_037_508.342789244],
    { zoom: 0 },
  );
  const features = dataOf(fake).features;
  assert.equal(features.length, 2);
  assert.ok(features.every((feature) => feature.geometry.type === "MultiLineString"));
  assert.ok(
    features.every((feature) => {
      const indices = feature.properties.indices;
      return (
        Array.isArray(indices) && indices.length === 257 && indices[0] === 0 && indices[256] === 256
      );
    }),
  );
  handle.remove();
});

test("shader bbox grid renders with a custom WebGL layer", () => {
  const fake = createFakeMap({ projection: "mercator" });
  const handle = addShaderBBoxGrid(fake.map, {
    bbox: [-2, 50, 2, 54],
    resolution: 0.1,
    lineColor: "#0af",
  });
  assert.equal(handle.renderer, "webgl");
  const rawLayer = fake.layers.get("bboxgrid");
  assert.ok(rawLayer);
  if (!rawLayer) {
    throw new Error("custom shader layer missing");
  }
  const layer = rawLayer as unknown as {
    type: string;
    renderingMode: string;
    onAdd(map: unknown, gl: unknown): void;
    render(gl: unknown, matrix: number[]): void;
    renderToTile(gl: unknown, tile: { z: number; x: number; y: number }): void;
    shouldRerenderTiles(): boolean;
    onRemove(map: unknown, gl: unknown): void;
  };
  assert.equal(layer.type, "custom");
  assert.equal(layer.renderingMode, "2d");
  const webgl = createFakeWebGLContext();
  layer.onAdd(fake.map, webgl.context);
  assert.ok(webgl.shaderSources.some((source) => source.startsWith("#version 300 es")));
  assert.ok(webgl.shaderSources.some((source) => source.includes("out vec4 fragColor")));
  layer.render(webgl.context, new Array(16).fill(0));
  assert.equal(webgl.drawCalls(), 1);
  assert.equal(webgl.bufferUploads[0].length % 13, 0);
  assert.ok(webgl.bufferUploads[0].every(Number.isFinite));
  layer.renderToTile(webgl.context, { z: 2, x: 1, y: 2 });
  assert.deepEqual(webgl.uniform3Values.get("u_tile"), [1, 2, 4]);
  assert.equal(webgl.drawVertexCounts()[1], 6);
  assert.equal(webgl.bufferUploads[2].length, 6 * 13);
  assert.equal(layer.shouldRerenderTiles(), false);
  assert.equal(fake.contextRestoredListeners.size, 1);
  handle.update({ lineColor: "#f00", lineWidth: 2 });
  assert.equal(layer.shouldRerenderTiles(), true);
  assert.equal(layer.shouldRerenderTiles(), false);
  layer.render(webgl.context, new Array(16).fill(0));
  assert.deepEqual(webgl.uniform4Values.get("u_color"), [1, 0, 0, 1]);
  assert.ok(fake.log.includes("triggerRepaint"));
  handle.remove();
  assert.equal(fake.layers.has("bboxgrid"), false);
  assert.equal(fake.contextRestoredListeners.size, 0);
  layer.onRemove(fake.map, webgl.context);
});

test("shader projected grids keep fine-resolution alignment relative to the bounds origin", () => {
  const fake = createFakeMap({ projection: "mercator" });
  const handle = addShaderProjectedGrid(fake.map, [400_000, 100_000, 500_000, 200_000], {
    crs: "EPSG:3857",
    resolution: 4.78,
    origin: [399_990, 99_990],
  });
  const rawLayer = fake.layers.get("bboxgrid");
  assert.ok(rawLayer);
  if (!rawLayer) throw new Error("custom shader layer missing");
  const layer = rawLayer as unknown as {
    onAdd(map: unknown, gl: unknown): void;
    render(gl: unknown, matrix: number[]): void;
  };
  const webgl = createFakeWebGLContext();
  layer.onAdd(fake.map, webgl.context);
  layer.render(
    webgl.context,
    Array.from({ length: 16 }, (_, index) => (index % 5 === 0 ? 1 : 0)),
  );
  const originPhase = (origin: number, anchor: number, step: number) => {
    const value = (anchor - origin) / step;
    return value - Math.floor(value);
  };
  assert.deepEqual(webgl.uniform2Values.get("u_origin"), [
    originPhase(399_990, 450_000, 4.78),
    originPhase(99_990, 150_000, 4.78),
  ]);
  assert.ok(Math.abs(webgl.matrixUploads[0][12] - (450_000 / 40_075_016.685_578_49 + 0.5)) < 1e-6);
  assert.ok(Math.abs(webgl.matrixUploads[0][13] - (0.5 - 150_000 / 40_075_016.685_578_49)) < 1e-6);
  assert.equal(webgl.bufferUploads[0].length % 13, 0);
  assert.ok(webgl.bufferUploads[0].every(Number.isFinite));
  handle.remove();
});

test("projected WebGL line meshes render in Mapbox's draped tile coordinates", () => {
  const fake = createFakeMap({ projection: "mercator" });
  const handle = addShaderProjectedGrid(fake.map, [-100_000, -100_000, 100_000, 100_000], {
    crs: "EPSG:3857",
    resolution: 50_000,
    maxLines: 100,
  });
  const rawLayer = fake.layers.get("bboxgrid");
  assert.ok(rawLayer);
  if (!rawLayer) throw new Error("custom shader layer missing");
  const layer = rawLayer as unknown as {
    onAdd(map: unknown, gl: unknown): void;
    renderToTile(gl: unknown, tile: { z: number; x: number; y: number }): void;
  };
  const webgl = createFakeWebGLContext();
  layer.onAdd(fake.map, webgl.context);
  layer.renderToTile(webgl.context, { z: 2, x: 0, y: 0 });
  assert.equal(webgl.drawCalls(), 0);
  layer.renderToTile(webgl.context, { z: 0, x: 0, y: 0 });
  assert.equal(webgl.drawCalls(), 1);
  assert.deepEqual(webgl.uniform3Values.get("u_tile"), [0, 0, 1]);
  assert.equal(webgl.drawVertexCounts()[0], webgl.bufferUploads[0].length / 11);
  handle.remove();
});

test("shader tile-pixel helper derives Web Mercator origin and resolution", () => {
  const fake = createFakeMap({ projection: "mercator" });
  const helper = addShaderTilePixelGrid(fake.map, [-100_000, -100_000, 100_000, 100_000], {
    zoom: 2,
    tileSize: 512,
  });
  assert.equal(helper.renderer, "webgl");
  const rawLayer = fake.layers.get("bboxgrid");
  assert.ok(rawLayer);
  if (!rawLayer) throw new Error("custom shader layer missing");
  const layer = rawLayer as unknown as {
    onAdd(map: unknown, gl: unknown): void;
    render(gl: unknown, matrix: number[]): void;
  };
  const webgl = createFakeWebGLContext();
  layer.onAdd(fake.map, webgl.context);
  layer.render(webgl.context, new Array(16).fill(0));
  assert.deepEqual(webgl.uniform2Values.get("u_steps"), [
    40_075_016.685_578_49 / (512 * 2 ** 2),
    40_075_016.685_578_49 / (512 * 2 ** 2),
  ]);
  assert.deepEqual(webgl.uniform2Values.get("u_origin"), [0, 0]);
  helper.remove();
});

test("shader layer handles update zoom, slot and placement settings", () => {
  const fake = createFakeMap({ projection: "mercator", zoom: 8 });
  const handle = addShaderBBoxGrid(fake.map, {
    bbox: [-2, 50, 2, 54],
    resolution: 0.1,
    minzoom: 5,
    maxzoom: 10,
    slot: "middle",
  });
  const rawLayer = fake.layers.get("bboxgrid");
  assert.ok(rawLayer);
  if (!rawLayer) throw new Error("custom shader layer missing");
  const layer = rawLayer as unknown as {
    onAdd(map: unknown, gl: unknown): void;
    render(gl: unknown, matrix: number[]): void;
  };
  const webgl = createFakeWebGLContext();
  layer.onAdd(fake.map, webgl.context);
  layer.render(webgl.context, new Array(16).fill(0));
  assert.equal(webgl.drawCalls(), 1);
  handle.update({ minzoom: 9, maxzoom: 11, slot: "top", beforeId: "labels" });
  assert.ok(fake.log.includes("setSlot top"));
  assert.ok(fake.log.includes("moveLayer labels"));
  layer.render(webgl.context, new Array(16).fill(0));
  assert.equal(webgl.drawCalls(), 1, "new minzoom suppresses drawing at zoom 8");
  handle.remove();
});

test("shader bbox grid renders directly on the globe with Mapbox projection data", () => {
  const fake = createFakeMap({ projection: "globe" });
  const handle = addShaderBBoxGrid(fake.map, {
    bbox: [-2, 50, 2, 54],
    resolution: 1,
  });
  assert.equal(handle.renderer, "webgl");
  const rawLayer = fake.layers.get("bboxgrid");
  assert.ok(rawLayer);
  if (!rawLayer) throw new Error("custom shader layer missing");
  const layer = rawLayer as unknown as {
    onAdd(map: unknown, gl: unknown): void;
    render(
      gl: unknown,
      matrix: number[],
      projection: { name: string },
      projectionToMercatorMatrix: number[],
      transition: number,
      centerInMercator: number[],
      pixelsPerMeterRatio: number,
      renderParameters: { globeClippingPlane: [number, number, number, number] },
    ): void;
  };
  const webgl = createFakeWebGLContext();
  layer.onAdd(fake.map, webgl.context);
  const identity = Array.from({ length: 16 }, (_, index) => (index % 5 === 0 ? 1 : 0));
  layer.render(webgl.context, identity, { name: "globe" }, identity, 0.25, [0, 0, 0], 1, {
    globeClippingPlane: [0, 0, 1, 0],
  });
  assert.equal(webgl.drawCalls(), 1);
  assert.equal(webgl.uniform1Values.get("u_transition"), 0.25);
  assert.equal(webgl.uniform1Values.get("u_globe_clipping_active"), 1);
  assert.equal(webgl.matrixUploads.length, 2);
  assert.notDeepEqual(webgl.matrixUploads[0], webgl.matrixUploads[1]);
  handle.remove();

  const polarMap = createFakeMap({ projection: "globe" });
  const polarGrid = addShaderBBoxGrid(polarMap.map, {
    bbox: [-1, 85, 1, 90],
    resolution: 1,
  });
  const polarLayer = polarMap.layers.get("bboxgrid") as unknown as {
    onAdd(map: unknown, gl: unknown): void;
  };
  const polarWebgl = createFakeWebGLContext();
  polarLayer.onAdd(polarMap.map, polarWebgl.context);
  const radius = 8192 / (2 * Math.PI);
  const toEcef = (longitude: number, latitude: number): [number, number, number] => {
    const longitudeRadians = (longitude * Math.PI) / 180;
    const latitudeRadians = (latitude * Math.PI) / 180;
    return [
      Math.cos(latitudeRadians) * Math.sin(longitudeRadians) * radius,
      -Math.sin(latitudeRadians) * radius,
      Math.cos(latitudeRadians) * Math.cos(longitudeRadians) * radius,
    ];
  };
  const point = toEcef(-1, 85);
  const reference = toEcef(0, 87.5);
  assert.equal(polarWebgl.bufferUploads[0][11], -1);
  assert.equal(polarWebgl.bufferUploads[0][12], -2.5);
  for (let axis = 0; axis < 3; axis += 1) {
    assert.ok(
      Math.abs(polarWebgl.bufferUploads[0][5 + axis] - (point[axis] - reference[axis])) < 1e-4,
    );
  }
  polarGrid.remove();
});

test("shader projected grids support EPSG:3857 and arbitrary projected CRSs", () => {
  const mercator = createFakeMap({ projection: "mercator" });
  const shader = addShaderProjectedGrid(mercator.map, [-100_000, -100_000, 100_000, 100_000], {
    crs: "EPSG:3857",
    resolution: 10_000,
  });

  assert.equal(shader.renderer, "webgl");
  assert.equal(mercator.layers.get("bboxgrid")?.type, "custom");
  shader.remove();

  const otherCrs = createFakeMap({ projection: "mercator" });
  const fallback = addShaderProjectedGrid(otherCrs.map, [400_000, 100_000, 500_000, 200_000], {
    crs: "EPSG:32631",
    resolution: 20_000,
  });
  assert.equal(fallback.renderer, "webgl");
  const rawLayer = otherCrs.layers.get("bboxgrid");
  assert.equal(rawLayer?.type, "custom");
  if (!rawLayer) {
    throw new Error("custom projected shader layer missing");
  }
  const layer = rawLayer as unknown as {
    onAdd(map: unknown, gl: unknown): void;
    render(gl: unknown, matrix: number[]): void;
    onRemove(map: unknown, gl: unknown): void;
  };
  const webgl = createFakeWebGLContext();
  layer.onAdd(otherCrs.map, webgl.context);
  assert.ok(webgl.shaderSources.some((source) => source.includes("a_other")));
  assert.equal(webgl.bufferUploads[0].length % 11, 0);
  assert.ok(webgl.bufferUploads[0].every(Number.isFinite));
  layer.render(webgl.context, new Array(16).fill(0));
  assert.equal(webgl.drawCalls(), 1);
  assert.equal(webgl.drawVertexCounts()[0], webgl.bufferUploads[0].length / 11);
  fallback.remove();
  layer.onRemove(otherCrs.map, webgl.context);

  const globe = createFakeMap({ projection: "globe" });
  const globeGrid = addShaderProjectedGrid(globe.map, [400_000, 100_000, 500_000, 200_000], {
    crs: "EPSG:32631",
    resolution: 20_000,
  });
  assert.equal(globeGrid.renderer, "webgl");
  const globeLayer = globe.layers.get("bboxgrid");
  assert.ok(globeLayer);
  if (!globeLayer) throw new Error("custom globe projected layer missing");
  const globeWebgl = createFakeWebGLContext();
  const globeCustomLayer = globeLayer as unknown as {
    onAdd(map: unknown, gl: unknown): void;
    render(
      gl: unknown,
      matrix: number[],
      projection: { name: string },
      projectionToMercatorMatrix: number[],
      transition: number,
      centerInMercator: number[],
      pixelsPerMeterRatio: number,
      renderParameters: { globeClippingPlane: [number, number, number, number] },
    ): void;
  };
  globeCustomLayer.onAdd(globe.map, globeWebgl.context);
  const identity = Array.from({ length: 16 }, (_, index) => (index % 5 === 0 ? 1 : 0));
  globeCustomLayer.render(
    globeWebgl.context,
    identity,
    { name: "globe" },
    identity,
    0,
    [0, 0, 0],
    1,
    { globeClippingPlane: [0, 0, 1, 0] },
  );
  assert.equal(globeWebgl.drawCalls(), 1);
  assert.equal(globeWebgl.drawVertexCounts()[0], globeWebgl.bufferUploads[0].length / 11);
  assert.equal(globeWebgl.uniform1Values.get("u_globe_clipping_active"), 1);
  globeGrid.remove();
});

test("tile-snapped shader edges match nearest-neighbour tile-pixel cell changes", async () => {
  const mapOptions = {
    projection: "mercator",
    zoom: 10,
    bounds: [-180, -85, 180, 85] as BBox,
  };
  const fake = createFakeMap(mapOptions);
  const handle = addShaderTileSnappedGrid(fake.map, {
    crs: "EPSG:3857",
    affine_transform: [
      -20_037_508.342789244, 10_018_754.171394622, 0, 20_037_508.342789244, 0,
      -10_018_754.171394622,
    ],
    shape: [4, 4],
    zoom: 0,
    tileSize: 4,
    resampling: "nearest",
  });
  assert.equal(handle.renderer, "webgl");
  const rawLayer = fake.layers.get("bboxgrid");
  if (!rawLayer) throw new Error("custom tile-snapped shader layer missing");
  const layer = rawLayer as unknown as {
    onAdd(map: unknown, gl: unknown): void;
    onRemove(map: unknown, gl: unknown): void;
  };
  const webgl = createFakeWebGLContext();
  layer.onAdd(fake.map, webgl.context);
  assert.equal(webgl.bufferUploads.length, 1, "mesh tracing yields before its first update");
  await waitForBufferUploads(webgl.bufferUploads, 2);
  const initial = webgl.bufferUploads[1];
  assert.equal(initial.length % 66, 0);

  const endpoints = new Set<string>();
  for (let offset = 0; offset < initial.length; offset += 66) {
    const start = [initial[offset], initial[offset + 1]];
    const end = [initial[offset + 22], initial[offset + 23]];
    const ordered = [start, end].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    endpoints.add(
      ordered
        .flat()
        .map((value) => value.toFixed(5))
        .join(","),
    );
  }
  const expected = new Set<string>();
  for (let edge = 1; edge < 4; edge += 1) {
    const position = edge / 4 - 0.5;
    expected.add([position, -0.5, position, 0.5].map((value) => value.toFixed(5)).join(","));
    expected.add([-0.5, position, 0.5, position].map((value) => value.toFixed(5)).join(","));
  }
  assert.deepEqual(endpoints, expected);

  const globe = createFakeMap({ ...mapOptions, projection: "globe" });
  const globeHandle = addShaderTileSnappedGrid(globe.map, {
    crs: "EPSG:3857",
    affine_transform: [
      -20_037_508.342789244, 10_018_754.171394622, 0, 20_037_508.342789244, 0,
      -10_018_754.171394622,
    ],
    shape: [4, 4],
    zoom: 0,
    tileSize: 4,
  });
  const globeLayer = globe.layers.get("bboxgrid");
  if (!globeLayer) throw new Error("custom globe tile-snapped layer missing");
  const globeWebgl = createFakeWebGLContext();
  (globeLayer as unknown as { onAdd(map: unknown, gl: unknown): void }).onAdd(
    globe.map,
    globeWebgl.context,
  );
  await waitForBufferUploads(globeWebgl.bufferUploads, 2);
  assert.deepEqual(globeWebgl.bufferUploads[1], initial);

  let repaintCount = fake.log.filter((entry) => entry === "triggerRepaint").length;
  fake.zoomTo(14);
  await waitForLogEntries(fake.log, "triggerRepaint", ++repaintCount);
  assert.equal(webgl.bufferUploads.length, 2, "cached geometry avoids redundant GPU uploads");
  fake.zoomTo(18);
  await waitForLogEntries(fake.log, "triggerRepaint", ++repaintCount);
  assert.equal(webgl.bufferUploads.length, 2, "cached geometry remains unchanged at other zooms");
  handle.remove();
  layer.onRemove(fake.map, webgl.context);
  globeHandle.remove();
  (globeLayer as unknown as { onRemove(map: unknown, gl: unknown): void }).onRemove(
    globe.map,
    globeWebgl.context,
  );
});

test("tile-snapped interpolation preserves exact projected pixel classifications", async () => {
  const worldSize = 40_075_016.68557849;
  const halfWorld = worldSize / 2;
  const tileSize = 64;
  const zoom = 16;
  const affine: [number, number, number, number, number, number] = [
    499_999.3, 20, 0, 5_500_001.2, 0, -20,
  ];
  const shape: [number, number] = [64, 64];
  const toMercator = proj4("EPSG:32630", "EPSG:3857");
  const toChart = proj4("EPSG:3857", "EPSG:32630");
  const center: [number, number] = [
    affine[0] + (shape[1] * affine[1]) / 2,
    affine[3] + (shape[0] * affine[5]) / 2,
  ];
  const [longitude, latitude] = proj4("EPSG:32630", "EPSG:4326").forward(center);
  const fake = createFakeMap({
    zoom: 10,
    bounds: [longitude - 0.001, latitude - 0.001, longitude + 0.001, latitude + 0.001],
  });
  const handle = addShaderTileSnappedGrid(fake.map, {
    crs: "EPSG:32630",
    affine_transform: affine,
    shape,
    zoom,
    tileSize,
    minZoom: 0,
    maxTiles: 1,
  });
  const rawLayer = fake.layers.get("bboxgrid");
  if (!rawLayer) throw new Error("custom projected tile-snapped layer missing");
  const webgl = createFakeWebGLContext();
  (rawLayer as unknown as { onAdd(map: unknown, gl: unknown): void }).onAdd(
    fake.map,
    webgl.context,
  );
  await waitForBufferUploads(webgl.bufferUploads, 2);

  const mercatorBounds = [
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];
  const sourcePoint = (column: number, row: number): [number, number] => [
    affine[0] + column * affine[1] + row * affine[2],
    affine[3] + column * affine[4] + row * affine[5],
  ];
  for (let edge = 0; edge < 4; edge += 1) {
    for (let step = 0; step <= 32; step += 1) {
      const fraction = step / 32;
      const [column, row] =
        edge === 0
          ? [shape[1] * fraction, 0]
          : edge === 1
            ? [shape[1], shape[0] * fraction]
            : edge === 2
              ? [shape[1] * (1 - fraction), shape[0]]
              : [0, shape[0] * (1 - fraction)];
      const point = toMercator.forward(sourcePoint(column, row));
      mercatorBounds[0] = Math.min(mercatorBounds[0], point[0]);
      mercatorBounds[1] = Math.min(mercatorBounds[1], point[1]);
      mercatorBounds[2] = Math.max(mercatorBounds[2], point[0]);
      mercatorBounds[3] = Math.max(mercatorBounds[3], point[1]);
    }
  }
  const anchorX = (mercatorBounds[0] + mercatorBounds[2] + worldSize) / (2 * worldSize);
  const anchorY = (worldSize - mercatorBounds[1] - mercatorBounds[3]) / (2 * worldSize);
  const tileWorldPixels = tileSize * 2 ** zoom;
  const centerMercator = toMercator.forward(center);
  const tileX = Math.floor(
    (((centerMercator[0] + halfWorld) / worldSize) * tileWorldPixels) / tileSize,
  );
  const tileY = Math.floor(
    (((halfWorld - centerMercator[1]) / worldSize) * tileWorldPixels) / tileSize,
  );
  const cells: number[][] = [];
  for (let row = 0; row <= tileSize; row += 1) {
    cells[row] = [];
    for (let column = 0; column <= tileSize; column += 1) {
      const globalX = tileX * tileSize + column;
      const globalY = tileY * tileSize + row;
      const mercatorPoint: [number, number] = [
        ((globalX + 0.5) / tileWorldPixels) * worldSize - halfWorld,
        halfWorld - ((globalY + 0.5) / tileWorldPixels) * worldSize,
      ];
      const [x, y] = toChart.forward(mercatorPoint);
      const cellColumn = Math.floor((x - affine[0]) / affine[1]);
      const cellRow = Math.floor((y - affine[3]) / affine[5]);
      cells[row][column] =
        cellColumn >= 0 && cellColumn < shape[1] && cellRow >= 0 && cellRow < shape[0]
          ? cellRow * shape[1] + cellColumn
          : -1;
    }
  }
  const expected = new Set<string>();
  for (let row = 0; row < tileSize; row += 1) {
    for (let edgeX = 1; edgeX <= tileSize; edgeX += 1) {
      if (
        cells[row][edgeX - 1] >= 0 &&
        cells[row][edgeX] >= 0 &&
        cells[row][edgeX - 1] !== cells[row][edgeX]
      ) {
        expected.add(`v:${edgeX}:${row}`);
      }
    }
    for (let column = 0; column < tileSize; column += 1) {
      if (
        cells[row][column] >= 0 &&
        cells[row + 1][column] >= 0 &&
        cells[row][column] !== cells[row + 1][column]
      ) {
        expected.add(`h:${column}:${row + 1}`);
      }
    }
  }
  const actual = new Set<string>();
  const vertices = webgl.bufferUploads[1];
  const appendActual = (startX: number, startY: number, endX: number, endY: number): void => {
    if (Math.abs(startX - endX) < 1e-3) {
      const x = Math.round((startX + endX) / 2);
      for (
        let y = Math.round(Math.min(startY, endY));
        y < Math.round(Math.max(startY, endY));
        y += 1
      ) {
        actual.add(`v:${x}:${y}`);
      }
    } else {
      const y = Math.round((startY + endY) / 2);
      for (
        let x = Math.round(Math.min(startX, endX));
        x < Math.round(Math.max(startX, endX));
        x += 1
      ) {
        actual.add(`h:${x}:${y}`);
      }
    }
  };
  for (let offset = 0; offset < vertices.length; offset += 66) {
    appendActual(
      (vertices[offset] + anchorX) * tileWorldPixels - tileX * tileSize,
      (vertices[offset + 1] + anchorY) * tileWorldPixels - tileY * tileSize,
      (vertices[offset + 22] + anchorX) * tileWorldPixels - tileX * tileSize,
      (vertices[offset + 23] + anchorY) * tileWorldPixels - tileY * tileSize,
    );
  }
  assert.deepEqual(actual, expected);
  handle.remove();
  (rawLayer as unknown as { onRemove(map: unknown, gl: unknown): void }).onRemove(
    fake.map,
    webgl.context,
  );
});

test("tile-snapped gdal-approx uses midpoint-checked source-pixel interpolation", async () => {
  const worldSize = 40_075_016.68557849;
  const halfWorld = worldSize / 2;
  const tileSize = 64;
  const zoom = 7;
  const affine: [number, number, number, number, number, number] = [
    600_000, 7_450, 0, 5_500_000, 0, -7_450,
  ];
  const shape: [number, number] = [64, 64];
  const toMercator = proj4("EPSG:32630", "EPSG:3857");
  const toChart = proj4("EPSG:3857", "EPSG:32630");
  const center: [number, number] = [
    affine[0] + (shape[1] * affine[1]) / 2,
    affine[3] + (shape[0] * affine[5]) / 2,
  ];
  const [longitude, latitude] = proj4("EPSG:32630", "EPSG:4326").forward(center);
  const fake = createFakeMap({
    zoom: 10,
    bounds: [longitude - 0.001, latitude - 0.001, longitude + 0.001, latitude + 0.001],
  });
  const handle = addShaderTileSnappedGrid(fake.map, {
    crs: "EPSG:32630",
    affine_transform: affine,
    shape,
    zoom,
    tileSize,
    minZoom: 0,
    maxTiles: 1,
  });
  const rawLayer = fake.layers.get("bboxgrid");
  if (!rawLayer) throw new Error("custom GDAL-approx tile-snapped layer missing");
  const webgl = createFakeWebGLContext();
  (rawLayer as unknown as { onAdd(map: unknown, gl: unknown): void }).onAdd(
    fake.map,
    webgl.context,
  );
  await waitForBufferUploads(webgl.bufferUploads, 2);

  const tileWorldPixels = tileSize * 2 ** zoom;
  const centerMercator = toMercator.forward(center);
  const tileX = Math.floor(
    (((centerMercator[0] + halfWorld) / worldSize) * tileWorldPixels) / tileSize,
  );
  const tileY = Math.floor(
    (((halfWorld - centerMercator[1]) / worldSize) * tileWorldPixels) / tileSize,
  );
  const determinant = affine[1] * affine[5];
  const toSourcePixel = (column: number, row: number): [number, number] => {
    const globalX = tileX * tileSize + column;
    const globalY = tileY * tileSize + row;
    const mercatorPoint: [number, number] = [
      ((globalX + 0.5) / tileWorldPixels) * worldSize - halfWorld,
      halfWorld - ((globalY + 0.5) / tileWorldPixels) * worldSize,
    ];
    const [x, y] = toChart.forward(mercatorPoint);
    return [
      (affine[5] * (x - affine[0])) / determinant,
      (affine[1] * (y - affine[3])) / determinant,
    ];
  };
  const cells: number[][] = [];
  let interpolatedRows = 0;
  let subdividedRows = 0;
  const last = tileSize - 1;
  for (let row = 0; row <= tileSize; row += 1) {
    type Pixel = [number, number];
    const spans: { start: number; end: number; first: Pixel; last: Pixel }[] = [];
    const appendSpan = (start: number, end: number, first: Pixel, endPixel: Pixel): void => {
      if (end - start <= 1) {
        spans.push({ start, end, first, last: endPixel });
        return;
      }
      const middle = start + Math.floor((end - start) / 2);
      const middlePixel = toSourcePixel(middle, row);
      const ratio = (middle - start) / (end - start);
      const error =
        Math.abs(middlePixel[0] - (first[0] + (endPixel[0] - first[0]) * ratio)) +
        Math.abs(middlePixel[1] - (first[1] + (endPixel[1] - first[1]) * ratio));
      if (error > 0.125) {
        appendSpan(start, middle, first, middlePixel);
        appendSpan(middle, end, middlePixel, endPixel);
      } else {
        spans.push({ start, end, first, last: endPixel });
      }
    };
    if (last > 0) {
      appendSpan(0, last, toSourcePixel(0, row), toSourcePixel(last, row));
    }
    if (spans.some((span) => span.end - span.start > 1)) interpolatedRows += 1;
    if (spans.length > 1) subdividedRows += 1;
    cells[row] = [];
    let spanIndex = 0;
    for (let column = 0; column <= tileSize; column += 1) {
      let point: [number, number];
      if (column === tileSize || last === 0) {
        point = toSourcePixel(column, row);
      } else {
        while (spanIndex < spans.length - 1 && column > spans[spanIndex].end) {
          spanIndex += 1;
        }
        const span = spans[spanIndex];
        const fraction = (column - span.start) / (span.end - span.start);
        point = [
          span.first[0] + (span.last[0] - span.first[0]) * fraction,
          span.first[1] + (span.last[1] - span.first[1]) * fraction,
        ];
      }
      const cellColumn = Math.floor(point[0] + 1e-10);
      const cellRow = Math.floor(point[1] + 1e-10);
      cells[row][column] =
        cellColumn >= 0 && cellColumn < shape[1] && cellRow >= 0 && cellRow < shape[0]
          ? cellRow * shape[1] + cellColumn
          : -1;
    }
  }
  assert.ok(
    interpolatedRows > 0,
    `fixture should exercise interpolation (${interpolatedRows}/${subdividedRows})`,
  );
  assert.ok(subdividedRows > 0, "fixture should exercise recursive span subdivision");

  const expectedEdges = new Set<string>();
  for (let edgeX = 1; edgeX <= tileSize; edgeX += 1) {
    for (let row = 0; row < tileSize; row += 1) {
      if (
        cells[row][edgeX - 1] >= 0 &&
        cells[row][edgeX] >= 0 &&
        cells[row][edgeX - 1] !== cells[row][edgeX]
      ) {
        expectedEdges.add(`v:${edgeX}:${row}`);
      }
    }
  }
  for (let row = 0; row < tileSize; row += 1) {
    for (let column = 0; column < tileSize; column += 1) {
      if (
        cells[row][column] >= 0 &&
        cells[row + 1][column] >= 0 &&
        cells[row][column] !== cells[row + 1][column]
      ) {
        expectedEdges.add(`h:${column}:${row + 1}`);
      }
    }
  }
  const mercatorBounds = [
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];
  const sourcePoint = (column: number, row: number): [number, number] => [
    affine[0] + column * affine[1],
    affine[3] + row * affine[5],
  ];
  for (let edge = 0; edge < 4; edge += 1) {
    for (let step = 0; step <= 32; step += 1) {
      const fraction = step / 32;
      const [column, row] =
        edge === 0
          ? [shape[1] * fraction, 0]
          : edge === 1
            ? [shape[1], shape[0] * fraction]
            : edge === 2
              ? [shape[1] * (1 - fraction), shape[0]]
              : [0, shape[0] * (1 - fraction)];
      const point = toMercator.forward(sourcePoint(column, row));
      mercatorBounds[0] = Math.min(mercatorBounds[0], point[0]);
      mercatorBounds[1] = Math.min(mercatorBounds[1], point[1]);
      mercatorBounds[2] = Math.max(mercatorBounds[2], point[0]);
      mercatorBounds[3] = Math.max(mercatorBounds[3], point[1]);
    }
  }
  const anchorX = (mercatorBounds[0] + mercatorBounds[2] + worldSize) / (2 * worldSize);
  const anchorY = (worldSize - mercatorBounds[1] - mercatorBounds[3]) / (2 * worldSize);
  const actualEdges = new Set<string>();
  const vertices = webgl.bufferUploads[1];
  const appendActual = (startX: number, startY: number, endX: number, endY: number): void => {
    if (Math.abs(startX - endX) < 1e-3) {
      const x = Math.round((startX + endX) / 2);
      for (
        let y = Math.round(Math.min(startY, endY));
        y < Math.round(Math.max(startY, endY));
        y += 1
      ) {
        actualEdges.add(`v:${x}:${y}`);
      }
    } else {
      const y = Math.round((startY + endY) / 2);
      for (
        let x = Math.round(Math.min(startX, endX));
        x < Math.round(Math.max(startX, endX));
        x += 1
      ) {
        actualEdges.add(`h:${x}:${y}`);
      }
    }
  };
  for (let offset = 0; offset < vertices.length; offset += 66) {
    appendActual(
      (vertices[offset] + anchorX) * tileWorldPixels - tileX * tileSize,
      (vertices[offset + 1] + anchorY) * tileWorldPixels - tileY * tileSize,
      (vertices[offset + 22] + anchorX) * tileWorldPixels - tileX * tileSize,
      (vertices[offset + 23] + anchorY) * tileWorldPixels - tileY * tileSize,
    );
  }
  assert.deepEqual(actualEdges, expectedEdges);
  handle.remove();
  (rawLayer as unknown as { onRemove(map: unknown, gl: unknown): void }).onRemove(
    fake.map,
    webgl.context,
  );
});

test("tile-snapped shader respects cropped transforms and awkward affine origins", async () => {
  const fake = createFakeMap({ bounds: [-180, -85, 180, 85] });
  const handle = addShaderTileSnappedGrid(fake.map, {
    crs: "EPSG:3857",
    affine_transform: [
      -15_028_131.0 + 7,
      10_018_754.171394622,
      0,
      5_009_377.0 + 2,
      0,
      -10_018_754.171394622,
    ],
    shape: [2, 2],
    zoom: 0,
    tileSize: 4,
  });
  const rawLayer = fake.layers.get("bboxgrid");
  if (!rawLayer) throw new Error("custom cropped tile-snapped layer missing");
  const webgl = createFakeWebGLContext();
  (rawLayer as unknown as { onAdd(map: unknown, gl: unknown): void }).onAdd(
    fake.map,
    webgl.context,
  );
  await waitForBufferUploads(webgl.bufferUploads, 2);
  assert.equal(webgl.bufferUploads[1].length, 2 * 6 * 11);
  handle.remove();
  (rawLayer as unknown as { onRemove(map: unknown, gl: unknown): void }).onRemove(
    fake.map,
    webgl.context,
  );
});

test("tile-snapped shader gates generation below minZoom and caps visible tile work", async () => {
  const lowerZoom = createFakeMap({
    zoom: 4,
    bounds: [-180, -85, 180, 85],
  });
  const gateHandle = addShaderTileSnappedGrid(lowerZoom.map, {
    crs: "EPSG:3857",
    affine_transform: [
      -20_037_508.342789244, 2_504_688.542786156, 0, 20_037_508.342789244, 0, -2_504_688.542786156,
    ],
    shape: [16, 16],
    zoom: 0,
    tileSize: 4,
    minZoom: 5,
  });
  const gateLayer = lowerZoom.layers.get("bboxgrid");
  if (!gateLayer) throw new Error("custom gated tile-snapped layer missing");
  const gateWebgl = createFakeWebGLContext();
  (gateLayer as unknown as { onAdd(map: unknown, gl: unknown): void }).onAdd(
    lowerZoom.map,
    gateWebgl.context,
  );
  await waitForBufferUploads(gateWebgl.bufferUploads, 2);
  assert.equal(gateWebgl.bufferUploads[1].length, 0);
  lowerZoom.zoomTo(5);
  await waitForBufferUploads(gateWebgl.bufferUploads, 3);
  assert.ok(gateWebgl.bufferUploads[2].length > 0);
  gateHandle.remove();
  (gateLayer as unknown as { onRemove(map: unknown, gl: unknown): void }).onRemove(
    lowerZoom.map,
    gateWebgl.context,
  );

  const capped = createFakeMap({ zoom: 5, bounds: [-180, -85, 180, 85] });
  const capHandle = addShaderTileSnappedGrid(capped.map, {
    crs: "EPSG:3857",
    affine_transform: [
      -20_037_508.342789244, 2_504_688.542786156, 0, 20_037_508.342789244, 0, -2_504_688.542786156,
    ],
    shape: [16, 16],
    zoom: 2,
    tileSize: 4,
    minZoom: 0,
    maxTiles: 1,
  });
  const capLayer = capped.layers.get("bboxgrid");
  if (!capLayer) throw new Error("custom capped tile-snapped layer missing");
  const capWebgl = createFakeWebGLContext();
  (capLayer as unknown as { onAdd(map: unknown, gl: unknown): void }).onAdd(
    capped.map,
    capWebgl.context,
  );
  await waitForBufferUploads(capWebgl.bufferUploads, 2);
  assert.ok(capWebgl.bufferUploads[1].length > 0);
  assert.ok(capWebgl.bufferUploads[1].length <= 8 * 6 * 11);
  capHandle.remove();
  (capLayer as unknown as { onRemove(map: unknown, gl: unknown): void }).onRemove(
    capped.map,
    capWebgl.context,
  );
});

test("tile-snapped shader validates sampling inputs and map projection", () => {
  const fake = createFakeMap({ projection: "globe", bounds: [-180, -85, 180, 85] });
  const valid = {
    crs: "EPSG:3857",
    affine_transform: [0, 1, 0, 0, 0, -1] as const,
    shape: [1, 1] as const,
    zoom: 13,
    tileSize: 1024,
  };
  const invalidResampling = Object.assign({}, valid, { resampling: "bilinear" });
  assert.throws(
    () => Reflect.apply(addShaderTileSnappedGrid, undefined, [fake.map, invalidResampling]),
    GridError,
  );
  const unsupported = createFakeMap({ projection: "albers" });
  assert.throws(() => addShaderTileSnappedGrid(unsupported.map, valid), GridError);
  const approximateHandle = addShaderTileSnappedGrid(fake.map, {
    ...valid,
    resampling: "gdal-approx",
  });
  approximateHandle.remove();
  const handle = addShaderTileSnappedGrid(fake.map, valid);
  assert.equal(handle.renderer, "webgl");
  handle.remove();
});

test("on-demand bbox vector tiles return MVT and remove cleanly", async () => {
  const fake = createFakeMap();
  const protocolHost = createFakeTileProtocolHost();
  const tileProtocol = installGridTileProtocol(protocolHost.host);
  const handle = tileProtocol.addBBoxGrid(fake.map, {
    bbox: [0, 0, 1, 1],
    resolution: 0.5,
    id: "tile-grid",
  });
  const source = fake.sources.get("tile-grid");
  assert.equal(source?.source.type, "vector");
  if (source?.source.type !== "vector") {
    throw new Error("expected a vector tile source");
  }
  assert.deepEqual(source.source.tiles, [`${tileProtocol.protocol}://g0/{z}/{x}/{y}.pbf`]);
  assert.equal(fake.layers.get("tile-grid")?.["source-layer"], "grid");

  const handler = protocolHost.handlers.get(tileProtocol.protocol);
  if (!handler) {
    throw new Error("protocol handler missing");
  }
  const response = await handler(
    { url: `${tileProtocol.protocol}://g0/2/2/1.pbf` },
    new AbortController(),
  );
  assert.ok(response.data.byteLength > 0);
  assert.equal(new Uint8Array(response.data)[0], 0x1a, "MVT starts with a layer field");

  handle.hide();
  assert.ok(fake.log.includes("setLayoutProperty visibility"));
  handle.remove();
  assert.equal(fake.sources.has("tile-grid"), false);
  assert.equal(fake.layers.has("tile-grid"), false);
  tileProtocol.remove();
  assert.deepEqual(protocolHost.removed, [tileProtocol.protocol]);
});

test("tile generators expose MVT bytes and remote vector sources attach normally", () => {
  const generator = createBBoxGridTileGenerator({
    bbox: [0, 0, 1, 1],
    resolution: 0.5,
  });
  const tile = generator.getTile(2, 2, 1);
  assert.ok(tile.byteLength > 0);
  assert.equal(new Uint8Array(tile)[0], 0x1a);

  const fake = createFakeMap();
  const handle = addVectorGridTileLayer(
    fake.map,
    "https://tiles.example.test/grid/{z}/{x}/{y}.pbf",
    { id: "remote-grid", paint: { "line-color": "#f00" } },
  );
  const source = fake.sources.get("remote-grid");
  assert.equal(source?.source.type, "vector");
  if (source?.source.type !== "vector") {
    throw new Error("expected a vector tile source");
  }
  assert.deepEqual(source.source.tiles, ["https://tiles.example.test/grid/{z}/{x}/{y}.pbf"]);
  handle.update({ paint: { "line-width": 2 } });
  assert.ok(fake.log.includes("setPaintProperty line-width"));
  handle.remove();
});

test("on-demand projected vector tiles generate CRS-aligned lines", async () => {
  const fake = createFakeMap();
  const protocolHost = createFakeTileProtocolHost();
  const tileProtocol = installGridTileProtocol(protocolHost.host);
  const handle = tileProtocol.addProjectedGrid(fake.map, [-100_000, -100_000, 100_000, 100_000], {
    crs: "EPSG:3857",
    resolution: 20_000,
    id: "projected-tile-grid",
  });
  const handler = protocolHost.handlers.get(tileProtocol.protocol);
  if (!handler) {
    throw new Error("protocol handler missing");
  }
  const response = await handler(
    { url: `${tileProtocol.protocol}://g0/0/0/0.pbf` },
    new AbortController(),
  );
  assert.ok(response.data.byteLength > 0);
  handle.remove();
  tileProtocol.remove();
});

test("worker viewport lines use screen-space thinning and refresh the source", () => {
  const fake = createFakeMap({ bounds: [-1, -1, 1, 1], pixelsPerDegree: 100 });
  const worker = createGridWorker();
  const handle = addProjectedGrid(fake.map, [-1_000_000, -1_000_000, 1_000_000, 1_000_000], {
    crs: "EPSG:3857",
    resolution: 1000,
    viewport: { padding: 0, minSpacingPx: 4 },
    worker,
  });
  const features = dataOf(fake).features;
  assert.equal(features.length, 2);
  assert.ok(
    features.every((feature) => {
      return (
        feature.geometry.type === "MultiLineString" &&
        Array.isArray(feature.properties.indices) &&
        feature.properties.indices.length < 60
      );
    }),
  );

  fake.moveTo([10, 10, 12, 12]);
  assert.equal(fake.log.filter((entry) => entry === "setData").length, 1);
  handle.remove();
});
