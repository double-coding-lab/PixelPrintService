type Point = [number, number];
type Segment = { from: Point; to: Point; controls?: [Point, Point]; arc?: number[] };
type Geometry = { path?: string; data?: string };
export type VectorGeometry = {
  fillGeometry?: Geometry[];
  vectorPaths?: Geometry[];
  absoluteBoundingBox?: { width: number; height: number } | null;
  size?: { x: number; y: number };
  rotation?: number;
  relativeTransform?: number[][];
};

/** Read one closed SVG contour. Unsupported commands, holes and malformed paths fail closed. */
function contour(path: string): Segment[] | undefined {
  if (path.length > 4096) return;
  const tokens = path.match(/[a-z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|[^\s,]/gi);
  if (!tokens || !/^[Mm]$/.test(tokens[0]) || !/^[Zz]$/.test(tokens.at(-1)!)) return;
  const segments: Segment[] = [];
  let i = 1;
  const start: Point = [Number(tokens[i++]), Number(tokens[i++])];
  let from = start;
  let command = tokens[0] === 'M' ? 'L' : 'l';
  while (i < tokens.length - 1) {
    if (/^[a-z]$/i.test(tokens[i])) command = tokens[i++];
    const op = command.toUpperCase();
    const relative = op !== command;
    const coord = (axis: 0 | 1) => Number(tokens[i++]) + (relative ? from[axis] : 0);
    const point = (): Point => [coord(0), coord(1)];
    let to: Point;
    let controls: Segment['controls'];
    let arc: number[] | undefined;
    if (op === 'H') to = [coord(0), from[1]];
    else if (op === 'V') to = [from[0], coord(1)];
    else if (op === 'L') to = point();
    else if (op === 'C') {
      controls = [point(), point()];
      to = point();
    } else if (op === 'A') {
      arc = tokens.slice(i, i + 5).map(Number);
      i += 5;
      to = point();
    } else return;
    if (!to.every(Number.isFinite) || segments.length >= 16) return;
    segments.push({ from, to, controls, arc });
    from = to;
  }
  if (!start.every(Number.isFinite) || !segments.length) return;
  if (from[0] !== start[0] || from[1] !== start[1]) segments.push({ from, to: start });
  return segments;
}

export type VectorShape = 'rectangle' | 'rounded-rectangle' | 'circle';

/** Verify every edge and tangent, not just the bounding box or the node's display name. */
export function regularVector(
  node: VectorGeometry,
): { shape: VectorShape; radii: number[] } | undefined {
  const geometry = node.fillGeometry?.length ? node.fillGeometry : node.vectorPaths;
  if (!Array.isArray(geometry) || geometry.length !== 1) return;
  const path = geometry[0]?.path ?? geometry[0]?.data;
  if (typeof path !== 'string') return;
  const box = node.absoluteBoundingBox;
  const w = node.size?.x ?? box?.width;
  const h = node.size?.y ?? box?.height;
  if (!w || !h || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return;
  const matrix = node.relativeTransform;
  if (
    node.rotation ||
    (matrix &&
      (matrix[0]?.[0] !== 1 ||
        matrix[1]?.[1] !== 1 ||
        matrix[0]?.[1] !== 0 ||
        matrix[1]?.[0] !== 0))
  )
    return;
  const edges = contour(path);
  if (!edges) return;
  const tolerance = Math.min(0.02, Math.min(w, h) * 0.001);
  const near = (a: number, b: number) => Math.abs(a - b) <= tolerance;
  const same = (a: Point, b: Point) => near(a[0], b[0]) && near(a[1], b[1]);
  const isArc = (arc: number[], r: number, clockwise: boolean) =>
    near(arc[0], r) &&
    near(arc[1], r) &&
    arc[2] === 0 &&
    arc[3] === 0 &&
    arc[4] === Number(clockwise);
  // Two semicircles are another common encoding of a circle.
  if (
    edges.length === 2 &&
    near(w, h) &&
    edges.every((e) => e.arc && isArc(e.arc, w / 2, edges[0].arc?.[4] === 1))
  ) {
    const { from, to } = edges[0];
    if (
      near(from[0] + to[0], w) &&
      near(from[1] + to[1], h) &&
      near(Math.hypot(from[0] - to[0], from[1] - to[1]), w)
    )
      return { shape: 'circle', radii: Array(4).fill(w / 2) };
    return;
  }
  // On a rounded rectangle the nearest vertex to each corner is a tangent point.
  const corners: Point[] = [
    [0, 0],
    [w, 0],
    [w, h],
    [0, h],
  ];
  const radii = corners.map(([x, y]) => {
    const r = Math.min(...edges.map(({ from }) => Math.abs(from[0] - x) + Math.abs(from[1] - y)));
    return near(r, 0) ? 0 : r;
  });
  const [a, b, c, d] = radii;
  if (
    a + b > w + tolerance ||
    c + d > w + tolerance ||
    a + d > h + tolerance ||
    b + c > h + tolerance
  )
    return;
  const points: Point[] = [
    [0, a],
    [a, 0],
    [w - b, 0],
    [w, b],
    [w, h - c],
    [w - c, h],
    [d, h],
    [0, h - d],
  ];
  const expected = points
    .map((from, i) => ({
      from,
      to: points[(i + 1) % 8],
      corner: i % 2 === 0 ? corners[i / 2] : undefined,
    }))
    .filter((e) => !same(e.from, e.to));
  if (expected.length !== edges.length) return;
  const k = (4 * (Math.SQRT2 - 1)) / 3;
  function control(p: Point, corner: Point): Point {
    return [p[0] + k * (corner[0] - p[0]), p[1] + k * (corner[1] - p[1])];
  }
  const match = [true, false].some((clockwise) => {
    const start = expected.findIndex((e) => same(clockwise ? e.from : e.to, edges[0].from));
    if (start < 0) return false;
    return edges.every(({ from, to, arc, controls }, i) => {
      const e = expected[(start + (clockwise ? i : -i) + expected.length) % expected.length];
      if (!same(from, clockwise ? e.from : e.to) || !same(to, clockwise ? e.to : e.from))
        return false;
      if (!e.corner) return !controls && !arc;
      if (arc) return isArc(arc, Math.abs(to[0] - from[0]), clockwise);
      return (
        controls &&
        same(controls[0], control(from, e.corner)) &&
        same(controls[1], control(to, e.corner))
      );
    });
  });
  if (!match) return;
  const circle = near(w, h) && radii.every((r) => near(r, w / 2));
  const shape = circle ? 'circle' : radii.some(Boolean) ? 'rounded-rectangle' : 'rectangle';
  return { shape, radii };
}
