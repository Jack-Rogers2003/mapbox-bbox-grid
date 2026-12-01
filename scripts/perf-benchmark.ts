import { performance } from "node:perf_hooks";
import { BBoxGrid } from "../src/core/grid";
import { createProjectedGrid, createProjectedGridFromBounds } from "../src/core/projected-grid";
import { createBBoxGridTileGenerator } from "../src/map/grid-tile-protocol";
import { addShaderTileSnappedGrid } from "../src/map/shader-grid";
import type { MapLike } from "../src/types";

type BenchmarkResult = {
  name: string;
  medianMs: number;
  samplesMs: number[];
  outputSize?: number;
};

const runs = Number.parseInt(process.env.BENCH_RUNS ?? "3", 10);
if (!Number.isSafeInteger(runs) || runs < 1) {
  throw new Error("BENCH_RUNS must be a positive integer");
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function benchmark(
  name: string,
  run: () => number | Promise<number>,
): Promise<BenchmarkResult> {
  await run();
  const samplesMs: number[] = [];
  let outputSize = 0;
  for (let index = 0; index < runs; index += 1) {
    const start = performance.now();
    outputSize = await run();
    samplesMs.push(performance.now() - start);
  }
  return { name, medianMs: median(samplesMs), samplesMs, outputSize };
}

function tileBenchmarkMap(): {
  map: MapLike;
  waitForRepaint: (target: number) => Promise<void>;
  emitZoomEnd: () => void;
  getRepaintCount: () => number;
  getCustomLayer: () => Record<string, unknown> | undefined;
} {
  const listeners = new Map<string, Set<() => void>>();
  const repaintWaiters = new Set<() => void>();
  let repaintCount = 0;
  let customLayer: Record<string, unknown> | undefined;
  const map = {
    addLayer(layer: Record<string, unknown>): void {
      customLayer = layer;
    },
    getLayer(): object {
      return {};
    },
    removeLayer(): void {},
    isStyleLoaded: () => true,
    once(): void {},
    on(type: string, listener: () => void): void {
      const callbacks = listeners.get(type) ?? new Set();
      callbacks.add(listener);
      listeners.set(type, callbacks);
    },
    off(type: string, listener: () => void): void {
      listeners.get(type)?.delete(listener);
    },
    getBounds: () => ({
      getWest: () => -180,
      getSouth: () => -85,
      getEast: () => 180,
      getNorth: () => 85,
    }),
    getProjection: () => ({ name: "mercator" }),
    getZoom: () => 14,
    triggerRepaint(): void {
      repaintCount += 1;
      for (const check of repaintWaiters) check();
    },
  };
  return {
    map: map as unknown as MapLike,
    waitForRepaint(target): Promise<void> {
      if (repaintCount >= target) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const check = (): void => {
          if (repaintCount < target) return;
          repaintWaiters.delete(check);
          clearTimeout(timeout);
          resolve();
        };
        const timeout = setTimeout(() => {
          repaintWaiters.delete(check);
          reject(new Error("tile build timed out"));
        }, 60_000);
        repaintWaiters.add(check);
      });
    },
    getRepaintCount: () => repaintCount,
    getCustomLayer: () => customLayer,
    emitZoomEnd(): void {
      for (const listener of listeners.get("zoomend") ?? []) listener();
    },
  };
}

function benchmarkWebGl(): { context: object; getVertexCount: () => number } {
  let nextLocation = 0;
  let vertexCount = 0;
  const context = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    COMPILE_STATUS: 3,
    LINK_STATUS: 4,
    ARRAY_BUFFER: 5,
    STATIC_DRAW: 6,
    ARRAY_BUFFER_BINDING: 7,
    VERSION: 8,
    getParameter(parameter: number): unknown {
      return parameter === this.VERSION ? "WebGL 2" : null;
    },
    createShader: () => ({}),
    shaderSource(): void {},
    compileShader(): void {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => null,
    deleteShader(): void {},
    createProgram: () => ({}),
    attachShader(): void {},
    linkProgram(): void {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => null,
    deleteProgram(): void {},
    getAttribLocation: () => nextLocation++,
    getUniformLocation: () => ({}),
    createBuffer: () => ({}),
    bindBuffer(): void {},
    bufferData(_target: number, data: Float32Array): void {
      vertexCount = data.length / 11;
    },
  };
  return { context, getVertexCount: () => vertexCount };
}

function addBenchmarkTileGrid(
  crs = "EPSG:3857",
  affineTransform: readonly [number, number, number, number, number, number] = [
    -1_000_000, 5, 0, 6_000_000, 0, -5,
  ],
  shape: readonly [number, number] = [2048, 2048],
  maxTiles = 4,
): ReturnType<typeof tileBenchmarkMap> & {
  remove: () => void;
  getVertexCount: () => number;
} {
  const fixture = tileBenchmarkMap();
  const webgl = benchmarkWebGl();
  const handle = addShaderTileSnappedGrid(fixture.map, {
    crs,
    affine_transform: affineTransform,
    shape,
    zoom: 13,
    tileSize: 1024,
    minZoom: 0,
    maxTiles,
  });
  const layer = fixture.getCustomLayer() as {
    onAdd: (map: unknown, gl: unknown) => void;
  };
  layer.onAdd({}, webgl.context);
  return {
    ...fixture,
    remove: () => handle.remove(),
    getVertexCount: webgl.getVertexCount,
  };
}

const results: BenchmarkResult[] = [];

results.push(
  await benchmark("bbox-lines (0.05 degrees)", () => {
    const grid = new BBoxGrid([-10, 40, 2, 60], { resolution: 0.05 });
    return grid.lines().features.length;
  }),
);

results.push(
  await benchmark("bbox-cells (250 x 250)", () => {
    const grid = new BBoxGrid([-10, 40, 2, 60], { cells: [250, 250] });
    return grid.cells().features.length;
  }),
);

results.push(
  await benchmark("projected-grid (EPSG:3857, 100 m)", () => {
    const grid = createProjectedGridFromBounds([400_000, 5_000_000, 500_000, 5_100_000], {
      crs: "EPSG:3857",
      resolution: 100,
    });
    return grid.features.reduce(
      (count, feature) =>
        count +
        (feature.geometry.type === "MultiLineString" ? feature.geometry.coordinates.length : 1),
      0,
    );
  }),
);

results.push(
  await benchmark("projected-grid (EPSG:32630 WGS84 bbox, 250 m)", () => {
    const grid = createProjectedGrid([-3, 50, -2, 51], {
      crs: "EPSG:32630",
      resolution: 250,
    });
    return grid.features.reduce(
      (count, feature) =>
        count +
        (feature.geometry.type === "MultiLineString" ? feature.geometry.coordinates.length : 1),
      0,
    );
  }),
);

results.push(
  await benchmark("vector tile encode (z6)", () => {
    const generator = createBBoxGridTileGenerator({
      bbox: [-10, 40, 2, 60],
      resolution: 0.1,
      maxTileLines: 10_000,
    });
    return generator.getTile(6, 31, 21).byteLength;
  }),
);

results.push(
  await benchmark("tile-snapped cold build (up to 4 x 1024² tiles)", async () => {
    const tileMap = addBenchmarkTileGrid();
    await tileMap.waitForRepaint(1);
    tileMap.remove();
    return tileMap.getVertexCount();
  }),
);

const tileMap = addBenchmarkTileGrid();
await tileMap.waitForRepaint(1);
results.push(
  await benchmark("tile-snapped cached refresh (same 4 tiles)", async () => {
    const target = tileMap.getRepaintCount() + 1;
    tileMap.emitZoomEnd();
    await tileMap.waitForRepaint(target);
    return tileMap.getVertexCount();
  }),
);
tileMap.remove();

results.push(
  await benchmark("tile-snapped cold build (EPSG:32630, one 1024² tile)", async () => {
    const projectedTileMap = addBenchmarkTileGrid(
      "EPSG:32630",
      [500_000, 5, 0, 5_500_000, 0, -5],
      [1024, 1024],
      1,
    );
    await projectedTileMap.waitForRepaint(1);
    const vertexCount = projectedTileMap.getVertexCount();
    projectedTileMap.remove();
    return vertexCount;
  }),
);

console.log(
  JSON.stringify(
    {
      node: process.version,
      runs,
      results: results.map(({ name, medianMs, samplesMs, outputSize }) => ({
        name,
        medianMs: Number(medianMs.toFixed(2)),
        samplesMs: samplesMs.map((sample) => Number(sample.toFixed(2))),
        ...(outputSize === undefined ? {} : { outputSize }),
      })),
    },
    null,
    2,
  ),
);
