import proj4 from "proj4";
import { createDefaultLayerId, DEFAULT_LAYER_ID } from "../constants";
import { BBoxGrid } from "../core/grid";
import { createProjectedGridFromBounds, type GeoTransform } from "../core/projected-grid";
import { GridError } from "../errors";
import type {
  AddGridSettings,
  BBox,
  CellCounts,
  GridSettings,
  MapLike,
  MapViewportOptions,
  ProjectedBounds,
  Resolution,
} from "../types";
import { addBBoxGrid } from "./add-bbox-grid";
import {
  type AddProjectedGridOptions,
  addProjectedGrid,
  type ProjectedGridOverlayHandle,
} from "./add-projected-grid";
import { removeLayerImmediately, whenStyleReady } from "./layer";

type ShaderGridShape = GridSettings &
  ({ resolution: Resolution; cells?: undefined } | { cells: CellCounts; resolution?: undefined });

/** Options for drawing a geographic grid directly in a WebGL fragment shader. */
export type ShaderGridOptions = Omit<AddGridSettings, "paint" | "layout" | "maxCells"> &
  ShaderGridShape & {
    /** Viewport-limited GeoJSON fallback settings for unsupported projections; defaults to `true`. */
    viewport?: boolean | MapViewportOptions;
    /** Fallback renderer for projections other than Mercator and globe. Defaults to `"geojson"`. */
    fallback?: "geojson" | "error";
    /** Solid CSS hex color. Default `"#e63946"`. */
    lineColor?: string;
    /** Screen-space line width. Default `1`. */
    lineWidth?: number;
    /** Line opacity from 0 to 1. Default `0.9`. */
    lineOpacity?: number;
  };

/** Style values that can be changed without rebuilding the shader grid. */
export type ShaderGridStyleUpdate = Partial<
  Pick<ShaderGridOptions, "lineColor" | "lineWidth" | "lineOpacity">
>;

/** Mutable layer placement and zoom settings accepted by a shader-grid handle. */
export type ShaderGridLayerUpdate = Pick<
  ShaderGridOptions,
  "beforeId" | "minzoom" | "maxzoom" | "slot"
>;

/** Handle for a shader grid or its GeoJSON fallback. */
export interface ShaderGridHandle {
  /** Renderer currently in use. */
  readonly renderer: "webgl" | "geojson";
  /** Update shader line styling. */
  update(options: ShaderGridStyleUpdate & ShaderGridLayerUpdate): void;
  /** Show the grid. */
  show(): void;
  /** Hide the grid. */
  hide(): void;
  /** Remove the grid layer and release WebGL resources. */
  remove(): void;
}

/** Apply mutable placement and zoom settings to a shader layer. */
function updateLayerSettings(
  map: MapLike,
  id: string,
  settings: ShaderGridLayerUpdate,
  updateZoom: (minzoom: number | undefined, maxzoom: number | undefined) => void,
): void {
  if (settings.minzoom !== undefined || settings.maxzoom !== undefined) {
    updateZoom(settings.minzoom, settings.maxzoom);
  }
  if (settings.slot !== undefined) {
    if (!map.setSlot) {
      throw new GridError("map does not support updating layer slots");
    }
    map.setSlot(id, settings.slot);
  }
  if (settings.beforeId !== undefined) {
    if (!map.moveLayer) {
      throw new GridError("map does not support updating layer placement");
    }
    map.moveLayer(id, settings.beforeId);
  }
}

/** Options for a projected-CRS shader grid on Mercator or globe maps. */
export type ShaderProjectedGridOptions = Omit<
  AddProjectedGridOptions,
  "worker" | "onWorkerError" | "viewport" | "paint" | "layout"
> & {
  resolution: Resolution;
  /** Draw only currently visible lines in unsupported-projection fallback mode. */
  viewport?: boolean | MapViewportOptions;
  /** Optional mesh line limit; exceeding it throws. */
  maxLines?: number;
  /** Color, width and opacity for the shader path (hex color only). */
  lineColor?: string;
  lineWidth?: number;
  lineOpacity?: number;
  /** Fallback renderer for projections other than Mercator and globe. Defaults to "geojson". */
  fallback?: "geojson" | "error";
};

/** Options for a Web Mercator grid aligned to a slippy-map tile-pixel lattice. */
export type ShaderTilePixelGridOptions = Omit<
  ShaderProjectedGridOptions,
  "crs" | "origin" | "resolution"
> & {
  /** Web Mercator zoom level. */
  zoom: number;
  /** Tile width in pixels. Default `256`. */
  tileSize?: number;
};

/** Options for drawing raster-cell edges aligned to rendered tile pixels. */
export interface ShaderTileSnappedGridOptions extends ShaderGridStyleUpdate, ShaderGridLayerUpdate {
  /** Chart CRS as a Proj4 definition string. */
  crs: string;
  /** Exact GDAL affine transform used to render the raster. */
  affine_transform: GeoTransform;
  /** Raster dimensions as `[rows, columns]`. */
  shape: readonly [rows: number, columns: number];
  /** Fixed tile zoom, independent of the map's current zoom. */
  zoom: number;
  /** Tile width in pixels. */
  tileSize: number;
  /** Id used by the custom layer. A unique default is generated for each grid. */
  id?: string;
  /** Sampling method. Defaults to `"gdal-approx"`; `"nearest"` projects every pixel exactly. */
  resampling?: "nearest" | "gdal-approx";
  /** Minimum map zoom at which mesh generation is enabled. Defaults to one level below `zoom`. */
  minZoom?: number;
  /** Optional maximum number of visible tiles traced per build. Unset means trace all visible tiles. */
  maxTiles?: number;
  /** Maximum traced tiles retained in the per-map LRU cache. Defaults to `240`. */
  maxCachedTiles?: number;
}

interface ShaderResources {
  program: object;
  buffer: object;
  tileBuffer: object;
  position: number;
  other: number;
  side: number;
  globePosition: number;
  globeOther: number;
  grid: number;
  matrix: object;
  globeMatrix: object;
  tile: object;
  anchor: object;
  tileMode: object;
  gridOrigin: object;
  projectedGrid: object;
  transition: object;
  viewport: object;
  bbox: object;
  steps: object;
  origin: object;
  edgeBorders: object;
  clippingPlane: object;
  clippingActive: object;
  color: object;
  width: object;
  opacity: object;
}

interface ShaderGl {
  readonly VERTEX_SHADER: number;
  readonly FRAGMENT_SHADER: number;
  readonly COMPILE_STATUS: number;
  readonly LINK_STATUS: number;
  readonly ARRAY_BUFFER: number;
  readonly STATIC_DRAW: number;
  readonly CURRENT_PROGRAM: number;
  readonly ARRAY_BUFFER_BINDING: number;
  readonly BLEND: number;
  readonly DEPTH_TEST: number;
  readonly BLEND_SRC_RGB: number;
  readonly BLEND_DST_RGB: number;
  readonly BLEND_SRC_ALPHA: number;
  readonly BLEND_DST_ALPHA: number;
  readonly BLEND_EQUATION_RGB: number;
  readonly BLEND_EQUATION_ALPHA: number;
  readonly DEPTH_WRITEMASK: number;
  readonly VERTEX_ATTRIB_ARRAY_BUFFER_BINDING: number;
  readonly VERTEX_ATTRIB_ARRAY_ENABLED: number;
  readonly VERTEX_ATTRIB_ARRAY_SIZE: number;
  readonly VERTEX_ATTRIB_ARRAY_TYPE: number;
  readonly VERTEX_ATTRIB_ARRAY_NORMALIZED: number;
  readonly VERTEX_ATTRIB_ARRAY_STRIDE: number;
  readonly VERTEX_ATTRIB_ARRAY_POINTER: number;
  readonly FLOAT: number;
  readonly FUNC_ADD: number;
  readonly SRC_ALPHA: number;
  readonly ONE_MINUS_SRC_ALPHA: number;
  readonly ONE: number;
  readonly TRIANGLE_STRIP: number;
  readonly TRIANGLES: number;
  readonly VIEWPORT: number;
  readonly VERSION: number;
  createShader(type: number): object | null;
  shaderSource(shader: object, source: string): void;
  compileShader(shader: object): void;
  getShaderParameter(shader: object, parameter: number): unknown;
  getShaderInfoLog(shader: object): string | null;
  deleteShader(shader: object): void;
  createProgram(): object | null;
  attachShader(program: object, shader: object): void;
  linkProgram(program: object): void;
  getProgramParameter(program: object, parameter: number): unknown;
  getProgramInfoLog(program: object): string | null;
  deleteProgram(program: object | null): void;
  getAttribLocation(program: object, name: string): number;
  getUniformLocation(program: object, name: string): object | null;
  createBuffer(): object | null;
  bindBuffer(target: number, buffer: object | null): void;
  bufferData(target: number, data: Float32Array, usage: number): void;
  deleteBuffer(buffer: object | null): void;
  getVertexAttrib(index: number, parameter: number): unknown;
  getVertexAttribOffset(index: number, parameter: number): number;
  getParameter(parameter: number): unknown;
  isEnabled(capability: number): boolean;
  enable(capability: number): void;
  disable(capability: number): void;
  useProgram(program: object | null): void;
  blendEquationSeparate(modeRgb: number, modeAlpha: number): void;
  blendFuncSeparate(srcRgb: number, dstRgb: number, srcAlpha: number, dstAlpha: number): void;
  depthMask(flag: boolean): void;
  vertexAttribPointer(
    index: number,
    size: number,
    type: number,
    normalized: boolean,
    stride: number,
    offset: number,
  ): void;
  enableVertexAttribArray(index: number): void;
  disableVertexAttribArray(index: number): void;
  uniformMatrix4fv(location: object, transpose: boolean, value: Float32Array): void;
  uniform4f(location: object, x: number, y: number, z: number, w: number): void;
  uniform3f(location: object, x: number, y: number, z: number): void;
  uniform2f(location: object, x: number, y: number): void;
  uniform1i(location: object, value: number): void;
  uniform1f(location: object, value: number): void;
  drawArrays(mode: number, first: number, count: number): void;
}

interface ShaderRenderParameters {
  projectionMatrix?: ArrayLike<number>;
  viewMatrix?: ArrayLike<number>;
  globeClippingPlane?: readonly [number, number, number, number] | null;
}

type ShaderProjection = { name?: string };

const VERTEX_SHADER = `
attribute vec2 a_pos;
attribute vec2 a_other;
attribute float a_side;
attribute vec3 a_globe_pos;
attribute vec3 a_globe_other;
attribute vec2 a_grid;
uniform mat4 u_matrix;
uniform mat4 u_globe_matrix;
uniform vec3 u_tile;
uniform vec2 u_anchor;
uniform float u_tile_mode;
uniform float u_transition;
uniform float u_line_width;
uniform vec2 u_viewport;
varying vec2 v_grid;
varying vec3 v_globe;
void main() {
  v_grid = a_grid;
  vec4 mercatorPosition = u_matrix * vec4(a_pos, 0.0, 1.0);
  vec4 globePosition = u_globe_matrix * vec4(a_globe_pos, 1.0);
  vec4 mercatorOther = u_matrix * vec4(a_other, 0.0, 1.0);
  vec4 globeOther = u_globe_matrix * vec4(a_globe_other, 1.0);
  if (u_tile_mode > 0.5) {
    vec2 tilePosition = (a_pos + u_anchor) * u_tile.z - u_tile.xy;
    vec2 tileOther = (a_other + u_anchor) * u_tile.z - u_tile.xy;
    mercatorPosition = vec4(tilePosition.x * 2.0 - 1.0, 1.0 - tilePosition.y * 2.0, 0.0, 1.0);
    mercatorOther = vec4(tileOther.x * 2.0 - 1.0, 1.0 - tileOther.y * 2.0, 0.0, 1.0);
  }
  vec4 position = mix(globePosition, mercatorPosition, u_transition);
  vec4 other = mix(globeOther, mercatorOther, u_transition);
  vec2 direction = (other.xy / max(other.w, 0.000001) - position.xy / max(position.w, 0.000001)) * u_viewport;
  float magnitude = max(length(direction), 0.000001);
  vec2 normal = vec2(-direction.y, direction.x) / magnitude;
  position.xy += normal * a_side * u_line_width / u_viewport * position.w;
  gl_Position = position;
  v_globe = a_globe_pos;
}`;

const FRAGMENT_SHADER = `
#extension GL_OES_standard_derivatives : enable
precision highp float;
uniform vec4 u_bbox;
uniform vec2 u_steps;
uniform vec2 u_origin;
uniform int u_edge_borders;
uniform vec4 u_color;
uniform float u_line_width;
uniform float u_opacity;
uniform vec4 u_globe_clipping_plane;
uniform float u_globe_clipping_active;
uniform float u_transition;
uniform float u_tile_mode;
uniform vec2 u_grid_origin;
uniform int u_projected_grid;
varying vec2 v_grid;
varying vec3 v_globe;

float lineCoverage(float coordinate) {
  float distanceToLine = abs(fract(coordinate + 0.5) - 0.5);
  float pixelWidth = max(fwidth(coordinate), 0.000001);
  float edge = u_line_width * pixelWidth * 0.5;
  return 1.0 - smoothstep(edge, edge + pixelWidth, distanceToLine);
}

void main() {
  float xCoordinate = v_grid.x;
  float yCoordinate = v_grid.y;
  if (u_tile_mode > 0.5) {
    if (u_projected_grid == 1) {
      xCoordinate = (v_grid.x - 0.5) * 40075016.68557849 - u_grid_origin.x;
      yCoordinate = (0.5 - v_grid.y) * 40075016.68557849 - u_grid_origin.y;
    } else {
      xCoordinate = (v_grid.x - 0.5) * 360.0 - u_grid_origin.x;
      float mercatorY = (0.5 - v_grid.y) * 6.28318530718;
      yCoordinate = degrees(2.0 * atan(exp(mercatorY)) - 1.57079632679) - u_grid_origin.y;
    }
  }
  float inside = step(u_bbox.x, xCoordinate) * step(xCoordinate, u_bbox.z)
    * step(u_bbox.y, yCoordinate) * step(yCoordinate, u_bbox.w);
  float vertical = lineCoverage(xCoordinate / u_steps.x + u_origin.x);
  float horizontal = lineCoverage(yCoordinate / u_steps.y + u_origin.y);
  if (u_edge_borders == 1) {
    vertical = max(vertical, lineCoverage((xCoordinate - u_bbox.z) / u_steps.x));
    horizontal = max(horizontal, lineCoverage((yCoordinate - u_bbox.w) / u_steps.y));
  }
  float alpha = max(vertical, horizontal) * inside * u_opacity * u_color.a;
  if (u_globe_clipping_active > 0.5 && u_transition < 1.0) {
    float signedDistance = dot(u_globe_clipping_plane.xyz, v_globe)
      + u_globe_clipping_plane.w;
    float visibility = step(0.0, signedDistance);
    alpha *= mix(visibility, 1.0, u_transition);
  }
  if (alpha <= 0.001) {
    discard;
  }
  gl_FragColor = vec4(u_color.rgb, alpha);
}`;

/** Parse a supported CSS hex color to normalized RGBA. */
function parseHexColor(value: string): [number, number, number, number] {
  const short = /^#([0-9a-f]{3})$/i.exec(value);
  const long = /^#([0-9a-f]{6})$/i.exec(value);
  const hex = short ? [...short[1]].map((digit) => digit + digit).join("") : long?.[1];
  if (!hex) {
    throw new GridError("shader lineColor must be a #rgb or #rrggbb hex color");
  }
  return [
    Number.parseInt(hex.slice(0, 2), 16) / 255,
    Number.parseInt(hex.slice(2, 4), 16) / 255,
    Number.parseInt(hex.slice(4, 6), 16) / 255,
    1,
  ];
}

/** Validate shader-specific style options. */
function validateStyle(options: ShaderGridStyleUpdate): void {
  if (options.lineColor !== undefined) {
    parseHexColor(options.lineColor);
  }
  if (
    options.lineWidth !== undefined &&
    (!Number.isFinite(options.lineWidth) || options.lineWidth <= 0)
  ) {
    throw new GridError("shader lineWidth must be positive and finite");
  }
  if (
    options.lineOpacity !== undefined &&
    (!Number.isFinite(options.lineOpacity) || options.lineOpacity < 0 || options.lineOpacity > 1)
  ) {
    throw new GridError("shader lineOpacity must be between 0 and 1");
  }
}

/** Compile a shader and report compiler diagnostics as a grid error. */
function compileShader(gl: ShaderGl, type: number, source: string): object {
  const shader = gl.createShader(type);
  if (!shader) {
    throw new GridError("WebGL could not allocate a grid shader");
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const message = gl.getShaderInfoLog(shader) ?? "unknown shader compiler error";
    gl.deleteShader(shader);
    throw new GridError(`grid shader compilation failed: ${message}`);
  }
  return shader;
}

/** Use GLSL ES 3 syntax for Mapbox GL JS's WebGL2 context. */
function shaderSources(gl: ShaderGl): { vertex: string; fragment: string } {
  const version = gl.getParameter(gl.VERSION);
  if (typeof version !== "string" || !version.includes("WebGL 2")) {
    return { vertex: VERTEX_SHADER, fragment: FRAGMENT_SHADER };
  }
  return {
    vertex: `#version 300 es
in vec2 a_pos;
in vec2 a_other;
in float a_side;
in vec3 a_globe_pos;
in vec3 a_globe_other;
in vec2 a_grid;
uniform mat4 u_matrix;
uniform mat4 u_globe_matrix;
uniform vec3 u_tile;
uniform vec2 u_anchor;
uniform float u_tile_mode;
uniform float u_transition;
uniform float u_line_width;
uniform vec2 u_viewport;
out vec2 v_grid;
out vec3 v_globe;
void main() {
  v_grid = a_grid;
  vec4 mercatorPosition = u_matrix * vec4(a_pos, 0.0, 1.0);
  vec4 globePosition = u_globe_matrix * vec4(a_globe_pos, 1.0);
  vec4 mercatorOther = u_matrix * vec4(a_other, 0.0, 1.0);
  vec4 globeOther = u_globe_matrix * vec4(a_globe_other, 1.0);
  if (u_tile_mode > 0.5) {
    vec2 tilePosition = (a_pos + u_anchor) * u_tile.z - u_tile.xy;
    vec2 tileOther = (a_other + u_anchor) * u_tile.z - u_tile.xy;
    mercatorPosition = vec4(tilePosition.x * 2.0 - 1.0, 1.0 - tilePosition.y * 2.0, 0.0, 1.0);
    mercatorOther = vec4(tileOther.x * 2.0 - 1.0, 1.0 - tileOther.y * 2.0, 0.0, 1.0);
  }
  vec4 position = mix(globePosition, mercatorPosition, u_transition);
  vec4 other = mix(globeOther, mercatorOther, u_transition);
  vec2 direction = (other.xy / max(other.w, 0.000001) - position.xy / max(position.w, 0.000001)) * u_viewport;
  float magnitude = max(length(direction), 0.000001);
  vec2 normal = vec2(-direction.y, direction.x) / magnitude;
  position.xy += normal * a_side * u_line_width / u_viewport * position.w;
  gl_Position = position;
  v_globe = a_globe_pos;
}`,
    fragment: `#version 300 es
precision highp float;
uniform vec4 u_bbox;
uniform vec2 u_steps;
uniform vec2 u_origin;
uniform vec4 u_globe_clipping_plane;
uniform float u_globe_clipping_active;
uniform float u_transition;
uniform float u_tile_mode;
uniform vec2 u_grid_origin;
uniform int u_projected_grid;
uniform int u_edge_borders;
uniform vec4 u_color;
uniform float u_line_width;
uniform float u_opacity;
in vec2 v_grid;
in vec3 v_globe;
out vec4 fragColor;
${FRAGMENT_SHADER.slice(FRAGMENT_SHADER.indexOf("float lineCoverage"))}`.replace(
      "gl_FragColor",
      "fragColor",
    ),
  };
}

/** Initialize shader program and world-quad buffer. */
function createResources(gl: ShaderGl, quad: Float32Array): ShaderResources {
  const sources = shaderSources(gl);
  const vertex = compileShader(gl, gl.VERTEX_SHADER, sources.vertex);
  let fragment: object | undefined;
  let program: object | null = null;
  try {
    fragment = compileShader(gl, gl.FRAGMENT_SHADER, sources.fragment);
    program = gl.createProgram();
    if (!program) {
      throw new GridError("WebGL could not allocate a grid program");
    }
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new GridError(
        `grid shader linking failed: ${gl.getProgramInfoLog(program) ?? "unknown link error"}`,
      );
    }
    const position = gl.getAttribLocation(program, "a_pos");
    const other = gl.getAttribLocation(program, "a_other");
    const side = gl.getAttribLocation(program, "a_side");
    const globePosition = gl.getAttribLocation(program, "a_globe_pos");
    const globeOther = gl.getAttribLocation(program, "a_globe_other");
    const grid = gl.getAttribLocation(program, "a_grid");
    const matrix = gl.getUniformLocation(program, "u_matrix");
    const globeMatrix = gl.getUniformLocation(program, "u_globe_matrix");
    const tile = gl.getUniformLocation(program, "u_tile");
    const anchor = gl.getUniformLocation(program, "u_anchor");
    const tileMode = gl.getUniformLocation(program, "u_tile_mode");
    const gridOrigin = gl.getUniformLocation(program, "u_grid_origin");
    const projectedGrid = gl.getUniformLocation(program, "u_projected_grid");
    const transition = gl.getUniformLocation(program, "u_transition");
    const viewport = gl.getUniformLocation(program, "u_viewport");
    const bbox = gl.getUniformLocation(program, "u_bbox");
    const steps = gl.getUniformLocation(program, "u_steps");
    const origin = gl.getUniformLocation(program, "u_origin");
    const edgeBorders = gl.getUniformLocation(program, "u_edge_borders");
    const clippingPlane = gl.getUniformLocation(program, "u_globe_clipping_plane");
    const clippingActive = gl.getUniformLocation(program, "u_globe_clipping_active");
    const color = gl.getUniformLocation(program, "u_color");
    const width = gl.getUniformLocation(program, "u_line_width");
    const opacity = gl.getUniformLocation(program, "u_opacity");
    if (
      position < 0 ||
      other < 0 ||
      side < 0 ||
      globePosition < 0 ||
      globeOther < 0 ||
      grid < 0 ||
      !matrix ||
      !globeMatrix ||
      !tile ||
      !anchor ||
      !tileMode ||
      !gridOrigin ||
      !projectedGrid ||
      !transition ||
      !viewport ||
      !bbox ||
      !steps ||
      !origin ||
      !edgeBorders ||
      !clippingPlane ||
      !clippingActive ||
      !color ||
      !width ||
      !opacity
    ) {
      throw new GridError("grid shader program is missing a required attribute or uniform");
    }
    const buffer = gl.createBuffer();
    if (!buffer) {
      throw new GridError("WebGL could not allocate a grid buffer");
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);
    const tileBuffer = gl.createBuffer();
    if (!tileBuffer) {
      gl.deleteBuffer(buffer);
      throw new GridError("WebGL could not allocate a draped grid buffer");
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, tileBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(6 * 13), gl.STATIC_DRAW);
    return {
      program,
      buffer,
      tileBuffer,
      position,
      other,
      side,
      globePosition,
      globeOther,
      grid,
      matrix,
      globeMatrix,
      tile,
      anchor,
      tileMode,
      gridOrigin,
      projectedGrid,
      transition,
      viewport,
      bbox,
      steps,
      origin,
      edgeBorders,
      clippingPlane,
      clippingActive,
      color,
      width,
      opacity,
    };
  } catch (error) {
    if (program) {
      gl.deleteProgram(program);
    }
    throw error;
  } finally {
    gl.deleteShader(vertex);
    if (fragment) {
      gl.deleteShader(fragment);
    }
  }
}

/** Save mutable GL state used by the grid layer. */
function captureGlState(gl: ShaderGl, positions: readonly number[]) {
  return {
    program: gl.getParameter(gl.CURRENT_PROGRAM) as object | null,
    buffer: gl.getParameter(gl.ARRAY_BUFFER_BINDING) as object | null,
    blend: gl.isEnabled(gl.BLEND),
    depth: gl.isEnabled(gl.DEPTH_TEST),
    blendSrcRgb: gl.getParameter(gl.BLEND_SRC_RGB) as number,
    blendDstRgb: gl.getParameter(gl.BLEND_DST_RGB) as number,
    blendSrcAlpha: gl.getParameter(gl.BLEND_SRC_ALPHA) as number,
    blendDstAlpha: gl.getParameter(gl.BLEND_DST_ALPHA) as number,
    blendEquationRgb: gl.getParameter(gl.BLEND_EQUATION_RGB) as number,
    blendEquationAlpha: gl.getParameter(gl.BLEND_EQUATION_ALPHA) as number,
    depthMask: gl.getParameter(gl.DEPTH_WRITEMASK) as boolean,
    attributes: positions.map((index) => ({
      index,
      enabled: gl.getVertexAttrib(index, gl.VERTEX_ATTRIB_ARRAY_ENABLED) as boolean,
      buffer: gl.getVertexAttrib(index, gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING) as object | null,
      size: gl.getVertexAttrib(index, gl.VERTEX_ATTRIB_ARRAY_SIZE) as number,
      type: gl.getVertexAttrib(index, gl.VERTEX_ATTRIB_ARRAY_TYPE) as number,
      normalized: gl.getVertexAttrib(index, gl.VERTEX_ATTRIB_ARRAY_NORMALIZED) as boolean,
      stride: gl.getVertexAttrib(index, gl.VERTEX_ATTRIB_ARRAY_STRIDE) as number,
      offset: gl.getVertexAttribOffset(index, gl.VERTEX_ATTRIB_ARRAY_POINTER),
    })),
  };
}

/** Restore GL state after drawing into Mapbox/MapLibre's shared context. */
function restoreGlState(gl: ShaderGl, state: ReturnType<typeof captureGlState>): void {
  for (const attribute of state.attributes) {
    gl.bindBuffer(gl.ARRAY_BUFFER, attribute.buffer);
    if (attribute.buffer) {
      gl.vertexAttribPointer(
        attribute.index,
        attribute.size,
        attribute.type,
        attribute.normalized,
        attribute.stride,
        attribute.offset,
      );
    }
    if (attribute.enabled) {
      gl.enableVertexAttribArray(attribute.index);
    } else {
      gl.disableVertexAttribArray(attribute.index);
    }
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, state.buffer);
  gl.useProgram(state.program);
  gl.blendEquationSeparate(state.blendEquationRgb, state.blendEquationAlpha);
  gl.blendFuncSeparate(
    state.blendSrcRgb,
    state.blendDstRgb,
    state.blendSrcAlpha,
    state.blendDstAlpha,
  );
  gl.depthMask(state.depthMask);
  if (state.blend) {
    gl.enable(gl.BLEND);
  } else {
    gl.disable(gl.BLEND);
  }
  if (state.depth) {
    gl.enable(gl.DEPTH_TEST);
  } else {
    gl.disable(gl.DEPTH_TEST);
  }
}

/** Fold a normalized-world reference point into the view matrix using JS double precision. */
function matrixRelativeToAnchor(
  matrix: ArrayLike<number>,
  anchor: readonly [number, number],
  relative = new Float32Array(16),
): Float32Array {
  if (matrix.length !== 16) {
    throw new GridError("map provided an invalid custom-layer matrix");
  }
  for (let index = 0; index < 16; index += 1) {
    const value = matrix[index];
    if (value === undefined || !Number.isFinite(value)) {
      throw new GridError("map provided an invalid custom-layer matrix");
    }
    relative[index] = value;
  }
  relative[12] = matrix[0] * anchor[0] + matrix[4] * anchor[1] + matrix[12];
  relative[13] = matrix[1] * anchor[0] + matrix[5] * anchor[1] + matrix[13];
  relative[14] = matrix[2] * anchor[0] + matrix[6] * anchor[1] + matrix[14];
  relative[15] = matrix[3] * anchor[0] + matrix[7] * anchor[1] + matrix[15];
  return relative;
}

const GLOBE_RADIUS = 8192 / (2 * Math.PI);
const WORLD_SIZE = 40_075_016.68557849;

type DrapedTileId = { z: number; x: number; y: number };

/** Fill a two-triangle tile quad carrying normalized Mercator coordinates. */
function fillDrapedTileVertices(
  vertices: Float32Array,
  tile: DrapedTileId,
  anchor: readonly [number, number],
): void {
  const scale = 2 ** tile.z;
  const west = tile.x / scale;
  const east = (tile.x + 1) / scale;
  const north = tile.y / scale;
  const south = (tile.y + 1) / scale;
  const corners: readonly (readonly [number, number])[] = [
    [west, north],
    [east, north],
    [west, south],
    [east, south],
  ];
  const order = [0, 1, 2, 1, 3, 2];
  let offset = 0;
  for (const cornerIndex of order) {
    const point = corners[cornerIndex];
    if (!point) continue;
    const [x, y] = point;
    vertices[offset++] = x - anchor[0];
    vertices[offset++] = y - anchor[1];
    vertices[offset++] = x - anchor[0];
    vertices[offset++] = y - anchor[1];
    vertices[offset++] = 0;
    vertices[offset++] = 0;
    vertices[offset++] = 0;
    vertices[offset++] = 0;
    vertices[offset++] = 0;
    vertices[offset++] = 0;
    vertices[offset++] = 0;
    vertices[offset++] = x;
    vertices[offset++] = y;
  }
}

/** Convert normalized Mercator world coordinates to Mapbox's globe ECEF coordinate space. */
function worldToGlobe(x: number, y: number): [number, number, number] {
  const longitude = (x - 0.5) * 360;
  const latitude = (Math.atan(Math.sinh((0.5 - y) * 2 * Math.PI)) * 180) / Math.PI;
  return longitudeLatitudeToGlobe(longitude, latitude);
}

function longitudeLatitudeToGlobe(longitude: number, latitude: number): [number, number, number] {
  const longitudeRadians = (longitude * Math.PI) / 180;
  const latitudeRadians = (latitude * Math.PI) / 180;
  const cosLatitude = Math.cos(latitudeRadians);
  return [
    cosLatitude * Math.sin(longitudeRadians) * GLOBE_RADIUS,
    -Math.sin(latitudeRadians) * GLOBE_RADIUS,
    cosLatitude * Math.cos(longitudeRadians) * GLOBE_RADIUS,
  ];
}

/** Multiply column-major 4x4 matrices. */
function multiplyMatrices(
  left: ArrayLike<number>,
  right: ArrayLike<number>,
  result = new Float64Array(16),
): Float64Array {
  if (left.length !== 16 || right.length !== 16) {
    throw new GridError("map provided an invalid projection matrix");
  }
  result.fill(0);
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      for (let inner = 0; inner < 4; inner += 1) {
        result[column * 4 + row] += left[inner * 4 + row] * right[column * 4 + inner];
      }
    }
  }
  if (!result.every(Number.isFinite)) {
    throw new GridError("map provided an invalid projection matrix");
  }
  return result;
}

/** Translate a column-major matrix by a CPU-precision reference point. */
function matrixRelativeToPoint(
  matrix: ArrayLike<number>,
  anchor: readonly [number, number, number],
  relative = new Float32Array(16),
): Float32Array {
  if (matrix.length !== 16) {
    throw new GridError("map provided an invalid custom-layer matrix");
  }
  for (let index = 0; index < 16; index += 1) {
    const value = matrix[index];
    if (value === undefined || !Number.isFinite(value)) {
      throw new GridError("map provided an invalid custom-layer matrix");
    }
    relative[index] = value;
  }
  relative[12] = matrix[0] * anchor[0] + matrix[4] * anchor[1] + matrix[8] * anchor[2] + matrix[12];
  relative[13] = matrix[1] * anchor[0] + matrix[5] * anchor[1] + matrix[9] * anchor[2] + matrix[13];
  relative[14] =
    matrix[2] * anchor[0] + matrix[6] * anchor[1] + matrix[10] * anchor[2] + matrix[14];
  relative[15] =
    matrix[3] * anchor[0] + matrix[7] * anchor[1] + matrix[11] * anchor[2] + matrix[15];
  return relative;
}

/** Create a tessellated surface over geographic or EPSG:3857 bounds. */
function createSurfaceMesh(
  bounds: BBox | ProjectedBounds,
  projected: boolean,
  anchor: readonly [number, number],
): { vertices: Float32Array; globeAnchor: readonly [number, number, number] } {
  const [minX, minY, maxX, maxY] = bounds;
  const toWorld = (x: number, y: number): [number, number] => {
    if (projected) {
      return [x / WORLD_SIZE + 0.5, 0.5 - y / WORLD_SIZE];
    }
    const latitude = Math.max(-85.0511287798066, Math.min(85.0511287798066, y));
    return [
      x / 360 + 0.5,
      0.5 - Math.log(Math.tan(Math.PI / 4 + (latitude * Math.PI) / 360)) / (2 * Math.PI),
    ];
  };
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  const globeAnchor = projected
    ? worldToGlobe(anchor[0], anchor[1])
    : longitudeLatitudeToGlobe(centerX, centerY);
  const subdivisions = 48;
  const vertices: number[] = [];
  const append = (x: number, y: number): void => {
    const world = toWorld(x, y);
    const globe = projected ? worldToGlobe(world[0], world[1]) : longitudeLatitudeToGlobe(x, y);
    const localX = world[0] - anchor[0];
    const localY = world[1] - anchor[1];
    vertices.push(
      localX,
      localY,
      localX,
      localY,
      0,
      globe[0] - globeAnchor[0],
      globe[1] - globeAnchor[1],
      globe[2] - globeAnchor[2],
      globe[0] - globeAnchor[0],
      globe[1] - globeAnchor[1],
      globe[2] - globeAnchor[2],
      x - centerX,
      y - centerY,
    );
  };
  for (let row = 0; row < subdivisions; row += 1) {
    const y0 = minY + ((maxY - minY) * row) / subdivisions;
    const y1 = minY + ((maxY - minY) * (row + 1)) / subdivisions;
    for (let column = 0; column < subdivisions; column += 1) {
      const x0 = minX + ((maxX - minX) * column) / subdivisions;
      const x1 = minX + ((maxX - minX) * (column + 1)) / subdivisions;
      append(x0, y0);
      append(x1, y0);
      append(x0, y1);
      append(x1, y0);
      append(x1, y1);
      append(x0, y1);
    }
  }
  return { vertices: new Float32Array(vertices), globeAnchor };
}

/** Create a handle that renders a coordinate lattice through a shader. */
function createShaderGrid(
  map: MapLike,
  options: Pick<ShaderGridOptions, "id" | "beforeId" | "minzoom" | "maxzoom" | "slot" | "fit"> &
    ShaderGridStyleUpdate,
  bbox: BBox,
  steps: readonly [number, number],
  origin: readonly [number, number],
  projected: boolean,
  edgeBorders: boolean,
): ShaderGridHandle {
  const worldSize = 40_075_016.68557849;
  const centerX = (bbox[0] + bbox[2]) / 2;
  const centerY = (bbox[1] + bbox[3]) / 2;
  const centerLatitude =
    (Math.max(-85.0511287798066, Math.min(85.0511287798066, centerY)) * Math.PI) / 180;
  const anchor: [number, number] = projected
    ? [centerX / worldSize + 0.5, 0.5 - centerY / worldSize]
    : [
        centerX / 360 + 0.5,
        0.5 - Math.log(Math.tan(Math.PI / 4 + centerLatitude / 2)) / (2 * Math.PI),
      ];
  const localBounds: BBox = [
    bbox[0] - centerX,
    bbox[1] - centerY,
    bbox[2] - centerX,
    bbox[3] - centerY,
  ];
  const phase = (coordinate: number, anchorCoordinate: number, step: number): number => {
    const value = (anchorCoordinate - coordinate) / step;
    return value - Math.floor(value);
  };
  const localOrigin: [number, number] = [
    phase(origin[0], centerX, steps[0]),
    phase(origin[1], centerY, steps[1]),
  ];
  const surface = createSurfaceMesh(bbox, projected, anchor);
  if (!surface.vertices.every(Number.isFinite)) {
    throw new GridError("grid bounds cannot be represented in Web Mercator coordinates");
  }
  const style: Required<ShaderGridStyleUpdate> = {
    lineColor: options.lineColor ?? "#e63946",
    lineWidth: options.lineWidth ?? 1,
    lineOpacity: options.lineOpacity ?? 0.9,
  };
  validateStyle(style);
  let color = parseHexColor(style.lineColor);
  const layerSettings: ShaderGridLayerUpdate = {
    beforeId: options.beforeId,
    minzoom: options.minzoom,
    maxzoom: options.maxzoom,
    slot: options.slot,
  };
  const id = options.id ?? createDefaultLayerId(map);
  let removed = false;
  let visible = true;
  let gl: ShaderGl | undefined;
  let resources: ShaderResources | undefined;
  let drapedTilesDirty = false;
  const tileVertices = new Float32Array(6 * 13);
  const mercatorMatrixBuffer = new Float32Array(16);
  const globeMatrixBuffer = new Float32Array(16);
  const globeProductBuffer = new Float64Array(16);
  const handle: ShaderGridHandle = {
    renderer: "webgl",
    update(next): void {
      validateStyle(next);
      drapedTilesDirty = true;
      if (
        next.beforeId !== undefined ||
        next.minzoom !== undefined ||
        next.maxzoom !== undefined ||
        next.slot !== undefined
      ) {
        if (next.beforeId !== undefined) layerSettings.beforeId = next.beforeId;
        if (next.minzoom !== undefined) layerSettings.minzoom = next.minzoom;
        if (next.maxzoom !== undefined) layerSettings.maxzoom = next.maxzoom;
        if (next.slot !== undefined) layerSettings.slot = next.slot;
        whenStyleReady(map, () => {
          if (!removed && map.getLayer(id)) {
            updateLayerSettings(map, id, next, () => {});
          }
        });
      }
      if (next.lineColor !== undefined) {
        style.lineColor = next.lineColor;
        color = parseHexColor(next.lineColor);
      }
      if (next.lineWidth !== undefined) style.lineWidth = next.lineWidth;
      if (next.lineOpacity !== undefined) style.lineOpacity = next.lineOpacity;
      map.triggerRepaint?.();
    },
    show(): void {
      if (!removed) {
        visible = true;
        drapedTilesDirty = true;
        map.triggerRepaint?.();
      }
    },
    hide(): void {
      if (!removed) {
        visible = false;
        drapedTilesDirty = true;
        map.triggerRepaint?.();
      }
    },
    remove(): void {
      if (removed) {
        return;
      }
      removed = true;
      map.off("webglcontextlost", handleContextLost);
      map.off("webglcontextrestored", handleContextRestored);
      removeLayerImmediately(map, id);
    },
  };

  const releaseResources = (): void => {
    if (gl && resources) {
      gl.deleteBuffer(resources.buffer);
      gl.deleteBuffer(resources.tileBuffer);
      gl.deleteProgram(resources.program);
    }
    resources = undefined;
  };
  const initialize = (context: ShaderGl): void => {
    releaseResources();
    gl = context;
    resources = createResources(context, surface.vertices);
  };
  const handleContextRestored = (): void => {
    if (gl && !removed) {
      initialize(gl);
      drapedTilesDirty = true;
      map.triggerRepaint?.();
    }
  };
  const handleContextLost = (): void => {
    resources = undefined;
  };
  const customLayer = {
    id,
    type: "custom",
    renderingMode: "2d",
    wrapTileId: true,
    slot: options.slot,
    onAdd(_map: unknown, context: ShaderGl): void {
      initialize(context);
    },
    render(
      context: ShaderGl,
      matrix: number[],
      projection?: ShaderProjection,
      projectionToMercatorMatrix?: number[],
      projectionToMercatorTransition?: number,
      _centerInMercator?: number[],
      _pixelsPerMeterRatio?: number,
      renderParameters?: ShaderRenderParameters,
    ): void {
      const zoom = map.getZoom?.();
      if (
        removed ||
        !visible ||
        !resources ||
        (zoom !== undefined &&
          ((layerSettings.minzoom !== undefined && zoom < layerSettings.minzoom) ||
            (layerSettings.maxzoom !== undefined && zoom >= layerSettings.maxzoom)))
      ) {
        return;
      }
      const viewport = context.getParameter(context.VIEWPORT) as ArrayLike<number> | null;
      if (!viewport || viewport.length < 4 || viewport[2] <= 0 || viewport[3] <= 0) {
        throw new GridError("WebGL returned an invalid viewport for the shader grid");
      }
      const isGlobe = projection?.name === "globe";
      if (
        isGlobe &&
        (!projectionToMercatorMatrix || projectionToMercatorTransition === undefined)
      ) {
        throw new GridError("globe shader rendering requires Mapbox's globe projection matrices");
      }
      const mercatorMatrix = matrixRelativeToAnchor(matrix, anchor, mercatorMatrixBuffer);
      const globeMatrix =
        isGlobe && projectionToMercatorMatrix
          ? matrixRelativeToPoint(
              multiplyMatrices(matrix, projectionToMercatorMatrix, globeProductBuffer),
              surface.globeAnchor,
              globeMatrixBuffer,
            )
          : mercatorMatrix;
      const transition = isGlobe ? (projectionToMercatorTransition ?? 0) : 1;
      const clippingPlane = isGlobe ? renderParameters?.globeClippingPlane : undefined;
      const localClippingPlane: [number, number, number, number] = clippingPlane
        ? [
            clippingPlane[0],
            clippingPlane[1],
            clippingPlane[2],
            clippingPlane[3] +
              clippingPlane[0] * surface.globeAnchor[0] +
              clippingPlane[1] * surface.globeAnchor[1] +
              clippingPlane[2] * surface.globeAnchor[2],
          ]
        : [0, 0, 1, 0];
      const attributes = [
        resources.position,
        resources.other,
        resources.side,
        resources.globePosition,
        resources.globeOther,
        resources.grid,
      ];
      const state = captureGlState(context, attributes);
      try {
        context.useProgram(resources.program);
        context.bindBuffer(context.ARRAY_BUFFER, resources.buffer);
        context.enableVertexAttribArray(resources.position);
        context.vertexAttribPointer(resources.position, 2, context.FLOAT, false, 52, 0);
        context.enableVertexAttribArray(resources.other);
        context.vertexAttribPointer(resources.other, 2, context.FLOAT, false, 52, 8);
        context.enableVertexAttribArray(resources.side);
        context.vertexAttribPointer(resources.side, 1, context.FLOAT, false, 52, 16);
        context.enableVertexAttribArray(resources.globePosition);
        context.vertexAttribPointer(resources.globePosition, 3, context.FLOAT, false, 52, 20);
        context.enableVertexAttribArray(resources.globeOther);
        context.vertexAttribPointer(resources.globeOther, 3, context.FLOAT, false, 52, 32);
        context.enableVertexAttribArray(resources.grid);
        context.vertexAttribPointer(resources.grid, 2, context.FLOAT, false, 52, 44);
        context.uniformMatrix4fv(resources.matrix, false, mercatorMatrix);
        context.uniformMatrix4fv(resources.globeMatrix, false, globeMatrix);
        context.uniform2f(resources.anchor, anchor[0], anchor[1]);
        context.uniform1f(resources.tileMode, 0);
        context.uniform1f(resources.transition, transition);
        context.uniform2f(resources.viewport, viewport[2], viewport[3]);
        context.uniform4f(
          resources.bbox,
          localBounds[0],
          localBounds[1],
          localBounds[2],
          localBounds[3],
        );
        context.uniform2f(resources.steps, steps[0], steps[1]);
        context.uniform2f(resources.origin, localOrigin[0], localOrigin[1]);
        context.uniform1i(resources.edgeBorders, edgeBorders ? 1 : 0);
        context.uniform4f(resources.color, color[0], color[1], color[2], color[3]);
        context.uniform1f(resources.width, style.lineWidth * (map.getPixelRatio?.() ?? 1));
        context.uniform1f(resources.opacity, style.lineOpacity);
        context.uniform4f(resources.clippingPlane, ...localClippingPlane);
        context.uniform1f(resources.clippingActive, clippingPlane ? 1 : 0);
        context.uniform2f(resources.gridOrigin, centerX, centerY);
        context.uniform1i(resources.projectedGrid, projected ? 1 : 0);
        context.disable(context.DEPTH_TEST);
        context.depthMask(false);
        context.enable(context.BLEND);
        context.blendEquationSeparate(context.FUNC_ADD, context.FUNC_ADD);
        context.blendFuncSeparate(
          context.SRC_ALPHA,
          context.ONE_MINUS_SRC_ALPHA,
          context.ONE,
          context.ONE_MINUS_SRC_ALPHA,
        );
        context.drawArrays(context.TRIANGLES, 0, surface.vertices.length / 13);
      } finally {
        restoreGlState(context, state);
      }
    },
    renderToTile(context: ShaderGl, tileId: DrapedTileId): void {
      const zoom = map.getZoom?.();
      if (
        removed ||
        !visible ||
        !resources ||
        (zoom !== undefined &&
          ((layerSettings.minzoom !== undefined && zoom < layerSettings.minzoom) ||
            (layerSettings.maxzoom !== undefined && zoom >= layerSettings.maxzoom)))
      ) {
        return;
      }
      const viewport = context.getParameter(context.VIEWPORT) as ArrayLike<number> | null;
      if (!viewport || viewport.length < 4 || viewport[2] <= 0 || viewport[3] <= 0) {
        return;
      }
      fillDrapedTileVertices(tileVertices, tileId, anchor);
      const attributes = [
        resources.position,
        resources.other,
        resources.side,
        resources.globePosition,
        resources.globeOther,
        resources.grid,
      ];
      const state = captureGlState(context, attributes);
      try {
        context.useProgram(resources.program);
        context.bindBuffer(context.ARRAY_BUFFER, resources.tileBuffer);
        context.bufferData(context.ARRAY_BUFFER, tileVertices, context.STATIC_DRAW);
        context.enableVertexAttribArray(resources.position);
        context.vertexAttribPointer(resources.position, 2, context.FLOAT, false, 52, 0);
        context.enableVertexAttribArray(resources.other);
        context.vertexAttribPointer(resources.other, 2, context.FLOAT, false, 52, 8);
        context.enableVertexAttribArray(resources.side);
        context.vertexAttribPointer(resources.side, 1, context.FLOAT, false, 52, 16);
        context.enableVertexAttribArray(resources.globePosition);
        context.vertexAttribPointer(resources.globePosition, 3, context.FLOAT, false, 52, 20);
        context.enableVertexAttribArray(resources.globeOther);
        context.vertexAttribPointer(resources.globeOther, 3, context.FLOAT, false, 52, 32);
        context.enableVertexAttribArray(resources.grid);
        context.vertexAttribPointer(resources.grid, 2, context.FLOAT, false, 52, 44);
        context.uniform2f(resources.anchor, anchor[0], anchor[1]);
        context.uniform3f(resources.tile, tileId.x, tileId.y, 2 ** tileId.z);
        context.uniform1f(resources.tileMode, 1);
        context.uniform1f(resources.transition, 1);
        context.uniform2f(resources.viewport, viewport[2], viewport[3]);
        context.uniform4f(resources.bbox, ...localBounds);
        context.uniform2f(resources.steps, steps[0], steps[1]);
        context.uniform2f(resources.origin, localOrigin[0], localOrigin[1]);
        context.uniform1i(resources.edgeBorders, edgeBorders ? 1 : 0);
        context.uniform4f(resources.color, color[0], color[1], color[2], color[3]);
        context.uniform1f(resources.width, style.lineWidth * (map.getPixelRatio?.() ?? 1));
        context.uniform1f(resources.opacity, style.lineOpacity);
        context.uniform2f(resources.gridOrigin, centerX, centerY);
        context.uniform1i(resources.projectedGrid, projected ? 1 : 0);
        context.uniform4f(resources.clippingPlane, 0, 0, 1, 0);
        context.uniform1f(resources.clippingActive, 0);
        context.enable(context.BLEND);
        context.blendEquationSeparate(context.FUNC_ADD, context.FUNC_ADD);
        context.blendFuncSeparate(
          context.SRC_ALPHA,
          context.ONE_MINUS_SRC_ALPHA,
          context.ONE,
          context.ONE_MINUS_SRC_ALPHA,
        );
        context.drawArrays(context.TRIANGLES, 0, 6);
      } finally {
        restoreGlState(context, state);
      }
    },
    shouldRerenderTiles(): boolean {
      const dirty = drapedTilesDirty;
      drapedTilesDirty = false;
      return dirty;
    },
    onRemove(_map: unknown, context: ShaderGl): void {
      removed = true;
      map.off("webglcontextlost", handleContextLost);
      map.off("webglcontextrestored", handleContextRestored);
      context.deleteBuffer(resources?.buffer ?? null);
      context.deleteBuffer(resources?.tileBuffer ?? null);
      context.deleteProgram(resources?.program ?? null);
      resources = undefined;
      gl = undefined;
    },
  };

  map.on("webglcontextlost", handleContextLost);
  map.on("webglcontextrestored", handleContextRestored);
  whenStyleReady(map, () => {
    if (!removed) {
      map.addLayer(customLayer, options.beforeId);
    }
  });
  if (options.fit) {
    map.fitBounds(
      [
        [bbox[0], bbox[1]],
        [bbox[2], bbox[3]],
      ],
      options.fit === true ? { padding: 40 } : options.fit,
    );
  }
  return handle;
}

/** Create a GeoJSON fallback handle with shader-style paint values. */
function createGeoJsonFallback(
  map: MapLike,
  id: string,
  handle: {
    update(options: { paint: Record<string, unknown> }): void;
    show(): void;
    hide(): void;
    remove(): void;
  },
  fallbackReason: string,
  initial: ShaderGridStyleUpdate,
  initialLayerSettings: ShaderGridLayerUpdate,
): ShaderGridHandle {
  console.warn(`[mapbox-bbox-grid] Using the GeoJSON renderer: ${fallbackReason}`);
  const style = {
    lineColor: initial.lineColor ?? "#e63946",
    lineWidth: initial.lineWidth ?? 1,
    lineOpacity: initial.lineOpacity ?? 0.9,
  };
  const layerSettings = { ...initialLayerSettings };
  return {
    renderer: "geojson",
    update(next): void {
      validateStyle(next);
      const paint: Record<string, unknown> = {};
      if (next.lineColor !== undefined) {
        style.lineColor = next.lineColor;
        paint["line-color"] = next.lineColor;
      }
      if (next.lineWidth !== undefined) {
        style.lineWidth = next.lineWidth;
        paint["line-width"] = next.lineWidth;
      }
      if (next.lineOpacity !== undefined) {
        style.lineOpacity = next.lineOpacity;
        paint["line-opacity"] = next.lineOpacity;
      }
      if (Object.keys(paint).length > 0) {
        handle.update({ paint });
      }
      if (
        next.beforeId !== undefined ||
        next.minzoom !== undefined ||
        next.maxzoom !== undefined ||
        next.slot !== undefined
      ) {
        const mergedSettings = { ...layerSettings, ...next };
        if (next.beforeId !== undefined) layerSettings.beforeId = next.beforeId;
        if (next.minzoom !== undefined) layerSettings.minzoom = next.minzoom;
        if (next.maxzoom !== undefined) layerSettings.maxzoom = next.maxzoom;
        if (next.slot !== undefined) layerSettings.slot = next.slot;
        whenStyleReady(map, () => {
          if (!map.getLayer(id)) {
            return;
          }
          updateLayerSettings(map, id, next, () => {
            if (!map.setLayerZoomRange) {
              throw new GridError("map does not support updating layer zoom ranges");
            }
            map.setLayerZoomRange(id, mergedSettings.minzoom, mergedSettings.maxzoom);
          });
        });
      }
    },
    show: () => handle.show(),
    hide: () => handle.hide(),
    remove: () => handle.remove(),
  };
}

const PROJECTED_LINE_VERTEX_SHADER = `
attribute vec2 a_pos;
attribute vec2 a_other;
attribute float a_side;
attribute vec3 a_globe_pos;
attribute vec3 a_globe_other;
uniform mat4 u_matrix;
uniform mat4 u_globe_matrix;
uniform vec3 u_tile;
uniform vec2 u_anchor;
uniform float u_tile_mode;
uniform vec2 u_viewport;
uniform float u_line_width;
uniform float u_transition;
varying vec3 v_globe;
void main() {
  vec4 position = mix(
    u_globe_matrix * vec4(a_globe_pos, 1.0),
    u_matrix * vec4(a_pos, 0.0, 1.0),
    u_transition
  );
  vec4 other = mix(
    u_globe_matrix * vec4(a_globe_other, 1.0),
    u_matrix * vec4(a_other, 0.0, 1.0),
    u_transition
  );
  if (u_tile_mode > 0.5) {
    vec2 tilePosition = (a_pos + u_anchor) * u_tile.z - u_tile.xy;
    vec2 tileOther = (a_other + u_anchor) * u_tile.z - u_tile.xy;
    position = vec4(tilePosition.x * 2.0 - 1.0, 1.0 - tilePosition.y * 2.0, 0.0, 1.0);
    other = vec4(tileOther.x * 2.0 - 1.0, 1.0 - tileOther.y * 2.0, 0.0, 1.0);
  }
  vec2 direction = (other.xy / max(other.w, 0.000001) - position.xy / max(position.w, 0.000001)) * u_viewport;
  float magnitude = max(length(direction), 0.000001);
  vec2 normal = vec2(-direction.y, direction.x) / magnitude;
  position.xy += normal * a_side * u_line_width / u_viewport * position.w;
  gl_Position = position;
  v_globe = a_globe_pos;
}`;

const PROJECTED_LINE_FRAGMENT_SHADER = `
precision highp float;
uniform vec4 u_color;
uniform float u_opacity;
uniform vec4 u_globe_clipping_plane;
uniform float u_globe_clipping_active;
uniform float u_transition;
varying vec3 v_globe;
void main() {
  float alpha = u_color.a * u_opacity;
  if (u_globe_clipping_active > 0.5 && u_transition < 1.0) {
    float signedDistance = dot(u_globe_clipping_plane.xyz, v_globe)
      + u_globe_clipping_plane.w;
    alpha *= mix(step(0.0, signedDistance), 1.0, u_transition);
  }
  gl_FragColor = vec4(u_color.rgb, alpha);
}`;

/** Convert WGS84 line features to triangle ribbons in normalized Web Mercator coordinates. */
function projectedGridVertices(
  bounds: ProjectedBounds,
  options: ShaderProjectedGridOptions,
): ProjectedGridMesh {
  const grid = createProjectedGridFromBounds(bounds, {
    crs: options.crs,
    resolution: options.resolution,
    origin: options.origin,
    maxLines: options.maxLines,
    maxSegmentLength: options.maxSegmentLength,
  });
  const segments: {
    start: [number, number];
    end: [number, number];
  }[] = [];
  const maxLatitude = 85.0511287798066;
  const toWorld = (longitude: number, latitude: number): [number, number] => {
    const lat = (Math.max(-maxLatitude, Math.min(maxLatitude, latitude)) * Math.PI) / 180;
    return [longitude / 360 + 0.5, 0.5 - Math.log(Math.tan(Math.PI / 4 + lat / 2)) / (2 * Math.PI)];
  };
  for (const feature of grid.features) {
    if (feature.geometry.type !== "MultiLineString") {
      continue;
    }
    for (const line of feature.geometry.coordinates) {
      for (let index = 0; index + 1 < line.length; index += 1) {
        const start = toWorld(line[index][0], line[index][1]);
        const end = toWorld(line[index + 1][0], line[index + 1][1]);
        if (![...start, ...end].every(Number.isFinite)) {
          throw new GridError("grid cannot be represented in Web Mercator coordinates");
        }
        segments.push({ start, end });
      }
    }
  }
  return meshFromWorldSegments(segments);
}

interface ProjectedGridMesh {
  vertices: Float32Array;
  anchor: readonly [number, number];
  globeAnchor: readonly [number, number, number];
}

/** Build a WebGL mesh from pixel-boundary segments in normalized Web Mercator coordinates. */
function meshFromWorldSegments(
  segments: { start: readonly [number, number]; end: readonly [number, number] }[],
  fixedAnchor?: readonly [number, number],
): ProjectedGridMesh {
  let anchor = fixedAnchor;
  if (!anchor) {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const { start, end } of segments) {
      minX = Math.min(minX, start[0], end[0]);
      minY = Math.min(minY, start[1], end[1]);
      maxX = Math.max(maxX, start[0], end[0]);
      maxY = Math.max(maxY, start[1], end[1]);
    }
    anchor = segments.length ? [(minX + maxX) / 2, (minY + maxY) / 2] : [0.5, 0.5];
  }
  const globeAnchor = worldToGlobe(anchor[0], anchor[1]);
  const vertices = new Float32Array(segments.length * 6 * 11);
  let offset = 0;
  const normalizeZero = (value: number): number => (Math.abs(value) < 1e-14 ? 0 : value);
  const appendVertex = (
    position: readonly [number, number],
    other: readonly [number, number],
    globePosition: readonly [number, number, number],
    globeOther: readonly [number, number, number],
    side: number,
  ): void => {
    vertices[offset++] = normalizeZero(position[0] - anchor[0]);
    vertices[offset++] = normalizeZero(position[1] - anchor[1]);
    vertices[offset++] = normalizeZero(other[0] - anchor[0]);
    vertices[offset++] = normalizeZero(other[1] - anchor[1]);
    vertices[offset++] = side;
    vertices[offset++] = globePosition[0] - globeAnchor[0];
    vertices[offset++] = globePosition[1] - globeAnchor[1];
    vertices[offset++] = globePosition[2] - globeAnchor[2];
    vertices[offset++] = globeOther[0] - globeAnchor[0];
    vertices[offset++] = globeOther[1] - globeAnchor[1];
    vertices[offset++] = globeOther[2] - globeAnchor[2];
  };
  for (const { start, end } of segments) {
    const globeStart = worldToGlobe(start[0], start[1]);
    const globeEnd = worldToGlobe(end[0], end[1]);
    appendVertex(start, end, globeStart, globeEnd, -1);
    appendVertex(start, end, globeStart, globeEnd, 1);
    appendVertex(end, start, globeEnd, globeStart, 1);
    appendVertex(start, end, globeStart, globeEnd, 1);
    appendVertex(end, start, globeEnd, globeStart, -1);
    appendVertex(end, start, globeEnd, globeStart, 1);
  }
  return { vertices, anchor, globeAnchor };
}

type TileCoordinate = readonly [x: number, y: number];
type WorldSegment = { start: readonly [number, number]; end: readonly [number, number] };

const DEFAULT_TILE_SNAPPED_CACHE_SIZE = 240;
const tileSnappedCaches = new WeakMap<MapLike, Map<string, Float32Array>>();
const TILE_TRACE_MAX_ROWS_PER_SLICE = 512;
const TILE_TRACE_SLICE_BUDGET_MS = 8;
const TILE_INTERPOLATION_TOLERANCE = 0.001;
const GDAL_APPROXIMATION_TOLERANCE = 0.125;
const MERCATOR_WORLD_SIZE = 40_075_016.68557849;
const MERCATOR_HALF_WORLD = MERCATOR_WORLD_SIZE / 2;

function getTileSnappedCache(map: MapLike): Map<string, Float32Array> {
  let cache = tileSnappedCaches.get(map);
  if (!cache) {
    cache = new Map<string, Float32Array>();
    tileSnappedCaches.set(map, cache);
  }
  return cache;
}

/** Return visible tiles nearest the viewport centre. */
function visibleTileCoordinates(
  map: MapLike,
  options: ShaderTileSnappedGridOptions,
  chartBounds: readonly [minX: number, minY: number, maxX: number, maxY: number],
): TileCoordinate[] {
  const bounds = map.getBounds();
  const maxLatitude = 85.0511287798066;
  const clampLatitude = (latitude: number): number =>
    Math.max(-maxLatitude, Math.min(maxLatitude, latitude));
  const pixelWorldSize = options.tileSize * 2 ** options.zoom;
  const tileCount = 2 ** options.zoom;
  const west = bounds.getWest();
  const east = bounds.getEast();
  const south = clampLatitude(bounds.getSouth());
  const north = clampLatitude(bounds.getNorth());
  if (![west, east, south, north].every(Number.isFinite) || west > east || south > north) {
    throw new GridError("map bounds must be finite and increasing");
  }
  const pixelX = (longitude: number): number => ((longitude + 180) / 360) * pixelWorldSize;
  const pixelY = (latitude: number): number => {
    const radians = (latitude * Math.PI) / 180;
    return ((1 - Math.log(Math.tan(Math.PI / 4 + radians / 2)) / Math.PI) / 2) * pixelWorldSize;
  };
  const firstTileX = Math.max(
    0,
    Math.floor(pixelX(west) / options.tileSize),
    Math.floor(
      (((chartBounds[0] + 20_037_508.342789244) / 40_075_016.68557849) * pixelWorldSize) /
        options.tileSize,
    ),
  );
  const lastTileX = Math.min(
    tileCount - 1,
    Math.ceil(pixelX(east) / options.tileSize) - 1,
    Math.ceil(
      (((chartBounds[2] + 20_037_508.342789244) / 40_075_016.68557849) * pixelWorldSize) /
        options.tileSize,
    ) - 1,
  );
  const firstTileY = Math.max(
    0,
    Math.floor(pixelY(north) / options.tileSize),
    Math.floor(
      (((20_037_508.342789244 - chartBounds[3]) / 40_075_016.68557849) * pixelWorldSize) /
        options.tileSize,
    ),
  );
  const lastTileY = Math.min(
    tileCount - 1,
    Math.ceil(pixelY(south) / options.tileSize) - 1,
    Math.ceil(
      (((20_037_508.342789244 - chartBounds[1]) / 40_075_016.68557849) * pixelWorldSize) /
        options.tileSize,
    ) - 1,
  );
  if (firstTileX > lastTileX || firstTileY > lastTileY) {
    return [];
  }

  const maxTiles = options.maxTiles;
  const centerX = Math.max(
    firstTileX,
    Math.min(lastTileX, Math.floor(pixelX((west + east) / 2) / options.tileSize)),
  );
  const centerY = Math.max(
    firstTileY,
    Math.min(lastTileY, Math.floor(pixelY((south + north) / 2) / options.tileSize)),
  );
  const candidates: { tile: TileCoordinate; distance: number }[] = [];
  for (let y = firstTileY; y <= lastTileY; y += 1) {
    for (let x = firstTileX; x <= lastTileX; x += 1) {
      const dx = x - centerX;
      const dy = y - centerY;
      candidates.push({ tile: [x, y], distance: dx * dx + dy * dy });
    }
  }
  candidates.sort(
    (a, b) => a.distance - b.distance || a.tile[1] - b.tile[1] || a.tile[0] - b.tile[0],
  );
  const selected = maxTiles === undefined ? candidates : candidates.slice(0, maxTiles);
  return selected.map(({ tile }) => tile);
}

/** Trace one tile incrementally, interpolating projected pixel rows where the affine error allows. */
function* traceTileSegments(
  tile: TileCoordinate,
  options: ShaderTileSnappedGridOptions,
  toChart: (point: [number, number]) => [number, number],
): Generator<void, WorldSegment[], void> {
  const [tileX, tileY] = tile;
  const size = options.tileSize;
  const worldSize = options.tileSize * 2 ** options.zoom;
  const [originX, pixelWidth, rowRotation, originY, columnRotation, pixelHeight] =
    options.affine_transform;
  const determinant = pixelWidth * pixelHeight - rowRotation * columnRotation;
  const [rows, columns] = options.shape;
  const isMercatorChart = options.crs === "EPSG:3857";
  const columnX = pixelHeight / determinant;
  const columnY = -rowRotation / determinant;
  const columnOffset = -columnX * originX - columnY * originY;
  const rowX = -columnRotation / determinant;
  const rowY = pixelWidth / determinant;
  const rowOffset = -rowX * originX - rowY * originY;
  const projectPixel = (column: number, row: number): [number, number] => {
    const globalX = tileX * size + column;
    const globalY = tileY * size + row;
    const mercatorY = MERCATOR_HALF_WORLD - ((globalY + 0.5) / worldSize) * MERCATOR_WORLD_SIZE;
    const mercatorX = ((globalX + 0.5) / worldSize) * MERCATOR_WORLD_SIZE - MERCATOR_HALF_WORLD;
    return toChart([mercatorX, mercatorY]);
  };
  const toWorld = (column: number, row: number): [number, number] => {
    const x = (tileX * size + column) / worldSize;
    const y = (tileY * size + row) / worldSize;
    return [x === 0 ? 0 : x, y === 0 ? 0 : y];
  };
  const segments: WorldSegment[] = [];
  const verticalRunStarts = new Float64Array(size + 1);
  verticalRunStarts.fill(Number.NaN);
  type InterpolationSpan = {
    start: number;
    middle: number;
    end: number;
    startPoint: [number, number];
    middlePoint: [number, number];
    endPoint: [number, number];
    exact: boolean;
  };
  const spans: InterpolationSpan[] = [];
  const appendSpans = (
    row: number,
    start: number,
    startPoint: [number, number],
    end: number,
    endPoint: [number, number],
    depth: number,
  ): void => {
    const middle = (start + end) / 2;
    const middlePoint = projectPixel(middle, row);
    const predictedColumn =
      columnX * ((startPoint[0] + endPoint[0]) / 2) +
      columnY * ((startPoint[1] + endPoint[1]) / 2) +
      columnOffset;
    const predictedRow =
      rowX * ((startPoint[0] + endPoint[0]) / 2) +
      rowY * ((startPoint[1] + endPoint[1]) / 2) +
      rowOffset;
    const actualColumn = columnX * middlePoint[0] + columnY * middlePoint[1] + columnOffset;
    const actualRow = rowX * middlePoint[0] + rowY * middlePoint[1] + rowOffset;
    const exact =
      Math.hypot(actualColumn - predictedColumn, actualRow - predictedRow) >
      TILE_INTERPOLATION_TOLERANCE;
    if (exact && end - start > 2 && depth < 16) {
      appendSpans(row, start, startPoint, middle, middlePoint, depth + 1);
      appendSpans(row, middle, middlePoint, end, endPoint, depth + 1);
      return;
    }
    spans.push({ start, middle, end, startPoint, middlePoint, endPoint, exact });
  };
  const sampleRow = (row: number, cells: Float64Array): void => {
    if ((options.resampling ?? "gdal-approx") === "gdal-approx") {
      const globalY = tileY * size + row;
      if (globalY < 0 || globalY >= worldSize) {
        cells.fill(-1);
        return;
      }

      const last = size - 1;
      type SourcePixel = { column: number; row: number };
      type ApproximationSpan = {
        start: number;
        end: number;
        first: SourcePixel;
        last: SourcePixel;
      };
      const projectSourcePixel = (column: number): SourcePixel => {
        const point = projectPixel(column, row);
        return {
          column: columnX * point[0] + columnY * point[1] + columnOffset,
          row: rowX * point[0] + rowY * point[1] + rowOffset,
        };
      };
      const spans: ApproximationSpan[] = [];
      const appendSpan = (
        start: number,
        end: number,
        first: SourcePixel,
        lastPixel: SourcePixel,
      ): void => {
        if (end - start <= 1) {
          spans.push({ start, end, first, last: lastPixel });
          return;
        }
        const middle = start + Math.floor((end - start) / 2);
        const middlePixel = projectSourcePixel(middle);
        const ratio = (middle - start) / (end - start);
        const error =
          Math.abs(
            middlePixel.column - (first.column + (lastPixel.column - first.column) * ratio),
          ) + Math.abs(middlePixel.row - (first.row + (lastPixel.row - first.row) * ratio));
        if (error > GDAL_APPROXIMATION_TOLERANCE) {
          appendSpan(start, middle, first, middlePixel);
          appendSpan(middle, end, middlePixel, lastPixel);
        } else {
          spans.push({ start, end, first, last: lastPixel });
        }
      };
      if (last > 0) {
        appendSpan(0, last, projectSourcePixel(0), projectSourcePixel(last));
      }

      let spanIndex = 0;

      for (let column = 0; column <= size; column += 1) {
        const globalX = tileX * size + column;
        if (globalX < 0 || globalX >= worldSize) {
          cells[column] = -1;
          continue;
        }

        let pixelColumn: number;
        let pixelRow: number;
        if (column === size || last === 0) {
          const point = projectSourcePixel(column);
          pixelColumn = point.column;
          pixelRow = point.row;
        } else {
          while (spanIndex < spans.length - 1 && column > spans[spanIndex].end) {
            spanIndex += 1;
          }
          const span = spans[spanIndex];
          const ratio = (column - span.start) / (span.end - span.start);
          pixelColumn = span.first.column + (span.last.column - span.first.column) * ratio;
          pixelRow = span.first.row + (span.last.row - span.first.row) * ratio;
        }

        const cellColumn = Math.floor(pixelColumn + 1e-10);
        const cellRow = Math.floor(pixelRow + 1e-10);
        cells[column] =
          cellRow >= 0 && cellRow < rows && cellColumn >= 0 && cellColumn < columns
            ? cellRow * columns + cellColumn
            : -1;
      }
      return;
    }

    if (isMercatorChart) {
      const globalY = tileY * size + row;
      const globalX = tileX * size;
      const mercatorPixelSize = MERCATOR_WORLD_SIZE / worldSize;
      const x = ((globalX + 0.5) / worldSize) * MERCATOR_WORLD_SIZE - MERCATOR_HALF_WORLD;
      const y = MERCATOR_HALF_WORLD - ((globalY + 0.5) / worldSize) * MERCATOR_WORLD_SIZE;
      const firstColumn = columnX * x + columnY * y + columnOffset;
      const firstRasterRow = rowX * x + rowY * y + rowOffset;
      const columnIncrement = columnX * mercatorPixelSize;
      const rowIncrement = rowX * mercatorPixelSize;
      const columnRoundoff =
        Number.EPSILON *
        64 *
        (Math.abs(columnX * x) +
          Math.abs(columnY * y) +
          Math.abs(columnOffset) +
          size * Math.abs(columnIncrement));
      const rowRoundoff =
        Number.EPSILON *
        64 *
        (Math.abs(rowX * x) +
          Math.abs(rowY * y) +
          Math.abs(rowOffset) +
          size * Math.abs(rowIncrement));
      for (let column = 0; column <= size; column += 1) {
        const pixelX = globalX + column;
        if (pixelX < 0 || pixelX >= worldSize || globalY < 0 || globalY >= worldSize) {
          cells[column] = -1;
          continue;
        }
        let pixelColumn = firstColumn + column * columnIncrement;
        let pixelRow = firstRasterRow + column * rowIncrement;
        if (
          Math.abs(pixelColumn - Math.round(pixelColumn)) <= columnRoundoff ||
          Math.abs(pixelRow - Math.round(pixelRow)) <= rowRoundoff
        ) {
          const point = projectPixel(column, row);
          pixelColumn = columnX * point[0] + columnY * point[1] + columnOffset;
          pixelRow = rowX * point[0] + rowY * point[1] + rowOffset;
        }
        const cellColumn = Math.floor(pixelColumn);
        const cellRow = Math.floor(pixelRow);
        cells[column] =
          cellRow >= 0 && cellRow < rows && cellColumn >= 0 && cellColumn < columns
            ? cellRow * columns + cellColumn
            : -1;
      }
      return;
    }
    spans.length = 0;
    appendSpans(row, 0, projectPixel(0, row), size, projectPixel(size, row), 0);
    let spanIndex = 0;
    for (let column = 0; column <= size; column += 1) {
      const globalX = tileX * size + column;
      const globalY = tileY * size + row;
      if (globalX < 0 || globalX >= worldSize || globalY < 0 || globalY >= worldSize) {
        cells[column] = -1;
        continue;
      }
      while (spanIndex < spans.length - 1 && column > spans[spanIndex].end) {
        spanIndex += 1;
      }
      const span = spans[spanIndex];
      let x: number;
      let y: number;
      if (column === span.start) {
        x = span.startPoint[0];
        y = span.startPoint[1];
      } else if (column === span.middle) {
        x = span.middlePoint[0];
        y = span.middlePoint[1];
      } else if (column === span.end) {
        x = span.endPoint[0];
        y = span.endPoint[1];
      } else if (span.exact) {
        const point = projectPixel(column, row);
        x = point[0];
        y = point[1];
      } else if (column < span.middle) {
        const ratio = (column - span.start) / (span.middle - span.start);
        x = span.startPoint[0] + (span.middlePoint[0] - span.startPoint[0]) * ratio;
        y = span.startPoint[1] + (span.middlePoint[1] - span.startPoint[1]) * ratio;
      } else {
        const ratio = (column - span.middle) / (span.end - span.middle);
        x = span.middlePoint[0] + (span.endPoint[0] - span.middlePoint[0]) * ratio;
        y = span.middlePoint[1] + (span.endPoint[1] - span.middlePoint[1]) * ratio;
      }
      let pixelColumn = columnX * x + columnY * y + columnOffset;
      let pixelRow = rowX * x + rowY * y + rowOffset;
      const columnFraction = pixelColumn - Math.floor(pixelColumn);
      const rowFraction = pixelRow - Math.floor(pixelRow);
      if (
        !span.exact &&
        column !== size &&
        (Math.min(columnFraction, 1 - columnFraction) <= TILE_INTERPOLATION_TOLERANCE ||
          Math.min(rowFraction, 1 - rowFraction) <= TILE_INTERPOLATION_TOLERANCE)
      ) {
        const point = projectPixel(column, row);
        pixelColumn = columnX * point[0] + columnY * point[1] + columnOffset;
        pixelRow = rowX * point[0] + rowY * point[1] + rowOffset;
      }
      const cellColumn = Math.floor(pixelColumn);
      const cellRow = Math.floor(pixelRow);
      cells[column] =
        cellRow >= 0 && cellRow < rows && cellColumn >= 0 && cellColumn < columns
          ? cellRow * columns + cellColumn
          : -1;
    }
  };

  let current = new Float64Array(size + 1);
  let below = new Float64Array(size + 1);
  sampleRow(0, current);
  for (let row = 0; row < size; row += 1) {
    sampleRow(row + 1, below);
    for (let edgeX = 1; edgeX <= size; edgeX += 1) {
      const differs =
        edgeX <= size &&
        current[edgeX - 1] >= 0 &&
        current[edgeX] >= 0 &&
        current[edgeX - 1] !== current[edgeX];
      const start = verticalRunStarts[edgeX];
      if (differs && Number.isNaN(start)) {
        verticalRunStarts[edgeX] = row;
      } else if (!differs && !Number.isNaN(start)) {
        segments.push({
          start: toWorld(edgeX, start),
          end: toWorld(edgeX, row),
        });
        verticalRunStarts[edgeX] = Number.NaN;
      }
    }
    let horizontalRunStart = -1;
    for (let x = 0; x < size; x += 1) {
      const horizontalEdge = current[x] >= 0 && below[x] >= 0 && current[x] !== below[x];
      if (horizontalEdge && horizontalRunStart < 0) {
        horizontalRunStart = x;
      } else if (!horizontalEdge && horizontalRunStart >= 0) {
        segments.push({
          start: toWorld(horizontalRunStart, row + 1),
          end: toWorld(x, row + 1),
        });
        horizontalRunStart = -1;
      }
    }
    if (horizontalRunStart >= 0) {
      segments.push({
        start: toWorld(horizontalRunStart, row + 1),
        end: toWorld(size, row + 1),
      });
    }
    const previous = current;
    current = below;
    below = previous;
    yield;
  }
  for (let edgeX = 1; edgeX <= size; edgeX += 1) {
    const start = verticalRunStarts[edgeX];
    if (!Number.isNaN(start)) {
      segments.push({ start: toWorld(edgeX, start), end: toWorld(edgeX, size) });
    }
  }
  return segments;
}

/** Build a visible tile mesh in short main-thread slices while retaining traced tiles in an LRU. */
function buildTileSnappedMesh(
  map: MapLike,
  options: ShaderTileSnappedGridOptions,
  toChart: (point: [number, number]) => [number, number],
  chartBounds: readonly [minX: number, minY: number, maxX: number, maxY: number],
  anchor: readonly [number, number],
  globeAnchor: readonly [number, number, number],
  cacheNamespace: string,
  cache: Map<string, Float32Array>,
  previousTileSet: { key: string; mesh: ProjectedGridMesh } | undefined,
  saveTileSet: (key: string, mesh: ProjectedGridMesh) => void,
  publishMesh: (mesh: ProjectedGridMesh) => void,
  isCancelled: () => boolean,
): Promise<ProjectedGridMesh> {
  const minZoom = options.minZoom ?? Math.max(0, options.zoom - 1);
  if ((map.getZoom?.() ?? minZoom) < minZoom || isCancelled()) {
    return Promise.resolve({ vertices: new Float32Array(0), anchor, globeAnchor });
  }
  const coordinates = visibleTileCoordinates(map, options, chartBounds);
  const tileSetKey = coordinates.map(([x, y]) => `${x}/${y}`).join(",");
  if (previousTileSet?.key === tileSetKey) {
    return Promise.resolve(previousTileSet.mesh);
  }
  const tileVertices: Float32Array[] = [];
  const cacheSize = options.maxCachedTiles ?? DEFAULT_TILE_SNAPPED_CACHE_SIZE;
  let tileIndex = 0;
  let generator: Generator<void, WorldSegment[], void> | undefined;
  let tracingTile: TileCoordinate | undefined;
  let rowsInSlice = 0;
  const mergedMesh = (): ProjectedGridMesh => {
    const vertices = new Float32Array(tileVertices.reduce((count, tile) => count + tile.length, 0));
    let offset = 0;
    for (const tile of tileVertices) {
      vertices.set(tile, offset);
      offset += tile.length;
    }
    return { vertices, anchor, globeAnchor };
  };

  return new Promise((resolve, reject) => {
    const processSlice = (): void => {
      if (isCancelled() || (map.getZoom?.() ?? minZoom) < minZoom) {
        resolve({ vertices: new Float32Array(0), anchor, globeAnchor });
        return;
      }
      try {
        rowsInSlice = 0;
        const sliceStart = globalThis.performance.now();
        while (
          tileIndex < coordinates.length &&
          rowsInSlice < TILE_TRACE_MAX_ROWS_PER_SLICE &&
          (rowsInSlice === 0 ||
            globalThis.performance.now() - sliceStart < TILE_TRACE_SLICE_BUDGET_MS)
        ) {
          if (!generator) {
            const coordinate = coordinates[tileIndex];
            const key = `${cacheNamespace}:${coordinate[0]}/${coordinate[1]}`;
            const cached = cache.get(key);
            if (cached) {
              cache.delete(key);
              cache.set(key, cached);
              tileVertices.push(cached);
              tileIndex += 1;
              continue;
            }
            tracingTile = coordinate;
            generator = traceTileSegments(coordinate, options, toChart);
          }
          const result = generator.next();
          if (result.done) {
            if (!tracingTile) {
              throw new GridError("tile tracing completed without an active tile");
            }
            const key = `${cacheNamespace}:${tracingTile[0]}/${tracingTile[1]}`;
            const tileGeometry = meshFromWorldSegments(result.value, anchor).vertices;
            cache.set(key, tileGeometry);
            while (cache.size > cacheSize) {
              const leastRecentlyUsed = cache.keys().next().value;
              if (leastRecentlyUsed === undefined) {
                break;
              }
              cache.delete(leastRecentlyUsed);
            }
            tileVertices.push(tileGeometry);
            generator = undefined;
            tracingTile = undefined;
            tileIndex += 1;
          } else {
            rowsInSlice += 1;
          }
        }
        if (tileIndex >= coordinates.length) {
          const mesh = mergedMesh();
          if (!isCancelled()) {
            saveTileSet(tileSetKey, mesh);
            publishMesh(mesh);
          }
          resolve(mesh);
        } else {
          setTimeout(processSlice, 0);
        }
      } catch (error) {
        reject(error);
      }
    };
    setTimeout(processSlice, 0);
  });
}

interface ProjectedShaderResources {
  program: object;
  buffer: object;
  tileBuffer: object;
  position: number;
  other: number;
  side: number;
  globePosition: number;
  globeOther: number;
  matrix: object;
  globeMatrix: object;
  tile: object;
  anchor: object;
  tileMode: object;
  transition: object;
  viewport: object;
  clippingPlane: object;
  clippingActive: object;
  color: object;
  width: object;
  opacity: object;
}

/** Create shader resources and upload the projected grid's triangle mesh. */
function createProjectedShaderResources(
  gl: ShaderGl,
  vertices: Float32Array,
): ProjectedShaderResources {
  const isWebGL2 = String(gl.getParameter(gl.VERSION)).includes("WebGL 2");
  const vertexSource = isWebGL2
    ? `#version 300 es
in vec2 a_pos;
in vec2 a_other;
in float a_side;
in vec3 a_globe_pos;
in vec3 a_globe_other;
uniform mat4 u_matrix;
uniform mat4 u_globe_matrix;
uniform vec3 u_tile;
uniform vec2 u_anchor;
uniform float u_tile_mode;
uniform vec2 u_viewport;
uniform float u_line_width;
uniform float u_transition;
out vec3 v_globe;
void main() {
  vec4 position = mix(
    u_globe_matrix * vec4(a_globe_pos, 1.0),
    u_matrix * vec4(a_pos, 0.0, 1.0),
    u_transition
  );
  vec4 other = mix(
    u_globe_matrix * vec4(a_globe_other, 1.0),
    u_matrix * vec4(a_other, 0.0, 1.0),
    u_transition
  );
  if (u_tile_mode > 0.5) {
    vec2 tilePosition = (a_pos + u_anchor) * u_tile.z - u_tile.xy;
    vec2 tileOther = (a_other + u_anchor) * u_tile.z - u_tile.xy;
    position = vec4(tilePosition.x * 2.0 - 1.0, 1.0 - tilePosition.y * 2.0, 0.0, 1.0);
    other = vec4(tileOther.x * 2.0 - 1.0, 1.0 - tileOther.y * 2.0, 0.0, 1.0);
  }
  vec2 direction = (other.xy / max(other.w, 0.000001) - position.xy / max(position.w, 0.000001)) * u_viewport;
  float magnitude = max(length(direction), 0.000001);
  vec2 normal = vec2(-direction.y, direction.x) / magnitude;
  position.xy += normal * a_side * u_line_width / u_viewport * position.w;
  gl_Position = position;
  v_globe = a_globe_pos;
}`
    : PROJECTED_LINE_VERTEX_SHADER;
  const fragmentSource = isWebGL2
    ? `#version 300 es
precision highp float;
uniform vec4 u_color;
uniform float u_opacity;
uniform vec4 u_globe_clipping_plane;
uniform float u_globe_clipping_active;
uniform float u_transition;
in vec3 v_globe;
out vec4 fragColor;
void main() {
  float alpha = u_color.a * u_opacity;
  if (u_globe_clipping_active > 0.5 && u_transition < 1.0) {
    float signedDistance = dot(u_globe_clipping_plane.xyz, v_globe)
      + u_globe_clipping_plane.w;
    alpha *= mix(step(0.0, signedDistance), 1.0, u_transition);
  }
  fragColor = vec4(u_color.rgb, alpha);
}`
    : PROJECTED_LINE_FRAGMENT_SHADER;
  const vertex = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
  let fragment: object | undefined;
  let program: object | null = null;
  try {
    fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
    program = gl.createProgram();
    if (!program) {
      throw new GridError("WebGL could not allocate a projected-grid program");
    }
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new GridError(
        `projected-grid shader linking failed: ${gl.getProgramInfoLog(program) ?? "unknown link error"}`,
      );
    }
    const position = gl.getAttribLocation(program, "a_pos");
    const other = gl.getAttribLocation(program, "a_other");
    const side = gl.getAttribLocation(program, "a_side");
    const globePosition = gl.getAttribLocation(program, "a_globe_pos");
    const globeOther = gl.getAttribLocation(program, "a_globe_other");
    const matrix = gl.getUniformLocation(program, "u_matrix");
    const globeMatrix = gl.getUniformLocation(program, "u_globe_matrix");
    const tile = gl.getUniformLocation(program, "u_tile");
    const anchor = gl.getUniformLocation(program, "u_anchor");
    const tileMode = gl.getUniformLocation(program, "u_tile_mode");
    const transition = gl.getUniformLocation(program, "u_transition");
    const viewport = gl.getUniformLocation(program, "u_viewport");
    const clippingPlane = gl.getUniformLocation(program, "u_globe_clipping_plane");
    const clippingActive = gl.getUniformLocation(program, "u_globe_clipping_active");
    const color = gl.getUniformLocation(program, "u_color");
    const width = gl.getUniformLocation(program, "u_line_width");
    const opacity = gl.getUniformLocation(program, "u_opacity");
    if (
      position < 0 ||
      other < 0 ||
      side < 0 ||
      globePosition < 0 ||
      globeOther < 0 ||
      !matrix ||
      !globeMatrix ||
      !tile ||
      !anchor ||
      !tileMode ||
      !transition ||
      !viewport ||
      !clippingPlane ||
      !clippingActive ||
      !color ||
      !width ||
      !opacity
    ) {
      throw new GridError("projected-grid shader is missing a required attribute or uniform");
    }
    const buffer = gl.createBuffer();
    if (!buffer) {
      throw new GridError("WebGL could not allocate a projected-grid buffer");
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
    const tileBuffer = gl.createBuffer();
    if (!tileBuffer) {
      gl.deleteBuffer(buffer);
      throw new GridError("WebGL could not allocate a projected-grid tile buffer");
    }
    return {
      program,
      buffer,
      tileBuffer,
      position,
      other,
      side,
      globePosition,
      globeOther,
      matrix,
      globeMatrix,
      tile,
      anchor,
      tileMode,
      transition,
      viewport,
      clippingPlane,
      clippingActive,
      color,
      width,
      opacity,
    };
  } catch (error) {
    if (program) {
      gl.deleteProgram(program);
    }
    throw error;
  } finally {
    gl.deleteShader(vertex);
    if (fragment) {
      gl.deleteShader(fragment);
    }
  }
}

/** Draw a projected-CRS line mesh with screen-space-width shader ribbons. */
type ShaderMeshLayerOptions = ShaderGridStyleUpdate &
  ShaderGridLayerUpdate & {
    id?: string;
    minBuildZoom?: number;
  };

function createProjectedGeometryGrid(
  map: MapLike,
  options: ShaderMeshLayerOptions,
  vertices: Float32Array,
  anchor: readonly [number, number],
  globeAnchor: readonly [number, number, number],
  refreshMesh?: (
    publishMesh: (mesh: ProjectedGridMesh) => void,
  ) => ProjectedGridMesh | Promise<ProjectedGridMesh>,
  cancelRefresh?: () => void,
): ShaderGridHandle {
  const style: Required<ShaderGridStyleUpdate> = {
    lineColor: options.lineColor ?? "#e63946",
    lineWidth: options.lineWidth ?? 1,
    lineOpacity: options.lineOpacity ?? 0.9,
  };
  validateStyle(style);
  let color = parseHexColor(style.lineColor);
  const layerSettings: ShaderGridLayerUpdate = {
    beforeId: options.beforeId,
    minzoom: options.minzoom,
    maxzoom: options.maxzoom,
    slot: options.slot,
  };
  const id = options.id ?? createDefaultLayerId(map);
  let removed = false;
  let visible = true;
  let gl: ShaderGl | undefined;
  let resources: ProjectedShaderResources | undefined;
  const drapedMeshCache = new Map<string, Float32Array>();
  const mercatorMatrixBuffer = new Float32Array(16);
  const globeMatrixBuffer = new Float32Array(16);
  const globeProductBuffer = new Float64Array(16);
  let mesh: ProjectedGridMesh = { vertices, anchor, globeAnchor };
  let drapedTilesDirty = false;
  let refreshInProgress = false;
  let refreshQueued = false;
  const releaseResources = (): void => {
    if (gl && resources) {
      gl.deleteBuffer(resources.buffer);
      gl.deleteBuffer(resources.tileBuffer);
      gl.deleteProgram(resources.program);
    }
    resources = undefined;
  };
  const initialize = (context: ShaderGl): void => {
    releaseResources();
    gl = context;
    resources = createProjectedShaderResources(context, mesh.vertices);
  };
  const handleContextLost = (): void => {
    resources = undefined;
  };
  const uploadMesh = (nextMesh: ProjectedGridMesh): void => {
    if (nextMesh === mesh) {
      map.triggerRepaint?.();
      return;
    }
    mesh = nextMesh;
    drapedMeshCache.clear();
    drapedTilesDirty = true;
    if (gl && resources) {
      const previousBuffer = gl.getParameter(gl.ARRAY_BUFFER_BINDING) as object | null;
      gl.bindBuffer(gl.ARRAY_BUFFER, resources.buffer);
      gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, previousBuffer);
    }
    map.triggerRepaint?.();
  };
  const verticesForTile = (tile: DrapedTileId, padding: number): Float32Array => {
    const key = `${tile.z}/${tile.x}/${tile.y}`;
    const cached = drapedMeshCache.get(key);
    if (cached) {
      drapedMeshCache.delete(key);
      drapedMeshCache.set(key, cached);
      return cached;
    }
    const scale = 2 ** tile.z;
    const west = tile.x / scale - padding;
    const east = (tile.x + 1) / scale + padding;
    const north = tile.y / scale - padding;
    const south = (tile.y + 1) / scale + padding;
    const chunks: Float32Array[] = [];
    let length = 0;
    for (let offset = 0; offset < mesh.vertices.length; offset += 6 * 11) {
      const localStartX = mesh.vertices[offset];
      const localStartY = mesh.vertices[offset + 1];
      const localEndX = mesh.vertices[offset + 2];
      const localEndY = mesh.vertices[offset + 3];
      if (
        localStartX === undefined ||
        localStartY === undefined ||
        localEndX === undefined ||
        localEndY === undefined
      ) {
        continue;
      }
      const startX = localStartX + mesh.anchor[0];
      const startY = localStartY + mesh.anchor[1];
      const endX = localEndX + mesh.anchor[0];
      const endY = localEndY + mesh.anchor[1];
      if (
        Math.min(startX, endX) <= east &&
        Math.max(startX, endX) >= west &&
        Math.min(startY, endY) <= south &&
        Math.max(startY, endY) >= north
      ) {
        const chunk = mesh.vertices.subarray(offset, offset + 6 * 11);
        chunks.push(chunk);
        length += chunk.length;
      }
    }
    const vertices = new Float32Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      vertices.set(chunk, offset);
      offset += chunk.length;
    }
    drapedMeshCache.set(key, vertices);
    while (drapedMeshCache.size > 64) {
      const oldest = drapedMeshCache.keys().next().value;
      if (oldest === undefined) break;
      drapedMeshCache.delete(oldest);
    }
    return vertices;
  };
  const handleMoveEnd = (): void => {
    if (!refreshMesh || removed) {
      return;
    }
    if (refreshInProgress) {
      refreshQueued = true;
      return;
    }
    refreshInProgress = true;
    Promise.resolve()
      .then(() =>
        refreshMesh((partialMesh) => {
          if (!removed) uploadMesh(partialMesh);
        }),
      )
      .then((nextMesh) => {
        if (!removed) {
          uploadMesh(nextMesh);
        }
      })
      .catch((error: unknown) => {
        console.error("[mapbox-bbox-grid] Tile-snapped grid mesh generation failed:", error);
      })
      .finally(() => {
        refreshInProgress = false;
        if (refreshQueued && !removed) {
          refreshQueued = false;
          handleMoveEnd();
        }
      });
  };
  const handleContextRestored = (): void => {
    if (gl && !removed) {
      initialize(gl);
      drapedTilesDirty = true;
      map.triggerRepaint?.();
    }
  };
  const handle: ShaderGridHandle = {
    renderer: "webgl",
    update(next): void {
      validateStyle(next);
      drapedTilesDirty = true;
      if (next.lineWidth !== undefined) {
        drapedMeshCache.clear();
      }
      if (
        next.beforeId !== undefined ||
        next.minzoom !== undefined ||
        next.maxzoom !== undefined ||
        next.slot !== undefined
      ) {
        updateLayerSettings(map, id, next, (minzoom, maxzoom) => {
          layerSettings.minzoom = minzoom;
          layerSettings.maxzoom = maxzoom;
        });
        Object.assign(layerSettings, next);
      }
      if (next.lineColor !== undefined) {
        style.lineColor = next.lineColor;
        color = parseHexColor(next.lineColor);
      }
      if (next.lineWidth !== undefined) style.lineWidth = next.lineWidth;
      if (next.lineOpacity !== undefined) style.lineOpacity = next.lineOpacity;
      map.triggerRepaint?.();
    },
    show(): void {
      if (!removed) {
        visible = true;
        drapedTilesDirty = true;
        map.triggerRepaint?.();
      }
    },
    hide(): void {
      if (!removed) {
        visible = false;
        drapedTilesDirty = true;
        map.triggerRepaint?.();
      }
    },
    remove(): void {
      if (!removed) {
        removed = true;
        cancelRefresh?.();
        map.off("moveend", handleMoveEnd);
        map.off("zoomend", handleMoveEnd);
        map.off("webglcontextlost", handleContextLost);
        map.off("webglcontextrestored", handleContextRestored);
        removeLayerImmediately(map, id);
      }
    },
  };
  const customLayer = {
    id,
    type: "custom",
    renderingMode: "2d",
    wrapTileId: true,
    slot: options.slot,
    onAdd(_map: unknown, context: ShaderGl): void {
      initialize(context);
    },
    render(
      context: ShaderGl,
      matrix: number[],
      projection?: ShaderProjection,
      projectionToMercatorMatrix?: number[],
      projectionToMercatorTransition?: number,
      _centerInMercator?: number[],
      _pixelsPerMeterRatio?: number,
      renderParameters?: ShaderRenderParameters,
    ): void {
      const zoom = map.getZoom?.();
      if (
        removed ||
        !visible ||
        !resources ||
        mesh.vertices.length === 0 ||
        (options.minBuildZoom !== undefined && zoom !== undefined && zoom < options.minBuildZoom) ||
        (zoom !== undefined &&
          ((layerSettings.minzoom !== undefined && zoom < layerSettings.minzoom) ||
            (layerSettings.maxzoom !== undefined && zoom >= layerSettings.maxzoom)))
      ) {
        return;
      }
      const viewport = context.getParameter(context.VIEWPORT) as ArrayLike<number> | null;
      if (!viewport || viewport.length < 4 || viewport[2] <= 0 || viewport[3] <= 0) {
        throw new GridError("WebGL returned an invalid viewport for the projected grid");
      }
      const isGlobe = projection?.name === "globe";
      if (
        isGlobe &&
        (!projectionToMercatorMatrix || projectionToMercatorTransition === undefined)
      ) {
        throw new GridError("globe shader rendering requires Mapbox's globe projection matrices");
      }
      const mercatorMatrix = matrixRelativeToAnchor(matrix, mesh.anchor, mercatorMatrixBuffer);
      const globeMatrix =
        isGlobe && projectionToMercatorMatrix
          ? matrixRelativeToPoint(
              multiplyMatrices(matrix, projectionToMercatorMatrix, globeProductBuffer),
              mesh.globeAnchor,
              globeMatrixBuffer,
            )
          : mercatorMatrix;
      const transition = isGlobe ? (projectionToMercatorTransition ?? 0) : 1;
      const clippingPlane = isGlobe ? renderParameters?.globeClippingPlane : undefined;
      const localClippingPlane: [number, number, number, number] = clippingPlane
        ? [
            clippingPlane[0],
            clippingPlane[1],
            clippingPlane[2],
            clippingPlane[3] +
              clippingPlane[0] * mesh.globeAnchor[0] +
              clippingPlane[1] * mesh.globeAnchor[1] +
              clippingPlane[2] * mesh.globeAnchor[2],
          ]
        : [0, 0, 1, 0];
      const state = captureGlState(context, [
        resources.position,
        resources.other,
        resources.side,
        resources.globePosition,
        resources.globeOther,
      ]);
      try {
        context.useProgram(resources.program);
        context.bindBuffer(context.ARRAY_BUFFER, resources.buffer);
        context.enableVertexAttribArray(resources.position);
        context.vertexAttribPointer(resources.position, 2, context.FLOAT, false, 44, 0);
        context.enableVertexAttribArray(resources.other);
        context.vertexAttribPointer(resources.other, 2, context.FLOAT, false, 44, 8);
        context.enableVertexAttribArray(resources.side);
        context.vertexAttribPointer(resources.side, 1, context.FLOAT, false, 44, 16);
        context.enableVertexAttribArray(resources.globePosition);
        context.vertexAttribPointer(resources.globePosition, 3, context.FLOAT, false, 44, 20);
        context.enableVertexAttribArray(resources.globeOther);
        context.vertexAttribPointer(resources.globeOther, 3, context.FLOAT, false, 44, 32);
        context.uniformMatrix4fv(resources.matrix, false, mercatorMatrix);
        context.uniformMatrix4fv(resources.globeMatrix, false, globeMatrix);
        context.uniform2f(resources.anchor, mesh.anchor[0], mesh.anchor[1]);
        context.uniform1f(resources.tileMode, 0);
        context.uniform1f(resources.transition, transition);
        context.uniform2f(resources.viewport, viewport[2], viewport[3]);
        context.uniform4f(resources.clippingPlane, ...localClippingPlane);
        context.uniform1f(resources.clippingActive, clippingPlane ? 1 : 0);
        context.uniform4f(resources.color, color[0], color[1], color[2], color[3]);
        context.uniform1f(resources.width, style.lineWidth * (map.getPixelRatio?.() ?? 1));
        context.uniform1f(resources.opacity, style.lineOpacity);
        context.disable(context.DEPTH_TEST);
        context.depthMask(false);
        context.enable(context.BLEND);
        context.blendEquationSeparate(context.FUNC_ADD, context.FUNC_ADD);
        context.blendFuncSeparate(
          context.SRC_ALPHA,
          context.ONE_MINUS_SRC_ALPHA,
          context.ONE,
          context.ONE_MINUS_SRC_ALPHA,
        );
        context.drawArrays(context.TRIANGLES, 0, mesh.vertices.length / 11);
      } finally {
        restoreGlState(context, state);
      }
    },
    renderToTile(context: ShaderGl, tileId: DrapedTileId): void {
      const zoom = map.getZoom?.();
      if (
        removed ||
        !visible ||
        !resources ||
        mesh.vertices.length === 0 ||
        (options.minBuildZoom !== undefined && zoom !== undefined && zoom < options.minBuildZoom) ||
        (zoom !== undefined &&
          ((layerSettings.minzoom !== undefined && zoom < layerSettings.minzoom) ||
            (layerSettings.maxzoom !== undefined && zoom >= layerSettings.maxzoom)))
      ) {
        return;
      }
      const viewport = context.getParameter(context.VIEWPORT) as ArrayLike<number> | null;
      if (!viewport || viewport.length < 4 || viewport[2] <= 0 || viewport[3] <= 0) {
        return;
      }
      const tileVertices = verticesForTile(
        tileId,
        (2 * Math.max(1, style.lineWidth * (map.getPixelRatio?.() ?? 1))) /
          (2 ** tileId.z * viewport[2]),
      );
      if (tileVertices.length === 0) {
        return;
      }
      const state = captureGlState(context, [
        resources.position,
        resources.other,
        resources.side,
        resources.globePosition,
        resources.globeOther,
      ]);
      try {
        context.useProgram(resources.program);
        context.bindBuffer(context.ARRAY_BUFFER, resources.tileBuffer);
        context.bufferData(context.ARRAY_BUFFER, tileVertices, context.STATIC_DRAW);
        context.enableVertexAttribArray(resources.position);
        context.vertexAttribPointer(resources.position, 2, context.FLOAT, false, 44, 0);
        context.enableVertexAttribArray(resources.other);
        context.vertexAttribPointer(resources.other, 2, context.FLOAT, false, 44, 8);
        context.enableVertexAttribArray(resources.side);
        context.vertexAttribPointer(resources.side, 1, context.FLOAT, false, 44, 16);
        context.enableVertexAttribArray(resources.globePosition);
        context.vertexAttribPointer(resources.globePosition, 3, context.FLOAT, false, 44, 20);
        context.enableVertexAttribArray(resources.globeOther);
        context.vertexAttribPointer(resources.globeOther, 3, context.FLOAT, false, 44, 32);
        context.uniform2f(resources.anchor, mesh.anchor[0], mesh.anchor[1]);
        context.uniform3f(resources.tile, tileId.x, tileId.y, 2 ** tileId.z);
        context.uniform1f(resources.tileMode, 1);
        context.uniform1f(resources.transition, 1);
        context.uniform2f(resources.viewport, viewport[2], viewport[3]);
        context.uniform4f(resources.clippingPlane, 0, 0, 1, 0);
        context.uniform1f(resources.clippingActive, 0);
        context.uniform4f(resources.color, color[0], color[1], color[2], color[3]);
        context.uniform1f(resources.width, style.lineWidth * (map.getPixelRatio?.() ?? 1));
        context.uniform1f(resources.opacity, style.lineOpacity);
        context.enable(context.BLEND);
        context.blendEquationSeparate(context.FUNC_ADD, context.FUNC_ADD);
        context.blendFuncSeparate(
          context.SRC_ALPHA,
          context.ONE_MINUS_SRC_ALPHA,
          context.ONE,
          context.ONE_MINUS_SRC_ALPHA,
        );
        context.drawArrays(context.TRIANGLES, 0, tileVertices.length / 11);
      } finally {
        restoreGlState(context, state);
      }
    },
    shouldRerenderTiles(): boolean {
      const dirty = drapedTilesDirty;
      drapedTilesDirty = false;
      return dirty;
    },
    onRemove(_map: unknown, context: ShaderGl): void {
      removed = true;
      cancelRefresh?.();
      map.off("moveend", handleMoveEnd);
      map.off("zoomend", handleMoveEnd);
      map.off("webglcontextlost", handleContextLost);
      map.off("webglcontextrestored", handleContextRestored);
      context.deleteBuffer(resources?.buffer ?? null);
      context.deleteBuffer(resources?.tileBuffer ?? null);
      context.deleteProgram(resources?.program ?? null);
      resources = undefined;
      gl = undefined;
    },
  };
  if (refreshMesh) {
    map.on("moveend", handleMoveEnd);
    map.on("zoomend", handleMoveEnd);
  }
  map.on("webglcontextlost", handleContextLost);
  map.on("webglcontextrestored", handleContextRestored);
  whenStyleReady(map, () => {
    if (!removed) {
      map.addLayer(customLayer, options.beforeId);
      if (refreshMesh) {
        handleMoveEnd();
      }
    }
  });
  return handle;
}

/** Draw a geographic grid as a fragment-shader pattern over the Mercator world. */
export function addShaderBBoxGrid(map: MapLike, options: ShaderGridOptions): ShaderGridHandle {
  options = { ...options, id: options.id ?? createDefaultLayerId(map) };
  const shapeOptions =
    options.cells !== undefined
      ? {
          cells: options.cells,
          units: options.units,
          geodesic: options.geodesic,
          maxCells: Number.POSITIVE_INFINITY,
        }
      : {
          resolution: options.resolution,
          units: options.units,
          geodesic: options.geodesic,
          maxCells: Number.POSITIVE_INFINITY,
        };
  const grid = new BBoxGrid(options.bbox, shapeOptions);
  const projection = map.getProjection?.().name;
  const supportsShader = projection === "mercator" || projection === "globe";
  if (!supportsShader) {
    if (options.fallback === "error") {
      throw new GridError("WebGL grid shaders require a Mercator or globe map projection");
    }
    const { lineColor, lineWidth, lineOpacity, fallback: _fallback, ...geojsonOptions } = options;
    const paint = {
      "line-color": lineColor ?? "#e63946",
      "line-width": lineWidth ?? 1,
      "line-opacity": lineOpacity ?? 0.9,
    };
    const handle =
      geojsonOptions.cells !== undefined
        ? addBBoxGrid(map, {
            ...geojsonOptions,
            cells: geojsonOptions.cells,
            viewport: false,
            paint,
          })
        : addBBoxGrid(map, {
            ...geojsonOptions,
            resolution: geojsonOptions.resolution,
            viewport: geojsonOptions.viewport ?? true,
            paint,
          });
    return createGeoJsonFallback(
      map,
      options.id ?? DEFAULT_LAYER_ID,
      handle,
      `custom shader layers do not support the "${projection ?? "unknown"}" projection`,
      { lineColor, lineWidth, lineOpacity },
      options,
    );
  }
  return createShaderGrid(
    map,
    options,
    grid.bbox,
    [grid.xStep, grid.yStep],
    [grid.bbox[0], grid.bbox[1]],
    false,
    true,
  );
}

/**
 * Draw a projected-CRS grid with WebGL on Mercator and globe maps.
 * EPSG:3857 uses a fragment shader; other CRSs use Proj4-generated line meshes.
 * Unsupported map projections use the viewport-aware GeoJSON fallback unless `fallback: "error"` is set.
 */
export function addShaderProjectedGrid(
  map: MapLike,
  bounds: ProjectedBounds,
  options: ShaderProjectedGridOptions,
): ShaderGridHandle {
  options = { ...options, id: options.id ?? createDefaultLayerId(map) };
  if (!Array.isArray(bounds) || bounds.length !== 4) {
    throw new GridError("projected bounds must contain four coordinates");
  }
  const [minX, minY, maxX, maxY] = bounds;
  if (!bounds.every(Number.isFinite) || minX >= maxX || minY >= maxY) {
    throw new GridError("projected bounds must be finite and increasing");
  }
  if (options.resolution === undefined) {
    throw new GridError("resolution is required for shader projected grids");
  }
  const [xStep, yStep] = Array.isArray(options.resolution)
    ? options.resolution
    : [options.resolution, options.resolution];
  if (![xStep, yStep].every((step) => Number.isFinite(step) && step > 0)) {
    throw new GridError("resolution must be positive and finite");
  }
  const halfWorld = 20_037_508.342789244;
  const projection = map.getProjection?.().name;
  const supportsShader = projection === "mercator" || projection === "globe";
  const canShader =
    options.crs === "EPSG:3857" &&
    minX >= -halfWorld &&
    maxX <= halfWorld &&
    minY >= -halfWorld &&
    maxY <= halfWorld &&
    supportsShader &&
    options.maxLines === undefined;
  if (
    options.origin !== undefined &&
    (!Array.isArray(options.origin) ||
      options.origin.length !== 2 ||
      !options.origin.every(Number.isFinite))
  ) {
    throw new GridError("origin must contain two finite coordinates");
  }
  if (!supportsShader) {
    if (options.fallback === "error") {
      throw new GridError("WebGL projected grids require a Mercator or globe map projection");
    }
    const { lineColor, lineWidth, lineOpacity, fallback: _fallback, ...projectedOptions } = options;
    const handle: ProjectedGridOverlayHandle = addProjectedGrid(map, bounds, {
      ...projectedOptions,
      viewport: projectedOptions.viewport ?? true,
      paint: {
        "line-color": lineColor ?? "#e63946",
        "line-width": lineWidth ?? 1,
        "line-opacity": lineOpacity ?? 0.9,
      },
    });
    return createGeoJsonFallback(
      map,
      options.id ?? DEFAULT_LAYER_ID,
      handle,
      `custom shader layers do not support the "${projection ?? "unknown"}" projection`,
      { lineColor, lineWidth, lineOpacity },
      options,
    );
  }
  if (!canShader) {
    const mesh = projectedGridVertices(bounds, options);
    return createProjectedGeometryGrid(map, options, mesh.vertices, mesh.anchor, mesh.globeAnchor);
  }
  const { lineColor, lineWidth, lineOpacity, fallback: _fallback, ...layerOptions } = options;
  return createShaderGrid(
    map,
    { ...layerOptions, lineColor, lineWidth, lineOpacity },
    bounds,
    [xStep, yStep],
    options.origin ?? [0, 0],
    true,
    false,
  );
}

/** Draw a Web Mercator tile-pixel lattice with spacing derived from zoom and tile size. */
export function addShaderTilePixelGrid(
  map: MapLike,
  bounds: ProjectedBounds,
  options: ShaderTilePixelGridOptions,
): ShaderGridHandle {
  const { zoom, tileSize = 256, ...layerOptions } = options;
  if (!Number.isInteger(zoom) || zoom < 0 || !Number.isInteger(tileSize) || tileSize <= 0) {
    throw new GridError("zoom must be a non-negative integer and tileSize a positive integer");
  }
  const worldSize = 40_075_016.685_578_49;
  const halfWorld = worldSize / 2;
  const resolution = worldSize / (tileSize * 2 ** zoom);
  if (!Number.isFinite(resolution) || resolution <= 0) {
    throw new GridError("tile zoom and size produce an invalid pixel resolution");
  }
  return addShaderProjectedGrid(map, bounds, {
    ...layerOptions,
    crs: "EPSG:3857",
    origin: [-halfWorld, -halfWorld],
    resolution,
  });
}

/**
 * Draw raster cell boundaries aligned to a fixed-zoom Web Mercator tile render. The supplied
 * affine transform must match the rendered raster; `resampling` selects the pixel classification.
 */
export function addShaderTileSnappedGrid(
  map: MapLike,
  options: ShaderTileSnappedGridOptions,
): ShaderGridHandle {
  options = { ...options, id: options.id ?? createDefaultLayerId(map) };
  if (
    typeof options.crs !== "string" ||
    options.crs.length === 0 ||
    !Array.isArray(options.affine_transform) ||
    options.affine_transform.length !== 6 ||
    !options.affine_transform.every(Number.isFinite)
  ) {
    throw new GridError("crs and a six-value finite affine_transform are required");
  }
  if (
    !Array.isArray(options.shape) ||
    options.shape.length !== 2 ||
    !options.shape.every((value) => Number.isSafeInteger(value) && value > 0) ||
    !Number.isSafeInteger(options.shape[0] * options.shape[1])
  ) {
    throw new GridError("shape must contain positive integer [rows, columns]");
  }
  if (
    !Number.isInteger(options.zoom) ||
    options.zoom < 0 ||
    !Number.isInteger(options.tileSize) ||
    options.tileSize <= 0 ||
    !Number.isSafeInteger(options.tileSize * 2 ** options.zoom)
  ) {
    throw new GridError("zoom must be a non-negative integer and tileSize a positive integer");
  }
  const minZoom = options.minZoom ?? Math.max(0, options.zoom - 1);
  const maxTiles = options.maxTiles;
  const maxCachedTiles = options.maxCachedTiles ?? DEFAULT_TILE_SNAPPED_CACHE_SIZE;
  if (!Number.isFinite(minZoom) || minZoom < 0) {
    throw new GridError("minZoom must be a non-negative finite number");
  }
  if (maxTiles !== undefined && (!Number.isSafeInteger(maxTiles) || maxTiles <= 0)) {
    throw new GridError("maxTiles must be a positive integer");
  }
  if (!Number.isSafeInteger(maxCachedTiles) || maxCachedTiles <= 0) {
    throw new GridError("maxCachedTiles must be a positive integer");
  }
  if (
    options.resampling !== undefined &&
    options.resampling !== "nearest" &&
    options.resampling !== "gdal-approx"
  ) {
    throw new GridError('resampling must be "nearest" or "gdal-approx"');
  }
  const determinant =
    options.affine_transform[1] * options.affine_transform[5] -
    options.affine_transform[2] * options.affine_transform[4];
  if (!Number.isFinite(determinant) || determinant === 0) {
    throw new GridError("affine_transform must describe a non-singular raster grid");
  }
  const projection = map.getProjection?.().name;
  if (projection !== undefined && projection !== "mercator" && projection !== "globe") {
    throw new GridError("tile-snapped shader grids require a Mercator or globe map projection");
  }

  let toChart: (point: [number, number]) => [number, number];
  let toMercator: (point: [number, number]) => [number, number];
  if (options.crs === "EPSG:3857") {
    toChart = (point) => point;
    toMercator = (point) => point;
  } else {
    try {
      const transform = proj4("EPSG:3857", options.crs);
      toChart = (point) => transform.forward(point);
      const reverseTransform = proj4(options.crs, "EPSG:3857");
      toMercator = (point) => reverseTransform.forward(point);
    } catch (error) {
      throw new GridError(
        `could not create a transform between EPSG:3857 and "${options.crs}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  const [originX, pixelWidth, rowRotation, originY, columnRotation, pixelHeight] =
    options.affine_transform;
  const [rows, columns] = options.shape;
  const sourcePoint = (column: number, row: number): [number, number] => [
    originX + column * pixelWidth + row * rowRotation,
    originY + column * columnRotation + row * pixelHeight,
  ];
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  const edgeSteps = 32;
  for (let edge = 0; edge < 4; edge += 1) {
    for (let step = 0; step <= edgeSteps; step += 1) {
      const fraction = step / edgeSteps;
      const [column, row] =
        edge === 0
          ? [columns * fraction, 0]
          : edge === 1
            ? [columns, rows * fraction]
            : edge === 2
              ? [columns * (1 - fraction), rows]
              : [0, rows * (1 - fraction)];
      const point = toMercator(sourcePoint(column, row));
      if (!point.every(Number.isFinite)) {
        throw new GridError("affine_transform extent cannot be projected to Web Mercator");
      }
      minX = Math.min(minX, point[0]);
      minY = Math.min(minY, point[1]);
      maxX = Math.max(maxX, point[0]);
      maxY = Math.max(maxY, point[1]);
    }
  }
  const chartBounds: [number, number, number, number] = [minX, minY, maxX, maxY];
  let cancelled = false;
  const fixedAnchor: [number, number] = [
    (minX + maxX + MERCATOR_WORLD_SIZE) / (2 * MERCATOR_WORLD_SIZE),
    (MERCATOR_WORLD_SIZE - minY - maxY) / (2 * MERCATOR_WORLD_SIZE),
  ];
  const emptyMesh = meshFromWorldSegments([], fixedAnchor);
  const cacheNamespace = JSON.stringify([
    options.crs,
    options.affine_transform,
    options.shape,
    options.zoom,
    options.tileSize,
    options.resampling ?? "gdal-approx",
  ]);
  const cache = getTileSnappedCache(map);
  let previousTileSet: { key: string; mesh: ProjectedGridMesh } | undefined;
  return createProjectedGeometryGrid(
    map,
    { ...options, minBuildZoom: minZoom },
    emptyMesh.vertices,
    emptyMesh.anchor,
    emptyMesh.globeAnchor,
    (publishMesh) =>
      buildTileSnappedMesh(
        map,
        options,
        toChart,
        chartBounds,
        emptyMesh.anchor,
        emptyMesh.globeAnchor,
        cacheNamespace,
        cache,
        previousTileSet,
        (key, mesh) => {
          previousTileSet = { key, mesh };
        },
        publishMesh,
        () => cancelled,
      ),
    () => {
      cancelled = true;
      previousTileSet = undefined;
    },
  );
}
