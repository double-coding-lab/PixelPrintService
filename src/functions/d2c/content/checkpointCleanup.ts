import type { Sequelize } from 'sequelize';
import { checkpointObjectStore } from './checkpointRuntime';

/** scope 由受信行计算；清单已缺失时分块状态未知，不猜测定位。 */
export async function deleteCheckpointObjects(
  mysql: Sequelize,
  reference: unknown,
  scope: string,
  beforeManifestDelete?: () => Promise<void>,
) {
  return checkpointObjectStore(mysql).deleteObjects(scope, reference, {}, beforeManifestDelete);
}
