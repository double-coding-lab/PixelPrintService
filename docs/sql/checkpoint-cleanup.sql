-- 在部署启用会话删除回收的版本前执行。
CREATE TABLE IF NOT EXISTS d2c_checkpoint_cleanup (
  sessionId VARCHAR(64) NOT NULL DEFAULT '' COMMENT '待回收的已删除会话编号',
  availableAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '任务下次可领取时间',
  manifestReceipt VARCHAR(64) DEFAULT NULL COMMENT '检查点分块清单删除回执摘要',
  conversationDone TINYINT(1) NOT NULL DEFAULT 0 COMMENT '对话及草稿是否已清理',
  claimId VARCHAR(36) DEFAULT NULL COMMENT '本次领取任务的租约标识',
  PRIMARY KEY (sessionId),
  KEY idx_checkpoint_cleanup_available (availableAt, sessionId)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='已删除会话的检查点回收队列';

-- 正常会话按终态轮次回收。pending 只保存一批加密对象的引用。
CREATE TABLE IF NOT EXISTS d2c_process_cleanup (
  runId VARCHAR(64) NOT NULL DEFAULT '' COMMENT '待回收的执行轮次编号',
  sessionId VARCHAR(64) NOT NULL DEFAULT '' COMMENT '执行轮次所属会话编号',
  availableAt DATETIME(3) DEFAULT NULL COMMENT '任务下次可领取时间，空值表示已完成',
  phase VARCHAR(16) NOT NULL DEFAULT 'timeline' COMMENT '回收阶段，依次为时间线、检查点、中间写入及完成',
  lastRowId BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '当前阶段已扫描的最大行主键',
  claimId VARCHAR(36) DEFAULT NULL COMMENT '本次领取任务的租约标识',
  pending JSON DEFAULT NULL COMMENT '本批待删除的私有文件引用及归属信息',
  manifestReceipt VARCHAR(64) DEFAULT NULL COMMENT '已处理分块的清单对象标识',
  PRIMARY KEY (runId),
  KEY idx_process_cleanup_due (availableAt, runId),
  KEY idx_process_cleanup_session (sessionId, phase)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='执行过程回收进度及待删除文件';
