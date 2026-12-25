import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import type { CheckpointPayloadIdentity } from '../functions/d2c/content/checkpointRuntime';

export type DetachedPayload = {
  identity: CheckpointPayloadIdentity;
  reference: Record<string, unknown>;
};

/** 每轮保留一个完成标记。当前批次的文件引用与删除行同事务交接。 */
export class D2cProcessCleanup extends Model<
  InferAttributes<D2cProcessCleanup>,
  InferCreationAttributes<D2cProcessCleanup>
> {
  declare runId: string;
  declare sessionId: string;
  declare availableAt: Date | null;
  declare phase: CreationOptional<'timeline' | 'checkpoint' | 'write' | 'done'>;
  declare lastRowId: CreationOptional<string>;
  declare claimId: string | null;
  declare pending: DetachedPayload[] | null;
  declare manifestReceipt: string | null;
}

/** 启动流程仅注册模型，由部署脚本完成建表。 */
export function initD2cProcessCleanup(mysql: Sequelize) {
  return D2cProcessCleanup.init(
    {
      runId: {
        type: DataTypes.STRING(64),
        primaryKey: true,
        allowNull: false,
        defaultValue: '',
        comment: '待回收的执行轮次编号',
      },
      sessionId: {
        type: DataTypes.STRING(64),
        allowNull: false,
        defaultValue: '',
        comment: '执行轮次所属会话编号',
      },
      availableAt: {
        type: DataTypes.DATE(3),
        allowNull: true,
        comment: '任务下次可领取时间，空值表示已完成',
      },
      phase: {
        type: DataTypes.STRING(16),
        allowNull: false,
        defaultValue: 'timeline',
        comment: '回收阶段，依次为时间线、检查点、中间写入及完成',
      },
      lastRowId: {
        type: DataTypes.BIGINT.UNSIGNED,
        allowNull: false,
        defaultValue: '0',
        comment: '当前阶段已扫描的最大行主键',
      },
      claimId: { type: DataTypes.STRING(36), allowNull: true, comment: '本次领取任务的租约标识' },
      pending: {
        type: DataTypes.JSON,
        allowNull: true,
        comment: '本批待删除的私有文件引用及归属信息',
      },
      manifestReceipt: {
        type: DataTypes.STRING(64),
        allowNull: true,
        comment: '已处理分块的清单对象标识',
      },
    },
    {
      sequelize: mysql,
      modelName: 'D2cProcessCleanup',
      tableName: 'd2c_process_cleanup',
      timestamps: false,
      indexes: [
        { name: 'idx_process_cleanup_due', fields: ['availableAt', 'runId'] },
        { name: 'idx_process_cleanup_session', fields: ['sessionId', 'phase'] },
      ],
    },
  );
}
