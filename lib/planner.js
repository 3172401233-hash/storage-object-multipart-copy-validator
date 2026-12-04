'use strict';

const REASON = Object.freeze({
  SOURCE_VERSION_MISSING: 'source_version_missing',
  SOURCE_VERSION_CHANGED: 'source_version_changed',
  ETAG_CONFLICT: 'etag_conflict',
  SOURCE_OBJECT_MISSING: 'source_object_missing',
});

const ACTION = Object.freeze({
  PIN_SOURCE: 'pin_source',
  RECOPY_PART: 'recopy_part',
  REPIN_AND_RECOPY: 'repin_and_recopy',
  ABORT_UPLOAD: 'abort_upload',
  COMPLETE: 'complete',
});

function describeMixedObject(targetKey, parts) {
  const bytes = parts.reduce((total, part) => total + part.byteLength, 0);
  const partNumbers = parts.map((part) => part.targetPartNumber);
  return {
    targetKey,
    partCount: parts.length,
    partNumbers,
    byteLength: bytes,
    description: `目标 ${targetKey} 由 ${parts.length} 个不同源版本的分片拼接而成，part ${partNumbers.join(',')}，共 ${bytes} 字节`,
  };
}

/**
 * 纯函数：计算一次 Multipart Copy 哪些分片可以安全提交。
 *
 * @param {object} input
 * @param {object} input.source              源对象当前状态，null 表示源对象已被删除
 * @param {string} input.pinnedVersionId     复制开始时锁定的源版本；null 表示未固定版本（危险模式）
 * @param {string} input.targetKey
 * @param {Array}  input.parts               已上传 part 的快照
 * @param {Array}  input.overwrites          复制期间发生的覆盖事件 [{at, fromVersionId, toVersionId}]
 */
function planMultipartCopy(input) {
  const { source, pinnedVersionId, targetKey, parts, overwrites = [] } = input;
  const invalidatedParts = [];
  const committableParts = [];

  if (source == null) {
    for (const part of parts) {
      invalidatedParts.push({
        ...part,
        reason: REASON.SOURCE_OBJECT_MISSING,
        detail: '源对象已被删除，无法重新校验',
      });
    }
  } else if (pinnedVersionId == null) {
    if (overwrites.length > 0) {
      for (const part of parts) {
        invalidatedParts.push({
          ...part,
          reason: REASON.SOURCE_VERSION_CHANGED,
          detail: '未固定源版本，覆盖后分片来源版本不可信',
          sourceVersionIdAtCopy: part.sourceVersionId,
          currentVersionId: source.versionId,
        });
      }
    } else {
      for (const part of parts) {
        if (part.expectedEtag != null && part.etag !== part.expectedEtag) {
          invalidatedParts.push({
            ...part,
            reason: REASON.ETAG_CONFLICT,
            detail: `part ETag ${part.etag} 与当前源 range 期望 ETag ${part.expectedEtag} 不一致`,
            currentEtag: source.etag,
          });
        } else {
          committableParts.push(part.targetPartNumber);
        }
      }
    }
  } else if (source.versionId !== pinnedVersionId && !hasPinnedVersion(source.availableVersionIds, pinnedVersionId)) {
    for (const part of parts) {
      invalidatedParts.push({
        ...part,
        reason: REASON.SOURCE_VERSION_MISSING,
        detail: `固定版本 ${pinnedVersionId} 已被永久删除`,
      });
    }
  } else {
    for (const part of parts) {
      if (part.sourceVersionId !== pinnedVersionId) {
        invalidatedParts.push({
          ...part,
          reason: REASON.SOURCE_VERSION_CHANGED,
        detail: `分片来自版本 ${part.sourceVersionId}，固定版本为 ${pinnedVersionId}`,
          pinnedVersionId,
        });
      } else if (part.expectedEtag != null && part.etag !== part.expectedEtag) {
        invalidatedParts.push({
          ...part,
          reason: REASON.ETAG_CONFLICT,
          detail: `part ETag ${part.etag} 与固定版本 range 期望 ETag ${part.expectedEtag} 冲突`,
          currentEtag: source.etag,
        });
      } else {
        committableParts.push(part.targetPartNumber);
      }
    }
  }

  committableParts.sort((a, b) => a - b);
  const safeToCommit = invalidatedParts.length === 0 && parts.length > 0;
  const committableByteLength = parts
    .filter((part) => committableParts.includes(part.targetPartNumber))
    .reduce((total, part) => total + part.byteLength, 0);

  const mixedObject = invalidatedParts.length > 0
    ? describeMixedObject(targetKey, parts)
    : null;

  return {
    targetKey,
    pinnedVersionId,
    currentSource: source,
    safeToCommit,
    committableParts,
    committableByteLength,
    invalidatedParts,
    mixedObject,
    recoverySteps: buildRecoverySteps({
      source,
      pinnedVersionId,
      invalidatedParts,
      safeToCommit,
    }),
  };
}

function hasPinnedVersion(availableVersionIds, pinnedVersionId) {
  return Array.isArray(availableVersionIds) && availableVersionIds.includes(pinnedVersionId);
}

function buildRecoverySteps({ source, pinnedVersionId, invalidatedParts, safeToCommit }) {
  if (safeToCommit) {
    return [{ action: ACTION.COMPLETE, detail: '全部分片来自同一固定源版本且 ETag 一致，可提交' }];
  }

  const steps = [];
  const ordered = [...invalidatedParts].sort((a, b) => a.targetPartNumber - b.targetPartNumber);

  if (pinnedVersionId == null) {
    steps.push({ action: ACTION.PIN_SOURCE, detail: '重新开始上传并固定当前源版本，避免后续覆盖污染' });
  }

  for (const part of ordered) {
    if (part.reason === REASON.SOURCE_VERSION_MISSING || part.reason === REASON.SOURCE_OBJECT_MISSING) {
      steps.push({
        action: ACTION.ABORT_UPLOAD,
        targetPartNumber: part.targetPartNumber,
        range: part.range,
        detail: part.detail,
      });
      steps.push({
        action: ACTION.PIN_SOURCE,
        targetPartNumber: part.targetPartNumber,
        range: part.range,
        detail: '等待源对象重新可用后固定新版本，再重建整个 Upload',
      });
    } else if (pinnedVersionId == null && part.reason === REASON.SOURCE_VERSION_CHANGED) {
      steps.push({
        action: ACTION.REPIN_AND_RECOPY,
        targetPartNumber: part.targetPartNumber,
        range: part.range,
        detail: part.detail,
      });
    } else if (part.reason === REASON.SOURCE_VERSION_CHANGED) {
      steps.push({
        action: ACTION.RECOPY_PART,
        targetPartNumber: part.targetPartNumber,
        range: part.range,
        detail: `固定版本仍可用，从 ${pinnedVersionId} 重新复制该 part`,
      });
    } else {
      steps.push({
        action: ACTION.RECOPY_PART,
        targetPartNumber: part.targetPartNumber,
        range: part.range,
        detail: part.detail,
      });
    }
  }

  steps.push({
    action: ACTION.COMPLETE,
    detail: '全部失效分片恢复且重新校验通过后，再执行 Complete',
  });
  return steps;
}

module.exports = {
  REASON,
  ACTION,
  planMultipartCopy,
  describeMixedObject,
};
