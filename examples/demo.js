'use strict';

const { MockObjectStore } = require('../lib/mock-store');
const { MultipartCopy } = require('../lib/multipart-copy');

const PART_SIZE = 512;
const PART_COUNT = 3;

function body(prefix, size) {
  const data = Buffer.alloc(size);
  for (let index = 0; index < size; index += 1) {
    data[index] = (prefix.charCodeAt(0) + index) % 251;
  }
  return data;
}

function range(partNumber) {
  const start = (partNumber - 1) * PART_SIZE;
  return { start, end: start + PART_SIZE };
}

async function main() {
  const store = new MockObjectStore({ partSize: PART_SIZE });
  const source = body('A', PART_SIZE * PART_COUNT);
  const first = store.putObject('demo/source.bin', source);

  const copy = new MultipartCopy(store, {
    sourceKey: 'demo/source.bin',
    targetKey: 'demo/target.bin',
    pinSourceVersion: true,
  });
  const started = copy.start();
  console.log('start:', started);

  for (let partNumber = 1; partNumber <= PART_COUNT; partNumber += 1) {
    if (partNumber === 2) {
      const overwritten = store.putObject('demo/source.bin', body('B', source.length));
      copy.recordOverwrite(overwritten.versionId);
      console.log('并发覆盖发生:', { from: first.versionId, to: overwritten.versionId });
    }
    const part = await copy.copyPart({ range: range(partNumber), targetPartNumber: partNumber });
    console.log('copied part:', part);
  }

  const plan = copy.verify();
  console.log('verify:', {
    safeToCommit: plan.safeToCommit,
    committableParts: plan.committableParts,
    invalidated: plan.invalidatedParts.map((part) => ({
      part: part.targetPartNumber,
      reason: part.reason,
    })),
    mixedObject: plan.mixedObject,
  });
  console.log('recoverySteps:', plan.recoverySteps);

  const marker = await copy.complete();
  console.log('complete marker:', marker);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
