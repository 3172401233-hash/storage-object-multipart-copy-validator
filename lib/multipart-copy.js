'use strict';

const { planMultipartCopy, ACTION, REASON } = require('./planner');
const {
  PartCopyError,
  CommitFailedError,
  MixedObjectGuardError,
  UnrecoverableCopyError,
} = require('./errors');

/**
 * Multipart Copy 协调器（模拟 S3 UploadPartCopy + CompleteMultipartUpload）。
 * 所有数据都在 MockObjectStore 内存中流转。
 */
class MultipartCopy {
  constructor(store, {
    sourceKey,
    targetKey,
    pinSourceVersion = true,
    fault = {},
  }) {
    this.store = store;
    this.sourceKey = sourceKey;
    this.targetKey = targetKey;
    this.pinSourceVersion = pinSourceVersion;
    this.fault = fault;
    this.uploadId = null;
    this.pinnedVersionId = null;
    this.pinnedEtag = null;
    this.overwrites = [];
    this.attempts = new Map();
    this.commitAttempts = 0;
    this.marker = null;
  }

  start() {
    const head = this.store.headObject(this.sourceKey);
    if (this.pinSourceVersion) {
      this.pinnedVersionId = head.versionId;
    }
    this.pinnedEtag = head.etag;
    this.uploadId = this.store.createMultipartUpload(this.targetKey);
    return {
      uploadId: this.uploadId,
      pinnedVersionId: this.pinnedVersionId,
      sourceEtag: head.etag,
    };
  }

  #bumpAttempt(partNumber) {
    const next = (this.attempts.get(partNumber) ?? 0) + 1;
    this.attempts.set(partNumber, next);
    return next;
  }

  getAttempts(partNumber) {
    return this.attempts.get(partNumber) ?? 0;
  }

  recordOverwrite(toVersionId) {
    const before = this.overwrites.at(-1)?.toVersionId ?? this.pinnedVersionId;
    this.overwrites.push({
      at: new Date().toISOString(),
      fromVersionId: before,
      toVersionId,
    });
  }

  async copyPart({ range, targetPartNumber, sourceVersionId = null, retryable = true }) {
    if (this.uploadId == null) {
      throw new UnrecoverableCopyError('必须先调用 start() 创建 Multipart Upload');
    }
    const attempt = this.#bumpAttempt(targetPartNumber);

    if (typeof this.fault.beforePartCopy === 'function') {
      await this.fault.beforePartCopy({ targetPartNumber, attempt, copy: this });
    }

    const failOnce = this.fault.failCopyOnceParts?.has(targetPartNumber);
    if (failOnce) {
      this.fault.failCopyOnceParts.delete(targetPartNumber);
      throw new PartCopyError(targetPartNumber, attempt, new Error('模拟瞬时网络错误（可重试）'));
    }

    const readVersionId = sourceVersionId
      ?? this.pinnedVersionId
      ?? this.store.headObject(this.sourceKey).versionId;
    const chunk = this.store.readRange(
      this.sourceKey,
      readVersionId,
      range.start,
      range.end,
    );

    if (this.fault.corruptEtagParts?.has(targetPartNumber)) {
      chunk.etag = `corrupt-${chunk.etag}`;
    }

    this.store.putPart(this.targetKey, this.uploadId, targetPartNumber, {
      range: { ...range },
      sourceVersionId: chunk.versionId,
      sourceEtag: chunk.objectEtag,
      etag: chunk.etag,
      expectedEtag: null,
      byteLength: chunk.contentLength,
      retryable,
      body: chunk.body,
      lastAttempt: attempt,
    });

    return {
      targetPartNumber,
      sourceVersionId: chunk.versionId,
      etag: chunk.etag,
      byteLength: chunk.contentLength,
      attempt,
    };
  }

  #currentSourceSnapshot() {
    try {
      const head = this.store.headObject(this.sourceKey);
      return {
        ...head,
        availableVersionIds: this.store.listVersions(this.sourceKey).map((item) => item.versionId),
      };
    } catch (error) {
      if (error.name === 'ObjectNotFoundError' || error.name === 'VersionMissingError') {
        return null;
      }
      throw error;
    }
  }

  #partSnapshotsForVerify() {
    const upload = this.store.getUpload(this.targetKey, this.uploadId);
    return Array.from(upload.parts.values())
      .sort((a, b) => a.targetPartNumber - b.targetPartNumber)
      .map((part) => {
        let expectedEtag = null;
        try {
          if (this.pinnedVersionId != null) {
            expectedEtag = this.store.readRange(
              this.sourceKey,
              this.pinnedVersionId,
              part.range.start,
              part.range.end,
            ).etag;
          } else {
            const latest = this.store.headObject(this.sourceKey);
            expectedEtag = this.store.readRange(
              this.sourceKey,
              latest.versionId,
              part.range.start,
              part.range.end,
            ).etag;
          }
        } catch {
          expectedEtag = null;
        }
        const { body, ...snapshot } = part;
        return { ...snapshot, expectedEtag };
      });
  }

  verify() {
    const source = this.#currentSourceSnapshot();
    return planMultipartCopy({
      source,
      pinnedVersionId: this.pinnedVersionId,
      targetKey: this.targetKey,
      parts: this.#partSnapshotsForVerify(),
      overwrites: [...this.overwrites],
    });
  }

  async complete({ allowMixed = false } = {}) {
    if (this.marker) {
      return this.marker;
    }
    const plan = this.verify();
    if (!plan.safeToCommit && !allowMixed) {
      throw new MixedObjectGuardError(plan);
    }

    this.commitAttempts += 1;
    if (this.fault.failCompleteOnce === true) {
      this.fault.failCompleteOnce = false;
      throw new CommitFailedError(this.uploadId, this.commitAttempts);
    }

    const marker = this.store.completeMultipartUpload(this.targetKey, this.uploadId);
    marker.mixed = !plan.safeToCommit;
    marker.verification = {
      safeToCommit: plan.safeToCommit,
      committableParts: plan.committableParts,
      invalidatedPartNumbers: plan.invalidatedParts.map((part) => part.targetPartNumber),
    };
    this.marker = marker;
    return marker;
  }

  async retryComplete() {
    return this.complete({ allowMixed: false });
  }

  #readFreshPart(range, versionId) {
    return this.store.readRange(this.sourceKey, versionId, range.start, range.end);
  }

  async recover(plan = this.verify()) {
    const applied = [];
    for (const step of plan.recoverySteps) {
      if (step.action === ACTION.COMPLETE || step.action === ACTION.PIN_SOURCE) {
        applied.push({ ...step, status: 'noted' });
        continue;
      }

      if (step.action === ACTION.ABORT_UPLOAD) {
        this.store.abortMultipartUpload(this.targetKey, this.uploadId);
        this.uploadId = this.store.createMultipartUpload(this.targetKey);
        applied.push({ ...step, status: 'applied', newUploadId: this.uploadId });
        continue;
      }

      let versionId = this.pinnedVersionId;
      if (step.action === ACTION.REPIN_AND_RECOPY) {
        const head = this.store.headObject(this.sourceKey);
        this.pinnedVersionId = head.versionId;
        this.pinnedEtag = head.etag;
        versionId = head.versionId;
      }

      let fresh;
      try {
        fresh = this.#readFreshPart(step.range, versionId);
      } catch (error) {
        if (error.name === 'VersionMissingError' || error.name === 'ObjectNotFoundError') {
          throw new UnrecoverableCopyError(
            `part ${step.targetPartNumber} 的源版本不可用，需要先恢复源对象: ${error.message}`,
          );
        }
        throw error;
      }

      this.store.putPart(this.targetKey, this.uploadId, step.targetPartNumber, {
        range: { ...step.range },
        sourceVersionId: fresh.versionId,
        sourceEtag: fresh.objectEtag,
        etag: fresh.etag,
        expectedEtag: fresh.etag,
        byteLength: fresh.contentLength,
        retryable: false,
        body: fresh.body,
        lastAttempt: this.getAttempts(step.targetPartNumber),
      });
      applied.push({ ...step, status: 'applied', newSourceVersionId: fresh.versionId, newEtag: fresh.etag });
    }

    const newPlan = this.verify();
    return { applied, plan: newPlan };
  }

  abort() {
    return this.store.abortMultipartUpload(this.targetKey, this.uploadId);
  }
}

module.exports = {
  MultipartCopy,
  REASON,
  ACTION,
};
