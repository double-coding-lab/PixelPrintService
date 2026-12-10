import { Op, type Sequelize, type Transaction } from 'sequelize';
import type { D2cVersion } from '@/models/D2cVersion';
import type { D2cVersionFile } from '@/models/D2cVersionFile';
import { contentModel } from '../content/runtime';
import { SessionError } from '../session/access';

/** 每个版本保留完整清单；未变化的文本引用同会话中实际保存正文的不可变行。 */
export async function hydrateVersionFiles(
  mysql: Sequelize,
  version: Pick<D2cVersion, 'versionId' | 'sessionId' | 'target' | 'configSnapshot'>,
  rows: D2cVersionFile[],
  transaction?: Transaction,
): Promise<D2cVersionFile[]> {
  const references = version.configSnapshot?.fileReferences;
  if (references === undefined) return rows;
  const invalid = () => new SessionError(503, 'VERSION_REFERENCE_INVALID', '版本文件引用不可用');
  if (!references || typeof references !== 'object' || Array.isArray(references)) throw invalid();
  const map = references as Record<string, unknown>;
  const needed = rows.filter((row) => row.pathHash && Object.hasOwn(map, row.pathHash));
  if (!needed.length) return rows;
  if (needed.length > 2000) throw invalid();
  const ids = new Set<string>();
  for (const row of needed) {
    const parent = map[row.pathHash!];
    if (
      row.kind !== 'source' ||
      row.content != null ||
      row.contentRef != null ||
      row.objectLocator ||
      typeof parent !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(parent) ||
      parent === version.versionId ||
      !version.sessionId
    )
      throw invalid();
    ids.add(parent);
  }
  const versions = mysql.models.D2cVersion as typeof D2cVersion;
  const files = mysql.models.D2cVersionFile as typeof D2cVersionFile;
  const parents = await versions.findAll({
    where: { versionId: { [Op.in]: [...ids] }, sessionId: version.sessionId },
    attributes: ['versionId', 'sessionId', 'target'],
    transaction,
  });
  if (parents.length !== ids.size || parents.some((row) => row.target !== version.target))
    throw invalid();
  const stored = await contentModel(mysql, files).findAll({
    where: {
      versionId: { [Op.in]: [...ids] },
      pathHash: { [Op.in]: needed.map((row) => row.pathHash!) },
    },
    transaction,
  });
  const originals = new Map(stored.map((row) => [`${row.versionId}:${row.pathHash}`, row]));
  return rows.map((row) => {
    if (!row.pathHash || !Object.hasOwn(map, row.pathHash)) return row;
    const original = originals.get(`${String(map[row.pathHash])}:${row.pathHash}`);
    if (
      !original ||
      original.kind !== 'source' ||
      original.path !== row.path ||
      original.size !== row.size ||
      original.sha256 !== row.sha256 ||
      original.objectLocator ||
      (typeof original.content !== 'string' && original.contentRef == null)
    )
      throw invalid();
    const plain = typeof row.get === 'function' ? row.get({ plain: true }) : row;
    // 只水合读取结果，绝不把共享正文写回当前版本或修改源模型实例。
    return {
      ...plain,
      content: original.content,
      contentRef: original.contentRef ?? null,
    } as D2cVersionFile;
  });
}
