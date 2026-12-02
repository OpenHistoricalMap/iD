import type { Vec2, Vec3 } from './vector';

// constants
var TAU = 2 * Math.PI;
const EQUATORIAL_RADIUS = 6.3781370E6;
const POLAR_RADIUS = 6.3567523E6;


export function geoLatToMeters(dLat: number) {
    return dLat * (TAU * POLAR_RADIUS / 360);
}


export function geoLonToMeters(dLon: number, atLat: number) {
    return Math.abs(atLat) >= 90 ? 0 :
        dLon * (TAU * EQUATORIAL_RADIUS / 360) * Math.abs(Math.cos(atLat * (Math.PI / 180)));
}


export function geoMetersToLat(m: number) {
    return m / (TAU * POLAR_RADIUS / 360);
}


export function geoMetersToLon(m: number, atLat: number) {
    return Math.abs(atLat) >= 90 ? 0 :
        m / (TAU * EQUATORIAL_RADIUS / 360) / Math.abs(Math.cos(atLat * (Math.PI / 180)));
}


export function geoMetersToOffset(meters: Vec2, tileSize?: number): Vec2 {
    tileSize = tileSize || 256;
    return [
        meters[0] * tileSize / (TAU * EQUATORIAL_RADIUS),
        -meters[1] * tileSize / (TAU * POLAR_RADIUS)
    ];
}


export function geoOffsetToMeters(offset: Vec2, tileSize?: number): Vec2 {
    tileSize = tileSize || 256;
    return [
        offset[0] * TAU * EQUATORIAL_RADIUS / tileSize,
        -offset[1] * TAU * POLAR_RADIUS / tileSize
    ];
}


// Equirectangular approximation of spherical distances on Earth
export function geoSphericalDistance(a: Vec2, b: Vec2) {
    var x = geoLonToMeters(a[0] - b[0], (a[1] + b[1]) / 2);
    var y = geoLatToMeters(a[1] - b[1]);
    return Math.sqrt((x * x) + (y * y));
}


// scale to zoom
export function geoScaleToZoom(k: number, tileSize?: number) {
    tileSize = tileSize || 256;
    var log2ts = Math.log(tileSize) * Math.LOG2E;
    return Math.log(k * TAU) / Math.LN2 - log2ts;
}


// zoom to scale
export function geoZoomToScale(z: number, tileSize?: number) {
    tileSize = tileSize || 256;
    return tileSize * Math.pow(2, z) / TAU;
}


// returns info about the node from `nodes` closest to the given `point`
export function geoSphericalClosestNode(nodes: iD.OsmNode[], point: Vec2) {
    var minDistance = Infinity, distance;
    var indexOfMin;

    for (var i in nodes) {
        distance = geoSphericalDistance(nodes[i].loc, point);
        if (distance < minDistance) {
            minDistance = distance;
            indexOfMin = +i;
        }
    }

    if (indexOfMin !== undefined) {
        return { index: indexOfMin, distance: minDistance, node: nodes[indexOfMin] };
    } else {
        return null;
    }
}

/**  XYZ to lat/lon, from https://osm.wiki/Slippy_map_tilenames */
export function geoTileToLonLat([x, y, z]: Vec3): Vec2 {
  const n = 2 ** z;
  const lon = x / n * 360 - 180;
  const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n))) * 180 / Math.PI;
  return [lon, lat];
}
