'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { MockObjectStore } = require('../lib/mock-store');
const { MultipartCopy, REASON, ACTION } = require('../lib/multipart-copy');
const { planMultipartCopy } = require('../lib/planner');
const {
  PartCopyError,
  CommitFailedError,
  MixedObjectGuardError,
} = require('../lib/errors');

const PART_SIZE = 1024;
const PART_COUNT = 4;

function deterministicBuffer(prefix, size) {
  const body = Buffer.alloc(size);
  for (let index = 0; index < size; index += 1) {
    body[index] = (prefix.charCodeAt(0) + index) % 251;
  }
  return body;
}

function rangeFor(partNumber) {
  const start = (partNumber - 1) * PART_SIZE;
  return { start, end: start + PART_SIZE };
}

async function copyAllParts(copy, count = PART_COUNT) {
  const results = [];
  for (let partNumber = 1; partNumber <= count; partNumber += 1) {
    results.push(await copy.copyPart({ range: rangeFor(partNumber), targetPartNumber: partNumber }));
  }
  return results;
}

function buildStoreWithSource(storeKey = 'source/object.bin') {
  const store = new MockObjectStore({ partSize: PART_SIZE });
  const sourceBody = deterministicBuffer('A', PART_SIZE * PART_COUNT);
  const first = store.putObject(storeKey, sourceBody);
  return { store, sourceBody, first };
}

test('固定源版本后覆盖源对象：旧版本仍保留时全部 part 可安全提交', async () => {
  const { store, sourceBody, first } = buildStoreWithSource();
  const copy = new MultipartCopy(store, {
    sourceKey: 'source/object.bin',
    targetKey: 'target/pinned-safe.bin',
    fault: {
      beforePartCopy: async ({ targetPartNumber }) => {
        if (targetPartNumber === 2) {
          const overwritten = store.putObject(
            'source/object.bin',
            deterministicBuffer('B', sourceBody.length),
          );
          copy.recordOverwrite(overwritten.versionId);
        }
      },
    },
  });

  const started = copy.start();
  assert.equal(started.pinnedVersionId, first.versionId);
  await copyAllParts(copy);

  const plan = copy.verify();
  assert.equal(plan.safeToCommit, true);
  assert.deepEqual(plan.committableParts, [1, 2, 3, 4]);
  assert.equal(plan.invalidatedParts.length, 0);
  assert.equal(plan.mixedObject, null);
  const marker = await copy.complete();
  assert.equal(marker.completed, true);
  assert.equal(marker.mixed, false);
  assert.deepEqual(marker.verification.committableParts, [1, 2, 3, 4]);

  const committed = store.readRange(
    'target/pinned-safe.bin',
    marker.targetVersionId,
    0,
    sourceBody.length,
  ).body;
  assert.ok(committed.equals(sourceBody));
});

test('固定版本复制中混入新版本 part：识别版本漂移并从固定版本重传恢复', async () => {
  const { store, sourceBody } = buildStoreWithSource();
  const copy = new MultipartCopy(store, {
    sourceKey: 'source/object.bin',
    targetKey: 'target/drift.bin',
  });
  copy.start();
  await copy.copyPart({ range: rangeFor(1), targetPartNumber: 1 });

  const overwritten = store.putObject('source/object.bin', deterministicBuffer('C', sourceBody.length));
  copy.recordOverwrite(overwritten.versionId);
  await copy.copyPart({
    range: rangeFor(2),
    targetPartNumber: 2,
    sourceVersionId: overwritten.versionId,
  });
  for (const partNumber of [3, 4]) {
    await copy.copyPart({ range: rangeFor(partNumber), targetPartNumber: partNumber });
  }

  const plan = copy.verify();
  assert.equal(plan.safeToCommit, false);
  assert.deepEqual(plan.committableParts, [1, 3, 4]);
  assert.equal(plan.invalidatedParts[0].reason, REASON.SOURCE_VERSION_CHANGED);
  assert.equal(plan.invalidatedParts[0].targetPartNumber, 2);
  assert.ok(plan.recoverySteps.some((step) => step.action === ACTION.RECOPY_PART));
  await assert.rejects(() => copy.complete(), MixedObjectGuardError);

  const recovered = await copy.recover(plan);
  assert.equal(recovered.plan.safeToCommit, true);
  const marker = await copy.complete();
  assert.equal(marker.mixed, false);
  const committed = store.readRange('target/drift.bin', marker.targetVersionId, 0, sourceBody.length).body;
  assert.ok(committed.equals(sourceBody));
});

test('未固定源版本时并发覆盖：强制 Complete 生成混合对象并暴露完整恢复顺序', async () => {
  const { store, sourceBody, first } = buildStoreWithSource();
  const copy = new MultipartCopy(store, {
    sourceKey: 'source/object.bin',
    targetKey: 'target/unpinned.bin',
    pinSourceVersion: false,
    fault: {
      beforePartCopy: async ({ targetPartNumber }) => {
        if (targetPartNumber === 3) {
          const overwritten = store.putObject(
            'source/object.bin',
            deterministicBuffer('Z', sourceBody.length),
          );
          copy.recordOverwrite(overwritten.versionId);
        }
      },
    },
  });

  copy.start();
  await copyAllParts(copy);

  const plan = copy.verify();
  assert.equal(plan.pinnedVersionId, null);
  assert.equal(plan.safeToCommit, false);
  assert.equal(plan.invalidatedParts.length, 4);
  assert.ok(plan.recoverySteps[0].action === ACTION.PIN_SOURCE);
  assert.ok(plan.recoverySteps.at(-1).action === ACTION.COMPLETE);

  const mixedMarker = await copy.complete({ allowMixed: true });
  assert.equal(mixedMarker.mixed, true);
  assert.deepEqual(mixedMarker.verification.invalidatedPartNumbers, [1, 2, 3, 4]);
  assert.notEqual(store.headObject('target/unpinned.bin').versionId, first.versionId);
});

test('part 瞬时失败后重试：重试成功且保留尝试次数', async () => {
  const { store } = buildStoreWithSource();
  const copy = new MultipartCopy(store, {
    sourceKey: 'source/object.bin',
    targetKey: 'target/retry.bin',
    fault: { failCopyOnceParts: new Set([2]) },
  });
  copy.start();

  await assert.rejects(
    () => copy.copyPart({ range: rangeFor(2), targetPartNumber: 2 }),
    (error) => error instanceof PartCopyError && error.attempt === 1,
  );
  assert.equal(copy.getAttempts(2), 1);

  const retried = await copy.copyPart({ range: rangeFor(2), targetPartNumber: 2 });
  assert.equal(retried.attempt, 2);
  assert.equal(retried.byteLength, PART_SIZE);

  for (const partNumber of [1, 3, 4]) {
    await copy.copyPart({ range: rangeFor(partNumber), targetPartNumber: partNumber });
  }

  const plan = copy.verify();
  assert.equal(plan.safeToCommit, true);
  assert.deepEqual(plan.committableParts, [1, 2, 3, 4]);
  const marker = await copy.complete();
  assert.equal(marker.partCount, 4);
});

test('part ETag 冲突：仅失效冲突分片，重传同一固定版本后恢复提交', async () => {
  const { store } = buildStoreWithSource();
  const copy = new MultipartCopy(store, {
    sourceKey: 'source/object.bin',
    targetKey: 'target/etag-conflict.bin',
    fault: { corruptEtagParts: new Set([3]) },
  });
  copy.start();
  await copyAllParts(copy);

  const plan = copy.verify();
  assert.equal(plan.safeToCommit, false);
  assert.deepEqual(plan.committableParts, [1, 2, 4]);
  assert.equal(plan.invalidatedParts.length, 1);
  assert.equal(plan.invalidatedParts[0].reason, REASON.ETAG_CONFLICT);
  assert.equal(plan.invalidatedParts[0].targetPartNumber, 3);

  const recovered = await copy.recover(plan);
  assert.equal(recovered.plan.safeToCommit, true);
  const marker = await copy.complete();
  assert.equal(marker.mixed, false);
});

test('固定版本被永久删除：恢复必须中止旧 Upload 并重新固定新版本', async () => {
  const { store, sourceBody, first } = buildStoreWithSource();
  const copy = new MultipartCopy(store, {
    sourceKey: 'source/object.bin',
    targetKey: 'target/version-missing.bin',
  });
  copy.start();
  await copy.copyPart({ range: rangeFor(1), targetPartNumber: 1 });

  const nextVersion = store.putObject('source/object.bin', deterministicBuffer('N', sourceBody.length));
  copy.recordOverwrite(nextVersion.versionId);
  store.deleteObject('source/object.bin');
  store.putObject('source/object.bin', deterministicBuffer('N', sourceBody.length));

  const plan = copy.verify();
  assert.equal(plan.safeToCommit, false);
  assert.equal(plan.invalidatedParts[0].reason, REASON.SOURCE_VERSION_MISSING);
  assert.ok(plan.recoverySteps.some((step) => step.action === ACTION.ABORT_UPLOAD));
  const oldUploadId = copy.uploadId;
  const recovered = await copy.recover(plan);
  assert.notEqual(copy.uploadId, oldUploadId);
  assert.equal(recovered.applied.some((step) => step.status === 'applied'), true);
  assert.equal(recovered.plan.safeToCommit, false);
  assert.equal(recovered.plan.invalidatedParts.length, 0);

  store.putObject('source/object.bin', sourceBody);
  const repinned = new MultipartCopy(store, {
    sourceKey: 'source/object.bin',
    targetKey: 'target/version-missing.bin',
  });
  repinned.start();
  assert.notEqual(repinned.pinnedVersionId, first.versionId);
  await copyAllParts(repinned);
  const marker = await repinned.complete();
  assert.equal(marker.completed, true);
});

test('Complete 提交失败：重试使用完成标记保证幂等，最终提交成功', async () => {
  const { store } = buildStoreWithSource();
  const copy = new MultipartCopy(store, {
    sourceKey: 'source/object.bin',
    targetKey: 'target/commit-fail.bin',
    fault: { failCompleteOnce: true },
  });
  copy.start();
  await copyAllParts(copy);

  await assert.rejects(() => copy.complete(), CommitFailedError);
  assert.equal(copy.commitAttempts, 1);

  const marker = await copy.retryComplete();
  assert.equal(marker.completed, true);
  assert.equal(copy.commitAttempts, 2);

  const idempotent = await copy.retryComplete();
  assert.equal(idempotent.uploadId, marker.uploadId);
  assert.equal(idempotent.targetVersionId, marker.targetVersionId);
});

test('纯规划器对正常输入返回安全提交计划', () => {
  const part = {
    targetPartNumber: 1,
    sourceVersionId: 'v1',
    etag: 'etag-1',
    expectedEtag: 'etag-1',
    sourceEtag: 'object-etag',
    byteLength: 16,
    range: { start: 0, end: 16 },
  };
  const plan = planMultipartCopy({
    source: {
      versionId: 'v1',
      etag: 'object-etag',
      availableVersionIds: ['v1'],
    },
    pinnedVersionId: 'v1',
    targetKey: 'target/planner.bin',
    parts: [part],
    overwrites: [],
  });

  assert.equal(plan.safeToCommit, true);
  assert.deepEqual(plan.committableParts, [1]);
  assert.equal(plan.mixedObject, null);
  assert.equal(plan.recoverySteps[0].action, ACTION.COMPLETE);
});
