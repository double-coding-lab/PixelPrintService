import {
  DataTypes,
  literal,
  Model,
  type InferAttributes,
  type InferCreationAttributes,
  type CreationOptional,
  type Sequelize,
} from 'sequelize';

/** 删除事务写入的持久任务；每个会话最多有一个待回收任务。 */
export class D2cCheckpointCleanup extends Model<
  InferAttributes<D2cCheckpointCleanup>,
  InferCreationAttributes<D2cCheckpointCleanup>
> {
  declare sessionId: string;
  declare availableAt: Date;
  declare manifestReceipt: string | null;
  declare conversationDone: CreationOptional<boolean>;
  declare claimId: string | null;
}

/** 与 docs/sql/checkpoint-cleanup.sql 对齐，建表由 db:init 或手动升级完成。 */
export function initD2cCheckpointCleanup(mysql: Sequelize) {
  return D2cCheckpointCleanup.init(
    {
      sessionId: {
        type: DataTypes.STRING(64),
        primaryKey: true,
        allowNull: false,
        defaultValue: '',
        comment: '待回收的已删除会话编号',
      },
      availableAt: {
        type: DataTypes.DATE(3),
        allowNull: false,
        defaultValue: literal('CURRENT_TIMESTAMP(3)'),
        comment: '任务下次可领取时间',
      },
      manifestReceipt: {
        type: DataTypes.STRING(64),
        allowNull: true,
        comment: '检查点分块清单删除回执摘要',
      },
      conversationDone: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
        comment: '对话及草稿是否已清理',
      },
      claimId: { type: DataTypes.STRING(36), allowNull: true, comment: '本次领取任务的租约标识' },
    },
    {
      sequelize: mysql,
      modelName: 'D2cCheckpointCleanup',
      tableName: 'd2c_checkpoint_cleanup',
      timestamps: false,
      indexes: [{ name: 'idx_checkpoint_cleanup_available', fields: ['availableAt', 'sessionId'] }],
    },
  );
}
