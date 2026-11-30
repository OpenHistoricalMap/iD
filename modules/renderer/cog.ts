import { fromUrl, Pool, type GeoTIFFImage } from 'geotiff';
import proj4, { type Converter } from 'proj4';
import type { BBox } from 'which-polygon';
import { clamp } from 'es-toolkit';
import type { Vec2, Vec3 } from '../geo/vector';
import { geoExtent, geoMetersToLon, geoScaleToZoom, geoSphericalDistance, geoTileToLonLat, geoVecInterp } from '../geo';

const TILE_SIZE = 256;
const GRID_SIZE = Math.sqrt(TILE_SIZE);


/**
 * calculated by:
 * - getting the distance in pixels between any two points
 * - pixels to pixels-per-metre
 * - pixels-per-metre to lon-per-meter
 * - lon-per-meter to XYZ scale
 */
function getMaxZoom(image0: GeoTIFFImage, projection: Converter) {
  const bbox = image0.getBoundingBox() as BBox;
  const extent = geoExtent([bbox[0], bbox[1]], [bbox[2], bbox[3]]);
  const center = extent.center();

  // get the distance between the centroid and the next pixel
  const [xResolution] = image0.getResolution();
  const a = projection.inverse<Vec2>(center);
  const b = projection.inverse<Vec2>([center[0] + xResolution, center[1]]);

  const metersPerPixel = geoSphericalDistance(a, b);
  const lonPerPixel = geoMetersToLon(metersPerPixel, a[1]);

  const maxZoom = Math.ceil(geoScaleToZoom(180 / Math.PI / lonPerPixel, TILE_SIZE));
  return { extent, maxZoom };
}


const _projectionCache: Record<number, Promise<string>> = {};
/** fetches the `proj4` definition string for a given projection */
export function loadProjection(epsg: number) {
  // WGS84 requires no transformation
  if (epsg === 4326 || epsg === 3857) return `EPSG:${epsg}`;

  // for rare projections, fetch the defintion from the API
  _projectionCache[epsg] ||= fetch(`https://epsg.io/${epsg}.proj4`)
    .then((resp) => {
      if (!resp.ok) {
        throw new Error(`Projection EPSG:${epsg} is not accepted.`);
      }
      return resp.text();
    });

  return _projectionCache[epsg];
}


export interface CogMetadata {
  /** the full-resolution image */
  image0: GeoTIFFImage;
  /** sorted by resolution, low to high */
  images: GeoTIFFImage[];
  extent: geoExtent;
  noData: number | null;
  projection: Converter;
  maxZoom: number;
}

/**
 * To read the metadata from the COG, we need to look at:
 * - `image0`: the complete image
 * - `images`: scaled down images at various scale levels
 */
async function loadCOGMetadata(url: string): Promise<CogMetadata> {
  const tiff = await fromUrl(url, {
    cacheSize: 512, // reasonably high to avoid duplicate API requests
  });
  const image0 = await tiff.getImage(0);
  if (image0.getBitsPerSample() !== 8) {
    throw new Error('BitsPerSample must be 8');
  }

  const geoKeys = image0.getGeoKeys();
  const epsg = +(geoKeys?.ProjectedCSTypeGeoKey || geoKeys?.GeographicTypeGeoKey);
  if (!epsg) {
    throw new Error('The GeoTIFF does not define its projection.');
  }
  const projection = proj4('WGS84', await loadProjection(epsg));

  const images: GeoTIFFImage[] = [];
  const length = await tiff.getImageCount();
  for (let i = 0; i < length; i++) {
    const image = await tiff.getImage(i);

    const newSubfileType = +(image.fileDirectory.getValue('NewSubfileType') || 0);
    if (newSubfileType & 4) continue; // skip transparent masks

    if (!image.isTiled) {
        throw new Error('This TIFF is not a GeoTIFF.');
    }
    images.push(image);
  }

  // sort now, so we can .find() the smallest image later
  images.sort((a, b) => a.getWidth() - b.getWidth());

  const { extent, maxZoom } = getMaxZoom(image0, projection);
  const noData = image0.getGDALNoData();

  return { image0, images, extent, noData, projection, maxZoom };
}


const _cogMetadataCache: Record<string, Promise<CogMetadata>> = {};
export function loadCOGMetadataCached(url: string): Promise<CogMetadata> {
  _cogMetadataCache[url] ||= loadCOGMetadata(url);
  return _cogMetadataCache[url];
}


/** gets the extent of an XYZ tile, in the COG's projection */
export function getTileExtent([x, y, z]: Vec3, projection: Converter): geoExtent {
  let extent = new geoExtent();
  for (let step = 0; step <= GRID_SIZE; step++) {
    const corners: Vec2[] = [
      [step, 0],
      [step, GRID_SIZE],
      [0, step],
      [GRID_SIZE, step]
    ];
    for (const [cornerX, cornerY] of corners) {
      const projected = projection.forward(geoTileToLonLat([
        x + cornerX / GRID_SIZE,
        y + cornerY / GRID_SIZE,
        z
      ]));
      extent = extent.extend(projected);
    }
  }
  return extent;
}

/** warps every pixel from the COG tile onto a WGS84 tile, returning RGBA pixels for {@link ImageData} */
export function warp({
  tile,
  projection,
  data,
  width,
  height,
  channels,
  bbox,
  noData
}: {
  tile: Vec3;
  projection: Converter;
  data: ArrayLike<number>;
  width: number;
  height: number;
  /** must be 3 or 4 (RGB or RGBA) */
  channels: number;
  bbox: BBox;
  noData: number | null;
}) {
  const [x0, y0, x1, y1] = bbox;
  const resX = (x1 - x0) / width;
  const resY = (y1 - y0) / height;
  const n = GRID_SIZE + 1;

  // projected coordinates for (GRID_SIZE+1)^2 flattened into a single array
  const grid: Vec2[] = [];
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      grid.push(projection.forward(geoTileToLonLat([
        tile[0] + i / GRID_SIZE,
        tile[1] + j / GRID_SIZE,
        tile[2],
      ])));
    }
  }

  const out = new Uint8ClampedArray(TILE_SIZE ** 2 * 4);
  let isEmpty = true;

  for (let v = 0; v < TILE_SIZE; v++) {
    const gridY = (v + 0.5) / TILE_SIZE * GRID_SIZE;
    const j = Math.min(Math.floor(gridY), GRID_SIZE - 1);

    for (let u = 0; u < TILE_SIZE; u++) {
      const gridX = (u + 0.5) / TILE_SIZE * GRID_SIZE;
      const i = Math.min(Math.floor(gridX), GRID_SIZE - 1);

      // bilinear interpolation of the polygon [q11, q12, q21, q22]
      // https://en.wikipedia.org/wiki/Bilinear_interpolation#Computation
      const q11 = j * n + i;
      const q12 = q11 + 1;
      const q21 = q11 + n;
      const q22 = q21 + 1;
      const [sourceX, sourceY] = geoVecInterp(
        geoVecInterp(grid[q11], grid[q12], gridX - i),
        geoVecInterp(grid[q21], grid[q22], gridX - i),
        gridY - j
      );

      const col = Math.floor((sourceX - x0) / resX);
      const row = Math.floor((y1 - sourceY) / resY);
      if (col < 0 || row < 0 || col >= width || row >= height) continue;

      const s = (row * width + col) * channels;

      // skip pixels where every channel has noData
      if (
        channels === 3 &&
        noData !== null &&
        data[s] === noData &&
        data[s + 1] === noData &&
        data[s + 2] === noData
      ) continue;

      const i_out = (v * TILE_SIZE + u) * 4;
      out[i_out] = data[s];
      out[i_out + 1] = data[s + 1];
      out[i_out + 2] = data[s + 2];
      out[i_out + 3] = channels === 4 ? data[s + 3] : 255; // there may be no alpha ch
      isEmpty = false;
    }
  }

  if (isEmpty) return undefined;
  return out;
}


let _pool: Pool | undefined;
/**
 * this is the main function. Given an TMS tile, we return a Blob
 * which is the 256x256 image that we generated for that TMS tile.
 *
 * this involes:
 *  - getting the COG metadata and projection function
 *  - getting the extent of the tile in the COG's projection
 *  - finding the COG image with the closest matching zoom level
 *  - fetching the pixels from the COG for the 'window'
 */
export async function renderTile(url: string, tile: Vec3): Promise<Blob | undefined> {
  const cog = await loadCOGMetadataCached(url);
  const extent = getTileExtent(tile, cog.projection);

  // the COG has no data for this tile
  if (!extent.intersects(cog.extent)) return undefined;

  const [minX, minY, maxX, maxY] = extent.rectangle();
  const [cogMinX, , , cogMaxY] = cog.extent.rectangle();

  const targetResolution = Math.max(maxX - minX, maxY - minY) / TILE_SIZE;

  // find the first valid one, fallback to the lowest zoom level
  const image = cog.images.find(img => img.getResolution(cog.image0)[0] <= targetResolution)
    || cog.images.at(-1)!;

  const imageWidth = image.getWidth();
  const imageHeight = image.getHeight();

  const [visibleMinX, visibleMinY, visibleMaxX, visibleMaxY] = extent.intersection(cog.extent).rectangle();

  let [resX, resY] = image.getResolution(cog.image0);
  resY *= -1;
  // y is backwards because the y axis is flipped
  const windowMinX = clamp(Math.floor((visibleMinX - cogMinX) / resX), 0, imageWidth);
  const mindowMinY = clamp(Math.floor((cogMaxY - visibleMaxY) / resY), 0, imageHeight);
  const windowMaxX = clamp(Math.ceil((visibleMaxX - cogMinX) / resX), 0, imageWidth);
  const windowMaxY = clamp(Math.ceil((cogMaxY - visibleMinY) / resY), 0, imageHeight);
  const window: BBox = [windowMinX, mindowMinY, windowMaxX, windowMaxY];
  const width = windowMaxX - windowMinX;
  const height = windowMaxY - mindowMinY;

  _pool ||= new Pool();
  const data = await image.readRGB({
    window: window,
    interleave: true,
    enableAlpha: true,
    pool: _pool,
  });
  const bbox: BBox = [
    cogMinX + windowMinX * resX,
    cogMaxY - windowMaxY * resY,
    cogMinX + windowMaxX * resX,
    cogMaxY - mindowMinY * resY
  ];
  const pixels = warp({
    tile,
    projection: cog.projection,
    data,
    width,
    height,
    channels: data.length / (width * height),
    bbox,
    noData: cog.noData,
  });
  if (!pixels) return undefined;

  // can we use an OffscreenCanvas fully in a webworker ?
  const canvas = document.createElement('canvas');
  canvas.width = TILE_SIZE;
  canvas.height = TILE_SIZE;
  const ctx = canvas.getContext('2d')!;
  ctx.putImageData(new ImageData(pixels, canvas.width, canvas.height), 0, 0);
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve);
  });
  return blob || undefined;
}
