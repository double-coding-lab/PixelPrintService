import {
  DataTypes,
  Model,
  literal,
  type Sequelize,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
} from 'sequelize';

/** 一行对应一封待审批站内信，同一申请人和团队最多一封。 */
export class D2cTeamJoinRequest extends Model<
  InferAttributes<D2cTeamJoinRequest>,
  InferCreationAttributes<D2cTeamJoinRequest>
> {
  declare requestId: string;
  declare teamId: string;
  declare applicantId: string;
  declare ownerId: string;
  declare createdAt: CreationOptional<Date>;
}

/** 注册模型。成员关系只在审批通过的事务中写入。 */
export function initD2cTeamJoinRequest(sequelize: Sequelize) {
  D2cTeamJoinRequest.init(
    {
      requestId: { type: DataTypes.STRING(36), primaryKey: true, allowNull: false },
      teamId: { type: DataTypes.STRING(64), allowNull: false },
      applicantId: { type: DataTypes.STRING(64), allowNull: false },
      ownerId: { type: DataTypes.STRING(64), allowNull: false },
      createdAt: {
        type: DataTypes.DATE(3),
        allowNull: false,
        defaultValue: literal('CURRENT_TIMESTAMP(3)'),
      },
    },
    {
      sequelize,
      modelName: 'D2cTeamJoinRequest',
      tableName: 'd2c_team_join_request',
      timestamps: false,
      indexes: [
        { name: 'uk_team_join_applicant', unique: true, fields: ['teamId', 'applicantId'] },
        { name: 'idx_team_join_inbox', fields: ['ownerId', 'createdAt'] },
      ],
    },
  );
}
