'use strict';

class ObjectNotFoundError extends Error {
  constructor(key) {
    super(`对象不存在: ${key}`);
    this.name = 'ObjectNotFoundError';
    this.key = key;
  }
}

class VersionMissingError extends Error {
  constructor(key, versionId) {
    super(`对象版本已不存在: ${key}@${versionId}`);
    this.name = 'VersionMissingError';
    this.key = key;
    this.versionId = versionId;
  }
}

class PartCopyError extends Error {
  constructor(partNumber, attempt, cause) {
    super(`分片 ${partNumber} 第 ${attempt} 次复制失败: ${cause.message}`);
    this.name = 'PartCopyError';
    this.partNumber = partNumber;
    this.attempt = attempt;
    this.cause = cause;
  }
}

class CommitFailedError extends Error {
  constructor(uploadId, attempt) {
    super(`Multipart Complete 提交失败（可安全重试）: ${uploadId}，第 ${attempt} 次尝试`);
    this.name = 'CommitFailedError';
    this.uploadId = uploadId;
    this.attempt = attempt;
  }
}

class MixedObjectGuardError extends Error {
  constructor(plan) {
    super(`拒绝提交混合对象: ${plan.targetKey}，失效分片 ${plan.invalidatedParts.map((p) => p.partNumber).join(',')}`);
    this.name = 'MixedObjectGuardError';
    this.plan = plan;
  }
}

class UnrecoverableCopyError extends Error {
  constructor(detail) {
    super(`复制无法恢复: ${detail}`);
    this.name = 'UnrecoverableCopyError';
    this.detail = detail;
  }
}

module.exports = {
  ObjectNotFoundError,
  VersionMissingError,
  PartCopyError,
  CommitFailedError,
  MixedObjectGuardError,
  UnrecoverableCopyError,
};
