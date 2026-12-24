import { designTarget } from './sliceCache';
import { inspectFigmaNode } from './figmaNode';
import { inspectRnImageReferences } from './rnImageReferences';
import type { PaintPlan } from './designPaint';

export type MergedEntry = {
  nodeId: string;
  filepath: string;
  filename: string;
  scale?: number;
  supplemental?: boolean;
  coveredNodeIds?: string[];
  decorativeTextNodeIds?: string[];
};

type Manifest = {
  themes: { entries: MergedEntry[]; hit: number }[];
  history?: { entries: MergedEntry[] };
  paint?: PaintPlan[];
};

/** Read-only reuse of a component manifest requires a proven descendant of this design.
 * Keep exact-root checks for writes, slug ownership and cache identity. */
export function nestedSliceTarget(
  parent: { figmaUrl: string },
  candidate: { figmaUrl: string },
  cache: { _depth?: unknown; truncatedSuspects?: unknown } | undefined,
) {
  if (
    !cache ||
    cache._depth != null ||
    (cache.truncatedSuspects != null &&
      (!Array.isArray(cache.truncatedSuspects) || cache.truncatedSuspects.length))
  )
    return false;
  const root = designTarget(parent.figmaUrl);
  const child = designTarget(candidate.figmaUrl);
  if (
    root.fileKey !== child.fileKey ||
    root.rootNodeId === child.rootNodeId ||
    new URL(root.figmaUrl).hostname !== new URL(child.figmaUrl).hostname
  )
    return false;
  try {
    return inspectFigmaNode(cache, child.rootNodeId, 0)?.rootNodeId === root.rootNodeId;
  } catch {
    return false;
  }
}

/** Keep the tool response bounded. The verified manifest contains every covered ID. */
export function mergedSliceSummary(manifest: Manifest) {
  const merged = manifest.themes[0].entries.filter((entry) => entry.coveredNodeIds?.length);
  if (!merged.length) return {};
  return {
    mergedCount: merged.length,
    mergedSlices: merged
      .sort(
        (a, b) =>
          Number(!!b.decorativeTextNodeIds?.length) - Number(!!a.decorativeTextNodeIds?.length),
      )
      .slice(0, 20)
      .map(({ nodeId, filepath, coveredNodeIds, decorativeTextNodeIds }) => ({
        nodeId,
        filepath,
        coveredCount: coveredNodeIds!.length,
        ...(decorativeTextNodeIds?.length ? { decorativeTextNodeIds } : {}),
      })),
  };
}

/** Resolve only an unambiguous, verified PNG with a published address in this design. */
export function reusablePng(
  manifest: Manifest,
  nodeId: string,
  urls: Readonly<Record<string, string>>,
  scale?: number,
) {
  const entries = manifest.themes[0].entries;
  const parents = entries.filter((entry) => entry.coveredNodeIds?.includes(nodeId));
  const hits = parents.length ? parents : entries.filter((entry) => entry.nodeId === nodeId);
  if (hits.length !== 1) return;
  const entry = hits[0];
  if (
    !entry.filepath.endsWith('.png') ||
    entry.filepath.split('/').at(-1) !== entry.filename ||
    !/^https?:\/\//.test(urls[entry.filepath] ?? '') ||
    (!parents.length && scale != null && entry.scale !== scale)
  )
    return;
  return entry;
}

/** Retain prior files for rollback, but don't ask the model or native checks to render them again. */
export function prioritizeMergedSlice(manifest: Manifest, parent: MergedEntry) {
  if (!parent.coveredNodeIds?.length) return;
  const covered = new Set(parent.coveredNodeIds);
  const theme = manifest.themes[0];
  const hidden = theme.entries.filter((entry) => covered.has(entry.nodeId));
  theme.entries = theme.entries.filter((entry) => !covered.has(entry.nodeId));
  theme.hit = theme.entries.length;
  const active = new Set(theme.entries.map((entry) => entry.filepath));
  const history = new Map(
    (manifest.history?.entries ?? []).map((entry) => [entry.filepath, entry]),
  );
  for (const entry of hidden) if (!active.has(entry.filepath)) history.set(entry.filepath, entry);
  if (history.size) manifest.history = { entries: [...history.values()] };
  if (manifest.paint)
    manifest.paint = manifest.paint.filter(
      (plan) => !covered.has(plan.nodeId) && plan.nodeId !== parent.nodeId,
    );
}

type Violation = { rule: string; nodeId?: string; file?: string };

/** Fixed rule bundles predate coveredNodeIds. Reconcile only direct, unique parent image
 * references with the exact published URL, retaining reverse ID errors and unrelated findings. */
export function reconcileMergedImages(
  output: string,
  entries: MergedEntry[],
  urls: Readonly<Record<string, string>>,
  sources: Array<{ path: string; content: string }>,
  target: 'web' | 'native',
) {
  const report = JSON.parse(output);
  const issues: Violation[] = report.violations;
  const candidates = entries.filter(
    (entry) =>
      entry.coveredNodeIds?.length &&
      entry.filepath.endsWith('.png') &&
      /^https?:\/\//.test(urls[entry.filepath] ?? ''),
  );
  const expected = candidates.map((entry) => ({
    nodeId: entry.nodeId,
    url: urls[entry.filepath],
    coveredNodeIds: entry.coveredNodeIds,
  }));
  const rejected = new Set(
    inspectRnImageReferences(sources, expected, target).map((failure) => failure.nodeId),
  );
  const parents = new Set<string>();
  const covered = new Set<string>();
  for (const entry of candidates) {
    if (rejected.has(entry.nodeId)) continue;
    parents.add(entry.nodeId);
    for (const id of entry.coveredNodeIds!) covered.add(id);
  }
  const resolved = (issue: Violation) =>
    !!issue.nodeId &&
    ((issue.rule === 'R16' && parents.has(issue.nodeId)) ||
      (issue.rule === 'R21' && issue.file === '(missing in jsx)' && covered.has(issue.nodeId)));
  const violations = issues.filter((issue) => !resolved(issue));
  if (violations.length === issues.length) return;
  const failed = [...new Set(violations.map((issue) => issue.rule))];
  return {
    ...report,
    ok: !violations.length,
    violations,
    failed,
    passed: report.checked.filter(
      (rule: string) => !failed.includes(rule) && !report.skipped.includes(rule),
    ),
    mergedImageEvidence: {
      parents: [...parents],
      resolved: issues.filter(resolved).map(({ rule, nodeId }) => ({ rule, nodeId })),
    },
  };
}
