CREATE TABLE IF NOT EXISTS `d2c_rule_event` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '自增主键',
  `runId` VARCHAR(64) NOT NULL COMMENT '执行轮次标识',
  `sessionId` VARCHAR(64) NOT NULL COMMENT '所属会话标识',
  `scopeKey` VARCHAR(80) NOT NULL COMMENT '规则作用域，个人为 p:用户标识，团队为 t:团队标识',
  `ruleId` VARCHAR(48) NOT NULL COMMENT '内置规则或系统生成规则的编号',
  `target` VARCHAR(12) NOT NULL COMMENT '生成目标，h5 或 rn',
  `resource` VARCHAR(80) NOT NULL COMMENT '本轮使用的模板资源修订标识',
  `design` VARCHAR(64) NOT NULL COMMENT '设计稿链接的 SHA-256 摘要，无链接时为空字符串',
  `checks` INT UNSIGNED NOT NULL COMMENT '本轮实际检查次数，不含跳过和未测到的项目',
  `hits` INT UNSIGNED NOT NULL COMMENT '本轮违规、警告及语义命中次数',
  `evidence` JSON NULL COMMENT '脱敏检查记录，含检查结果、节点及可用的测量值',
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '执行记录写入时间',
  `datachange_lasttime` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3) COMMENT '记录最后更新时间',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_d2c_rule_event` (`runId`, `ruleId`),
  KEY `idx_session_rule` (`sessionId`, `ruleId`, `createdAt`),
  KEY `idx_scope_time` (`scopeKey`, `createdAt`, `ruleId`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='规则执行记录，每轮每条规则汇总一条';

CREATE TABLE IF NOT EXISTS `d2c_rule_candidate` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '自增主键',
  `scopeKey` VARCHAR(80) NOT NULL COMMENT '规则作用域，个人为 p:用户标识，团队为 t:团队标识',
  `ruleId` VARCHAR(48) NOT NULL COMMENT '系统生成的候选规则编号',
  `status` VARCHAR(16) NOT NULL DEFAULT 'pending' COMMENT '审核状态，pending 待审核，observe 观察中，enabled 已启用，disabled 已停用',
  `revision` INT UNSIGNED NOT NULL DEFAULT 1 COMMENT '规则版本号，用于防止并发审核覆盖',
  `history` JSON NULL COMMENT '审核历史，含操作人、时间、状态和变更原因',
  `datachange_lasttime` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3) COMMENT '记录最后更新时间',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_d2c_rule_candidate` (`scopeKey`, `ruleId`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='系统生成的候选规则及审核状态';

CREATE TABLE IF NOT EXISTS `d2c_rule_feedback` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '自增主键',
  `scopeKey` VARCHAR(80) NOT NULL COMMENT '规则作用域，个人为 p:用户标识，团队为 t:团队标识',
  `ruleId` VARCHAR(48) NOT NULL COMMENT '关联规则编号',
  `runId` VARCHAR(64) NOT NULL COMMENT '反馈对应的执行轮次标识',
  `kind` VARCHAR(16) NOT NULL COMMENT '反馈类型，sample 为纠错样例，report 为误报反馈',
  `userId` VARCHAR(64) NOT NULL COMMENT '提交反馈或触发纠错的用户标识',
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '反馈记录创建时间',
  `datachange_lasttime` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3) COMMENT '记录最后更新时间',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_d2c_rule_feedback` (`runId`, `ruleId`, `kind`, `userId`),
  KEY `idx_scope_kind` (`scopeKey`, `kind`, `createdAt`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='规则纠错样例与用户误报反馈';
