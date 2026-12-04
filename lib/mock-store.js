'use strict';

const crypto = require('node:crypto');
const { ObjectNotFoundError, VersionMissingError } = require('./errors');

function md5Hex(buffer) {
  return crypto.createHash('md5').update(buffer).digest('hex');
}

function md5Buffer(buffer) {
  return crypto.createHash('md5').update(buffer).digest();
}

function multipartEtag(partBodies) {
  const digest = crypto.createHash('md5');
  for (const body of partBodies) {
    digest.update(md5Buffer(body));
  }
  return `${digest.digest('hex')}-${partBodies.length}`;
}

/**
 * 纯内存模拟的对象存储：版本化对象 + Multipart Upload。
 * 不发起任何网络请求，ETag 使用 MD5 规则模拟 S3 语义。
 */
class MockObjectStore {
  #objects = new Map();
  #uploads = new Map();
  #sequence = 0;

  constructor({ partSize = 5 * 1024 * 1024 } = {}) {
    this.partSize = partSize;
  }

 #nextId(prefix) {
    this.#sequence += 1;
    return `${prefix}${this.#sequence}`;
  }

  putObject(key, body) {
    const data = Buffer.from(body);
    if (!this.#objects.has(key)) {
      this.#objects.set(key, new Map());
    }
    const versionId = this.#nextId('v');
    const record = {
      key,
      versionId,
      body: data,
      size: data.length,
      etag: md5Hex(data),
      createdAt: new Date().toISOString(),
    };
    this.#objects.get(key).set(versionId, record);
    return { versionId, etag: record.etag, size: record.size };
  }

  deleteObject(key) {
    return this.#objects.delete(key);
  }

  listVersions(key) {
    const versions = this.#objects.get(key);
    return versions ? Array.from(versions.values()) : [];
  }

  #resolve(key, versionId) {
    const versions = this.#objects.get(key);
    if (!versions || versions.size === 0) {
      if (versionId != null) {
        throw new VersionMissingError(key, versionId);
      }
      throw new ObjectNotFoundError(key);
    }
    if (versionId == null) {
      return Array.from(versions.values()).at(-1);
    }
    const record = versions.get(versionId);
    if (!record) {
      throw new VersionMissingError(key, versionId);
    }
    return record;
  }

  headObject(key, versionId = null) {
    const record = this.#resolve(key, versionId);
    return {
      key,
      versionId: record.versionId,
      etag: record.etag,
      size: record.size,
      createdAt: record.createdAt,
    };
  }

  readRange(key, versionId, start, end) {
    const record = this.#resolve(key, versionId);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > record.size) {
      throw new RangeError(`非法 part range: [${start}, ${end})，对象大小 ${record.size}`);
    }
    const body = Buffer.from(record.body.subarray(start, end));
    return {
      key,
      versionId: record.versionId,
      objectEtag: record.etag,
      range: { start, end },
      contentLength: body.length,
      etag: md5Hex(body),
      body,
    };
  }

  createMultipartUpload(key) {
    if (!this.#uploads.has(key)) {
      this.#uploads.set(key, new Map());
    }
    const uploadId = this.#nextId('upload-');
    this.#uploads.get(key).set(uploadId, {
      uploadId,
      key,
      createdAt: new Date().toISOString(),
      completed: false,
      marker: null,
      parts: new Map(),
    });
    return uploadId;
  }

  getUpload(key, uploadId) {
    const upload = this.#uploads.get(key)?.get(uploadId);
    if (!upload) {
      throw new ObjectNotFoundError(`upload ${uploadId} of ${key}`);
    }
    return upload;
  }

  putPart(key, uploadId, targetPartNumber, entry) {
    const upload = this.getUpload(key, uploadId);
    upload.parts.set(targetPartNumber, { ...entry, targetPartNumber });
  }

  abortMultipartUpload(key, uploadId) {
    const upload = this.#uploads.get(key);
    if (!upload || !upload.delete(uploadId)) {
      throw new ObjectNotFoundError(`upload ${uploadId} of ${key}`);
    }
    return true;
  }

  completeMultipartUpload(key, uploadId) {
    const upload = this.getUpload(key, uploadId);
    if (upload.completed) {
      return upload.marker;
    }
    const ordered = Array.from(upload.parts.values()).sort(
      (a, b) => a.targetPartNumber - b.targetPartNumber,
    );
    if (ordered.length === 0) {
      throw new RangeError('空 Multipart Upload 无法 Complete');
    }
    const body = Buffer.concat(ordered.map((part) => part.body));
    const etag = multipartEtag(ordered.map((part) => part.body));
    const committed = this.putObject(key, body);
    upload.completed = true;
    upload.marker = {
      uploadId,
      key,
      completed: true,
      completedAt: new Date().toISOString(),
      targetVersionId: committed.versionId,
      etag,
      partCount: ordered.length,
      size: body.length,
      mixed: false,
    };
    return upload.marker;
  }
}

module.exports = {
  MockObjectStore,
  md5Hex,
  multipartEtag,
};
