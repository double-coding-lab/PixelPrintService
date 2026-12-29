import { sliceHash } from './sliceCache';
import type { DesignPaintNode } from './designPaint';
import type { FigmaSliceNode } from './slicePlan';

/** Render evidence includes the full subtree and ancestor properties, never sibling subtrees. */
export function indexSliceInputs(root: FigmaSliceNode, scope: string, revision: unknown[]) {
  const nodes = new Map<string, DesignPaintNode>();
  const proofs = new Map<string, string>();
  function visit(node: DesignPaintNode, parent: string, visible: boolean): string {
    const { children, ...properties } = node;
    const active = visible && node.visible !== false;
    const context = sliceHash(JSON.stringify([parent, properties]));
    const descendants = children?.map((child) => visit(child, context, active));
    // A bounding box cannot prove a vector's shape when geometry was unavailable.
    const incomplete =
      (node.type === 'VECTOR' &&
        !node.fillGeometry?.length &&
        !node.vectorPaths?.length &&
        !(node as { strokeGeometry?: unknown[] }).strokeGeometry?.length) ||
      node.fills?.some((paint) => paint?.type === 'IMAGE' && !paint.imageRef);
    const subtree = sliceHash(JSON.stringify([context, descendants, incomplete ? revision : null]));
    if (active) {
      nodes.set(node.id, node);
      proofs.set(node.id, subtree);
    }
    return subtree;
  }
  visit(root, scope, true);
  return { nodes, proofs };
}

/** A manual export is reusable only for its own node, destination and export recipe. */
export function supplementalFingerprint(proof: string, filepath: string, scale: number) {
  return sliceHash(JSON.stringify(['manual-v1', proof, filepath, scale]));
}
