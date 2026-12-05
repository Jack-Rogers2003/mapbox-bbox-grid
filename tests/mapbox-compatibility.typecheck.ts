import { addBBoxGrid, type MapLike } from "../src/index";

type MapboxLayer =
  | { id: string; type: "line"; source: string }
  | { id: string; type: "custom"; render: () => void };

type MapboxEsmMap = Omit<MapLike, "addLayer"> & {
  addLayer(layer: MapboxLayer, beforeId?: string): MapboxEsmMap;
};

export function acceptsMapboxEsmMap(map: MapboxEsmMap): void {
  addBBoxGrid(map, { bbox: [0, 0, 1, 1], resolution: 1 });
}
