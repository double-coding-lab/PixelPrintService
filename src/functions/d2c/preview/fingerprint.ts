import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { previewEngine } from './engine';
import type { FontFace } from '@/config/fontFaces';
import type { PreviewInspectionOptions } from './interaction';
import type { PreviewArtifactRecord } from './cache';
import { previewTemplateRoot, previewBrowserRoot } from './paths';

/** Trusted runtime is immutable until restart; hash scripts, config, static files and dependency locks. */
export function createPreviewRuntimeRevision(
  root: string,
  namespace: string,
  engine: string = previewEngine,
  nodeVersion = process.versions.node,
) {
  let pending: Promise<string> | undefined;
  async function read() {
    const hash = createHash('sha256').update(JSON.stringify([namespace, engine, nodeVersion]));
    let count = 0;
    let total = 0;
    async function visit(relative = '') {
      const entries = await readdir(path.join(root, relative), { withFileTypes: true });
      for (const entry of entries.sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      )) {
        if (
          entry.name.startsWith('.') ||
          ['node_modules', 'dist', 'test', 'README.md'].includes(entry.name)
        )
          continue;
        const name = path.posix.join(relative, entry.name);
        if (entry.isDirectory()) await visit(name);
        else {
          if (!entry.isFile() || ++count > 512) throw new Error('PREVIEW_RUNTIME_REVISION_INVALID');
          const bytes = await readFile(path.join(root, name));
          total += bytes.length;
          if (total > 16 * 1024 * 1024) throw new Error('PREVIEW_RUNTIME_REVISION_INVALID');
          hash.update(JSON.stringify([name, bytes.length]));
          hash.update(bytes);
        }
      }
    }
    await visit();
    if (!count) throw new Error('PREVIEW_RUNTIME_REVISION_INVALID');
    return hash.digest('hex');
  }
  return () => (pending ??= read());
}

export const previewBuildRevision = createPreviewRuntimeRevision(
  previewTemplateRoot,
  'pixelprint-session-build-v1',
);
export const previewCaptureRevision = createPreviewRuntimeRevision(
  previewBrowserRoot,
  'pixelprint-inspection-v1',
);

/** Fingerprint verified bundle digests, font declarations and normalized capture options. */
export function previewCaptureFingerprint(input: {
  records: PreviewArtifactRecord[];
  target: string;
  width: number;
  fontFaces: readonly FontFace[];
  inspection: PreviewInspectionOptions;
  revision: string;
}) {
  const files = input.records
    .map((file) => [file.path, file.mimeType, file.size, file.sha256])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash('sha256')
    .update(
      JSON.stringify([
        'pixelprint-capture-content-v1',
        input.revision,
        input.target,
        input.width,
        input.fontFaces,
        input.inspection,
        files,
      ]),
    )
    .digest('hex');
}
