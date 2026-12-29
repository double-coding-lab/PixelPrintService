CREATE TABLE IF NOT EXISTS d2c_team_join_request (
  requestId VARCHAR(36) NOT NULL COMMENT '审批编号',
  teamId VARCHAR(64) NOT NULL COMMENT '团队标识',
  applicantId VARCHAR(64) NOT NULL COMMENT '申请人',
  ownerId VARCHAR(64) NOT NULL COMMENT '收件人：团队创建者',
  createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '申请时间',
  PRIMARY KEY (requestId),
  UNIQUE KEY uk_team_join_applicant (teamId, applicantId),
  KEY idx_team_join_inbox (ownerId, createdAt)
) ENGINE=InnoDB COMMENT='待审批团队加入申请';
